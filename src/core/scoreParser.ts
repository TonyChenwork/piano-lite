import type { AccompanimentEvent, AccompanimentStyle } from './chords';
import { formatJianpuPlain, isBlackKey, jianpuToMidi, midiToJianpu } from './notes';
import { parseTimeSignatureBeats } from './scheduler';

export type SongDifficulty = '简单' | '中等' | '困难' | '自定义';

export function normalizeSongDifficulty(raw: string | undefined): SongDifficulty | undefined {
  if (!raw) return undefined;
  const v = raw.trim();
  if (v === '简单' || v === '入门') return '简单';
  if (v === '中等' || v === '进阶' || v === '流行') return '中等';
  if (v === '困难') return '困难';
  if (v === '自定义') return '自定义';
  return undefined;
}
export type SongCategory = '流行热歌' | '古典名曲' | '动漫影视' | '我的导入';
export type SongVersion = 'highlight' | 'full';

export interface ScoreNote {
  /** Global sequential index among playable (non-rest) steps; -1 for rests */
  stepIndex: number;
  /** MIDI pitches for this event (empty array for rest) */
  midis: number[];
  /** Relative beat duration (0.25 = 16th, 0.5 = 8th, 0.75 = dotted 8th, 1 = quarter, 1.5 = dotted quarter, 2 = half) */
  duration: number;
  /** Whether this event is a rest (0) */
  isRest: boolean;
  /** Original normalized display tokens */
  displayLabels: string[];
  /** Optional aligned Chinese/English lyric syllable shown right beneath this note */
  lyric?: string;
  /** Start position in beats inside its measure (0 .. beatsPerBar) for proportional time-grid rendering */
  beatOffset?: number;
  /** Visual duration span in beats inside its measure (capped so adjacent pills never overlap) */
  visualBeats?: number;
  /** True when this sustained note continues ringing past the right edge of its measure */
  tiesForward?: boolean;
  /** Optional millisecond-exact start time in seconds at 1× (preserved from .mid imports) */
  exactStartSec?: number;
  /** Optional millisecond-exact sounding duration in seconds at 1× (preserved from .mid imports) */
  exactDurationSec?: number;
}

export interface ScoreMeasure {
  index: number;
  notes: ScoreNote[];
  /** Total beats represented by this measure's horizontal time grid (e.g. 4 for 4/4, 3 for 3/4) */
  totalBeats?: number;
  /** Optional section header starting at this measure (e.g., "主歌", "副歌") */
  section?: string;
  /** Section name this measure belongs to (inherited from the latest section header) */
  sectionGroup?: string;
  /** Optional left-hand accompaniment chord symbols for this measure (e.g. ["C"] or ["C", "G"]) */
  chords?: string[];
  /** Whether this measure is included in the song's abridged Highlight ("精简版") version */
  inHighlight?: boolean;
  /** Beats (> 0) that the previous measure's tied/sustained melody note continues ringing into this measure */
  sustainTailBeats?: number;
}

export interface RhythmReport {
  expectedBeatsPerBar: number;
  /** 1-based measure numbers whose beat sum deviates from expectedBeatsPerBar */
  offBeatMeasures: number[];
  rhythmQuality: 'exact' | 'approximate';
  totalDurationSec: number;
}

export interface Song {
  id: string;
  title: string;
  subtitle?: string;
  artist?: string;
  category: SongCategory;
  bpm: number;
  timeSignature: string;
  difficulty: SongDifficulty;
  tip?: string;
  builtin?: boolean;
  sourceKind?: 'text' | 'midi';
  accompanimentStyle?: AccompanimentStyle;
  /** Section names included in "精简版" */
  highlightSections?: string[];
  hasHighlightVersion?: boolean;
  hasLyrics?: boolean;
  rawText: string;
  measures: ScoreMeasure[];
  /** Flat list of playable (non-rest) notes for Wait-for-Note guidance */
  playableSteps: ScoreNote[];
  /** Optional exact left-hand accompaniment track extracted from dual-track .mid files */
  midiAccompaniment?: AccompanimentEvent[];
  minMidi: number;
  maxMidi: number;
  usesAccidentals: boolean;
  rhythmReport?: RhythmReport;
}

export interface ParseIssue {
  line: number;
  token: string;
  message: string;
}

export interface ParseResult {
  ok: boolean;
  song?: Song;
  errors: ParseIssue[];
  warnings: ParseIssue[];
}

export interface ParseOptions {
  id?: string;
  fallbackTitle?: string;
  fallbackSubtitle?: string;
  fallbackArtist?: string;
  fallbackCategory?: SongCategory;
  fallbackBpm?: number;
  fallbackDifficulty?: SongDifficulty;
  fallbackTip?: string;
  builtin?: boolean;
}

function normalizeFullwidth(input: string): string {
  return input
    .replace(/｜/g, '|')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/【/g, '[')
    .replace(/】/g, ']')
    .replace(/＋/g, '+')
    .replace(/＃/g, '#')
    .replace(/’/g, "'")
    .replace(/‘/g, "'")
    .replace(/—|–/g, ' - ')
    .replace(/，|,/g, ' ');
}

function parseSinglePitchToken(raw: string): { midi: number; duration: number } | null {
  let token = raw.trim();
  if (!token) return null;

  let duration = 1;
  let dotted = false;
  const starMatch = token.match(/\*(\d+(?:\.\d+)?)$/);
  if (starMatch) {
    duration *= parseFloat(starMatch[1]);
    token = token.slice(0, -starMatch[0].length);
  }
  if (token.endsWith('.')) {
    dotted = true;
    token = token.slice(0, -1);
  }
  while (token.endsWith('/')) {
    duration *= 0.5;
    token = token.slice(0, -1);
  }
  if (!dotted && token.endsWith('.')) {
    dotted = true;
    token = token.slice(0, -1);
  }
  if (dotted) {
    duration *= 1.5;
  }

  let octaveOffset = 0;

  while (token.startsWith('(') && token.endsWith(')') && token.length > 2) {
    octaveOffset += 1;
    token = token.slice(1, -1);
  }
  while (token.startsWith('[') && token.endsWith(']') && token.length > 2) {
    octaveOffset -= 1;
    token = token.slice(1, -1);
  }
  while (token.startsWith('^')) {
    octaveOffset += 1;
    token = token.slice(1);
  }
  while (token.startsWith('.')) {
    octaveOffset -= 1;
    token = token.slice(1);
  }
  while (token.endsWith('+') || token.endsWith("'")) {
    octaveOffset += 1;
    token = token.slice(0, -1);
  }
  while (token.endsWith('-') || token.endsWith('_')) {
    octaveOffset -= 1;
    token = token.slice(0, -1);
  }

  let accidental = 0;
  if (token.startsWith('#')) {
    accidental = 1;
    token = token.slice(1);
  } else if (token.startsWith('b') && token.length === 2) {
    accidental = -1;
    token = token.slice(1);
  } else if (token.endsWith('#')) {
    accidental = 1;
    token = token.slice(0, -1);
  } else if (token.endsWith('b') && token.length === 2) {
    accidental = -1;
    token = token.slice(0, -1);
  }

  if (!/^[1-7]$/.test(token)) {
    return null;
  }

  const degree = Number(token) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
  const midi = jianpuToMidi(degree, octaveOffset, accidental);
  if (midi < 36 || midi > 96) {
    return null;
  }

  return { midi, duration };
}

function tryParseJsonScore(input: string, options: ParseOptions): ParseResult | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('{')) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const scoreText =
      typeof parsed.score === 'string'
        ? parsed.score
        : typeof parsed.rawText === 'string'
          ? parsed.rawText
          : typeof parsed.notes === 'string'
            ? parsed.notes
            : null;

    if (!scoreText) {
      return {
        ok: false,
        errors: [
          {
            line: 1,
            token: 'JSON',
            message: 'JSON 乐谱缺少 score / notes 简谱字段',
          },
        ],
        warnings: [],
      };
    }

    return parseScoreText(scoreText, {
      ...options,
      id: typeof parsed.id === 'string' ? parsed.id : options.id,
      fallbackTitle: typeof parsed.title === 'string' ? parsed.title : options.fallbackTitle,
      fallbackSubtitle:
        typeof parsed.subtitle === 'string' ? parsed.subtitle : options.fallbackSubtitle,
      fallbackBpm: typeof parsed.bpm === 'number' ? parsed.bpm : options.fallbackBpm,
      fallbackDifficulty:
        typeof parsed.difficulty === 'string'
          ? normalizeSongDifficulty(parsed.difficulty) ?? options.fallbackDifficulty
          : options.fallbackDifficulty,
      fallbackTip: typeof parsed.tip === 'string' ? parsed.tip : options.fallbackTip,
    });
  } catch {
    return {
      ok: false,
      errors: [{ line: 1, token: 'JSON', message: 'JSON 格式解析失败，请检查括号与引号是否完整' }],
      warnings: [],
    };
  }
}

export function computeRhythmReport(
  measures: ScoreMeasure[],
  bpm: number,
  timeSignature: string,
): RhythmReport {
  const expectedBeatsPerBar = parseTimeSignatureBeats(timeSignature);
  const offBeatMeasures: number[] = [];
  let totalBeats = 0;

  for (let i = 0; i < measures.length; i++) {
    const barBeats = measures[i].notes.reduce((sum, n) => sum + n.duration, 0);
    totalBeats += barBeats;
    const isEdgeBar = i === 0 || i === measures.length - 1;
    const diff = Math.abs(barBeats - expectedBeatsPerBar);
    if (diff > 0.02 && !(isEdgeBar && barBeats < expectedBeatsPerBar)) {
      offBeatMeasures.push(i + 1);
    }
  }

  return {
    expectedBeatsPerBar,
    offBeatMeasures,
    rhythmQuality: offBeatMeasures.length === 0 ? 'exact' : 'approximate',
    totalDurationSec: (totalBeats * 60) / bpm,
  };
}

export function parseScoreText(rawInput: string, options: ParseOptions = {}): ParseResult {
  const jsonAttempt = tryParseJsonScore(rawInput, options);
  if (jsonAttempt) return jsonAttempt;

  const errors: ParseIssue[] = [];
  const warnings: ParseIssue[] = [];

  let title = options.fallbackTitle ?? '未命名乐谱';
  let subtitle = options.fallbackSubtitle;
  let artist = options.fallbackArtist;
  let category: SongCategory = options.fallbackCategory ?? (options.builtin ? '流行热歌' : '我的导入');
  let bpm = options.fallbackBpm ?? 96;
  let timeSignature = '4/4';
  let difficulty: SongDifficulty = options.fallbackDifficulty ?? '自定义';
  let tip = options.fallbackTip;
  let accompanimentStyle: AccompanimentStyle = 'ballad';
  let highlightSections: string[] = [];

  const measures: ScoreMeasure[] = [];
  const playableSteps: ScoreNote[] = [];

  const lines = rawInput.split(/\r?\n/);
  let currentMeasureNotes: ScoreNote[] = [];
  let pendingSection: string | undefined;
  let currentSectionGroup: string | undefined;
  let pendingChordsForLine: string[][] | null = null;
  let lastMusicLineMeasureStartIdx = 0;

  const flushMeasure = () => {
    if (currentMeasureNotes.length > 0) {
      measures.push({
        index: measures.length,
        notes: currentMeasureNotes,
        ...(pendingSection ? { section: pendingSection } : {}),
        ...(currentSectionGroup ? { sectionGroup: currentSectionGroup } : {}),
      });
      pendingSection = undefined;
      currentMeasureNotes = [];
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    const rawLine = lines[lineIdx].trim();
    if (!rawLine) continue;

    if (rawLine.startsWith('//') || /^#\s+/.test(rawLine)) {
      continue;
    }

    // Section header line: [主歌] or 【副歌】
    const sectionMatch = rawLine.match(/^[【\[]([^\]】\d][^\]】]*)[】\]]$/);
    if (sectionMatch) {
      flushMeasure();
      pendingSection = sectionMatch[1].trim();
      currentSectionGroup = pendingSection;
      continue;
    }

    // Chord accompaniment line (applies to the NEXT music line's bars): 和弦: C | G/B | Am | Em
    const chordLineMatch = rawLine.match(/^(和弦|chords)\s*[:：]\s*(.+)$/i);
    if (chordLineMatch) {
      const barParts = chordLineMatch[2].replace(/｜/g, '|').split('|');
      pendingChordsForLine = barParts.map((part) =>
        part
          .trim()
          .split(/\s+/)
          .filter(Boolean),
      );
      continue;
    }

    // Lyric line (attaches syllable-by-syllable to the IMMEDIATELY PRECEDING music line's playable notes):
    // 词: 刮 风 这 天 我 | 试 过 握 着 你 手
    const lyricLineMatch = rawLine.match(/^(词|歌词|lyrics)\s*[:：]\s*(.+)$/i);
    if (lyricLineMatch) {
      const lyricText = lyricLineMatch[2].replace(/｜|\|/g, ' ').trim();
      const tokens = lyricText.split(/\s+/).filter(Boolean);
      const lineMeasures = measures.slice(lastMusicLineMeasureStartIdx);
      const linePlayableNotes = lineMeasures.flatMap((m) => m.notes.filter((n) => !n.isRest));
      for (let i = 0; i < Math.min(tokens.length, linePlayableNotes.length); i++) {
        const tok = tokens[i];
        if (tok !== '_' && tok !== '-') {
          linePlayableNotes[i].lyric = tok;
        }
      }
      continue;
    }

    // Metadata key: value lines
    const metaMatch = rawLine.match(
      /^(标题|歌名|曲名|title|副标题|subtitle|作者|歌手|作曲|artist|分类|category|速度|bpm|tempo|拍号|time|难度|difficulty|说明|提示|tip|note|伴奏风格|style|精简段落|highlight)\s*[:：]\s*(.+)$/i,
    );
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === '标题' || key === '歌名' || key === '曲名' || key === 'title') {
        title = val;
      } else if (key === '副标题' || key === 'subtitle') {
        subtitle = val;
      } else if (key === '作者' || key === '歌手' || key === '作曲' || key === 'artist') {
        artist = val;
      } else if (key === '分类' || key === 'category') {
        if (val === '流行热歌' || val === '古典名曲' || val === '动漫影视' || val === '我的导入') {
          category = val;
        }
      } else if (key === '速度' || key === 'bpm' || key === 'tempo') {
        const parsedBpm = Number(val.replace(/[^\d.]/g, ''));
        if (Number.isFinite(parsedBpm) && parsedBpm >= 35 && parsedBpm <= 220) {
          bpm = Math.round(parsedBpm);
        } else {
          warnings.push({ line: lineNum, token: val, message: '速度需在 35–220 BPM 之间，已使用默认值' });
        }
      } else if (key === '拍号' || key === 'time') {
        timeSignature = val;
      } else if (key === '难度' || key === 'difficulty') {
        const normalized = normalizeSongDifficulty(val);
        if (normalized) {
          difficulty = normalized;
        }
      } else if (key === '说明' || key === '提示' || key === 'tip' || key === 'note') {
        tip = val;
      } else if (key === '伴奏风格' || key === 'style') {
        if (val === 'ballad' || val === 'waltz' || val === 'groove' || val === 'block') {
          accompanimentStyle = val;
        }
      } else if (key === '精简段落' || key === 'highlight') {
        highlightSections = val
          .split(/[,，、]/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
      continue;
    }

    // Music content line
    lastMusicLineMeasureStartIdx = measures.length;
    const normalized = normalizeFullwidth(rawLine);
    const rawBars = normalized.split('|');

    for (let barIdx = 0; barIdx < rawBars.length; barIdx++) {
      const barContent = rawBars[barIdx].trim();
      if (barContent) {
        const tokens = barContent.match(/\{[^}]+\}\/*\.?|\S+/g) ?? [];
        for (const token of tokens) {
          if (token === '-') {
            const lastNote =
              currentMeasureNotes[currentMeasureNotes.length - 1] ??
              measures[measures.length - 1]?.notes[measures[measures.length - 1].notes.length - 1];
            if (lastNote && !lastNote.isRest) {
              lastNote.duration += 1;
            } else {
              warnings.push({
                line: lineNum,
                token,
                message: '延长符号 "-" 前没有可延长的音符，已忽略',
              });
            }
            continue;
          }

          if (/^0\/*\.?$/.test(token)) {
            let dur = 1;
            let t = token;
            const hasDot = t.endsWith('.');
            if (hasDot) t = t.slice(0, -1);
            for (const ch of t) {
              if (ch === '/') dur *= 0.5;
            }
            if (hasDot) dur *= 1.5;
            currentMeasureNotes.push({
              stepIndex: -1,
              midis: [],
              duration: dur,
              isRest: true,
              displayLabels: ['0'],
            });
            continue;
          }

          if (token.startsWith('{') && token.includes('}')) {
            const closeIdx = token.indexOf('}');
            const suffix = token.slice(closeIdx + 1);
            let chordDuration = 1;
            let s = suffix;
            const hasDot = s.endsWith('.');
            if (hasDot) s = s.slice(0, -1);
            for (const ch of s) {
              if (ch === '/') chordDuration *= 0.5;
            }
            if (hasDot) chordDuration *= 1.5;

            const inner = token.slice(1, closeIdx).trim().split(/\s+/).filter(Boolean);
            const parsedPitches: { midi: number; duration: number }[] = [];
            let chordValid = inner.length > 0;
            for (const part of inner) {
              const p = parseSinglePitchToken(part);
              if (!p) {
                chordValid = false;
                errors.push({
                  line: lineNum,
                  token: part,
                  message: `无法识别和弦中的音符 "${part}"`,
                });
              } else {
                parsedPitches.push(p);
              }
            }
            if (chordValid) {
              const midis = [...new Set(parsedPitches.map((p) => p.midi))].sort((a, b) => a - b);
              const note: ScoreNote = {
                stepIndex: playableSteps.length,
                midis,
                duration: chordDuration * parsedPitches[0].duration,
                isRest: false,
                displayLabels: midis.map((m) => formatJianpuPlain(midiToJianpu(m))),
              };
              playableSteps.push(note);
              currentMeasureNotes.push(note);
            }
            continue;
          }

          const parsed = parseSinglePitchToken(token);
          if (!parsed) {
            errors.push({
              line: lineNum,
              token,
              message: `第 ${lineNum} 行无法识别 "${token}"（请用 1-7，高音 1+/(1)，低音 5-/[5]，延长用空格隔开的 -）`,
            });
            continue;
          }

          const note: ScoreNote = {
            stepIndex: playableSteps.length,
            midis: [parsed.midi],
            duration: parsed.duration,
            isRest: false,
            displayLabels: [formatJianpuPlain(midiToJianpu(parsed.midi))],
          };
          playableSteps.push(note);
          currentMeasureNotes.push(note);
        }
      }

      if (barIdx < rawBars.length - 1) {
        flushMeasure();
      }
    }

    flushMeasure();

    // Attach pending chord line to the measures created on this line
    if (pendingChordsForLine) {
      const addedCount = measures.length - lastMusicLineMeasureStartIdx;
      for (let i = 0; i < Math.min(addedCount, pendingChordsForLine.length); i++) {
        const ch = pendingChordsForLine[i];
        if (ch.length > 0) {
          measures[lastMusicLineMeasureStartIdx + i].chords = ch;
        }
      }
      pendingChordsForLine = null;
    }
  }

  if (measures.length === 1 && measures[0].notes.length > 8) {
    const allNotes = measures[0].notes;
    measures.length = 0;
    let bucket: ScoreNote[] = [];
    let beats = 0;
    for (const note of allNotes) {
      bucket.push(note);
      beats += note.duration;
      if (beats >= 4) {
        measures.push({ index: measures.length, notes: bucket });
        bucket = [];
        beats = 0;
      }
    }
    if (bucket.length > 0) {
      measures.push({ index: measures.length, notes: bucket });
    }
  }

  if (playableSteps.length === 0 && errors.length === 0) {
    errors.push({
      line: 1,
      token: '',
      message: '没有找到可弹奏的音符（请输入 1–7 简谱数字）',
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  // Mark highlight measures if `精简段落:` was configured
  const highlightSet = new Set(highlightSections);
  let highlightMeasureCount = 0;
  for (const m of measures) {
    const inH = highlightSet.size > 0 && Boolean(m.sectionGroup && highlightSet.has(m.sectionGroup));
    m.inHighlight = inH;
    if (inH) highlightMeasureCount += 1;
  }

  let minMidi = Infinity;
  let maxMidi = -Infinity;
  let usesAccidentals = false;
  let hasLyrics = false;

  for (const step of playableSteps) {
    if (step.lyric) hasLyrics = true;
    for (const m of step.midis) {
      if (m < minMidi) minMidi = m;
      if (m > maxMidi) maxMidi = m;
      if (isBlackKey(m)) usesAccidentals = true;
    }
  }

  const rhythmReport = computeRhythmReport(measures, bpm, timeSignature);

  // Populate exact beatOffset & visualBeats on every measure for proportional time-grid rendering
  for (const m of measures) {
    let cursor = 0;
    for (const n of m.notes) {
      n.beatOffset = cursor;
      n.visualBeats = Math.max(0.25, n.duration);
      cursor += n.duration;
    }
    m.totalBeats = Math.max(rhythmReport.expectedBeatsPerBar, cursor);
  }

  const song: Song = {
    id: options.id ?? `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    subtitle,
    artist,
    category,
    bpm,
    timeSignature,
    difficulty,
    tip,
    builtin: options.builtin ?? false,
    sourceKind: 'text',
    accompanimentStyle,
    highlightSections: highlightSections.length > 0 ? highlightSections : undefined,
    hasHighlightVersion: highlightMeasureCount > 0 && highlightMeasureCount < measures.length,
    hasLyrics,
    rawText: rawInput.trim(),
    measures,
    playableSteps,
    minMidi,
    maxMidi,
    usesAccidentals,
    rhythmReport,
  };

  return { ok: true, song, errors: [], warnings };
}

/**
 * Derives either the abridged "精简版" or full "完整版" view from the exact same master song,
 * cleanly re-indexing steps and rebasing MIDI timestamps if needed.
 */
export function getSongVersionView(song: Song, version: SongVersion): Song {
  if (version === 'full' || !song.hasHighlightVersion) {
    return song;
  }

  const selectedMeasures = song.measures.filter((m) => m.inHighlight);
  if (selectedMeasures.length === 0 || selectedMeasures.length === song.measures.length) {
    return song;
  }

  // Rebase exact MIDI timestamps cleanly, collapsing any skipped non-highlight section gaps!
  const hasExactMidi = selectedMeasures.some((m) =>
    m.notes.some((n) => typeof n.exactStartSec === 'number'),
  );

  // Build contiguous time segments from kept measures so skipped sections leave a clean 1.0s breath
  interface TimeSegment {
    origStart: number;
    origEnd: number;
    shiftOffset: number;
  }
  const segments: TimeSegment[] = [];
  if (hasExactMidi) {
    let cumulativeShift = 0;
    let prevOrigEnd: number | null = null;
    let prevBarIndex: number | null = null;
    for (const m of selectedMeasures) {
      const exactNotes = m.notes.filter((n) => typeof n.exactStartSec === 'number');
      if (exactNotes.length === 0) {
        // Keep empty continuation bars contiguous inside highlight windows without collapsing their sustain time!
        if (prevBarIndex !== null && m.index === prevBarIndex + 1) {
          prevBarIndex = m.index;
        }
        continue;
      }
      const barStart = exactNotes[0].exactStartSec!;
      const lastN = exactNotes[exactNotes.length - 1];
      const barEnd = lastN.exactStartSec! + (lastN.exactDurationSec ?? 0.5);

      if (prevOrigEnd === null) {
        cumulativeShift = barStart;
      } else if (prevBarIndex !== null && m.index > prevBarIndex + 1 && barStart - prevOrigEnd > 4.0) {
        // Only collapse non-contiguous skipped sections; never collapse real sustained notes inside a highlight!
        cumulativeShift += barStart - prevOrigEnd - 1.0;
      }

      const lastSeg = segments[segments.length - 1];
      if (lastSeg && Math.abs(lastSeg.shiftOffset - cumulativeShift) < 0.001) {
        lastSeg.origEnd = Math.max(lastSeg.origEnd, barEnd + 0.35);
      } else {
        segments.push({
          origStart: Math.max(0, barStart - 0.15),
          origEnd: barEnd + 0.35,
          shiftOffset: cumulativeShift,
        });
      }
      prevOrigEnd = barEnd;
      prevBarIndex = m.index;
    }
  }

  const mapExactTime = (origSec: number): number | null => {
    for (const seg of segments) {
      if (origSec >= seg.origStart && origSec <= seg.origEnd) {
        return Math.max(0, origSec - seg.shiftOffset);
      }
    }
    return null;
  };

  const playableSteps: ScoreNote[] = [];
  let minMidi = Infinity;
  let maxMidi = -Infinity;
  let usesAccidentals = false;

  const measures: ScoreMeasure[] = selectedMeasures.map((m, idx) => {
    const notes = m.notes.map((n) => {
      const mappedStart =
        typeof n.exactStartSec === 'number' ? mapExactTime(n.exactStartSec) : undefined;
      const cloned: ScoreNote = {
        ...n,
        midis: [...n.midis],
        displayLabels: [...n.displayLabels],
        ...(typeof mappedStart === 'number' ? { exactStartSec: mappedStart } : {}),
      };
      if (!cloned.isRest) {
        cloned.stepIndex = playableSteps.length;
        playableSteps.push(cloned);
        for (const midi of cloned.midis) {
          if (midi < minMidi) minMidi = midi;
          if (midi > maxMidi) maxMidi = midi;
          if (isBlackKey(midi)) usesAccidentals = true;
        }
      }
      return cloned;
    });
    return {
      ...m,
      index: idx,
      notes,
    };
  });

  const midiAccompaniment = song.midiAccompaniment
    ? song.midiAccompaniment
        .map((ev) => {
          const mapped = mapExactTime(ev.startSec);
          return mapped === null ? null : { ...ev, startSec: mapped };
        })
        .filter((ev): ev is NonNullable<typeof ev> => ev !== null)
    : undefined;

  const lastPlayable = playableSteps[playableSteps.length - 1];
  const exactTotalSec =
    hasExactMidi && lastPlayable && typeof lastPlayable.exactStartSec === 'number'
      ? lastPlayable.exactStartSec + (lastPlayable.exactDurationSec ?? 0.8)
      : undefined;

  return {
    ...song,
    measures,
    playableSteps,
    midiAccompaniment,
    minMidi: Number.isFinite(minMidi) ? minMidi : song.minMidi,
    maxMidi: Number.isFinite(maxMidi) ? maxMidi : song.maxMidi,
    usesAccidentals,
    rhythmReport: hasExactMidi
      ? {
          expectedBeatsPerBar: parseTimeSignatureBeats(song.timeSignature),
          offBeatMeasures: [],
          rhythmQuality: 'exact',
          totalDurationSec: exactTotalSec ?? song.rhythmReport?.totalDurationSec ?? 0,
        }
      : computeRhythmReport(measures, song.bpm, song.timeSignature),
  };
}

function formatDurationToken(base: string, duration: number): string {
  if (Math.abs(duration - 0.25) < 0.005) return `${base}//`;
  if (Math.abs(duration - 0.375) < 0.005) return `${base}//.`;
  if (Math.abs(duration - 0.5) < 0.005) return `${base}/`;
  if (Math.abs(duration - 0.75) < 0.005) return `${base}/.`;
  if (Math.abs(duration - 1) < 0.005) return base;
  if (Math.abs(duration - 1.5) < 0.005) return `${base}.`;
  if (duration >= 2 && Number.isInteger(duration)) {
    return `${base}${' -'.repeat(duration - 1)}`;
  }
  return `${base}*${Number(duration.toFixed(2))}`;
}

export function exportSongToText(song: Song): string {
  const lines: string[] = [
    `标题: ${song.title}`,
    ...(song.artist ? [`作者: ${song.artist}`] : []),
    ...(song.subtitle ? [`副标题: ${song.subtitle}`] : []),
    `分类: ${song.category}`,
    `速度: ${song.bpm}`,
    `拍号: ${song.timeSignature}`,
    ...(song.highlightSections?.length
      ? [`精简段落: ${song.highlightSections.join(', ')}`]
      : []),
    ...(song.tip ? [`说明: ${song.tip}`] : []),
    '',
  ];

  const barEntries = song.measures.map((m) => {
    const body = m.notes
      .map((n) => {
        if (n.isRest) {
          return formatDurationToken('0', n.duration);
        }
        const base =
          n.midis.length > 1 ? `{${n.displayLabels.join(' ')}}` : n.displayLabels[0];
        return formatDurationToken(base, n.duration);
      })
      .join(' ');
    const chords = m.chords?.length ? m.chords.join(' ') : '';
    const lyrics = m.notes
      .filter((n) => !n.isRest)
      .map((n) => n.lyric ?? '_')
      .join(' ');
    return { section: m.section, body, chords, lyrics, hasLyric: m.notes.some((n) => Boolean(n.lyric)) };
  });

  let row: typeof barEntries = [];
  const flushRow = () => {
    if (row.length === 0) return;
    if (row.some((r) => r.chords)) {
      lines.push(`和弦: ${row.map((r) => r.chords || '-').join(' | ')}`);
    }
    lines.push(row.map((r) => r.body).join(' | '));
    if (row.some((r) => r.hasLyric)) {
      lines.push(`词: ${row.map((r) => r.lyrics).join(' | ')}`);
    }
    row = [];
  };

  for (const bar of barEntries) {
    if (bar.section) {
      flushRow();
      lines.push(`[${bar.section}]`);
    }
    row.push(bar);
    if (row.length === 4) {
      flushRow();
    }
  }
  flushRow();

  return lines.join('\n');
}

export function exportSongToJson(song: Song): string {
  return JSON.stringify(
    {
      title: song.title,
      subtitle: song.subtitle,
      bpm: song.bpm,
      difficulty: song.difficulty,
      tip: song.tip,
      score: exportSongToText(song),
    },
    null,
    2,
  );
}
