/**
 * Low-latency Web Audio API Piano Sampler Engine
 * - Uses locally hosted Salamander Grand Piano samples (zero external CDN dependency)
 * - Pitch-shifts nearest sample (minor-third spacing => max +/- 1.5 semitones shift)
 * - Smooth exponential release envelope to eliminate click/pop artifacts
 * - Procedural warm acoustic hall impulse reverb (zero extra asset downloads)
 * - Graceful physical-harmonic synthesizer fallback if samples are still decoding
 */

interface SampleSpec {
  midi: number;
  file: string;
}

const SAMPLE_MAP: SampleSpec[] = [
  { midi: 48, file: 'C3.mp3' },
  { midi: 51, file: 'Ds3.mp3' },
  { midi: 54, file: 'Fs3.mp3' },
  { midi: 57, file: 'A3.mp3' },
  { midi: 60, file: 'C4.mp3' },
  { midi: 63, file: 'Ds4.mp3' },
  { midi: 66, file: 'Fs4.mp3' },
  { midi: 69, file: 'A4.mp3' },
  { midi: 72, file: 'C5.mp3' },
  { midi: 75, file: 'Ds5.mp3' },
  { midi: 78, file: 'Fs5.mp3' },
  { midi: 81, file: 'A5.mp3' },
  { midi: 84, file: 'C6.mp3' },
];

interface ActiveVoice {
  stop: (tauSec?: number, immediate?: boolean, stopTailSec?: number) => void;
  startedAt: number;
  targetEndAt: number;
}

/**
 * Natural grand-piano register voicing balance:
 * - Gently boosts bass/low-mid register (< C4) for warm wooden soundboard body
 * - Gently tames upper treble (> C5) so felt hammers sound round & singing instead of sharp
 */
export function computeRegisterGain(midi: number): number {
  if (midi < 60) {
    return 1 + Math.min(0.12, (60 - midi) * 0.008);
  }
  if (midi > 72) {
    return 1 - Math.min(0.16, (midi - 72) * 0.012);
  }
  return 1;
}

/**
 * True natural exponential time constant (tau) for Web Audio `setTargetAtTime`:
 * Unlike `exponentialRampToValueAtTime(0.0001, t + 1.65)` (whose effective tau was only 0.18s!),
 * `setTargetAtTime` with tau = 1.05s preserves 62% warm resonance at 0.5s and 39% at 1.0s,
 * letting the real Salamander Grand Piano sample ring out naturally with lush concert sustain.
 */
export function computeReleaseTimeConstant(
  sustainPedal: boolean,
  isScheduled = false,
): { tauSec: number; stopTailSec: number } {
  if (isScheduled) {
    return sustainPedal
      ? { tauSec: 0.85, stopTailSec: 3.4 }
      : { tauSec: 0.34, stopTailSec: 1.4 };
  }
  return sustainPedal
    ? { tauSec: 1.05, stopTailSec: 4.2 }
    : { tauSec: 0.28, stopTailSec: 1.25 };
}

/**
 * Pure helper for the realistic Tail Snap Window (±0.22s):
 * - If user releases within `snapWindowSec` BEFORE `targetEndAt`, smoothly finishes the remaining tiny tail
 *   (eliminates choppy finger-lift gaps on long repeated notes like Moonlight Sonata 2 -> 2).
 * - If user genuinely taps much shorter (`remaining > snapWindowSec`), respects their short release immediately
 *   so the instrument feels 100% real and never fake!
 * - If user holds past `targetEndAt`, releases smoothly right on lift.
 */
export function computeReleaseStartTime(
  nowSec: number,
  targetEndAt: number,
  snapWindowSec = 0.22,
  immediate = false,
): number {
  if (immediate || targetEndAt <= 0) return nowSec;
  const remaining = targetEndAt - nowSec;
  if (remaining > 0 && remaining <= snapWindowSec) {
    return targetEndAt;
  }
  return nowSec;
}

export type AudioEngineState = 'idle' | 'loading' | 'ready' | 'fallback';

export class PianoAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;

  private buffers = new Map<number, AudioBuffer>();
  private activeVoices = new Map<number, ActiveVoice[]>();
  private accompanimentVoices: ActiveVoice[] = [];
  private sustainPedal = false;
  private sustainedMidis = new Set<number>();
  private state: AudioEngineState = 'idle';
  private loadingPromise: Promise<void> | null = null;
  private onStateChange?: (state: AudioEngineState, loadedCount: number, total: number) => void;

  constructor(
    onStateChange?: (state: AudioEngineState, loadedCount: number, total: number) => void,
  ) {
    this.onStateChange = onStateChange;
  }

  getState(): AudioEngineState {
    return this.state;
  }

  getCurrentTime(): number {
    return this.ctx?.currentTime ?? 0;
  }

  setSustain(enabled: boolean): void {
    this.sustainPedal = enabled;
    if (!enabled) {
      const toRelease = [...this.sustainedMidis];
      this.sustainedMidis.clear();
      for (const midi of toRelease) {
        this.releaseVoicesForMidi(midi, 0.16, true, 0.72);
      }
    }
  }

  setReverbLevel(amount: number): void {
    if (!this.ctx || !this.wetGain || !this.dryGain) return;
    const clamped = Math.max(0, Math.min(0.6, amount));
    const now = this.ctx.currentTime;
    this.wetGain.gain.setTargetAtTime(clamped, now, 0.04);
    this.dryGain.gain.setTargetAtTime(1 - clamped * 0.25, now, 0.04);
  }

  /** Must be called on first user gesture (crucial for iPadOS / iOS Safari). */
  async ensureUnlocked(): Promise<void> {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.92;

      // Warm wooden soundboard EQ: rich low-mid body (+3.2 dB @ 240 Hz) + silky felt treble (-2.8 dB @ 3.8 kHz)
      const warmthFilter = this.ctx.createBiquadFilter();
      warmthFilter.type = 'lowshelf';
      warmthFilter.frequency.value = 240;
      warmthFilter.gain.value = 3.2;

      const brillianceFilter = this.ctx.createBiquadFilter();
      brillianceFilter.type = 'highshelf';
      brillianceFilter.frequency.value = 3800;
      brillianceFilter.gain.value = -2.8;

      // Transparent mastering limiter (no harsh sustain pumping on initial hammer transient)
      const compressor = this.ctx.createDynamicsCompressor();
      compressor.threshold.value = -6;
      compressor.knee.value = 14;
      compressor.ratio.value = 2.5;
      compressor.attack.value = 0.012;
      compressor.release.value = 0.28;

      this.dryGain = this.ctx.createGain();
      this.dryGain.gain.value = 0.86;

      this.wetGain = this.ctx.createGain();
      this.wetGain.gain.value = 0.34;

      this.convolver = this.ctx.createConvolver();
      this.convolver.buffer = this.createWarmHallImpulse(this.ctx, 2.35, 2.15);

      this.dryGain.connect(warmthFilter);
      warmthFilter.connect(brillianceFilter);
      brillianceFilter.connect(compressor);
      this.convolver.connect(this.wetGain);
      this.wetGain.connect(compressor);
      compressor.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (!this.loadingPromise) {
      this.loadingPromise = this.preloadSamples();
    }
  }

  async preloadSamples(): Promise<void> {
    if (!this.ctx) return;
    this.state = 'loading';
    this.onStateChange?.('loading', 0, SAMPLE_MAP.length);

    let loaded = 0;
    const baseUrl = import.meta.env.BASE_URL || './';

    await Promise.all(
      SAMPLE_MAP.map(async (spec) => {
        try {
          const url = `${baseUrl}samples/${spec.file}`;
          const res = await fetch(url);
          if (!res.ok) return;
          const arrayBuf = await res.arrayBuffer();
          if (!this.ctx) return;
          const audioBuf = await this.ctx.decodeAudioData(arrayBuf.slice(0));
          this.buffers.set(spec.midi, audioBuf);
          loaded += 1;
          this.onStateChange?.('loading', loaded, SAMPLE_MAP.length);
        } catch {
          // Graceful degradation handled via fallback synth if any sample fails
        }
      }),
    );

    this.state = this.buffers.size >= 4 ? 'ready' : 'fallback';
    this.onStateChange?.(this.state, loaded, SAMPLE_MAP.length);
  }

  noteOn(midi: number, velocity = 0.85, targetDurationSec = 0): void {
    // Synchronously trigger unlock if user tapped before preload
    if (!this.ctx) {
      void this.ensureUnlocked();
    }
    if (!this.ctx || !this.dryGain || !this.convolver) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }

    this.sustainedMidis.delete(midi);

    // Smoothly crossfade older voices on the exact same key (allow up to 3 overlapping pedaled resonances)
    const existing = this.activeVoices.get(midi);
    if (existing && existing.length >= 3) {
      const oldest = existing.shift();
      oldest?.stop(0.08, true, 0.36);
    }

    const clampedTarget = Math.max(0, Math.min(2.6, targetDurationSec));
    const nearest = this.findNearestSample(midi);
    const voice = nearest
      ? this.playSampledVoice(midi, nearest.midi, nearest.buffer, velocity, clampedTarget)
      : this.playFallbackSynthVoice(midi, velocity, clampedTarget);

    const list = this.activeVoices.get(midi) ?? [];
    list.push(voice);
    this.activeVoices.set(midi, list);
  }

  noteOff(midi: number): void {
    const { tauSec, stopTailSec } = computeReleaseTimeConstant(this.sustainPedal, false);
    this.releaseVoicesForMidi(midi, tauSec, false, stopTailSec);
  }

  /**
   * Sample-accurate scheduled playback on the hardware AudioContext clock.
   * Pass `isAccompaniment = true` for interactive left-hand accompaniment so any unplayed
   * future accompaniment notes are cleanly cancelled when the user hits the next melody key early!
   */
  scheduleNote(
    midi: number,
    startTime: number,
    durationSec: number,
    velocity = 0.78,
    isAccompaniment = false,
  ): void {
    if (!this.ctx || !this.dryGain || !this.convolver) return;
    const now = this.ctx.currentTime;
    const when = Math.max(now + 0.002, startTime);
    const releaseAt = when + Math.max(0.14, durationSec);
    const { tauSec, stopTailSec } = computeReleaseTimeConstant(this.sustainPedal, true);
    const regGain = computeRegisterGain(midi);

    const nearest = this.findNearestSample(midi);
    if (nearest) {
      const source = this.ctx.createBufferSource();
      source.buffer = nearest.buffer;
      source.playbackRate.value = Math.pow(2, (midi - nearest.midi) / 12);

      const gain = this.ctx.createGain();
      const peak = Math.min(1, Math.max(0.15, Math.min(1, velocity)) * 0.92 * regGain);
      gain.gain.setValueAtTime(0.0001, when);
      gain.gain.linearRampToValueAtTime(peak, when + 0.009);
      gain.gain.setValueAtTime(peak, releaseAt);
      gain.gain.setTargetAtTime(0.0001, releaseAt, tauSec);

      source.connect(gain);
      gain.connect(this.dryGain);
      gain.connect(this.convolver);

      source.start(when);
      source.stop(releaseAt + stopTailSec);

      const voice: ActiveVoice = {
        startedAt: when,
        targetEndAt: releaseAt,
        stop: (fade = 0.06, immediate = false) => {
          const t = this.ctx?.currentTime ?? when;
          try {
            gain.gain.cancelScheduledValues(t);
            if (immediate && when > t + 0.004) {
              // Has not started sounding yet — silence completely before it ever fires!
              gain.gain.setValueAtTime(0.0001, t);
              source.stop(t + 0.005);
            } else {
              gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t);
              gain.gain.setTargetAtTime(0.0001, t, Math.max(0.02, fade));
              source.stop(t + Math.max(0.12, fade * 4.5));
            }
          } catch {
            // Already stopped
          }
        },
      };
      const list = this.activeVoices.get(midi) ?? [];
      list.push(voice);
      this.activeVoices.set(midi, list);
      if (isAccompaniment) {
        this.accompanimentVoices.push(voice);
      }
      source.onended = () => {
        const cur = this.activeVoices.get(midi);
        if (cur) {
          const idx = cur.indexOf(voice);
          if (idx >= 0) cur.splice(idx, 1);
          if (cur.length === 0) this.activeVoices.delete(midi);
        }
        if (isAccompaniment) {
          const aIdx = this.accompanimentVoices.indexOf(voice);
          if (aIdx >= 0) this.accompanimentVoices.splice(aIdx, 1);
        }
      };
      return;
    }

    // Fallback scheduled synth voice if samples haven't finished decoding yet
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, when);

    const gain = this.ctx.createGain();
    const peak = Math.max(0.12, Math.min(0.7, velocity * 0.44));
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + 0.006);
    gain.gain.setValueAtTime(peak * 0.6, releaseAt);
    gain.gain.exponentialRampToValueAtTime(0.0001, releaseAt + 0.24);

    osc.connect(gain);
    gain.connect(this.dryGain);
    gain.connect(this.convolver);
    osc.start(when);
    osc.stop(releaseAt + 0.28);

    if (isAccompaniment) {
      const voice: ActiveVoice = {
        startedAt: when,
        targetEndAt: releaseAt,
        stop: (fade = 0.06, immediate = false) => {
          const t = this.ctx?.currentTime ?? when;
          try {
            gain.gain.cancelScheduledValues(t);
            if (immediate && when > t + 0.004) {
              gain.gain.setValueAtTime(0.0001, t);
              osc.stop(t + 0.005);
            } else {
              gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t);
              gain.gain.exponentialRampToValueAtTime(0.0001, t + fade);
              osc.stop(t + fade + 0.02);
            }
          } catch {
            // Already stopped
          }
        },
      };
      this.accompanimentVoices.push(voice);
      osc.onended = () => {
        const aIdx = this.accompanimentVoices.indexOf(voice);
        if (aIdx >= 0) this.accompanimentVoices.splice(aIdx, 1);
      };
    }
  }

  /**
   * Immediately cancels any future (not-yet-started) interactive accompaniment notes from previous steps
   * so pressing ahead at your own pace NEVER causes delayed accompaniment streams to pile up & clash!
   */
  cancelPendingAccompaniment(): void {
    if (!this.ctx || this.accompanimentVoices.length === 0) return;
    const now = this.ctx.currentTime;
    const remaining: ActiveVoice[] = [];
    for (const v of this.accompanimentVoices) {
      if (v.startedAt > now + 0.005) {
        v.stop(0.02, true);
      } else {
        remaining.push(v);
      }
    }
    this.accompanimentVoices = remaining;
  }

  /** Soft, refined wooden metronome click scheduled on the hardware AudioContext clock. */
  scheduleMetronomeClick(startTime: number, isDownbeat: boolean): void {
    if (!this.ctx || !this.masterGain) return;
    const when = Math.max(this.ctx.currentTime + 0.002, startTime);

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isDownbeat ? 980 : 690, when);
    osc.frequency.exponentialRampToValueAtTime(isDownbeat ? 520 : 390, when + 0.024);

    const gain = this.ctx.createGain();
    const peak = isDownbeat ? 0.22 : 0.12;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.028);

    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(when);
    osc.stop(when + 0.035);
  }

  stopAll(): void {
    this.sustainedMidis.clear();
    this.accompanimentVoices = [];
    for (const [midi] of this.activeVoices) {
      this.releaseVoicesForMidi(midi, 0.04, true, 0.18);
    }
  }

  private releaseVoicesForMidi(
    midi: number,
    tauSec: number,
    immediate = false,
    stopTailSec = 1.25,
  ): void {
    const voices = this.activeVoices.get(midi);
    if (!voices || voices.length === 0) return;
    this.activeVoices.delete(midi);
    for (const v of voices) {
      v.stop(tauSec, immediate, stopTailSec);
    }
  }

  private findNearestSample(targetMidi: number): { midi: number; buffer: AudioBuffer } | null {
    if (this.buffers.size === 0) return null;
    let bestMidi = -1;
    let bestDist = Infinity;
    for (const sampleMidi of this.buffers.keys()) {
      const dist = Math.abs(targetMidi - sampleMidi);
      if (dist < bestDist) {
        bestDist = dist;
        bestMidi = sampleMidi;
      }
    }
    const buffer = this.buffers.get(bestMidi);
    return buffer ? { midi: bestMidi, buffer } : null;
  }

  private playSampledVoice(
    targetMidi: number,
    sampleMidi: number,
    buffer: AudioBuffer,
    velocity: number,
    targetDurationSec = 0,
  ): ActiveVoice {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    const targetEndAt = targetDurationSec > 0 ? now + targetDurationSec : 0;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = Math.pow(2, (targetMidi - sampleMidi) / 12);

    const gain = ctx.createGain();
    const peak = Math.min(1, Math.max(0.15, Math.min(1, velocity)) * 0.94 * computeRegisterGain(targetMidi));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.009);

    source.connect(gain);
    gain.connect(this.dryGain!);
    gain.connect(this.convolver!);

    source.start(now);

    let stopped = false;
    const stop = (tauSec = 0.28, immediate = false, stopTailSec = 1.25) => {
      if (stopped) return;
      stopped = true;
      const t = ctx.currentTime;
      const fadeStart = computeReleaseStartTime(t, targetEndAt, 0.22, immediate);
      const safeTau = Math.max(0.02, tauSec);
      const tail = immediate ? Math.max(0.12, safeTau * 4.5) : Math.max(stopTailSec, safeTau * 3.8);
      try {
        gain.gain.cancelScheduledValues(t);
        const current = Math.max(0.0001, gain.gain.value);
        if (fadeStart > t + 0.004) {
          gain.gain.setValueAtTime(current, t);
          gain.gain.setValueAtTime(peak, fadeStart);
        } else {
          gain.gain.setValueAtTime(current, t);
        }
        gain.gain.setTargetAtTime(0.0001, fadeStart, safeTau);
        source.stop(fadeStart + tail);
      } catch {
        // Ignore already-stopped source
      }
    };

    return { stop, startedAt: now, targetEndAt };
  }

  private playFallbackSynthVoice(midi: number, velocity: number, targetDurationSec = 0): ActiveVoice {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    const targetEndAt = targetDurationSec > 0 ? now + targetDurationSec : 0;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    osc1.type = 'triangle';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(freq, now);
    osc2.frequency.setValueAtTime(freq * 2, now);

    const osc2Gain = ctx.createGain();
    osc2Gain.gain.setValueAtTime(0.22, now);
    osc2Gain.gain.exponentialRampToValueAtTime(0.01, now + 0.45);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(4200, freq * 6), now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(400, freq * 1.8), now + 1.2);

    const gain = ctx.createGain();
    const peak = Math.max(0.15, Math.min(0.8, velocity * 0.48));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(peak * 0.35, now + 0.55);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.2);

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);
    filter.connect(gain);
    gain.connect(this.dryGain!);
    gain.connect(this.convolver!);

    osc1.start(now);
    osc2.start(now);

    let stopped = false;
    const stop = (tauSec = 0.28, immediate = false, stopTailSec = 1.25) => {
      if (stopped) return;
      stopped = true;
      const t = ctx.currentTime;
      const fadeStart = computeReleaseStartTime(t, targetEndAt, 0.22, immediate);
      const safeTau = Math.max(0.02, tauSec);
      const tail = immediate ? Math.max(0.12, safeTau * 4.5) : Math.max(stopTailSec, safeTau * 3.8);
      try {
        gain.gain.cancelScheduledValues(t);
        const current = Math.max(0.0001, gain.gain.value);
        gain.gain.setValueAtTime(current, fadeStart);
        gain.gain.setTargetAtTime(0.0001, fadeStart, safeTau);
        osc1.stop(fadeStart + tail);
        osc2.stop(fadeStart + tail);
      } catch {
        // Ignore already-stopped oscillators
      }
    };

    return { stop, startedAt: now, targetEndAt };
  }

  private createWarmHallImpulse(ctx: AudioContext, durationSec: number, decay: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * durationSec);
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const env = Math.pow(1 - i / length, decay);
        const white = (Math.random() * 2 - 1) * env;
        // Deep low-pass smoothing for velvety wooden recital-hall resonance
        lp = lp * 0.8 + white * 0.2;
        data[i] = lp;
      }
    }
    return impulse;
  }
}
