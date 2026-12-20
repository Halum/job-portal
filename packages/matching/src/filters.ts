import type { ResolvedCriteria } from './criteria';
import { distanceKm, type PlaceTable } from './places';

export interface MatchableJob {
  id: string;
  title: string;
  company: string | null;
  location: string | null;
  /** The Source's own payload, searched by the prerank. */
  raw: unknown;
  /** When the posting appeared, newest wins a prerank tie. */
  recency: Date;
}

/** The reasons a Job does not become a candidate of a Target, in the order Matching checks them. */
export const DROP_REASONS = [
  'already_applied',
  'exclusion_word',
  'blocked_company',
  'remote_not_allowed',
  'too_far',
  'no_keyword_match',
  'below_top_n',
] as const;

/** Why a Job did not become a candidate of a Target: the first check that dropped it, with what it found. */
export type Drop =
  | { reason: 'already_applied'; detail: null }
  | { reason: 'exclusion_word'; detail: { word: string } }
  | { reason: 'blocked_company'; detail: { entry: string } }
  | { reason: 'remote_not_allowed'; detail: null }
  | { reason: 'too_far'; detail: { distanceKm: number; nearest: string } }
  | { reason: 'no_keyword_match'; detail: null }
  | { reason: 'below_top_n'; detail: { prerankScore: number; cutoffScore: number; topN: number } };

export type FilterOutcome =
  | {
      pass: true;
      /** True when the place could not be resolved: the job passes but the user should look at it. */
      unknownLocation: boolean;
    }
  | { pass: false; drop: Drop };

// A remote marker stands alone: at the start or after a separator or bracket, and before the end,
// a separator or bracket ("Berlin (Remote)", "Engineer - Remote", "Remote, Germany"), or as "fully
// remote" or "remote-first". "Remote Sensing Engineer" and "not remote" are therefore not remote.
const REMOTE_WORD =
  /(?:^|[([)\-\u2013\u2014|,/:]\s*|\b(?:fully|full|100%)\s+)remote(?=\s*(?:$|[)\]\-\u2013\u2014|,/:]))|\bremote[\s-]first\b/i;
const HOME_OFFICE =
  /(?<!\b(?:kein|keine|ohne|no|not)\s)\b(?:home[\s-]?office|mobiles?\s+arbeiten)\b/i;

const field = (raw: unknown, key: string): unknown =>
  typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[key] : undefined;

/** Remote from the place, the work type fields the sources give (isRemote, workplaceType) or the title. */
function isRemote(job: MatchableJob): boolean {
  if (field(job.raw, 'isRemote') === true) return true;
  const type = field(job.raw, 'workplaceType');
  if (typeof type === 'string' && type.trim().toLowerCase() === 'remote') return true;
  return [job.title, job.location ?? ''].some((s) => REMOTE_WORD.test(s) || HOME_OFFICE.test(s));
}

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Whole-word match, case-insensitive; letters and digits (any script) count as part of a word. */
function has(haystack: string, needle: string): boolean {
  const text = haystack.toLowerCase();
  const word = needle.trim().toLowerCase();
  if (word === '') return false;
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) {
    if (!isWordChar(text[i - 1]) && !isWordChar(text[i + word.length])) return true;
  }
  return false;
}

/**
 * The hard filters of one Target, before anything else: exclusion words, blocked companies, remote
 * preference, and location with radius. Salary floor waits for a Source that reports salary.
 */
export function hardFilter(
  job: MatchableJob,
  c: ResolvedCriteria,
  places: PlaceTable,
): FilterOutcome {
  const text = [job.title, job.company, job.location].filter((s) => s !== null).join(' ');
  const word = c.exclusionWords.find((w) => has(text, w));
  if (word !== undefined)
    return { pass: false, drop: { reason: 'exclusion_word', detail: { word } } };
  const company = job.company ?? '';
  const entry = c.blockedCompanies.find((b) => has(company, b));
  if (entry !== undefined)
    return { pass: false, drop: { reason: 'blocked_company', detail: { entry } } };

  if (isRemote(job)) {
    // A remote posting has no place to measure: it passes unless remote work is refused.
    return c.remoteAllowed === false
      ? { pass: false, drop: { reason: 'remote_not_allowed', detail: null } }
      : { pass: true, unknownLocation: false };
  }

  const wanted = c.locations ?? [];
  if (wanted.length === 0 || c.radiusKm === null) return { pass: true, unknownLocation: false };
  const targets = wanted.flatMap((w) => {
    const p = places.resolve(w);
    return p === null ? [] : [{ wanted: w, place: p }];
  });
  const at = job.location === null ? null : places.resolve(job.location);
  if (targets.length === 0 || at === null) return { pass: true, unknownLocation: true };
  const radius = c.radiusKm;
  if (targets.some((t) => t.place.key === at.key || distanceKm(t.place, at) <= radius))
    return { pass: true, unknownLocation: false };
  const [nearest] = targets
    .map((t) => ({ wanted: t.wanted, km: distanceKm(t.place, at) }))
    .sort((a, b) => a.km - b.km);
  if (!nearest) throw new Error('too_far without a Target location');
  return {
    pass: false,
    drop: {
      reason: 'too_far',
      detail: { distanceKm: Math.round(nearest.km), nearest: nearest.wanted },
    },
  };
}

const flatten = (v: unknown, out: string[]): string[] => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => flatten(x, out));
  else if (typeof v === 'object' && v !== null) Object.values(v).forEach((x) => flatten(x, out));
  return out;
};

/**
 * Keyword score: a keyword in the title counts 3, one anywhere else in the posting counts 1, each
 * keyword once.
 */
export function prerankScore(job: MatchableJob, keywords: string[]): number {
  const title = job.title.toLowerCase();
  let rest: string | undefined;
  let score = 0;
  for (const k of new Set(keywords.map((w) => w.trim().toLowerCase()).filter((w) => w !== ''))) {
    if (title.includes(k)) score += 3;
    else {
      rest ??= flatten(job.raw, []).join(' ').toLowerCase();
      if (rest.includes(k)) score += 1;
    }
  }
  return score;
}

/**
 * The top `topN` by score, newest first on a tie. With keywords a score of 0 never passes; without
 * keywords every job ties at 0 and the newest topN pass.
 */
export function prerank<T extends { job: MatchableJob; score: number }>(
  scored: T[],
  topN: number,
  hasKeywords: boolean,
): T[] {
  return scored
    .filter((s) => !hasKeywords || s.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.job.recency.getTime() - a.job.recency.getTime() ||
        a.job.id.localeCompare(b.job.id),
    )
    .slice(0, topN);
}

/** One Job that passed a Target's hard filters, with its prerank score. */
export interface Passed {
  job: MatchableJob;
  unknownLocation: boolean;
  score: number;
}

/**
 * Hard filters then prerank of one Target over the given Jobs: the candidates, and every other Job
 * with the first check that dropped it. The top N cut is within these Jobs only (a run's new Jobs, or
 * every stored Job on a rematch); cutoffScore is the prerank score of the last Job kept.
 */
export function matchTarget(
  jobs: MatchableJob[],
  c: ResolvedCriteria,
  places: PlaceTable,
  topN: number,
): { passed: Passed[]; dropped: { job: MatchableJob; drop: Drop }[] } {
  const keywords = c.keywords ?? [];
  const dropped: { job: MatchableJob; drop: Drop }[] = [];
  const scored: Passed[] = [];
  for (const job of jobs) {
    const outcome = hardFilter(job, c, places);
    if (outcome.pass)
      scored.push({
        job,
        unknownLocation: outcome.unknownLocation,
        score: prerankScore(job, keywords),
      });
    else dropped.push({ job, drop: outcome.drop });
  }
  const passed = prerank(scored, topN, keywords.length > 0);
  const kept = new Set(passed.map((p) => p.job.id));
  // A Job is cut below the top N only when N were kept, so the last one kept always exists then.
  const cutoffScore = passed.at(-1)?.score ?? 0;
  for (const s of scored) {
    if (kept.has(s.job.id)) continue;
    dropped.push({
      job: s.job,
      drop:
        keywords.length > 0 && s.score === 0
          ? { reason: 'no_keyword_match', detail: null }
          : { reason: 'below_top_n', detail: { prerankScore: s.score, cutoffScore, topN } },
    });
  }
  return { passed, dropped };
}
