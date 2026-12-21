import type { JobFactsAnswer } from './job-facts';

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
