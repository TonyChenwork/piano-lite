import { generateMeasureAccompaniment, type AccompanimentEvent } from './chords';
import { formatJianpuPlain, isBlackKey, midiToJianpu } from './notes';
import type { ScoreMeasure, ScoreNote, Song } from './scoreParser';

interface RawMidiNote {
  midi: number;
  startTick: number;
  endTick: number;
  channel: number;
  trackIndex: number;
}

interface TempoChange {
  tick: number;
  microsecondsPerBeat: number;
}

export interface MidiImportOptions {
  title?: string;
  /** If true, keeps exact original pitches (for playing along with original audio); false auto-transposes to fewest black keys */
  keepOriginalKey?: boolean;
}

export interface MidiImportResult {
  ok: boolean;
  song?: Song;
  error?: string;
  originalBpm?: number;
  transposeSemitones?: number;
  trackCount?: number;
  selectedTrackIndex?: number;
  blackKeyCount?: number;
}

class BinaryReader {
  private view: DataView;
  private offset = 0;

  constructor(buffer: ArrayBuffer) {
    this.view = new DataView(buffer);
  }

  get pos(): number {
    return this.offset;
  }

  get length(): number {
    return this.view.byteLength;
  }

  seek(pos: number): void {
    this.offset = pos;
  }

  readUint8(): number {
    const val = this.view.getUint8(this.offset);
    this.offset += 1;
    return val;
  }

  readUint16(): number {
    const val = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return val;
  }

  readUint32(): number {
    const val = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return val;
  }

  readAscii(len: number): string {
    let s = '';
    for (let i = 0; i < len; i++) {
      s += String.fromCharCode(this.readUint8());
    }
    return s;
  }

  readVLQ(): number {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      if (this.offset >= this.length) break;
      const byte = this.readUint8();
      value = (value << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) break;
    }
    return value;
  }
}

/**
 * Finds the semitone shift (-5..+6) that yields the fewest black keys
 * so beginners can play any imported MIDI easily while preserving 100% original rhythm & BPM.
 */
export function computeBestBeginnerTranspose(midis: number[]): number {
  let bestShift = 0;
  let minBlack = Infinity;

  // Check 0 first so already-clean C-major songs stay untouched
  const candidates = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, 6];
  for (const shift of candidates) {
    let blackCount = 0;
    for (const m of midis) {
      if (isBlackKey(m + shift)) blackCount += 1;
    }
    if (blackCount < minBlack) {
      minBlack = blackCount;
      bestShift = shift;
      if (blackCount === 0) break;
    }
  }
  return bestShift;
}

const CHORD_CANDIDATES: { symbol: string; root: number; third: number; fifth: number; diatonic: boolean }[] = (() => {
  const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const diatonicSet = new Set(['C', 'Dm', 'Em', 'F', 'G', 'Am']);
  const list: { symbol: string; root: number; third: number; fifth: number; diatonic: boolean }[] = [];
  for (let r = 0; r < 12; r++) {
    const maj = names[r];
    list.push({ symbol: maj, root: r, third: (r + 4) % 12, fifth: (r + 7) % 12, diatonic: diatonicSet.has(maj) });
    const min = `${names[r]}m`;
    list.push({ symbol: min, root: r, third: (r + 3) % 12, fifth: (r + 7) % 12, diatonic: diatonicSet.has(min) });
  }
  return list;
})();

function inferMeasureChordSymbol(notes: ScoreNote[]): string | null {
  if (notes.length === 0) return null;
  let bestSymbol = 'C';
  let bestScore = -Infinity;

  for (const cand of CHORD_CANDIDATES) {
    let score = cand.diatonic ? 0.18 : 0;
    for (const n of notes) {
      if (n.isRest || n.midis.length === 0) continue;
      const beatOff = n.beatOffset ?? 0;
      const beatBonus = beatOff < 0.08 ? 1.45 : beatOff % 1 < 0.08 ? 1.15 : 1;
      const weight = Math.max(0.25, n.duration) * beatBonus;
      for (const midi of n.midis) {
        const pc = ((midi % 12) + 12) % 12;
        if (pc === cand.root) score += weight * 1.4;
        else if (pc === cand.third) score += weight * 1.1;
        else if (pc === cand.fifth) score += weight * 1.0;
        else score -= weight * 0.35;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestSymbol = cand.symbol;
    }
  }
  return bestSymbol;
}

/**
 * Pure-TypeScript Standard MIDI File (SMF Format 0 & 1) parser.
 * - Preserves exact microsecond tempo map & note timestamps so 1× matches original recording!
 * - Extracts the single-hand lead melody cleanly from multi-track piano/band MIDI files.
 */
export function parseMidiArrayBuffer(
  buffer: ArrayBuffer,
  options: MidiImportOptions = {},
): MidiImportResult {
  try {
    const reader = new BinaryReader(buffer);
    if (reader.length < 14 || reader.readAscii(4) !== 'MThd') {
      return { ok: false, error: '不是有效的标准 MIDI (.mid) 文件（缺少 MThd 文件头）' };
    }

    const headerLen = reader.readUint32();
    reader.readUint16(); // format 0 / 1 / 2
    const numTracks = reader.readUint16();
    const division = reader.readUint16();

    if (division & 0x8000) {
      return { ok: false, error: '暂不支持 SMPTE 时间码格式的 MIDI 文件' };
    }
    const ticksPerQuarter = division;
    if (headerLen > 6) {
      reader.seek(8 + headerLen);
    }

    const tempoChanges: TempoChange[] = [{ tick: 0, microsecondsPerBeat: 500_000 }]; // default 120 BPM
    let timeSigNum = 4;
    let timeSigDen = 4;
    const allTrackNotes: RawMidiNote[][] = [];

    for (let t = 0; t < numTracks && reader.pos + 8 <= reader.length; t++) {
      const chunkId = reader.readAscii(4);
      const chunkLen = reader.readUint32();
      const chunkEnd = Math.min(reader.length, reader.pos + chunkLen);

      if (chunkId !== 'MTrk') {
        reader.seek(chunkEnd);
        continue;
      }

      let tick = 0;
      let runningStatus = 0;
      const openNotes = new Map<string, { startTick: number; channel: number; midi: number }>();
      const sustainedNotes = new Map<string, { startTick: number; channel: number; midi: number }>();
      const pedalDownByChannel = new Set<number>();
      const trackNotes: RawMidiNote[] = [];

      const finishNote = (prev: { startTick: number; channel: number; midi: number }, endTick: number) => {
        trackNotes.push({
          midi: prev.midi,
          startTick: prev.startTick,
          endTick: Math.max(prev.startTick + 1, endTick),
          channel: prev.channel,
          trackIndex: t,
        });
      };

      while (reader.pos < chunkEnd) {
        const delta = reader.readVLQ();
        tick += delta;
        if (reader.pos >= chunkEnd) break;

        let status = reader.readUint8();
        if (status < 0x80) {
          // Running status: step back 1 byte so this byte is read as data1
          reader.seek(reader.pos - 1);
          status = runningStatus;
        } else if (status < 0xf0) {
          runningStatus = status;
        }

        if (status === 0xff) {
          // Meta event
          const metaType = reader.readUint8();
          const metaLen = reader.readVLQ();
          const metaEnd = Math.min(chunkEnd, reader.pos + metaLen);

          if (metaType === 0x51 && metaLen === 3) {
            const mpq =
              (reader.readUint8() << 16) | (reader.readUint8() << 8) | reader.readUint8();
            if (mpq > 0) {
              tempoChanges.push({ tick, microsecondsPerBeat: mpq });
            }
          } else if (metaType === 0x58 && metaLen >= 2) {
            timeSigNum = reader.readUint8();
            timeSigDen = 1 << reader.readUint8();
          }

          reader.seek(metaEnd);
          continue;
        }

        if (status === 0xf0 || status === 0xf7) {
          // SysEx event
          const sysexLen = reader.readVLQ();
          reader.seek(Math.min(chunkEnd, reader.pos + sysexLen));
          continue;
        }

        const eventType = status & 0xf0;
        const channel = status & 0x0f;

        if (eventType === 0xc0 || eventType === 0xd0) {
          reader.readUint8(); // 1 data byte
        } else if (eventType === 0xb0) {
          // Control Change — handle CC64 Sustain Pedal for silky, non-choppy piano playback!
          const cc = reader.readUint8();
          const val = reader.readUint8();
          if (cc === 64) {
            if (val >= 64) {
              pedalDownByChannel.add(channel);
            } else {
              pedalDownByChannel.delete(channel);
              for (const [k, sNote] of [...sustainedNotes.entries()]) {
                if (sNote.channel === channel) {
                  sustainedNotes.delete(k);
                  finishNote(sNote, tick);
                }
              }
            }
          }
        } else if (eventType === 0x90 || eventType === 0x80) {
          const midi = reader.readUint8();
          const velocity = reader.readUint8();
          const key = `${channel}:${midi}`;

          if (eventType === 0x90 && velocity > 0) {
            const prevSustained = sustainedNotes.get(key);
            if (prevSustained) {
              sustainedNotes.delete(key);
              finishNote(prevSustained, tick);
            }
            const prev = openNotes.get(key);
            if (prev) {
              finishNote(prev, tick);
            }
            openNotes.set(key, { startTick: tick, channel, midi });
          } else {
            const prev = openNotes.get(key);
            if (prev) {
              openNotes.delete(key);
              if (pedalDownByChannel.has(channel)) {
                sustainedNotes.set(key, prev);
              } else {
                finishNote(prev, tick);
              }
            }
          }
        } else {
          // 2 data bytes (0xA0, 0xE0)
          reader.readUint8();
          reader.readUint8();
        }
      }

      // Close any dangling or pedaled notes at track end
      for (const prev of openNotes.values()) {
        finishNote(prev, Math.max(prev.startTick + ticksPerQuarter / 2, tick));
      }
      for (const prev of sustainedNotes.values()) {
        finishNote(prev, Math.max(prev.startTick + ticksPerQuarter / 2, tick));
      }

      allTrackNotes.push(trackNotes);
      reader.seek(chunkEnd);
    }

    // Sort & deduplicate tempo changes by tick
    tempoChanges.sort((a, b) => a.tick - b.tick);
    const dedupTempos: TempoChange[] = [];
    for (const tc of tempoChanges) {
      if (dedupTempos.length > 0 && dedupTempos[dedupTempos.length - 1].tick === tc.tick) {
        dedupTempos[dedupTempos.length - 1] = tc;
      } else {
        dedupTempos.push(tc);
      }
    }

    // Build tick -> seconds converter honoring the exact MIDI Tempo Map
    const tempoSegments: { tick: number; sec: number; mpq: number }[] = [];
    let accSec = 0;
    let prevTick = 0;
    let prevMpq = dedupTempos[0].microsecondsPerBeat;
    for (const tc of dedupTempos) {
      const dt = tc.tick - prevTick;
      accSec += (dt / ticksPerQuarter) * (prevMpq / 1_000_000);
      tempoSegments.push({ tick: tc.tick, sec: accSec, mpq: tc.microsecondsPerBeat });
      prevTick = tc.tick;
      prevMpq = tc.microsecondsPerBeat;
    }

    const tickToSec = (targetTick: number): number => {
      let seg = tempoSegments[0];
      for (let i = 1; i < tempoSegments.length; i++) {
        if (tempoSegments[i].tick <= targetTick) {
          seg = tempoSegments[i];
        } else {
          break;
        }
      }
      return seg.sec + ((targetTick - seg.tick) / ticksPerQuarter) * (seg.mpq / 1_000_000);
    };

    // Pick best lead melody track (non-percussion channel 9, preferring right-hand/vocal register C4..C6)
    const candidateTracks = allTrackNotes
      .map((notes, idx) => ({
        idx,
        notes: notes.filter((n) => n.channel !== 9),
      }))
      .filter((t) => t.notes.length > 0);

    if (candidateTracks.length === 0) {
      return { ok: false, error: '该 MIDI 文件中没有找到可用的钢琴/旋律音符轨' };
    }

    let bestTrack = candidateTracks[0];
    let bestScore = -Infinity;
    for (const tr of candidateTracks) {
      const avgPitch = tr.notes.reduce((s, n) => s + n.midi, 0) / tr.notes.length;
      const inLeadRange = avgPitch >= 58 && avgPitch <= 84 ? 30 : 0;
      const countBonus = Math.min(40, tr.notes.length * 0.25);
      const score = inLeadRange + avgPitch * 0.5 + countBonus;
      if (score > bestScore) {
        bestScore = score;
        bestTrack = tr;
      }
    }

    // Extract clean single-hand top-voice melody + preserve lower harmony notes as accompaniment
    const sortedNotes = [...bestTrack.notes].sort(
      (a, b) => a.startTick - b.startTick || b.midi - a.midi,
    );

    const melodyNotes: {
      midi: number;
      startSec: number;
      lastRollSec: number;
      durationSec: number;
      startTick: number;
      endTick: number;
    }[] = [];
    const rawAccompanimentNotes: { midi: number; startSec: number; durationSec: number }[] = [];

    for (const n of sortedNotes) {
      const startSec = tickToSec(n.startTick);
      const endSec = tickToSec(n.endTick);
      const durationSec = Math.max(0.08, endSec - startSec);

      const prev = melodyNotes[melodyNotes.length - 1];
      if (prev) {
        const dtFromPrev = startSec - prev.lastRollSec;
        const totalRollSpan = startSec - prev.startSec;
        const prevEndSec = prev.startSec + prev.durationSec;
        const isSimultaneous = totalRollSpan < 0.042;
        // Detect rolled arpeggio chords (e.g. 3–5 note 39ms harp rolls like Castle in the Sky's 2-3-5-7):
        // consecutive notes start within 95ms (total roll <= 220ms), sustain together as a chord, and
        // either ascend to the top voice or release together. Lower rolled notes move to accompaniment!
        const isRolledChord =
          dtFromPrev < 0.095 &&
          totalRollSpan < 0.22 &&
          prevEndSec > startSec + 0.12 &&
          (n.midi > prev.midi || Math.abs(prevEndSec - endSec) < 0.12);

        if (isSimultaneous || isRolledChord) {
          if (n.midi > prev.midi) {
            rawAccompanimentNotes.push({
              midi: prev.midi,
              startSec: prev.lastRollSec,
              durationSec: Math.max(0.08, prevEndSec - prev.lastRollSec),
            });
            prev.midi = n.midi;
            prev.durationSec = Math.max(prev.durationSec, endSec - prev.startSec);
            prev.endTick = Math.max(prev.endTick, n.endTick);
          } else {
            rawAccompanimentNotes.push({ midi: n.midi, startSec, durationSec });
          }
          prev.lastRollSec = startSec;
          continue;
        }
      }

      melodyNotes.push({
        midi: n.midi,
        startSec,
        lastRollSec: startSec,
        durationSec,
        startTick: n.startTick,
        endTick: n.endTick,
      });
    }

    // Also harvest original left-hand accompaniment from any secondary non-drum tracks!
    for (const tr of candidateTracks) {
      if (tr.idx === bestTrack.idx) continue;
      for (const n of tr.notes) {
        const startSec = tickToSec(n.startTick);
        const endSec = tickToSec(n.endTick);
        rawAccompanimentNotes.push({
          midi: n.midi,
          startSec,
          durationSec: Math.max(0.1, endSec - startSec),
        });
      }
    }

    if (melodyNotes.length === 0) {
      return { ok: false, error: '未能从 MIDI 轨道提取有效旋律音符' };
    }

    // Normalize leading silence so 1× starts immediately without 10 seconds of dead air
    const firstStartSec = melodyNotes[0].startSec;
    const firstStartTick = melodyNotes[0].startTick;

    // Optional smart transposition to minimize black keys for beginners
    const rawMidis = melodyNotes.map((n) => n.midi);
    const transposeSemitones = options.keepOriginalKey ? 0 : computeBestBeginnerTranspose(rawMidis);

    // Fold extreme octaves cleanly into comfortable piano singing range [48..84] (C3..C6)
    const shiftedMidis = rawMidis.map((m) => m + transposeSemitones);
    const avgShifted = shiftedMidis.reduce((s, m) => s + m, 0) / shiftedMidis.length;
    let octaveAdjust = 0;
    if (avgShifted < 57) octaveAdjust = 12;
    if (avgShifted > 81) octaveAdjust = -12;

    const totalShift = transposeSemitones + octaveAdjust;
    const originalBpm = Math.round(60_000_000 / tempoSegments[0].mpq);
    const beatsPerBar = (timeSigNum * 4) / timeSigDen;
    const ticksPerBar = ticksPerQuarter * beatsPerBar;

    // Build ScoreMeasures preserving EXACT MIDI timestamps for 1× playback!
    const measuresMap = new Map<number, ScoreNote[]>();
    const stepRelEndTick = new Map<number, number>();
    const playableSteps: ScoreNote[] = [];

    let minMidi = Infinity;
    let maxMidi = -Infinity;
    let blackKeyCount = 0;

    for (let i = 0; i < melodyNotes.length; i++) {
      const mNote = melodyNotes[i];
      // Fold extreme right-hand outliers cleanly into C4..C6 (60..84) so all 15 white keys stay zero-scroll
      let finalMidi = mNote.midi + totalShift;
      while (finalMidi > 84) finalMidi -= 12;
      while (finalMidi < 60) finalMidi += 12;
      if (finalMidi < minMidi) minMidi = finalMidi;
      if (finalMidi > maxMidi) maxMidi = finalMidi;
      if (isBlackKey(finalMidi)) blackKeyCount += 1;

      const relTick = mNote.startTick - firstStartTick;
      const relEndTick = Math.max(relTick + 1, mNote.endTick - firstStartTick);
      const barIndex = Math.max(0, Math.floor(relTick / ticksPerBar));
      const beatOffsetInBar = Math.max(
        0,
        Math.min(beatsPerBar - 0.125, (relTick - barIndex * ticksPerBar) / ticksPerQuarter),
      );
      const rawBeatDur = (mNote.endTick - mNote.startTick) / ticksPerQuarter;
      const beatDuration = Math.max(0.25, Math.round(rawBeatDur * 4) / 4);

      const step: ScoreNote = {
        stepIndex: playableSteps.length,
        midis: [finalMidi],
        duration: beatDuration,
        beatOffset: beatOffsetInBar,
        visualBeats: Math.max(0.22, rawBeatDur),
        isRest: false,
        displayLabels: [formatJianpuPlain(midiToJianpu(finalMidi))],
        exactStartSec: Math.max(0, mNote.startSec - firstStartSec),
        exactDurationSec: mNote.durationSec,
      };

      stepRelEndTick.set(step.stepIndex, relEndTick);
      playableSteps.push(step);
      const list = measuresMap.get(barIndex) ?? [];
      list.push(step);
      measuresMap.set(barIndex, list);
    }

    const nonEmptyBars = [...measuresMap.keys()].sort((a, b) => a - b);
    // Preserve up to 4 consecutive intermediate continuation bars between melody onsets so
    // cross-bar long notes and interludes (e.g. Take Me Higher 8-beat 5, Canon 4-bar interlude) show truthfully!
    const orderedBarKeys: number[] = [];
    for (let k = 0; k < nonEmptyBars.length; k++) {
      const b0 = nonEmptyBars[k];
      orderedBarKeys.push(b0);
      if (k + 1 < nonEmptyBars.length) {
        const b1 = nonEmptyBars[k + 1];
        const emptyGap = b1 - b0 - 1;
        const keepEmpty = Math.min(4, emptyGap);
        for (let e = 1; e <= keepEmpty; e++) {
          orderedBarKeys.push(b0 + e);
        }
      }
    }
    if (nonEmptyBars.length > 0 && playableSteps.length > 0) {
      const lastBarKey = nonEmptyBars[nonEmptyBars.length - 1];
      const lastStepEndTick = stepRelEndTick.get(playableSteps[playableSteps.length - 1].stepIndex) ?? 0;
      if (lastStepEndTick > (lastBarKey + 1) * ticksPerBar + ticksPerQuarter * 0.25) {
        orderedBarKeys.push(lastBarKey + 1);
      }
    }

    let activeSustainNote: ScoreNote | null = null;
    let activeSustainEndTick = 0;

    const measures: ScoreMeasure[] = orderedBarKeys.map((barKey, idx) => {
      const notes = measuresMap.get(barKey) ?? [];
      const barStartTick = barKey * ticksPerBar;
      const barEndTick = (barKey + 1) * ticksPerBar;

      let sustainTailBeats: number | undefined;
      if (activeSustainNote && activeSustainEndTick > barStartTick + ticksPerQuarter * 0.2) {
        activeSustainNote.tiesForward = true;
        const firstNoteBeat = notes.length > 0 ? (notes[0].beatOffset ?? 0) : beatsPerBar;
        const rawTailBeats = (activeSustainEndTick - barStartTick) / ticksPerQuarter;
        const clampedTail =
          firstNoteBeat > 0.12 ? Math.min(beatsPerBar, rawTailBeats, firstNoteBeat - 0.04) : 0;
        if (clampedTail >= 0.22) {
          sustainTailBeats = clampedTail;
        }
      }

      // Clamp each note's visualBeats so adjacent capsules never collide while preserving true hold/pause proportions
      for (let i = 0; i < notes.length; i++) {
        const cur = notes[i];
        const start = cur.beatOffset ?? 0;
        const nextStart = i + 1 < notes.length ? (notes[i + 1].beatOffset ?? beatsPerBar) : beatsPerBar;
        const maxAvailable = Math.max(0.18, nextStart - start - 0.04);
        cur.visualBeats = Math.max(0.18, Math.min(cur.visualBeats ?? cur.duration, maxAvailable));
      }

      if (notes.length > 0) {
        const lastNote = notes[notes.length - 1];
        const endTick = stepRelEndTick.get(lastNote.stepIndex) ?? 0;
        if (endTick > barEndTick + ticksPerQuarter * 0.2) {
          lastNote.tiesForward = true;
          activeSustainNote = lastNote;
          activeSustainEndTick = endTick;
        } else {
          activeSustainNote = null;
          activeSustainEndTick = 0;
        }
      } else if (activeSustainEndTick <= barEndTick + ticksPerQuarter * 0.2) {
        activeSustainNote = null;
        activeSustainEndTick = 0;
      }

      return {
        index: idx,
        totalBeats: beatsPerBar,
        notes,
        ...(sustainTailBeats ? { sustainTailBeats } : {}),
      };
    });

    // Build transposed original left-hand accompaniment events (soft velocity so lead shines).
    // For single-track melody MIDIs with no secondary track, automatically infer warm per-measure
    // left-hand piano chords so every song still sounds lush and complete!
    let midiAccompaniment: AccompanimentEvent[] = rawAccompanimentNotes
      .filter((n) => n.startSec >= firstStartSec - 0.1)
      .map((n) => ({
        midis: [Math.max(36, Math.min(72, n.midi + totalShift))],
        startSec: Math.max(0, n.startSec - firstStartSec),
        durationSec: Math.min(5.0, n.durationSec),
        velocity: 0.36,
      }))
      .sort((a, b) => a.startSec - b.startSec);

    const hasOriginalAcc = midiAccompaniment.length > 0;
    if (!hasOriginalAcc) {
      const beatSec = 60 / Math.max(40, originalBpm);
      const inferredEvents: AccompanimentEvent[] = [];
      for (const m of measures) {
        if (m.notes.length === 0) continue;
        const chordSym = inferMeasureChordSymbol(m.notes);
        if (!chordSym) continue;
        m.chords = [chordSym];
        const firstNote = m.notes[0];
        const barStartSec = Math.max(
          0,
          (firstNote.exactStartSec ?? m.index * beatsPerBar * beatSec) -
            (firstNote.beatOffset ?? 0) * beatSec,
        );
        inferredEvents.push(
          ...generateMeasureAccompaniment([chordSym], barStartSec, beatsPerBar, beatSec, 'ballad', originalBpm),
        );
      }
      midiAccompaniment = inferredEvents.sort((a, b) => a.startSec - b.startSec);
    }

    // Auto-mark a ~50s high-density climax highlight window for long imported MIDI files (> 75s)
    const totalSongSec =
      playableSteps.length > 0
        ? (playableSteps[playableSteps.length - 1].exactStartSec ?? 0) +
          (playableSteps[playableSteps.length - 1].exactDurationSec ?? 0.5)
        : 0;
    let hasHighlightVersion = false;
    if (totalSongSec > 75 && measures.length >= 24) {
      const windowBars = Math.min(20, Math.floor(measures.length * 0.45));
      let bestStart = 0;
      let bestDensity = -1;
      for (let i = 0; i <= measures.length - windowBars; i++) {
        let density = 0;
        for (let j = i; j < i + windowBars; j++) {
          density += measures[j].notes.length;
        }
        if (density > bestDensity) {
          bestDensity = density;
          bestStart = i;
        }
      }
      for (let j = bestStart; j < bestStart + windowBars; j++) {
        measures[j].inHighlight = true;
      }
      hasHighlightVersion = true;
    }

    const title = options.title?.replace(/\.(mid|midi)$/i, '').trim() || '导入的 MIDI 曲目';
    const transposeLabel =
      totalShift === 0
        ? '保持原调'
        : `已智能移调 ${totalShift > 0 ? `+${totalShift}` : totalShift} 半音（减少黑键）`;
    const accLabel = hasOriginalAcc
      ? '含原版左手伴奏轨'
      : midiAccompaniment.length > 0
        ? '已自动配左手钢琴和弦伴奏'
        : '单轨主旋律';

    const song: Song = {
      id: `midi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      subtitle: `MIDI 原速 · ${originalBpm} BPM · ${accLabel}`,
      artist: '本地 MIDI 导入',
      category: '我的导入',
      bpm: originalBpm,
      timeSignature: `${timeSigNum}/${timeSigDen}`,
      difficulty: '自定义',
      tip: `1× 严格保留原 MIDI 精确时间轴（${originalBpm} BPM），${transposeLabel}，${accLabel}`,
      builtin: false,
      rawText: '',
      measures,
      playableSteps,
      midiAccompaniment: midiAccompaniment.length > 0 ? midiAccompaniment : undefined,
      hasHighlightVersion,
      minMidi,
      maxMidi,
      usesAccidentals: blackKeyCount > 0,
      sourceKind: 'midi',
      rhythmReport: {
        expectedBeatsPerBar: beatsPerBar,
        offBeatMeasures: [],
        rhythmQuality: 'exact',
        totalDurationSec: totalSongSec,
      },
    };

    return {
      ok: true,
      song,
      originalBpm,
      transposeSemitones: totalShift,
      trackCount: candidateTracks.length,
      selectedTrackIndex: bestTrack.idx,
      blackKeyCount,
    };
  } catch (err) {
    return {
      ok: false,
      error: `MIDI 文件解析出错：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
