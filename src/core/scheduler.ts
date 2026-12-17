import { generateMeasureAccompaniment, type AccompanimentEvent } from './chords';
import type { Song } from './scoreParser';

export interface TimelineEvent {
  stepIndex: number;
  midis: number[];
  /** Start offset in seconds from song start (after optional count-in) at 1× speed */
  startSec: number;
  /** Sounding duration in seconds at 1× speed */
  durationSec: number;
}

export interface MeasureTimeSpan {
  measureIndex: number;
  startSec: number;
  endSec: number;
  totalBeats: number;
}

export interface NoteAnchor {
  stepIndex: number;
  measureIndex: number;
  /** Exact visual left percentage inside `.measure-track` (0..96), matching DOM pill `left` */
  leftPct: number;
  /** Exact 1× start timestamp in seconds */
  startSec: number;
  /** Exact 1× sounding duration in seconds */
  durationSec: number;
}

export interface SongTimeline {
  events: TimelineEvent[];
  accompanimentEvents: AccompanimentEvent[];
  measureSpans: MeasureTimeSpan[];
  noteAnchors: NoteAnchor[];
  totalDurationSec: number;
  beatsPerBar: number;
  beatSecAt1x: number;
}

/**
 * Resolves a 1× song timestamp (seconds) into exact `{ measureIndex, leftPct }` (0.5..99.5)
 * anchored directly to each note's exact DOM horizontal position — guaranteeing ZERO drift
 * even across sparse bars, long rests, or MIDI tempo changes (e.g. "约会 デート" bar 6 -> 7).
 */
export function resolvePlayheadFromAnchors(
  anchors: NoteAnchor[],
  songTimeSec: number,
): { measureIndex: number; leftPct: number } | null {
  if (anchors.length === 0) return null;

  const first = anchors[0];
  if (songTimeSec <= first.startSec) {
    if (first.startSec > 0.05 && first.leftPct > 0.5) {
      const frac = Math.max(0, Math.min(1, songTimeSec / first.startSec));
      return { measureIndex: first.measureIndex, leftPct: 0.5 + frac * (first.leftPct - 0.5) };
    }
    return { measureIndex: first.measureIndex, leftPct: Math.max(0.5, first.leftPct) };
  }

  let lo = 0;
  let hi = anchors.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].startSec <= songTimeSec) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const a = anchors[idx];
  if (idx === anchors.length - 1) {
    const dur = Math.max(0.2, a.durationSec);
    const frac = Math.max(0, Math.min(1, (songTimeSec - a.startSec) / dur));
    const endPct = Math.min(99.5, a.leftPct + Math.max(8, (100 - a.leftPct) * 0.65));
    return { measureIndex: a.measureIndex, leftPct: a.leftPct + frac * (endPct - a.leftPct) };
  }

  const b = anchors[idx + 1];
  const gap = Math.max(0.001, b.startSec - a.startSec);
  const rel = Math.max(0, Math.min(gap, songTimeSec - a.startSec));

  if (a.measureIndex === b.measureIndex) {
    const frac = rel / gap;
    const leftPct = a.leftPct + frac * (b.leftPct - a.leftPct);
    return { measureIndex: a.measureIndex, leftPct: Math.max(0.5, Math.min(99.5, leftPct)) };
  }

  // Smooth cross-bar handoff at constant visual velocity, including intermediate continuation bars!
  const skippedBars = Math.max(0, b.measureIndex - a.measureIndex - 1);
  const distA = Math.max(4, 100 - a.leftPct);
  const distB = Math.max(2, b.leftPct);
  const totalDist = distA + skippedBars * 100 + distB;
  const travel = (rel / gap) * totalDist;

  if (travel <= distA) {
    const leftPct = a.leftPct + travel;
    return { measureIndex: a.measureIndex, leftPct: Math.max(0.5, Math.min(99.5, leftPct)) };
  }

  if (skippedBars > 0 && travel < distA + skippedBars * 100) {
    const midTravel = travel - distA;
    const midOffset = Math.min(skippedBars - 1, Math.floor(midTravel / 100));
    const leftPct = midTravel - midOffset * 100;
    return {
      measureIndex: a.measureIndex + 1 + midOffset,
      leftPct: Math.max(0.5, Math.min(99.5, leftPct)),
    };
  }

  const leftPct = travel - distA - skippedBars * 100;
  return { measureIndex: b.measureIndex, leftPct: Math.max(0.5, Math.min(99.5, leftPct)) };
}

/**
 * Resolves a 1× song timestamp (seconds) into exact `{ measureIndex, progress }` (0..1)
 * for smooth 60fps playhead rendering in proportional timeline mode.
 */
export function resolvePlayheadPosition(
  spans: MeasureTimeSpan[],
  songTimeSec: number,
): { measureIndex: number; progress: number } | null {
  if (spans.length === 0) return null;
  if (songTimeSec <= spans[0].startSec) {
    return { measureIndex: spans[0].measureIndex, progress: 0 };
  }
  const last = spans[spans.length - 1];
  if (songTimeSec >= last.endSec) {
    return { measureIndex: last.measureIndex, progress: 1 };
  }

  let lo = 0;
  let hi = spans.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].startSec <= songTimeSec) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const span = spans[idx];
  const dur = Math.max(0.001, span.endSec - span.startSec);
  const progress = Math.max(0, Math.min(1, (songTimeSec - span.startSec) / dur));
  return { measureIndex: span.measureIndex, progress };
}

function buildNoteAnchors(song: Song, events: TimelineEvent[], defaultBeats: number): NoteAnchor[] {
  const eventByStep = new Map<number, TimelineEvent>();
  for (const ev of events) {
    eventByStep.set(ev.stepIndex, ev);
  }

  const anchors: NoteAnchor[] = [];
  for (const measure of song.measures) {
    const totalBeats = Math.max(1, measure.totalBeats ?? defaultBeats);
    let fallbackCursor = 0;
    for (const note of measure.notes) {
      const startBeat = typeof note.beatOffset === 'number' ? note.beatOffset : fallbackCursor;
      if (!note.isRest && note.stepIndex >= 0) {
        const ev = eventByStep.get(note.stepIndex);
        if (ev) {
          const leftPct = Math.max(0, Math.min(96, (startBeat / totalBeats) * 100));
          anchors.push({
            stepIndex: note.stepIndex,
            measureIndex: measure.index,
            leftPct,
            startSec: ev.startSec,
            durationSec: ev.durationSec,
          });
        }
      }
      fallbackCursor += note.duration;
    }
  }
  return anchors;
}

export function parseTimeSignatureBeats(timeSignature: string): number {
  const match = timeSignature.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) return 4;
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 4;
  return (num * 4) / den;
}

/**
 * Deterministically builds a song's 1× real-time timeline in seconds for BOTH:
 * - Right-hand lead melody (`events`)
 * - Left-hand piano accompaniment (`accompanimentEvents` — either exact dual-track MIDI backing or chord arpeggio)
 */
export function buildSongTimeline(song: Song, overrideBpm?: number): SongTimeline {
  const effectiveBpm = overrideBpm ?? song.bpm;
  const beatSec = 60 / effectiveBpm;
  const beatsPerBar = parseTimeSignatureBeats(song.timeSignature);
  const events: TimelineEvent[] = [];
  const accompanimentEvents: AccompanimentEvent[] = [];

  const hasExactTiming = song.playableSteps.some(
    (s) => typeof s.exactStartSec === 'number' && typeof s.exactDurationSec === 'number',
  );

  if (hasExactTiming) {
    const bpmScale = overrideBpm && song.bpm > 0 ? song.bpm / overrideBpm : 1;
    let maxEnd = 0;
    for (const step of song.playableSteps) {
      const startSec = (step.exactStartSec ?? 0) * bpmScale;
      const durationSec = Math.max(0.06, (step.exactDurationSec ?? 0.25) * bpmScale);
      events.push({
        stepIndex: step.stepIndex,
        midis: step.midis,
        startSec,
        durationSec,
      });
      if (startSec + durationSec > maxEnd) {
        maxEnd = startSec + durationSec;
      }
    }

    if (song.midiAccompaniment && song.midiAccompaniment.length > 0) {
      for (const acc of song.midiAccompaniment) {
        accompanimentEvents.push({
          midis: acc.midis,
          startSec: acc.startSec * bpmScale,
          durationSec: Math.max(0.08, acc.durationSec * bpmScale),
          velocity: acc.velocity,
        });
      }
      accompanimentEvents.sort((a, b) => a.startSec - b.startSec);
    }

    const measureSpans: MeasureTimeSpan[] = [];
    for (let i = 0; i < song.measures.length; i++) {
      const m = song.measures[i];
      const totalBeats = Math.max(1, m.totalBeats ?? beatsPerBar);
      const timedNotes = m.notes.filter((n) => !n.isRest && typeof n.exactStartSec === 'number');
      let startSec = 0;
      let endSec = totalBeats * beatSec;

      if (timedNotes.length > 0) {
        const first = timedNotes[0];
        const last = timedNotes[timedNotes.length - 1];
        const firstStart = (first.exactStartSec ?? 0) * bpmScale;
        const firstBeat = first.beatOffset ?? 0;
        const lastStart = (last.exactStartSec ?? 0) * bpmScale;
        const lastBeat = last.beatOffset ?? firstBeat;
        let localBeatSec = beatSec;
        if (lastBeat - firstBeat >= 0.45 && lastStart > firstStart + 0.02) {
          const est = (lastStart - firstStart) / (lastBeat - firstBeat);
          if (est >= 0.15 && est <= 2.5) {
            localBeatSec = est;
          }
        }
        startSec = Math.max(0, firstStart - firstBeat * localBeatSec);
        endSec = Math.max(
          startSec + totalBeats * localBeatSec,
          lastStart + Math.max(0.08, (last.exactDurationSec ?? 0.25) * bpmScale),
        );
      } else if (measureSpans.length > 0) {
        startSec = measureSpans[measureSpans.length - 1].endSec;
        endSec = startSec + totalBeats * beatSec;
      }

      if (measureSpans.length > 0) {
        const prev = measureSpans[measureSpans.length - 1];
        if (startSec < prev.startSec + 0.05) {
          startSec = prev.endSec;
        } else {
          prev.endSec = startSec;
        }
        if (endSec <= startSec + 0.05) {
          endSec = startSec + totalBeats * beatSec;
        }
      }

      measureSpans.push({
        measureIndex: m.index,
        startSec,
        endSec,
        totalBeats,
      });
    }

    if (measureSpans.length > 0) {
      const lastSpan = measureSpans[measureSpans.length - 1];
      if (maxEnd > lastSpan.endSec) {
        lastSpan.endSec = maxEnd;
      }
    }

    return {
      events,
      accompanimentEvents,
      measureSpans,
      noteAnchors: buildNoteAnchors(song, events, beatsPerBar),
      totalDurationSec: maxEnd,
      beatsPerBar,
      beatSecAt1x: beatSec,
    };
  }

  let cursorBeats = 0;
  const measureSpans: MeasureTimeSpan[] = [];
  for (const measure of song.measures) {
    const measureStartBeats = cursorBeats;
    let measureBeats = 0;

    for (const note of measure.notes) {
      const durBeats = Math.max(0.125, note.duration);
      if (!note.isRest && note.midis.length > 0) {
        events.push({
          stepIndex: note.stepIndex,
          midis: note.midis,
          startSec: cursorBeats * beatSec,
          durationSec: Math.max(0.07, durBeats * beatSec * 0.9),
        });
      }
      cursorBeats += durBeats;
      measureBeats += durBeats;
    }

    const totalBeats = Math.max(1, measure.totalBeats ?? (measureBeats || beatsPerBar));
    measureSpans.push({
      measureIndex: measure.index,
      startSec: measureStartBeats * beatSec,
      endSec: (measureStartBeats + totalBeats) * beatSec,
      totalBeats,
    });

    if (measure.chords && measure.chords.length > 0 && measureBeats > 0) {
      const barAcc = generateMeasureAccompaniment(
        measure.chords,
        measureStartBeats * beatSec,
        measureBeats,
        beatSec,
        song.accompanimentStyle ?? 'ballad',
        effectiveBpm,
      );
      accompanimentEvents.push(...barAcc);
    }
  }

  accompanimentEvents.sort((a, b) => a.startSec - b.startSec);

  return {
    events,
    accompanimentEvents,
    measureSpans,
    noteAnchors: buildNoteAnchors(song, events, beatsPerBar),
    totalDurationSec: cursorBeats * beatSec,
    beatsPerBar,
    beatSecAt1x: beatSec,
  };
}

export function formatDurationMMSS(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export interface SchedulerAudioAdapter {
  getCurrentTime: () => number;
  scheduleNote: (midi: number, startTime: number, durationSec: number, velocity?: number) => void;
  scheduleMetronomeClick: (startTime: number, isDownbeat: boolean) => void;
  stopAll: () => void;
}

export interface SchedulerCallbacks {
  onActiveEventChange: (event: TimelineEvent | null) => void;
  onTimeUpdate?: (songTimeAt1x: number | null) => void;
  onCountInBeat?: (beat: number, total: number) => void;
  onComplete: () => void;
}

export type SchedulerState = 'idle' | 'playing' | 'paused';

export interface SchedulerStartOptions {
  speed?: number;
  overrideBpm?: number;
  metronome?: boolean;
  accompaniment?: boolean;
  /** Optional 0-based playable step index to start demonstrating from */
  startFromStep?: number;
  /** Optional exact 1× song timestamp (seconds) to start/resume from */
  startFromSec?: number;
}

/**
 * Web Audio Hardware-Clock Lookahead Scheduler.
 * Schedules right-hand melody, left-hand accompaniment, and optional metronome clicks
 * directly onto AudioContext.currentTime with zero setTimeout drift.
 * Supports starting from any note, pausing/resuming in place, and mid-song seeking.
 */
export class HardwareScoreScheduler {
  private audio: SchedulerAudioAdapter;
  private callbacks: SchedulerCallbacks;

  private state: SchedulerState = 'idle';
  private timerId: number | null = null;
  private rafId: number | null = null;

  private timeline: SongTimeline | null = null;
  private speed = 1;
  private metronomeEnabled = false;
  private accompanimentEnabled = true;
  private songOriginAudioTime = 0;
  private pausedSongTimeSec = 0;
  private countInBeats = 0;
  private nextEventIdx = 0;
  private nextAccIdx = 0;
  private nextBeatIdx = 0;
  private lastUiStepIdx = -2;
  private lastCountInShown = 0;

  private readonly lookaheadMs = 25;
  private readonly scheduleAheadSec = 0.14;

  constructor(audio: SchedulerAudioAdapter, callbacks: SchedulerCallbacks) {
    this.audio = audio;
    this.callbacks = callbacks;
  }

  getState(): SchedulerState {
    return this.state;
  }

  isRunning(): boolean {
    return this.state === 'playing';
  }

  isPaused(): boolean {
    return this.state === 'paused';
  }

  getCurrentSongTimeSec(): number {
    if (!this.timeline) return 0;
    if (this.state === 'paused') return this.pausedSongTimeSec;
    if (this.state === 'playing') {
      const elapsed = Math.max(0, this.audio.getCurrentTime() - this.songOriginAudioTime);
      return Math.min(this.timeline.totalDurationSec, elapsed * this.speed);
    }
    return 0;
  }

  start(song: Song, options: SchedulerStartOptions = {}): void {
    this.clearTimers();
    this.audio.stopAll();

    const speed = Math.max(0.25, Math.min(2, options.speed ?? 1));
    const timeline = buildSongTimeline(song, options.overrideBpm);
    if (timeline.events.length === 0) return;

    this.timeline = timeline;
    this.speed = speed;
    this.metronomeEnabled = Boolean(options.metronome);
    this.accompanimentEnabled = options.accompaniment ?? true;
    this.countInBeats = 0;

    let startSec = 0;
    if (typeof options.startFromSec === 'number' && Number.isFinite(options.startFromSec)) {
      startSec = Math.max(0, Math.min(timeline.totalDurationSec, options.startFromSec));
    } else if (
      typeof options.startFromStep === 'number' &&
      options.startFromStep >= 0 &&
      options.startFromStep < timeline.events.length
    ) {
      startSec = timeline.events[options.startFromStep].startSec;
    }

    this.beginFromSongTime(startSec);
  }

  pause(): number {
    if (this.state !== 'playing' || !this.timeline) {
      return this.pausedSongTimeSec;
    }
    const curSongSec = this.getCurrentSongTimeSec();
    this.clearTimers();
    this.audio.stopAll();
    this.pausedSongTimeSec = curSongSec;
    this.state = 'paused';
    this.callbacks.onTimeUpdate?.(curSongSec);
    return curSongSec;
  }

  resume(): void {
    if (this.state !== 'paused' || !this.timeline) return;
    this.beginFromSongTime(this.pausedSongTimeSec);
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.25, Math.min(2, speed));
  }

  seekToStep(stepIndex: number): void {
    if (!this.timeline || this.state === 'idle') return;
    const clampedIdx = Math.max(0, Math.min(this.timeline.events.length - 1, stepIndex));
    const ev = this.timeline.events[clampedIdx];
    if (!ev) return;

    if (this.state === 'playing') {
      this.clearTimers();
      this.audio.stopAll();
      this.beginFromSongTime(ev.startSec);
    } else if (this.state === 'paused') {
      this.pausedSongTimeSec = ev.startSec;
      this.lastUiStepIdx = ev.stepIndex;
      this.callbacks.onActiveEventChange(ev);
      this.callbacks.onTimeUpdate?.(ev.startSec);
    }
  }

  stop(): void {
    this.clearTimers();
    const wasActive = this.state !== 'idle';
    this.state = 'idle';
    this.pausedSongTimeSec = 0;
    this.timeline = null;
    if (wasActive) {
      this.audio.stopAll();
      this.callbacks.onActiveEventChange(null);
      this.callbacks.onTimeUpdate?.(null);
    }
  }

  private clearTimers(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private beginFromSongTime(startSec: number): void {
    if (!this.timeline) return;
    const now = this.audio.getCurrentTime();
    this.songOriginAudioTime = now + 0.05 - startSec / this.speed;
    this.pausedSongTimeSec = startSec;

    // Position event, accompaniment, and metronome cursors accurately at `startSec`
    this.nextEventIdx = this.timeline.events.findIndex((e) => e.startSec >= startSec - 0.002);
    if (this.nextEventIdx < 0) this.nextEventIdx = this.timeline.events.length;

    this.nextAccIdx = this.timeline.accompanimentEvents.findIndex(
      (a) => a.startSec >= startSec - 0.025,
    );
    if (this.nextAccIdx < 0) this.nextAccIdx = this.timeline.accompanimentEvents.length;

    this.nextBeatIdx = Math.max(0, Math.ceil(startSec / this.timeline.beatSecAt1x));
    this.lastUiStepIdx = -2;
    this.lastCountInShown = 0;
    this.state = 'playing';

    this.tickScheduler();
    this.timerId = window.setInterval(() => this.tickScheduler(), this.lookaheadMs);
    this.tickVisuals();
  }

  tickScheduler(): void {
    if (this.state !== 'playing' || !this.timeline) return;
    const now = this.audio.getCurrentTime();
    const horizon = now + this.scheduleAheadSec;
    const scaledBeatSec = this.timeline.beatSecAt1x / this.speed;
    const scaledTotalSec = this.timeline.totalDurationSec / this.speed;

    // 1. Optional count-in & metronome beats
    if (this.metronomeEnabled) {
      const totalSongBeats = Math.ceil(this.timeline.totalDurationSec / this.timeline.beatSecAt1x);
      const barBeats = Math.max(1, Math.round(this.timeline.beatsPerBar));
      while (this.nextBeatIdx < totalSongBeats) {
        const beatTime = this.songOriginAudioTime + this.nextBeatIdx * scaledBeatSec;
        if (beatTime > horizon) break;
        const normalizedBeat = ((this.nextBeatIdx % barBeats) + barBeats) % barBeats;
        this.audio.scheduleMetronomeClick(beatTime, normalizedBeat === 0);
        this.nextBeatIdx += 1;
      }
    }

    // 2. Left-hand piano accompaniment layer
    if (this.accompanimentEnabled) {
      while (this.nextAccIdx < this.timeline.accompanimentEvents.length) {
        const acc = this.timeline.accompanimentEvents[this.nextAccIdx];
        const accStart = this.songOriginAudioTime + acc.startSec / this.speed;
        if (accStart > horizon) break;
        const accDur = Math.max(0.08, acc.durationSec / this.speed);
        for (const midi of acc.midis) {
          this.audio.scheduleNote(midi, accStart, accDur, acc.velocity);
        }
        this.nextAccIdx += 1;
      }
    }

    // 3. Right-hand melody layer
    while (this.nextEventIdx < this.timeline.events.length) {
      const ev = this.timeline.events[this.nextEventIdx];
      const eventStart = this.songOriginAudioTime + ev.startSec / this.speed;
      if (eventStart > horizon) break;

      const eventDur = Math.max(0.06, ev.durationSec / this.speed);
      for (const midi of ev.midis) {
        this.audio.scheduleNote(midi, eventStart, eventDur, 0.84);
      }
      this.nextEventIdx += 1;
    }

    if (now >= this.songOriginAudioTime + scaledTotalSec + 0.4) {
      this.stop();
      this.callbacks.onComplete();
    }
  }

  private tickVisuals(): void {
    if (this.state !== 'playing' || !this.timeline) return;
    const now = this.audio.getCurrentTime();
    const elapsedSongSec = now - this.songOriginAudioTime;

    if (elapsedSongSec < 0 && this.countInBeats > 0) {
      const scaledBeatSec = this.timeline.beatSecAt1x / this.speed;
      const beatsLeft = Math.ceil(-elapsedSongSec / scaledBeatSec);
      const currentCount = this.countInBeats - beatsLeft + 1;
      if (currentCount >= 1 && currentCount <= this.countInBeats && currentCount !== this.lastCountInShown) {
        this.lastCountInShown = currentCount;
        this.callbacks.onCountInBeat?.(currentCount, this.countInBeats);
      }
    } else if (elapsedSongSec >= 0) {
      const songTimeAt1x = elapsedSongSec * this.speed;
      this.callbacks.onTimeUpdate?.(songTimeAt1x);
      const active = this.findActiveEvent(songTimeAt1x);
      const activeStep = active ? active.stepIndex : -1;
      if (activeStep !== this.lastUiStepIdx) {
        this.lastUiStepIdx = activeStep;
        this.callbacks.onActiveEventChange(active);
      }
    }

    this.rafId = window.requestAnimationFrame(() => this.tickVisuals());
  }

  private findActiveEvent(songTimeAt1x: number): TimelineEvent | null {
    if (!this.timeline) return null;
    const events = this.timeline.events;
    let lo = 0;
    let hi = events.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (events[mid].startSec <= songTimeAt1x) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0) return null;
    const ev = events[found];
    return songTimeAt1x <= ev.startSec + ev.durationSec + 0.08 ? ev : null;
  }
}

/**
 * Tap Tempo Calculator — computes stable BPM from recent user tap timestamps (ms).
 */
export class TapTempoMeter {
  private taps: number[] = [];
  private readonly maxTaps = 8;
  private readonly resetGapMs = 2400;

  tap(nowMs = performance.now()): { bpm: number | null; tapCount: number } {
    if (this.taps.length > 0 && nowMs - this.taps[this.taps.length - 1] > this.resetGapMs) {
      this.taps = [];
    }
    this.taps.push(nowMs);
    if (this.taps.length > this.maxTaps) {
      this.taps.shift();
    }
    if (this.taps.length < 2) {
      return { bpm: null, tapCount: this.taps.length };
    }

    const intervals: number[] = [];
    for (let i = 1; i < this.taps.length; i++) {
      intervals.push(this.taps[i] - this.taps[i - 1]);
    }
    intervals.sort((a, b) => a - b);
    const trimmed =
      intervals.length >= 4 ? intervals.slice(1, intervals.length - 1) : intervals;
    const avgMs = trimmed.reduce((sum, v) => sum + v, 0) / trimmed.length;
    const bpm = Math.round(Math.max(40, Math.min(220, 60_000 / avgMs)));
    return { bpm, tapCount: this.taps.length };
  }

  reset(): void {
    this.taps = [];
  }
}
