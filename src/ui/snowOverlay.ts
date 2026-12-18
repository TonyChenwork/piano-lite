/**
 * Minimalist Apple-Clean Winter Snow, Interactive Sculptable Snowbank & Plush 3D-Shaded Snowman
 * - Slow, gentle pure-white snow dots (-40% speed, -25% density) with sunny sky-ice rim & shadow
 *   that sparkle cleanly on the spotless #F5F5F7 Apple backdrop
 * - Sculpted undulating pure-white snowbank perched along `.piano-tray`
 * - Pressing piano keys gives the snowbank above the key a non-destructive elastic hop
 * - Mouse & touch snow pushing along the snowbank strip (strictly above `.piano-surface`)
 * - Strictly 2-swipe right-side snowman build with unspoken visual cues (3D orange carrot + folded
 *   knitted crimson scarf nestled in the right snowbank):
 *     * Swipe 1 right -> pops plump 3D base snowball (locks gesture so 1 swipe NEVER skips Stage 1);
 *       the resting carrot & knit scarf bob softly beside it inviting swipe #2
 *     * Swipe 2 right -> stacks 3D head snowball, wraps knit scarf around neck, pops carrot nose,
 *       glossy coal eyes, rosy blush, smile & walnut twig arms (~1.5x plush Fluent-3D look)
 * - Continuous, buttery left-right musical pendulum sway while playing manually OR during Demo
 *   playback (never resets on each note; settles gently upright ~2s after stopping)
 * - Click/tap snowman to make it bounce happily; swipe it leftward to scatter and build again!
 */

interface SnowDot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  speedY: number;
  driftAmp: number;
  driftFreq: number;
  phase: number;
  baseOpacity: number;
  state: 'falling' | 'bouncing';
  bounceLife: number;
  bounceMaxLife: number;
}

interface HopBead {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  life: number;
  maxLife: number;
}

interface GroundRect {
  left: number;
  right: number;
  width: number;
  y: number;
  maxHeight: number;
}

export type SnowmanStage = 0 | 1 | 2;

export const SNOWMAN_STAGE1_THRESHOLD = 14;
export const SNOWMAN_STAGE2_THRESHOLD = 14;
const DRIFT_BIN_COUNT = 136;

/**
 * Computes snow dot count (25% lighter density -> 39..82 dots).
 */
export function computeSnowflakeCount(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  return Math.max(39, Math.min(82, Math.round(((width * height) / 11000) * 0.75)));
}

/**
 * Pure gesture-gated stage evaluator: guarantees a single drag gesture can NEVER advance more
 * than 1 stage (`0 -> 1`, then user lifts & swipes again for `1 -> 2`).
 */
export function evaluateSnowmanAdvance(
  stage: SnowmanStage,
  charge: number,
  dragStageLocked: boolean,
): SnowmanStage | null {
  if (dragStageLocked) return null;
  if (stage === 0 && charge >= SNOWMAN_STAGE1_THRESHOLD) return 1;
  if (stage === 1 && charge >= SNOWMAN_STAGE2_THRESHOLD) return 2;
  return null;
}

/**
 * Pure continuous musical pendulum sway integrator: smoothly ramps amplitude up while playing
 * (without ever resetting phase on individual keystrokes!) and gently eases back to upright.
 */
export function stepMusicalSway(
  phase: number,
  envelope: number,
  isPlaying: boolean,
  dtSec: number,
): { phase: number; envelope: number; angleRad: number } {
  const dt = Math.min(0.05, Math.max(0, dtSec));
  const nextPhase = phase + dt * 2.15; // calm ~2.9s full left-right musical sway period
  const target = isPlaying ? 1 : 0;
  const rate = isPlaying ? 2.4 : 1.05;
  const nextEnv = Math.max(0, Math.min(1, envelope + (target - envelope) * Math.min(1, dt * rate)));
  const clampedEnv = !isPlaying && nextEnv < 0.004 ? 0 : nextEnv;
  const angleRad = Math.sin(nextPhase) * 0.095 * clampedEnv;
  return { phase: nextPhase, envelope: clampedEnv, angleRad };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Smooth edge taper envelope so the snowbank hugs both rounded corners of `.piano-tray`.
 */
export function edgeEnvelope(u: number): number {
  if (u <= 0 || u >= 1) return 0;
  return smoothstep(0, 0.042, u) * smoothstep(1, 0.958, u);
}

/**
 * Seeds a richly sculpted, undulating starter snowbank with distinct organic hills & valleys
 * (~8px valleys up to ~20px rounded snow mounds), leaving headroom up to `maxHeight` (~28px).
 */
export function createInitialDriftBins(binCount = DRIFT_BIN_COUNT, maxHeight = 28): Float32Array {
  const bins = new Float32Array(binCount);
  const baseScale = Math.min(1, maxHeight / 28);
  for (let i = 0; i < binCount; i++) {
    const u = i / Math.max(1, binCount - 1);
    const hill =
      13.2 +
      Math.sin(u * Math.PI * 7.2 + 0.35) * 4.1 +
      Math.cos(u * Math.PI * 13.6 + 1.15) * 2.55 +
      Math.sin(u * Math.PI * 23.4 + 2.2) * 1.25 +
      Math.cos(u * Math.PI * 39.0 + 0.6) * 0.55;
    bins[i] = Math.max(0, Math.min(maxHeight, Math.max(5.5, hill) * baseScale)) * edgeEnvelope(u);
  }
  return bins;
}

/**
 * Deposits a soft localized snow mound onto `bins` when a snow dot lands at `normX` (0..1).
 */
export function applyDriftDeposit(
  bins: Float32Array,
  normX: number,
  amount: number,
  maxHeight: number,
): void {
  const n = bins.length;
  if (n < 3 || normX < 0 || normX > 1) return;
  const center = normX * (n - 1);
  const radius = 3.5;
  const lo = Math.max(1, Math.floor(center - radius));
  const hi = Math.min(n - 2, Math.ceil(center + radius));

  for (let i = lo; i <= hi; i++) {
    const d = (i - center) / (radius * 0.56);
    const weight = Math.exp(-0.5 * d * d);
    const u = i / (n - 1);
    const cap = maxHeight * edgeEnvelope(u);
    bins[i] = Math.min(cap, bins[i] + amount * weight);
  }
}

/**
 * Interactive snowplow transfer: dragging from `fromNormX` to `toNormX` scoops snow along the
 * drag path and pushes it ahead in the drag direction. Returns total snow moved and the amount
 * delivered into the right-side snowman-building zone (`normX >= 0.74`).
 */
export function pushDriftSnow(
  bins: Float32Array,
  fromNormX: number,
  toNormX: number,
  maxHeight: number,
): { movedAmount: number; deliveredToRightZone: number } {
  const n = bins.length;
  if (n < 5) return { movedAmount: 0, deliveredToRightZone: 0 };

  const start = Math.max(0.02, Math.min(0.98, fromNormX));
  const end = Math.max(0.02, Math.min(0.98, toNormX));
  const delta = end - start;
  if (Math.abs(delta) < 0.0015) {
    return { movedAmount: 0, deliveredToRightZone: 0 };
  }

  const dir = delta > 0 ? 1 : -1;
  const steps = Math.max(1, Math.min(18, Math.ceil(Math.abs(delta) * n * 0.65)));
  const stepDelta = delta / steps;

  let totalMoved = 0;
  let deliveredRight = 0;

  for (let s = 0; s < steps; s++) {
    const curNorm = start + stepDelta * s;
    const nextNorm = curNorm + stepDelta;
    const scoopCenter = curNorm * (n - 1);
    const scoopRadius = 3.6;
    const lo = Math.max(1, Math.floor(scoopCenter - scoopRadius));
    const hi = Math.min(n - 2, Math.ceil(scoopCenter + scoopRadius));

    let scooped = 0;
    for (let i = lo; i <= hi; i++) {
      const dist = (i - scoopCenter) / (scoopRadius * 0.65);
      const w = Math.exp(-0.5 * dist * dist);
      const available = Math.max(0, bins[i] - 2.0);
      const take = Math.min(available, available * 0.34 * w + 0.55 * w);
      if (take > 0) {
        bins[i] -= take;
        scooped += take;
      }
    }

    if (scooped > 0.01) {
      totalMoved += scooped;
      const depositNorm = Math.max(0.03, Math.min(0.96, nextNorm + dir * 0.026));
      const depositCenter = depositNorm * (n - 1);
      const depRadius = 4.2;
      const dLo = Math.max(1, Math.floor(depositCenter - depRadius));
      const dHi = Math.min(n - 2, Math.ceil(depositCenter + depRadius));

      let weightSum = 0;
      for (let i = dLo; i <= dHi; i++) {
        const dist = (i - depositCenter) / (depRadius * 0.62);
        weightSum += Math.exp(-0.5 * dist * dist);
      }

      if (weightSum > 0) {
        for (let i = dLo; i <= dHi; i++) {
          const dist = (i - depositCenter) / (depRadius * 0.62);
          const w = Math.exp(-0.5 * dist * dist) / weightSum;
          const u = i / (n - 1);
          const cap = maxHeight * 1.12 * edgeEnvelope(u);
          bins[i] = Math.min(cap, bins[i] + scooped * w * 1.05);
        }
      }

      if (dir > 0 && depositNorm >= 0.74) {
        deliveredRight += scooped;
      }
    }
  }

  return { movedAmount: totalMoved, deliveredToRightZone: deliveredRight };
}

/**
 * Applies a gentle upward elastic bounce impulse to the snowbank bins directly above a pressed
 * piano key `[normStart, normEnd]` WITHOUT removing or shrinking the snowbank!
 */
export function applyDriftBounceImpulse(
  bounceVel: Float32Array,
  normStart: number,
  normEnd: number,
  intensity = 1,
): void {
  const n = bounceVel.length;
  if (n < 3) return;
  const s = Math.max(0, Math.min(1, Math.min(normStart, normEnd)));
  const e = Math.max(0, Math.min(1, Math.max(normStart, normEnd)));
  const iStart = Math.max(1, Math.floor(s * (n - 1)));
  const iEnd = Math.min(n - 2, Math.ceil(e * (n - 1)));
  const mid = (iStart + iEnd) / 2;
  const halfSpan = Math.max(1, (iEnd - iStart) / 2);

  const clampedIntensity = Math.max(0.25, Math.min(1.2, intensity));
  const peakVel = 58 * clampedIntensity;

  for (let i = iStart; i <= iEnd; i++) {
    const dist = Math.abs(i - mid) / (halfSpan + 1.2);
    const bell = Math.cos(Math.min(1, dist) * Math.PI * 0.5);
    const u = i / (n - 1);
    bounceVel[i] = Math.min(82, bounceVel[i] + peakVel * bell * edgeEnvelope(u));
  }
}

/**
 * Advances the damped spring-oscillator snowbank bounce by `dtSec`.
 */
export function stepDriftSpring(
  offsets: Float32Array,
  vels: Float32Array,
  dtSec: number,
): void {
  const n = offsets.length;
  if (n < 3) return;
  const stiffness = 190;
  const damping = 13.5;
  const neighborPull = 36;
  const dt = Math.min(0.033, Math.max(0.001, dtSec));

  let prevOff = offsets[0];
  for (let i = 1; i < n - 1; i++) {
    const curOff = offsets[i];
    const lap = (prevOff + offsets[i + 1]) * 0.5 - curOff;
    const acc = -stiffness * curOff - damping * vels[i] + neighborPull * lap;
    vels[i] += acc * dt;
    offsets[i] = Math.max(-2.0, Math.min(10.5, curOff + vels[i] * dt));
    if (Math.abs(offsets[i]) < 0.01 && Math.abs(vels[i]) < 0.05) {
      offsets[i] = 0;
      vels[i] = 0;
    }
    prevOff = curOff;
  }
  offsets[0] = 0;
  offsets[n - 1] = 0;
  vels[0] = 0;
  vels[n - 1] = 0;
}

export class WinterSnowOverlay {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private dots: SnowDot[] = [];
  private hopBeads: HopBead[] = [];
  private driftBins: Float32Array = createInitialDriftBins(DRIFT_BIN_COUNT, 28);
  private bounceOffset: Float32Array = new Float32Array(DRIFT_BIN_COUNT);
  private bounceVel: Float32Array = new Float32Array(DRIFT_BIN_COUNT);
  private ground: GroundRect | null = null;
  private cssWidth = 0;
  private cssHeight = 0;
  private rafId: number | null = null;
  private lastTimeMs = 0;
  private lastGroundCheckMs = 0;
  private elapsedSec = 0;
  private enabled = false;
  private reducedMotion = false;

  // Interactive snow-pushing & strictly gesture-gated 2-swipe snowman state
  private dragPointerId: number | null = null;
  private dragStartedOnSnowman = false;
  private dragStageLocked = false;
  private dragStartX = 0;
  private dragLastX = 0;
  private dragTotalDist = 0;
  private dragCarrySnow = 0;
  private isHoveringSnow = false;
  private lastSnowmanInteractMs = 0;

  private snowmanStage: SnowmanStage = 0;
  private snowmanCharge = 0;
  private snowmanPop = 1;
  private snowmanPopVel = 0;
  private snowmanHop = 0;
  private snowmanHopVel = 0;
  private snowmanWobble = 0; // direct click/poke spring only
  private snowmanWobbleVel = 0;
  private propWiggle = 0;

  // Continuous gentle musical sway state (manual playing + Demo playback)
  private demoMusicPlaying = false;
  private playActiveHoldSec = 0;
  private swayPhase = 0;
  private swayEnvelope = 0;
  private swayAngleRad = 0;

  private boundResize: () => void;
  private boundVisibility: () => void;
  private boundPointerDown: (e: PointerEvent) => void;
  private boundPointerMove: (e: PointerEvent) => void;
  private boundPointerUp: (e: PointerEvent) => void;
  private boundTouchMove: (e: TouchEvent) => void;
  private boundClickCapture: (e: MouseEvent) => void;

  constructor() {
    this.boundResize = () => this.handleResize();
    this.boundVisibility = () => this.handleVisibilityChange();
    this.boundPointerDown = (e) => this.handlePointerDown(e);
    this.boundPointerMove = (e) => this.handlePointerMove(e);
    this.boundPointerUp = (e) => this.handlePointerUp(e);
    this.boundTouchMove = (e) => {
      if (this.dragPointerId !== null && e.cancelable) {
        e.preventDefault();
      }
    };
    this.boundClickCapture = (e) => {
      if (Date.now() - this.lastSnowmanInteractMs < 140) {
        e.stopPropagation();
        e.preventDefault();
      }
    };
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.mount();
    } else {
      this.unmount();
    }
  }

  public setMusicPlaying(playing: boolean): void {
    this.demoMusicPlaying = playing;
    if (playing) {
      this.playActiveHoldSec = Math.max(this.playActiveHoldSec, 0.5);
    }
  }

  public refreshGround(): void {
    if (!this.enabled) return;
    this.syncGroundRect();
    if (this.reducedMotion) {
      this.drawFrame();
    }
  }

  public getSnowmanStage(): SnowmanStage {
    return this.snowmanStage;
  }

  /**
   * Gently bounces the snowbank directly above a pressed piano key (without shrinking snow!),
   * pops crisp snow beads, and keeps the completed snowman's continuous gentle musical sway alive
   * (without resetting or snapping its sway phase!).
   */
  public disturbAtRect(leftPx: number, widthPx: number, intensity = 1): void {
    if (!this.enabled || !this.ground || widthPx <= 0) return;
    const g = this.ground;
    if (g.width <= 10) return;

    const normStart = (leftPx - g.left) / g.width;
    const normEnd = (leftPx + widthPx - g.left) / g.width;
    if (normEnd < 0 || normStart > 1) return;

    // Keep continuous gentle sway alive for 2.4s after each note without ever resetting phase!
    this.playActiveHoldSec = 2.4;

    if (this.reducedMotion) return;

    applyDriftBounceImpulse(this.bounceVel, normStart, normEnd, intensity);

    const clampedLeft = Math.max(g.left + 4, leftPx);
    const clampedRight = Math.min(g.right - 4, leftPx + widthPx);
    const span = Math.max(6, clampedRight - clampedLeft);
    const beadCount = intensity >= 0.9 ? 4 : 2;

    for (let i = 0; i < beadCount; i++) {
      const px = clampedLeft + Math.random() * span;
      const h = this.sampleTotalHeightAtX(px);
      this.spawnHopBead(px, g.y - Math.max(2, h), (Math.random() - 0.5) * 44, -(38 + Math.random() * 44));
    }
  }

  private spawnHopBead(x: number, y: number, vx: number, vy: number, radiusScale = 1): void {
    if (this.hopBeads.length >= 96) {
      this.hopBeads.shift();
    }
    this.hopBeads.push({
      x,
      y,
      vx,
      vy,
      radius: (1.2 + Math.random() * 1.35) * radiusScale,
      life: 0,
      maxLife: 0.44 + Math.random() * 0.28,
    });
  }

  private mount(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (!this.canvas) {
      const canvas = document.createElement('canvas');
      canvas.className = 'snow-overlay';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.dataset.snowmanStage = '0';
      canvas.dataset.snowmanSwaying = '0';
      document.body.appendChild(canvas);
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
    }

    window.addEventListener('resize', this.boundResize);
    window.addEventListener('pointerdown', this.boundPointerDown);
    window.addEventListener('pointermove', this.boundPointerMove);
    window.addEventListener('pointerup', this.boundPointerUp);
    window.addEventListener('pointercancel', this.boundPointerUp);
    window.addEventListener('touchmove', this.boundTouchMove, { passive: false });
    window.addEventListener('click', this.boundClickCapture, { capture: true });
    document.addEventListener('visibilitychange', this.boundVisibility);

    this.reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.syncSize(true);
    this.syncGroundRect();
    this.driftBins = createInitialDriftBins(DRIFT_BIN_COUNT, this.ground?.maxHeight ?? 28);
    this.bounceOffset = new Float32Array(DRIFT_BIN_COUNT);
    this.bounceVel = new Float32Array(DRIFT_BIN_COUNT);
    this.hopBeads = [];
    this.resetSnowmanState(false);

    if (this.reducedMotion) {
      this.drawFrame();
      return;
    }

    this.startLoop();
  }

  private unmount(): void {
    this.stopLoop();
    this.clearCursorHover();
    this.dragPointerId = null;
    this.dragStageLocked = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.boundResize);
      window.removeEventListener('pointerdown', this.boundPointerDown);
      window.removeEventListener('pointermove', this.boundPointerMove);
      window.removeEventListener('pointerup', this.boundPointerUp);
      window.removeEventListener('pointercancel', this.boundPointerUp);
      window.removeEventListener('touchmove', this.boundTouchMove);
      window.removeEventListener('click', this.boundClickCapture, { capture: true });
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.boundVisibility);
    }
    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
      this.ctx = null;
    }
    this.dots = [];
    this.hopBeads = [];
    this.ground = null;
  }

  private resetSnowmanState(scatterSnow: boolean): void {
    const prevStage = this.snowmanStage;
    this.snowmanStage = 0;
    this.snowmanCharge = 0;
    this.snowmanPop = 1;
    this.snowmanPopVel = 0;
    this.snowmanHop = 0;
    this.snowmanHopVel = 0;
    this.snowmanWobble = 0;
    this.snowmanWobbleVel = 0;
    this.swayEnvelope = 0;
    this.swayAngleRad = 0;
    this.propWiggle = 1;
    this.syncCanvasDataset();

    if (scatterSnow && prevStage > 0 && this.ground) {
      const m = this.getSnowmanMetrics(this.ground);
      applyDriftDeposit(this.driftBins, 0.84, 6.0 * prevStage, this.ground.maxHeight);
      applyDriftDeposit(this.driftBins, 0.72, 4.5 * prevStage, this.ground.maxHeight);
      const burstCount = prevStage === 2 ? 22 : 12;
      for (let i = 0; i < burstCount; i++) {
        this.spawnHopBead(
          m.anchorX + (Math.random() - 0.5) * 36 * m.scale,
          m.baseY - Math.random() * (prevStage === 2 ? 62 : 34) * m.scale,
          -24 - Math.random() * 90,
          -(38 + Math.random() * 72),
          1.2,
        );
      }
    }
  }

  private syncCanvasDataset(): void {
    if (!this.canvas) return;
    this.canvas.dataset.snowmanStage = String(this.snowmanStage);
    this.canvas.dataset.snowmanSwaying = this.snowmanStage === 2 && this.swayEnvelope > 0.08 ? '1' : '0';
  }

  private getSnowmanMetrics(g: GroundRect): {
    anchorX: number;
    baseY: number;
    scale: number;
    rBase: number;
    rHead: number;
    cyBase: number;
    cyHead: number;
    topY: number;
  } {
    // ~1.5x larger plush Fluent-3D proportions (~66px tall on desktop, ~49px on mobile)
    const scale = g.width < 460 || this.cssHeight < 500 ? 0.74 : 1.0;
    const rightInset = Math.max(44, Math.min(68, g.width * 0.075));
    const anchorX = g.right - rightInset;
    const localDrift = this.sampleDriftOnlyAtX(anchorX);
    const baseY = g.y - Math.max(3, localDrift * 0.34);
    const rBase = 23.0 * scale;
    const rHead = 16.0 * scale;
    const cyBase = baseY - rBase * 0.78;
    const cyHead = cyBase - rBase * 0.84 - rHead * 0.74;
    const topY = this.snowmanStage === 2 ? cyHead - rHead - 18 * scale : cyBase - rBase;
    return { anchorX, baseY, scale, rBase, rHead, cyBase, cyHead, topY };
  }

  private hasOpenModal(): boolean {
    return typeof document !== 'undefined' && document.querySelector('.backdrop') !== null;
  }

  private hitTestSnowman(x: number, y: number, g: GroundRect): boolean {
    if (this.snowmanStage === 0) return false;
    const m = this.getSnowmanMetrics(g);
    const hitRadius = (this.snowmanStage === 2 ? 34 : 30) * m.scale;
    const hitTop = m.topY - 10 * m.scale;
    const hitBottom = g.y + 4;
    return Math.abs(x - m.anchorX) <= hitRadius && y >= hitTop && y <= hitBottom;
  }

  private hitTestSnowbank(x: number, y: number, g: GroundRect): boolean {
    if (x < g.left - 8 || x > g.right + 8) return false;
    if (y > g.y + 4) return false; // Strictly above `.piano-surface` (keys stay 100% responsive!)
    const localH = this.sampleTotalHeightAtX(Math.max(g.left, Math.min(g.right, x)));
    const topBound = g.y - Math.max(26, localH + 16);
    return y >= topBound;
  }

  private setCursorState(state: 'none' | 'grab' | 'grabbing'): void {
    if (typeof document === 'undefined') return;
    if (state === 'none') {
      if (this.isHoveringSnow) {
        document.body.style.cursor = '';
        this.isHoveringSnow = false;
      }
      return;
    }
    this.isHoveringSnow = true;
    document.body.style.cursor = state;
  }

  private clearCursorHover(): void {
    this.setCursorState('none');
  }

  private handlePointerDown(e: PointerEvent): void {
    if (!this.enabled || !this.ground || this.hasOpenModal()) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const g = this.ground;
    const onSnowman = this.hitTestSnowman(e.clientX, e.clientY, g);
    const onSnowbank = !onSnowman && this.hitTestSnowbank(e.clientX, e.clientY, g);
    if (!onSnowman && !onSnowbank) return;

    this.dragPointerId = e.pointerId;
    this.dragStartedOnSnowman = onSnowman;
    this.dragStageLocked = false; // fresh drag gesture may advance at most 1 stage!
    this.dragStartX = e.clientX;
    this.dragLastX = e.clientX;
    this.dragTotalDist = 0;
    this.dragCarrySnow = 0;
    this.setCursorState('grabbing');
  }

  private handlePointerMove(e: PointerEvent): void {
    if (!this.enabled || !this.ground) return;
    const g = this.ground;

    if (this.dragPointerId === null) {
      if (e.pointerType === 'mouse' && !this.hasOpenModal()) {
        const hover =
          this.hitTestSnowman(e.clientX, e.clientY, g) ||
          this.hitTestSnowbank(e.clientX, e.clientY, g);
        this.setCursorState(hover ? 'grab' : 'none');
      }
      return;
    }

    if (e.pointerId !== this.dragPointerId) return;

    const dxPx = e.clientX - this.dragLastX;
    if (Math.abs(dxPx) < 1.5) return;

    const fromNorm = (this.dragLastX - g.left) / g.width;
    const toNorm = (e.clientX - g.left) / g.width;
    this.dragLastX = e.clientX;
    this.dragTotalDist += Math.abs(dxPx);

    // Swipe snowman leftward (>= 36px) to scatter it back into snow & rebuild!
    if (this.dragStartedOnSnowman && this.snowmanStage > 0) {
      const netFromStart = e.clientX - this.dragStartX;
      if (netFromStart <= -36) {
        this.resetSnowmanState(true);
        this.dragStartedOnSnowman = false;
        this.dragStageLocked = true;
        return;
      }
    }

    // Scoop & push snow horizontally along the snowbank
    const { movedAmount, deliveredToRightZone } = pushDriftSnow(
      this.driftBins,
      fromNorm,
      toNorm,
      g.maxHeight,
    );

    if (movedAmount > 0.1) {
      if (dxPx > 0) {
        this.dragCarrySnow = Math.min(28, this.dragCarrySnow + movedAmount * 0.62);
      } else {
        this.dragCarrySnow = Math.max(0, this.dragCarrySnow - movedAmount * 0.5);
      }

      const waveX = Math.max(g.left + 4, Math.min(g.right - 4, e.clientX));
      const waveH = this.sampleTotalHeightAtX(waveX);
      if (Math.random() < 0.65) {
        this.spawnHopBead(
          waveX,
          g.y - Math.max(3, waveH),
          (dxPx > 0 ? 1 : -1) * (24 + Math.random() * 34),
          -(28 + Math.random() * 34),
          0.95,
        );
      }

      // Strictly gesture-gated build: once 1 stage pops during this drag, user must lift & swipe again!
      if (!this.dragStageLocked && this.snowmanStage < 2) {
        let buildCredit = deliveredToRightZone;
        if (dxPx > 0 && toNorm >= 0.72 && this.dragCarrySnow > 0.5) {
          buildCredit += this.dragCarrySnow * 0.55;
          this.dragCarrySnow *= 0.45;
        }

        if (buildCredit > 0) {
          this.snowmanCharge += buildCredit;
          this.propWiggle = Math.min(1.4, this.propWiggle + 0.35);

          const nextStage = evaluateSnowmanAdvance(
            this.snowmanStage,
            this.snowmanCharge,
            this.dragStageLocked,
          );
          if (nextStage === 1 || nextStage === 2) {
            this.dragStageLocked = true; // lock until pointerup so 1 swipe NEVER completes both stages!
            this.advanceSnowmanStage(nextStage, g);
          }
        }
      }
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (this.dragPointerId === null || e.pointerId !== this.dragPointerId) return;

    if (this.dragStartedOnSnowman && this.dragTotalDist < 12 && this.snowmanStage > 0 && this.ground) {
      this.lastSnowmanInteractMs = Date.now();
      this.pokeSnowman(this.ground);
    }

    this.dragPointerId = null;
    this.dragStartedOnSnowman = false;
    this.dragStageLocked = false;
    this.dragCarrySnow = 0;

    if (e.pointerType === 'mouse' && this.ground && !this.hasOpenModal()) {
      const hover =
        this.hitTestSnowman(e.clientX, e.clientY, this.ground) ||
        this.hitTestSnowbank(e.clientX, e.clientY, this.ground);
      this.setCursorState(hover ? 'grab' : 'none');
    } else {
      this.clearCursorHover();
    }
  }

  private advanceSnowmanStage(nextStage: 1 | 2, g: GroundRect): void {
    this.snowmanStage = nextStage;
    this.snowmanCharge = 0;
    this.dragCarrySnow = 0;
    this.snowmanPop = 0.24;
    this.snowmanPopVel = 7.8;
    this.snowmanHopVel = nextStage === 2 ? 84 : 60;
    this.snowmanWobbleVel = nextStage === 2 ? 4.0 : 2.4;
    this.propWiggle = 1.25;
    this.syncCanvasDataset();

    const n = this.driftBins.length;
    const startIdx = Math.floor(n * 0.78);
    const endIdx = n - 2;
    for (let i = startIdx; i <= endIdx; i++) {
      this.driftBins[i] = Math.max(6.5 * edgeEnvelope(i / (n - 1)), this.driftBins[i] * 0.72);
    }

    const m = this.getSnowmanMetrics(g);
    const burstY = nextStage === 2 ? m.cyHead : m.cyBase;
    const count = nextStage === 2 ? 20 : 12;
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      const spd = 30 + Math.random() * 62;
      this.spawnHopBead(
        m.anchorX + Math.cos(angle) * 12 * m.scale,
        burstY + Math.sin(angle) * 8 * m.scale,
        Math.cos(angle) * spd,
        Math.sin(angle) * spd - 40,
        nextStage === 2 ? 1.2 : 1.05,
      );
    }

    if (this.reducedMotion) {
      this.snowmanPop = 1;
      this.drawFrame();
    }
  }

  private pokeSnowman(g: GroundRect): void {
    this.snowmanHopVel = 86;
    this.snowmanWobbleVel = (Math.random() > 0.5 ? 1 : -1) * 4.8;
    this.snowmanPopVel = 3.2;

    const m = this.getSnowmanMetrics(g);
    const burstY = this.snowmanStage === 2 ? m.cyHead : m.cyBase;
    for (let i = 0; i < 10; i++) {
      this.spawnHopBead(
        m.anchorX + (Math.random() - 0.5) * 24 * m.scale,
        burstY - 5 * m.scale,
        (Math.random() - 0.5) * 84,
        -(44 + Math.random() * 52),
      );
    }
  }

  private handleResize(): void {
    if (!this.enabled) return;
    this.syncSize(false);
    this.syncGroundRect();
    if (this.reducedMotion) {
      this.drawFrame();
    }
  }

  private handleVisibilityChange(): void {
    if (!this.enabled) return;
    if (document.hidden) {
      this.stopLoop();
    } else if (!this.reducedMotion) {
      this.lastTimeMs = 0;
      this.startLoop();
    }
  }

  private syncGroundRect(): void {
    if (typeof document === 'undefined') return;
    const tray = document.querySelector<HTMLElement>('.piano-tray');
    if (!tray) {
      this.ground = null;
      return;
    }
    const r = tray.getBoundingClientRect();
    if (r.width <= 16 || r.top <= 20) {
      this.ground = null;
      return;
    }
    const inset = r.width < 520 ? 6 : 10;
    const maxHeight = this.cssHeight < 500 ? 18 : 28;
    this.ground = {
      left: r.left + inset,
      right: r.right - inset,
      width: Math.max(24, r.width - inset * 2),
      y: r.top + 1,
      maxHeight,
    };
  }

  private sampleDriftOnlyAtX(x: number): number {
    const g = this.ground;
    if (!g || g.width <= 0) return 0;
    const u = (x - g.left) / g.width;
    if (u < 0 || u > 1) return 0;
    const idx = Math.max(0, Math.min(this.driftBins.length - 1, Math.round(u * (this.driftBins.length - 1))));
    return Math.max(0, this.driftBins[idx]);
  }

  private sampleTotalHeightAtX(x: number): number {
    const g = this.ground;
    if (!g || g.width <= 0) return 0;
    const u = (x - g.left) / g.width;
    if (u < 0 || u > 1) return 0;
    const idx = Math.max(0, Math.min(this.driftBins.length - 1, Math.round(u * (this.driftBins.length - 1))));
    return Math.max(0, this.driftBins[idx] + this.bounceOffset[idx]);
  }

  private syncSize(reseed: boolean): void {
    if (!this.canvas) return;
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);

    const targetCount = computeSnowflakeCount(w, h);
    if (reseed || this.dots.length === 0) {
      this.dots = Array.from({ length: targetCount }, () => this.createDot(true));
    } else if (this.dots.length < targetCount) {
      while (this.dots.length < targetCount) {
        this.dots.push(this.createDot(true));
      }
    } else if (this.dots.length > targetCount) {
      this.dots.length = targetCount;
    }
  }

  private createDot(randomY: boolean): SnowDot {
    const depth = 0.3 + Math.random() * 0.7;
    const maxY = this.ground ? Math.max(80, this.ground.y - 16) : this.cssHeight;

    return {
      x: Math.random() * this.cssWidth,
      y: randomY ? Math.random() * maxY : -6 - Math.random() * 24,
      vx: 0,
      vy: 0,
      radius: 1.3 + depth * 1.6,
      speedY: (24 + depth * 44) * 0.6, // 40% slower dreamy snowfall
      driftAmp: 5 + depth * 11,
      driftFreq: 0.28 + Math.random() * 0.38,
      phase: Math.random() * Math.PI * 2,
      baseOpacity: 0.68 + depth * 0.3,
      state: 'falling',
      bounceLife: 0,
      bounceMaxLife: 0.46,
    };
  }

  private respawnDot(d: SnowDot): void {
    const fresh = this.createDot(false);
    d.x = fresh.x;
    d.y = fresh.y;
    d.vx = 0;
    d.vy = 0;
    d.radius = fresh.radius;
    d.speedY = fresh.speedY;
    d.driftAmp = fresh.driftAmp;
    d.driftFreq = fresh.driftFreq;
    d.phase = fresh.phase;
    d.baseOpacity = fresh.baseOpacity;
    d.state = 'falling';
    d.bounceLife = 0;
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    this.lastTimeMs = 0;
    const tick = (nowMs: number) => {
      if (!this.enabled) {
        this.rafId = null;
        return;
      }
      if (nowMs - this.lastGroundCheckMs > 500 || !this.ground) {
        this.syncGroundRect();
        this.lastGroundCheckMs = nowMs;
      }
      const dtSec = this.lastTimeMs > 0 ? Math.min(0.05, (nowMs - this.lastTimeMs) / 1000) : 0.016;
      this.lastTimeMs = nowMs;
      this.update(dtSec);
      this.drawFrame();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private update(dtSec: number): void {
    this.elapsedSec += dtSec;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const g = this.ground;

    // 1. Update crisp round snow dots
    for (const d of this.dots) {
      if (d.state === 'bouncing') {
        d.bounceLife += dtSec;
        if (d.bounceLife >= d.bounceMaxLife) {
          this.respawnDot(d);
          continue;
        }
        d.vy += 195 * dtSec;
        d.x += d.vx * dtSec;
        d.y += d.vy * dtSec;
        if (g) {
          const surfaceY = g.y - this.sampleTotalHeightAtX(d.x);
          if (d.y > surfaceY + 0.5) {
            d.y = surfaceY + 0.5;
          }
        }
        continue;
      }

      d.y += d.speedY * dtSec;
      d.phase += d.driftFreq * dtSec;
      d.x += (Math.sin(d.phase) * d.driftAmp + 2.4) * dtSec;

      if (d.x > w + 10) {
        d.x = -8;
      } else if (d.x < -10) {
        d.x = w + 8;
      }

      if (g) {
        const localDrift = this.sampleTotalHeightAtX(d.x);
        const landingY = g.y - localDrift;
        if (d.y >= landingY) {
          if (d.x >= g.left && d.x <= g.right) {
            const normX = (d.x - g.left) / g.width;
            applyDriftDeposit(this.driftBins, normX, 0.22 + d.radius * 0.08, g.maxHeight);
            d.y = landingY;
            d.state = 'bouncing';
            d.bounceLife = 0;
            d.bounceMaxLife = 0.36 + Math.random() * 0.22;
            d.vy = -(40 + Math.random() * 36);
            d.vx = (Math.random() - 0.5) * 42;
          } else {
            this.respawnDot(d);
          }
        }
      } else if (d.y > h + 10) {
        this.respawnDot(d);
      }
    }

    // 2. Very gentle relaxation preserves sculpted hills & valleys
    if (g) {
      const bins = this.driftBins;
      const n = bins.length;
      const relax = Math.min(0.06, dtSec * 0.24);
      let prev = bins[0];
      for (let i = 1; i < n - 1; i++) {
        const cur = bins[i];
        const avg = (prev + bins[i + 1]) * 0.5;
        const u = i / (n - 1);
        const cap = g.maxHeight * edgeEnvelope(u);
        bins[i] = Math.max(0, Math.min(cap, cur + (avg - cur) * relax));
        prev = cur;
      }
      bins[0] = 0;
      bins[n - 1] = 0;

      stepDriftSpring(this.bounceOffset, this.bounceVel, dtSec);
    }

    // 3. Continuous slow musical pendulum sway (manual playing + Demo playback)
    if (this.playActiveHoldSec > 0) {
      this.playActiveHoldSec = Math.max(0, this.playActiveHoldSec - dtSec);
    }
    const isMusicActive = this.demoMusicPlaying || this.playActiveHoldSec > 0;
    const prevSwayFlag = this.snowmanStage === 2 && this.swayEnvelope > 0.08;
    const sway = stepMusicalSway(
      this.swayPhase,
      this.swayEnvelope,
      this.snowmanStage === 2 && isMusicActive,
      dtSec,
    );
    this.swayPhase = sway.phase;
    this.swayEnvelope = sway.envelope;
    this.swayAngleRad = sway.angleRad;
    const nextSwayFlag = this.snowmanStage === 2 && this.swayEnvelope > 0.08;
    if (prevSwayFlag !== nextSwayFlag) {
      this.syncCanvasDataset();
    }

    // 4. Advance snowman Q-elastic pop/hop/poke springs & prop wiggle
    this.propWiggle = Math.max(0, this.propWiggle - dtSec * 2.4);

    const popAcc = -165 * (this.snowmanPop - 1) - 13 * this.snowmanPopVel;
    this.snowmanPopVel += popAcc * dtSec;
    this.snowmanPop = Math.max(0.2, Math.min(1.45, this.snowmanPop + this.snowmanPopVel * dtSec));

    const hopAcc = -240 * this.snowmanHop - 15 * this.snowmanHopVel;
    this.snowmanHopVel += hopAcc * dtSec;
    this.snowmanHop = Math.max(-1.5, Math.min(14, this.snowmanHop + this.snowmanHopVel * dtSec));

    const wobAcc = -110 * this.snowmanWobble - 8.5 * this.snowmanWobbleVel;
    this.snowmanWobbleVel += wobAcc * dtSec;
    this.snowmanWobble = Math.max(-0.26, Math.min(0.26, this.snowmanWobble + this.snowmanWobbleVel * dtSec));

    // 5. Update tiny white snow beads
    for (let i = this.hopBeads.length - 1; i >= 0; i--) {
      const b = this.hopBeads[i];
      b.life += dtSec;
      if (b.life >= b.maxLife) {
        this.hopBeads.splice(i, 1);
        continue;
      }
      b.vy += 190 * dtSec;
      b.vx *= Math.pow(0.4, dtSec);
      b.x += b.vx * dtSec;
      b.y += b.vy * dtSec;
      if (g && b.y > g.y + 4) {
        this.hopBeads.splice(i, 1);
      }
    }
  }

  private drawFrame(): void {
    const ctx = this.ctx;
    if (!ctx || !this.canvas || this.cssWidth <= 1 || this.cssHeight <= 1) return;

    const dpr = this.canvas.width / this.cssWidth;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);

    const g = this.ground;

    // 1. Draw crisp round snow dots strictly above the piano-tray ground line
    ctx.save();
    if (g) {
      ctx.beginPath();
      ctx.rect(0, 0, this.cssWidth, g.y + 2);
      ctx.clip();
    }
    for (const d of this.dots) {
      const t = d.state === 'bouncing' ? d.bounceLife / d.bounceMaxLife : 0;
      const alpha = d.state === 'bouncing' ? d.baseOpacity * Math.max(0, 1 - t * t) : d.baseOpacity;
      if (alpha <= 0.02) continue;
      this.drawSnowDot(ctx, d.x, d.y, d.radius, alpha);
    }
    ctx.restore();

    // 2. Draw pure-white sculpted undulating snowbank with crisp sunny ice-blue shadow & outline
    if (g) {
      this.drawPureWhiteSnowbank(ctx, g);
      // 3. Draw plush 1.5x Fluent-3D right-side carrot/scarf props & 2-stage snowman!
      this.drawSnowmanScene(ctx, g);
    }

    // 4. Draw tiny white snow beads
    for (const b of this.hopBeads) {
      const t = b.life / b.maxLife;
      const alpha = (1 - t * t) * 0.94;
      if (alpha <= 0.02) continue;
      this.drawSnowDot(ctx, b.x, b.y, b.radius, alpha);
    }

    ctx.restore();
  }

  private drawSnowDot(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    radius: number,
    alpha: number,
  ): void {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = 'rgba(92, 152, 222, 0.46)';
    ctx.shadowBlur = 3.2;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(124, 176, 232, 0.66)';
    ctx.lineWidth = 0.85;
    ctx.stroke();
    ctx.restore();
  }

  private drawPureWhiteSnowbank(ctx: CanvasRenderingContext2D, g: GroundRect): void {
    const bins = this.driftBins;
    const bounce = this.bounceOffset;
    const n = bins.length;
    if (n < 3) return;

    const getX = (i: number) => g.left + (i / (n - 1)) * g.width;
    const getY = (i: number) => g.y - Math.max(0, bins[i] + bounce[i]);

    const traceCrest = (offsetY = 0) => {
      ctx.moveTo(getX(0), g.y + offsetY);
      for (let i = 0; i < n - 1; i++) {
        const x0 = getX(i);
        const y0 = getY(i) + offsetY;
        const x1 = getX(i + 1);
        const y1 = getY(i + 1) + offsetY;
        const mx = (x0 + x1) * 0.5;
        const my = (y0 + y1) * 0.5;
        ctx.quadraticCurveTo(x0, y0, mx, my);
      }
      ctx.lineTo(getX(n - 1), g.y + offsetY);
    };

    ctx.save();

    ctx.beginPath();
    traceCrest(0);
    ctx.lineTo(g.right, g.y + 2);
    ctx.lineTo(g.left, g.y + 2);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, g.y - g.maxHeight, 0, g.y + 2);
    grad.addColorStop(0, '#FFFFFF');
    grad.addColorStop(0.68, '#FFFFFF');
    grad.addColorStop(1, '#F3F8FF');

    ctx.shadowColor = 'rgba(84, 144, 214, 0.30)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = -1.5;
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.beginPath();
    traceCrest(0);
    ctx.strokeStyle = 'rgba(132, 182, 236, 0.72)';
    ctx.lineWidth = 1.25;
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.beginPath();
    traceCrest(1.15);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.98)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.restore();
  }

  private drawSnowmanScene(ctx: CanvasRenderingContext2D, g: GroundRect): void {
    const m = this.getSnowmanMetrics(g);
    const s = m.scale;

    // Periodic gentle silent bob on Stage 1 waiting props (every ~2.6s) inviting swipe #2!
    let stage1InviteWiggle = 0;
    let stage1InviteBob = 0;
    if (this.snowmanStage === 1) {
      const cycle = this.elapsedSec % 2.6;
      if (cycle < 0.65) {
        const env = Math.sin((cycle / 0.65) * Math.PI);
        stage1InviteWiggle = Math.sin(cycle * 24) * 0.12 * env;
        stage1InviteBob = Math.abs(Math.sin(cycle * 14)) * 2.4 * s * env;
      }
    }

    const activeWiggle =
      (this.propWiggle > 0.01 ? Math.sin(this.elapsedSec * 22) * 0.14 * this.propWiggle : 0) +
      stage1InviteWiggle;

    if (this.snowmanStage === 0) {
      // Unspoken plush 3D visual hint trio nestled right in the right-side snowbank:
      // folded knitted crimson scarf + classic velvety black top hat + bright 3D orange carrot!
      this.drawFoldedKnitScarf(
        ctx,
        m.anchorX - 24 * s,
        m.baseY - 2 * s,
        s * 1.08,
        -0.06 + activeWiggle * 0.65,
      );
      this.drawRestingTopHat3D(
        ctx,
        m.anchorX + 1 * s,
        m.baseY - 4 * s,
        m.rHead * 0.94,
        s * 0.94,
        -0.14 + activeWiggle * 0.55,
      );
      this.drawRestingCarrot3D(
        ctx,
        m.anchorX + 24 * s,
        m.baseY - 4 * s,
        s * 1.08,
        0.42 + activeWiggle,
      );
      return;
    }

    const hopOffset = Math.max(0, this.snowmanHop);
    const stretchY = this.snowmanPop + hopOffset * 0.010;
    const stretchX = 1 / Math.sqrt(Math.max(0.55, stretchY));
    const totalRotation = this.swayAngleRad + this.snowmanWobble;

    // Soft ambient-occlusion ground shadow right where the plump base snowball settles in snow
    ctx.save();
    const aoGrad = ctx.createRadialGradient(
      m.anchorX,
      m.baseY + 1 * s,
      2 * s,
      m.anchorX,
      m.baseY + 1 * s,
      m.rBase * 1.15,
    );
    aoGrad.addColorStop(0, 'rgba(92, 144, 204, 0.28)');
    aoGrad.addColorStop(0.65, 'rgba(92, 144, 204, 0.10)');
    aoGrad.addColorStop(1, 'rgba(92, 144, 204, 0)');
    ctx.fillStyle = aoGrad;
    ctx.beginPath();
    ctx.ellipse(m.anchorX, m.baseY + 1.5 * s, m.rBase * 1.12, 5.2 * s, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.translate(m.anchorX, m.baseY - hopOffset);
    ctx.rotate(totalRotation);
    ctx.scale(stretchX, stretchY);
    ctx.translate(-m.anchorX, -m.baseY);

    if (this.snowmanStage === 2) {
      // Warm tapered walnut twig arms behind the plump torso contour
      this.drawTwigArms3D(ctx, m.anchorX, m.cyBase - 3.5 * s, m.rBase, s);
    }

    // Stage 1 & 2: Plump Fluent-3D volumetric base snowball (torso)
    this.drawVolumetricSnowball(ctx, m.anchorX, m.cyBase, m.rBase, false);

    if (this.snowmanStage === 1) {
      ctx.restore();
      // Waiting folded knit scarf, resting top hat & 3D carrot bob gently beside the base snowball — inviting swipe #2!
      this.drawFoldedKnitScarf(
        ctx,
        m.anchorX - m.rBase - 16 * s,
        m.baseY - 2 * s - stage1InviteBob * 0.7,
        s * 1.04,
        -0.10 + activeWiggle * 0.65,
      );
      this.drawRestingTopHat3D(
        ctx,
        m.anchorX + m.rBase + 11 * s,
        m.baseY - 4 * s - stage1InviteBob * 0.85,
        m.rHead * 0.88,
        s * 0.88,
        0.16 + activeWiggle * 0.55,
      );
      this.drawRestingCarrot3D(
        ctx,
        m.anchorX - m.rBase + 3 * s,
        m.baseY - 5 * s - stage1InviteBob,
        s * 1.04,
        -0.46 + activeWiggle,
      );
      return;
    }

    // Soft cast shadow from head & scarf onto upper torso (gives genuine 3D stacking depth!)
    ctx.save();
    ctx.fillStyle = 'rgba(116, 162, 214, 0.22)';
    ctx.beginPath();
    ctx.ellipse(m.anchorX, m.cyBase - m.rBase * 0.68, m.rHead * 0.92, 5.4 * s, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Two glossy shaded coal chest buttons on torso
    this.drawGlossyCoalDot(ctx, m.anchorX + 0.5 * s, m.cyBase - 3.2 * s, 2.35 * s);
    this.drawGlossyCoalDot(ctx, m.anchorX + 0.5 * s, m.cyBase + 5.2 * s, 2.55 * s);

    // Plump Fluent-3D volumetric head snowball perched snugly on top
    this.drawVolumetricSnowball(ctx, m.anchorX, m.cyHead, m.rHead, true);

    // Plush knitted crimson winter scarf with gentle trailing flutter!
    const neckY = m.cyHead + m.rHead * 0.78;
    const tailFlutter = Math.sin(this.swayPhase - 0.65) * 3.0 * this.swayEnvelope * s;
    this.drawWrappedKnitScarf3D(ctx, m.anchorX, neckY, m.rHead, s, tailFlutter);

    // Glossy obsidian coal eyes with dual Fluent-3D specular catchlights
    const eyeY = m.cyHead - 2.6 * s;
    const eyeSpan = 5.3 * s;
    this.drawFluentEye(ctx, m.anchorX - eyeSpan, eyeY, 2.3 * s);
    this.drawFluentEye(ctx, m.anchorX + eyeSpan, eyeY, 2.3 * s);

    // Soft warm coral-peach radial blush cheeks
    this.drawRosyCheek(ctx, m.anchorX - 8.2 * s, m.cyHead + 2.2 * s, 3.6 * s, 2.2 * s);
    this.drawRosyCheek(ctx, m.anchorX + 8.2 * s, m.cyHead + 2.2 * s, 3.6 * s, 2.2 * s);

    // Cheerful curved dotted coal smile
    const smilePts = [
      [-4.9, 4.1],
      [-2.5, 5.4],
      [0, 5.9],
      [2.5, 5.4],
      [4.9, 4.1],
    ];
    for (const [ox, oy] of smilePts) {
      this.drawGlossyCoalDot(ctx, m.anchorX + ox * s, m.cyHead + oy * s, 1.0 * s);
    }

    // 3D volumetric bright-orange carrot nose with subtle cheek shadow & specular ridge
    this.drawCarrotNose3D(ctx, m.anchorX + 0.6 * s, m.cyHead + 0.6 * s, s);

    // Classic velvety black Top Hat + crimson silk ribbon + tiny holly sprig perched jauntily on head!
    this.drawSnowmanTopHat3D(ctx, m.anchorX + 1.0 * s, m.cyHead - m.rHead * 0.76, m.rHead, s);

    ctx.restore();
  }

  private drawRestingTopHat3D(
    ctx: CanvasRenderingContext2D,
    cx: number,
    brimY: number,
    rHead: number,
    s: number,
    rot: number,
  ): void {
    this.drawSnowmanTopHat3D(ctx, cx, brimY, rHead, s, rot);
  }

  private drawSnowmanTopHat3D(
    ctx: CanvasRenderingContext2D,
    cx: number,
    brimY: number,
    rHead: number,
    s: number,
    tiltRad = 0.11,
  ): void {
    ctx.save();
    ctx.translate(cx, brimY);
    ctx.rotate(tiltRad);

    const brimRx = rHead * 1.16;
    const brimRy = 3.4 * s;
    const crownWBottom = rHead * 1.24;
    const crownWTop = rHead * 1.42;
    const crownH = 15.2 * s;

    // 1. Soft contact shadow cast onto snowman's snowy forehead right under the brim
    ctx.fillStyle = 'rgba(84, 134, 194, 0.28)';
    ctx.beginPath();
    ctx.ellipse(0, 2.2 * s, brimRx * 0.82, 2.6 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // 2. Wide curved velvety charcoal-black hat brim
    ctx.shadowColor = 'rgba(20, 28, 42, 0.24)';
    ctx.shadowBlur = 4.5;
    ctx.shadowOffsetY = 1.6;
    const brimGrad = ctx.createLinearGradient(-brimRx, -brimRy, brimRx, brimRy);
    brimGrad.addColorStop(0, '#4C5260');
    brimGrad.addColorStop(0.38, '#282C34');
    brimGrad.addColorStop(1, '#14161B');
    ctx.fillStyle = brimGrad;
    ctx.beginPath();
    ctx.ellipse(0, 0, brimRx, brimRy, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // 3. Tapered classic cylindrical top-hat crown (slightly wider at top!)
    const crownGrad = ctx.createLinearGradient(-crownWTop * 0.5, -crownH, crownWTop * 0.5, 0);
    crownGrad.addColorStop(0, '#505666');
    crownGrad.addColorStop(0.28, '#2E323C');
    crownGrad.addColorStop(0.72, '#1D2027');
    crownGrad.addColorStop(1, '#121419');
    ctx.fillStyle = crownGrad;
    ctx.beginPath();
    ctx.moveTo(-crownWBottom * 0.5, -0.4 * s);
    ctx.lineTo(-crownWTop * 0.5, -crownH);
    ctx.quadraticCurveTo(0, -crownH - 2.4 * s, crownWTop * 0.5, -crownH);
    ctx.lineTo(crownWBottom * 0.5, -0.4 * s);
    ctx.quadraticCurveTo(0, 1.4 * s, -crownWBottom * 0.5, -0.4 * s);
    ctx.closePath();
    ctx.fill();

    // Subtle velvety specular sheen along top crown rim
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.beginPath();
    ctx.ellipse(0, -crownH, crownWTop * 0.48, 2.1 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // Delicate snow dusting perched softly on the upper-left corner of the hat!
    const snowDustGrad = ctx.createLinearGradient(-crownWTop * 0.42, -crownH - 2.6 * s, 2 * s, -crownH + 1 * s);
    snowDustGrad.addColorStop(0, '#FFFFFF');
    snowDustGrad.addColorStop(1, '#E6F2FE');
    ctx.fillStyle = snowDustGrad;
    ctx.beginPath();
    ctx.moveTo(-crownWTop * 0.48, -crownH + 0.6 * s);
    ctx.quadraticCurveTo(-crownWTop * 0.22, -crownH - 3.6 * s, crownWTop * 0.14, -crownH - 0.8 * s);
    ctx.quadraticCurveTo(-crownWTop * 0.16, -crownH + 0.6 * s, -crownWTop * 0.48, -crownH + 0.6 * s);
    ctx.closePath();
    ctx.fill();

    // 4. Velvety Crimson Silk Hatband echoing the knit scarf & top-left Santa hat!
    const bandH = 3.9 * s;
    const bandTopW = crownWBottom + (crownWTop - crownWBottom) * (bandH / crownH);
    const bandGrad = ctx.createLinearGradient(-bandTopW * 0.5, -bandH, bandTopW * 0.5, 0);
    bandGrad.addColorStop(0, '#FF4B4B');
    bandGrad.addColorStop(0.45, '#E02028');
    bandGrad.addColorStop(1, '#9E1018');
    ctx.fillStyle = bandGrad;
    ctx.beginPath();
    ctx.moveTo(-crownWBottom * 0.5, -0.3 * s);
    ctx.lineTo(-bandTopW * 0.5, -bandH);
    ctx.quadraticCurveTo(0, -bandH + 1.4 * s, bandTopW * 0.5, -bandH);
    ctx.lineTo(crownWBottom * 0.5, -0.3 * s);
    ctx.quadraticCurveTo(0, 1.3 * s, -crownWBottom * 0.5, -0.3 * s);
    ctx.closePath();
    ctx.fill();

    // Subtle crisp brim front edge highlight
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 0.8 * s;
    ctx.beginPath();
    ctx.ellipse(0, 0, brimRx * 0.96, brimRy * 0.88, 0, 0.15, Math.PI - 0.15);
    ctx.stroke();

    // 5. Tiny crisp Holly Sprig (2 emerald leaves + 2 glossy red berries) tucked into the right hatband!
    const hx = crownWBottom * 0.34;
    const hy = -bandH * 0.62;
    ctx.fillStyle = '#27B850';
    ctx.beginPath();
    ctx.ellipse(hx + 2.8 * s, hy - 1.6 * s, 3.6 * s, 1.55 * s, -0.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1E9B40';
    ctx.beginPath();
    ctx.ellipse(hx + 3.4 * s, hy + 0.8 * s, 3.2 * s, 1.4 * s, 0.32, 0, Math.PI * 2);
    ctx.fill();

    // Two tiny glossy holly berries with white catchlights
    const drawBerry = (bx: number, by: number, br: number) => {
      ctx.fillStyle = '#FF3830';
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.beginPath();
      ctx.arc(bx - br * 0.3, by - br * 0.32, br * 0.32, 0, Math.PI * 2);
      ctx.fill();
    };
    drawBerry(hx + 0.6 * s, hy - 0.4 * s, 1.45 * s);
    drawBerry(hx + 2.2 * s, hy + 0.8 * s, 1.25 * s);

    ctx.restore();
  }

  private drawVolumetricSnowball(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    isHead: boolean,
  ): void {
    ctx.save();

    // Soft crisp outer sky-ice drop shadow so pure-white snowball stands out cleanly on #F5F5F7
    ctx.shadowColor = isHead ? 'rgba(84, 144, 214, 0.26)' : 'rgba(78, 138, 208, 0.30)';
    ctx.shadowBlur = isHead ? 8 : 11;
    ctx.shadowOffsetY = 2.5;

    // Multi-stop Fluent-3D radial light (top-left bright snow highlight -> cool sky terminator -> bounce rim)
    const grad = ctx.createRadialGradient(
      cx - r * 0.34,
      cy - r * 0.36,
      r * 0.08,
      cx + r * 0.08,
      cy + r * 0.08,
      r * 1.06,
    );
    grad.addColorStop(0, '#FFFFFF');
    grad.addColorStop(0.56, '#FBFDFF');
    grad.addColorStop(0.84, '#E7F2FD');
    grad.addColorStop(0.95, '#D4E6FA');
    grad.addColorStop(1, '#E4F0FC');

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    // Clear shadow for crisp delicate outline & top-left plush specular gleam
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.strokeStyle = 'rgba(130, 180, 234, 0.72)';
    ctx.lineWidth = 1.15;
    ctx.stroke();

    // Soft plush top-left highlight crescent
    const specGrad = ctx.createRadialGradient(
      cx - r * 0.35,
      cy - r * 0.38,
      0,
      cx - r * 0.35,
      cy - r * 0.38,
      r * 0.45,
    );
    specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
    specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = specGrad;
    ctx.beginPath();
    ctx.arc(cx - r * 0.32, cy - r * 0.34, r * 0.42, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  private drawFluentEye(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
    ctx.save();
    const grad = ctx.createRadialGradient(x - r * 0.25, y - r * 0.3, r * 0.1, x, y, r);
    grad.addColorStop(0, '#3C4048');
    grad.addColorStop(0.55, '#1D1E22');
    grad.addColorStop(1, '#0F1013');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    // Primary upper-left glossy catchlight
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.beginPath();
    ctx.arc(x - r * 0.32, y - r * 0.34, r * 0.34, 0, Math.PI * 2);
    ctx.fill();

    // Secondary tiny lower-right reflection dot
    ctx.fillStyle = 'rgba(210, 235, 255, 0.65)';
    ctx.beginPath();
    ctx.arc(x + r * 0.32, y + r * 0.32, r * 0.16, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawGlossyCoalDot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
    ctx.save();
    const grad = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
    grad.addColorStop(0, '#494E58');
    grad.addColorStop(0.65, '#24272E');
    grad.addColorStop(1, '#14161A');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    if (r >= 1.5) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.beginPath();
      ctx.arc(x - r * 0.32, y - r * 0.32, r * 0.26, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawRosyCheek(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    rx: number,
    ry: number,
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, ry / rx);
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    grad.addColorStop(0, 'rgba(255, 130, 142, 0.42)');
    grad.addColorStop(0.65, 'rgba(255, 146, 158, 0.16)');
    grad.addColorStop(1, 'rgba(255, 146, 158, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawFoldedKnitScarf(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    s: number,
    rot: number,
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);

    ctx.shadowColor = 'rgba(150, 20, 28, 0.24)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 1.8;

    const w = 24 * s;
    const h = 8.8 * s;
    const rx = 4.2 * s;
    const grad = ctx.createLinearGradient(-w / 2, -h, w / 2, 0);
    grad.addColorStop(0, '#FF4A4A');
    grad.addColorStop(0.5, '#E0222A');
    grad.addColorStop(1, '#AE121A');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h, w, h, rx);
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;

    // Puffy top fold with bright top-left highlight
    const topGrad = ctx.createLinearGradient(-w * 0.38, -h - 3.2 * s, w * 0.38, -h + 2 * s);
    topGrad.addColorStop(0, '#FF5C5C');
    topGrad.addColorStop(1, '#D11B24');
    ctx.fillStyle = topGrad;
    ctx.beginPath();
    ctx.roundRect(-w * 0.38, -h - 3.2 * s, w * 0.76, 5.2 * s, 2.6 * s);
    ctx.fill();

    // Subtle knitted vertical rib stitches
    ctx.strokeStyle = 'rgba(120, 8, 14, 0.18)';
    ctx.lineWidth = 0.85 * s;
    for (let sx = -w * 0.32; sx <= w * 0.32; sx += 3.8 * s) {
      ctx.beginPath();
      ctx.moveTo(sx, -h + 1.2 * s);
      ctx.lineTo(sx, -1.2 * s);
      ctx.stroke();
    }

    // Cozy cream-gold knit accent band
    ctx.strokeStyle = 'rgba(255, 245, 228, 0.90)';
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.moveTo(-w * 0.4, -h * 0.48);
    ctx.lineTo(w * 0.4, -h * 0.48);
    ctx.stroke();

    // Soft 4-strand wool fringe
    ctx.strokeStyle = '#D92228';
    ctx.lineWidth = 1.25 * s;
    ctx.lineCap = 'round';
    for (let i = 0; i < 4; i++) {
      const fy = -h * 0.76 + i * 1.9 * s;
      ctx.beginPath();
      ctx.moveTo(w / 2 - 0.5 * s, fy);
      ctx.lineTo(w / 2 + 3.8 * s, fy + 0.6 * s);
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawRestingCarrot3D(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    s: number,
    rot: number,
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);

    // Layered lush emerald-green leafy tuft
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#22A84B';
    ctx.lineWidth = 1.85 * s;
    ctx.beginPath();
    ctx.moveTo(0, -11.5 * s);
    ctx.quadraticCurveTo(-2.4 * s, -15.2 * s, -4.6 * s, -16.8 * s);
    ctx.moveTo(0, -11.5 * s);
    ctx.quadraticCurveTo(2.4 * s, -15.0 * s, 4.6 * s, -16.4 * s);
    ctx.stroke();

    ctx.strokeStyle = '#38D466';
    ctx.lineWidth = 1.75 * s;
    ctx.beginPath();
    ctx.moveTo(0, -11.5 * s);
    ctx.quadraticCurveTo(0.4 * s, -15.6 * s, 0.2 * s, -18.2 * s);
    ctx.stroke();

    // Volumetric 3D tapered bright-orange carrot
    ctx.shadowColor = 'rgba(205, 84, 8, 0.26)';
    ctx.shadowBlur = 4.5;
    ctx.shadowOffsetY = 1.5;

    const grad = ctx.createLinearGradient(-4 * s, -12 * s, 4 * s, 6 * s);
    grad.addColorStop(0, '#FFAB40');
    grad.addColorStop(0.48, '#FF7518');
    grad.addColorStop(1, '#CE4304');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-3.8 * s, -11.2 * s);
    ctx.quadraticCurveTo(0, -13.0 * s, 3.8 * s, -11.2 * s);
    ctx.lineTo(0.6 * s, 5.4 * s);
    ctx.quadraticCurveTo(0, 6.4 * s, -0.6 * s, 5.4 * s);
    ctx.closePath();
    ctx.fill();

    // Soft glossy left specular highlight
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(255, 232, 190, 0.58)';
    ctx.lineWidth = 1.05 * s;
    ctx.beginPath();
    ctx.moveTo(-2.0 * s, -9.6 * s);
    ctx.lineTo(-0.5 * s, 2.2 * s);
    ctx.stroke();

    // Delicate organic carrot ridges
    ctx.strokeStyle = 'rgba(176, 56, 4, 0.42)';
    ctx.lineWidth = 0.9 * s;
    ctx.beginPath();
    ctx.moveTo(-1.8 * s, -6.8 * s);
    ctx.lineTo(1.7 * s, -6.4 * s);
    ctx.moveTo(-1.2 * s, -2.4 * s);
    ctx.lineTo(1.4 * s, -2.1 * s);
    ctx.stroke();

    ctx.restore();
  }

  private drawWrappedKnitScarf3D(
    ctx: CanvasRenderingContext2D,
    cx: number,
    neckY: number,
    rHead: number,
    s: number,
    tailFlutter: number,
  ): void {
    ctx.save();

    // Hanging plush scarf tail draping gracefully over left chest with trailing sway flutter!
    ctx.shadowColor = 'rgba(148, 16, 24, 0.24)';
    ctx.shadowBlur = 5.5;
    ctx.shadowOffsetY = 2;

    const tailGrad = ctx.createLinearGradient(cx - 10 * s, neckY, cx - 14 * s + tailFlutter, neckY + 19 * s);
    tailGrad.addColorStop(0, '#F5363C');
    tailGrad.addColorStop(0.6, '#D91C24');
    tailGrad.addColorStop(1, '#A61018');
    ctx.fillStyle = tailGrad;
    ctx.beginPath();
    ctx.moveTo(cx - 8.2 * s, neckY + 1.2 * s);
    ctx.quadraticCurveTo(
      cx - 13.5 * s + tailFlutter * 0.45,
      neckY + 9 * s,
      cx - 16.0 * s + tailFlutter,
      neckY + 18.2 * s,
    );
    ctx.lineTo(cx - 7.4 * s + tailFlutter, neckY + 19.4 * s);
    ctx.quadraticCurveTo(
      cx - 5.2 * s + tailFlutter * 0.35,
      neckY + 10 * s,
      cx - 2.2 * s,
      neckY + 2.0 * s,
    );
    ctx.closePath();
    ctx.fill();

    // Cream stripe & 4 soft wool tassels on tail
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255, 244, 228, 0.88)';
    ctx.lineWidth = 1.6 * s;
    ctx.beginPath();
    ctx.moveTo(cx - 14.5 * s + tailFlutter * 0.85, neckY + 14.6 * s);
    ctx.lineTo(cx - 8.0 * s + tailFlutter * 0.85, neckY + 15.6 * s);
    ctx.stroke();

    ctx.strokeStyle = '#C91820';
    ctx.lineWidth = 1.25 * s;
    ctx.lineCap = 'round';
    for (let i = 0; i < 4; i++) {
      const fx = cx - 14.8 * s + tailFlutter + i * 2.3 * s;
      ctx.beginPath();
      ctx.moveTo(fx, neckY + 18.5 * s);
      ctx.lineTo(fx - 0.5 * s + tailFlutter * 0.15, neckY + 22.2 * s);
      ctx.stroke();
    }

    // Puffy 3D rounded knit neck collar
    const bandW = rHead * 1.98;
    const bandH = 8.2 * s;
    ctx.shadowColor = 'rgba(130, 14, 22, 0.22)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 2;

    const bandGrad = ctx.createLinearGradient(cx, neckY - bandH * 0.45, cx, neckY + bandH * 0.58);
    bandGrad.addColorStop(0, '#FF5252');
    bandGrad.addColorStop(0.45, '#E32028');
    bandGrad.addColorStop(1, '#A61118');
    ctx.fillStyle = bandGrad;
    ctx.beginPath();
    ctx.roundRect(cx - bandW / 2, neckY - bandH * 0.45, bandW, bandH, 4.1 * s);
    ctx.fill();

    // Knitted rib seams + cream accent stripe
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(120, 8, 16, 0.18)';
    ctx.lineWidth = 0.9 * s;
    for (let rx = -bandW * 0.36; rx <= bandW * 0.36; rx += 4.6 * s) {
      ctx.beginPath();
      ctx.moveTo(cx + rx, neckY - bandH * 0.32);
      ctx.lineTo(cx + rx, neckY + bandH * 0.42);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(255, 245, 228, 0.78)';
    ctx.lineWidth = 1.45 * s;
    ctx.beginPath();
    ctx.moveTo(cx - bandW * 0.38, neckY + 0.6 * s);
    ctx.lineTo(cx + bandW * 0.38, neckY + 0.6 * s);
    ctx.stroke();

    // Small plush knot bulb where tail emerges
    const knotGrad = ctx.createRadialGradient(
      cx - 6.6 * s,
      neckY - 0.5 * s,
      0.8 * s,
      cx - 5.6 * s,
      neckY + 0.6 * s,
      5.2 * s,
    );
    knotGrad.addColorStop(0, '#FF5C5C');
    knotGrad.addColorStop(0.6, '#DC1E26');
    knotGrad.addColorStop(1, '#A21018');
    ctx.fillStyle = knotGrad;
    ctx.beginPath();
    ctx.ellipse(cx - 5.8 * s, neckY + 0.5 * s, 4.8 * s, 4.2 * s, -0.15, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  private drawCarrotNose3D(ctx: CanvasRenderingContext2D, x: number, y: number, s: number): void {
    ctx.save();
    ctx.translate(x, y);

    // Subtle soft cast shadow onto the snow cheek beneath the carrot nose
    ctx.fillStyle = 'rgba(110, 152, 202, 0.25)';
    ctx.beginPath();
    ctx.moveTo(0, 1.5 * s);
    ctx.lineTo(13.2 * s, 3.6 * s);
    ctx.lineTo(0.4 * s, 4.4 * s);
    ctx.closePath();
    ctx.fill();

    // 3D top-lit orange carrot cone
    const grad = ctx.createLinearGradient(0, -3.2 * s, 2 * s, 3.6 * s);
    grad.addColorStop(0, '#FFB347');
    grad.addColorStop(0.45, '#FF761A');
    grad.addColorStop(1, '#CE4304');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-0.8 * s, -3.1 * s);
    ctx.quadraticCurveTo(6.5 * s, -1.6 * s, 14.0 * s, 1.3 * s);
    ctx.quadraticCurveTo(14.6 * s, 1.65 * s, 13.8 * s, 2.0 * s);
    ctx.quadraticCurveTo(6.5 * s, 3.1 * s, -0.8 * s, 3.1 * s);
    ctx.quadraticCurveTo(-2.4 * s, 0, -0.8 * s, -3.1 * s);
    ctx.closePath();
    ctx.fill();

    // Crisp top specular gleam on carrot nose
    ctx.strokeStyle = 'rgba(255, 236, 200, 0.62)';
    ctx.lineWidth = 1.0 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(0.8 * s, -1.4 * s);
    ctx.lineTo(10.0 * s, 0.7 * s);
    ctx.stroke();

    ctx.restore();
  }

  private drawTwigArms3D(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    rBase: number,
    s: number,
  ): void {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const drawArm = (dir: -1 | 1) => {
      const startX = cx + dir * rBase * 0.78;
      const midX = cx + dir * rBase * 1.24;
      const midY = cy - 6.2 * s;
      const tipX = cx + dir * rBase * 1.54;
      const tipY = cy - 10.6 * s;

      // Soft warm shadow stroke
      ctx.strokeStyle = '#6B4226';
      ctx.lineWidth = 2.8 * s;
      ctx.beginPath();
      ctx.moveTo(startX, cy);
      ctx.quadraticCurveTo(midX, midY + 1.2 * s, tipX, tipY);
      ctx.stroke();

      // Lighter sunlit upper twig bark highlight
      ctx.strokeStyle = '#9C6842';
      ctx.lineWidth = 1.15 * s;
      ctx.beginPath();
      ctx.moveTo(startX, cy - 0.7 * s);
      ctx.quadraticCurveTo(midX, midY + 0.4 * s, tipX, tipY - 0.5 * s);
      ctx.stroke();

      // Cute forked twigs
      ctx.strokeStyle = '#73482A';
      ctx.lineWidth = 1.9 * s;
      ctx.beginPath();
      ctx.moveTo(midX + dir * 2.2 * s, midY - 1.2 * s);
      ctx.lineTo(midX + dir * 5.2 * s, midY - 7.8 * s);
      ctx.moveTo(midX + dir * 2.8 * s, midY - 1.6 * s);
      ctx.lineTo(tipX + dir * 4.2 * s, tipY + 2.8 * s);
      ctx.stroke();
    };

    drawArm(-1);
    drawArm(1);
    ctx.restore();
  }

  public destroy(): void {
    this.enabled = false;
    this.unmount();
  }
}
