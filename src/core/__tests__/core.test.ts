import { describe, expect, it, vi } from 'vitest';
import { computeReleaseStartTime } from '../audioEngine';
import { buildInteractiveChordRoll, parseChordSymbol } from '../chords';
import { computeBestBeginnerTranspose, parseMidiArrayBuffer } from '../midiImporter';
import { computeKeyboardWindow, jianpuToMidi, midiToJianpu } from '../notes';
import { PcKeyboardController, midiToPcKeyHint } from '../pcKeyboard';
import { GuidedPlayheadController } from '../playheadTracker';
import { PointerPianoController } from '../pointerEngine';
import {
  buildSongTimeline,
  HardwareScoreScheduler,
  resolvePlayheadFromAnchors,
  resolvePlayheadPosition,
  TapTempoMeter,
} from '../scheduler';
import { DEFAULT_PREFS } from '../storage';
import {
  exportSongToJson,
  exportSongToText,
  getSongVersionView,
  parseScoreText,
} from '../scoreParser';
import { BUILTIN_SONGS } from '../songs';
import { renderJianpuHTML } from '../../ui/jianpuRender';
import {
  applyDriftBounceImpulse,
  applyDriftDeposit,
  computeSnowflakeCount,
  createInitialDriftBins,
  edgeEnvelope,
  evaluateSnowmanAdvance,
  pushDriftSnow,
  SNOWMAN_STAGE1_THRESHOLD,
  SNOWMAN_STAGE2_THRESHOLD,
  stepDriftSpring,
  stepMusicalSway,
} from '../../ui/snowOverlay';

describe('notes & zero-scroll auto-window framing', () => {
  it('converts Jianpu degrees and MIDI pitches accurately', () => {
    expect(jianpuToMidi(1, 0)).toBe(60); // C4
    expect(jianpuToMidi(5, -1)).toBe(55); // G3
    expect(jianpuToMidi(1, 1)).toBe(72); // C5
    expect(jianpuToMidi(4, 0, 1)).toBe(66); // F#4

    expect(midiToJianpu(60)).toEqual({ degree: 1, sharp: false, octaveOffset: 0 });
    expect(midiToJianpu(66)).toEqual({ degree: 4, sharp: true, octaveOffset: 0 });
    expect(midiToJianpu(76)).toEqual({ degree: 3, sharp: false, octaveOffset: 1 });
  });

  it('frames every built-in song 100% inside 15 white keys with zero scrolling', () => {
    for (const song of BUILTIN_SONGS) {
      const win = computeKeyboardWindow(song.minMidi, song.maxMidi, 15);
      expect(win.whiteCount).toBe(15);
      expect(win.startMidi).toBeLessThanOrEqual(song.minMidi);
      expect(win.endMidi).toBeGreaterThanOrEqual(song.maxMidi);
    }
  });

  it('anchors C4..C6 songs cleanly at C4', () => {
    const canon = BUILTIN_SONGS.find((s) => s.id === 'canon-variation')!;
    const win = computeKeyboardWindow(canon.minMidi, canon.maxMidi, 15);
    expect(win.startMidi).toBe(60); // C4
    expect(win.endMidi).toBe(84); // C6
  });
});

describe('scoreParser — forgiving Jianpu syntax & round-trip', () => {
  it('parses all 29 curated built-in songs cleanly with 简单/中等/困难 tiers, descriptions, and valid ranges', () => {
    const ids = BUILTIN_SONGS.map((s) => s.id);
    expect(ids).toEqual([
      'sunny-day',
      'blue-and-white-porcelain',
      'lantingxu',
      'young-and-beautiful',
      'the-truth-that-you-leave',
      'still-dre',
      'flower-dance',
      'summer',
      'castle-in-the-sky',
      'chihiro-waltz',
      'date-your-name',
      'nandemonaiya',
      'outer-wilds',
      'ark-main-theme',
      'cornfield-chase',
      'take-me-higher',
      'light-of-humanity',
      'auld-lang-syne',
      'canon-variation',
      'moonlight-sonata',
      'twinkle-star',
      'two-tigers',
      'happy-birthday',
      'little-bee',
      'ode-to-joy',
      'farewell',
      'edelweiss',
      'amazing-grace',
      'scarborough-fair',
    ]);
    expect(BUILTIN_SONGS.length).toBe(29);

    const easyCount = BUILTIN_SONGS.filter((s) => s.difficulty === '简单').length;
    const mediumCount = BUILTIN_SONGS.filter((s) => s.difficulty === '中等').length;
    const hardCount = BUILTIN_SONGS.filter((s) => s.difficulty === '困难').length;
    expect(easyCount).toBe(11);
    expect(mediumCount).toBe(11);
    expect(hardCount).toBe(7);

    const stillDre = BUILTIN_SONGS.find((s) => s.id === 'still-dre')!;
    expect(stillDre.usesAccidentals).toBe(false);
    expect(stillDre.bpm).toBe(92);
    expect(stillDre.playableSteps.length).toBeGreaterThan(400);

    const outerWilds = BUILTIN_SONGS.find((s) => s.id === 'outer-wilds')!;
    expect(outerWilds.usesAccidentals).toBe(false);
    expect(outerWilds.bpm).toBe(182);
    expect(outerWilds.playableSteps.length).toBeGreaterThan(100);
    expect(outerWilds.difficulty).toBe('简单');

    const lantingxu = BUILTIN_SONGS.find((s) => s.id === 'lantingxu')!;
    expect(lantingxu.bpm).toBe(76);
    expect(lantingxu.playableSteps.length).toBeGreaterThan(400);
    expect(lantingxu.midiAccompaniment?.length).toBeGreaterThan(700);
    expect(lantingxu.hasHighlightVersion).toBe(true);

    const ark = BUILTIN_SONGS.find((s) => s.id === 'ark-main-theme')!;
    expect(ark.bpm).toBe(90);
    expect(ark.playableSteps.length).toBeGreaterThan(100);
    expect(ark.midiAccompaniment?.length).toBeGreaterThan(350);
    expect(ark.hasHighlightVersion).toBe(true);

    const cornfield = BUILTIN_SONGS.find((s) => s.id === 'cornfield-chase')!;
    expect(cornfield.usesAccidentals).toBe(false);
    expect(cornfield.bpm).toBe(49);
    expect(cornfield.playableSteps.length).toBeGreaterThan(600);
    expect(cornfield.midiAccompaniment?.length).toBeGreaterThan(550);
    expect(cornfield.hasHighlightVersion).toBe(true);

    const takeMeHigher = BUILTIN_SONGS.find((s) => s.id === 'take-me-higher')!;
    expect(takeMeHigher.bpm).toBe(86);
    expect(takeMeHigher.playableSteps.length).toBeGreaterThan(150);
    expect(takeMeHigher.midiAccompaniment?.length).toBeGreaterThan(400);
    expect(takeMeHigher.hasHighlightVersion).toBe(true);
    // Cross-bar 8-beat sustained '5' (step#28) preserves continuation bar & sustainTailBeats!
    expect(takeMeHigher.playableSteps[28].tiesForward).toBe(true);
    expect(takeMeHigher.measures.some((m) => (m.sustainTailBeats ?? 0) >= 3.5)).toBe(true);
    const tmhTl = buildSongTimeline(takeMeHigher);
    const anchor28 = tmhTl.noteAnchors[28];
    const anchor29 = tmhTl.noteAnchors[29];
    expect(anchor29.measureIndex).toBeGreaterThan(anchor28.measureIndex + 1);
    const midPosTiga = resolvePlayheadFromAnchors(
      tmhTl.noteAnchors,
      (anchor28.startSec + anchor29.startSec) / 2,
    );
    expect(midPosTiga?.measureIndex).toBe(anchor28.measureIndex + 1);

    const lightOfHumanity = BUILTIN_SONGS.find((s) => s.id === 'light-of-humanity')!;
    expect(lightOfHumanity.bpm).toBe(78);
    expect(lightOfHumanity.playableSteps.length).toBeGreaterThan(130);
    expect(lightOfHumanity.midiAccompaniment?.length).toBeGreaterThan(240);
    expect(lightOfHumanity.hasHighlightVersion).toBe(true);

    // Full-library audit: ZERO accompaniment events dropped under the 25s interactive slice window
    // (covers Moonlight Sonata 6.46s & Canon 13.38s interludes), and full-bar bass sustain > 3.0s!
    const moon = BUILTIN_SONGS.find((s) => s.id === 'moonlight-sonata')!;
    expect(moon.midiAccompaniment?.some((a) => a.durationSec > 3.0)).toBe(true);
    for (const song of BUILTIN_SONGS) {
      const views = song.hasHighlightVersion ? ['full', 'highlight'] as const : ['full'] as const;
      for (const ver of views) {
        const view = getSongVersionView(song, ver);
        const tl = buildSongTimeline(view);
        for (let i = 0; i < tl.events.length - 1; i++) {
          const cur = tl.events[i];
          const next = tl.events[i + 1];
          const dropped = tl.accompanimentEvents.filter(
            (a) => a.startSec >= cur.startSec + 25.0 && a.startSec < next.startSec - 0.045,
          ).length;
          expect(dropped, `${song.id}[${ver}] step ${i} dropped acc`).toBe(0);
        }
      }
    }

    for (const song of BUILTIN_SONGS) {
      expect(song.playableSteps.length).toBeGreaterThan(20);
      expect(song.subtitle?.trim().length, `${song.id} subtitle`).toBeGreaterThan(0);
      expect(song.tip?.trim().length, `${song.id} tip`).toBeGreaterThan(0);
      const tl = buildSongTimeline(song);
      expect(tl.accompanimentEvents.length, `${song.id} accompaniment`).toBeGreaterThan(0);
    }

    // Verify all built-in songs are pure Jianpu with zero lyrics or section clutter
    for (const song of BUILTIN_SONGS) {
      expect(song.hasLyrics, `${song.id} no lyrics`).toBe(false);
      expect(song.measures.some((m) => m.section === '精华高潮')).toBe(false);
    }

    // Verify octave dots render as real text glyphs so forced dark mode never hides them
    const highDo = renderJianpuHTML(midiToJianpu(72));
    expect(highDo).toContain('<span class="jp-dot">•</span>');
  });

  it('understands all common Chinese plain-text Jianpu octave & rhythm variants', () => {
    const res = parseScoreText(`
      标题: 语法测试
      速度: 100
      1+ (1) （1） 1' ^1 | 5- [5] 【5】 .5 | #4 4# 3/ 0 | {1 3 5} -
    `);
    expect(res.ok).toBe(true);
    const steps = res.song!.playableSteps;
    // First 5 notes all resolve to C5 (72)
    expect(steps.slice(0, 5).map((s) => s.midis[0])).toEqual([72, 72, 72, 72, 72]);
    // Next 4 notes all resolve to G3 (55)
    expect(steps.slice(5, 9).map((s) => s.midis[0])).toEqual([55, 55, 55, 55]);
    // #4 and 4# both resolve to F#4 (66)
    expect(steps[9].midis[0]).toBe(66);
    expect(steps[10].midis[0]).toBe(66);
    expect(res.song!.usesAccidentals).toBe(true);
    // 3/ has 0.5 duration
    expect(steps[11].duration).toBe(0.5);
    // Chord {1 3 5} - has 3 midis and 2 beats duration
    expect(steps[12].midis).toEqual([60, 64, 67]);
    expect(steps[12].duration).toBe(2);
  });

  it('reports line-accurate errors on malformed tokens and empty input', () => {
    const empty = parseScoreText('   \n  ');
    expect(empty.ok).toBe(false);
    expect(empty.errors.length).toBe(1);

    const bad = parseScoreText('标题: 错谱\n1 2 9 4');
    expect(bad.ok).toBe(false);
    expect(bad.errors[0].line).toBe(2);
    expect(bad.errors[0].token).toBe('9');
  });

  it('parses section headers like [主题] / [中段] without clashing with low-octave [5]', () => {
    const ode = BUILTIN_SONGS.find((s) => s.id === 'ode-to-joy')!;
    const sections = ode.measures.filter((m) => m.section).map((m) => m.section);
    expect(sections).toEqual(['主题', '中段', '再现']);

    const roundTrip = parseScoreText(exportSongToText(ode));
    expect(roundTrip.ok).toBe(true);
    expect(roundTrip.song!.measures.filter((m) => m.section).map((m) => m.section)).toEqual(
      sections,
    );
  });

  it('preserves exact notes across text and JSON export/import round-trips', () => {
    const ode = BUILTIN_SONGS.find((s) => s.id === 'ode-to-joy')!;
    const fromText = parseScoreText(exportSongToText(ode));
    expect(fromText.ok).toBe(true);
    expect(fromText.song!.playableSteps.map((s) => s.midis)).toEqual(
      ode.playableSteps.map((s) => s.midis),
    );

    const fromJson = parseScoreText(exportSongToJson(ode));
    expect(fromJson.ok).toBe(true);
    expect(fromJson.song!.title).toBe(ode.title);
    expect(fromJson.song!.playableSteps.map((s) => s.midis)).toEqual(
      ode.playableSteps.map((s) => s.midis),
    );
  });
});

describe('PointerPianoController — multi-touch & zero stuck keys', () => {
  it('handles 4-finger simultaneous chords and glissando without stuck notes', () => {
    const onNoteOn = vi.fn();
    const onNoteOff = vi.fn();
    const ctrl = new PointerPianoController({ onNoteOn, onNoteOff });

    // 4-finger chord
    ctrl.pointerDown(1, 60);
    ctrl.pointerDown(2, 64);
    ctrl.pointerDown(3, 67);
    ctrl.pointerDown(4, 72);
    expect(ctrl.getActiveNotes().sort()).toEqual([60, 64, 67, 72]);
    expect(onNoteOn).toHaveBeenCalledTimes(4);

    // Glissando finger 1 from 60 -> 62 -> off keyboard
    ctrl.pointerMove(1, 62);
    expect(onNoteOff).toHaveBeenCalledWith(60);
    expect(onNoteOn).toHaveBeenCalledWith(62, 0.78);
    ctrl.pointerMove(1, null);
    expect(onNoteOff).toHaveBeenCalledWith(62);

    // Two fingers on same note: lifting one keeps note sounding
    ctrl.pointerDown(5, 64);
    ctrl.pointerUp(2);
    expect(ctrl.getActiveNotes()).toContain(64);
    ctrl.pointerCancel(5);
    expect(ctrl.getActiveNotes()).not.toContain(64);

    // Blur / releaseAll clears every remaining finger
    ctrl.releaseAll();
    expect(ctrl.getActiveNotes()).toEqual([]);
    expect(ctrl.getActivePointerCount()).toBe(0);
  });
});

describe('PcKeyboardController — Jianpu mapping & Shift safety', () => {
  it('maps Z-M, A-J, Q-U rows and never sticks a sharp when Shift is released early', () => {
    const onNoteOn = vi.fn();
    const onNoteOff = vi.fn();
    const ctrl = new PcKeyboardController({ onNoteOn, onNoteOff });

    expect(ctrl.handleKeyDown({ code: 'KeyA' })).toBe(60);
    expect(ctrl.handleKeyDown({ code: 'KeyQ' })).toBe(72);
    expect(ctrl.handleKeyDown({ code: 'KeyZ' })).toBe(48);
    expect(midiToPcKeyHint(60)).toBe('A');
    expect(midiToPcKeyHint(66)).toBe('⇧F');

    // Press Shift + F (F#4 = 66), then release F WITHOUT Shift held
    expect(ctrl.handleKeyDown({ code: 'KeyF', shiftKey: true })).toBe(66);
    expect(ctrl.handleKeyUp({ code: 'KeyF', shiftKey: false })).toBe(66);
    expect(onNoteOff).toHaveBeenCalledWith(66);

    // Ignore repeats and browser shortcuts
    expect(ctrl.handleKeyDown({ code: 'KeyA', repeat: true })).toBeNull();
    expect(ctrl.handleKeyDown({ code: 'KeyA', ctrlKey: true })).toBeNull();

    // Number keys 1..7 map directly to C4..B4, and simple7 mode folds all rows cleanly onto 1..7
    expect(ctrl.handleKeyDown({ code: 'Digit1' })).toBe(60);
    expect(ctrl.handleKeyUp({ code: 'Digit1' })).toBe(60);
    ctrl.setSimple7Mode(true);
    expect(ctrl.handleKeyDown({ code: 'KeyQ', shiftKey: true })).toBe(60);
    expect(ctrl.handleKeyUp({ code: 'KeyQ' })).toBe(60);
    expect(ctrl.handleKeyDown({ code: 'Digit5' })).toBe(67);
    expect(ctrl.isMappedCode('Numpad2')).toBe(true);
    expect(ctrl.isMappedCode('Numpad3')).toBe(true);
    ctrl.setSimple7Mode(false);

    // Casual (随心) mode accepts any alphanumeric key (e.g. K, L, Digit9) with unique virtual IDs
    ctrl.setCasualMode(true);
    expect(ctrl.isMappedCode('KeyK')).toBe(true);
    const kId = ctrl.handleKeyDown({ code: 'KeyK' });
    const lId = ctrl.handleKeyDown({ code: 'KeyL' });
    expect(kId).not.toBeNull();
    expect(lId).not.toBeNull();
    expect(kId).not.toBe(lId);
    expect(ctrl.handleKeyUp({ code: 'KeyK' })).toBe(kId);
    expect(ctrl.handleKeyUp({ code: 'KeyL' })).toBe(lId);
    ctrl.setCasualMode(false);

    ctrl.releaseAll();
    expect(ctrl.getActiveNotes()).toEqual([]);
  });
});

/** Helper to synthesize a valid Standard MIDI File (SMF Format 0) for regression tests */
function createTestMidiBuffer(bpm: number, midis: number[], ticksPerQuarter = 480): ArrayBuffer {
  const mpq = Math.round(60_000_000 / bpm);
  const trackBytes: number[] = [
    // Meta Set Tempo (0xFF 0x51 0x03 <3 bytes>)
    0x00, 0xff, 0x51, 0x03, (mpq >> 16) & 0xff, (mpq >> 8) & 0xff, mpq & 0xff,
    // Meta Time Signature 4/4
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
  ];

  const writeVLQ = (v: number) => {
    const out: number[] = [];
    let val = v;
    out.unshift(val & 0x7f);
    while ((val >>= 7) > 0) {
      out.unshift((val & 0x7f) | 0x80);
    }
    trackBytes.push(...out);
  };

  for (const m of midis) {
    // Note On immediately (delta 0)
    writeVLQ(0);
    trackBytes.push(0x90, m, 0x64);
    // Note Off after 1 exact quarter note
    writeVLQ(ticksPerQuarter);
    trackBytes.push(0x80, m, 0x00);
  }
  // End of Track
  trackBytes.push(0x00, 0xff, 0x2f, 0x00);

  const totalLen = 14 + 8 + trackBytes.length;
  const buf = new ArrayBuffer(totalLen);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Header: MThd, len=6, format=0, tracks=1, division=ticksPerQuarter
  bytes.set([0x4d, 0x54, 0x68, 0x64], 0);
  view.setUint32(4, 6, false);
  view.setUint16(8, 0, false);
  view.setUint16(10, 1, false);
  view.setUint16(12, ticksPerQuarter, false);

  // Track: MTrk, len, data
  bytes.set([0x4d, 0x54, 0x72, 0x6b], 14);
  view.setUint32(18, trackBytes.length, false);
  bytes.set(trackBytes, 22);

  return buf;
}

describe('Original-speed 1× rhythm conservation, MIDI import & Tap Tempo', () => {
  it('verifies every built-in song has strict rhythm quality and authentic BPM', () => {
    for (const song of BUILTIN_SONGS) {
      expect(song.rhythmReport?.offBeatMeasures, `${song.id} off-beat measures`).toEqual([]);
      expect(song.rhythmReport?.rhythmQuality, `${song.id} rhythm quality`).toBe('exact');
    }

    const sunny = BUILTIN_SONGS.find((s) => s.id === 'sunny-day')!;
    expect(sunny.sourceKind).toBe('midi');
    const tl = buildSongTimeline(sunny);
    expect(tl.totalDurationSec).toBeGreaterThan(200);
  });

  it('parses dotted notes (3., 3/.) and sixteenth notes (3//) accurately', () => {
    const res = parseScoreText('标题: 节奏测试\n速度: 120\n3. 2/ 1/. 4// 5// 6// 7// 1//');
    expect(res.ok).toBe(true);
    const durs = res.song!.playableSteps.map((s) => s.duration);
    expect(durs).toEqual([1.5, 0.5, 0.75, 0.25, 0.25, 0.25, 0.25, 0.25]);
    expect(res.song!.rhythmReport?.rhythmQuality).toBe('exact');
  });

  it('imports standard .mid at 137 BPM with <5ms duration accuracy and smart minimal-black-key transpose', () => {
    // G Major scale (G4..G5, contains F#5 = 78) at 137 BPM, 8 quarter beats
    const gMajorScale = [67, 69, 71, 72, 74, 76, 78, 79];
    const midiBuf = createTestMidiBuffer(137, gMajorScale);

    // Beginner mode (keepOriginalKey: false) -> transposes to zero black keys while keeping exact 137 BPM timing
    const easy = parseMidiArrayBuffer(midiBuf, { title: 'test_g_major.mid', keepOriginalKey: false });
    expect(easy.ok).toBe(true);
    expect(easy.originalBpm).toBe(137);
    expect(easy.blackKeyCount).toBe(0);
    expect(computeBestBeginnerTranspose(gMajorScale)).not.toBe(0);

    const expectedSec = (8 * 60) / 137; // 3.50365s
    const tl = buildSongTimeline(easy.song!);
    expect(Math.abs(tl.totalDurationSec - expectedSec)).toBeLessThan(0.005);

    // Original key mode (keepOriginalKey: true) -> preserves exact F#5 (78)
    const orig = parseMidiArrayBuffer(midiBuf, { title: 'test_g_major.mid', keepOriginalKey: true });
    expect(orig.ok).toBe(true);
    expect(orig.blackKeyCount).toBe(1);
    expect(orig.song!.playableSteps.map((s) => s.midis[0])).toEqual(gMajorScale);
  });

  it('computes accurate BPM from Tap Tempo intervals and zero timeline drift over 200 notes', () => {
    const meter = new TapTempoMeter();
    const intervalMs = 60_000 / 137; // ~437.96ms
    let lastBpm: number | null = null;
    for (let i = 0; i < 6; i++) {
      lastBpm = meter.tap(1000 + i * intervalMs).bpm;
    }
    expect(lastBpm).toBe(137);

    // Zero drift check over 200 quarter notes at 120 BPM (exact 100.000s)
    const bars = Array.from({ length: 50 }, () => '1 2 3 4').join(' | ');
    const parsed = parseScoreText(`标题: 漂移测试\n速度: 120\n${bars}`);
    expect(parsed.ok).toBe(true);
    const tl = buildSongTimeline(parsed.song!);
    expect(tl.events.length).toBe(200);
    expect(Math.abs(tl.events[199].startSec - 99.5)).toBeLessThan(0.0001);
    expect(Math.abs(tl.totalDurationSec - 100.0)).toBeLessThan(0.0001);
  });

  it('supports left-hand chord voicings and Highlight vs Full slicing', () => {
    const ode = BUILTIN_SONGS.find((s) => s.id === 'ode-to-joy')!;
    expect(ode.hasLyrics).toBe(false);

    const sunny = BUILTIN_SONGS.find((s) => s.id === 'sunny-day')!;
    expect(sunny.hasHighlightVersion).toBe(true);
    const shortVer = getSongVersionView(sunny, 'highlight');
    expect(shortVer.playableSteps.length).toBeLessThan(sunny.playableSteps.length);
    expect(shortVer.playableSteps[0].stepIndex).toBe(0);
    expect(shortVer.playableSteps[shortVer.playableSteps.length - 1].stepIndex).toBe(
      shortVer.playableSteps.length - 1,
    );
    expect(shortVer.rhythmReport?.rhythmQuality).toBe('exact');

    // Chord voicing & interactive roll check
    expect(parseChordSymbol('G/B')?.bass).toBe(47);
    expect(buildInteractiveChordRoll('Am').length).toBe(4);

    // Default score style is timeline, and playhead resolves smoothly across both text and MIDI songs
    expect(DEFAULT_PREFS.scoreStyle).toBe('timeline');
    const odeTl = buildSongTimeline(ode);
    expect(odeTl.measureSpans.length).toBe(ode.measures.length);
    const midPos = resolvePlayheadPosition(odeTl.measureSpans, odeTl.measureSpans[0].endSec / 2);
    expect(midPos?.measureIndex).toBe(0);
    expect(midPos?.progress).toBeCloseTo(0.5, 2);

    const sunnyTl = buildSongTimeline(sunny);
    expect(sunnyTl.measureSpans.length).toBe(sunny.measures.length);
    const endPos = resolvePlayheadPosition(sunnyTl.measureSpans, sunnyTl.totalDurationSec + 1);
    expect(endPos?.measureIndex).toBe(sunny.measures.length - 1);
    expect(endPos?.progress).toBe(1);

    // Verify rolled arpeggio chords (e.g. Castle in the Sky's 39ms 2-3-5-7 harp rolls) are cleanly
    // separated so only the top singing melody stays playable while lower rolled notes move to accompaniment
    const sky = BUILTIN_SONGS.find((s) => s.id === 'castle-in-the-sky')!;
    for (let i = 1; i < sky.playableSteps.length; i++) {
      const dt = (sky.playableSteps[i].exactStartSec ?? 0) - (sky.playableSteps[i - 1].exactStartSec ?? 0);
      expect(dt).toBeGreaterThanOrEqual(0.095);
    }
    expect(sky.midiAccompaniment?.length ?? 0).toBeGreaterThan(100);

    // Verify note-anchored playhead stays 100% locked even after sparse gap bars (e.g. "约会 デート" bar 6 -> 7)
    const dateSong = BUILTIN_SONGS.find((s) => s.id === 'date-your-name')!;
    const dateTl = buildSongTimeline(dateSong);
    expect(dateTl.noteAnchors.length).toBe(dateSong.playableSteps.length);
    for (let i = 0; i < Math.min(80, dateTl.noteAnchors.length); i++) {
      const a = dateTl.noteAnchors[i];
      const resolved = resolvePlayheadFromAnchors(dateTl.noteAnchors, a.startSec);
      expect(resolved?.measureIndex).toBe(a.measureIndex);
      expect(resolved?.leftPct).toBeCloseTo(Math.max(0.5, a.leftPct), 2);
    }
    // Verify default playMode is casual (随心), keyboard layout is simple7, winter theme defaults ON
    expect(DEFAULT_PREFS.playMode).toBe('casual');
    expect(DEFAULT_PREFS.keyboardLayout).toBe('simple7');
    expect(DEFAULT_PREFS.winterThemeEnabled).toBe(true);
    expect(computeSnowflakeCount(1280, 800)).toBeGreaterThanOrEqual(39);
    expect(computeSnowflakeCount(1280, 800)).toBeLessThanOrEqual(82);
    expect(computeSnowflakeCount(390, 844)).toBeGreaterThanOrEqual(39);

    // Snowdrift physics: sculpted undulating hills & valleys, 28px cap, interactive pushing & spring bounce
    expect(edgeEnvelope(0)).toBe(0);
    expect(edgeEnvelope(1)).toBe(0);
    expect(edgeEnvelope(0.5)).toBeCloseTo(1, 4);
    const drift = createInitialDriftBins(64, 28);
    expect(drift[0]).toBe(0);
    expect(drift[63]).toBe(0);
    const centerSlice = Array.from(drift.slice(8, 56));
    const minHill = Math.min(...centerSlice);
    const maxHill = Math.max(...centerSlice);
    expect(minHill).toBeGreaterThan(5);
    expect(maxHill).toBeLessThanOrEqual(28);
    expect(maxHill - minHill).toBeGreaterThan(5);
    const beforeDep = drift[32];
    applyDriftDeposit(drift, 0.5, 6, 28);
    expect(drift[32]).toBeGreaterThan(beforeDep);
    expect(drift[32]).toBeLessThanOrEqual(28);
    // Interactive rightward snow-pushing moves snow and delivers volume into the right snowman zone
    const pushRes = pushDriftSnow(drift, 0.68, 0.92, 28);
    expect(pushRes.movedAmount).toBeGreaterThan(5);
    expect(pushRes.deliveredToRightZone).toBeGreaterThan(2);

    // Strictly gesture-gated 2-swipe staging: one continuous drag NEVER skips from 0 straight to 2!
    expect(evaluateSnowmanAdvance(0, SNOWMAN_STAGE1_THRESHOLD, false)).toBe(1);
    expect(evaluateSnowmanAdvance(1, SNOWMAN_STAGE2_THRESHOLD + 50, true)).toBeNull();
    expect(evaluateSnowmanAdvance(1, SNOWMAN_STAGE2_THRESHOLD, false)).toBe(2);

    // Continuous smooth musical pendulum sway ramps gently while playing and eases back to 0 when stopped
    let sway = stepMusicalSway(0, 0, true, 0.05);
    for (let i = 0; i < 20; i++) {
      sway = stepMusicalSway(sway.phase, sway.envelope, true, 0.05);
    }
    expect(sway.envelope).toBeGreaterThan(0.8);
    expect(sway.phase).toBeGreaterThan(2.0);
    for (let i = 0; i < 80; i++) {
      sway = stepMusicalSway(sway.phase, sway.envelope, false, 0.05);
    }
    expect(sway.envelope).toBeLessThan(0.05);
    // Elastic spring bounce hops upward on key press and settles back WITHOUT reducing snow height!
    const bounceOff = new Float32Array(64);
    const bounceVel = new Float32Array(64);
    const snowHeightBefore = drift[32];
    applyDriftBounceImpulse(bounceVel, 0.45, 0.55, 1);
    expect(bounceVel[32]).toBeGreaterThan(20);
    stepDriftSpring(bounceOff, bounceVel, 0.03);
    expect(bounceOff[32]).toBeGreaterThan(0.5);
    expect(drift[32]).toBe(snowHeightBefore);
    for (let s = 0; s < 80; s++) {
      stepDriftSpring(bounceOff, bounceVel, 0.02);
    }
    expect(Math.abs(bounceOff[32])).toBeLessThan(0.2);

    // Tail Snap Window (±0.22s): genuine short tap stays short; release within final 0.22s smoothly snaps to targetEnd
    expect(computeReleaseStartTime(0.4, 1.7, 0.22)).toBeCloseTo(0.4, 4);
    expect(computeReleaseStartTime(1.55, 1.7, 0.22)).toBeCloseTo(1.7, 4);
    expect(computeReleaseStartTime(1.85, 1.7, 0.22)).toBeCloseTo(1.85, 4);

    // Plan A single-needle gentle glide: never overshoots next note, soft emerald glow on beat
    const guided = new GuidedPlayheadController();
    let snap = guided.reset(0, 1000);
    expect(snap.timeSec).toBe(0);
    expect(snap.onBeat).toBe(false);

    // Hit first note at t=0 -> glides smoothly toward next note at t=1.0s
    snap = guided.onUserHitStep(0, 1.0, 1000, 1);
    expect(snap.gliding).toBe(true);
    snap = guided.tick(1500, 1);
    expect(snap.timeSec).toBeCloseTo(0.5, 2);

    // Pausing past arrival stops quietly right at target (1.0s) — never overshoots to rush user!
    snap = guided.tick(2600, 1);
    expect(snap.timeSec).toBeCloseTo(1.0, 4);
    expect(snap.gliding).toBe(false);

    // Hitting the next note right on beat (within ±260ms of arrival) triggers soft emerald glow
    guided.reset(0, 5000);
    guided.onUserHitStep(0, 1.0, 5000, 1);
    snap = guided.onUserHitStep(1.0, 2.0, 6080, 1); // +80ms on beat!
    expect(snap.onBeat).toBe(true);
    // Pausing way past next beat softly fades emerald glow back to blue
    snap = guided.tick(8000, 1);
    expect(snap.onBeat).toBe(false);

    // Demo scheduler supports starting from any note, pausing in place, seeking, and stopping
    let fakeAudioNow = 10;
    const scheduledMidis: number[] = [];
    const origWindow = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = {
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    };
    try {
      const sched = new HardwareScoreScheduler(
        {
          getCurrentTime: () => fakeAudioNow,
          scheduleNote: (m) => scheduledMidis.push(m),
          scheduleMetronomeClick: () => {},
          stopAll: () => {},
        },
        {
          onActiveEventChange: () => {},
          onComplete: () => {},
        },
      );
      sched.start(ode, { startFromStep: 4, accompaniment: false });
      expect(sched.getState()).toBe('playing');
      expect(scheduledMidis[0]).toBe(ode.playableSteps[4].midis[0]);

      fakeAudioNow += 0.5;
      const pausedAt = sched.pause();
      expect(sched.getState()).toBe('paused');
      expect(pausedAt).toBeGreaterThan(odeTl.events[4].startSec);

      sched.seekToStep(8);
      expect(sched.getCurrentSongTimeSec()).toBeCloseTo(odeTl.events[8].startSec, 3);
      sched.resume();
      expect(sched.getState()).toBe('playing');
      sched.stop();
      expect(sched.getState()).toBe('idle');
    } finally {
      (globalThis as unknown as { window: unknown }).window = origWindow;
    }
  });
});
