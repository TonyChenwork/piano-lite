import { PianoAudioEngine, type AudioEngineState } from './core/audioEngine';
import { buildCasualFlow, type CasualFlow, type CasualTapStep } from './core/casualFlow';
import { buildInteractiveChordRoll } from './core/chords';
import { parseMidiArrayBuffer, type MidiImportResult } from './core/midiImporter';
import {
  computeKeyboardWindow,
  jianpuToMidi,
  midiToJianpu,
  midiToName,
  type KeyboardWindow,
} from './core/notes';
import {
  isCasualVirtualKeyId,
  midiToPcKeyHint,
  PcKeyboardController,
} from './core/pcKeyboard';
import { GuidedPlayheadController, type GuidedPlayheadSnapshot } from './core/playheadTracker';
import { PointerPianoController } from './core/pointerEngine';
import {
  buildSongTimeline,
  formatDurationMMSS,
  HardwareScoreScheduler,
  parseTimeSignatureBeats,
  resolvePlayheadFromAnchors,
  TapTempoMeter,
  type NoteAnchor,
  type SchedulerState,
  type SongTimeline,
  type TimelineEvent,
} from './core/scheduler';
import {
  exportSongToText,
  getSongVersionView,
  normalizeSongDifficulty,
  parseScoreText,
  type ScoreNote,
  type Song,
  type SongCategory,
  type SongDifficulty,
  type SongVersion,
} from './core/scoreParser';
import { BUILTIN_SONGS, IMPORT_SAMPLE_TEXT } from './core/songs';
import {
  DEFAULT_PREFS,
  loadCustomSongs,
  loadPreferences,
  saveCustomSongs,
  savePreferences,
  type KeyboardLayout,
  type LabelMode,
  type PlayMode,
  type ScoreStyle,
  type UserPreferences,
} from './core/storage';
import { ICONS } from './ui/icons';
import { renderJianpuHTML } from './ui/jianpuRender';
import {
  buildWaterfallBars,
  PianoWaterfallRenderer,
  type WaterfallBarItem,
} from './ui/waterfallCanvas';

type ActiveModal = null | 'songs' | 'import' | 'settings' | 'help';

export class PianoLiteApp {
  private root: HTMLElement;
  private prefs: UserPreferences;
  private customSongs: Song[];
  /** Full master song (before highlight/full slicing) */
  private masterSong: Song;
  /** Active playable view (derived via getSongVersionView) */
  private currentSong: Song;
  private keyboardWindow: KeyboardWindow;
  private manualShiftSteps = 0;

  private audio: PianoAudioEngine;
  private audioState: AudioEngineState = 'idle';
  private pointerCtrl: PointerPianoController;
  private pcKeyCtrl: PcKeyboardController;

  // Guided & Casual step-mode state
  private currentStepIndex = 0;
  private stepHitMidis = new Set<number>();
  private completed = false;
  private lastAccompaniedMeasureIdx = -1;
  private lastCasualAdvanceMs = 0;
  /** Maps input key ID (display MIDI or casual virtual key ID) -> sounding MIDI(s) + lit visual key(s) */
  private activeNoteSessions = new Map<number, { soundMidis: number[]; visualKeyMidis: number[] }>();
  private keyVisualRefCount = new Map<number, number>();

  // Demo playback state (Hardware AudioContext Lookahead Scheduler: idle | playing | paused)
  private scheduler: HardwareScoreScheduler;
  private demoState: SchedulerState = 'idle';
  private demoActiveNoteEl: HTMLElement | null = null;
  private demoActiveMidis = new Set<number>();
  private currentTimeline: SongTimeline;
  private currentCasualFlow: CasualFlow;
  private guidedPlayhead = new GuidedPlayheadController();
  private playheadEl: HTMLElement | null = null;
  private playheadMeasureIdx = -1;
  private guidedGlideRafId: number | null = null;
  private waterfallRenderer: PianoWaterfallRenderer | null = null;
  private waterfallBars: WaterfallBarItem[] = [];
  private lastWaterfallTimeSec = 0;

  // Tap Tempo calibration
  private tapMeter = new TapTempoMeter();

  // Modal & UI state
  private activeModal: ActiveModal = null;
  private importTab: 'midi' | 'text' = 'midi';
  private libraryCategory: '全部' | SongCategory = '全部';
  private libraryDifficulty: '全部' | '简单' | '中等' | '困难' = '全部';
  private portraitDismissed = false;
  private toastTimer: number | null = null;
  private toastText: string | null = null;
  private importDraft = '';
  private pendingMidiBuffer: ArrayBuffer | null = null;
  private pendingMidiFileName = '';
  private pendingMidiKeepKey = false;
  private pendingMidiResult: MidiImportResult | null = null;

  // Fast DOM element lookup maps (no full re-renders during live playing!)
  private keyElements = new Map<number, HTMLElement>();
  private stepElements = new Map<number, HTMLElement>();
  private measureElements = new Map<number, HTMLElement>();
  private pianoSurfaceEl: HTMLElement | null = null;
  private audioDotEl: HTMLElement | null = null;
  private progressTextEl: HTMLElement | null = null;
  private progressFillEl: HTMLElement | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.prefs = loadPreferences();
    this.customSongs = loadCustomSongs();
    this.masterSong = this.findSongById(this.prefs.selectedSongId) ?? BUILTIN_SONGS[0];
    this.currentSong = getSongVersionView(this.masterSong, this.prefs.songVersion);
    this.currentTimeline = buildSongTimeline(this.currentSong, this.getEffectiveBpm());
    this.currentCasualFlow = buildCasualFlow(this.currentSong, this.currentTimeline);
    this.keyboardWindow = this.buildWindowForCurrentSong();

    this.audio = new PianoAudioEngine((state) => {
      this.audioState = state;
      this.updateAudioDot();
    });
    this.audio.setSustain(this.prefs.sustainEnabled);

    this.scheduler = new HardwareScoreScheduler(this.audio, {
      onActiveEventChange: (ev) => this.handleDemoEventVisual(ev),
      onTimeUpdate: (songTimeAt1x) => this.handleDemoTimeUpdate(songTimeAt1x),
      onCountInBeat: (beat, total) => this.showToast(`预备拍 ${beat} / ${total}`),
      onComplete: () => {
        this.demoState = 'idle';
        this.clearDemoVisuals();
        this.updateDemoControlsUI();
      },
    });

    const callbacks = {
      onNoteOn: (midi: number, velocity?: number) => this.handleNoteOn(midi, velocity),
      onNoteOff: (midi: number) => this.handleNoteOff(midi),
    };
    this.pointerCtrl = new PointerPianoController(callbacks);
    this.pcKeyCtrl = new PcKeyboardController(callbacks);
    this.pcKeyCtrl.setSimple7Mode(this.prefs.keyboardLayout === 'simple7');
    this.pcKeyCtrl.setCasualMode(this.prefs.playMode === 'casual');

    this.bindGlobalEvents();
    this.render();

    if (this.prefs.playMode === 'casual') {
      this.showToast('随心模式：按任意琴键或键盘字母/数字即可顺谱演奏');
    }
  }

  private isStepMode(): boolean {
    return this.prefs.playMode === 'casual' || this.prefs.playMode === 'guided';
  }

  private getActiveStepCount(): number {
    return this.prefs.playMode === 'casual'
      ? this.currentCasualFlow.steps.length
      : this.currentSong.playableSteps.length;
  }

  private getActiveAnchors(): NoteAnchor[] {
    return this.prefs.playMode === 'casual'
      ? this.currentCasualFlow.anchors
      : this.currentTimeline.noteAnchors;
  }

  private findNearestStepIndexByTime(anchors: NoteAnchor[], targetSec: number): number {
    if (anchors.length === 0) return 0;
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < anchors.length; i++) {
      const diff = Math.abs(anchors[i].startSec - targetSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    return best;
  }

  private getAllSongs(): Song[] {
    return [...BUILTIN_SONGS, ...this.customSongs];
  }

  private findSongById(id: string): Song | undefined {
    return this.getAllSongs().find((s) => s.id === id);
  }

  private buildWindowForCurrentSong(): KeyboardWindow {
    return computeKeyboardWindow(
      this.currentSong.minMidi,
      this.currentSong.maxMidi,
      15,
      this.manualShiftSteps,
    );
  }

  private savePrefs(): void {
    savePreferences(this.prefs);
  }

  private showToast(message: string): void {
    this.toastText = message;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.renderToastOnly();
    this.toastTimer = window.setTimeout(() => {
      this.toastText = null;
      this.toastTimer = null;
      this.renderToastOnly();
    }, 2400);
  }

  private renderToastOnly(): void {
    const existing = this.root.querySelector('.toast');
    if (existing) existing.remove();
    if (this.toastText) {
      const el = document.createElement('div');
      el.className = 'toast';
      el.textContent = this.toastText;
      this.root.appendChild(el);
    }
  }

  private updateAudioDot(): void {
    if (!this.audioDotEl) return;
    this.audioDotEl.className = `audio-dot ${this.audioState}`;
    this.audioDotEl.title =
      this.audioState === 'ready'
        ? '本地三角钢琴采样已就绪'
        : this.audioState === 'loading'
          ? '正在载入本地钢琴采样…'
          : '点击任意琴键启用钢琴音色';
  }

  // ---------- Audio + Interaction Handling ----------

  /** Maps any song pitch to the key MIDI displayed on the current keyboard layout */
  private toDisplayKeyMidi(midi: number): number {
    if (this.prefs.keyboardLayout === 'simple7') {
      return jianpuToMidi(midiToJianpu(midi).degree, 0, 0);
    }
    return midi;
  }

  private clearAllActiveNoteSessions(): void {
    this.activeNoteSessions.clear();
    this.keyVisualRefCount.clear();
    for (const el of this.keyElements.values()) {
      el.classList.remove('active');
    }
  }

  private retainVisualKeys(visualKeyMidis: number[]): void {
    for (const vk of visualKeyMidis) {
      const next = (this.keyVisualRefCount.get(vk) ?? 0) + 1;
      this.keyVisualRefCount.set(vk, next);
      this.keyElements.get(vk)?.classList.add('active');
    }
  }

  private releaseVisualKeys(visualKeyMidis: number[]): void {
    for (const vk of visualKeyMidis) {
      const next = (this.keyVisualRefCount.get(vk) ?? 1) - 1;
      if (next <= 0) {
        this.keyVisualRefCount.delete(vk);
        this.keyElements.get(vk)?.classList.remove('active');
      } else {
        this.keyVisualRefCount.set(vk, next);
      }
    }
  }

  private handleNoteOn(inputId: number, velocity = 0.85): void {
    void this.audio.ensureUnlocked();
    if (this.demoState !== 'idle') {
      this.stopDemo();
    }

    const isVirtual = isCasualVirtualKeyId(inputId);
    const sessionKey = isVirtual ? inputId : this.toDisplayKeyMidi(inputId);
    let soundMidis: number[] = isVirtual ? [] : [inputId];
    let visualKeyMidis: number[] = isVirtual ? [] : [sessionKey];
    let targetDurationSec = 0;
    let shouldAdvanceCasual = false;

    if (this.prefs.playMode === 'casual' && !this.completed) {
      // Anti-accidental-double-trigger guard (65ms): prevents two overlapping fingers / accidental graze
      // from skipping multiple notes at once in Casual mode.
      const nowMs = performance.now();
      if (nowMs - this.lastCasualAdvanceMs < 65) {
        return;
      }

      // Pure Touch Pianist Piano Flow:
      // - Plays ALL simultaneous RH + LH voices for this exact moment (zero runaway delayed accompaniment!)
      // - Touching a key on screen only depresses the exact key under your finger (never "exposes" wrong keys!)
      // - PC keyboard presses keep the piano keyboard calm with zero exposing distant lights.
      const tap = this.currentCasualFlow.steps[this.currentStepIndex];
      if (tap && tap.voices.length > 0) {
        this.lastCasualAdvanceMs = nowMs;
        const speed = Math.max(0.25, this.prefs.tempoMultiplier);
        const voicesToPlay = this.prefs.accompanimentEnabled
          ? tap.voices
          : tap.voices.filter((_v, idx) => idx === 0 || !tap.isAccompanimentOnly);
        const activeVoices = voicesToPlay.length > 0 ? voicesToPlay : tap.voices;
        soundMidis = activeVoices.map((v) => v.midi);
        visualKeyMidis = isVirtual ? [] : [sessionKey];

        const prevSession = this.activeNoteSessions.get(sessionKey);
        if (prevSession) {
          for (const m of prevSession.soundMidis) {
            this.audio.noteOff(m);
          }
          this.releaseVisualKeys(prevSession.visualKeyMidis);
        }

        this.activeNoteSessions.set(sessionKey, { soundMidis, visualKeyMidis });
        for (const v of activeVoices) {
          const targetDur = Math.max(0.22, Math.min(2.4, v.durationSec / speed));
          this.audio.noteOn(v.midi, v.velocity, targetDur);
        }
        this.retainVisualKeys(visualKeyMidis);
        this.advanceCasualStep();
        return;
      }
    } else if (this.prefs.playMode === 'guided' && !this.completed && !isVirtual) {
      const step = this.currentSong.playableSteps[this.currentStepIndex];
      if (step) {
        const matched =
          this.prefs.keyboardLayout === 'simple7'
            ? step.midis.filter((m) => this.toDisplayKeyMidi(m) === sessionKey)
            : step.midis.includes(sessionKey)
              ? [sessionKey]
              : [];
        if (matched.length > 0) {
          soundMidis = matched;
          const ev = this.currentTimeline.events[this.currentStepIndex];
          const speed = Math.max(0.25, this.prefs.tempoMultiplier);
          if (ev) {
            targetDurationSec = Math.max(0.24, Math.min(2.4, ev.durationSec / speed));
          }
        }
      }
    }

    if (soundMidis.length === 0) return;

    // Release any previous active session bound to this exact input key before re-triggering
    const prevSession = this.activeNoteSessions.get(sessionKey);
    if (prevSession) {
      for (const m of prevSession.soundMidis) {
        this.audio.noteOff(m);
      }
      this.releaseVisualKeys(prevSession.visualKeyMidis);
    }

    this.activeNoteSessions.set(sessionKey, { soundMidis, visualKeyMidis });
    for (const m of soundMidis) {
      this.audio.noteOn(m, velocity, targetDurationSec);
    }
    this.retainVisualKeys(visualKeyMidis);

    if (shouldAdvanceCasual) {
      this.advanceStepWithAccompaniment();
    } else if (this.prefs.playMode === 'guided' && !this.completed && !isVirtual) {
      this.checkGuidedStep(sessionKey);
    }
  }

  private handleNoteOff(inputId: number): void {
    const isVirtual = isCasualVirtualKeyId(inputId);
    const sessionKey = isVirtual ? inputId : this.toDisplayKeyMidi(inputId);
    const session = this.activeNoteSessions.get(sessionKey);
    if (session) {
      this.activeNoteSessions.delete(sessionKey);
      for (const m of session.soundMidis) {
        this.audio.noteOff(m);
      }
      this.releaseVisualKeys(session.visualKeyMidis);
    } else if (!isVirtual) {
      this.audio.noteOff(inputId);
      this.keyElements.get(sessionKey)?.classList.remove('active');
    }
  }

  private checkGuidedStep(keyMidi: number): void {
    const step = this.currentSong.playableSteps[this.currentStepIndex];
    if (!step) return;

    const matchedTargets =
      this.prefs.keyboardLayout === 'simple7'
        ? step.midis.filter((m) => this.toDisplayKeyMidi(m) === keyMidi)
        : step.midis.includes(keyMidi)
          ? [keyMidi]
          : [];
    if (matchedTargets.length === 0) return;

    for (const m of matchedTargets) {
      this.stepHitMidis.add(m);
    }
    const allRequiredHit = step.midis.every((m) => this.stepHitMidis.has(m));
    if (!allRequiredHit) return;

    this.advanceStepWithAccompaniment();
  }

  private advanceStepWithAccompaniment(): void {
    // Trigger warm left-hand piano accompaniment in Casual & Guided modes!
    if (this.prefs.accompanimentEnabled) {
      if (this.currentSong.midiAccompaniment && this.currentSong.midiAccompaniment.length > 0) {
        this.triggerMidiAccompanimentForStep(this.currentStepIndex);
      } else {
        const mIdx = this.findMeasureIndexForStep(this.currentStepIndex);
        if (mIdx >= 0 && mIdx !== this.lastAccompaniedMeasureIdx) {
          this.lastAccompaniedMeasureIdx = mIdx;
          const measure = this.currentSong.measures[mIdx];
          const chordSymbol = measure?.chords?.[0];
          if (chordSymbol) {
            this.triggerInteractiveLeftHandChord(chordSymbol);
          }
        }
      }
    }

    this.stepHitMidis.clear();
    const prevIdx = this.currentStepIndex;
    this.currentStepIndex += 1;

    if (this.currentStepIndex >= this.currentSong.playableSteps.length) {
      this.completed = true;
      this.updateGuidedVisuals(prevIdx);
      this.renderCompletionBanner();
    } else {
      this.updateGuidedVisuals(prevIdx);
    }
  }

  private advanceCasualStep(): void {
    this.stepHitMidis.clear();
    const prevIdx = this.currentStepIndex;
    this.currentStepIndex += 1;

    if (this.currentStepIndex >= this.currentCasualFlow.steps.length) {
      this.completed = true;
      this.updateGuidedVisuals(prevIdx);
      this.renderCompletionBanner();
    } else {
      this.updateGuidedVisuals(prevIdx);
    }
  }

  private triggerInteractiveLeftHandChord(chordSymbol: string): void {
    const roll = buildInteractiveChordRoll(chordSymbol);
    if (roll.length === 0) return;
    const now = this.audio.getCurrentTime();
    if (now <= 0) return;
    this.audio.cancelPendingAccompaniment();
    for (const item of roll) {
      this.audio.scheduleNote(item.midi, now + item.delaySec, item.durationSec, item.velocity, true);
    }
  }

  /**
   * For dual-track MIDI songs, pressing each melody key plays the authentic left-hand piano
   * accompaniment notes that belong to this step's time slice — AND immediately cancels any
   * unplayed future accompaniment notes from the previous step so fast playing never clashes!
   */
  private triggerMidiAccompanimentForStep(stepIndex: number): void {
    const acc = this.currentSong.midiAccompaniment;
    if (!acc || acc.length === 0) return;
    const step = this.currentSong.playableSteps[stepIndex];
    if (!step || typeof step.exactStartSec !== 'number') return;

    const now = this.audio.getCurrentTime();
    if (now <= 0) return;

    // Cancel any unplayed future accompaniment notes from the previous step so they never pile up!
    this.audio.cancelPendingAccompaniment();

    const nextStep = this.currentSong.playableSteps[stepIndex + 1];
    const windowStart = step.exactStartSec - 0.045;
    const rawEnd =
      nextStep && typeof nextStep.exactStartSec === 'number'
        ? nextStep.exactStartSec - 0.045
        : step.exactStartSec + 1.8;
    const windowEnd = Math.min(rawEnd, step.exactStartSec + 2.2);
    const speed = this.prefs.tempoMultiplier;

    for (const ev of acc) {
      if (ev.startSec < windowStart) continue;
      if (ev.startSec >= windowEnd) break;
      const relDelay = Math.max(0, (ev.startSec - step.exactStartSec) / speed);
      const dur = Math.max(0.1, ev.durationSec / speed);
      for (const m of ev.midis) {
        this.audio.scheduleNote(m, now + relDelay, dur, ev.velocity, true);
      }
    }
  }

  private jumpToStep(stepIndex: number): void {
    const total = this.getActiveStepCount();
    const clampedIdx = Math.max(0, Math.min(Math.max(0, total - 1), stepIndex));
    const targetAnchor = this.getActiveAnchors()[clampedIdx];

    // If Demo is playing or paused, seek Demo directly to this timestamp!
    if (this.demoState !== 'idle') {
      this.currentStepIndex = clampedIdx;
      this.stepHitMidis.clear();
      this.lastAccompaniedMeasureIdx = -1;
      this.completed = false;
      if (targetAnchor) {
        this.scheduler.seekToSec(targetAnchor.startSec);
      } else {
        this.scheduler.seekToStep(clampedIdx);
      }
      return;
    }

    const prevIdx = this.currentStepIndex;
    this.currentStepIndex = clampedIdx;
    this.stepHitMidis.clear();
    this.lastAccompaniedMeasureIdx = -1;
    const wasCompleted = this.completed;
    this.completed = false;
    if (wasCompleted) {
      this.root.querySelector('.complete-banner')?.remove();
    }

    if (this.isStepMode()) {
      this.updateGuidedVisuals(prevIdx, true);
    } else {
      // In Free mode, also highlight the chosen starting spot so clicking 示范 plays from here
      if (targetAnchor) {
        if (this.prefs.scoreStyle === 'waterfall') {
          this.renderWaterfallAtTime(targetAnchor.startSec, 'guided');
        } else {
          this.mountPlayhead(targetAnchor.measureIndex, targetAnchor.leftPct, 'guided');
          const el = this.stepElements.get(clampedIdx);
          if (el) this.scrollTokenIntoScoreView(el);
        }
      }
      this.showToast(`已定位到第 ${clampedIdx + 1} 个音符，点「示范」可从此处起播`);
    }
  }

  private restartSong(): void {
    this.stopDemo();
    this.currentStepIndex = 0;
    this.stepHitMidis.clear();
    this.lastAccompaniedMeasureIdx = -1;
    this.completed = false;
    this.root.querySelector('.complete-banner')?.remove();
    this.updateGuidedVisuals(-1, true);
  }

  private updateGuidedVisuals(prevStepIdx: number, fullRefresh = false): void {
    if (!this.isStepMode()) return;

    const total = this.getActiveStepCount();

    if (fullRefresh) {
      for (const [idx, el] of this.stepElements) {
        el.classList.toggle('is-done', idx < this.currentStepIndex);
        el.classList.toggle('is-current', !this.completed && idx === this.currentStepIndex);
      }
    } else {
      const prevEl = this.stepElements.get(prevStepIdx);
      if (prevEl) {
        prevEl.classList.remove('is-current');
        prevEl.classList.add('is-done');
      }
      const nextEl = this.stepElements.get(this.currentStepIndex);
      if (nextEl && !this.completed) {
        nextEl.classList.remove('is-done');
        nextEl.classList.add('is-current');
      }
    }

    // Highlight active measure and smoothly keep active note centered in view
    const activeMeasureIdx = this.completed
      ? -1
      : this.findMeasureIndexForStep(this.currentStepIndex);
    for (const [mIdx, mEl] of this.measureElements) {
      const isCur = mIdx === activeMeasureIdx;
      mEl.classList.toggle('current-measure', isCur);
    }

    const activeTokenEl = !this.completed
      ? this.stepElements.get(this.currentStepIndex) ?? null
      : null;
    if (activeTokenEl) {
      this.scrollTokenIntoScoreView(activeTokenEl);
    }

    // Update guided piano key lights (only in Guided mode; Casual mode keeps the keyboard pure & immersive)
    for (const el of this.keyElements.values()) {
      el.classList.remove('guided');
    }
    if (!this.completed && this.prefs.playMode === 'guided') {
      const curStep = this.currentSong.playableSteps[this.currentStepIndex];
      if (curStep) {
        for (const m of curStep.midis) {
          this.keyElements.get(this.toDisplayKeyMidi(m))?.classList.add('guided');
        }
      }
    }

    // Update progress counter and hairline bar
    const shownDone = this.completed ? total : this.currentStepIndex;
    if (this.progressTextEl) {
      this.progressTextEl.textContent = `${shownDone} / ${total}`;
    }
    if (this.progressFillEl) {
      const pct = total > 0 ? (shownDone / total) * 100 : 0;
      this.progressFillEl.style.width = `${pct.toFixed(1)}%`;
    }

    // Update ultra-thin single playhead needle (Plan A: serene glide to next note + soft emerald on-beat glow)
    if (this.demoState === 'idle') {
      if (fullRefresh || prevStepIdx < 0 || this.completed) {
        this.snapPlayheadToGuidedStep();
      } else {
        this.startGuidedPlayheadGlide(prevStepIdx, this.currentStepIndex);
      }
    }
  }

  private refreshCurrentTimeline(): void {
    this.currentTimeline = buildSongTimeline(this.currentSong, this.getEffectiveBpm());
    this.currentCasualFlow = buildCasualFlow(this.currentSong, this.currentTimeline);
    this.rebuildWaterfallBars();
  }

  private rebuildWaterfallBars(): void {
    this.waterfallBars = buildWaterfallBars({
      playMode: this.prefs.playMode,
      timeline: this.currentTimeline,
      casualFlow: this.currentCasualFlow,
      accompanimentEnabled: this.prefs.accompanimentEnabled,
    });
  }

  private supportsPlayhead(): boolean {
    return this.prefs.scoreStyle === 'timeline' || this.prefs.scoreStyle === 'waterfall';
  }

  private renderWaterfallAtTime(songTimeSec: number, mode: 'guided' | 'onbeat' | 'demo'): void {
    if (this.prefs.scoreStyle !== 'waterfall' || !this.waterfallRenderer) return;
    this.lastWaterfallTimeSec = songTimeSec;
    this.waterfallRenderer.renderFrame({
      playheadSec: songTimeSec,
      speed: this.prefs.tempoMultiplier,
      activeStepIndex: this.currentStepIndex,
      completed: this.completed,
      isStepMode: this.isStepMode(),
      onBeat: mode === 'onbeat',
      demoMode: mode === 'demo',
      beatSecAt1x: this.currentTimeline.beatSecAt1x,
      beatsPerBar: this.currentTimeline.beatsPerBar,
      bars: this.waterfallBars,
      layout: this.prefs.keyboardLayout,
      keyboardWindow: this.keyboardWindow,
      labelMode: this.prefs.labelMode,
    });
  }

  private stopGuidedPlayheadGlide(): void {
    if (this.guidedGlideRafId !== null) {
      window.cancelAnimationFrame(this.guidedGlideRafId);
      this.guidedGlideRafId = null;
    }
  }

  private clearPlayhead(): void {
    this.stopGuidedPlayheadGlide();
    if (this.playheadEl) {
      this.playheadEl.remove();
      this.playheadEl = null;
    }
    this.playheadMeasureIdx = -1;
  }

  private mountPlayhead(
    measureIndex: number,
    leftPct: number,
    mode: 'guided' | 'onbeat' | 'demo',
  ): void {
    if (this.prefs.scoreStyle !== 'timeline') {
      this.clearPlayhead();
      return;
    }

    const measureEl = this.measureElements.get(measureIndex);
    const trackEl = measureEl?.querySelector<HTMLElement>('.measure-track');
    if (!trackEl) return;

    if (!this.playheadEl) {
      this.playheadEl = document.createElement('div');
      this.playheadEl.className = 'score-playhead';
    }
    this.playheadEl.classList.toggle('is-demo', mode === 'demo');
    this.playheadEl.classList.toggle('is-onbeat', mode === 'onbeat');

    if (this.playheadMeasureIdx !== measureIndex || this.playheadEl.parentElement !== trackEl) {
      trackEl.appendChild(this.playheadEl);
      this.playheadMeasureIdx = measureIndex;
      if (mode === 'demo' && measureEl) {
        this.scrollTokenIntoScoreView(measureEl);
      }
    }

    const clampedPct = Math.max(0.5, Math.min(99.5, leftPct));
    this.playheadEl.style.left = `${clampedPct.toFixed(2)}%`;
  }

  private renderPlayheadAtTime(songTimeSec: number, mode: 'guided' | 'onbeat' | 'demo'): void {
    if (this.prefs.scoreStyle === 'waterfall') {
      this.renderWaterfallAtTime(songTimeSec, mode);
      return;
    }
    if (this.prefs.scoreStyle !== 'timeline') {
      this.clearPlayhead();
      return;
    }
    const pos = resolvePlayheadFromAnchors(this.getActiveAnchors(), songTimeSec);
    if (!pos) return;
    this.mountPlayhead(pos.measureIndex, pos.leftPct, mode);
  }

  private renderGuidedPlayheadSnapshot(snap: GuidedPlayheadSnapshot): void {
    if (!this.supportsPlayhead() || !this.isStepMode()) {
      this.clearPlayhead();
      return;
    }
    this.renderPlayheadAtTime(snap.timeSec, snap.onBeat ? 'onbeat' : 'guided');
  }

  private snapPlayheadToGuidedStep(): void {
    this.stopGuidedPlayheadGlide();
    if (!this.supportsPlayhead() || !this.isStepMode()) {
      this.clearPlayhead();
      return;
    }
    const anchors = this.getActiveAnchors();
    if (anchors.length === 0) {
      if (this.prefs.scoreStyle === 'waterfall') {
        this.renderWaterfallAtTime(0, 'guided');
      } else {
        this.clearPlayhead();
      }
      return;
    }
    const totalDur =
      this.prefs.playMode === 'casual'
        ? this.currentCasualFlow.totalDurationSec
        : this.currentTimeline.totalDurationSec;
    const curTime = this.completed ? totalDur : (anchors[this.currentStepIndex]?.startSec ?? 0);
    const snap = this.guidedPlayhead.reset(curTime, performance.now());
    if (this.completed) {
      if (this.prefs.scoreStyle === 'waterfall') {
        this.renderWaterfallAtTime(totalDur, 'onbeat');
      } else {
        const last = anchors[anchors.length - 1];
        this.mountPlayhead(last.measureIndex, Math.min(99.5, last.leftPct + 10), 'onbeat');
      }
      return;
    }
    this.renderGuidedPlayheadSnapshot(snap);
  }

  /**
   * Plan A: Glides a single ultra-thin hairline (or gentle waterfall playhead) smoothly at real song speed
   * from the just-pressed note toward the next target note, then waits quietly there without rushing.
   */
  private startGuidedPlayheadGlide(fromStepIdx: number, toStepIdx: number): void {
    if (!this.supportsPlayhead() || !this.isStepMode()) {
      this.clearPlayhead();
      return;
    }
    const anchors = this.getActiveAnchors();
    const fromAnchor = anchors[fromStepIdx];
    const toAnchor = anchors[toStepIdx];
    if (!fromAnchor || !toAnchor) {
      this.snapPlayheadToGuidedStep();
      return;
    }

    const nowMs = performance.now();
    const snap = this.guidedPlayhead.onUserHitStep(
      fromAnchor.startSec,
      toAnchor.startSec,
      nowMs,
      this.prefs.tempoMultiplier,
    );
    this.renderGuidedPlayheadSnapshot(snap);

    if (this.guidedGlideRafId === null && this.guidedPlayhead.needsAnimation(nowMs)) {
      const tick = (tMs: number) => {
        if (
          this.demoState !== 'idle' ||
          this.completed ||
          !this.supportsPlayhead() ||
          !this.isStepMode()
        ) {
          this.guidedGlideRafId = null;
          return;
        }
        const nextSnap = this.guidedPlayhead.tick(tMs, this.prefs.tempoMultiplier);
        this.renderGuidedPlayheadSnapshot(nextSnap);
        if (this.guidedPlayhead.needsAnimation(tMs)) {
          this.guidedGlideRafId = window.requestAnimationFrame(tick);
        } else {
          this.guidedGlideRafId = null;
        }
      };
      this.guidedGlideRafId = window.requestAnimationFrame(tick);
    }
  }

  private handleDemoTimeUpdate(songTimeAt1x: number | null): void {
    if (songTimeAt1x === null) {
      if (this.isStepMode()) {
        this.snapPlayheadToGuidedStep();
      } else if (this.prefs.scoreStyle === 'waterfall') {
        const anchorSec = this.getActiveAnchors()[this.currentStepIndex]?.startSec ?? 0;
        this.renderWaterfallAtTime(anchorSec, 'guided');
      } else {
        this.clearPlayhead();
      }
      return;
    }
    this.stopGuidedPlayheadGlide();
    this.renderPlayheadAtTime(songTimeAt1x, 'demo');
  }

  private findMeasureIndexForStep(stepIndex: number): number {
    if (this.prefs.playMode === 'casual') {
      return this.currentCasualFlow.steps[stepIndex]?.measureIndex ?? -1;
    }
    for (const measure of this.currentSong.measures) {
      if (measure.notes.some((n) => n.stepIndex === stepIndex)) {
        return measure.index;
      }
    }
    return -1;
  }

  /**
   * Reliably centers the active note inside `.score-scroll` across both:
   * - Single-row horizontal ribbon mode (iPhone / compact landscape phones)
   * - Multi-row grid mode (iPad / desktop)
   * Avoids Safari's unreliable `scrollIntoView` inside short flex containers.
   */
  private scrollTokenIntoScoreView(targetEl: HTMLElement): void {
    const container = this.root.querySelector<HTMLElement>('.score-scroll');
    if (!container) return;

    const cRect = container.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    const isHorizontalRibbon =
      container.scrollWidth > container.clientWidth + 8 &&
      container.scrollHeight <= container.clientHeight + 10;

    if (isHorizontalRibbon) {
      const tokenCenterX = tRect.left - cRect.left + container.scrollLeft + tRect.width / 2;
      // Place active note at ~34% from left so the player can read upcoming notes ahead
      const targetLeft = Math.max(0, tokenCenterX - container.clientWidth * 0.34);
      container.scrollTo({ left: targetLeft, behavior: 'smooth' });
    } else {
      const measureEl = targetEl.closest<HTMLElement>('.measure-box') ?? targetEl;
      const mRect = measureEl.getBoundingClientRect();
      const topOffset = mRect.top - cRect.top + container.scrollTop;
      const targetTop = Math.max(0, topOffset - container.clientHeight * 0.3);
      container.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  }

  private renderCompletionBanner(): void {
    const scoreCard = this.root.querySelector('.score-card');
    if (!scoreCard) return;
    scoreCard.querySelector('.complete-banner')?.remove();

    const isCasual = this.prefs.playMode === 'casual';
    const banner = document.createElement('div');
    banner.className = 'complete-banner';
    banner.innerHTML = `
      <div class="complete-banner-left">
        <span class="complete-check">${ICONS.check}</span>
        <div>
          <div class="complete-title">${isCasual ? '随心弹完' : '完成'}《${this.escapeHtml(this.currentSong.title)}》</div>
          <div class="complete-sub">${
            isCasual
              ? '节奏感越来越顺了！可以再弹一遍，或切到「跟弹」模式练习找键位'
              : '可以再巩固一遍，或切换到自由模式不看亮灯自己弹'
          }</div>
        </div>
      </div>
      <div class="complete-actions">
        <button class="btn-secondary" data-action="complete-replay">再弹一遍</button>
        <button class="btn-primary" data-action="${isCasual ? 'mode-guided' : 'complete-free'}">${isCasual ? '切到跟弹' : '自由模式'}</button>
      </div>
    `;
    scoreCard.appendChild(banner);
  }

  private getEffectiveBpm(song: Song = this.currentSong): number {
    return this.prefs.bpmOverrides[song.id] ?? song.bpm;
  }

  private setSongBpmOverride(bpm: number): void {
    const clamped = Math.round(Math.max(40, Math.min(220, bpm)));
    this.prefs.bpmOverrides[this.currentSong.id] = clamped;
    this.refreshCurrentTimeline();
    this.savePrefs();
    if (this.demoState === 'playing') {
      void this.startDemo({ startFromSec: this.scheduler.getCurrentSongTimeSec() });
    } else if (this.demoState === 'paused') {
      this.scheduler.setSpeed(this.prefs.tempoMultiplier);
      if (this.prefs.scoreStyle === 'waterfall') {
        this.renderWaterfallAtTime(this.scheduler.getCurrentSongTimeSec(), 'demo');
      }
    } else if (this.prefs.scoreStyle === 'waterfall') {
      this.renderWaterfallAtTime(this.lastWaterfallTimeSec, 'guided');
    }
  }

  private clearSongBpmOverride(): void {
    delete this.prefs.bpmOverrides[this.currentSong.id];
    this.refreshCurrentTimeline();
    this.savePrefs();
    if (this.demoState === 'playing') {
      void this.startDemo({ startFromSec: this.scheduler.getCurrentSongTimeSec() });
    } else if (this.demoState === 'paused') {
      this.scheduler.setSpeed(this.prefs.tempoMultiplier);
      if (this.prefs.scoreStyle === 'waterfall') {
        this.renderWaterfallAtTime(this.scheduler.getCurrentSongTimeSec(), 'demo');
      }
    } else if (this.prefs.scoreStyle === 'waterfall') {
      this.renderWaterfallAtTime(this.lastWaterfallTimeSec, 'guided');
    }
  }

  private resetAllSettings(): void {
    this.stopDemo();
    const keepSongId = this.masterSong.id;
    this.prefs = {
      ...DEFAULT_PREFS,
      selectedSongId: keepSongId,
      bpmOverrides: {},
    };
    this.manualShiftSteps = 0;
    this.pcKeyCtrl.setSimple7Mode(this.prefs.keyboardLayout === 'simple7');
    this.pcKeyCtrl.setCasualMode(this.prefs.playMode === 'casual');
    this.clearAllActiveNoteSessions();
    this.audio.setSustain(this.prefs.sustainEnabled);
    this.currentSong = getSongVersionView(this.masterSong, this.prefs.songVersion);
    this.refreshCurrentTimeline();
    this.keyboardWindow = this.buildWindowForCurrentSong();
    this.currentStepIndex = 0;
    this.stepHitMidis.clear();
    this.lastAccompaniedMeasureIdx = -1;
    this.completed = false;
    this.savePrefs();
    this.render();
    this.showToast('已恢复默认设置');
  }

  // ---------- Demo Playback (Play / Pause / Resume / Seek / Stop) ----------

  private toggleDemo(): void {
    if (this.demoState === 'playing') {
      this.pauseDemo();
    } else if (this.demoState === 'paused') {
      void this.resumeDemo();
    } else {
      if (!this.completed && this.currentStepIndex > 0) {
        const anchor = this.getActiveAnchors()[this.currentStepIndex];
        if (anchor) {
          void this.startDemo({ startFromSec: anchor.startSec });
          return;
        }
      }
      void this.startDemo({ startFromStep: 0 });
    }
  }

  private async startDemo(opts: { startFromStep?: number; startFromSec?: number } = {}): Promise<void> {
    await this.audio.ensureUnlocked();
    this.stopGuidedPlayheadGlide();
    this.clearDemoVisuals();
    this.demoState = 'playing';
    this.updateDemoControlsUI();

    this.scheduler.start(this.currentSong, {
      speed: this.prefs.tempoMultiplier,
      overrideBpm: this.getEffectiveBpm(),
      metronome: this.prefs.metronomeEnabled,
      accompaniment: this.prefs.accompanimentEnabled,
      startFromStep: opts.startFromStep,
      startFromSec: opts.startFromSec,
    });
  }

  private pauseDemo(): void {
    if (this.demoState !== 'playing') return;
    this.scheduler.pause();
    this.demoState = 'paused';
    this.updateDemoControlsUI();
  }

  private async resumeDemo(): Promise<void> {
    if (this.demoState !== 'paused') return;
    await this.audio.ensureUnlocked();
    this.demoState = 'playing';
    this.updateDemoControlsUI();
    this.scheduler.resume();
  }

  private stopDemo(): void {
    this.scheduler.stop();
    this.clearDemoVisuals();
    if (this.demoState !== 'idle') {
      this.demoState = 'idle';
      this.updateDemoControlsUI();
    }
  }

  private handleDemoEventVisual(ev: TimelineEvent | null): void {
    this.clearDemoVisuals();
    if (!ev) return;

    const visualStepIdx =
      this.prefs.playMode === 'casual'
        ? this.findNearestStepIndexByTime(this.currentCasualFlow.anchors, ev.startSec)
        : ev.stepIndex;

    const el = this.stepElements.get(visualStepIdx);
    if (el) {
      el.classList.add('is-demo');
      this.demoActiveNoteEl = el;
      this.scrollTokenIntoScoreView(el);
    }

    for (const midi of ev.midis) {
      const displayMidi = this.toDisplayKeyMidi(midi);
      this.keyElements.get(displayMidi)?.classList.add('demo-active');
      this.demoActiveMidis.add(displayMidi);
    }
  }

  private clearDemoVisuals(): void {
    if (this.demoActiveNoteEl) {
      this.demoActiveNoteEl.classList.remove('is-demo');
      this.demoActiveNoteEl = null;
    }
    for (const midi of this.demoActiveMidis) {
      this.keyElements.get(midi)?.classList.remove('demo-active');
    }
    this.demoActiveMidis.clear();
  }

  private renderDemoControlsHTML(): string {
    if (this.demoState === 'playing') {
      return `
        <button class="pill-btn demo-btn active" data-action="toggle-demo" title="暂停示范 (空格)">
          ${ICONS.pause}
          <span>暂停</span>
        </button>
        <button class="icon-btn demo-stop-btn" data-action="stop-demo" title="结束示范" aria-label="结束示范">
          ${ICONS.stop}
        </button>
      `;
    }
    if (this.demoState === 'paused') {
      return `
        <button class="pill-btn demo-btn paused" data-action="toggle-demo" title="继续示范 (空格)">
          ${ICONS.play}
          <span>继续</span>
        </button>
        <button class="icon-btn demo-stop-btn" data-action="stop-demo" title="结束示范" aria-label="结束示范">
          ${ICONS.stop}
        </button>
      `;
    }
    return `
      <button class="pill-btn demo-btn" data-action="toggle-demo" title="示范播放，点击任意音符可从该处起播 (空格)">
        ${ICONS.play}
        <span>示范</span>
      </button>
    `;
  }

  private updateDemoControlsUI(): void {
    const group = this.root.querySelector<HTMLElement>('[data-role="demo-controls"]');
    if (!group) return;
    group.innerHTML = this.renderDemoControlsHTML();
  }

  // ---------- Song & Mode Actions ----------

  private selectSong(songId: string): void {
    const song = this.findSongById(songId);
    if (!song) return;
    this.stopDemo();
    this.pointerCtrl.releaseAll();
    this.pcKeyCtrl.releaseAll();

    this.masterSong = song;
    this.currentSong = getSongVersionView(this.masterSong, this.prefs.songVersion);
    this.refreshCurrentTimeline();
    this.prefs.selectedSongId = song.id;
    this.manualShiftSteps = 0;
    this.currentStepIndex = 0;
    this.stepHitMidis.clear();
    this.lastAccompaniedMeasureIdx = -1;
    this.completed = false;
    this.keyboardWindow = this.buildWindowForCurrentSong();
    this.activeModal = null;
    this.savePrefs();
    this.render();
  }

  private setSongVersion(version: SongVersion): void {
    if (this.prefs.songVersion === version) return;
    this.stopDemo();
    this.prefs.songVersion = version;
    this.currentSong = getSongVersionView(this.masterSong, version);
    this.refreshCurrentTimeline();
    this.currentStepIndex = 0;
    this.stepHitMidis.clear();
    this.lastAccompaniedMeasureIdx = -1;
    this.completed = false;
    this.manualShiftSteps = 0;
    this.keyboardWindow = this.buildWindowForCurrentSong();
    this.savePrefs();
    this.render();
  }

  private setPlayMode(mode: PlayMode): void {
    if (this.prefs.playMode === mode) return;
    const prevAnchorSec = this.getActiveAnchors()[this.currentStepIndex]?.startSec ?? 0;
    this.stopDemo();
    this.pointerCtrl.releaseAll();
    this.pcKeyCtrl.releaseAll();
    this.clearAllActiveNoteSessions();
    this.prefs.playMode = mode;
    this.pcKeyCtrl.setCasualMode(mode === 'casual');
    this.completed = false;
    this.stepHitMidis.clear();
    if (mode === 'casual' || mode === 'guided') {
      this.currentStepIndex = this.findNearestStepIndexByTime(
        this.getActiveAnchors(),
        prevAnchorSec,
      );
    }
    this.savePrefs();
    this.render();
    if (mode === 'casual') {
      this.showToast('随心模式：按任意琴键或键盘字母/数字即可顺谱演奏');
    }
  }

  private setKeyboardLayout(layout: KeyboardLayout, notify = false): void {
    if (this.prefs.keyboardLayout === layout) return;
    this.stopDemo();
    this.pointerCtrl.releaseAll();
    this.pcKeyCtrl.releaseAll();
    this.clearAllActiveNoteSessions();
    this.prefs.keyboardLayout = layout;
    this.pcKeyCtrl.setSimple7Mode(layout === 'simple7');
    this.stepHitMidis.clear();
    this.savePrefs();
    this.render();
    if (notify) {
      this.showToast(
        layout === 'simple7'
          ? '已切到简易 1–7 单排大键（跟弹自动匹配原曲音高）'
          : '已切回标准 15 键键盘',
      );
    }
  }

  private cycleTempo(): void {
    const steps = [0.5, 0.75, 1, 1.25];
    const idx = steps.indexOf(this.prefs.tempoMultiplier);
    this.prefs.tempoMultiplier = steps[(idx + 1) % steps.length];
    this.savePrefs();
    const chip = this.root.querySelector<HTMLButtonElement>('[data-action="cycle-tempo"]');
    if (chip) {
      chip.textContent = `${this.prefs.tempoMultiplier}×`;
    }
    if (this.demoState === 'playing') {
      void this.startDemo({ startFromSec: this.scheduler.getCurrentSongTimeSec() });
    } else if (this.demoState === 'paused') {
      this.scheduler.setSpeed(this.prefs.tempoMultiplier);
      if (this.prefs.scoreStyle === 'waterfall') {
        this.renderWaterfallAtTime(this.scheduler.getCurrentSongTimeSec(), 'demo');
      }
    } else if (this.prefs.scoreStyle === 'waterfall') {
      this.renderWaterfallAtTime(this.lastWaterfallTimeSec, 'guided');
    }
  }

  private deleteCustomSong(songId: string): void {
    this.customSongs = this.customSongs.filter((s) => s.id !== songId);
    saveCustomSongs(this.customSongs);
    if (this.masterSong.id === songId) {
      this.masterSong = BUILTIN_SONGS[0];
      this.currentSong = getSongVersionView(this.masterSong, this.prefs.songVersion);
      this.prefs.selectedSongId = this.masterSong.id;
      this.manualShiftSteps = 0;
      this.currentStepIndex = 0;
      this.lastAccompaniedMeasureIdx = -1;
      this.keyboardWindow = this.buildWindowForCurrentSong();
      this.savePrefs();
    }
    this.render();
    this.showToast('已删除乐谱');
  }

  private downloadSongFile(song: Song): void {
    const content = exportSongToText(song);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${song.title}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---------- Global Keyboard & Multi-Touch Bindings ----------

  private bindGlobalEvents(): void {
    // PC Keyboard bindings (disabled while typing inside modal inputs)
    window.addEventListener('keydown', (e) => {
      if (this.activeModal !== null) {
        if (e.key === 'Escape') {
          this.activeModal = null;
          this.render();
        }
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) {
          this.toggleDemo();
        }
        return;
      }

      // Always prevent default scrolling on mapped piano keys (especially Numpad 1–7 on long-press repeat!)
      if (!e.ctrlKey && !e.metaKey && !e.altKey && this.pcKeyCtrl.isMappedCode(e.code)) {
        e.preventDefault();
      }

      this.pcKeyCtrl.handleKeyDown(e);
    });

    window.addEventListener('keyup', (e) => {
      this.pcKeyCtrl.handleKeyUp(e);
    });

    // Global safety net: window blur or tab switch releases every pressed finger/key
    window.addEventListener('blur', () => {
      this.pointerCtrl.releaseAll();
      this.pcKeyCtrl.releaseAll();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.pointerCtrl.releaseAll();
        this.pcKeyCtrl.releaseAll();
        this.stopDemo();
        this.stopGuidedPlayheadGlide();
      }
    });

    // Global pointer tracking for smooth glissando & zero stuck keys
    window.addEventListener('pointermove', (e) => {
      if (this.pointerCtrl.getActivePointerCount() === 0) return;
      const midi = this.findMidiAtClientPoint(e.clientX, e.clientY);
      this.pointerCtrl.pointerMove(e.pointerId, midi);
    });

    window.addEventListener('pointerup', (e) => {
      this.pointerCtrl.pointerUp(e.pointerId);
    });

    window.addEventListener('pointercancel', (e) => {
      this.pointerCtrl.pointerCancel(e.pointerId);
    });

    window.addEventListener('resize', () => {
      if (this.isStepMode() && !this.completed) {
        const activeToken = this.stepElements.get(this.currentStepIndex);
        if (activeToken) {
          this.scrollTokenIntoScoreView(activeToken);
        }
      }
    });
  }

  private findMidiAtClientPoint(x: number, y: number): number | null {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const keyEl = el?.closest<HTMLElement>('.piano-key');
    if (!keyEl) return null;
    if (keyEl.classList.contains('locked')) return null;
    const midiStr = keyEl.dataset.midi;
    return midiStr ? Number(midiStr) : null;
  }

  private bindPianoSurfaceEvents(): void {
    const surface = this.pianoSurfaceEl;
    if (!surface) return;

    surface.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      void this.audio.ensureUnlocked();
      const midi = this.findMidiAtClientPoint(e.clientX, e.clientY);
      if (midi !== null) {
        this.pointerCtrl.pointerDown(e.pointerId, midi);
      }
    });

    // Prevent iOS Safari long-press context menu on keys
    surface.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---------- Rendering ----------

  private render(): void {
    this.clearPlayhead();
    if (this.waterfallRenderer) {
      this.waterfallRenderer.destroy();
      this.waterfallRenderer = null;
    }
    this.rebuildWaterfallBars();
    this.keyElements.clear();
    this.stepElements.clear();
    this.measureElements.clear();

    const rootClasses = [
      this.prefs.showPcHints ? '' : 'hide-pc-hints',
      this.prefs.keyboardLayout === 'simple7' ? 'layout-simple7' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const totalSteps = this.getActiveStepCount();
    const doneSteps = this.completed ? totalSteps : Math.min(totalSteps, this.currentStepIndex);
    const progressPct = totalSteps > 0 ? (doneSteps / totalSteps) * 100 : 0;

    this.root.className = rootClasses;
    this.root.innerHTML = `
      <header class="topbar">
        <div class="topbar-left">
          <button class="song-trigger" data-action="open-songs" title="切换曲目">
            <span class="audio-dot ${this.audioState}" data-role="audio-dot"></span>
            <span class="song-trigger-title">${this.escapeHtml(this.currentSong.title)}</span>
            <span class="song-badge ${this.getDifficultyClass(this.currentSong.difficulty)}">${this.escapeHtml(this.getDifficultyLabel(this.currentSong.difficulty))}</span>
            ${ICONS.chevronDown}
          </button>
        </div>

        <div class="topbar-center">
          <div class="segmented" role="tablist" aria-label="弹奏模式">
            <button
              class="segmented-btn ${this.prefs.playMode === 'casual' ? 'active' : ''}"
              data-action="mode-casual"
              role="tab"
              aria-selected="${this.prefs.playMode === 'casual'}"
              title="按任意琴键或字母数字键顺谱演奏，专注感受节奏"
            >随心</button>
            <button
              class="segmented-btn ${this.prefs.playMode === 'guided' ? 'active' : ''}"
              data-action="mode-guided"
              role="tab"
              aria-selected="${this.prefs.playMode === 'guided'}"
            >跟弹</button>
            <button
              class="segmented-btn ${this.prefs.playMode === 'free' ? 'active' : ''}"
              data-action="mode-free"
              role="tab"
              aria-selected="${this.prefs.playMode === 'free'}"
            >自由</button>
          </div>
        </div>

        <div class="topbar-right">
          <div class="demo-controls" data-role="demo-controls">
            ${this.renderDemoControlsHTML()}
          </div>
          ${
            this.isStepMode()
              ? `<button class="icon-btn" data-action="restart" title="重头开始">${ICONS.restart}</button>`
              : ''
          }
          <button class="pill-btn" data-action="open-import" title="导入简谱或文件">
            ${ICONS.plus}
            <span class="hide-sm">导入</span>
          </button>
          <button class="icon-btn" data-action="open-settings" title="琴键与音效设置" aria-label="设置">
            ${ICONS.sliders}
          </button>
          <button class="icon-btn" data-action="open-help" title="使用说明" aria-label="使用说明">
            ${ICONS.questionCircle}
          </button>
        </div>
      </header>

      <main class="workspace">
        <section class="score-card ${this.prefs.scoreStyle === 'waterfall' ? 'is-waterfall' : ''}" aria-label="简谱区">
          <div class="score-header">
            <div class="score-tip">
              ${
                this.prefs.playMode === 'casual'
                  ? `<span class="casual-mode-pill" title="当前为随心体验模式：按任意键都会顺谱奏出正确音符，想练习找键可切「跟弹」">随心 · 按任意键顺谱演奏</span>`
                  : ''
              }
              <span class="score-tip-text">${this.escapeHtml(
                this.currentSong.tip ??
                  this.currentSong.subtitle ??
                  '点击任意音符可从该处开始演奏',
              )}</span>
            </div>
            <div class="score-meta-right">
              <div class="score-switches-row">
                <div class="score-segmented" role="group" aria-label="乐谱样式" title="切换瀑布流、时间格或极简乐谱">
                  <button
                    class="score-seg-btn ${this.prefs.scoreStyle === 'waterfall' ? 'active' : ''}"
                    data-score-style="waterfall"
                  >瀑布流</button>
                  <button
                    class="score-seg-btn ${this.prefs.scoreStyle === 'timeline' ? 'active' : ''}"
                    data-score-style="timeline"
                  >时间格</button>
                  <button
                    class="score-seg-btn ${this.prefs.scoreStyle === 'compact' ? 'active' : ''}"
                    data-score-style="compact"
                  >极简</button>
                </div>
                <div class="score-segmented" role="group" aria-label="键盘模式" title="切换简易 1–7 单排大键或标准 15 键">
                  <button
                    class="score-seg-btn ${this.prefs.keyboardLayout === 'simple7' ? 'active' : ''}"
                    data-keyboard-layout="simple7"
                  >7键</button>
                  <button
                    class="score-seg-btn ${this.prefs.keyboardLayout === 'standard' ? 'active' : ''}"
                    data-keyboard-layout="standard"
                  >15键</button>
                </div>
                ${
                  this.masterSong.hasHighlightVersion
                    ? `<div class="score-segmented" role="group" aria-label="曲谱篇幅" title="切换精简片段或完整全曲">
                         <button class="score-seg-btn ${this.prefs.songVersion === 'highlight' ? 'active' : ''}" data-song-version="highlight">精简</button>
                         <button class="score-seg-btn ${this.prefs.songVersion === 'full' ? 'active' : ''}" data-song-version="full">完整</button>
                       </div>`
                    : ''
                }
              </div>
              <div class="score-chips-row">
                <button class="tempo-chip" data-action="cycle-tempo" title="切换示范倍速 (0.5× / 0.75× / 1× / 1.25×)">${this.prefs.tempoMultiplier}×</button>
                ${
                  this.isStepMode()
                    ? `<span class="progress-text" data-role="progress-text">${doneSteps} / ${totalSteps}</span>`
                    : `<span class="progress-text">${this.currentSong.measures.length} 小节 · ${this.getEffectiveBpm()} BPM</span>`
                }
              </div>
            </div>
          </div>
          ${
            this.isStepMode()
              ? `<div class="progress-track"><div class="progress-fill" data-role="progress-fill" style="width:${progressPct.toFixed(1)}%"></div></div>`
              : ''
          }
          ${
            this.prefs.scoreStyle === 'waterfall'
              ? `<div class="waterfall-stage" data-role="waterfall-stage" title="点击任意下落音条可从该处起播">
                   <canvas class="waterfall-canvas" data-role="waterfall-canvas"></canvas>
                 </div>`
              : `<div class="score-scroll">
                   <div class="measures-grid style-${this.prefs.scoreStyle}" data-role="measures-grid">
                     ${this.renderMeasuresHTML()}
                   </div>
                 </div>`
          }
        </section>

        <section class="piano-tray" aria-label="钢琴键盘">
          <div class="piano-surface" data-role="piano-surface">
            ${this.renderPianoKeysHTML()}
          </div>
        </section>
      </main>

      <div class="portrait-overlay ${this.portraitDismissed ? 'dismissed' : ''}">
        <div class="portrait-card">
          <div style="color: var(--accent)">${ICONS.rotatePhone}</div>
          <h3>横屏弹奏，手感更佳</h3>
          <p>将手机横过来，整屏可完整容纳 15 个白键，手指按压更宽敞、无需左右滑动。</p>
          <button class="btn-secondary" data-action="dismiss-portrait">竖屏继续</button>
        </div>
      </div>

      ${this.renderModalHTML()}
    `;

    this.cacheDomRefs();
    this.bindPianoSurfaceEvents();
    this.bindUiClicks();
    this.updateAudioDot();

    if (this.isStepMode()) {
      this.updateGuidedVisuals(-1, true);
      if (this.completed) {
        this.renderCompletionBanner();
      }
    } else if (this.prefs.scoreStyle === 'waterfall' && this.demoState === 'idle') {
      const anchorSec = this.getActiveAnchors()[this.currentStepIndex]?.startSec ?? 0;
      this.renderWaterfallAtTime(anchorSec, 'guided');
    }
    if (this.demoState !== 'idle') {
      this.renderPlayheadAtTime(this.scheduler.getCurrentSongTimeSec(), 'demo');
    }
    if (this.toastText) {
      this.renderToastOnly();
    }
  }

  private renderMeasuresHTML(): string {
    if (this.prefs.playMode === 'casual') {
      return this.renderCasualMeasuresHTML();
    }

    if (this.prefs.scoreStyle === 'compact') {
      return this.currentSong.measures
        .map((measure) => {
          const chordBadge =
            measure.chords && measure.chords.length > 0 && this.prefs.accompanimentEnabled
              ? `<span class="measure-chord-pill" title="左手自动和弦伴奏">${this.escapeHtml(measure.chords[0])}</span>`
              : '';
          const notesHtml = measure.notes.map((n) => this.renderCompactNoteHTML(n)).join('');
          return `<div class="measure-box" data-measure="${measure.index}">${chordBadge}${notesHtml}</div>`;
        })
        .join('');
    }

    const defaultBeats = parseTimeSignatureBeats(this.currentSong.timeSignature);
    const hasLyrics = Boolean(this.currentSong.hasLyrics);

    return this.currentSong.measures
      .map((measure) => {
        const totalBeats = Math.max(1, measure.totalBeats ?? defaultBeats);
        const chordBadge =
          measure.chords && measure.chords.length > 0 && this.prefs.accompanimentEnabled
            ? `<span class="measure-chord-pill" title="左手自动和弦伴奏">${this.escapeHtml(measure.chords[0])}</span>`
            : '';

        const playable = measure.notes.filter((n) => !n.isRest);
        let fallbackCursor = 0;
        const placed: { note: ScoreNote; startBeat: number; spanBeat: number }[] = [];
        for (const n of measure.notes) {
          const startBeat = typeof n.beatOffset === 'number' ? n.beatOffset : fallbackCursor;
          const spanBeat = typeof n.visualBeats === 'number' ? n.visualBeats : Math.max(0.22, n.duration);
          if (!n.isRest) {
            placed.push({ note: n, startBeat, spanBeat });
          }
          fallbackCursor += n.duration;
        }

        const notesHtml = placed
          .map((item, idx) => {
            const leftPct = Math.max(0, Math.min(96, (item.startBeat / totalBeats) * 100));
            const nextLeftPct =
              idx + 1 < placed.length
                ? Math.max(leftPct + 2.5, (placed[idx + 1].startBeat / totalBeats) * 100)
                : 100;
            const rawWidthPct = (item.spanBeat / totalBeats) * 100;
            const maxAllowedPct = Math.max(2.5, nextLeftPct - leftPct - 0.5);
            const widthPct = Math.max(3.2, Math.min(rawWidthPct, maxAllowedPct));
            const isLong = item.spanBeat >= 0.9 && widthPct >= 16;
            return this.renderTimelineNoteHTML(item.note, leftPct, widthPct, isLong);
          })
          .join('');

        const compactBarW = Math.round(Math.max(totalBeats * 62, playable.length * 26 + 16));

        return `
          <div class="measure-box" data-measure="${measure.index}" style="--beats:${totalBeats}; --compact-bar-w:${compactBarW}px;">
            <div class="measure-track ${hasLyrics ? 'with-lyrics' : ''}">
              ${chordBadge}
              <span class="measure-bar-num">${measure.index + 1}</span>
              ${notesHtml}
            </div>
          </div>
        `;
      })
      .join('');
  }

  private renderCompactNoteHTML(note: ScoreNote): string {
    if (note.isRest) {
      return `<span class="note-token compact-token is-rest"><span class="note-token-top">0</span></span>`;
    }

    const beams: 0 | 1 | 2 =
      note.duration <= 0.375 ? 2 : note.duration <= 0.75 ? 1 : 0;
    const dotted =
      Math.abs(note.duration - 1.5) < 0.02 ||
      Math.abs(note.duration - 0.75) < 0.02 ||
      Math.abs(note.duration - 0.375) < 0.02;
    const sustainCount =
      note.duration >= 2 && Number.isInteger(note.duration) ? note.duration - 1 : 0;
    const dashes = sustainCount > 0 ? `<span class="sustain-dash">${'—'.repeat(sustainCount)}</span>` : '';

    const inner = note.midis
      .map((midi) => renderJianpuHTML(midiToJianpu(midi), { beams, dotted }))
      .join('');

    return `<span class="note-token compact-token" data-step="${note.stepIndex}"><span class="note-token-top">${inner}${dashes}</span></span>`;
  }

  private renderTimelineNoteHTML(
    note: ScoreNote,
    leftPct: number,
    widthPct: number,
    isLong: boolean,
  ): string {
    const beams: 0 | 1 | 2 =
      note.duration <= 0.375 ? 2 : note.duration <= 0.75 ? 1 : 0;
    const dotted =
      Math.abs(note.duration - 1.5) < 0.02 ||
      Math.abs(note.duration - 0.75) < 0.02 ||
      Math.abs(note.duration - 0.375) < 0.02;

    const inner = note.midis
      .map((midi) => renderJianpuHTML(midiToJianpu(midi), { beams, dotted }))
      .join('');

    return `
      <span
        class="note-token timeline-pill ${isLong ? 'is-long' : ''}"
        data-step="${note.stepIndex}"
        style="left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%;"
      >
        <span class="note-token-top">${inner}</span>
      </span>
    `;
  }

  private renderCasualMeasuresHTML(): string {
    const defaultBeats = parseTimeSignatureBeats(this.currentSong.timeSignature);

    if (this.prefs.scoreStyle === 'compact') {
      return this.currentSong.measures
        .map((measure) => {
          const steps = this.currentCasualFlow.byMeasure.get(measure.index) ?? [];
          const notesHtml = steps.map((tap) => this.renderCasualCompactTokenHTML(tap)).join('');
          return `<div class="measure-box" data-measure="${measure.index}">${notesHtml}</div>`;
        })
        .join('');
    }

    return this.currentSong.measures
      .map((measure) => {
        const totalBeats = Math.max(1, measure.totalBeats ?? defaultBeats);
        const steps = this.currentCasualFlow.byMeasure.get(measure.index) ?? [];
        const notesHtml = steps.map((tap) => this.renderCasualTimelineTokenHTML(tap)).join('');
        const compactBarW = Math.round(Math.max(totalBeats * 62, steps.length * 22 + 16));

        return `
          <div class="measure-box" data-measure="${measure.index}" style="--beats:${totalBeats}; --compact-bar-w:${compactBarW}px;">
            <div class="measure-track">
              <span class="measure-bar-num">${measure.index + 1}</span>
              ${notesHtml}
            </div>
          </div>
        `;
      })
      .join('');
  }

  private renderCasualCompactTokenHTML(tap: CasualTapStep): string {
    if (tap.isAccompanimentOnly || !tap.melodyNote) {
      return `<span class="note-token compact-token is-acc-dot" data-step="${tap.stepIndex}" title="左手伴奏节拍">•</span>`;
    }
    const note = tap.melodyNote;
    const beams: 0 | 1 | 2 = note.duration <= 0.375 ? 2 : note.duration <= 0.75 ? 1 : 0;
    const dotted =
      Math.abs(note.duration - 1.5) < 0.02 ||
      Math.abs(note.duration - 0.75) < 0.02 ||
      Math.abs(note.duration - 0.375) < 0.02;
    const inner = note.midis
      .map((midi) => renderJianpuHTML(midiToJianpu(midi), { beams, dotted }))
      .join('');
    return `<span class="note-token compact-token" data-step="${tap.stepIndex}"><span class="note-token-top">${inner}</span></span>`;
  }

  private renderCasualTimelineTokenHTML(tap: CasualTapStep): string {
    if (tap.isAccompanimentOnly || !tap.melodyNote) {
      return `
        <span
          class="note-token timeline-pill is-acc-dot"
          data-step="${tap.stepIndex}"
          style="left:${tap.leftPct.toFixed(2)}%; width:${tap.widthPct.toFixed(2)}%;"
          title="左手伴奏节拍"
        >•</span>
      `;
    }
    const note = tap.melodyNote;
    const beams: 0 | 1 | 2 = note.duration <= 0.375 ? 2 : note.duration <= 0.75 ? 1 : 0;
    const dotted =
      Math.abs(note.duration - 1.5) < 0.02 ||
      Math.abs(note.duration - 0.75) < 0.02 ||
      Math.abs(note.duration - 0.375) < 0.02;
    const inner = note.midis
      .map((midi) => renderJianpuHTML(midiToJianpu(midi), { beams, dotted }))
      .join('');
    const isLong = tap.widthPct >= 16;
    return `
      <span
        class="note-token timeline-pill ${isLong ? 'is-long' : ''}"
        data-step="${tap.stepIndex}"
        style="left:${tap.leftPct.toFixed(2)}%; width:${tap.widthPct.toFixed(2)}%;"
      >
        <span class="note-token-top">${inner}</span>
      </span>
    `;
  }

  private renderPianoKeysHTML(): string {
    if (this.prefs.keyboardLayout === 'simple7') {
      const simpleKeys: { degree: 1 | 2 | 3 | 4 | 5 | 6 | 7; midi: number; note: string; pc: string }[] = [
        { degree: 1, midi: 60, note: 'C', pc: 'A' },
        { degree: 2, midi: 62, note: 'D', pc: 'S' },
        { degree: 3, midi: 64, note: 'E', pc: 'D' },
        { degree: 4, midi: 65, note: 'F', pc: 'F' },
        { degree: 5, midi: 67, note: 'G', pc: 'G' },
        { degree: 6, midi: 69, note: 'A', pc: 'H' },
        { degree: 7, midi: 71, note: 'B', pc: 'J' },
      ];
      const whiteHtml = simpleKeys
        .map((k) => {
          const labelText = this.prefs.labelMode === 'note' ? k.note : String(k.degree);
          const subText = this.prefs.labelMode === 'jianpu' ? k.note : '';
          return `
            <div class="piano-key white simple7-key" data-midi="${k.midi}" role="button" aria-label="${labelText}">
              <span class="key-pc-hint">${k.degree} / ${k.pc}</span>
              <span class="key-label">${labelText}</span>
              ${subText ? `<span class="key-sub-label">${subText}</span>` : ''}
            </div>
          `;
        })
        .join('');
      return `<div class="white-keys-layer simple7-layer">${whiteHtml}</div>`;
    }

    const { keys, whiteCount } = this.keyboardWindow;
    const whiteKeys = keys.filter((k) => !k.isBlack);
    const blackKeys = keys.filter((k) => k.isBlack);

    const shouldDimBlack =
      this.prefs.dimUnusedBlackKeys && !this.currentSong.usesAccidentals;
    const shouldLockBlack = shouldDimBlack && this.prefs.playMode === 'guided';

    const whiteHtml = whiteKeys
      .map((key) => {
        const pcHint = midiToPcKeyHint(key.midi);
        const labelHtml = this.renderKeyLabelHTML(key.midi, false);
        const subHtml =
          this.prefs.labelMode === 'jianpu' && key.jianpu.degree === 1
            ? `<span class="key-sub-label">${key.name}</span>`
            : '';
        return `
          <div class="piano-key white" data-midi="${key.midi}" role="button" aria-label="${key.name}">
            ${pcHint ? `<span class="key-pc-hint">${pcHint}</span>` : ''}
            ${labelHtml}
            ${subHtml}
          </div>
        `;
      })
      .join('');

    const whiteWidthPct = 100 / whiteCount;
    const blackWidthPct = whiteWidthPct * 0.62;

    const blackHtml = blackKeys
      .map((key) => {
        const leftPct = (key.whiteIndex + 1) * whiteWidthPct - blackWidthPct / 2;
        const pcHint = midiToPcKeyHint(key.midi);
        const labelHtml = this.renderKeyLabelHTML(key.midi, true);
        const classes = [
          'piano-key',
          'black',
          shouldDimBlack ? 'dimmed' : '',
          shouldLockBlack ? 'locked' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return `
          <div
            class="${classes}"
            data-midi="${key.midi}"
            style="left:${leftPct.toFixed(3)}%; width:${blackWidthPct.toFixed(3)}%;"
            role="button"
            aria-label="${key.name}"
          >
            ${pcHint ? `<span class="key-pc-hint">${pcHint}</span>` : ''}
            ${labelHtml}
          </div>
        `;
      })
      .join('');

    return `<div class="white-keys-layer">${whiteHtml}</div>${blackHtml}`;
  }

  private renderKeyLabelHTML(midi: number, isBlack: boolean): string {
    const info = midiToJianpu(midi);
    if (this.prefs.labelMode === 'minimal') {
      if (!isBlack && info.degree === 1) {
        return `<span class="key-label">${midiToName(midi)}</span>`;
      }
      return '';
    }
    if (this.prefs.labelMode === 'note') {
      return `<span class="key-label">${midiToName(midi)}</span>`;
    }
    // Default: Jianpu
    return `<span class="key-label">${renderJianpuHTML(info)}</span>`;
  }

  private renderModalHTML(): string {
    if (!this.activeModal) return '';

    if (this.activeModal === 'songs') {
      return this.renderSongsModalHTML();
    }
    if (this.activeModal === 'import') {
      return this.renderImportModalHTML();
    }
    if (this.activeModal === 'settings') {
      return this.renderSettingsModalHTML();
    }
    if (this.activeModal === 'help') {
      return this.renderHelpModalHTML();
    }
    return '';
  }

  private getDifficultyLabel(diff: SongDifficulty | string | undefined): SongDifficulty {
    return normalizeSongDifficulty(diff) ?? '自定义';
  }

  private getDifficultyClass(diff: SongDifficulty | string | undefined): string {
    const label = this.getDifficultyLabel(diff);
    if (label === '简单') return 'diff-easy';
    if (label === '中等') return 'diff-medium';
    if (label === '困难') return 'diff-hard';
    return 'diff-custom';
  }

  private renderSongsModalHTML(): string {
    const allSongs = this.getAllSongs();
    const categories: ('全部' | SongCategory)[] = ['全部', '流行热歌', '古典名曲', '动漫影视', '我的导入'];
    const difficulties: ('全部' | '简单' | '中等' | '困难')[] = ['全部', '简单', '中等', '困难'];

    const catSongs =
      this.libraryCategory === '全部'
        ? allSongs
        : allSongs.filter((s) => s.category === this.libraryCategory);

    const diffRank: Record<SongDifficulty, number> = { 简单: 0, 中等: 1, 困难: 2, 自定义: 3 };
    const filteredSongs = (
      this.libraryDifficulty === '全部'
        ? catSongs
        : catSongs.filter((s) => this.getDifficultyLabel(s.difficulty) === this.libraryDifficulty)
    )
      .slice()
      .sort(
        (a, b) =>
          diffRank[this.getDifficultyLabel(a.difficulty)] -
          diffRank[this.getDifficultyLabel(b.difficulty)],
      );

    const getCatClass = (cat: SongCategory) => {
      if (cat === '流行热歌') return 'cat-pop';
      if (cat === '古典名曲') return 'cat-classical';
      if (cat === '动漫影视') return 'cat-anime';
      return 'cat-custom';
    };

    const renderCard = (song: Song) => {
      const isCustom = !song.builtin;
      const isSelected = song.id === this.masterSong.id;
      const initial = song.title.slice(0, 1);
      const effBpm = this.getEffectiveBpm(song);
      const diffLabel = this.getDifficultyLabel(song.difficulty);
      const diffClass = this.getDifficultyClass(song.difficulty);

      return `
        <div class="library-card ${isSelected ? 'selected' : ''}" data-select-song="${song.id}">
          <div class="library-artwork ${getCatClass(song.category)}">${this.escapeHtml(initial)}</div>
          <div class="library-card-info">
            <div class="library-card-title">${this.escapeHtml(song.title)}</div>
            <div class="library-card-artist">${this.escapeHtml(song.artist ?? song.category)}</div>
            ${song.subtitle ? `<div class="library-card-desc">${this.escapeHtml(song.subtitle)}</div>` : ''}
            <div class="library-card-tags">
              <span class="micro-tag ${diffClass}">${diffLabel}</span>
              <span class="micro-tag">${effBpm} BPM</span>
              ${song.hasHighlightVersion ? '<span class="micro-tag accent">精简/完整</span>' : ''}
              ${!song.usesAccidentals ? '<span class="micro-tag">纯白键</span>' : ''}
            </div>
          </div>
          ${
            isCustom
              ? `<div class="song-item-actions">
                   <button class="icon-btn" data-export-song="${song.id}" title="导出 .txt">${ICONS.download}</button>
                   <button class="icon-btn" data-delete-song="${song.id}" title="删除乐谱">${ICONS.trash}</button>
                 </div>`
              : isSelected
                ? `<span style="color:var(--accent); flex-shrink:0;">${ICONS.check}</span>`
                : ''
          }
        </div>
      `;
    };

    return `
      <div class="backdrop">
        <div class="modal-sheet wide" role="dialog" aria-modal="true" data-stop-prop>
          <div class="modal-header">
            <h3 class="modal-title">曲库（${allSongs.length} 首）</h3>
            <div style="display:flex; align-items:center; gap:8px;">
              <button class="pill-btn active" data-action="open-import">${ICONS.plus}导入 .mid / 简谱</button>
              <button class="icon-btn" data-action="close-modal" aria-label="关闭">${ICONS.close}</button>
            </div>
          </div>

          <div class="library-filters">
            <div class="library-tabs" role="tablist" aria-label="曲目分类">
              ${categories
                .map((cat) => {
                  const count =
                    cat === '全部'
                      ? allSongs.length
                      : allSongs.filter((s) => s.category === cat).length;
                  if (cat === '我的导入' && count === 0) return '';
                  return `<button class="library-tab ${this.libraryCategory === cat ? 'active' : ''}" data-lib-cat="${cat}">${cat} (${count})</button>`;
                })
                .join('')}
            </div>

            <div class="library-diff-bar" role="tablist" aria-label="难度筛选">
              ${difficulties
                .map((diff) => {
                  const count =
                    diff === '全部'
                      ? catSongs.length
                      : catSongs.filter((s) => this.getDifficultyLabel(s.difficulty) === diff).length;
                  const text = diff === '全部' ? '全部难度' : diff;
                  const tone =
                    diff === '简单'
                      ? 'tone-easy'
                      : diff === '中等'
                        ? 'tone-medium'
                        : diff === '困难'
                          ? 'tone-hard'
                          : '';
                  return `<button class="library-diff-pill ${tone} ${this.libraryDifficulty === diff ? 'active' : ''}" data-lib-diff="${diff}">${text} (${count})</button>`;
                })
                .join('')}
            </div>
          </div>

          <div class="modal-body">
            ${
              filteredSongs.length > 0
                ? `<div class="library-grid">${filteredSongs.map((s) => renderCard(s)).join('')}</div>`
                : `<div class="library-empty">当前分类下暂无「${this.libraryDifficulty}」难度曲目，可切换其他难度或分类查看。</div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  private renderImportModalHTML(): string {
    const hasMidi = this.pendingMidiBuffer !== null;
    const midiRes = this.pendingMidiResult;

    const preview = this.importTab === 'text' && this.importDraft.trim() ? parseScoreText(this.importDraft) : null;
    const canConfirm =
      this.importTab === 'midi' ? Boolean(hasMidi && midiRes?.ok && midiRes.song) : Boolean(preview?.ok);

    let midiBodyHtml = '';
    if (hasMidi) {
      if (midiRes?.ok && midiRes.song) {
        const s = midiRes.song;
        const timeline = buildSongTimeline(s);
        const durText = formatDurationMMSS(timeline.totalDurationSec);
        midiBodyHtml = `
          <div class="midi-preview-card">
            <div class="midi-preview-top">
              <div>
                <div class="midi-preview-title">${this.escapeHtml(s.title)}</div>
                <div class="midi-preview-meta">
                  原曲 ${s.bpm} BPM · 1× 时长 ${durText} · 共 ${s.playableSteps.length} 音符 · ${
                    (midiRes.blackKeyCount ?? 0) === 0 ? '纯白键' : `含 ${midiRes.blackKeyCount} 处黑键`
                  }
                </div>
              </div>
              <button class="pill-btn subtle" data-action="clear-midi">重选</button>
            </div>
            <div class="setting-row" style="padding: 8px 0 0; border-top: 1px solid var(--border);">
              <div>
                <div class="setting-label" style="font-size:13px;">保持原曲原调</div>
                <div class="setting-desc">关闭时自动智能移调减少黑键；开启后严格保留原曲音高</div>
              </div>
              <label class="apple-switch">
                <input type="checkbox" data-action-toggle="midi-keep-key" ${this.pendingMidiKeepKey ? 'checked' : ''} />
                <span class="apple-slider"></span>
              </label>
            </div>
          </div>
          <div class="validation-box ok">
            解析就绪：已自动分离右手旋律与左手伴奏轨，1× 播放与原 MIDI 节奏同步。
          </div>
        `;
      } else {
        midiBodyHtml = `
          <div class="validation-box error">
            ${this.escapeHtml(midiRes?.error ?? 'MIDI 文件解析失败')}
          </div>
          <div style="margin-top:12px;">
            <button class="pill-btn" data-action="clear-midi">重新选择文件</button>
          </div>
        `;
      }
    } else {
      midiBodyHtml = `
        <label class="midi-dropzone" data-role="midi-dropzone">
          <span class="midi-dropzone-icon">${ICONS.upload}</span>
          <span class="midi-dropzone-title">拖拽 .mid 文件到此处，或点击选择</span>
          <span class="midi-dropzone-sub">支持标准双轨钢琴 MIDI，自动分离右手旋律与左手伴奏</span>
          <input type="file" accept=".mid,.midi,audio/midi,audio/x-midi" data-role="midi-upload" style="display:none;" />
        </label>

        <div class="import-note-box">
          <div><strong>如何获取标准 .mid 文件？</strong> 可在 <strong>人人钢琴网</strong>（下载 <strong>Midi文件</strong>）或 <strong>MuseScore</strong> 获取。</div>
          <div style="margin-top:4px;"><strong>本地隐私存储：</strong>你导入的乐谱仅保存在当前浏览器本地，不会上传，也不会影响网页原有曲库，可随时在「我的导入」中删除。</div>
        </div>
      `;
    }

    const validationHtml = this.importTab === 'text' ? this.buildTextValidationHTML(preview) : '';
    const textBodyHtml = `
      <label class="field-label" for="score-input">粘贴纯文本简谱，或上传 .txt / .json 文件</label>
      <textarea
        id="score-input"
        class="score-textarea"
        placeholder="例如：\n标题: 小星星\n速度: 108\n拍号: 4/4\n\n1 1 5 5 | 6 6 5 - | 4 4 3 3 | 2 2 1 -"
      >${this.escapeHtml(this.importDraft)}</textarea>

      <div class="import-toolbar">
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <label class="pill-btn" style="cursor:pointer;">
            ${ICONS.upload}上传 .txt / .json
            <input type="file" accept=".txt,.json,text/plain,application/json" data-role="text-upload" style="display:none;" />
          </label>
          <button class="pill-btn subtle" data-action="fill-sample">填入示例</button>
        </div>
        <span style="font-size:12px; color:var(--text-tertiary);">支持 3/ 半拍 · 3// 十六分 · 3. 附点 · - 延长</span>
      </div>

      <div data-role="import-validation">${validationHtml}</div>
    `;

    return `
      <div class="backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" data-stop-prop>
          <div class="modal-header">
            <h3 class="modal-title">导入乐谱</h3>
            <div style="display:flex; align-items:center; gap:10px;">
              <div class="segmented" role="tablist">
                <button class="segmented-btn ${this.importTab === 'midi' ? 'active' : ''}" data-import-tab="midi">上传 .mid</button>
                <button class="segmented-btn ${this.importTab === 'text' ? 'active' : ''}" data-import-tab="text">文本简谱</button>
              </div>
              <button class="icon-btn" data-action="close-modal" aria-label="关闭">${ICONS.close}</button>
            </div>
          </div>
          <div class="modal-body">
            ${this.importTab === 'midi' ? midiBodyHtml : textBodyHtml}
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" data-action="close-modal">取消</button>
            <button
              class="btn-primary"
              data-action="confirm-import"
              ${canConfirm ? '' : 'disabled'}
            >保存并开弹</button>
          </div>
        </div>
      </div>
    `;
  }

  private buildTextValidationHTML(preview: ReturnType<typeof parseScoreText> | null): string {
    if (!preview) return '';
    if (preview.ok && preview.song) {
      const s = preview.song;
      const report = s.rhythmReport;
      const durText = formatDurationMMSS(report?.totalDurationSec ?? buildSongTimeline(s).totalDurationSec);
      const rhythmBadge =
        report?.rhythmQuality === 'exact'
          ? '节拍规整'
          : `第 ${report?.offBeatMeasures.slice(0, 3).join('、')} 等小节拍数不齐（可导入后点拍校准）`;
      const cls = report?.rhythmQuality === 'exact' ? 'ok' : 'warn';
      return `
        <div class="validation-box ${cls}">
          解析成功：《${this.escapeHtml(s.title)}》· ${s.measures.length} 小节 / ${s.playableSteps.length} 音符 · 1× 约 ${durText}（${s.bpm} BPM）· ${rhythmBadge}
        </div>
      `;
    }
    return `
      <div class="validation-box error">
        ${preview.errors.slice(0, 3).map((e) => `<div>• ${this.escapeHtml(e.message)}</div>`).join('')}
      </div>
    `;
  }

  private renderSettingsModalHTML(): string {
    const startName = midiToName(this.keyboardWindow.startMidi);
    const endName = midiToName(this.keyboardWindow.endMidi);
    const effectiveBpm = this.getEffectiveBpm();
    const isBpmOverridden = this.prefs.bpmOverrides[this.currentSong.id] !== undefined;
    const timeline1x = buildSongTimeline(this.currentSong, effectiveBpm);

    return `
      <div class="backdrop">
        <div class="modal-sheet narrow" role="dialog" aria-modal="true" data-stop-prop>
          <div class="modal-header">
            <h3 class="modal-title">琴键与节奏设置</h3>
            <button class="icon-btn" data-action="close-modal" aria-label="关闭">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div class="setting-group">
              <div class="setting-row">
                <div>
                  <div class="setting-label">键盘模式</div>
                  <div class="setting-desc">简易模式只留 1–7 单排大白键，跟弹自动匹配原曲音高</div>
                </div>
                <div class="segmented">
                  ${(['standard', 'simple7'] as KeyboardLayout[])
                    .map((layout) => {
                      const text = layout === 'standard' ? '标准 15 键' : '简易 1–7';
                      return `<button class="segmented-btn ${this.prefs.keyboardLayout === layout ? 'active' : ''}" data-keyboard-layout="${layout}">${text}</button>`;
                    })
                    .join('')}
                </div>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">乐谱样式</div>
                  <div class="setting-desc">瀑布流为竖向下落对齐琴键；时间格按拍长排布；极简为经典排布</div>
                </div>
                <div class="segmented">
                  ${(['waterfall', 'timeline', 'compact'] as ScoreStyle[])
                    .map((style) => {
                      const text = style === 'waterfall' ? '瀑布流' : style === 'timeline' ? '时间格' : '极简';
                      return `<button class="segmented-btn ${this.prefs.scoreStyle === style ? 'active' : ''}" data-score-style="${style}">${text}</button>`;
                    })
                    .join('')}
                </div>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">琴键标注</div>
                  <div class="setting-desc">选择键面上显示的音符标记</div>
                </div>
                <div class="segmented">
                  ${(['jianpu', 'note', 'minimal'] as LabelMode[])
                    .map((mode) => {
                      const text = mode === 'jianpu' ? '简谱' : mode === 'note' ? '音名' : '极简';
                      return `<button class="segmented-btn ${this.prefs.labelMode === mode ? 'active' : ''}" data-label-mode="${mode}">${text}</button>`;
                    })
                    .join('')}
                </div>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">纯白键曲淡化黑键</div>
                  <div class="setting-desc">跟弹纯白键曲目时淡化并防误触黑键</div>
                </div>
                <label class="apple-switch">
                  <input type="checkbox" data-toggle="dimUnusedBlackKeys" ${this.prefs.dimUnusedBlackKeys ? 'checked' : ''} />
                  <span class="apple-slider"></span>
                </label>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">自动左手钢琴伴奏</div>
                  <div class="setting-desc">跟弹或示范时，自动播放对应的左手伴奏音轨</div>
                </div>
                <label class="apple-switch">
                  <input type="checkbox" data-toggle="accompanimentEnabled" ${this.prefs.accompanimentEnabled ? 'checked' : ''} />
                  <span class="apple-slider"></span>
                </label>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">柔和延音踏板</div>
                  <div class="setting-desc">松手后琴声自然延续</div>
                </div>
                <label class="apple-switch">
                  <input type="checkbox" data-toggle="sustainEnabled" ${this.prefs.sustainEnabled ? 'checked' : ''} />
                  <span class="apple-slider"></span>
                </label>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">轻柔节拍器</div>
                  <div class="setting-desc">默认关闭；开启后示范播放时伴随轻柔节拍声</div>
                </div>
                <label class="apple-switch">
                  <input type="checkbox" data-toggle="metronomeEnabled" ${this.prefs.metronomeEnabled ? 'checked' : ''} />
                  <span class="apple-slider"></span>
                </label>
              </div>

              <div class="setting-row">
                <div>
                  <div class="setting-label">显示电脑键盘字母</div>
                  <div class="setting-desc">桌面端显示键位提示（平板触屏自动隐藏）</div>
                </div>
                <label class="apple-switch">
                  <input type="checkbox" data-toggle="showPcHints" ${this.prefs.showPcHints ? 'checked' : ''} />
                  <span class="apple-slider"></span>
                </label>
              </div>
            </div>

            <div class="setting-group">
              <div class="setting-row" style="flex-direction:column; align-items:stretch; gap:10px;">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                  <div>
                    <div class="setting-label">《${this.escapeHtml(this.currentSong.title)}》1× 原速校准</div>
                    <div class="setting-desc" data-role="bpm-summary">
                      当前 1× = ${effectiveBpm} BPM · 预计 ${formatDurationMMSS(timeline1x.totalDurationSec)}
                    </div>
                  </div>
                  <button class="tap-btn" data-action="tap-tempo">跟着原曲点拍</button>
                </div>
                <div style="display:flex; align-items:center; gap:6px; justify-content:flex-end;">
                  <button class="pill-btn" data-bpm-delta="-4">-4</button>
                  <button class="pill-btn" data-bpm-delta="-1">-1</button>
                  <button class="pill-btn" data-bpm-delta="1">+1</button>
                  <button class="pill-btn" data-bpm-delta="4">+4</button>
                  ${
                    isBpmOverridden
                      ? `<button class="pill-btn subtle" data-action="bpm-reset">恢复 ${this.currentSong.bpm}</button>`
                      : ''
                  }
                </div>
              </div>
            </div>

            <div class="setting-group">
              <div class="setting-row">
                <div>
                  <div class="setting-label">琴键音域窗口</div>
                  <div class="setting-desc">当前整屏显示 ${startName} – ${endName}（15 白键零滚动）</div>
                </div>
                <div style="display:flex; gap:6px;">
                  <button class="pill-btn" data-shift="-3">左移</button>
                  <button class="pill-btn subtle" data-shift="0">自动</button>
                  <button class="pill-btn" data-shift="3">右移</button>
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer" style="justify-content: space-between;">
            <button class="btn-secondary" data-action="reset-settings">恢复默认设置</button>
            <button class="btn-primary" data-action="close-modal">完成</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderHelpModalHTML(): string {
    return `
      <div class="backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" data-stop-prop>
          <div class="modal-header">
            <h3 class="modal-title">使用说明</h3>
            <button class="icon-btn" data-action="close-modal" aria-label="关闭">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div class="guide-list">
              <div class="guide-item">
                <span class="guide-num">1</span>
                <div>
                  <h4>瀑布流与简谱读法</h4>
                  <p>
                    默认<strong>瀑布流</strong>会将音条竖直下落并精准对齐下方琴键，音条落到底部判定线即可按键（未按时会温柔停在线上等你）；也可在右上角切回<strong>时间格</strong>或<strong>极简</strong>简谱（数字 <strong>1–7</strong> 对应 Do 到 Si，上下圆点为高低八度）。
                  </p>
                </div>
              </div>

              <div class="guide-item">
                <span class="guide-num">2</span>
                <div>
                  <h4>随心、跟弹与自由模式</h4>
                  <p>
                    <strong>随心</strong>：零门槛节奏体验！按任意琴键或电脑字母/数字键（<span class="kbd">A</span>–<span class="kbd">Z</span>、<span class="kbd">0</span>–<span class="kbd">9</span>）都会顺着乐谱奏出正确音符，专注感受旋律与拍子。<br/>
                    <strong>跟弹</strong>：琴键亮灯提示当前音，按对自动推进，适合练习找键。<br/>
                    <strong>自由</strong>：完整看谱自由弹奏。点右上角<strong>「示范」</strong>（空格可暂停/继续）试听，点击乐谱任意音符可从该处起播。
                  </p>
                </div>
              </div>

              <div class="guide-item">
                <span class="guide-num">3</span>
                <div>
                  <h4>触屏与键盘操作</h4>
                  <p>
                    平板与手机横屏支持多指触控；电脑键盘中音用 <span class="kbd">A</span>–<span class="kbd">J</span>（或数字键 <span class="kbd">1</span>–<span class="kbd">7</span>），高音用 <span class="kbd">Q</span>–<span class="kbd">U</span>，低音用 <span class="kbd">Z</span>–<span class="kbd">M</span>，按住 <span class="kbd">Shift</span> 弹黑键。觉得 15 键太宽时，可点乐谱栏的<strong>「15键 / 7键」</strong>切换单排 1–7 简易大键。
                  </p>
                </div>
              </div>

              <div class="guide-item">
                <span class="guide-num">4</span>
                <div>
                  <h4>导入乐谱与速度校准</h4>
                  <p>
                    点<strong>「导入」</strong>可上传标准 <span class="kbd">.mid</span> 钢琴文件或粘贴文本简谱，自动保存到本机曲库；在设置中可通过点拍微调每首曲目的 1× 速度。
                  </p>
                </div>
              </div>

              <div class="guide-item">
                <span class="guide-num">5</span>
                <div>
                  <h4>离线全屏使用</h4>
                  <p>
                    在 iPad / iPhone Safari 点击分享 → 选择<strong>「添加到主屏幕」</strong>，即可全屏离线使用。
                  </p>
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn-primary" data-action="close-modal">开始弹琴</button>
          </div>
        </div>
      </div>
    `;
  }

  private cacheDomRefs(): void {
    this.pianoSurfaceEl = this.root.querySelector('[data-role="piano-surface"]');
    this.audioDotEl = this.root.querySelector('[data-role="audio-dot"]');
    this.progressTextEl = this.root.querySelector('[data-role="progress-text"]');
    this.progressFillEl = this.root.querySelector('[data-role="progress-fill"]');

    this.root.querySelectorAll<HTMLElement>('.piano-key').forEach((el) => {
      const midi = Number(el.dataset.midi);
      if (Number.isFinite(midi)) {
        this.keyElements.set(midi, el);
      }
    });

    this.root.querySelectorAll<HTMLElement>('.note-token[data-step]').forEach((el) => {
      const idx = Number(el.dataset.step);
      if (Number.isFinite(idx)) {
        this.stepElements.set(idx, el);
      }
    });

    this.root.querySelectorAll<HTMLElement>('[data-measure]').forEach((el) => {
      const idx = Number(el.dataset.measure);
      if (Number.isFinite(idx)) {
        this.measureElements.set(idx, el);
      }
    });

    if (this.prefs.scoreStyle === 'waterfall') {
      const canvas = this.root.querySelector<HTMLCanvasElement>('[data-role="waterfall-canvas"]');
      if (canvas) {
        this.waterfallRenderer = new PianoWaterfallRenderer(canvas);
        canvas.addEventListener('click', (e) => {
          const hitStep = this.waterfallRenderer?.hitTestStep(e.clientX, e.clientY);
          if (hitStep !== null && hitStep !== undefined) {
            this.jumpToStep(hitStep);
          }
        });
      }
    }
  }

  private bindUiClicks(): void {
    this.root.onclick = (e) => {
      const target = e.target as HTMLElement;

      // Backdrop close check
      if (target.classList.contains('backdrop')) {
        this.activeModal = null;
        this.render();
        return;
      }

      // Jump to note in score
      const stepToken = target.closest<HTMLElement>('[data-step]');
      if (stepToken && !target.closest('.modal-sheet')) {
        const idx = Number(stepToken.dataset.step);
        if (Number.isFinite(idx)) {
          this.jumpToStep(idx);
        }
        return;
      }

      // Custom song export / delete buttons inside song picker
      const exportId = target.closest<HTMLElement>('[data-export-song]')?.dataset.exportSong;
      if (exportId) {
        e.stopPropagation();
        const song = this.findSongById(exportId);
        if (song) this.downloadSongFile(song);
        return;
      }

      const deleteId = target.closest<HTMLElement>('[data-delete-song]')?.dataset.deleteSong;
      if (deleteId) {
        e.stopPropagation();
        this.deleteCustomSong(deleteId);
        return;
      }

      const selectId = target.closest<HTMLElement>('[data-select-song]')?.dataset.selectSong;
      if (selectId) {
        this.selectSong(selectId);
        return;
      }

      // Library category filter pill
      const libCat = target.closest<HTMLElement>('[data-lib-cat]')?.dataset.libCat as
        | ('全部' | SongCategory)
        | undefined;
      if (libCat) {
        this.libraryCategory = libCat;
        this.render();
        return;
      }

      // Library difficulty filter pill
      const libDiff = target.closest<HTMLElement>('[data-lib-diff]')?.dataset.libDiff as
        | ('全部' | '简单' | '中等' | '困难')
        | undefined;
      if (libDiff) {
        this.libraryDifficulty = libDiff;
        this.render();
        return;
      }

      // Import modal tab switch (MIDI vs Text)
      const importTab = target.closest<HTMLElement>('[data-import-tab]')?.dataset.importTab as
        | 'midi'
        | 'text'
        | undefined;
      if (importTab) {
        this.importTab = importTab;
        this.render();
        return;
      }

      // Highlight / Full version toggle
      const songVer = target.closest<HTMLElement>('[data-song-version]')?.dataset.songVersion as
        | SongVersion
        | undefined;
      if (songVer) {
        this.setSongVersion(songVer);
        return;
      }

      // Keyboard layout switcher (inline score bar or settings modal)
      const kbLayout = target.closest<HTMLElement>('[data-keyboard-layout]')?.dataset
        .keyboardLayout as KeyboardLayout | undefined;
      if (kbLayout) {
        this.setKeyboardLayout(kbLayout, !target.closest('.modal-sheet'));
        return;
      }

      // Score style switcher in settings (compact vs timeline)
      const scoreStyle = target.closest<HTMLElement>('[data-score-style]')?.dataset.scoreStyle as
        | ScoreStyle
        | undefined;
      if (scoreStyle) {
        this.prefs.scoreStyle = scoreStyle;
        this.savePrefs();
        this.render();
        return;
      }

      // Label mode switcher in settings
      const labelMode = target.closest<HTMLElement>('[data-label-mode]')?.dataset.labelMode as
        | LabelMode
        | undefined;
      if (labelMode) {
        this.prefs.labelMode = labelMode;
        this.savePrefs();
        this.render();
        return;
      }

      // Range shift buttons in settings
      const shiftStr = target.closest<HTMLElement>('[data-shift]')?.dataset.shift;
      if (shiftStr !== undefined) {
        const delta = Number(shiftStr);
        this.manualShiftSteps = delta === 0 ? 0 : Math.max(-7, Math.min(7, this.manualShiftSteps + delta));
        this.keyboardWindow = this.buildWindowForCurrentSong();
        this.render();
        return;
      }

      // Fine-tune BPM delta in settings
      const bpmDeltaStr = target.closest<HTMLElement>('[data-bpm-delta]')?.dataset.bpmDelta;
      if (bpmDeltaStr !== undefined) {
        const delta = Number(bpmDeltaStr);
        this.setSongBpmOverride(this.getEffectiveBpm() + delta);
        this.render();
        return;
      }

      // General named actions
      const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
      if (!action) return;

      switch (action) {
        case 'open-songs':
          this.activeModal = 'songs';
          this.render();
          break;
        case 'open-import':
          this.activeModal = 'import';
          this.render();
          break;
        case 'open-settings':
          this.tapMeter.reset();
          this.activeModal = 'settings';
          this.render();
          break;
        case 'open-help':
          this.activeModal = 'help';
          this.render();
          break;
        case 'close-modal':
          this.activeModal = null;
          this.render();
          break;
        case 'mode-casual':
          this.setPlayMode('casual');
          break;
        case 'mode-guided':
          this.setPlayMode('guided');
          break;
        case 'mode-free':
          this.setPlayMode('free');
          break;
        case 'toggle-demo':
          this.toggleDemo();
          break;
        case 'stop-demo':
          this.stopDemo();
          break;
        case 'restart':
        case 'complete-replay':
          this.restartSong();
          break;
        case 'complete-free':
          this.setPlayMode('free');
          break;
        case 'cycle-tempo':
          this.cycleTempo();
          break;
        case 'toggle-layout':
          this.setKeyboardLayout(
            this.prefs.keyboardLayout === 'simple7' ? 'standard' : 'simple7',
            true,
          );
          break;
        case 'dismiss-portrait':
          this.portraitDismissed = true;
          this.root.querySelector('.portrait-overlay')?.classList.add('dismissed');
          break;
        case 'fill-sample':
          this.clearPendingMidi();
          this.importTab = 'text';
          this.importDraft = IMPORT_SAMPLE_TEXT;
          this.render();
          break;
        case 'clear-midi':
          this.clearPendingMidi();
          this.render();
          break;
        case 'tap-tempo': {
          const result = this.tapMeter.tap();
          if (result.bpm !== null) {
            this.setSongBpmOverride(result.bpm);
            this.render();
            this.showToast(`已校准 1× = ${result.bpm} BPM（共点拍 ${result.tapCount} 次）`);
          } else {
            this.showToast('请跟着原曲鼓点继续点 3 下…');
          }
          break;
        }
        case 'bpm-reset':
          this.clearSongBpmOverride();
          this.render();
          this.showToast(`已恢复默认原速 ${this.currentSong.bpm} BPM`);
          break;
        case 'reset-settings':
          this.resetAllSettings();
          break;
        case 'confirm-import':
          this.confirmImport();
          break;
      }
    };

    // Bind toggle switches in Settings modal
    this.root.querySelectorAll<HTMLInputElement>('[data-toggle]').forEach((input) => {
      input.onchange = () => {
        const key = input.dataset.toggle as
          | 'dimUnusedBlackKeys'
          | 'sustainEnabled'
          | 'accompanimentEnabled'
          | 'metronomeEnabled'
          | 'showPcHints';
        this.prefs[key] = input.checked;
        if (key === 'sustainEnabled') {
          this.audio.setSustain(input.checked);
        }
        this.savePrefs();
        this.render();
      };
    });

    // Bind MIDI "keep original key" toggle inside Import modal
    const midiKeepToggle = this.root.querySelector<HTMLInputElement>(
      '[data-action-toggle="midi-keep-key"]',
    );
    if (midiKeepToggle) {
      midiKeepToggle.onchange = () => {
        this.pendingMidiKeepKey = midiKeepToggle.checked;
        if (this.pendingMidiBuffer) {
          this.pendingMidiResult = parseMidiArrayBuffer(this.pendingMidiBuffer, {
            title: this.pendingMidiFileName,
            keepOriginalKey: this.pendingMidiKeepKey,
          });
          this.render();
        }
      };
    }

    // Bind MIDI hero file upload + drag-and-drop zone
    const loadMidiFile = async (file: File) => {
      const buf = await file.arrayBuffer();
      this.pendingMidiBuffer = buf;
      this.pendingMidiFileName = file.name;
      this.pendingMidiKeepKey = false;
      this.pendingMidiResult = parseMidiArrayBuffer(buf, {
        title: file.name,
        keepOriginalKey: false,
      });
      this.importTab = 'midi';
      this.render();
      this.showToast(`已解析 MIDI：${file.name}`);
    };

    const midiInput = this.root.querySelector<HTMLInputElement>('[data-role="midi-upload"]');
    if (midiInput) {
      midiInput.onchange = async () => {
        const file = midiInput.files?.[0];
        if (file) await loadMidiFile(file);
      };
    }

    const dropzone = this.root.querySelector<HTMLElement>('[data-role="midi-dropzone"]');
    if (dropzone) {
      dropzone.ondragover = (ev) => {
        ev.preventDefault();
        dropzone.classList.add('dragging');
      };
      dropzone.ondragleave = () => {
        dropzone.classList.remove('dragging');
      };
      dropzone.ondrop = async (ev) => {
        ev.preventDefault();
        dropzone.classList.remove('dragging');
        const file = ev.dataTransfer?.files?.[0];
        if (!file) return;
        if (/\.(mid|midi)$/i.test(file.name)) {
          await loadMidiFile(file);
        } else {
          this.showToast('请拖入标准 .mid / .midi 文件');
        }
      };
    }

    // Bind Import modal textarea live validation & text file upload
    const textarea = this.root.querySelector<HTMLTextAreaElement>('#score-input');
    if (textarea) {
      textarea.oninput = () => {
        this.importDraft = textarea.value;
        this.updateImportValidationLive();
      };
    }

    const textInput = this.root.querySelector<HTMLInputElement>('[data-role="text-upload"]');
    if (textInput) {
      textInput.onchange = async () => {
        const file = textInput.files?.[0];
        if (!file) return;
        this.clearPendingMidi();
        const text = await file.text();
        this.importDraft = text;
        if (textarea) textarea.value = text;
        this.updateImportValidationLive();
        this.showToast(`已读取文件：${file.name}`);
      };
    }
  }

  private clearPendingMidi(): void {
    this.pendingMidiBuffer = null;
    this.pendingMidiFileName = '';
    this.pendingMidiKeepKey = false;
    this.pendingMidiResult = null;
  }

  private updateImportValidationLive(): void {
    const box = this.root.querySelector('[data-role="import-validation"]');
    const btn = this.root.querySelector<HTMLButtonElement>('[data-action="confirm-import"]');
    if (!box || !btn) return;

    const trimmed = this.importDraft.trim();
    if (!trimmed) {
      box.innerHTML = '';
      btn.disabled = true;
      return;
    }

    const res = parseScoreText(trimmed);
    box.innerHTML = this.buildTextValidationHTML(res);
    btn.disabled = !res.ok;
  }

  private confirmImport(): void {
    if (this.importTab === 'midi' && this.pendingMidiBuffer && this.pendingMidiResult?.ok && this.pendingMidiResult.song) {
      const midiSong = this.pendingMidiResult.song;
      this.customSongs = [midiSong, ...this.customSongs];
      saveCustomSongs(this.customSongs);
      this.clearPendingMidi();
      this.selectSong(midiSong.id);
      this.showToast(`已导入《${midiSong.title}》`);
      return;
    }

    const res = parseScoreText(this.importDraft);
    if (!res.ok || !res.song) {
      this.showToast(res.errors[0]?.message ?? '乐谱格式有误');
      return;
    }

    this.customSongs = [res.song, ...this.customSongs];
    saveCustomSongs(this.customSongs);
    this.importDraft = '';
    this.selectSong(res.song.id);
    this.showToast(`已导入《${res.song.title}》`);
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}
