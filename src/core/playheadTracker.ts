/**
 * Plan A — Serene Single-Needle Gentle Glide & On-Beat Emerald Glow
 *
 * - Only ONE ultra-thin hairline cursor (zero red chasing line, zero rush pressure, zero jumping).
 * - After pressing note A, the needle glides smoothly at exact song tempo from A's left edge
 *   to the next target note B's left edge, then stops quietly right at B waiting for you.
 * - If you press B right as the needle arrives (within ±0.26s), the needle softly glows
 *   Apple Emerald Green to reward your steady rhythm; pausing at B gently fades it back to Apple Blue.
 */

export interface GuidedPlayheadSnapshot {
  /** Current 1× song timestamp for anchor-locked rendering */
  timeSec: number;
  /** True when the user hit the recent note on beat (soft Apple Emerald Green glow) */
  onBeat: boolean;
  /** True while actively gliding from previous note toward next target note */
  gliding: boolean;
}

export class GuidedPlayheadController {
  private currentTimeSec = 0;
  private startTimeSec = 0;
  private targetTimeSec = 0;
  private glideStartMs = 0;
  private expectedArrivalMs = 0;
  private arrivedAtTarget = true;
  private hasStarted = false;
  private onBeat = false;
  private onBeatUntilMs = 0;

  private readonly onBeatWindowMs = 260;

  reset(stepTimeSec: number, nowMs = 0): GuidedPlayheadSnapshot {
    this.currentTimeSec = stepTimeSec;
    this.startTimeSec = stepTimeSec;
    this.targetTimeSec = stepTimeSec;
    this.glideStartMs = nowMs;
    this.expectedArrivalMs = nowMs;
    this.arrivedAtTarget = true;
    this.hasStarted = false;
    this.onBeat = false;
    this.onBeatUntilMs = 0;
    return this.getSnapshot();
  }

  /**
   * Called ONLY when the user presses the correct note (`hitTimeSec` -> `nextTimeSec`).
   * Never jumps backwards; smoothly glides forward at real song speed and waits gently at `nextTimeSec`.
   */
  onUserHitStep(
    hitTimeSec: number,
    nextTimeSec: number,
    nowMs: number,
    speed: number,
  ): GuidedPlayheadSnapshot {
    const safeSpeed = Math.max(0.25, speed);

    if (this.hasStarted) {
      const timingErrorMs = Math.abs(nowMs - this.expectedArrivalMs);
      if (timingErrorMs <= this.onBeatWindowMs) {
        this.onBeat = true;
        // Keep emerald glow serene through the upcoming note interval (never flickers!)
        const nextGapMs = Math.max(0, ((nextTimeSec - hitTimeSec) / safeSpeed) * 1000);
        this.onBeatUntilMs = nowMs + Math.max(420, nextGapMs + 340);
      } else {
        this.onBeat = false;
        this.onBeatUntilMs = 0;
      }
    } else {
      this.hasStarted = true;
      this.onBeat = false;
      this.onBeatUntilMs = 0;
    }

    this.startTimeSec = hitTimeSec;
    this.currentTimeSec = hitTimeSec;
    this.targetTimeSec = Math.max(hitTimeSec, nextTimeSec);
    this.glideStartMs = nowMs;

    const gapSec1x = Math.max(0, this.targetTimeSec - this.startTimeSec);
    const gapWallMs = (gapSec1x / safeSpeed) * 1000;
    this.expectedArrivalMs = nowMs + gapWallMs;
    this.arrivedAtTarget = gapSec1x <= 0.015;
    if (this.arrivedAtTarget) {
      this.currentTimeSec = this.targetTimeSec;
    }

    return this.getSnapshot();
  }

  tick(nowMs: number, speed: number): GuidedPlayheadSnapshot {
    const safeSpeed = Math.max(0.25, speed);

    if (!this.arrivedAtTarget) {
      const elapsedSongSec = Math.max(0, ((nowMs - this.glideStartMs) / 1000) * safeSpeed);
      const nextT = this.startTimeSec + elapsedSongSec;
      if (nextT >= this.targetTimeSec) {
        this.currentTimeSec = this.targetTimeSec;
        this.arrivedAtTarget = true;
      } else {
        this.currentTimeSec = nextT;
      }
    }

    // Gently fade emerald glow back to serene Apple Blue if user pauses past the next beat
    if (this.onBeat && nowMs > this.onBeatUntilMs) {
      this.onBeat = false;
    }

    return this.getSnapshot();
  }

  needsAnimation(nowMs: number): boolean {
    return !this.arrivedAtTarget || (this.onBeat && nowMs <= this.onBeatUntilMs);
  }

  getSnapshot(): GuidedPlayheadSnapshot {
    return {
      timeSec: this.currentTimeSec,
      onBeat: this.onBeat,
      gliding: !this.arrivedAtTarget,
    };
  }
}
