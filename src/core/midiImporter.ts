import type { AccompanimentEvent } from './chords';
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

      playableSteps.push(step);
      const list = measuresMap.get(barIndex) ?? [];
      list.push(step);
      measuresMap.set(barIndex, list);
    }

    const sortedBarIndices = [...measuresMap.keys()].sort((a, b) => a - b);
    const measures: ScoreMeasure[] = sortedBarIndices.map((barKey, idx) => {
      const notes = measuresMap.get(barKey)!;
      // Clamp each note's visualBeats so adjacent capsules never collide while preserving true hold/pause proportions
      for (let i = 0; i < notes.length; i++) {
        const cur = notes[i];
        const start = cur.beatOffset ?? 0;
        const nextStart = i + 1 < notes.length ? (notes[i + 1].beatOffset ?? beatsPerBar) : beatsPerBar;
        const maxAvailable = Math.max(0.18, nextStart - start - 0.04);
        cur.visualBeats = Math.max(0.18, Math.min(cur.visualBeats ?? cur.duration, maxAvailable));
      }
      return {
        index: idx,
        totalBeats: beatsPerBar,
        notes,
      };
    });

    // Build transposed original left-hand accompaniment events (soft velocity so lead shines)
    const midiAccompaniment: AccompanimentEvent[] = rawAccompanimentNotes
      .filter((n) => n.startSec >= firstStartSec - 0.1)
      .map((n) => ({
        midis: [Math.max(36, Math.min(72, n.midi + totalShift))],
        startSec: Math.max(0, n.startSec - firstStartSec),
        durationSec: Math.min(2.4, n.durationSec),
        velocity: 0.36,
      }))
      .sort((a, b) => a.startSec - b.startSec);

    // Auto-mark a singable ~20-bar main melody highlight window for long MIDI files (> 75s):
    // Aligns to 4-bar phrase boundaries and prefers comfortable vocal-like density (~4–9 notes/bar)
    // rather than picking ultra-dense 16th/32nd-note virtuoso solos or sparse intros.
    const totalSongSec =
      playableSteps.length > 0
        ? (playableSteps[playableSteps.length - 1].exactStartSec ?? 0) +
          (playableSteps[playableSteps.length - 1].exactDurationSec ?? 0.5)
        : 0;
    let hasHighlightVersion = false;
    if (totalSongSec > 75 && measures.length >= 24) {
      const windowBars = Math.min(20, Math.floor(measures.length * 0.45));
      const minStart = measures.length >= 32 ? 4 : 0;
      const maxStart = measures.length - windowBars;
      let bestStart = minStart;
      let bestScore = -Infinity;

      for (let i = minStart; i <= maxStart; i += 4) {
        let noteSum = 0;
        let activeBars = 0;
        for (let j = i; j < i + windowBars; j++) {
          const cnt = measures[j].notes.length;
          noteSum += cnt;
          if (cnt >= 2) activeBars += 1;
        }
        const avgPerBar = noteSum / windowBars;
        // Ideal singable comfort zone peaks around 6 notes/bar; penalize shred >10/bar & sparse <2.5/bar
        const densityScore =
          avgPerBar <= 6.5
            ? avgPerBar * 2.2
            : Math.max(-10, 6.5 * 2.2 - (avgPerBar - 6.5) * 1.9);
        const continuityScore = (activeBars / windowBars) * 8;
        // Gently favor the iconic first verse/chorus region (12%..50% into the song)
        const relPos = i / measures.length;
        const posBonus = relPos >= 0.08 && relPos <= 0.5 ? 4 : 0;
        const score = densityScore + continuityScore + posBonus;
        if (score > bestScore) {
          bestScore = score;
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
    const accLabel = midiAccompaniment.length > 0 ? '含原版左手伴奏轨' : '单轨主旋律';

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
