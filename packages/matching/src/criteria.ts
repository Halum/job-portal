import { z } from 'zod';
import { EMPLOYMENT_TYPES, ROLE_FAMILIES, SENIORITIES, type RoleFamily } from './scoring';
import { parseSearchUrl } from './search-url';

export const MAX_WORDS = 50;
export const MAX_WORD_LENGTH = 100;
const words = z.array(z.string().trim().min(1).max(MAX_WORD_LENGTH)).max(MAX_WORDS).nullable();

export const MAX_SEARCH_URLS = 20;
export const MAX_SEARCH_URL_LENGTH = 2000;
const searchUrls = z
  .array(
    z
      .string()
      .trim()
      .max(MAX_SEARCH_URL_LENGTH)
      .superRefine((value, ctx) => {
        const parsed = parseSearchUrl(value);
        if ('error' in parsed) ctx.addIssue({ code: 'custom', message: parsed.error });
      }),
  )
  .max(MAX_SEARCH_URLS)
  .nullable();

/** A list of distinct values from one closed list, at most as long as that list; null inherits. */
const closedList = <T extends string>(values: readonly T[], item: z.ZodType<T>) =>
  z
    .array(item)
    .max(values.length)
    .refine((list) => new Set(list).size === list.length, { error: 'Values must be distinct' })
    .nullable();

/** What a Target can list: every closed value except unknown, which only a Job's facts can carry. */
export const TARGET_EMPLOYMENT_TYPES = EMPLOYMENT_TYPES.filter((t) => t !== 'unknown');
export const TARGET_SENIORITIES = SENIORITIES.filter((s) => s !== 'unknown');
export type TargetEmploymentType = (typeof TARGET_EMPLOYMENT_TYPES)[number];
export type TargetSeniority = (typeof TARGET_SENIORITIES)[number];

/**
 * The search criteria of Global defaults and of every Target. Every field is nullable: null means
 * unset (a Target inherits the Global default), never a falsy check, so 0 and false are real values.
 */
export const criteriaSchema = z.object({
  keywords: words,
  exclusionWords: words,
  blockedCompanies: words,
  /** Places (city names or postcodes) jobs should be near. */
  locations: words,
  /** Saved Bundesagentur search URLs, fetched as they are (only the allowed parameters are kept). */
  bundesagenturSearches: searchUrls,
  /** Kilometres around each location; 0 means the same city only. */
  radiusKm: z.number().int().min(0).max(500).nullable(),
  /** False drops remote postings, true lets them past the location check, null does not care. */
  remoteAllowed: z.boolean().nullable(),
  /** 0 means no floor. */
  salaryFloor: z.number().int().min(0).max(10_000_000).nullable(),
  /** Used by AI scoring; 0 lets everything through. */
  alertThreshold: z.number().int().min(0).max(100).nullable(),
  /** What the user can speak, for the AI fit score, for example "de:A2". */
  languageAbility: words,
  /** Role families the Target wants; unset means every family except other. */
  roleFamilies: closedList(ROLE_FAMILIES, z.enum(ROLE_FAMILIES)),
  /** Employment types the Target wants; unset means every type except talent_pool and gig. */
  employmentTypes: closedList(
    TARGET_EMPLOYMENT_TYPES,
    z.enum(EMPLOYMENT_TYPES).exclude(['unknown']),
  ),
  /** Seniorities the Target prefers; unset means every level fits. */
  seniorities: closedList(TARGET_SENIORITIES, z.enum(SENIORITIES).exclude(['unknown'])),
  /** Integer from 1 to 200. */
  prerankTopN: z.number().int().min(1).max(200).nullable(),
  /**
   * Days without a status change before an application goes Gone cold; null disables the check. A Global
   * default only: the Tracker's check reads it from the defaults, and upsertTarget refuses it on a Target.
   */
  goneColdDays: z.number().int().min(1).nullable(),
});

export type Criteria = z.infer<typeof criteriaSchema>;

/** A partial update: a missing key keeps the stored value, null clears it back to unset. */
export const criteriaPatchSchema = criteriaSchema.partial();
export type CriteriaPatch = z.infer<typeof criteriaPatchSchema>;

export const emptyCriteria = (): Criteria => ({
  keywords: null,
  exclusionWords: null,
  blockedCompanies: null,
  locations: null,
  radiusKm: null,
  bundesagenturSearches: null,
  remoteAllowed: null,
  salaryFloor: null,
  alertThreshold: null,
  languageAbility: null,
  roleFamilies: null,
  employmentTypes: null,
  seniorities: null,
  prerankTopN: null,
  goneColdDays: null,
});

export function applyPatch(base: Criteria, patch: CriteriaPatch): Criteria {
  const next: Criteria = { ...base };
  for (const key of Object.keys(patch) as (keyof Criteria)[]) {
    const value = patch[key];
    if (value !== undefined) Object.assign(next, { [key]: value });
  }
  return criteriaSchema.parse(next);
}

const union = (a: string[] | null, b: string[] | null): string[] => {
  const seen = new Map<string, string>();
  for (const w of [...(a ?? []), ...(b ?? [])]) {
    const key = w.trim().toLowerCase();
    if (!seen.has(key)) seen.set(key, w);
  }
  return [...seen.values()];
};

/** Criteria after resolution: exclusions and the closed lists are always lists, everything else may still be null. */
export type ResolvedCriteria = Omit<
  Criteria,
  | 'exclusionWords'
  | 'blockedCompanies'
  | 'goneColdDays'
  | 'roleFamilies'
  | 'employmentTypes'
  | 'seniorities'
> & {
  exclusionWords: string[];
  blockedCompanies: string[];
  roleFamilies: RoleFamily[];
  employmentTypes: TargetEmploymentType[];
  seniorities: TargetSeniority[];
};

/** Unset lists after inheritance (spec #53, decision 16). */
const UNSET_ROLE_FAMILIES = ROLE_FAMILIES.filter((f) => f !== 'other');
const UNSET_EMPLOYMENT_TYPES = TARGET_EMPLOYMENT_TYPES.filter(
  (t) => t !== 'talent_pool' && t !== 'gig',
);

/**
 * Criteria resolution: a Target field that is set (not null) replaces the Global default, an unset
 * one falls back to it; exclusion words and blocked companies are the union of both. Role families,
 * employment types and seniorities left unset on both get their unset lists.
 */
export function resolveCriteria(globals: Criteria, target: Criteria): ResolvedCriteria {
  const pick = <K extends keyof Criteria>(key: K): Criteria[K] =>
    target[key] !== null ? target[key] : globals[key];
  return {
    keywords: pick('keywords'),
    locations: pick('locations'),
    radiusKm: pick('radiusKm'),
    bundesagenturSearches: pick('bundesagenturSearches'),
    remoteAllowed: pick('remoteAllowed'),
    salaryFloor: pick('salaryFloor'),
    alertThreshold: pick('alertThreshold'),
    languageAbility: pick('languageAbility'),
    prerankTopN: pick('prerankTopN'),
    roleFamilies: pick('roleFamilies') ?? [...UNSET_ROLE_FAMILIES],
    employmentTypes: pick('employmentTypes') ?? [...UNSET_EMPLOYMENT_TYPES],
    seniorities: pick('seniorities') ?? [...TARGET_SENIORITIES],
    exclusionWords: union(globals.exclusionWords, target.exclusionWords),
    blockedCompanies: union(globals.blockedCompanies, target.blockedCompanies),
  };
}
