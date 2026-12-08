import { parseChordSymbol } from './chords';
import { resolvePlayheadPosition, type NoteAnchor, type SongTimeline } from './scheduler';
import type { ScoreNote, Song } from './scoreParser';

export interface CasualNoteVoice {
  midi: number;
  velocity: number;
  durationSec: number;
  isMelody?: boolean;
}

export interface CasualTapStep {
  stepIndex: number;
  startSec: number;
  durationSec: number;
  measureIndex: number;
  /** Exact visual left percentage inside `.measure-track` (0..96) */
  leftPct: number;
  /** Visual width percentage inside `.measure-track` */
  widthPct: number;
  /** True when this tap contains only left-hand accompaniment notes (rendered as a subtle dot) */
  isAccompanimentOnly: boolean;
  /** Optional linked right-hand melody ScoreNote (for Jianpu rendering) */
  melodyNote?: ScoreNote;
  /** All simultaneous RH + LH voices that sound instantaneously on this tap (zero delayed runaway notes!) */
  voices: CasualNoteVoice[];
}

export interface CasualFlow {
  steps: CasualTapStep[];
  byMeasure: Map<number, CasualTapStep[]>;
  anchors: NoteAnchor[];
  totalDurationSec: number;
}

interface RawTimedVoice {
  startSec: number;
  durationSec: number;
  midi: number;
  velocity: number;
  isMelody: boolean;
  melodyNote?: ScoreNote;
  measureIndex?: number;
  leftPct?: number;
}

/**
 * Pure Touch Pianist Event-Slicing Engine for Casual (随心) Mode:
 * - Merges BOTH right-hand melody and left-hand accompaniment into one unified chronological tap flow.
 * - Simultaneous notes (within 48ms) collapse into a SINGLE tap: pressing once plays the exact chord/melody
 *   for that moment with ZERO runaway delayed accompaniment!
 * - Long right-hand rests (4–13s gaps in Canon, Moonlight Sonata, Castle in the Sky, Date) are naturally
 *   filled by the authentic left-hand piano arpeggios, eliminating dead-air pauses completely.
 */
export function buildCasualFlow(song: Song, timeline: SongTimeline): CasualFlow {
  const raw: RawTimedVoice[] = [];
  const anchorByStep = new Map<number, NoteAnchor>();
  for (const a of timeline.noteAnchors) {
    anchorByStep.set(a.stepIndex, a);
  }

  // 1. Collect all right-hand melody notes with their exact DOM anchor coordinates
  for (const ev of timeline.events) {
    const scoreNote = song.playableSteps[ev.stepIndex];
    const anchor = anchorByStep.get(ev.stepIndex);
    for (const midi of ev.midis) {
      raw.push({
        startSec: ev.startSec,
        durationSec: ev.durationSec,
        midi,
        velocity: 0.86,
        isMelody: true,
        melodyNote: scoreNote,
        measureIndex: anchor?.measureIndex,
        leftPct: anchor?.leftPct,
      });
    }
  }

  // 2. Collect all left-hand accompaniment notes (MIDI track or chord arpeggio)
  for (const acc of timeline.accompanimentEvents) {
    for (const midi of acc.midis) {
      raw.push({
        startSec: acc.startSec,
        durationSec: acc.durationSec,
        midi,
        velocity: acc.velocity,
        isMelody: false,
      });
    }
  }

  if (raw.length === 0) {
    return { steps: [], byMeasure: new Map(), anchors: [], totalDurationSec: 0 };
  }

  // Sort chronologically; melody first at equal timestamps so it anchors cleanly
  raw.sort((a, b) => a.startSec - b.startSec || (b.isMelody ? 1 : 0) - (a.isMelody ? 1 : 0));

  // 2.5 Option 2 Steady-Pulse Gap Filler:
  // Ensure NO dead-air gaps (> 1.35 beats) remain on held long notes or rests in either text or MIDI songs,
  // by inserting gentle left-hand harmonic arpeggio pulses right on the beat grid.
  const beatSec = Math.max(0.28, timeline.beatSecAt1x || 0.6);
  const initialTimes: number[] = [];
  for (const item of raw) {
    if (initialTimes.length === 0 || item.startSec - initialTimes[initialTimes.length - 1] > 0.048) {
      initialTimes.push(item.startSec);
    }
  }

  let fallbackChordArp: number[] = [48, 55, 60, 52]; // Warm C-major default cushion
  const fillVoices: RawTimedVoice[] = [];
  for (let i = 0; i < initialTimes.length - 1; i++) {
    const t0 = initialTimes[i];
    const t1 = initialTimes[i + 1];
    const gap = t1 - t0;
    if (gap <= beatSec * 1.35 || gap > beatSec * 16) continue;

    const resolved0 = resolvePlayheadPosition(timeline.measureSpans, t0);
    const mIdx = resolved0?.measureIndex ?? 0;
    const chordSym = song.measures[mIdx]?.chords?.[0];
    if (chordSym) {
      const parsed = parseChordSymbol(chordSym);
      if (parsed) fallbackChordArp = [...parsed.arp];
    } else {
      // Derive warm harmonic cushion from nearest preceding bass/accompaniment note
      const nearAcc = timeline.accompanimentEvents.find(
        (a) => a.startSec <= t0 + 0.05 && a.startSec >= t0 - beatSec * 4,
      );
      if (nearAcc && nearAcc.midis.length > 0) {
        const root = Math.max(40, Math.min(55, nearAcc.midis[0]));
        fallbackChordArp = [root, root + 7, root + 12, root + 7];
      }
    }

    let stepIdx = 1;
    let fillT = t0 + beatSec;
    while (fillT <= t1 - beatSec * 0.45 && stepIdx <= 12) {
      const pitch = fallbackChordArp[stepIdx % fallbackChordArp.length];
      fillVoices.push({
        startSec: fillT,
        durationSec: Math.min(1.1, beatSec * 1.15),
        midi: pitch,
        velocity: 0.29,
        isMelody: false,
      });
      stepIdx += 1;
      fillT += beatSec;
    }
  }

  if (fillVoices.length > 0) {
    raw.push(...fillVoices);
    raw.sort((a, b) => a.startSec - b.startSec || (b.isMelody ? 1 : 0) - (a.isMelody ? 1 : 0));
  }

  // 3. Cluster simultaneous voices (within 48ms) into single Touch Pianist tap events
  const clusters: RawTimedVoice[][] = [];
  for (const item of raw) {
    const prevCluster = clusters[clusters.length - 1];
    if (prevCluster && item.startSec - prevCluster[0].startSec <= 0.048) {
      prevCluster.push(item);
    } else {
      clusters.push([item]);
    }
  }

  const steps: CasualTapStep[] = [];
  const byMeasure = new Map<number, CasualTapStep[]>();

  for (let i = 0; i < clusters.length; i++) {
    const group = clusters[i];
    const melodyVoice = group.find((v) => v.isMelody);
    const startSec = melodyVoice ? melodyVoice.startSec : group[0].startSec;

    // Deduplicate identical MIDI pitches within the same cluster (keep louder voice)
    const voiceByMidi = new Map<number, CasualNoteVoice>();
    for (const v of group) {
      const existing = voiceByMidi.get(v.midi);
      if (!existing || v.velocity > existing.velocity) {
        voiceByMidi.set(v.midi, {
          midi: v.midi,
          velocity: v.velocity,
          durationSec: Math.max(0.12, v.durationSec),
          isMelody: v.isMelody,
        });
      }
    }
    const voices = [...voiceByMidi.values()];
    const maxDur = voices.reduce((m, v) => Math.max(m, v.durationSec), 0.25);

    let measureIndex = melodyVoice?.measureIndex;
    let leftPct = melodyVoice?.leftPct;

    if (typeof measureIndex !== 'number' || typeof leftPct !== 'number') {
      const resolved = resolvePlayheadPosition(timeline.measureSpans, startSec);
      measureIndex = resolved?.measureIndex ?? 0;
      leftPct = Math.max(0.5, Math.min(94, (resolved?.progress ?? 0) * 100));
    }

    const step: CasualTapStep = {
      stepIndex: i,
      startSec,
      durationSec: maxDur,
      measureIndex,
      leftPct,
      widthPct: 6,
      isAccompanimentOnly: !melodyVoice,
      melodyNote: melodyVoice?.melodyNote,
      voices,
    };

    steps.push(step);
    const list = byMeasure.get(measureIndex) ?? [];
    list.push(step);
    byMeasure.set(measureIndex, list);
  }

  // 4. Compute clean non-overlapping visual widths inside each measure
  for (const [, list] of byMeasure) {
    list.sort((a, b) => a.leftPct - b.leftPct || a.stepIndex - b.stepIndex);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      const nextLeft = i + 1 < list.length ? list[i + 1].leftPct : 100;
      const available = Math.max(2.6, nextLeft - cur.leftPct - 0.6);
      if (cur.isAccompanimentOnly) {
        cur.widthPct = Math.max(2.6, Math.min(5.2, available));
      } else {
        const spanBeats = cur.melodyNote?.visualBeats ?? cur.melodyNote?.duration ?? 0.5;
        const barBeats = Math.max(1, song.measures[cur.measureIndex]?.totalBeats ?? timeline.beatsPerBar);
        const idealPct = (spanBeats / barBeats) * 100;
        cur.widthPct = Math.max(3.4, Math.min(idealPct, available));
      }
    }
  }

  const anchors: NoteAnchor[] = steps.map((s) => ({
    stepIndex: s.stepIndex,
    measureIndex: s.measureIndex,
    leftPct: s.leftPct,
    startSec: s.startSec,
    durationSec: s.durationSec,
  }));

  const last = steps[steps.length - 1];
  const totalDurationSec = last ? last.startSec + last.durationSec : timeline.totalDurationSec;

  return { steps, byMeasure, anchors, totalDurationSec };
}

/**
 * Pure Melody Sing-Along Flow (Option 1) for Casual (随心) Mode:
 * - Strictly 1 tap = 1 right-hand melody note (ZERO accompaniment-only `•` interruptions, ZERO rests).
 * - Every tap instantaneously blooms with any left-hand piano harmony occurring right at that moment
 *   (zero delayed runaway notes when the player pauses or slows down).
 * - Lets beginners play completely at their own internal singing rhythm with zero blank-space anxiety.
 */
export function buildCasualMelodyFlow(song: Song, timeline: SongTimeline): CasualFlow {
  const anchorByStep = new Map<number, NoteAnchor>();
  for (const a of timeline.noteAnchors) {
    anchorByStep.set(a.stepIndex, a);
  }

  const steps: CasualTapStep[] = [];
  const byMeasure = new Map<number, CasualTapStep[]>();
  const usedAccIdx = new Set<number>();

  for (let i = 0; i < timeline.events.length; i++) {
    const ev = timeline.events[i];
    const scoreNote = song.playableSteps[ev.stepIndex];
    const anchor = anchorByStep.get(ev.stepIndex);
    const prevStart = i > 0 ? timeline.events[i - 1].startSec : -Infinity;
    const isPhraseStart = i === 0 || ev.startSec - prevStart > 0.55;

    const voiceByMidi = new Map<number, CasualNoteVoice>();

    // 1. Primary singing melody voices (always bright & expressive on top)
    for (const midi of ev.midis) {
      voiceByMidi.set(midi, {
        midi,
        velocity: 0.88,
        durationSec: Math.max(0.24, ev.durationSec),
        isMelody: true,
      });
    }

    // 2. Instantaneous left-hand harmonic cushion (zero delayed runaway notes)
    const lookBack = isPhraseStart ? 0.22 : 0.085;
    const lookAhead = 0.075;
    for (let aIdx = 0; aIdx < timeline.accompanimentEvents.length; aIdx++) {
      const acc = timeline.accompanimentEvents[aIdx];
      if (acc.startSec < ev.startSec - lookBack) continue;
      if (acc.startSec > ev.startSec + lookAhead) break;
      if (usedAccIdx.has(aIdx)) continue;
      usedAccIdx.add(aIdx);
      for (const midi of acc.midis) {
        if (!voiceByMidi.has(midi)) {
          voiceByMidi.set(midi, {
            midi,
            velocity: Math.min(0.46, Math.max(0.26, acc.velocity)),
            durationSec: Math.max(0.55, acc.durationSec),
            isMelody: false,
          });
        }
      }
    }

    const voices = [...voiceByMidi.values()];
    const measureIndex = anchor?.measureIndex ?? 0;
    const leftPct = anchor?.leftPct ?? 0;

    const step: CasualTapStep = {
      stepIndex: i,
      startSec: ev.startSec,
      durationSec: Math.max(0.24, ev.durationSec),
      measureIndex,
      leftPct,
      widthPct: 8,
      isAccompanimentOnly: false,
      melodyNote: scoreNote,
      voices,
    };

    steps.push(step);
    const list = byMeasure.get(measureIndex) ?? [];
    list.push(step);
    byMeasure.set(measureIndex, list);
  }

  const anchors: NoteAnchor[] = steps.map((s) => ({
    stepIndex: s.stepIndex,
    measureIndex: s.measureIndex,
    leftPct: s.leftPct,
    startSec: s.startSec,
    durationSec: s.durationSec,
  }));

  const last = steps[steps.length - 1];
  const totalDurationSec = last ? last.startSec + last.durationSec : timeline.totalDurationSec;

  return { steps, byMeasure, anchors, totalDurationSec };
}
