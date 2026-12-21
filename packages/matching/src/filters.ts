import type { ResolvedCriteria } from './criteria';
import type { JobFacts } from './job-facts';
import { distanceKm, type PlaceTable } from './places';
import { judgeLanguage, scoreFacts, type LanguageRequirement, type RoleFamily } from './scoring';

export interface MatchableJob {
  id: string;
  title: string;
  company: string | null;
  location: string | null;
  /** The Source's own payload; its description is what the classification reads. */
  raw: unknown;
  /** When the posting appeared, for oldest first. */
  recency: Date;
}

/** The reasons a Job does not become a candidate of a Target, in the order Matching checks them. */
export const DROP_REASONS = [
  'already_applied',
  'exclusion_word',
  'blocked_company',
  'remote_not_allowed',
  'too_far',
  'awaiting_facts',
  'not_in_germany',
  'employment_type',
  'role_family',
  'language',
] as const;

/** Why a Job did not become a candidate of a Target: the first check that dropped it, with what it found. */
export type Drop =
  | { reason: 'already_applied'; detail: null }
  | { reason: 'exclusion_word'; detail: { word: string } }
  | { reason: 'blocked_company'; detail: { entry: string } }
  | { reason: 'remote_not_allowed'; detail: null }
  | { reason: 'too_far'; detail: { distanceKm: number; nearest: string } }
  | { reason: 'awaiting_facts'; detail: null }
  | { reason: 'not_in_germany'; detail: null }
  | { reason: 'employment_type'; detail: { employmentType: JobFacts['employmentType'] } }
  | {
      reason: 'role_family';
      detail: { primaryFamily: RoleFamily; secondaryFamilies: RoleFamily[] };
    }
  | { reason: 'language'; detail: { unmet: string[] } };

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

/** German at an unnamed level (read as B2) when a German posting names no German requirement. */
const IMPLIED_GERMAN: LanguageRequirement = {
  language: 'de',
  required: 'required',
  level: null,
  phrase: null,
};

/**
 * The checks on a classified Job's facts, after the hard filters: not in Germany, employment type (unknown
 * passes), role family (the primary or a secondary in the list), then language (a Target with no language
 * ability is not checked). null when the Job passes.
 */
export function factCheck(f: JobFacts, c: ResolvedCriteria): Drop | null {
  if (f.inGermany === 'no') return { reason: 'not_in_germany', detail: null };
  if (
    f.employmentType !== 'unknown' &&
    !(c.employmentTypes as readonly string[]).includes(f.employmentType)
  )
    return { reason: 'employment_type', detail: { employmentType: f.employmentType } };
  if (![f.primaryFamily, ...f.secondaryFamilies].some((x) => c.roleFamilies.includes(x)))
    return {
      reason: 'role_family',
      detail: { primaryFamily: f.primaryFamily, secondaryFamilies: f.secondaryFamilies },
    };
  const { met, unmet } = judgeLanguage(
    c.languageAbility,
    f.germanImplied ? [...f.languages, IMPLIED_GERMAN] : f.languages,
  );
  if (met === false) return { reason: 'language', detail: { unmet } };
  return null;
}

/** One Job that became a candidate of a Target, with the facts it was judged on and its fit score. */
export interface Passed {
  job: MatchableJob;
  unknownLocation: boolean;
  facts: JobFacts;
  score: number;
}

/**
 * The hard filters, then the fact checks, of one Target over the given Jobs: the candidates with their fit
 * scores, and every other Job with the first check that dropped it. A Job past the hard filters without facts
 * (not classified yet) is awaiting_facts.
 */
export function matchTarget(
  jobs: MatchableJob[],
  c: ResolvedCriteria,
  places: PlaceTable,
  facts: ReadonlyMap<string, JobFacts>,
): { passed: Passed[]; dropped: { job: MatchableJob; drop: Drop }[] } {
  const passed: Passed[] = [];
  const dropped: { job: MatchableJob; drop: Drop }[] = [];
  for (const job of jobs) {
    const outcome = hardFilter(job, c, places);
    if (!outcome.pass) {
      dropped.push({ job, drop: outcome.drop });
      continue;
    }
    const f = facts.get(job.id);
    if (!f) {
      dropped.push({ job, drop: { reason: 'awaiting_facts', detail: null } });
      continue;
    }
    const drop = factCheck(f, c);
    if (drop) dropped.push({ job, drop });
    else
      passed.push({
        job,
        unknownLocation: outcome.unknownLocation,
        facts: f,
        score: scoreFacts(f, c),
      });
  }
  return { passed, dropped };
}
