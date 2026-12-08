import type { CasualFlow } from '../core/casualFlow';
import { midiToJianpu, midiToName, type KeyboardWindow } from '../core/notes';
import type { SongTimeline } from '../core/scheduler';
import type { KeyboardLayout, LabelMode, PlayMode } from '../core/storage';

export interface WaterfallColumnRect {
  x: number;
  width: number;
  isBlack: boolean;
}

export interface WaterfallBarItem {
  /** Playable step index for jumping / active highlighting (-1 for decorative background accompaniment) */
  stepIndex: number;
  startSec: number;
  durationSec: number;
  midi: number;
  isMelody: boolean;
  /** Compact visual label (e.g. '1', '#4', 'C4') */
  jianpuLabel: string;
  octaveOffset: number;
  noteName: string;
}

export interface WaterfallRenderParams {
  playheadSec: number;
  speed: number;
  activeStepIndex: number;
  completed: boolean;
  isStepMode: boolean;
  onBeat: boolean;
  demoMode: boolean;
  beatSecAt1x: number;
  beatsPerBar: number;
  bars: WaterfallBarItem[];
  layout: KeyboardLayout;
  keyboardWindow: KeyboardWindow;
  labelMode: LabelMode;
}

interface HitBox {
  stepIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  startSec: number;
}

/**
 * Folds an out-of-window MIDI pitch (e.g., low left-hand bass accompaniment)
 * by octaves so it lands cleanly inside the visible keyboard window.
 */
export function foldMidiIntoWindow(midi: number, window: KeyboardWindow): number {
  let m = midi;
  while (m < window.startMidi) m += 12;
  while (m > window.endMidi) m -= 12;
  if (m < window.startMidi) m = window.startMidi;
  if (m > window.endMidi) m = window.endMidi;
  return m;
}

/**
 * Computes exact pixel column geometry for a MIDI pitch so waterfall bars
 * align pixel-for-pixel with `.piano-surface` keys directly below.
 */
export function computeWaterfallColumn(
  midi: number,
  layout: KeyboardLayout,
  keyboardWindow: KeyboardWindow,
  canvasWidth: number,
): WaterfallColumnRect {
  if (canvasWidth <= 0) {
    return { x: 0, width: 0, isBlack: false };
  }

  if (layout === 'simple7') {
    const gap = 5;
    const count = 7;
    const keyWidth = Math.max(1, (canvasWidth - gap * (count - 1)) / count);
    const colIdx = Math.max(0, Math.min(6, midiToJianpu(midi).degree - 1));
    return {
      x: colIdx * (keyWidth + gap),
      width: keyWidth,
      isBlack: false,
    };
  }

  const whiteCount = Math.max(1, keyboardWindow.whiteCount);
  const foldedMidi = foldMidiIntoWindow(midi, keyboardWindow);
  let keySpec = keyboardWindow.keys.find((k) => k.midi === foldedMidi);
  if (!keySpec) {
    // Fallback to nearest key in window
    let best = keyboardWindow.keys[0];
    let bestDiff = Infinity;
    for (const k of keyboardWindow.keys) {
      const diff = Math.abs(k.midi - foldedMidi);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = k;
      }
    }
    keySpec = best;
  }

  if (!keySpec) {
    return { x: 0, width: canvasWidth / whiteCount, isBlack: false };
  }

  if (keySpec.isBlack) {
    const whiteSlotW = canvasWidth / whiteCount;
    const blackW = whiteSlotW * 0.62;
    const x = (keySpec.whiteIndex + 1) * whiteSlotW - blackW / 2;
    return {
      x,
      width: blackW,
      isBlack: true,
    };
  }

  const gap = 2;
  const whiteKeyW = Math.max(1, (canvasWidth - gap * (whiteCount - 1)) / whiteCount);
  return {
    x: keySpec.whiteIndex * (whiteKeyW + gap),
    width: whiteKeyW,
    isBlack: false,
  };
}

function makeWaterfallBar(
  stepIndex: number,
  startSec: number,
  durationSec: number,
  midi: number,
  isMelody: boolean,
): WaterfallBarItem {
  const jp = midiToJianpu(midi);
  return {
    stepIndex,
    startSec,
    durationSec: Math.max(0.08, durationSec),
    midi,
    isMelody,
    jianpuLabel: `${jp.sharp ? '#' : ''}${jp.degree}`,
    octaveOffset: jp.octaveOffset,
    noteName: midiToName(midi),
  };
}

/**
 * Builds chronological waterfall bars for the current song & play mode.
 * - In `casual` mode: every tap step from `CasualFlow` (RH melody + LH arpeggio pulses).
 * - In `guided` / `free` mode: RH melody steps from `SongTimeline` + optional LH accompaniment bars.
 */
export function buildWaterfallBars(opts: {
  playMode: PlayMode;
  timeline: SongTimeline;
  casualFlow: CasualFlow;
  accompanimentEnabled: boolean;
}): WaterfallBarItem[] {
  const { playMode, timeline, casualFlow, accompanimentEnabled } = opts;
  const bars: WaterfallBarItem[] = [];

  if (playMode === 'casual') {
    for (const step of casualFlow.steps) {
      const melodySet = new Set(step.melodyNote?.midis ?? []);
      const activeVoices = accompanimentEnabled
        ? step.voices
        : step.voices.filter((_v, idx) => idx === 0 || !step.isAccompanimentOnly);
      const voices = activeVoices.length > 0 ? activeVoices : step.voices;

      for (const voice of voices) {
        const isMelody = !step.isAccompanimentOnly && melodySet.has(voice.midi);
        bars.push(
          makeWaterfallBar(step.stepIndex, step.startSec, voice.durationSec, voice.midi, isMelody),
        );
      }
    }
    return bars;
  }

  // Guided & Free modes: melody bars from timeline.events
  for (const ev of timeline.events) {
    for (const midi of ev.midis) {
      bars.push(makeWaterfallBar(ev.stepIndex, ev.startSec, ev.durationSec, midi, true));
    }
  }

  // Optional left-hand accompaniment bars (rendered softly behind melody bars)
  if (accompanimentEnabled) {
    for (const acc of timeline.accompanimentEvents) {
      for (const midi of acc.midis) {
        bars.push(makeWaterfallBar(-1, acc.startSec, acc.durationSec, midi, false));
      }
    }
  }

  return bars;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Restrained Apple-minimalist 60fps Canvas Piano Waterfall renderer.
 * Supports high-DPI scaling, ResizeObserver layout sync, gentle wait-to-hit judgment line,
 * and pointer hit-testing to jump directly to any falling bar.
 */
export class PianoWaterfallRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private resizeObserver: ResizeObserver | null = null;
  private cssWidth = 0;
  private cssHeight = 0;
  private lastParams: WaterfallRenderParams | null = null;
  private hitBoxes: HitBox[] = [];
  private lastPxPerRealSec = 100;
  private lastYBottom = 100;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.syncSize();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.syncSize() && this.lastParams) {
          this.renderFrame(this.lastParams);
        }
      });
      this.resizeObserver.observe(canvas);
    }
  }

  public syncSize(): boolean {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);

    if (w === this.cssWidth && h === this.cssHeight && this.canvas.width === targetW && this.canvas.height === targetH) {
      return false;
    }

    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = targetW;
    this.canvas.height = targetH;
    return true;
  }

  public renderFrame(params: WaterfallRenderParams): void {
    this.lastParams = params;
    this.syncSize();

    const ctx = this.ctx;
    const width = this.cssWidth;
    const height = this.cssHeight;
    if (!ctx || width <= 1 || height <= 1) return;

    const dpr = this.canvas.width / width;
    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Clean off-white Apple minimalist backdrop
    ctx.fillStyle = '#FAFAFC';
    ctx.fillRect(0, 0, width, height);

    const yBottom = Math.max(16, height - 8);
    const usableHeight = Math.max(24, yBottom - 4);
    const realLookaheadSec = height >= 170 ? 2.6 : 1.95;
    const pxPerRealSec = usableHeight / realLookaheadSec;
    const speed = Math.max(0.25, params.speed);

    this.lastPxPerRealSec = pxPerRealSec;
    this.lastYBottom = yBottom;

    // 2. Subtle vertical key-lane guides aligned pixel-for-pixel with keyboard below
    this.drawKeyLanes(ctx, width, yBottom, params.layout, params.keyboardWindow);

    // 3. Flowing horizontal beat & bar gridlines
    this.drawBeatLines(
      ctx,
      width,
      yBottom,
      params.playheadSec,
      speed,
      pxPerRealSec,
      params.beatSecAt1x,
      params.beatsPerBar,
    );

    // 4. Filter visible bars and render accompaniment first, melody on top
    const lookaheadSongSec = realLookaheadSec * speed + 0.35;
    const tailSongSec = 0.25 * speed;
    const minVisibleStart = params.playheadSec - tailSongSec;
    const maxVisibleStart = params.playheadSec + lookaheadSongSec;

    const visibleAcc: WaterfallBarItem[] = [];
    const visibleMel: WaterfallBarItem[] = [];

    for (const bar of params.bars) {
      if (bar.startSec > maxVisibleStart) continue;
      if (bar.startSec + bar.durationSec < minVisibleStart) continue;
      if (bar.isMelody) {
        visibleMel.push(bar);
      } else {
        visibleAcc.push(bar);
      }
    }

    this.hitBoxes = [];

    // Draw accompaniment bars behind melody
    for (const bar of visibleAcc) {
      this.drawBar(ctx, bar, params, width, yBottom, pxPerRealSec, speed);
    }

    // Draw melody bars on top
    for (const bar of visibleMel) {
      this.drawBar(ctx, bar, params, width, yBottom, pxPerRealSec, speed);
    }

    // 5. Crisp bottom judgment line with soft glow
    this.drawJudgmentLine(ctx, width, yBottom, params.onBeat, params.demoMode);

    ctx.restore();
  }

  private drawKeyLanes(
    ctx: CanvasRenderingContext2D,
    width: number,
    yBottom: number,
    layout: KeyboardLayout,
    keyboardWindow: KeyboardWindow,
  ): void {
    if (layout === 'simple7') {
      const gap = 5;
      const count = 7;
      const keyW = (width - gap * (count - 1)) / count;
      for (let i = 0; i < count; i++) {
        const x = i * (keyW + gap);
        if (i % 2 === 1) {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.015)';
          ctx.fillRect(x, 0, keyW, yBottom);
        }
        if (i > 0) {
          const seamX = x - gap / 2;
          ctx.strokeStyle = 'rgba(0, 0, 0, 0.05)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(seamX, 0);
          ctx.lineTo(seamX, yBottom);
          ctx.stroke();
        }
      }
      return;
    }

    const whiteCount = Math.max(1, keyboardWindow.whiteCount);
    const gap = 2;
    const whiteKeyW = (width - gap * (whiteCount - 1)) / whiteCount;
    const whiteKeys = keyboardWindow.keys.filter((k) => !k.isBlack);
    const blackKeys = keyboardWindow.keys.filter((k) => k.isBlack);

    // Subtle vertical seams between white keys (slightly crisper at C boundaries)
    for (let i = 1; i < whiteKeys.length; i++) {
      const isOctaveC = whiteKeys[i].jianpu.degree === 1;
      const seamX = i * (whiteKeyW + gap) - gap / 2;
      ctx.strokeStyle = isOctaveC ? 'rgba(0, 0, 0, 0.085)' : 'rgba(0, 0, 0, 0.038)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(seamX, 0);
      ctx.lineTo(seamX, yBottom);
      ctx.stroke();
    }

    // Whisper-soft shaded vertical tracks above black keys
    const whiteSlotW = width / whiteCount;
    const blackW = whiteSlotW * 0.62;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.026)';
    for (const bk of blackKeys) {
      const bx = (bk.whiteIndex + 1) * whiteSlotW - blackW / 2;
      ctx.fillRect(bx, 0, blackW, yBottom);
    }
  }

  private drawBeatLines(
    ctx: CanvasRenderingContext2D,
    width: number,
    yBottom: number,
    playheadSec: number,
    speed: number,
    pxPerRealSec: number,
    beatSecAt1x: number,
    beatsPerBar: number,
  ): void {
    const safeBeat = Math.max(0.15, beatSecAt1x);
    const safeBeatsPerBar = Math.max(1, Math.round(beatsPerBar));
    const maxSongSec = playheadSec + ((yBottom + 4) / pxPerRealSec) * speed;
    const firstBeatIdx = Math.max(0, Math.ceil(playheadSec / safeBeat));
    const lastBeatIdx = Math.floor(maxSongSec / safeBeat);

    ctx.lineWidth = 1;
    for (let b = firstBeatIdx; b <= lastBeatIdx; b++) {
      const beatTime = b * safeBeat;
      const y = yBottom - ((beatTime - playheadSec) / speed) * pxPerRealSec;
      if (y < 2 || y > yBottom - 2) continue;
      const isBarLine = b % safeBeatsPerBar === 0;
      ctx.strokeStyle = isBarLine ? 'rgba(0, 0, 0, 0.085)' : 'rgba(0, 0, 0, 0.035)';
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(width, Math.round(y) + 0.5);
      ctx.stroke();
    }
  }

  private drawBar(
    ctx: CanvasRenderingContext2D,
    bar: WaterfallBarItem,
    params: WaterfallRenderParams,
    width: number,
    yBottom: number,
    pxPerRealSec: number,
    speed: number,
  ): void {
    const col = computeWaterfallColumn(bar.midi, params.layout, params.keyboardWindow, width);
    if (col.width <= 0) return;

    const rawBottomY = yBottom - ((bar.startSec - params.playheadSec) / speed) * pxPerRealSec;
    const rawTopY =
      yBottom - ((bar.startSec + bar.durationSec - params.playheadSec) / speed) * pxPerRealSec;

    // Leave a clean 3px breathing gap so repeated identical notes never merge visually
    const minHeight = bar.isMelody ? (this.cssHeight >= 170 ? 18 : 13) : 10;
    const naturalHeight = Math.max(minHeight, rawBottomY - rawTopY - 3);
    const barBottomY = rawBottomY;
    const barTopY = barBottomY - naturalHeight;

    // Clip gracefully at top and bottom judgment zone
    const drawTop = Math.max(-4, barTopY);
    const drawBottom = Math.min(yBottom + 4, barBottomY);
    const drawH = drawBottom - drawTop;
    if (drawH <= 1) return;

    const insetX = bar.isMelody
      ? col.isBlack
        ? Math.max(1.5, col.width * 0.07)
        : Math.max(3, Math.min(8, col.width * 0.09))
      : Math.max(3, col.width * 0.17);
    const x = col.x + insetX;
    const w = Math.max(6, col.width - insetX * 2);

    const isActive =
      params.isStepMode &&
      !params.completed &&
      !params.demoMode &&
      bar.stepIndex >= 0 &&
      bar.stepIndex === params.activeStepIndex;

    const isPassed =
      (params.isStepMode &&
        !params.demoMode &&
        bar.stepIndex >= 0 &&
        bar.stepIndex < params.activeStepIndex) ||
      (params.demoMode && bar.startSec + bar.durationSec < params.playheadSec);

    const isDemoStriking =
      params.demoMode &&
      bar.startSec <= params.playheadSec + 0.02 &&
      bar.startSec + bar.durationSec >= params.playheadSec - 0.02;

    // Fade smoothly as note finishes below the judgment line
    let alpha = 1;
    if (isPassed) {
      alpha = 0.28;
    } else if (barBottomY > yBottom) {
      const overshootPx = barBottomY - yBottom;
      alpha = Math.max(0.24, 1 - overshootPx / Math.max(24, naturalHeight));
    }

    ctx.save();
    ctx.globalAlpha = alpha;

    const radius = bar.isMelody ? 7 : 5;
    drawRoundedRectPath(ctx, x, drawTop, w, drawH, radius);

    if (!bar.isMelody) {
      // Soft translucent frosted accompaniment bar
      if (isActive) {
        ctx.fillStyle = 'rgba(50, 173, 230, 0.56)';
        ctx.strokeStyle = 'rgba(0, 122, 255, 0.52)';
        ctx.lineWidth = 1.2;
      } else if (isDemoStriking) {
        ctx.fillStyle = 'rgba(50, 173, 230, 0.42)';
        ctx.strokeStyle = 'rgba(50, 173, 230, 0.55)';
        ctx.lineWidth = 1;
      } else {
        ctx.fillStyle = 'rgba(142, 142, 147, 0.24)';
        ctx.strokeStyle = 'rgba(142, 142, 147, 0.36)';
        ctx.lineWidth = 1;
      }
      ctx.fill();
      ctx.stroke();

      if (isActive && drawH >= 10 && w >= 12) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.beginPath();
        ctx.arc(x + w / 2, drawBottom - Math.min(7, drawH / 2), 2.3, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // Serene Apple Blue melody bar (or deep refined indigo-blue for black keys)
      const grad = ctx.createLinearGradient(0, drawTop, 0, drawBottom);
      if (isActive) {
        if (params.onBeat) {
          grad.addColorStop(0, '#38C868');
          grad.addColorStop(1, '#007AFF');
        } else if (col.isBlack) {
          grad.addColorStop(0, '#6C6AE8');
          grad.addColorStop(1, '#4644BE');
        } else {
          grad.addColorStop(0, '#49AEFF');
          grad.addColorStop(1, '#007AFF');
        }
        ctx.shadowColor = params.onBeat
          ? 'rgba(48, 209, 88, 0.36)'
          : 'rgba(0, 122, 255, 0.32)';
        ctx.shadowBlur = 10;
        ctx.shadowOffsetY = 2;
      } else if (isDemoStriking) {
        grad.addColorStop(0, '#5AC8FA');
        grad.addColorStop(1, '#1E96E6');
        ctx.shadowColor = 'rgba(50, 173, 230, 0.28)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 1;
      } else if (col.isBlack) {
        grad.addColorStop(0, '#6A68D8');
        grad.addColorStop(1, '#4846B2');
      } else {
        grad.addColorStop(0, '#64B2FF');
        grad.addColorStop(1, '#1C84FF');
      }

      ctx.fillStyle = grad;
      ctx.fill();

      // Clear shadow before border & crisp text
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;

      ctx.strokeStyle = isActive
        ? 'rgba(255, 255, 255, 0.65)'
        : 'rgba(255, 255, 255, 0.26)';
      ctx.lineWidth = isActive ? 1.4 : 1;
      ctx.stroke();

      // Crisp centered note label near the bottom edge of the falling bar
      if (params.labelMode !== 'minimal' && drawH >= 15 && w >= 14) {
        const text =
          params.labelMode === 'note'
            ? bar.noteName
            : params.layout === 'simple7'
              ? bar.jianpuLabel.replace('#', '')
              : bar.jianpuLabel;

        const fontSize = Math.max(
          10,
          Math.min(13.5, Math.floor(Math.min(w * 0.52, drawH * 0.62))),
        );
        ctx.fillStyle = '#FFFFFF';
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const labelY = drawBottom - Math.min(11, drawH / 2);
        ctx.fillText(text, x + w / 2, labelY);

        // Subtle high/low octave dot in 15-key Jianpu mode when space permits
        if (
          params.labelMode === 'jianpu' &&
          params.layout === 'standard' &&
          bar.octaveOffset !== 0 &&
          drawH >= 24
        ) {
          const dotY = bar.octaveOffset > 0 ? labelY - fontSize * 0.56 : labelY + fontSize * 0.56;
          if (dotY > drawTop + 2 && dotY < drawBottom - 1.5) {
            ctx.beginPath();
            ctx.arc(x + w / 2, dotY, 1.4, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    ctx.restore();

    if (bar.stepIndex >= 0) {
      this.hitBoxes.push({
        stepIndex: bar.stepIndex,
        x,
        y: drawTop,
        width: w,
        height: drawH,
        startSec: bar.startSec,
      });
    }
  }

  private drawJudgmentLine(
    ctx: CanvasRenderingContext2D,
    width: number,
    yBottom: number,
    onBeat: boolean,
    demoMode: boolean,
  ): void {
    const glowHeight = onBeat ? 14 : 9;
    const glowGrad = ctx.createLinearGradient(0, yBottom - glowHeight, 0, yBottom);
    if (demoMode) {
      glowGrad.addColorStop(0, 'rgba(50, 173, 230, 0)');
      glowGrad.addColorStop(1, 'rgba(50, 173, 230, 0.16)');
    } else if (onBeat) {
      glowGrad.addColorStop(0, 'rgba(48, 209, 88, 0)');
      glowGrad.addColorStop(1, 'rgba(48, 209, 88, 0.22)');
    } else {
      glowGrad.addColorStop(0, 'rgba(0, 122, 255, 0)');
      glowGrad.addColorStop(1, 'rgba(0, 122, 255, 0.08)');
    }
    ctx.fillStyle = glowGrad;
    ctx.fillRect(0, yBottom - glowHeight, width, glowHeight);

    ctx.fillStyle = demoMode
      ? 'rgba(50, 173, 230, 0.85)'
      : onBeat
        ? 'rgba(48, 209, 88, 0.92)'
        : 'rgba(0, 122, 255, 0.42)';
    ctx.fillRect(0, yBottom - 1, width, 2);
  }

  /**
   * Hit-tests a pointer click on the waterfall canvas to jump directly to a bar's stepIndex.
   */
  public hitTestStep(clientX: number, clientY: number): number | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    // 1. Direct bar hit (check top-most melody bars first by iterating in reverse)
    for (let i = this.hitBoxes.length - 1; i >= 0; i--) {
      const box = this.hitBoxes[i];
      if (x >= box.x - 4 && x <= box.x + box.width + 4 && y >= box.y - 4 && y <= box.y + box.height + 4) {
        return box.stepIndex;
      }
    }

    // 2. Fallback: nearest visible bar in time to the vertical click position
    const params = this.lastParams;
    if (!params || this.hitBoxes.length === 0) return null;
    const speed = Math.max(0.25, params.speed);
    const clickedSec =
      params.playheadSec + ((this.lastYBottom - y) / Math.max(1, this.lastPxPerRealSec)) * speed;

    let bestStep: number | null = null;
    let bestDiff = 0.45 * speed;
    for (const box of this.hitBoxes) {
      const diff = Math.abs(box.startSec - clickedSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestStep = box.stepIndex;
      }
    }
    return bestStep;
  }

  public destroy(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.hitBoxes = [];
    this.lastParams = null;
  }
}
