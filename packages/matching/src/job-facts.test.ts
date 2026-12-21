import { describe, expect, it } from 'vitest';
import { parseJobFacts } from './job-facts';

const lang = (language: string, required: 'none' | 'optional' | 'required') => ({
  language,
  required,
  level: null,
  phrase: null,
});

const answer = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    primaryFamily: 'backend',
    secondaryFamilies: [],
    seniority: 'mid',
    employmentType: 'full_time',
    workMode: 'remote',
    inGermany: 'yes',
    yearsRequired: 3,
    languages: [],
    reasons: [],
    redFlags: [],
    ...over,
  });

describe('parseJobFacts keeps what it needs instead of rejecting an answer that gives too much', () => {
  it('keeps 5 of 6 languages: the required ones first, then German, then the rest in answer order', () => {
    const facts = parseJobFacts(
      answer({
        languages: [
          lang('fr', 'optional'),
          lang('es', 'optional'),
          lang('de', 'optional'),
          lang('en', 'required'),
          lang('it', 'optional'),
          lang('nl', 'optional'),
        ],
      }),
    );
    expect(facts.languages.map((l) => l.language)).toEqual(['en', 'de', 'fr', 'es', 'it']);
  });

  it('keeps 2 of 3 secondary families', () => {
    const facts = parseJobFacts(
      answer({ secondaryFamilies: ['frontend', 'devops_platform', 'security'] }),
    );
    expect(facts.secondaryFamilies).toEqual(['frontend', 'devops_platform']);
  });

  it('drops secondary families that repeat each other or the primary family', () => {
    const facts = parseJobFacts(
      answer({ secondaryFamilies: ['backend', 'frontend', 'frontend', 'security'] }),
    );
    expect(facts.secondaryFamilies).toEqual(['frontend', 'security']);
  });

  it('keeps 5 of 7 reasons and 5 of 6 red flags, and cuts each to 300 characters', () => {
    const facts = parseJobFacts(
      answer({
        reasons: ['a'.repeat(400), 'b', 'c', 'd', 'e', 'f', 'g'],
        redFlags: ['1', '2', '3', '4', '5', '6'],
      }),
    );
    expect(facts.reasons).toEqual(['a'.repeat(300), 'b', 'c', 'd', 'e']);
    expect(facts.redFlags).toEqual(['1', '2', '3', '4', '5']);
  });

  it('cuts a language phrase to 300 characters', () => {
    const facts = parseJobFacts(
      answer({ languages: [{ ...lang('de', 'required'), phrase: 'x'.repeat(301) }] }),
    );
    expect(facts.languages[0]?.phrase).toBe('x'.repeat(300));
  });

  it('reads years required over 50 as 50', () => {
    expect(parseJobFacts(answer({ yearsRequired: 60 })).yearsRequired).toBe(50);
  });

  it.each([
    ['text that is not JSON', 'sorry, no JSON'],
    ['a missing field', JSON.stringify({ primaryFamily: 'backend' })],
    ['a value outside a closed choice', answer({ seniority: 'wizard' })],
    ['a secondary family outside the list', answer({ secondaryFamilies: ['cooking'] })],
    ['a language that is no code', answer({ languages: [lang('german', 'required')] })],
    ['negative years', answer({ yearsRequired: -1 })],
  ])('still rejects %s', (_name, text) => {
    expect(() => parseJobFacts(text)).toThrow();
  });
});
