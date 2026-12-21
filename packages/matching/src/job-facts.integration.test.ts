import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { AiError, type Ai, type AiFeature, type FailedAttempt } from '@job-portal/ai';
import { createMatching, matchingMigrations, type MatchableJob, type Matching } from './index';
import { factsFor } from './testing';

const USER = '00000000-0000-4000-8000-000000000001';
const J = (n: number): string => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;
const job = (n: number, over: Partial<MatchableJob> = {}): MatchableJob => ({
  id: J(n),
  title: `Gamma role ${String(n)}`,
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: { job_description: `Posting number ${String(n)}.` },
  recency: new Date(2026, 0, n),
  ...over,
});

describe('Job facts classification against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let jobs: MatchableJob[] = [];
  let applied = new Set<string>();
  let calls: { feature: AiFeature; prompt: string }[] = [];
  let respond: (prompt: string) => Promise<string> | string;
  /** Attempts that failed before the answer, as Ai.run reports a backup that answered. */
  let failed: FailedAttempt[] = [];

  /** Behaves like createAi: an answer parse rejects is a bad_output AiError. */
  const ai: Ai = {
    async run(_user, feature, prompt, parse) {
      calls.push({ feature, prompt });
      const text = await respond(prompt);
      let value;
      try {
        value = parse(text);
      } catch {
        throw new AiError('bad_output', 'the answer did not match the expected shape');
      }
      return { value, runner: 'openrouter', model: 'vendor/model', costUsd: 0.01, failed };
    },
  };
  const make = (maxCallsPerPass?: number): Matching =>
    createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      hasApplication: (_u, ids) => Promise.resolve(new Set(ids.filter((id) => applied.has(id)))),
      ai,
      ...(maxCallsPerPass === undefined ? {} : { maxCallsPerPass }),
    });
  const answer = (over: Parameters<typeof factsFor>[0] = {}): string =>
    JSON.stringify(factsFor(over));
  const titleOf = (prompt: string): string => /Gamma role \d+/.exec(prompt)?.[0] ?? '';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [matchingMigrations]);
    handle = createDb(container.getConnectionUri());
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  const reset = (list: MatchableJob[]): void => {
    jobs = list;
    applied = new Set();
    calls = [];
    failed = [];
    respond = () => answer();
  };

  it('classifies each Job once with a blind prompt and shows the facts with runner, model and time', async () => {
    reset([
      job(1, {
        raw: {
          job_description:
            'Wir suchen dich für unser Team und du arbeitest mit uns an der Plattform, die wir bauen.',
        },
      }),
      job(2),
    ]);
    const matching = make();
    await matching.upsertTarget(USER, {
      name: 'facts-blind',
      criteria: { keywords: ['zebrakeyword'] },
    });
    calls = [];
    respond = (p) =>
      titleOf(p) === 'Gamma role 1'
        ? answer({ primaryFamily: 'ai_ml', secondaryFamilies: ['backend'], employmentType: 'gig' })
        : answer({ primaryFamily: 'other', inGermany: 'no' });
    const before = new Date();
    const result = await matching.classify(USER);
    expect(result).toMatchObject({ classified: 2, calls: 2, errors: [] });
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(calls.map((c) => c.feature)).toEqual(['job_facts', 'job_facts']);
    for (const { prompt } of calls) {
      expect(prompt).not.toContain('zebrakeyword');
      expect(prompt).not.toContain(J(1));
      expect(prompt).toContain('business_automation');
      expect(prompt).toContain('talent_pool');
    }
    const one = await matching.getJobFacts(USER, J(1));
    expect(one).toMatchObject({
      runner: 'openrouter',
      model: 'vendor/model',
      facts: {
        primaryFamily: 'ai_ml',
        secondaryFamilies: ['backend'],
        employmentType: 'gig',
        postingLanguage: 'de',
        germanImplied: true,
      },
    });
    expect(one?.classifiedAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect((await matching.getJobFacts(USER, J(2)))?.facts).toMatchObject({
      primaryFamily: 'other',
      inGermany: 'no',
      germanImplied: false,
    });
    calls = [];
    expect(await matching.classify(USER)).toMatchObject({ classified: 0, calls: 0 });
    expect(calls).toEqual([]);
  });

  it('never sends ids or links from the raw record when the Source sends no description', async () => {
    reset([
      job(5, {
        raw: { refnr: 'REF-12345-ZZ', externeUrl: 'https://jobs.example.invalid/offer/987' },
      }),
    ]);
    await make().classify(USER);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain('Gamma role 5');
    expect(calls[0]?.prompt).not.toContain('REF-12345-ZZ');
    expect(calls[0]?.prompt).not.toContain('jobs.example.invalid');
  });

  it('when the backup answers, the Job is classified and the failed primary attempt still writes its line', async () => {
    reset([job(7)]);
    failed = [{ runner: 'tokenharbor', errorClass: 'rate_limit' }];
    const result = await make().classify(USER);
    expect(result).toMatchObject({ classified: 1, calls: 1 });
    expect(result.errors).toEqual(['job facts failed (rate_limit) on tokenharbor for a Job']);
    expect(await make().getJobFacts(USER, J(7))).toMatchObject({ runner: 'openrouter' });
  });

  it('when primary and backup both fail, each attempt writes its line and the Job stays unclassified', async () => {
    reset([job(8)]);
    respond = () =>
      Promise.reject(
        new AiError('timeout', 'no answer', undefined, [
          { runner: 'tokenharbor', errorClass: 'rate_limit' },
          { runner: 'openrouter', errorClass: 'timeout' },
        ]),
      );
    const result = await make(1).classify(USER);
    expect(result.errors).toEqual([
      'job facts failed (rate_limit) on tokenharbor for a Job',
      'job facts failed (timeout) on openrouter for a Job',
    ]);
    expect(await make().getJobFacts(USER, J(8))).toBeNull();
  });

  it('never classifies a Job with an application status', async () => {
    reset([job(10), job(11)]);
    applied = new Set([J(10)]);
    const matching = make();
    expect(await matching.classify(USER)).toMatchObject({ classified: 1, calls: 1 });
    expect(await matching.getJobFacts(USER, J(10))).toBeNull();
    expect(await matching.getJobFacts(USER, J(11))).not.toBeNull();
  });

  it('an unusable answer leaves the Job unclassified, raises its attempts and puts it behind the others on the next run', async () => {
    reset([job(20), job(21)]);
    const matching = make(1);
    // The oldest Job goes first; its answer names a secondary family outside the list.
    respond = () => JSON.stringify({ ...factsFor(), secondaryFamilies: ['cooking'] });
    const first = await matching.classify(USER);
    expect(first).toMatchObject({ classified: 0, calls: 1 });
    expect(first.errors).toEqual(['job facts failed (bad_output) for a Job']);
    expect(titleOf(calls[0]?.prompt ?? '')).toBe('Gamma role 20');
    expect(await matching.getJobFacts(USER, J(20))).toBeNull();
    respond = () => answer();
    calls = [];
    await matching.classify(USER);
    expect(titleOf(calls[0]?.prompt ?? '')).toBe('Gamma role 21');
    calls = [];
    expect(await matching.classify(USER)).toMatchObject({ classified: 1 });
    expect(titleOf(calls[0]?.prompt ?? '')).toBe('Gamma role 20');
  });

  it('rejects answers outside the closed choices', async () => {
    reset([job(25)]);
    const matching = make();
    for (const bad of [{ primaryFamily: 'marketing' }, { employmentType: 'freelance' }]) {
      respond = () => JSON.stringify({ ...factsFor(), ...bad });
      expect((await matching.classify(USER)).errors).toEqual([
        'job facts failed (bad_output) for a Job',
      ]);
    }
    expect(await matching.getJobFacts(USER, J(25))).toBeNull();
  });

  it('stores an answer naming 6 languages with 5, the required and German ones first', async () => {
    reset([job(26)]);
    const matching = make();
    const lang = (language: string, required: string) => ({
      language,
      required,
      level: null,
      phrase: null,
    });
    respond = () =>
      JSON.stringify({
        ...factsFor(),
        languages: ['fr', 'es', 'de', 'it', 'nl']
          .map((l) => lang(l, 'optional'))
          .concat(lang('en', 'required')),
      });
    expect(await matching.classify(USER)).toMatchObject({ classified: 1, errors: [] });
    expect(
      (await matching.getJobFacts(USER, J(26)))?.facts.languages.map((l) => l.language),
    ).toEqual(['en', 'de', 'fr', 'es', 'it']);
  });

  it('stops after the per-run call limit and picks the rest up on the next run', async () => {
    reset([job(30), job(31), job(32)]);
    const matching = make(2);
    expect(await matching.classify(USER)).toMatchObject({ classified: 2, calls: 2 });
    expect(await matching.classify(USER)).toMatchObject({ classified: 1, calls: 1 });
  });

  it('stops after three runner-wide failures in a row without raising attempts', async () => {
    reset([job(40), job(41), job(42), job(43)]);
    const matching = make();
    respond = () => Promise.reject(new AiError('rate_limit', 'slow down'));
    const result = await matching.classify(USER);
    expect(result).toMatchObject({ classified: 0, calls: 3 });
    expect(result.errors).toEqual(Array(3).fill('job facts failed (rate_limit) for a Job'));
    // No attempt was counted, so the oldest still goes first once the runner is back.
    respond = () => answer();
    calls = [];
    await make(1).classify(USER);
    expect(titleOf(calls[0]?.prompt ?? '')).toBe('Gamma role 40');
  });

  it('two workers never classify the same Job', async () => {
    reset([job(50), job(51), job(52), job(53)]);
    respond = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return answer();
    };
    const [a, b] = await Promise.all([make().classify(USER), make().classify(USER)]);
    expect(a.classified + b.classified).toBe(4);
    expect(calls.map((c) => titleOf(c.prompt)).sort()).toEqual([
      'Gamma role 50',
      'Gamma role 51',
      'Gamma role 52',
      'Gamma role 53',
    ]);
  });
});
