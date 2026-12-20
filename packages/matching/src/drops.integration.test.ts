import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import type { Ai } from '@job-portal/ai';
import { createMatching, matchingMigrations, type MatchableJob, type Matching } from './index';
import { factsFor } from './testing';

/** A fake model: a Job titled Beta has no software engineering core, every other one is backend. */
const ai: Ai = {
  run: (_user, _feature, prompt, parse) =>
    Promise.resolve({
      value: parse(
        JSON.stringify(
          factsFor(prompt.includes('"title":"Beta"') ? { primaryFamily: 'other' } : {}),
        ),
      ),
      model: 'vendor/model',
      costUsd: null,
      runner: 'openrouter',
      failed: [],
    }),
};

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const J = (n: number): string => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const job = (n: number, over: Partial<MatchableJob> = {}): MatchableJob => ({
  id: J(n),
  title: 'Alpha (m/w/d)',
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: {},
  recency: new Date('2026-01-01'),
  ...over,
});

describe('drop reasons against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let jobs: MatchableJob[] = [];
  let applied = new Set<string>();
  let matching: Matching;
  let targetId: string;

  const reasons = async (filter: { targetId?: string; jobId?: string }, user = USER) =>
    Object.fromEntries((await matching.listDrops(user, filter)).map((d) => [d.jobId, d.reason]));

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [matchingMigrations]);
    handle = createDb(container.getConnectionUri());
    matching = createMatching(handle.db, {
      loadJobs: (_user, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      hasApplication: (_user, ids) => Promise.resolve(new Set(ids.filter((i) => applied.has(i)))),
      ai,
    });
    targetId = (
      await matching.upsertTarget(USER, {
        name: 'drops',
        criteria: {
          exclusionWords: ['spam'],
          locations: ['Köln'],
          radiusKm: 20,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  it('a run records the first reason for each Job that did not become a candidate, awaiting_facts until classified', async () => {
    jobs = [
      job(1),
      job(2, { title: 'Alpha Spam' }),
      job(3, { title: 'Beta' }),
      job(4),
      job(5),
      job(6, { location: 'Berlin' }),
    ];
    applied = new Set([J(5)]);
    await matching.run(
      USER,
      jobs.map((j) => j.id),
    );
    expect(await matching.listJobIds(USER, { targetId })).toEqual([]);
    expect(await reasons({ targetId })).toEqual({
      [J(1)]: 'awaiting_facts',
      [J(2)]: 'exclusion_word',
      [J(3)]: 'awaiting_facts',
      [J(4)]: 'awaiting_facts',
      [J(5)]: 'already_applied',
      [J(6)]: 'too_far',
    });
    await matching.classify(USER);
    expect((await matching.listJobIds(USER, { targetId })).sort()).toEqual([J(1), J(4)]);
    expect(await reasons({ targetId })).toEqual({
      [J(2)]: 'exclusion_word',
      [J(3)]: 'role_family',
      [J(5)]: 'already_applied',
      [J(6)]: 'too_far',
    });
    const [far] = await matching.listDrops(USER, { jobId: J(6) });
    expect(far).toMatchObject({
      targetId,
      targetName: 'drops',
      reason: 'too_far',
      detail: { nearest: 'Köln' },
    });
    expect(far?.evaluatedAt).toBeInstanceOf(Date);
    expect(await matching.listDrops(OTHER, { targetId })).toEqual([]);
  });

  it('a later run never records a drop for a Job that is already a candidate, and classification clears awaiting_facts', async () => {
    // J1 is a candidate; a run that would now drop it leaves it and writes no drop row until a rematch.
    jobs = jobs.map((j) => (j.id === J(1) ? { ...j, title: 'Alpha Spam' } : j));
    await matching.run(USER, [J(1)]);
    expect(await matching.listJobIds(USER, { targetId })).toContain(J(1));
    expect(await reasons({ jobId: J(1) })).toEqual({});
    jobs = [...jobs, job(7)];
    await matching.run(USER, [J(7)]);
    expect(await reasons({ jobId: J(7) })).toEqual({ [J(7)]: 'awaiting_facts' });
    await matching.classify(USER);
    expect(await reasons({ jobId: J(7) })).toEqual({});
    expect(await matching.listJobIds(USER, { targetId })).toContain(J(7));
  });

  it('the upsertTarget rematch replaces the drop rows of the Target', async () => {
    await matching.upsertTarget(USER, { name: 'drops', criteria: { exclusionWords: null } });
    expect(await reasons({ targetId })).toEqual({
      [J(3)]: 'role_family',
      [J(5)]: 'already_applied',
      [J(6)]: 'too_far',
    });
    await matching.upsertTarget(USER, { name: 'drops', paused: true });
    expect(await reasons({ targetId })).toEqual({});
  });

  it('the updateGlobalDefaults rematch rewrites the drop rows of every active Target, a paused one keeps none', async () => {
    const user = '00000000-0000-4000-8000-000000000003';
    jobs = [job(40), job(41, { title: 'Alpha Zeitarbeit' })];
    applied = new Set();
    const a = (await matching.upsertTarget(user, { name: 'a', criteria: { keywords: ['alpha'] } }))
      .id;
    const b = (await matching.upsertTarget(user, { name: 'b', criteria: { keywords: [] } })).id;
    const p = (
      await matching.upsertTarget(user, {
        name: 'p',
        paused: true,
        criteria: { keywords: ['alpha'] },
      })
    ).id;
    await matching.classify(user);
    expect(await reasons({ targetId: a }, user)).toEqual({});
    expect(await reasons({ targetId: b }, user)).toEqual({});
    await matching.updateGlobalDefaults(user, { exclusionWords: ['zeitarbeit'] });
    expect(await reasons({ targetId: a }, user)).toEqual({ [J(41)]: 'exclusion_word' });
    expect(await reasons({ targetId: b }, user)).toEqual({ [J(41)]: 'exclusion_word' });
    expect(await reasons({ targetId: p }, user)).toEqual({});
    await matching.updateGlobalDefaults(user, { exclusionWords: null });
    expect(await reasons({ targetId: a }, user)).toEqual({});
  });
});
