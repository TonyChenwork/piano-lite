export type AccompanimentStyle = 'ballad' | 'waltz' | 'groove' | 'block';

export interface ChordVoicing {
  symbol: string;
  /** Lowest bass note (e.g. C3 = 48, G2 = 43) */
  bass: number;
  /** Warm arpeggio notes in ascending order [bass, fifth, octave, third/color] */
  arp: [number, number, number, number];
  /** Compact triad for waltz upper hits or soft block chords */
  triad: number[];
}

export interface AccompanimentEvent {
  midis: number[];
  startSec: number;
  durationSec: number;
  velocity: number;
}

const ROOT_PC: Record<string, number> = {
  C: 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  F: 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
};

/**
 * Parses common pop & classical chord symbols (C, G/B, Am, Em, F, Dm7, C/E, E7, etc.)
 * into rich, non-muddy piano left-hand voicings (E2..E4 register).
 */
export function parseChordSymbol(rawSymbol: string): ChordVoicing | null {
  const symbol = rawSymbol.trim();
  if (!symbol || symbol === '-' || symbol === 'NC' || symbol === 'N.C.') return null;

  const match = symbol.match(/^([A-G][#b]?)(m|maj7|m7|dim|sus4|7)?(?:\/([A-G][#b]?))?$/);
  if (!match) return null;

  const rootName = match[1];
  const quality = match[2] ?? '';
  const slashName = match[3];

  const rootPc = ROOT_PC[rootName];
  if (rootPc === undefined) return null;

  // Keep bass comfortably inside E2 (40) .. D#3 (51) so it sounds warm and grand-piano-like
  let bassMidi = 48 + rootPc; // C3..B3
  if (bassMidi > 51) bassMidi -= 12; // fold E3..B3 -> E2..B2

  if (slashName && ROOT_PC[slashName] !== undefined) {
    let slashMidi = 48 + ROOT_PC[slashName];
    if (slashMidi > 51) slashMidi -= 12;
    bassMidi = slashMidi;
  }

  let rootAnchor = 48 + rootPc;
  if (rootAnchor > 53) rootAnchor -= 12; // C3..F3 / G2..B2

  const isMinor = quality === 'm' || quality === 'm7';
  const isDim = quality === 'dim';
  const thirdInterval = isMinor || isDim ? 3 : quality === 'sus4' ? 5 : 4;
  const fifthInterval = isDim ? 6 : 7;

  const fifth = rootAnchor + fifthInterval;
  const octave = rootAnchor + 12;
  const thirdUpper = rootAnchor + 12 + thirdInterval;

  // Ensure upper accompaniment stays below F4 (65) so it supports rather than masks right-hand melody
  const safeThird = thirdUpper > 64 ? rootAnchor + thirdInterval : thirdUpper;
  const safeOctave = octave > 62 ? rootAnchor + fifthInterval : octave;

  const triad = [
    rootAnchor + fifthInterval,
    rootAnchor + 12,
    safeThird,
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);

  return {
    symbol,
    bass: bassMidi,
    arp: [bassMidi, fifth, safeOctave, safeThird],
    triad,
  };
}

/**
 * Generates left-hand piano accompaniment events for a single measure during demo playback.
 */
export function generateMeasureAccompaniment(
  chordSymbols: string[],
  measureStartSec: number,
  measureBeats: number,
  beatSec: number,
  style: AccompanimentStyle = 'ballad',
  bpm = 96,
): AccompanimentEvent[] {
  const valid = chordSymbols
    .map((s) => parseChordSymbol(s))
    .filter((v): v is ChordVoicing => v !== null);
  if (valid.length === 0) return [];

  const events: AccompanimentEvent[] = [];
  const sliceBeats = measureBeats / valid.length;

  for (let cIdx = 0; cIdx < valid.length; cIdx++) {
    const chord = valid[cIdx];
    const startSec = measureStartSec + cIdx * sliceBeats * beatSec;
    const sliceSec = sliceBeats * beatSec;

    if (style === 'groove') {
      // Iconic Still D.R.E. / hip-hop punchy bass octave hit
      events.push({
        midis: [chord.bass, chord.bass - 12 >= 36 ? chord.bass - 12 : chord.arp[1]],
        startSec,
        durationSec: Math.max(0.28, sliceSec * 0.72),
        velocity: 0.48,
      });
      continue;
    }

    if (style === 'waltz' && measureBeats >= 2.9 && measureBeats <= 3.1 && valid.length === 1) {
      // Classic 3/4 waltz: bass on beat 1, soft chord dyad on beats 2 & 3
      events.push({
        midis: [chord.bass],
        startSec,
        durationSec: beatSec * 1.15,
        velocity: 0.42,
      });
      events.push({
        midis: chord.triad.slice(0, 2),
        startSec: startSec + beatSec,
        durationSec: beatSec * 0.85,
        velocity: 0.31,
      });
      events.push({
        midis: chord.triad.slice(0, 2),
        startSec: startSec + beatSec * 2,
        durationSec: beatSec * 0.85,
        velocity: 0.29,
      });
      continue;
    }

    if (style === 'block' || sliceBeats <= 1.5) {
      // Clean warm rolled chord
      events.push({
        midis: [chord.bass],
        startSec,
        durationSec: Math.max(0.4, sliceSec * 0.92),
        velocity: 0.38,
      });
      events.push({
        midis: [chord.arp[1], chord.arp[3]],
        startSec: startSec + 0.035,
        durationSec: Math.max(0.35, sliceSec * 0.85),
        velocity: 0.3,
      });
      continue;
    }

    // Default lyrical ballad broken-chord arpeggio (adapts density cleanly to BPM!)
    // Fast songs (e.g. 137 BPM Sunny Day) use quarter-note steps; slow ballads (72 BPM) use 8th-note flow
    const stepBeats = bpm >= 112 ? 1 : 0.5;
    const totalSteps = Math.max(2, Math.floor(sliceBeats / stepBeats));
    const patternIndices = [0, 1, 2, 3, 2, 1, 2, 3];

    for (let s = 0; s < totalSteps; s++) {
      const noteIdx = patternIndices[s % patternIndices.length];
      const midi = chord.arp[noteIdx];
      const t = startSec + s * stepBeats * beatSec;
      const isBass = s === 0;
      events.push({
        midis: [midi],
        startSec: t,
        durationSec: isBass
          ? Math.min(sliceSec * 0.95, stepBeats * beatSec * 2.8)
          : stepBeats * beatSec * 1.5,
        velocity: isBass ? 0.42 : 0.31,
      });
    }
  }

  return events;
}

/**
 * Generates a gentle rolled piano accompaniment chord triggered interactively
 * when the user plays the first note of a measure in Guided mode.
 */
export function buildInteractiveChordRoll(symbol: string): {
  midi: number;
  delaySec: number;
  durationSec: number;
  velocity: number;
}[] {
  const chord = parseChordSymbol(symbol);
  if (!chord) return [];

  return [
    { midi: chord.bass, delaySec: 0, durationSec: 1.55, velocity: 0.4 },
    { midi: chord.arp[1], delaySec: 0.055, durationSec: 1.35, velocity: 0.3 },
    { midi: chord.arp[2], delaySec: 0.115, durationSec: 1.25, velocity: 0.28 },
    { midi: chord.arp[3], delaySec: 0.175, durationSec: 1.15, velocity: 0.26 },
  ];
}
