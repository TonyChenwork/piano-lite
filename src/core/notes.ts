export interface JianpuInfo {
  degree: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  sharp: boolean;
  /** 0 = central octave (C4..B4), +1 = high (C5..B5), -1 = low (C3..B3) */
  octaveOffset: number;
}

export interface KeyboardKeySpec {
  midi: number;
  name: string;
  isBlack: boolean;
  jianpu: JianpuInfo;
  /** For white keys: its 0-based column index. For black keys: index of the white key immediately to its left. */
  whiteIndex: number;
}

export interface KeyboardWindow {
  startMidi: number;
  endMidi: number;
  whiteCount: number;
  keys: KeyboardKeySpec[];
}

const WHITE_SEMITONES = [0, 2, 4, 5, 7, 9, 11] as const;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const SEMITONE_TO_JIANPU: Record<number, { degree: 1 | 2 | 3 | 4 | 5 | 6 | 7; sharp: boolean }> = {
  0: { degree: 1, sharp: false },
  1: { degree: 1, sharp: true },
  2: { degree: 2, sharp: false },
  3: { degree: 2, sharp: true },
  4: { degree: 3, sharp: false },
  5: { degree: 4, sharp: false },
  6: { degree: 4, sharp: true },
  7: { degree: 5, sharp: false },
  8: { degree: 5, sharp: true },
  9: { degree: 6, sharp: false },
  10: { degree: 6, sharp: true },
  11: { degree: 7, sharp: false },
};

export function isBlackKey(midi: number): boolean {
  const pc = ((midi % 12) + 12) % 12;
  return pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
}

export function midiToName(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

export function midiToJianpu(midi: number): JianpuInfo {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const base = SEMITONE_TO_JIANPU[pc];
  return {
    degree: base.degree,
    sharp: base.sharp,
    octaveOffset: octave - 4,
  };
}

export function jianpuToMidi(
  degree: 1 | 2 | 3 | 4 | 5 | 6 | 7,
  octaveOffset = 0,
  accidental = 0,
): number {
  const baseC4 = 60;
  const semitone = WHITE_SEMITONES[degree - 1];
  return baseC4 + octaveOffset * 12 + semitone + accidental;
}

export function formatJianpuPlain(info: JianpuInfo): string {
  const sharp = info.sharp ? '#' : '';
  const oct =
    info.octaveOffset > 0
      ? '+'.repeat(info.octaveOffset)
      : info.octaveOffset < 0
        ? '-'.repeat(-info.octaveOffset)
        : '';
  return `${sharp}${info.degree}${oct}`;
}

/**
 * Convert any MIDI note to a continuous white-key ordinal (C0 = 0, D0 = 1, ..., C4 = 28).
 * Black keys map to the white key immediately below them.
 */
export function midiToWhiteOrdinal(midi: number): number {
  const octave = Math.floor(midi / 12) - 1;
  const pc = ((midi % 12) + 12) % 12;
  const pcToWhiteStep = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6];
  return (octave + 1) * 7 + pcToWhiteStep[pc];
}

/** Convert a white-key ordinal back to its exact white-key MIDI number. */
export function whiteOrdinalToMidi(ordinal: number): number {
  const octaveIndex = Math.floor(ordinal / 7);
  const step = ((ordinal % 7) + 7) % 7;
  return octaveIndex * 12 + WHITE_SEMITONES[step];
}

export function buildKeyboardFromStartWhiteOrdinal(
  startOrdinal: number,
  whiteCount = 15,
): KeyboardWindow {
  const clampedStart = Math.max(21, Math.min(49, startOrdinal)); // C2 .. C6 safety bounds
  const startMidi = whiteOrdinalToMidi(clampedStart);
  const endMidi = whiteOrdinalToMidi(clampedStart + whiteCount - 1);

  const keys: KeyboardKeySpec[] = [];
  let whiteIdx = -1;

  for (let midi = startMidi; midi <= endMidi; midi++) {
    const black = isBlackKey(midi);
    if (!black) {
      whiteIdx += 1;
    }
    keys.push({
      midi,
      name: midiToName(midi),
      isBlack: black,
      jianpu: midiToJianpu(midi),
      whiteIndex: whiteIdx,
    });
  }

  return {
    startMidi,
    endMidi,
    whiteCount,
    keys,
  };
}

/**
 * Automatically frames a 15-white-key (2-octave) zero-scroll keyboard window
 * around a song's note range [minMidi, maxMidi].
 */
export function computeKeyboardWindow(
  minMidi: number,
  maxMidi: number,
  whiteCount = 15,
  manualShiftWhiteSteps = 0,
): KeyboardWindow {
  const c4Ordinal = midiToWhiteOrdinal(60); // C4 = 35
  const minOrd = midiToWhiteOrdinal(minMidi);
  const maxOrd = midiToWhiteOrdinal(maxMidi);

  let chosenStart: number;

  // Prefer C4..C6 if the whole song fits cleanly inside it (most intuitive for C-major beginners)
  if (minOrd >= c4Ordinal && maxOrd <= c4Ordinal + whiteCount - 1) {
    chosenStart = c4Ordinal;
  } else if (maxOrd - minOrd + 1 <= whiteCount) {
    // Try snapping to the nearest C or F or G anchor that still encloses the full song
    const minValidStart = maxOrd - whiteCount + 1;
    const maxValidStart = minOrd;
    const idealCenterStart = Math.floor((minOrd + maxOrd - whiteCount + 1) / 2);

    // Prefer a C note inside [minValidStart, maxValidStart] if available
    let bestAnchor: number | null = null;
    let bestDist = Infinity;
    for (let s = minValidStart; s <= maxValidStart; s++) {
      const stepInOctave = ((s % 7) + 7) % 7;
      if (stepInOctave === 0) {
        const dist = Math.abs(s - idealCenterStart);
        if (dist < bestDist) {
          bestDist = dist;
          bestAnchor = s;
        }
      }
    }
    chosenStart = bestAnchor ?? idealCenterStart;
  } else {
    // Song spans more than 2 octaves: anchor at minOrd so the main melody base is visible
    chosenStart = minOrd;
  }

  return buildKeyboardFromStartWhiteOrdinal(chosenStart + manualShiftWhiteSteps, whiteCount);
}
