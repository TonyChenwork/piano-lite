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

export interface SongTimeline {
  events: TimelineEvent[];
  accompanimentEvents: AccompanimentEvent[];
  totalDurationSec: number;
  beatsPerBar: number;
  beatSecAt1x: number;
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

    return {
      events,
      accompanimentEvents,
      totalDurationSec: maxEnd,
      beatsPerBar,
      beatSecAt1x: beatSec,
    };
  }

  let cursorBeats = 0;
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
  onCountInBeat?: (beat: number, total: number) => void;
  onComplete: () => void;
}

/**
 * Web Audio Hardware-Clock Lookahead Scheduler.
 * Schedules right-hand melody, left-hand accompaniment, and optional metronome clicks
 * directly onto AudioContext.currentTime with zero setTimeout drift.
 */
export class HardwareScoreScheduler {
  private audio: SchedulerAudioAdapter;
  private callbacks: SchedulerCallbacks;

  private running = false;
  private timerId: number | null = null;
  private rafId: number | null = null;

  private timeline: SongTimeline | null = null;
  private speed = 1;
  private metronomeEnabled = false;
  private accompanimentEnabled = true;
  private songOriginAudioTime = 0;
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

  isRunning(): boolean {
    return this.running;
  }

  start(
    song: Song,
    options: {
      speed?: number;
      overrideBpm?: number;
      metronome?: boolean;
      accompaniment?: boolean;
    } = {},
  ): void {
    this.stop();

    const speed = Math.max(0.25, Math.min(2, options.speed ?? 1));
    const timeline = buildSongTimeline(song, options.overrideBpm);
    if (timeline.events.length === 0) return;

    this.timeline = timeline;
    this.speed = speed;
    this.metronomeEnabled = Boolean(options.metronome);
    this.accompanimentEnabled = options.accompaniment ?? true;
    // Start demo immediately without 4-beep count-in
    this.countInBeats = 0;

    const now = this.audio.getCurrentTime();
    this.songOriginAudioTime = now + 0.05;
    this.nextEventIdx = 0;
    this.nextAccIdx = 0;
    this.nextBeatIdx = 0;
    this.lastUiStepIdx = -2;
    this.lastCountInShown = 0;
    this.running = true;

    this.tickScheduler();
    this.timerId = window.setInterval(() => this.tickScheduler(), this.lookaheadMs);
    this.tickVisuals();
  }

  stop(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.running) {
      this.running = false;
      this.audio.stopAll();
      this.callbacks.onActiveEventChange(null);
    }
    this.timeline = null;
  }

  tickScheduler(): void {
    if (!this.running || !this.timeline) return;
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
    if (!this.running || !this.timeline) return;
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
