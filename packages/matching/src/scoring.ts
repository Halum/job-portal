import { z } from 'zod';
import type { ResolvedCriteria } from './criteria';
import type { JobFacts } from './job-facts';

export const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
export type Cefr = (typeof CEFR)[number];

/** A required language with no level named is read as this level, and so is German implied by a German posting. */
const UNNAMED_LEVEL: Cefr = 'B2';
/** The posting description given to the model, in characters: a whole description fits in normal cases. */
export const MAX_POSTING_CHARS = 12_000;

export const SENIORITIES = [
  'intern',
  'working_student',
  'junior',
  'mid',
  'senior',
  'lead',
  'unknown',
] as const;
export const EMPLOYMENT_TYPES = [
  'full_time',
  'part_time',
  'working_student',
  'internship',
  'contract',
  'gig',
  'talent_pool',
  'unknown',
] as const;
/** The fixed role families a Job is classified into and a Target lists; other means no software engineering core. */
export const ROLE_FAMILIES = [
  'backend',
  'fullstack',
  'frontend',
  'mobile',
  'devops_platform',
  'data_engineering',
  'ai_ml',
  'business_automation',
  'solutions_engineering',
  'test_qa',
  'industrial_controls',
  'embedded',
  'robotics',
  'security',
  'other',
] as const;
export type RoleFamily = (typeof ROLE_FAMILIES)[number];
export const WORK_MODES = ['remote', 'hybrid', 'onsite', 'unknown'] as const;
export const IN_GERMANY = ['yes', 'no', 'unknown'] as const;

/**
 * The fit score is computed in code from the Job facts and the Target (ADR agent 0034). The maximum is 100.
 * Employment type, years required and languages are not scored: a mismatch there is a Drop, not a lower score.
 */
export const WEIGHTS = {
  /** primary: the Job's primary family is in the Target list; secondary: only a secondary one is. */
  role: { primary: 50, secondary: 30 },
  inGermany: { yes: 25, unknown: 10, no: 0 },
  /** Added when the work mode fits the Target's remote setting. */
  workModeFits: 10,
  /** listed: the Job's seniority is in the Target list (every level when unset); unknown: the posting does not say. */
  seniority: { listed: 15, unknown: 8, other: 0 },
} as const;

/** A longer phrase is cut, never refused (ADR agent 0038). */
const MAX_PHRASE_CHARS = 300;

export const requirementSchema = z.object({
  language: z
    .string()
    .trim()
    .min(2)
    .max(3)
    .transform((s) => s.toLowerCase()),
  required: z.enum(['none', 'optional', 'required']),
  level: z.enum(CEFR).nullable(),
  phrase: z
    .string()
    .transform((s) => s.slice(0, MAX_PHRASE_CHARS))
    .nullable(),
});
export type LanguageRequirement = z.infer<typeof requirementSchema>;

/** The posting's language, read in code from common words. */
export type PostingLanguage = 'de' | 'en' | 'unknown';

/** Models sometimes wrap JSON in a code fence; the answer is the JSON inside it. */
export const unfence = (s: string): string =>
  s
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();

/**
 * The model only EXTRACTS what the posting demands; whether the Target can meet it is decided here
 * (the extract-then-judge pattern: a model that is asked for the verdict can quote the requirement
 * and still contradict it). `met` is null when the Target sets no language ability, so nothing is judged.
 */
export function judgeLanguage(
  ability: string[] | null,
  requirements: LanguageRequirement[],
): { met: boolean | null; unmet: string[] } {
  if (ability === null) return { met: null, unmet: [] };
  const have = new Map<string, number>();
  for (const entry of ability) {
    const m = /^([a-z]{2,3}):(A1|A2|B1|B2|C1|C2)$/i.exec(entry.trim());
    if (m?.[1] && m[2]) have.set(m[1].toLowerCase(), CEFR.indexOf(m[2].toUpperCase() as Cefr));
  }
  const unmet: string[] = [];
  for (const r of requirements) {
    if (r.required !== 'required') continue;
    const need = r.level ?? UNNAMED_LEVEL;
    if ((have.get(r.language) ?? -1) < CEFR.indexOf(need)) unmet.push(`${r.language}:${need}`);
  }
  return { met: unmet.length === 0, unmet };
}

/** remoteAllowed true or null: any mode fits. false: only onsite or hybrid fits. */
const workModeFits = (mode: JobFacts['workMode'], remoteAllowed: boolean | null): boolean =>
  remoteAllowed !== false || mode === 'onsite' || mode === 'hybrid';

/** The fit score of a candidate from its Job facts and the Target's resolved criteria. Pure. */
export function scoreFacts(
  f: JobFacts,
  c: Pick<ResolvedCriteria, 'roleFamilies' | 'remoteAllowed' | 'seniorities'>,
): number {
  const role = c.roleFamilies.includes(f.primaryFamily)
    ? WEIGHTS.role.primary
    : f.secondaryFamilies.some((x) => c.roleFamilies.includes(x))
      ? WEIGHTS.role.secondary
      : 0;
  const seniority =
    f.seniority === 'unknown'
      ? WEIGHTS.seniority.unknown
      : (c.seniorities as readonly string[]).includes(f.seniority)
        ? WEIGHTS.seniority.listed
        : WEIGHTS.seniority.other;
  return (
    role +
    WEIGHTS.inGermany[f.inGermany] +
    (workModeFits(f.workMode, c.remoteAllowed) ? WEIGHTS.workModeFits : 0) +
    seniority
  );
}

// ponytail: common-word counts, no language library; enough to tell German and English postings apart.
const GERMAN_WORDS = new Set(
  'und der die das den dem des ein eine einen einem einer wir sie du ihr ist sind bist hast haben mit für von zu auf bei oder nicht auch sich als werden wird unser unsere unseren dein deine ihre ihren uns dich dir zur zum über nach'.split(
    ' ',
  ),
);
const ENGLISH_WORDS = new Set(
  'and the a of to with for we you our your is are be will have has this that from as at by or not who what can'.split(
    ' ',
  ),
);
/** Fewer common words than this in total is too little text to tell. */
const MIN_LANGUAGE_HITS = 5;
/** One language needs this many times the other's hits to win. */
const LANGUAGE_MARGIN = 1.5;

/** de or en from common-word counts over the description; unknown for too little text or an even mix. */
export function detectPostingLanguage(text: string): PostingLanguage {
  let de = 0;
  let en = 0;
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (GERMAN_WORDS.has(word)) de += 1;
    if (ENGLISH_WORDS.has(word)) en += 1;
  }
  if (de + en < MIN_LANGUAGE_HITS) return 'unknown';
  if (de >= en * LANGUAGE_MARGIN) return 'de';
  if (en >= de * LANGUAGE_MARGIN) return 'en';
  return 'unknown';
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
const decodeEntities = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (!e.startsWith('#')) return ENTITIES[e.toLowerCase()] ?? whole;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/**
 * Plain text of posting HTML, one line per block. Greenhouse sends its HTML entity-encoded, so entities
 * are decoded before and after the tags go.
 */
const htmlToText = (html: string): string =>
  decodeEntities(
    decodeEntities(html)
      .replace(/<(?:br|\/p|\/li|\/div|\/h[1-6]|\/ul|\/ol|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const str = (o: Record<string, unknown>, key: string): string => {
  const v = o[key];
  return typeof v === 'string' ? v : '';
};

/**
 * The description text of a posting from its Source's raw shape: job_description (JSearch, LinkedIn and
 * Indeed APIs), descriptionPlain with Lever's lists and additionalPlain (Lever, Ashby), content (Greenhouse
 * HTML). null when the Source sends none (Bundesagentur search results, bambase cards).
 */
export function postingDescription(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const lists = Array.isArray(o.lists)
    ? o.lists.flatMap((l: unknown) => {
        if (typeof l !== 'object' || l === null) return [];
        const item = l as Record<string, unknown>;
        return [[str(item, 'text'), htmlToText(str(item, 'content'))].filter(Boolean).join('\n')];
      })
    : [];
  const text = [
    str(o, 'job_description'),
    str(o, 'descriptionPlain'),
    ...lists,
    str(o, 'additionalPlain'),
    htmlToText(str(o, 'content')),
  ]
    .map((t) => t.trim())
    .filter(Boolean)
    .join('\n\n');
  return text === '' ? null : text;
}

/** Cuts text over the cap at the last paragraph end, else the last sentence end, in its second half. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const para = head.lastIndexOf('\n\n');
  if (para >= max / 2) return head.slice(0, para).trimEnd();
  let end = -1;
  for (const m of head.matchAll(/[.!?](?=\s|$)/g)) end = m.index;
  return (end >= max / 2 ? head.slice(0, end + 1) : head).trimEnd();
}
