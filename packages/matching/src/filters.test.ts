import { describe, expect, expectTypeOf, it } from 'vitest';
import { emptyCriteria, resolveCriteria, type Criteria } from './criteria';
import {
  hardFilter,
  matchTarget,
  type Drop,
  type DROP_REASONS,
  type MatchableJob,
} from './filters';
import type { JobFacts } from './job-facts';
import { createPlaceTable } from './places';
import { factsFor } from './testing';

const places = createPlaceTable(
  [
    '50667\tKöln\t49.8917\t10.8864',
    '40213\tDüsseldorf\t49.4539\t11.0775',
    '10115\tBerlin\t52.5323\t13.3846',
  ].join('\n'),
);

const job = (over: Partial<MatchableJob> = {}): MatchableJob => ({
  id: 'j1',
  title: 'Alpha (m/w/d)',
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: {},
  recency: new Date('2026-01-01'),
  ...over,
});
const crit = (over: Partial<Criteria>) =>
  resolveCriteria(emptyCriteria(), { ...emptyCriteria(), ...over });

describe('hardFilter', () => {
  it('passes everything when no criteria are set', () => {
    expect(hardFilter(job(), crit({}), places)).toEqual({ pass: true, unknownLocation: false });
  });

  it('drops a job with an exclusion word in title, company or location, ignoring case', () => {
    expect(
      hardFilter(job({ title: 'Spam Helfer' }), crit({ exclusionWords: ['spam'] }), places).pass,
    ).toBe(false);
    expect(
      hardFilter(
        job({ company: 'Zeitarbeit AG' }),
        crit({ exclusionWords: ['ZEITARBEIT'] }),
        places,
      ).pass,
    ).toBe(false);
    expect(hardFilter(job(), crit({ exclusionWords: ['spam'] }), places).pass).toBe(true);
  });

  it('drops a blocked company', () => {
    expect(
      hardFilter(job({ company: 'Acme GmbH' }), crit({ blockedCompanies: ['acme'] }), places).pass,
    ).toBe(false);
    expect(
      hardFilter(job({ company: null }), crit({ blockedCompanies: ['acme'] }), places).pass,
    ).toBe(true);
  });

  it('radius 0 means the same city only', () => {
    const c = crit({ locations: ['Köln'], radiusKm: 0 });
    expect(hardFilter(job({ location: 'Köln' }), c, places).pass).toBe(true);
    expect(hardFilter(job({ location: '50667 Köln' }), c, places).pass).toBe(true);
    expect(hardFilter(job({ location: 'Düsseldorf' }), c, places).pass).toBe(false);
  });

  it('keeps jobs inside the radius and drops those outside', () => {
    const near = crit({ locations: ['Köln'], radiusKm: 60 });
    const far = crit({ locations: ['Köln'], radiusKm: 30 });
    expect(hardFilter(job({ location: 'Düsseldorf' }), near, places).pass).toBe(true);
    expect(hardFilter(job({ location: 'Düsseldorf' }), far, places).pass).toBe(false);
    expect(hardFilter(job({ location: 'Berlin' }), near, places).pass).toBe(false);
  });

  it('passes an unknown place with the unknown-location flag instead of dropping it', () => {
    const c = crit({ locations: ['Köln'], radiusKm: 10 });
    expect(hardFilter(job({ location: 'Musterstadt' }), c, places)).toEqual({
      pass: true,
      unknownLocation: true,
    });
    expect(hardFilter(job({ location: null }), c, places)).toEqual({
      pass: true,
      unknownLocation: true,
    });
  });

  it('passes with the flag when the Target place itself is unknown', () => {
    const c = crit({ locations: ['Musterstadt'], radiusKm: 10 });
    expect(hardFilter(job(), c, places)).toEqual({ pass: true, unknownLocation: true });
  });

  it('does not check places when locations or radius are unset', () => {
    expect(
      hardFilter(job({ location: 'Berlin' }), crit({ locations: ['Köln'] }), places).pass,
    ).toBe(true);
    expect(hardFilter(job({ location: 'Berlin' }), crit({ radiusKm: 5 }), places).pass).toBe(true);
  });

  it('lets remote postings past the radius unless the Target refuses remote', () => {
    const remote = job({ title: 'Webentwickler (Remote)', location: 'Berlin' });
    const base = { locations: ['Köln'], radiusKm: 10 };
    expect(hardFilter(remote, crit({ ...base, remoteAllowed: true }), places)).toEqual({
      pass: true,
      unknownLocation: false,
    });
    expect(hardFilter(remote, crit({ ...base, remoteAllowed: null }), places).pass).toBe(true);
    expect(hardFilter(remote, crit({ ...base, remoteAllowed: false }), places).pass).toBe(false);
    expect(
      hardFilter(job({ title: 'Büro im Homeoffice' }), crit({ remoteAllowed: false }), places).pass,
    ).toBe(false);
  });
});

describe('hardFilter word matching', () => {
  it('matches exclusion words and blocked companies as whole words, not substrings', () => {
    const kitchen = job({ title: 'Kitchen Assistant', company: 'Sapphire Foods' });
    expect(hardFilter(kitchen, crit({ exclusionWords: ['IT'] }), places).pass).toBe(true);
    expect(hardFilter(kitchen, crit({ blockedCompanies: ['SAP'] }), places).pass).toBe(true);
    const it = job({ title: 'IT Support (m/w/d)', company: 'SAP SE' });
    expect(hardFilter(it, crit({ exclusionWords: ['it'] }), places).pass).toBe(false);
    expect(hardFilter(it, crit({ blockedCompanies: ['sap'] }), places).pass).toBe(false);
  });

  it('treats umlauts as letters and words with symbols as whole words', () => {
    expect(
      hardFilter(job({ title: 'Büroleiter' }), crit({ exclusionWords: ['Büro'] }), places).pass,
    ).toBe(true);
    expect(
      hardFilter(job({ title: 'Büro Assistent' }), crit({ exclusionWords: ['büro'] }), places).pass,
    ).toBe(false);
    expect(
      hardFilter(job({ title: 'C++ Entwickler' }), crit({ exclusionWords: ['C++'] }), places).pass,
    ).toBe(false);
  });
});

describe('hardFilter remote detection', () => {
  const refuse = crit({ remoteAllowed: false });
  const isRemote = (j: MatchableJob): boolean => !hardFilter(j, refuse, places).pass;

  it('does not read remote into other phrases', () => {
    expect(isRemote(job({ title: 'Remote Sensing Engineer', location: 'Köln' }))).toBe(false);
    expect(isRemote(job({ title: 'Engineer, not remote', location: 'Köln' }))).toBe(false);
    expect(isRemote(job({ title: 'Engineer', location: 'Köln (kein Homeoffice)' }))).toBe(false);
  });

  it('reads remote from the place, the work type fields and the title phrases sources use', () => {
    expect(isRemote(job({ title: 'Engineer', location: 'Remote' }))).toBe(true);
    expect(isRemote(job({ title: 'Engineer', location: 'Remote, Germany' }))).toBe(true);
    expect(isRemote(job({ title: 'Engineer - Remote', location: 'Berlin' }))).toBe(true);
    expect(isRemote(job({ title: 'Engineer (Remote)', location: 'Berlin' }))).toBe(true);
    expect(isRemote(job({ title: 'Engineer', location: 'Berlin', raw: { isRemote: true } }))).toBe(
      true,
    );
    expect(
      isRemote(job({ title: 'Engineer', location: 'Berlin', raw: { workplaceType: 'Remote' } })),
    ).toBe(true);
    expect(
      isRemote(job({ title: 'Engineer', location: 'Berlin', raw: { workplaceType: 'hybrid' } })),
    ).toBe(false);
    expect(isRemote(job({ title: 'Büro im Homeoffice', location: 'Berlin' }))).toBe(true);
  });
});

const stored = (over: Partial<JobFacts> = {}): JobFacts => ({
  ...factsFor(),
  postingLanguage: 'en',
  germanImplied: false,
  ...over,
});

describe('matchTarget drop reasons', () => {
  const ids = (r: ReturnType<typeof matchTarget>) => ({
    passed: r.passed.map((p) => p.job.id).sort(),
    dropped: Object.fromEntries(r.dropped.map((d) => [d.job.id, d.drop])),
  });
  /** Every Job classified with the default facts unless a Job's own are given. */
  const run = (
    jobs: MatchableJob[],
    c: ReturnType<typeof crit>,
    own: Record<string, JobFacts | null> = {},
  ) => {
    const facts = new Map<string, JobFacts>();
    for (const j of jobs) {
      const f = j.id in own ? own[j.id] : stored();
      if (f) facts.set(j.id, f);
    }
    return matchTarget(jobs, c, places, facts);
  };

  it('names the first hard filter that dropped each job, in the order they apply', () => {
    const c = crit({
      exclusionWords: ['spam'],
      blockedCompanies: ['acme'],
      remoteAllowed: false,
      locations: ['Berlin', 'Köln'],
      radiusKm: 30,
    });
    const r = run(
      [
        job({ id: 'excluded', title: 'Spam Helfer', company: 'Acme GmbH' }),
        job({ id: 'blocked', company: 'Acme GmbH' }),
        job({ id: 'remote', title: 'Engineer - Remote', location: 'Berlin' }),
        job({ id: 'far', location: 'Düsseldorf' }),
        job({ id: 'unknown', location: 'Musterstadt' }),
        job({ id: 'near', location: 'Köln' }),
      ],
      c,
      // Hard filters come first: a Job without facts is still dropped by them.
      { excluded: null },
    );
    expect(ids(r)).toEqual({
      passed: ['near', 'unknown'],
      dropped: {
        excluded: { reason: 'exclusion_word', detail: { word: 'spam' } },
        blocked: { reason: 'blocked_company', detail: { entry: 'acme' } },
        remote: { reason: 'remote_not_allowed', detail: null },
        far: { reason: 'too_far', detail: { distanceKm: 51, nearest: 'Köln' } },
      },
    });
    expect(r.passed.find((p) => p.job.id === 'unknown')?.unknownLocation).toBe(true);
  });

  it('a Job that passed the hard filters but has no facts yet is awaiting_facts', () => {
    const r = run([job({ id: 'waiting' })], crit({}), { waiting: null });
    expect(ids(r)).toEqual({
      passed: [],
      dropped: { waiting: { reason: 'awaiting_facts', detail: null } },
    });
  });

  it('then drops by the facts: not in Germany, employment type, role family, language, in that order', () => {
    const c = crit({
      roleFamilies: ['backend'],
      employmentTypes: ['full_time'],
      languageAbility: ['de:B1', 'en:C1'],
    });
    const r = run(
      [
        job({ id: 'abroad' }),
        job({ id: 'parttime' }),
        job({ id: 'frontend' }),
        job({ id: 'german' }),
        job({ id: 'fits' }),
      ],
      c,
      {
        abroad: stored({ inGermany: 'no', employmentType: 'part_time' }),
        parttime: stored({ employmentType: 'part_time', primaryFamily: 'frontend' }),
        frontend: stored({ primaryFamily: 'frontend', secondaryFamilies: ['mobile'] }),
        german: stored({
          languages: [{ language: 'de', required: 'required', level: 'C1', phrase: null }],
        }),
        fits: stored({ inGermany: 'unknown' }),
      },
    );
    expect(ids(r)).toEqual({
      passed: ['fits'],
      dropped: {
        abroad: { reason: 'not_in_germany', detail: null },
        parttime: { reason: 'employment_type', detail: { employmentType: 'part_time' } },
        frontend: {
          reason: 'role_family',
          detail: { primaryFamily: 'frontend', secondaryFamilies: ['mobile'] },
        },
        german: { reason: 'language', detail: { unmet: ['de:C1'] } },
      },
    });
  });

  it('an unknown employment type passes; talent_pool and gig pass only when listed', () => {
    const jobs = [job({ id: 'unknown' }), job({ id: 'pool' }), job({ id: 'gig' })];
    const own = {
      unknown: stored({ employmentType: 'unknown' }),
      pool: stored({ employmentType: 'talent_pool' }),
      gig: stored({ employmentType: 'gig' }),
    };
    expect(ids(run(jobs, crit({}), own))).toEqual({
      passed: ['unknown'],
      dropped: {
        pool: { reason: 'employment_type', detail: { employmentType: 'talent_pool' } },
        gig: { reason: 'employment_type', detail: { employmentType: 'gig' } },
      },
    });
    expect(ids(run(jobs, crit({ employmentTypes: ['gig', 'talent_pool'] }), own)).passed).toEqual([
      'gig',
      'pool',
      'unknown',
    ]);
  });

  it('a secondary family in the list is enough; other passes only when listed', () => {
    const jobs = [job({ id: 'mixed' }), job({ id: 'other' })];
    const own = {
      mixed: stored({ primaryFamily: 'devops_platform', secondaryFamilies: ['ai_ml'] }),
      other: stored({ primaryFamily: 'other' }),
    };
    expect(ids(run(jobs, crit({ roleFamilies: ['ai_ml'] }), own)).passed).toEqual(['mixed']);
    // Unset role families mean every family but other.
    expect(ids(run(jobs, crit({}), own))).toEqual({
      passed: ['mixed'],
      dropped: {
        other: {
          reason: 'role_family',
          detail: { primaryFamily: 'other', secondaryFamilies: [] },
        },
      },
    });
    expect(ids(run(jobs, crit({ roleFamilies: ['other'] }), own)).passed).toEqual(['other']);
  });

  it('a German posting naming no German needs B2; no language ability means no language check', () => {
    const own = { implied: stored({ postingLanguage: 'de', germanImplied: true }) };
    const jobs = [job({ id: 'implied' })];
    expect(ids(run(jobs, crit({ languageAbility: ['de:A2'] }), own)).dropped).toEqual({
      implied: { reason: 'language', detail: { unmet: ['de:B2'] } },
    });
    expect(ids(run(jobs, crit({ languageAbility: ['de:B2'] }), own)).passed).toEqual(['implied']);
    expect(ids(run(jobs, crit({}), own)).passed).toEqual(['implied']);
  });

  it('gives every candidate its fit score', () => {
    const r = run([job({ id: 'a' })], crit({}));
    expect(r.passed[0]?.score).toBe(100);
  });
});

it('DROP_REASONS and the Drop union name the same reasons', () => {
  expectTypeOf<Drop['reason']>().toEqualTypeOf<(typeof DROP_REASONS)[number]>();
});
