import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import type { Ai } from '@job-portal/ai';
import {
  createMatching,
  matchingMigrations,
  MAX_QUERIES,
  type MatchableJob,
  type Matching,
} from './index';
import { factsFor } from './testing';

/** A fake model that reads the Role family from the title; anything else is a backend Job. */
const familyOf = (prompt: string) => {
  const title = /"title":"([^"]*)"/.exec(prompt)?.[1] ?? '';
  if (title === 'Beta') return factsFor({ primaryFamily: 'other' });
  if (title.includes('Elektriker')) return factsFor({ primaryFamily: 'industrial_controls' });
  if (title.includes('Schreiner')) return factsFor({ primaryFamily: 'robotics' });
  if (title.includes('Maler')) return factsFor({ primaryFamily: 'frontend' });
  return factsFor();
};
const ai: Ai = {
  run: (_user, _feature, prompt, parse) =>
    Promise.resolve({
      value: parse(JSON.stringify(familyOf(prompt))),
      model: 'vendor/model',
      costUsd: null,
      runner: 'openrouter',
      failed: [],
    }),
};

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

const job = (id: string, over: Partial<MatchableJob> = {}): MatchableJob => ({
  id,
  title: 'Alpha (m/w/d)',
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: {},
  recency: new Date('2026-01-01'),
  ...over,
});
const J = (n: number): string => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

describe('matching against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let jobs: MatchableJob[] = [];
  let blocked = new Set<string>();
  let matching: Matching;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [matchingMigrations]);
    handle = createDb(container.getConnectionUri());
    matching = createMatching(handle.db, {
      // Discovery would leave out Dismissed and Expired Jobs; the fake serves what it is given.
      loadJobs: (_user, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      hasApplication: (_user, ids) => Promise.resolve(new Set(ids.filter((i) => blocked.has(i)))),
      ai,
    });
  });

  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  it('keeps Target names unique per user and updates in place', async () => {
    const a = await matching.upsertTarget(USER, { name: 'one', criteria: { keywords: ['alpha'] } });
    const again = await matching.upsertTarget(USER, { name: 'one', criteria: { radiusKm: 0 } });
    const other = await matching.upsertTarget(OTHER, { name: 'one' });
    expect(again.id).toBe(a.id);
    expect(other.id).not.toBe(a.id);
    expect(again.criteria).toMatchObject({ keywords: ['alpha'], radiusKm: 0 });
    expect((await matching.listTargets(USER)).map((t) => t.name)).toEqual(['one']);
    expect(await matching.listTargets(OTHER)).toHaveLength(1);
  });

  it('two edits of one Target at once both land', async () => {
    await matching.upsertTarget(USER, { name: 'race' });
    await Promise.all([
      matching.upsertTarget(USER, { name: 'race', criteria: { keywords: ['a'] } }),
      matching.upsertTarget(USER, { name: 'race', criteria: { locations: ['Köln'] } }),
      matching.upsertTarget(USER, { name: 'race', criteria: { radiusKm: 5 } }),
    ]);
    const race = (await matching.listTargets(USER)).find((t) => t.name === 'race');
    expect(race?.criteria).toMatchObject({ keywords: ['a'], locations: ['Köln'], radiusKm: 5 });
  });

  it('stores Global defaults per user, a patch keeps the other fields, null clears', async () => {
    await matching.updateGlobalDefaults(USER, { exclusionWords: ['Spam'], alertThreshold: 0 });
    const next = await matching.updateGlobalDefaults(USER, {
      salaryFloor: 0,
      exclusionWords: null,
    });
    expect(next).toMatchObject({ exclusionWords: null, alertThreshold: 0, salaryFloor: 0 });
    expect(await matching.getGlobalDefaults(USER)).toEqual(next);
    expect((await matching.getGlobalDefaults(OTHER)).alertThreshold).toBeNull();
  });

  it('keeps the Gone cold days with the Global defaults: set, kept by other patches, null disables', async () => {
    expect((await matching.getGlobalDefaults(USER)).goneColdDays).toBeNull();
    await matching.updateGlobalDefaults(USER, { goneColdDays: 14 });
    expect((await matching.updateGlobalDefaults(USER, { alertThreshold: 5 })).goneColdDays).toBe(
      14,
    );
    expect((await matching.getGlobalDefaults(OTHER)).goneColdDays).toBeNull();
    expect(
      (await matching.updateGlobalDefaults(USER, { goneColdDays: null })).goneColdDays,
    ).toBeNull();
  });

  it('refuses goneColdDays on a Target: it is a Global default only', async () => {
    await expect(
      matching.upsertTarget(USER, { name: 'gc', criteria: { goneColdDays: 5 } }),
    ).rejects.toThrow('goneColdDays');
    expect((await matching.listTargets(USER)).find((t) => t.name === 'gc')).toBeUndefined();
  });

  describe('a run over Jobs', () => {
    beforeAll(async () => {
      await matching.updateGlobalDefaults(USER, {
        exclusionWords: ['Spam'],
        blockedCompanies: ['Blockiert'],
        keywords: null,
        alertThreshold: null,
      });
      await matching.upsertTarget(USER, {
        name: 'cooks',
        criteria: { keywords: ['alpha'], locations: ['Köln'], radiusKm: 20 },
      });
      await matching.upsertTarget(USER, {
        name: 'anything nearby',
        criteria: { keywords: [], locations: ['Köln'], radiusKm: 0 },
      });
      await matching.upsertTarget(USER, {
        name: 'paused',
        paused: true,
        criteria: { keywords: ['alpha'] },
      });
      await matching.upsertTarget(USER, { name: 'race', paused: true }); // out of the way
      await matching.upsertTarget(USER, { name: 'one', paused: true });
    });

    const target = async (name: string): Promise<string> => {
      const t = (await matching.listTargets(USER)).find((x) => x.name === name);
      if (!t) throw new Error('no target ' + name);
      return t.id;
    };

    it('applies the hard filters, then the facts once classified, per Target, and records unknown places', async () => {
      jobs = [
        job(J(1)),
        job(J(2), { title: 'Alpha Spam' }), // global exclusion word
        job(J(3), { company: 'Blockiert GmbH' }), // global blocked company
        job(J(4), { location: 'Berlin' }), // outside the radius
        job(J(5), { location: 'Musterstadt' }), // unknown place: passes, flagged
        job(J(6), { title: 'Beta' }), // no software engineering core: role_family
        job(J(7), { title: 'Webentwickler (Remote)', location: 'Berlin' }), // remote skips the radius
      ];
      // Nothing is classified yet: no candidates, whatever the keywords.
      expect(
        await matching.run(
          USER,
          jobs.map((j) => j.id),
        ),
      ).toEqual({ candidates: 0, scored: 0, tagged: 0 });
      const result = await matching.classify(USER);

      const cooks = (await matching.listJobIds(USER, { targetId: await target('cooks') })).sort();
      // Keywords no longer decide: J5 (unknown place) and J7 (remote) pass beside J1.
      expect(cooks).toEqual([J(1), J(5), J(7)]);
      const nearby = (
        await matching.listJobIds(USER, { targetId: await target('anything nearby') })
      ).sort();
      expect(nearby).toEqual([J(1), J(5), J(7)]);
      expect(result).toMatchObject({ candidates: 6, scored: 6, tagged: 6 });
      expect((await matching.listScores(USER, J(5))).map((s) => s.unknownLocation)).toEqual([
        true,
        true,
      ]);
      expect(await matching.listJobIds(USER, { targetId: await target('paused') })).toEqual([]);
    });

    it('a second run over the same Jobs adds nothing new and counts nothing: they are candidates already', async () => {
      const before = await matching.listJobIds(USER, { targetId: await target('cooks') });
      expect(await matching.run(USER, [J(1), J(5)])).toEqual({
        candidates: 0,
        scored: 0,
        tagged: 0,
      });
      expect(await matching.listJobIds(USER, { targetId: await target('cooks') })).toEqual(before);
    });

    it('skips Jobs with an application status', async () => {
      jobs = [job(J(20)), job(J(21))];
      blocked = new Set([J(20)]);
      await matching.classify(USER);
      await matching.run(USER, [J(20), J(21)]);
      const ids = await matching.listJobIds(USER, { targetId: await target('cooks') });
      expect(ids).toContain(J(21));
      expect(ids).not.toContain(J(20));
      blocked = new Set();
    });

    it('does nothing for no Jobs and for Jobs the loader leaves out (Dismissed, Expired)', async () => {
      const none = { candidates: 0, scored: 0, tagged: 0 };
      expect(await matching.run(USER, [])).toEqual(none);
      jobs = [];
      expect(await matching.run(USER, [J(30)])).toEqual(none);
      expect(await matching.listJobIds(USER, { targetId: await target('cooks') })).not.toContain(
        J(30),
      );
    });

    it('scopes candidates by user', async () => {
      expect(await matching.listJobIds(OTHER, { targetId: await target('cooks') })).toEqual([]);
    });
  });

  describe('searchQueries', () => {
    it('gives one search per keyword and location of each active Target and skips empty ones', async () => {
      const user = '00000000-0000-4000-8000-0000000000aa';
      await matching.updateGlobalDefaults(user, { radiusKm: 7, locations: ['Köln'] });
      await matching.upsertTarget(user, { name: 'a', criteria: { keywords: ['alpha', 'beta'] } });
      await matching.upsertTarget(user, {
        name: 'b',
        criteria: { keywords: ['alpha'], radiusKm: 0 },
      });
      await matching.upsertTarget(user, { name: 'c', paused: true, criteria: { keywords: ['x'] } });
      expect(await matching.searchQueries(user)).toEqual([
        { was: 'alpha', wo: 'Köln', umkreis: 7 },
        { was: 'beta', wo: 'Köln', umkreis: 7 },
        { was: 'alpha', wo: 'Köln', umkreis: 0 },
      ]);

      await matching.updateGlobalDefaults(user, { locations: null, radiusKm: null });
      await matching.upsertTarget(user, { name: 'd', criteria: {} });
      expect(await matching.searchQueries(user)).toEqual([{ was: 'alpha' }, { was: 'beta' }]);
    });

    it('puts saved URL searches first with their own filters, dedupes, and lets a URL-only Target search', async () => {
      const user = '00000000-0000-4000-8000-0000000000f1';
      const A =
        'https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt&umkreis=15&arbeitszeit=tz&angebotsart=1&junk=1';
      await matching.updateGlobalDefaults(user, { bundesagenturSearches: [A] });
      await matching.upsertTarget(user, { name: 'only urls', criteria: {} });
      await matching.upsertTarget(user, {
        name: 'zz words',
        criteria: {
          keywords: ['alpha'],
          bundesagenturSearches: [
            A,
            'https://www.arbeitsagentur.de/jobsuche/suche?was=beta&wo=Beispielburg&umkreis=5',
          ],
        },
      });
      expect(await matching.searchQueries(user)).toEqual([
        { wo: 'Musterstadt', umkreis: 15, arbeitszeit: 'tz', angebotsart: '1' },
        { was: 'beta', wo: 'Beispielburg', umkreis: 5 },
        { was: 'alpha' },
      ]);
    });

    it('never mixes the saved URLs of two users', async () => {
      const u1 = '00000000-0000-4000-8000-0000000000f2';
      const u2 = '00000000-0000-4000-8000-0000000000f3';
      await matching.upsertTarget(u1, {
        name: 't',
        criteria: {
          bundesagenturSearches: ['https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt'],
        },
      });
      await matching.upsertTarget(u2, {
        name: 't',
        criteria: {
          bundesagenturSearches: ['https://www.arbeitsagentur.de/jobsuche/suche?wo=Beispielburg'],
        },
      });
      expect(await matching.searchQueries(u1)).toEqual([{ wo: 'Musterstadt' }]);
      expect(await matching.searchQueries(u2)).toEqual([{ wo: 'Beispielburg' }]);
    });

    it('counts saved URL searches toward the cap, URLs first', async () => {
      const u = '00000000-0000-4000-8000-0000000000f4';
      await matching.upsertTarget(u, {
        name: 'cap',
        criteria: {
          bundesagenturSearches: ['https://www.arbeitsagentur.de/jobsuche/suche?wo=Musterstadt'],
          keywords: Array.from({ length: 50 }, (_, i) => `w${String(i)}`),
        },
      });
      const q = await matching.searchQueries(u);
      expect(q).toHaveLength(MAX_QUERIES);
      expect(q[0]).toEqual({ wo: 'Musterstadt' });
    });

    it('is empty for a user with no Targets', async () => {
      expect(await matching.searchQueries('00000000-0000-4000-8000-0000000000bb')).toEqual([]);
    });
  });

  describe('textQueries', () => {
    it('gives keyword and location pairs of active Targets, radius only with a location, never saved URLs', async () => {
      const user = '00000000-0000-4000-8000-0000000000a1';
      await matching.updateGlobalDefaults(user, { radiusKm: 7, locations: ['Köln'] });
      await matching.upsertTarget(user, { name: 'a', criteria: { keywords: ['alpha', 'beta'] } });
      await matching.upsertTarget(user, {
        name: 'b',
        criteria: {
          keywords: ['alpha'],
          radiusKm: 0,
          bundesagenturSearches: [
            'https://www.arbeitsagentur.de/jobsuche/suche?was=gamma&wo=Musterstadt',
          ],
        },
      });
      await matching.upsertTarget(user, { name: 'c', paused: true, criteria: { keywords: ['x'] } });
      expect(await matching.textQueries(user)).toEqual([
        { keyword: 'alpha', location: 'Köln', radiusKm: 7 },
        { keyword: 'beta', location: 'Köln', radiusKm: 7 },
        { keyword: 'alpha', location: 'Köln', radiusKm: 0 },
      ]);

      await matching.updateGlobalDefaults(user, { locations: null, radiusKm: 9 });
      await matching.upsertTarget(user, { name: 'd', criteria: { locations: ['Musterstadt'] } });
      expect(await matching.textQueries(user)).toEqual([
        { keyword: 'alpha' },
        { keyword: 'beta' },
        { location: 'Musterstadt', radiusKm: 9 },
      ]);
    });

    it('lists a pair once, skips a Target with neither, and is empty for a user with no Targets', async () => {
      const user = '00000000-0000-4000-8000-0000000000a2';
      await matching.upsertTarget(user, {
        name: 'a',
        criteria: { keywords: ['alpha'], radiusKm: null },
      });
      await matching.upsertTarget(user, {
        name: 'b',
        criteria: { keywords: ['alpha'], radiusKm: null },
      });
      await matching.upsertTarget(user, { name: 'c', criteria: {} });
      expect(await matching.textQueries(user)).toEqual([{ keyword: 'alpha' }]);
      expect(await matching.textQueries('00000000-0000-4000-8000-0000000000a3')).toEqual([]);
    });

    it('returns at most MAX_QUERIES pairs', async () => {
      const user = '00000000-0000-4000-8000-0000000000a4';
      await matching.upsertTarget(user, {
        name: 'many',
        criteria: {
          keywords: Array.from({ length: 50 }, (_, i) => `w${String(i)}`),
          locations: ['Köln', 'Berlin'],
        },
      });
      expect(await matching.textQueries(user)).toHaveLength(MAX_QUERIES);
    });
  });

  describe('Global defaults edit', () => {
    const GD = '00000000-0000-4000-8000-0000000000dd';

    it('rematches Targets that inherit: a new default exclusion word drops the Job', async () => {
      jobs = [job(J(80), { title: 'Alpha Spam' }), job(J(81), { title: 'Alpha Plain' })];
      await matching.classify(GD);
      const made = await matching.upsertTarget(GD, {
        name: 'inherits',
        criteria: { keywords: ['alpha'] },
      });
      const ids = () => matching.listJobIds(GD, { targetId: made.id });
      expect((await ids()).sort()).toEqual([J(80), J(81)]);
      await matching.updateGlobalDefaults(GD, { exclusionWords: ['spam'] });
      expect(await ids()).toEqual([J(81)]);
    });
  });

  describe('searchQueries cap', () => {
    it('returns at most MAX_QUERIES searches', async () => {
      const u = '00000000-0000-4000-8000-0000000000ee';
      await matching.upsertTarget(u, {
        name: 'many',
        criteria: {
          keywords: Array.from({ length: 50 }, (_, i) => `w${String(i)}`),
          locations: ['Köln', 'Berlin'],
        },
      });
      expect(await matching.searchQueries(u)).toHaveLength(MAX_QUERIES);
    });
  });

  describe('rematch on upsert_target', () => {
    const REMATCH = '00000000-0000-4000-8000-0000000000cc';
    const ids = (targetId: string) => matching.listJobIds(REMATCH, { targetId });

    it('a Job stored before the Target existed shows up, an edit replaces, pause removes, unpause restores', async () => {
      jobs = [job(J(90), { title: 'Elektriker' }), job(J(91), { title: 'Schreiner' })];
      await matching.classify(REMATCH);
      const made = await matching.upsertTarget(REMATCH, {
        name: 'late',
        criteria: { roleFamilies: ['industrial_controls'] },
      });
      expect(await ids(made.id)).toEqual([J(90)]);

      await matching.upsertTarget(REMATCH, {
        name: 'late',
        criteria: { roleFamilies: ['robotics'] },
      });
      expect(await ids(made.id)).toEqual([J(91)]);

      await matching.upsertTarget(REMATCH, { name: 'late', paused: true });
      expect(await ids(made.id)).toEqual([]);

      await matching.upsertTarget(REMATCH, { name: 'late', paused: false });
      expect(await ids(made.id)).toEqual([J(91)]);
    });

    it('leaves the candidates of other Targets alone and skips Jobs with an application status', async () => {
      jobs = [job(J(92), { title: 'Maler' }), job(J(93), { title: 'Maler Meister' })];
      blocked = new Set([J(93)]);
      await matching.classify(REMATCH);
      const a = await matching.upsertTarget(REMATCH, {
        name: 'a',
        criteria: { roleFamilies: ['frontend'] },
      });
      const b = await matching.upsertTarget(REMATCH, {
        name: 'b',
        criteria: { roleFamilies: ['security'] },
      });
      expect(await ids(a.id)).toEqual([J(92)]);
      expect(await ids(b.id)).toEqual([]);
      blocked = new Set();
      await matching.classify(REMATCH);
      expect((await ids(a.id)).sort()).toEqual([J(92), J(93)]);
      await matching.upsertTarget(REMATCH, { name: 'b', criteria: { roleFamilies: ['frontend'] } });
      expect((await ids(b.id)).sort()).toEqual([J(92), J(93)]);
      expect((await ids(a.id)).sort()).toEqual([J(92), J(93)]);
    });
  });
});
