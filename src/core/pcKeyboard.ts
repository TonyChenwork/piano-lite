import { jianpuToMidi } from './notes';
import type { PianoNoteCallbacks } from './pointerEngine';

/**
 * Intuitive Jianpu PC Keyboard Mapping:
 *   Low  (1- .. 7-): Z X C V B N M   (C3..B3)
 *   Mid  (1  .. 7 ): A S D F G H J   (C4..B4)
 *   High (1+ .. 7+): Q W E R T Y U   (C5..B5)
 *   Top  (1++):      I               (C6)
 * Holding Shift raises any degree (1, 2, 4, 5, 6) by +1 semitone (black key).
 */
interface KeyBinding {
  degree: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  octaveOffset: number;
  label: string;
}

const CODE_MAP: Record<string, KeyBinding> = {
  KeyZ: { degree: 1, octaveOffset: -1, label: 'Z' },
  KeyX: { degree: 2, octaveOffset: -1, label: 'X' },
  KeyC: { degree: 3, octaveOffset: -1, label: 'C' },
  KeyV: { degree: 4, octaveOffset: -1, label: 'V' },
  KeyB: { degree: 5, octaveOffset: -1, label: 'B' },
  KeyN: { degree: 6, octaveOffset: -1, label: 'N' },
  KeyM: { degree: 7, octaveOffset: -1, label: 'M' },

  KeyA: { degree: 1, octaveOffset: 0, label: 'A' },
  KeyS: { degree: 2, octaveOffset: 0, label: 'S' },
  KeyD: { degree: 3, octaveOffset: 0, label: 'D' },
  KeyF: { degree: 4, octaveOffset: 0, label: 'F' },
  KeyG: { degree: 5, octaveOffset: 0, label: 'G' },
  KeyH: { degree: 6, octaveOffset: 0, label: 'H' },
  KeyJ: { degree: 7, octaveOffset: 0, label: 'J' },

  KeyQ: { degree: 1, octaveOffset: 1, label: 'Q' },
  KeyW: { degree: 2, octaveOffset: 1, label: 'W' },
  KeyE: { degree: 3, octaveOffset: 1, label: 'E' },
  KeyR: { degree: 4, octaveOffset: 1, label: 'R' },
  KeyT: { degree: 5, octaveOffset: 1, label: 'T' },
  KeyY: { degree: 6, octaveOffset: 1, label: 'Y' },
  KeyU: { degree: 7, octaveOffset: 1, label: 'U' },

  KeyI: { degree: 1, octaveOffset: 2, label: 'I' },

  Digit1: { degree: 1, octaveOffset: 0, label: '1' },
  Digit2: { degree: 2, octaveOffset: 0, label: '2' },
  Digit3: { degree: 3, octaveOffset: 0, label: '3' },
  Digit4: { degree: 4, octaveOffset: 0, label: '4' },
  Digit5: { degree: 5, octaveOffset: 0, label: '5' },
  Digit6: { degree: 6, octaveOffset: 0, label: '6' },
  Digit7: { degree: 7, octaveOffset: 0, label: '7' },

  Numpad1: { degree: 1, octaveOffset: 0, label: '1' },
  Numpad2: { degree: 2, octaveOffset: 0, label: '2' },
  Numpad3: { degree: 3, octaveOffset: 0, label: '3' },
  Numpad4: { degree: 4, octaveOffset: 0, label: '4' },
  Numpad5: { degree: 5, octaveOffset: 0, label: '5' },
  Numpad6: { degree: 6, octaveOffset: 0, label: '6' },
  Numpad7: { degree: 7, octaveOffset: 0, label: '7' },
};

const SHARPABLE_DEGREES = new Set([1, 2, 4, 5, 6]);

/** All physical alphanumeric / punctuation keys accepted as "any key" in Casual (随心) mode */
const CASUAL_KEY_CODES: string[] = [
  'KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyI', 'KeyJ',
  'KeyK', 'KeyL', 'KeyM', 'KeyN', 'KeyO', 'KeyP', 'KeyQ', 'KeyR', 'KeyS', 'KeyT',
  'KeyU', 'KeyV', 'KeyW', 'KeyX', 'KeyY', 'KeyZ',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'Comma', 'Period', 'Slash', 'Semicolon', 'Quote', 'BracketLeft', 'BracketRight',
];

const CASUAL_CODE_TO_VIRTUAL_ID = new Map<string, number>(
  CASUAL_KEY_CODES.map((code, idx) => [code, 1000 + idx]),
);

/** Returns true if `id` is a synthetic virtual key ID emitted by PcKeyboardController in Casual mode */
export function isCasualVirtualKeyId(id: number): boolean {
  return id >= 1000;
}

/** Returns the PC keycap hint for a given MIDI note (e.g., 60 -> "A", 61 -> "⇧A") */
export function midiToPcKeyHint(midi: number): string | null {
  for (const [code, binding] of Object.entries(CODE_MAP)) {
    if (code.startsWith('Digit') || code.startsWith('Numpad')) continue;
    const baseMidi = jianpuToMidi(binding.degree, binding.octaveOffset, 0);
    if (baseMidi === midi) return binding.label;
    if (SHARPABLE_DEGREES.has(binding.degree) && baseMidi + 1 === midi) {
      return `⇧${binding.label}`;
    }
  }
  return null;
}

export interface KeyEventLike {
  code: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}

/**
 * Tracks physical key `code -> triggered midi` so releasing Shift before the letter key
 * NEVER leaves a note stuck!
 */
export class PcKeyboardController {
  private codeToMidi = new Map<string, number>();
  private callbacks: PianoNoteCallbacks;
  private simple7Mode = false;
  private casualMode = false;

  constructor(callbacks: PianoNoteCallbacks) {
    this.callbacks = callbacks;
  }

  setSimple7Mode(enabled: boolean): void {
    if (this.simple7Mode !== enabled) {
      this.releaseAll();
      this.simple7Mode = enabled;
    }
  }

  setCasualMode(enabled: boolean): void {
    if (this.casualMode !== enabled) {
      this.releaseAll();
      this.casualMode = enabled;
    }
  }

  /** Returns true if a physical key code is bound to piano playback (even on auto-repeat). */
  isMappedCode(code: string): boolean {
    if (this.casualMode && CASUAL_CODE_TO_VIRTUAL_ID.has(code)) {
      return true;
    }
    return Object.prototype.hasOwnProperty.call(CODE_MAP, code);
  }

  handleKeyDown(e: KeyEventLike): number | null {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return null;
    if (this.codeToMidi.has(e.code)) return null;

    if (this.casualMode) {
      const virtualId = CASUAL_CODE_TO_VIRTUAL_ID.get(e.code);
      if (virtualId === undefined) return null;
      this.codeToMidi.set(e.code, virtualId);
      this.callbacks.onNoteOn(virtualId, 0.85);
      return virtualId;
    }

    const binding = CODE_MAP[e.code];
    if (!binding) return null;

    const midi = this.simple7Mode
      ? jianpuToMidi(binding.degree, 0, 0)
      : jianpuToMidi(
          binding.degree,
          binding.octaveOffset,
          Boolean(e.shiftKey) && SHARPABLE_DEGREES.has(binding.degree) ? 1 : 0,
        );
    this.codeToMidi.set(e.code, midi);
    this.callbacks.onNoteOn(midi, 0.85);
    return midi;
  }

  handleKeyUp(e: KeyEventLike): number | null {
    const midi = this.codeToMidi.get(e.code);
    if (midi === undefined) return null;
    this.codeToMidi.delete(e.code);
    this.callbacks.onNoteOff(midi);
    return midi;
  }

  releaseAll(): void {
    const midis = [...this.codeToMidi.values()];
    this.codeToMidi.clear();
    for (const midi of midis) {
      this.callbacks.onNoteOff(midi);
    }
  }

  getActiveNotes(): number[] {
    return [...this.codeToMidi.values()];
  }
}
