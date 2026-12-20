import { describe, expect, it } from 'vitest';
import {
  applyPatch,
  criteriaPatchSchema,
  criteriaSchema,
  emptyCriteria,
  resolveCriteria,
  type Criteria,
} from './criteria';

const base = (over: Partial<Criteria>): Criteria => ({ ...emptyCriteria(), ...over });

describe('resolveCriteria', () => {
  it('lets a set Target field replace the Global default and an unset one fall back', () => {
    const globals = base({ keywords: ['alpha'], locations: ['Köln'], radiusKm: 7 });
    const target = base({ keywords: ['beta'] });
    const r = resolveCriteria(globals, target);
    expect(r.keywords).toEqual(['beta']);
    expect(r.locations).toEqual(['Köln']);
    expect(r.radiusKm).toBe(7);
  });

  it('treats 0, false and an empty list on a Target as set, not as unset', () => {
    const globals = base({
      radiusKm: 7,
      alertThreshold: 80,
      salaryFloor: 15000,
      remoteAllowed: true,
      keywords: ['alpha'],
    });
    const target = base({
      radiusKm: 0,
      alertThreshold: 0,
      salaryFloor: 0,
      remoteAllowed: false,
      keywords: [],
    });
    expect(resolveCriteria(globals, target)).toMatchObject({
      radiusKm: 0,
      alertThreshold: 0,
      salaryFloor: 0,
      remoteAllowed: false,
      keywords: [],
    });
  });

  it('falls back to a Global default of 0 or false when the Target leaves it unset', () => {
    const globals = base({ radiusKm: 0, alertThreshold: 0, remoteAllowed: false });
    expect(resolveCriteria(globals, emptyCriteria())).toMatchObject({
      radiusKm: 0,
      alertThreshold: 0,
      remoteAllowed: false,
    });
  });

  it('unions exclusion words and blocked companies, ignoring case and keeping the first spelling', () => {
    const globals = base({ exclusionWords: ['Spam', 'Kurier'], blockedCompanies: ['Acme'] });
    const target = base({ exclusionWords: ['spam', 'Zeitarbeit'], blockedCompanies: null });
    const r = resolveCriteria(globals, target);
    expect(r.exclusionWords).toEqual(['Spam', 'Kurier', 'Zeitarbeit']);
    expect(r.blockedCompanies).toEqual(['Acme']);
  });

  it('leaves everything unset when nothing is set anywhere', () => {
    // goneColdDays is a Global default only: it is not part of what a Target resolves to.
    const { goneColdDays: _unused, ...unset } = emptyCriteria();
    expect(resolveCriteria(emptyCriteria(), emptyCriteria())).toEqual({
      ...unset,
      exclusionWords: [],
      blockedCompanies: [],
      roleFamilies: [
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
      ],
      employmentTypes: ['full_time', 'part_time', 'working_student', 'internship', 'contract'],
      seniorities: ['intern', 'working_student', 'junior', 'mid', 'senior', 'lead'],
    });
  });

  it('lets a Target list of families, employment types or seniorities replace the Global one', () => {
    const globals = base({
      roleFamilies: ['backend', 'other'],
      employmentTypes: ['gig'],
      seniorities: ['junior'],
    });
    expect(resolveCriteria(globals, emptyCriteria())).toMatchObject({
      roleFamilies: ['backend', 'other'],
      employmentTypes: ['gig'],
      seniorities: ['junior'],
    });
    const target = base({
      roleFamilies: ['ai_ml'],
      employmentTypes: ['talent_pool', 'full_time'],
      seniorities: ['mid', 'senior'],
    });
    expect(resolveCriteria(globals, target)).toMatchObject({
      roleFamilies: ['ai_ml'],
      employmentTypes: ['talent_pool', 'full_time'],
      seniorities: ['mid', 'senior'],
    });
  });

  it('keeps an empty Target list as set, not as unset', () => {
    const globals = base({ roleFamilies: ['backend'] });
    const target = base({ roleFamilies: [], employmentTypes: [], seniorities: [] });
    expect(resolveCriteria(globals, target)).toMatchObject({
      roleFamilies: [],
      employmentTypes: [],
      seniorities: [],
    });
  });
});

describe('applyPatch and the zod rules', () => {
  it('changes only the keys given and clears a key given as null', () => {
    const start = base({ keywords: ['alpha'], radiusKm: 7 });
    const next = applyPatch(start, { radiusKm: null, salaryFloor: 0 });
    expect(next).toEqual({ ...start, radiusKm: null, salaryFloor: 0 });
  });

  it('accepts the zero rules: threshold 0, radius 0, salary floor 0', () => {
    expect(() =>
      criteriaSchema.parse({ ...emptyCriteria(), alertThreshold: 0, radiusKm: 0, salaryFloor: 0 }),
    ).not.toThrow();
  });

  it.each([
    ['goneColdDays', 0],
    ['goneColdDays', -1],
    ['goneColdDays', 1.5],
    ['radiusKm', -1],
    ['salaryFloor', -5],
    ['alertThreshold', 101],
    ['alertThreshold', -1],
  ])('rejects %s = %j', (key, value) => {
    expect(criteriaPatchSchema.safeParse({ [key]: value }).success).toBe(false);
    expect(() => applyPatch(emptyCriteria(), { [key]: value })).toThrow();
  });

  it('accepts goneColdDays of 1 or more and null, which disables the Gone cold check', () => {
    expect(criteriaPatchSchema.safeParse({ goneColdDays: 1 }).success).toBe(true);
    expect(criteriaPatchSchema.safeParse({ goneColdDays: 14 }).success).toBe(true);
    expect(criteriaPatchSchema.safeParse({ goneColdDays: null }).success).toBe(true);
    expect(emptyCriteria().goneColdDays).toBeNull();
  });

  it('rejects blank words, and drops a stored prerankTopN (the prerank is gone)', () => {
    expect(criteriaPatchSchema.safeParse({ keywords: [' '] }).success).toBe(false);
    expect(criteriaSchema.parse({ ...emptyCriteria(), prerankTopN: 5 })).not.toHaveProperty(
      'prerankTopN',
    );
  });

  it('caps the number and the length of words', () => {
    const many = Array.from({ length: 51 }, (_, i) => `w${String(i)}`);
    expect(criteriaPatchSchema.safeParse({ keywords: many.slice(0, 50) }).success).toBe(true);
    expect(criteriaPatchSchema.safeParse({ keywords: many }).success).toBe(false);
    expect(criteriaPatchSchema.safeParse({ blockedCompanies: ['a'.repeat(100)] }).success).toBe(
      true,
    );
    expect(criteriaPatchSchema.safeParse({ locations: ['a'.repeat(101)] }).success).toBe(false);
  });
});

const URL_A =
  'https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt&umkreis=15&arbeitszeit=tz&angebotsart=1';
const URL_B = 'https://www.arbeitsagentur.de/jobsuche/suche?was=koch&wo=Beispielburg&umkreis=5';

describe('roleFamilies, employmentTypes and seniorities', () => {
  it('are unset by default and can be set and cleared through a patch', () => {
    const e = emptyCriteria();
    expect([e.roleFamilies, e.employmentTypes, e.seniorities]).toEqual([null, null, null]);
    const set = applyPatch(e, {
      roleFamilies: ['fullstack', 'other'],
      employmentTypes: ['gig', 'talent_pool'],
      seniorities: ['lead'],
    });
    expect(set).toMatchObject({
      roleFamilies: ['fullstack', 'other'],
      employmentTypes: ['gig', 'talent_pool'],
      seniorities: ['lead'],
    });
    expect(applyPatch(set, { roleFamilies: null }).roleFamilies).toBeNull();
  });

  it.each([
    ['roleFamilies', ['backend', 'backend']],
    ['roleFamilies', ['cooking']],
    ['roleFamilies', ['unknown']],
    ['employmentTypes', ['unknown']],
    ['employmentTypes', ['gig', 'gig']],
    ['employmentTypes', ['volunteer']],
    ['seniorities', ['unknown']],
    ['seniorities', ['junior', 'junior']],
    ['seniorities', ['principal']],
    ['seniorities', 'junior'],
  ])('rejects %s = %j', (key, value) => {
    expect(criteriaPatchSchema.safeParse({ [key]: value }).success).toBe(false);
  });

  it('accepts every listable value once, the full list being the cap', () => {
    const resolved = resolveCriteria(emptyCriteria(), emptyCriteria());
    const all = {
      roleFamilies: [...resolved.roleFamilies, 'other'],
      employmentTypes: [...resolved.employmentTypes, 'gig', 'talent_pool'],
      seniorities: resolved.seniorities,
    };
    expect(criteriaPatchSchema.safeParse(all).success).toBe(true);
  });
});

describe('bundesagenturSearches', () => {
  it('is unset by default and a Target list replaces the Global one', () => {
    expect(emptyCriteria().bundesagenturSearches).toBeNull();
    const globals = base({ bundesagenturSearches: [URL_A] });
    expect(resolveCriteria(globals, emptyCriteria()).bundesagenturSearches).toEqual([URL_A]);
    expect(
      resolveCriteria(globals, base({ bundesagenturSearches: [URL_B] })).bundesagenturSearches,
    ).toEqual([URL_B]);
    expect(
      resolveCriteria(globals, base({ bundesagenturSearches: [] })).bundesagenturSearches,
    ).toEqual([]);
  });

  it('can be set and cleared through a patch', () => {
    const set = applyPatch(emptyCriteria(), { bundesagenturSearches: [URL_A] });
    expect(set.bundesagenturSearches).toEqual([URL_A]);
    expect(applyPatch(set, { bundesagenturSearches: null }).bundesagenturSearches).toBeNull();
  });

  it.each([
    'http://www.arbeitsagentur.de/jobsuche/suche?was=koch',
    'https://example.invalid/jobsuche/suche?was=koch',
    'https://arbeitsagentur.de/jobsuche/suche?was=koch',
    'https://www.arbeitsagentur.de.example.invalid/jobsuche/suche?was=koch',
    'https://www.arbeitsagentur.de/jobsuche/jobdetail/123',
    'https://user@www.arbeitsagentur.de/jobsuche/suche?was=koch',
    'https://www.arbeitsagentur.de/jobsuche/suche',
    'https://www.arbeitsagentur.de/jobsuche/suche?foo=bar',
    'not a url',
    'https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt&umkreis=abc',
    'https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt&umkreis=',
  ])('refuses %s', (url) => {
    expect(criteriaPatchSchema.safeParse({ bundesagenturSearches: [url] }).success).toBe(false);
  });

  it('accepts a saved search URL', () => {
    expect(criteriaPatchSchema.safeParse({ bundesagenturSearches: [URL_A, URL_B] }).success).toBe(
      true,
    );
  });
});
