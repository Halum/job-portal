import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import type { Ai } from '@job-portal/ai';
import {
  createMatching,
  matchingMigrations,
  type JobFactsAnswer,
  type MatchableJob,
  type Matching,
} from './index';
import { factsFor } from './testing';

const USER = '00000000-0000-4000-8000-000000000001';
const J = (n: number): string => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const job = (n: number, over: Partial<MatchableJob> = {}): MatchableJob => ({
  id: J(n),
  title: `Alpha role ${String(n)}`,
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: { job_description: `Posting number ${String(n)}.` },
  recency: new Date(2026, 0, n),
  ...over,
});

describe('fact-based matching and the fit score against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let jobs: MatchableJob[] = [];
  let calls = 0;
  /** The Job facts the fake model answers for each Job number; the default facts otherwise. */
  let factsByJob: Record<number, Partial<JobFactsAnswer>> = {};

  const ai: Ai = {
    run(_user, _feature, prompt, parse) {
      calls += 1;
      const num = Number(/Alpha role (\d+)/.exec(prompt)?.[1]);
      return Promise.resolve({
        value: parse(JSON.stringify(factsFor(factsByJob[num] ?? {}))),
        model: 'vendor/model',
        costUsd: null,
        runner: 'openrouter',
        failed: [],
      });
    },
  };
  let matching: Matching;
  let n = 0;
  /** A fresh Target, so tests do not share candidates. */
  const target = async (criteria: object = {}): Promise<{ id: string; name: string }> => {
    n += 1;
    const name = `t${String(n)}`;
    return { id: (await matching.upsertTarget(USER, { name, criteria })).id, name };
  };
  const scoreOf = async (jobId: string, targetId: string) =>
    (await matching.listScores(USER, jobId)).find((s) => s.targetId === targetId);
  const dropOf = async (jobId: string, targetId: string) =>
    (await matching.listDrops(USER, { jobId, targetId }))[0];
  const setJobs = (list: MatchableJob[], facts: Record<number, Partial<JobFactsAnswer>> = {}) => {
    jobs = list;
    factsByJob = facts;
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [matchingMigrations]);
    handle = createDb(container.getConnectionUri());
    matching = createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      ai,
      defaultAlertThreshold: 70,
    });
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  it('a Job is awaiting_facts until classified, then becomes a candidate with its score; no fit score AI call', async () => {
    setJobs([job(1), job(2)], { 2: { inGermany: 'unknown' } });
    const t = await target();
    expect(await dropOf(J(1), t.id)).toMatchObject({ reason: 'awaiting_facts', detail: null });
    expect(await matching.run(USER, [J(1), J(2)])).toEqual({ candidates: 0, scored: 0, tagged: 0 });
    calls = 0;
    const result = await matching.classify(USER);
    // One call per Job, whatever the number of Targets.
    expect(result).toMatchObject({ classified: 2, calls: 2, candidates: 2, scored: 2, tagged: 2 });
    expect(calls).toBe(2);
    expect(await scoreOf(J(1), t.id)).toMatchObject({
      score: 100,
      tagged: true,
      reasons: ['r'],
      redFlags: [],
    });
    expect(await scoreOf(J(2), t.id)).toMatchObject({ score: 85, tagged: true });
    expect(await dropOf(J(1), t.id)).toBeUndefined();
    expect(await matching.listJobIds(USER, { targetId: t.id })).toEqual(
      expect.arrayContaining([J(1), J(2)]),
    );
  });

  it('a new Target gets its candidates and scores at once from the stored facts, with no AI call', async () => {
    setJobs([job(3)], { 3: { primaryFamily: 'devops_platform', secondaryFamilies: ['ai_ml'] } });
    await matching.classify(USER);
    calls = 0;
    const primary = await target({ roleFamilies: ['devops_platform'] });
    const secondary = await target({ roleFamilies: ['ai_ml'] });
    const none = await target({ roleFamilies: ['frontend'] });
    expect(calls).toBe(0);
    expect((await scoreOf(J(3), primary.id))?.score).toBe(100);
    expect((await scoreOf(J(3), secondary.id))?.score).toBe(80);
    expect(await scoreOf(J(3), none.id)).toBeUndefined();
    expect(await dropOf(J(3), none.id)).toMatchObject({
      reason: 'role_family',
      detail: { primaryFamily: 'devops_platform', secondaryFamilies: ['ai_ml'] },
    });
  });

  it('drops by the facts with each reason, and passes unknown employment type and seniority', async () => {
    setJobs([job(4), job(5), job(6), job(7), job(8), job(9)], {
      4: { inGermany: 'no' },
      5: { employmentType: 'talent_pool' },
      6: { employmentType: 'gig' },
      7: { primaryFamily: 'other' },
      8: { languages: [{ language: 'de', required: 'required', level: 'C1', phrase: null }] },
      9: { employmentType: 'unknown', seniority: 'unknown' },
    });
    const t = await target({ languageAbility: ['de:B1'] });
    await matching.classify(USER);
    expect(await dropOf(J(4), t.id)).toMatchObject({ reason: 'not_in_germany', detail: null });
    expect(await dropOf(J(5), t.id)).toMatchObject({
      reason: 'employment_type',
      detail: { employmentType: 'talent_pool' },
    });
    expect(await dropOf(J(6), t.id)).toMatchObject({ reason: 'employment_type' });
    expect(await dropOf(J(7), t.id)).toMatchObject({ reason: 'role_family' });
    expect(await dropOf(J(8), t.id)).toMatchObject({
      reason: 'language',
      detail: { unmet: ['de:C1'] },
    });
    expect(await scoreOf(J(9), t.id)).toMatchObject({ score: 93 });
    // gig, talent_pool and other pass a Target that lists them.
    const gigs = await target({
      employmentTypes: ['gig', 'talent_pool'],
      roleFamilies: ['backend', 'other'],
    });
    for (const num of [5, 6]) expect((await scoreOf(J(num), gigs.id))?.score).toBe(100);
    expect(await dropOf(J(7), gigs.id)).toMatchObject({ reason: 'employment_type' });
  });

  it('a Target edit rewrites candidates, drops and scores; raising the language level brings language drops back', async () => {
    setJobs([job(10), job(11)], {
      10: { seniority: 'senior' },
      11: { languages: [{ language: 'de', required: 'required', level: 'B2', phrase: null }] },
    });
    const t = await target({ languageAbility: ['de:A2'] });
    await matching.classify(USER);
    expect((await scoreOf(J(10), t.id))?.score).toBe(100);
    expect(await dropOf(J(11), t.id)).toMatchObject({ reason: 'language' });
    calls = 0;
    await matching.upsertTarget(USER, {
      name: t.name,
      criteria: { seniorities: ['junior'], languageAbility: ['de:B2'] },
    });
    expect(calls).toBe(0);
    expect((await scoreOf(J(10), t.id))?.score).toBe(85);
    expect(await dropOf(J(11), t.id)).toBeUndefined();
    expect((await scoreOf(J(11), t.id))?.score).toBe(85);
  });

  it('a Global defaults edit rematches every Target and rewrites its scores', async () => {
    setJobs([job(12)], { 12: { workMode: 'remote' } });
    const t = await target();
    await matching.classify(USER);
    expect((await scoreOf(J(12), t.id))?.score).toBe(100);
    await matching.updateGlobalDefaults(USER, { remoteAllowed: false });
    // The work mode no longer fits the remote setting.
    expect((await scoreOf(J(12), t.id))?.score).toBe(90);
    await matching.updateGlobalDefaults(USER, { remoteAllowed: null, seniorities: ['lead'] });
    expect((await scoreOf(J(12), t.id))?.score).toBe(85);
    await matching.updateGlobalDefaults(USER, { seniorities: null });
  });

  it('run scores a Job that is already classified (a new Posting of a known Job)', async () => {
    setJobs([job(13)]);
    await matching.classify(USER);
    const t = await target({ roleFamilies: ['frontend'] });
    await matching.upsertTarget(USER, { name: t.name, paused: true });
    await matching.upsertTarget(USER, {
      name: t.name,
      paused: false,
      criteria: { roleFamilies: null },
    });
    expect((await scoreOf(J(13), t.id))?.score).toBe(100);
    const fresh = await target();
    // Creating the Target matched it already, so a run over the same Job adds nothing.
    expect(await matching.run(USER, [J(13)])).toMatchObject({ candidates: 0 });
    expect((await scoreOf(J(13), fresh.id))?.score).toBe(100);
  });

  it('the Target threshold, then the Global default, then the configured default decides the tag; 0 is a real threshold', async () => {
    setJobs([job(14)], { 14: { inGermany: 'unknown', seniority: 'unknown' } }); // 50 + 10 + 10 + 8 = 78
    await matching.classify(USER);
    const strict = await target({ alertThreshold: 79 });
    const zero = await target({ alertThreshold: 0 });
    const inherits = await target();
    expect((await scoreOf(J(14), strict.id))?.tagged).toBe(false);
    expect((await scoreOf(J(14), zero.id))?.tagged).toBe(true);
    expect((await scoreOf(J(14), inherits.id))?.tagged).toBe(true);
    await matching.updateGlobalDefaults(USER, { alertThreshold: 80 });
    expect((await scoreOf(J(14), inherits.id))?.tagged).toBe(false);
    expect(await matching.listJobIds(USER, { targetId: inherits.id, tagged: false })).toEqual([
      J(14),
    ]);
    expect(await matching.listJobIds(USER, { targetId: inherits.id, minScore: 78 })).toEqual([
      J(14),
    ]);
    expect(await matching.listJobIds(USER, { targetId: inherits.id, minScore: 79 })).toEqual([]);
    await matching.updateGlobalDefaults(USER, { alertThreshold: null });
  });
});
