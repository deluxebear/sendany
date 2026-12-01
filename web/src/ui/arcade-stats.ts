import { isEn, t } from './i18n';

const STORAGE_ARCADE_STATS_KEY = 'sendany_arcade_stats';

export type SpeedGrade = 'IDLE' | 'C' | 'B' | 'A' | 'S' | 'SSS';

export interface SpeedGradeInfo {
  grade: SpeedGrade;
  label: string;
  colorKind: 'muted' | 'sky' | 'mint' | 'amber' | 'accent';
}

export interface ArcadeStatsSnapshot {
  level: number;
  xp: number;
  xpToNext: number;
  score: number;
  combo: number;
  missionsCompleted: number;
  totalBytesDelivered: number;
  rankTitle: string;
}

export interface MissionReward {
  earnedXp: number;
  earnedScore: number;
  combo: number;
  leveledUp: boolean;
  newLevel: number;
  grade: SpeedGrade;
}

interface PersistedStats {
  level: number;
  xp: number;
  score: number;
  missionsCompleted: number;
  totalBytesDelivered: number;
}

const MB = 1024 * 1024;

export function getSpeedGrade(speedBps: number): SpeedGradeInfo {
  if (!Number.isFinite(speedBps) || speedBps <= 0) {
    return { grade: 'IDLE', label: t('待命', 'IDLE'), colorKind: 'muted' };
  }
  if (speedBps < 2 * MB) {
    return { grade: 'C', label: t('巡航', 'CRUISE'), colorKind: 'sky' };
  }
  if (speedBps < 10 * MB) {
    return { grade: 'B', label: t('冲刺', 'BOOST'), colorKind: 'mint' };
  }
  if (speedBps < 30 * MB) {
    return { grade: 'A', label: t('涡轮', 'TURBO'), colorKind: 'amber' };
  }
  if (speedBps < 60 * MB) {
    return { grade: 'S', label: t('音速', 'SONIC'), colorKind: 'accent' };
  }
  return { grade: 'SSS', label: t('光速', 'LIGHT'), colorKind: 'accent' };
}

export function getXpToNextLevel(level: number): number {
  return 120 + Math.max(0, level - 1) * 80;
}

export function getRankTitle(level: number): string {
  if (isEn()) {
    if (level >= 15) return 'Light Legend';
    if (level >= 10) return 'Warp Commander';
    if (level >= 6) return 'Sonic Runner';
    if (level >= 3) return 'Orbit Rider';
    return 'Rookie Courier';
  }
  if (level >= 15) return '光速传奇';
  if (level >= 10) return '跃迁指挥官';
  if (level >= 6) return '音速快递官';
  if (level >= 3) return '星轨骑手';
  return '见习信使';
}

export class ArcadeStatsManager {
  private level = 1;
  private xp = 0;
  private score = 0;
  private combo = 0;
  private missionsCompleted = 0;
  private totalBytesDelivered = 0;

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = globalThis.localStorage ?? null) {
    this.load();
  }

  getSnapshot(): ArcadeStatsSnapshot {
    return {
      level: this.level,
      xp: this.xp,
      xpToNext: getXpToNextLevel(this.level),
      score: this.score,
      combo: this.combo,
      missionsCompleted: this.missionsCompleted,
      totalBytesDelivered: this.totalBytesDelivered,
      rankTitle: getRankTitle(this.level),
    };
  }

  recordMissionComplete(bytes: number, peakBps: number): MissionReward {
    const safeBytes = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
    const { grade } = getSpeedGrade(peakBps);

    this.combo += 1;
    this.missionsCompleted += 1;
    this.totalBytesDelivered += safeBytes;

    const baseXp = Math.max(15, Math.min(800, Math.round((safeBytes / MB) * 4) + 25));
    const comboMultiplier = 1 + Math.min(this.combo - 1, 9) * 0.25;
    const earnedScore = Math.round(baseXp * 10 * comboMultiplier);

    this.score += earnedScore;
    this.xp += earnedXpWithBonus(baseXp, grade);

    const earnedXp = earnedXpWithBonus(baseXp, grade);
    const prevLevel = this.level;

    while (this.xp >= getXpToNextLevel(this.level)) {
      this.xp -= getXpToNextLevel(this.level);
      this.level += 1;
    }

    this.save();

    return {
      earnedXp,
      earnedScore,
      combo: this.combo,
      leveledUp: this.level > prevLevel,
      newLevel: this.level,
      grade,
    };
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_ARCADE_STATS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedStats>;
      if (typeof parsed.level === 'number' && parsed.level >= 1) this.level = Math.floor(parsed.level);
      if (typeof parsed.xp === 'number' && parsed.xp >= 0) this.xp = Math.floor(parsed.xp);
      if (typeof parsed.score === 'number' && parsed.score >= 0) this.score = Math.floor(parsed.score);
      if (typeof parsed.missionsCompleted === 'number' && parsed.missionsCompleted >= 0) {
        this.missionsCompleted = Math.floor(parsed.missionsCompleted);
      }
      if (typeof parsed.totalBytesDelivered === 'number' && parsed.totalBytesDelivered >= 0) {
        this.totalBytesDelivered = Math.floor(parsed.totalBytesDelivered);
      }
    } catch {
      // ignore corrupted storage
    }
  }

  private save(): void {
    if (!this.storage) return;
    try {
      const payload: PersistedStats = {
        level: this.level,
        xp: this.xp,
        score: this.score,
        missionsCompleted: this.missionsCompleted,
        totalBytesDelivered: this.totalBytesDelivered,
      };
      this.storage.setItem(STORAGE_ARCADE_STATS_KEY, JSON.stringify(payload));
    } catch {
      // ignore quota/private mode errors
    }
  }
}

function earnedXpWithBonus(baseXp: number, grade: SpeedGrade): number {
  const gradeBonus = grade === 'SSS' ? 1.3 : grade === 'S' ? 1.2 : grade === 'A' ? 1.1 : 1;
  return Math.round(baseXp * gradeBonus);
}
