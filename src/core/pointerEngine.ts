export interface PianoNoteCallbacks {
  onNoteOn: (midi: number, velocity?: number) => void;
  onNoteOff: (midi: number) => void;
}

/**
 * Multi-touch Pointer Events state machine.
 * Tracks every active finger/mouse pointer independently by pointerId -> midi,
 * preventing stuck keys during chords, glissandos, pointercancel, or window blur.
 */
export class PointerPianoController {
  private pointerToMidi = new Map<number, number>();
  private noteRefCount = new Map<number, number>();
  private callbacks: PianoNoteCallbacks;

  constructor(callbacks: PianoNoteCallbacks) {
    this.callbacks = callbacks;
  }

  pointerDown(pointerId: number, midi: number, velocity = 0.85): void {
    const prev = this.pointerToMidi.get(pointerId);
    if (prev !== undefined) {
      if (prev === midi) return;
      this.decrementNote(prev);
    }

    this.pointerToMidi.set(pointerId, midi);
    this.incrementNote(midi, velocity);
  }

  /** Called when a finger slides onto a different key (or null if slid off keyboard) */
  pointerMove(pointerId: number, midi: number | null, velocity = 0.78): void {
    if (!this.pointerToMidi.has(pointerId)) return;
    const prev = this.pointerToMidi.get(pointerId)!;
    if (prev === midi) return;

    this.decrementNote(prev);
    if (midi === null) {
      this.pointerToMidi.delete(pointerId);
      return;
    }

    this.pointerToMidi.set(pointerId, midi);
    this.incrementNote(midi, velocity);
  }

  pointerUp(pointerId: number): void {
    const midi = this.pointerToMidi.get(pointerId);
    if (midi === undefined) return;
    this.pointerToMidi.delete(pointerId);
    this.decrementNote(midi);
  }

  pointerCancel(pointerId: number): void {
    this.pointerUp(pointerId);
  }

  releaseAll(): void {
    const activeMidis = [...this.noteRefCount.keys()];
    this.pointerToMidi.clear();
    this.noteRefCount.clear();
    for (const midi of activeMidis) {
      this.callbacks.onNoteOff(midi);
    }
  }

  getActiveNotes(): number[] {
    return [...this.noteRefCount.keys()];
  }

  getActivePointerCount(): number {
    return this.pointerToMidi.size;
  }

  private incrementNote(midi: number, velocity: number): void {
    const count = this.noteRefCount.get(midi) ?? 0;
    this.noteRefCount.set(midi, count + 1);
    if (count === 0) {
      this.callbacks.onNoteOn(midi, velocity);
    }
  }

  private decrementNote(midi: number): void {
    const count = this.noteRefCount.get(midi) ?? 0;
    if (count <= 1) {
      this.noteRefCount.delete(midi);
      if (count === 1) {
        this.callbacks.onNoteOff(midi);
      }
    } else {
      this.noteRefCount.set(midi, count - 1);
    }
  }
}
