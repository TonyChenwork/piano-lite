/**
 * Dual-Cursor Pacing & Magnetic Merge State Machine (Timeline Guided Mode)
 *
 * - Blue Cursor: User's current target note position (glides smoothly 110ms on each correct hit; never jumps on wrong keys).
 * - Red Cursor: Real-time standard tempo pacer ("coach") that starts on the user's first note and softly decelerates
 *   to wait ~1.5 beats ahead if the user pauses or hesitates.
 * - Magnetic Merge -> Emerald Green: When Red and Blue are within ±0.24s, they smoothly pull together into one
 *   serene Emerald Green needle; a generous hysteresis band (0.40s + 180ms debounce) completely eliminates red/green flicker.
 */

export interface DualPlayheadSnapshot {
  /** Whether the Red pacer has started (becomes true after the user hits their first note) */
  active: boolean;
  /** User Blue cursor position in 1× song seconds (smoothly eased) */
  userTimeSec: number;
  /** Standard Red tempo pacer position in 1× song seconds */
  redTimeSec: number;
  /** Continuous magnetic merge factor in [0, 1] (0 = separated Red+Blue, 1 = merged Emerald Green) */
  mergeFactor: number;
  /** Logical hysteresis merged state */
  isMerged: boolean;
  /** True when Red pacer has reached its lead cap and is softly waiting for the user */
  redWaiting: boolean;
}

export class DualPlayheadController {
  private active = false;
  private userDisplayTimeSec = 0;
  private userAnimStartTimeSec = 0;
  private userTargetTimeSec = 0;
  private userAnimStartMs = 0;
  private readonly userSlideDurationMs = 110;

  private redTimeSec = 0;
  private lastTickMs = 0;
  private redWaiting = false;

  private isMerged = false;
  private mergeFactor = 0;
  private divergedSinceMs: number | null = null;

  private readonly enterMergeSec = 0.24;
  private readonly exitMergeSec = 0.40;
  private readonly exitDebounceMs = 180;
  private readonly mergeEaseRate = 5.5; // ~180ms full magnetic transition

  reset(initialTimeSec: number, nowMs = 0): DualPlayheadSnapshot {
    this.active = false;
    this.userDisplayTimeSec = initialTimeSec;
    this.userAnimStartTimeSec = initialTimeSec;
    this.userTargetTimeSec = initialTimeSec;
    this.userAnimStartMs = nowMs;
    this.redTimeSec = initialTimeSec;
    this.lastTickMs = nowMs;
    this.redWaiting = false;
    this.isMerged = false;
    this.mergeFactor = 0;
    this.divergedSinceMs = null;
    return this.getSnapshot();
  }

  /**
   * Called ONLY when the user presses the correct note and advances from `hitStepTimeSec` -> `nextStepTimeSec`.
   * Wrong keys never call this, so the cursors remain calm and flicker-free.
   */
  onUserHitStep(
    hitStepTimeSec: number,
    nextStepTimeSec: number,
    nowMs: number,
    beatSecAt1x: number,
  ): DualPlayheadSnapshot {
    if (!this.active) {
      this.active = true;
      this.redTimeSec = hitStepTimeSec;
      this.lastTickMs = nowMs;
      this.redWaiting = false;
      this.userDisplayTimeSec = hitStepTimeSec;
      this.userAnimStartTimeSec = hitStepTimeSec;
      this.userTargetTimeSec = nextStepTimeSec;
      this.userAnimStartMs = nowMs;
      this.isMerged = true;
      this.mergeFactor = 1;
      this.divergedSinceMs = null;
      return this.getSnapshot();
    }

    const maxLagSec = Math.max(0.75, Math.min(1.5, beatSecAt1x * 1.6));

    // If Red was waiting ahead (user paused) or drifted far ahead, resync smoothly to the note just played
    if (this.redWaiting || this.redTimeSec > hitStepTimeSec + maxLagSec * 0.65) {
      this.redTimeSec = hitStepTimeSec;
      this.redWaiting = false;
    } else if (hitStepTimeSec - this.redTimeSec > maxLagSec) {
      // User rushed far ahead of Red: softly pull Red closer so it stays visible within 1.5 beats
      this.redTimeSec = hitStepTimeSec - maxLagSec;
    }

    this.userAnimStartTimeSec = this.userDisplayTimeSec;
    this.userTargetTimeSec = nextStepTimeSec;
    this.userAnimStartMs = nowMs;
    this.lastTickMs = nowMs;
    return this.getSnapshot();
  }

  tick(
    nowMs: number,
    speed: number,
    beatSecAt1x: number,
    totalDurationSec: number,
  ): DualPlayheadSnapshot {
    const safeSpeed = Math.max(0.25, speed);
    const dtWallSec =
      this.lastTickMs > 0 ? Math.max(0, Math.min(0.1, (nowMs - this.lastTickMs) / 1000)) : 0;
    this.lastTickMs = nowMs;

    // 1. Ease Blue user cursor smoothly toward current target note
    const elapsedSlide = nowMs - this.userAnimStartMs;
    if (elapsedSlide >= this.userSlideDurationMs || this.userSlideDurationMs <= 0) {
      this.userDisplayTimeSec = this.userTargetTimeSec;
    } else {
      const p = Math.max(0, Math.min(1, elapsedSlide / this.userSlideDurationMs));
      const eased = 1 - Math.pow(1 - p, 3);
      this.userDisplayTimeSec =
        this.userAnimStartTimeSec + (this.userTargetTimeSec - this.userAnimStartTimeSec) * eased;
    }

    // 2. Advance Red standard tempo pacer with graceful rubber-band deceleration ~1.5 beats ahead
    if (this.active) {
      const maxLeadSec = Math.max(0.75, Math.min(1.5, beatSecAt1x * 1.6));
      const leadCap = Math.min(Math.max(totalDurationSec, this.userTargetTimeSec), this.userTargetTimeSec + maxLeadSec);
      const distToCap = leadCap - this.redTimeSec;

      if (distToCap <= 0.015) {
        this.redTimeSec = leadCap;
        this.redWaiting = true;
      } else {
        // Gentle brake in the final 0.35s before cap so waiting feels natural, never abrupt
        const brakeZone = 0.35;
        const speedFactor = distToCap < brakeZone ? Math.max(0.18, distToCap / brakeZone) : 1;
        this.redTimeSec = Math.min(leadCap, this.redTimeSec + dtWallSec * safeSpeed * speedFactor);
        this.redWaiting = leadCap - this.redTimeSec <= 0.03;
      }

      // 3. Hysteresis merge/split evaluation (real wall-clock seconds for consistent human feel at all speeds)
      const realDeltaSec = Math.abs(this.redTimeSec - this.userTargetTimeSec) / safeSpeed;
      if (!this.isMerged) {
        if (realDeltaSec <= this.enterMergeSec) {
          this.isMerged = true;
          this.divergedSinceMs = null;
        }
      } else {
        if (realDeltaSec <= this.exitMergeSec) {
          this.divergedSinceMs = null;
        } else {
          if (this.divergedSinceMs === null) {
            this.divergedSinceMs = nowMs;
          } else if (nowMs - this.divergedSinceMs >= this.exitDebounceMs) {
            this.isMerged = false;
            this.divergedSinceMs = null;
          }
        }
      }

      // 4. Smooth magnetic merge interpolation [0..1]
      const targetMerge = this.isMerged ? 1 : 0;
      const step = dtWallSec * this.mergeEaseRate;
      if (this.mergeFactor < targetMerge) {
        this.mergeFactor = Math.min(targetMerge, this.mergeFactor + step);
      } else if (this.mergeFactor > targetMerge) {
        this.mergeFactor = Math.max(targetMerge, this.mergeFactor - step);
      }
    }

    return this.getSnapshot();
  }

  getSnapshot(): DualPlayheadSnapshot {
    return {
      active: this.active,
      userTimeSec: this.userDisplayTimeSec,
      redTimeSec: this.redTimeSec,
      mergeFactor: this.mergeFactor,
      isMerged: this.isMerged,
      redWaiting: this.redWaiting,
    };
  }
}
