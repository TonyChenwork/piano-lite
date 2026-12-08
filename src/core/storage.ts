import { parseScoreText, type Song, type SongVersion } from './scoreParser';

export type PlayMode = 'casual' | 'guided' | 'free';
export type LabelMode = 'jianpu' | 'note' | 'minimal';
export type ScoreStyle = 'compact' | 'timeline';
export type KeyboardLayout = 'standard' | 'simple7';

export interface UserPreferences {
  prefsVersion?: number;
  playMode: PlayMode;
  songVersion: SongVersion;
  scoreStyle: ScoreStyle;
  keyboardLayout: KeyboardLayout;
  labelMode: LabelMode;
  dimUnusedBlackKeys: boolean;
  showPcHints: boolean;
  sustainEnabled: boolean;
  accompanimentEnabled: boolean;
  metronomeEnabled: boolean;
  tempoMultiplier: number;
  selectedSongId: string;
  /** Per-song calibrated 1× BPM overrides saved via Tap Tempo or fine-tuning */
  bpmOverrides: Record<string, number>;
}

const PREFS_KEY = 'pianolite:prefs:v1';
const CURRENT_PREFS_VERSION = 8;
const CUSTOM_SONGS_KEY = 'pianolite:custom-songs:v1';

interface StoredSongRecord {
  id: string;
  sourceKind?: 'text' | 'midi';
  rawText: string;
  title: string;
  subtitle?: string;
  bpm: number;
  timeSignature?: string;
  difficulty: Song['difficulty'];
  tip?: string;
  /** Serialized song data for exact-timestamp MIDI imports */
  midiSnapshot?: Omit<Song, 'rawText'>;
}

export const DEFAULT_PREFS: UserPreferences = {
  prefsVersion: CURRENT_PREFS_VERSION,
  playMode: 'casual',
  songVersion: 'highlight',
  scoreStyle: 'timeline',
  keyboardLayout: 'simple7',
  labelMode: 'jianpu',
  dimUnusedBlackKeys: true,
  showPcHints: true,
  sustainEnabled: true,
  accompanimentEnabled: true,
  metronomeEnabled: false,
  tempoMultiplier: 1,
  selectedSongId: 'ode-to-joy',
  bpmOverrides: {},
};

export function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS, bpmOverrides: {} };
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    const merged: UserPreferences = {
      ...DEFAULT_PREFS,
      ...parsed,
      bpmOverrides: {
        ...DEFAULT_PREFS.bpmOverrides,
        ...(parsed.bpmOverrides ?? {}),
      },
    };
    const prevVersion = parsed.prefsVersion ?? 1;
    if (prevVersion < 2) {
      merged.scoreStyle = 'timeline';
    }
    if (prevVersion < 3) {
      merged.sustainEnabled = true;
    }
    if (prevVersion < 4) {
      merged.keyboardLayout = 'simple7';
    }
    if (prevVersion < 5) {
      merged.playMode = 'casual';
    }
    if (prevVersion < 8) {
      merged.scoreStyle = 'timeline';
    }
    if (merged.scoreStyle !== 'timeline' && merged.scoreStyle !== 'compact') {
      merged.scoreStyle = 'timeline';
    }
    merged.prefsVersion = CURRENT_PREFS_VERSION;
    return merged;
  } catch {
    return { ...DEFAULT_PREFS, bpmOverrides: {} };
  }
}

export function savePreferences(prefs: UserPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function loadCustomSongs(): Song[] {
  try {
    const raw = localStorage.getItem(CUSTOM_SONGS_KEY);
    if (!raw) return [];
    const records = JSON.parse(raw) as StoredSongRecord[];
    if (!Array.isArray(records)) return [];

    const songs: Song[] = [];
    for (const rec of records) {
      if (!rec) continue;
      if (rec.sourceKind === 'midi' && rec.midiSnapshot && Array.isArray(rec.midiSnapshot.measures)) {
        // Rehydrate exact-timestamp MIDI song losslessly
        const playableSteps = rec.midiSnapshot.measures.flatMap((m) =>
          m.notes.filter((n) => !n.isRest),
        );
        songs.push({
          ...rec.midiSnapshot,
          rawText: rec.rawText ?? '',
          playableSteps,
          sourceKind: 'midi',
          builtin: false,
        });
        continue;
      }
      if (typeof rec.rawText !== 'string') continue;
      const res = parseScoreText(rec.rawText, {
        id: rec.id,
        fallbackTitle: rec.title,
        fallbackSubtitle: rec.subtitle,
        fallbackBpm: rec.bpm,
        fallbackDifficulty: rec.difficulty ?? '自定义',
        fallbackTip: rec.tip,
        builtin: false,
      });
      if (res.ok && res.song) {
        songs.push(res.song);
      }
    }
    return songs;
  } catch {
    return [];
  }
}

export function saveCustomSongs(songs: Song[]): void {
  try {
    const records: StoredSongRecord[] = songs
      .filter((s) => !s.builtin)
      .map((s) => {
        if (s.sourceKind === 'midi') {
          const { rawText, ...rest } = s;
          return {
            id: s.id,
            sourceKind: 'midi',
            rawText,
            title: s.title,
            subtitle: s.subtitle,
            bpm: s.bpm,
            timeSignature: s.timeSignature,
            difficulty: s.difficulty,
            tip: s.tip,
            midiSnapshot: rest,
          };
        }
        return {
          id: s.id,
          sourceKind: 'text',
          rawText: s.rawText,
          title: s.title,
          subtitle: s.subtitle,
          bpm: s.bpm,
          timeSignature: s.timeSignature,
          difficulty: s.difficulty,
          tip: s.tip,
        };
      });
    localStorage.setItem(CUSTOM_SONGS_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors
  }
}
