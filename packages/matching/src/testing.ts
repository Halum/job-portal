import type { JobFactsAnswer } from './job-facts';
import type { Assessment } from './scoring';

/** A valid job_facts answer for fakes: a backend full time Job in Germany, overridden field by field. */
export function factsFor(over: Partial<JobFactsAnswer> = {}): JobFactsAnswer {
  return {
    primaryFamily: 'backend',
    secondaryFamilies: [],
    seniority: 'mid',
    employmentType: 'full_time',
    workMode: 'onsite',
    inGermany: 'yes',
    yearsRequired: null,
    languages: [],
    reasons: ['r'],
    redFlags: [],
    ...over,
  };
}

/** Role match and Germany facts that give each total for a Target with no remote setting (any work mode fits). */
const FACTS: Record<number, [Assessment['roleMatch'], Assessment['inGermany']]> = {
  100: ['exact', 'yes'],
  85: ['exact', 'unknown'],
  75: ['exact', 'no'],
  60: ['related', 'unknown'],
  50: ['related', 'no'],
  40: ['unrelated', 'yes'],
  25: ['unrelated', 'unknown'],
  15: ['unrelated', 'no'],
};

/**
 * A model answer for fakes whose facts score `score` (one of the keys above) for a Target with no remote
 * setting, before any language cap. Throws for a total no facts give.
 */
export function assessmentFor(
  score: number,
  over: Partial<Pick<Assessment, 'reasons' | 'redFlags' | 'languages'>> = {},
): Assessment {
  const facts = FACTS[score];
  if (!facts) throw new Error(`no facts give a score of ${String(score)}`);
  return {
    roleMatch: facts[0],
    seniority: 'unknown',
    employmentType: 'unknown',
    workMode: 'onsite',
    inGermany: facts[1],
    yearsRequired: null,
    languages: [],
    reasons: ['r'],
    redFlags: [],
    ...over,
  };
}
