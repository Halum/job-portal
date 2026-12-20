import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { AiError, type Ai } from '@job-portal/ai';
import {
  createMatching,
  matchingMigrations,
  type LanguageRequirement,
  type MatchableJob,
  type Matching,
} from './index';
import { assessmentFor } from './testing';

const USER = '00000000-0000-4000-8000-000000000001';
const J = (n: number): string => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const job = (n: number, over: Partial<MatchableJob> = {}): MatchableJob => ({
  id: J(n),
  title: `Alpha role ${String(n)}`,
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: {},
  recency: new Date(2026, 0, n),
  ...over,
});
const answer = (score: number, languages: LanguageRequirement[] = []): string =>
  JSON.stringify(assessmentFor(score, { languages }));

describe('fit scoring against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let jobs: MatchableJob[] = [];
  let prompts: string[] = [];
  let respond: (prompt: string) => Promise<string> | string;
  let cost: number | null = 0.01;

  const ai: Ai = {
    async run(_user, _feature, prompt, parse) {
      prompts.push(prompt);
      const text = await respond(prompt);
      return {
        value: parse(text),
        model: 'vendor/model',
        costUsd: cost,
        runner: 'openrouter',
        failed: [],
      };
    },
  };
  const make = (deps: { ai?: Ai | null; maxCallsPerPass?: number } = {}): Matching =>
    createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      ...(deps.ai === null ? {} : { ai: deps.ai ?? ai }),
      defaultAlertThreshold: 70,
      ...(deps.maxCallsPerPass === undefined ? {} : { maxCallsPerPass: deps.maxCallsPerPass }),
    });
  let matching: Matching;
  let n = 0;
  /** A fresh Target (so tests do not share candidates) over the current jobs. */
  const target = async (criteria: object = {}): Promise<string> => {
    n += 1;
    return (
      await matching.upsertTarget(USER, {
        name: `t${String(n)}`,
        criteria: { keywords: ['alpha'], ...criteria },
      })
    ).id;
  };
  const scoreOf = async (jobId: string, targetId: string) =>
    (await matching.listScores(USER, jobId)).find((s) => s.targetId === targetId);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [matchingMigrations]);
    handle = createDb(container.getConnectionUri());
    matching = make();
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  const reset = (): void => {
    prompts = [];
    cost = 0.01;
    respond = () => answer(85);
  };

  it('scores each candidate of a Target, tags at or above the threshold and keeps the rest as a stored score', async () => {
    reset();
    jobs = [job(1), job(2)];
    respond = (p) => (p.includes('Alpha role 1') ? answer(75) : answer(60));
    const id = await target();
    const result = await matching.score(USER);
    expect(result).toMatchObject({ scored: 2, tagged: 1, calls: 2, errors: [] });
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(await scoreOf(J(1), id)).toMatchObject({
      score: 75,
      tagged: true,
      reasons: ['r'],
      redFlags: [],
    });
    expect(await scoreOf(J(2), id)).toMatchObject({ score: 60, tagged: false });
    // Scored pairs are not scored again.
    prompts = [];
    expect(await matching.score(USER)).toMatchObject({ scored: 0, calls: 0 });
    expect(prompts).toEqual([]);
  });

  it('the Target threshold, then the Global default, then the configured default decides the tag; 0 is a real threshold', async () => {
    reset();
    jobs = [job(3)];
    respond = () => answer(15);
    const strict = await target({ alertThreshold: 16 });
    const zero = await target({ alertThreshold: 0 });
    await matching.score(USER);
    expect((await scoreOf(J(3), strict))?.tagged).toBe(false);
    expect((await scoreOf(J(3), zero))?.tagged).toBe(true);
    await matching.updateGlobalDefaults(USER, { alertThreshold: 5 });
    const inherits = await target();
    await matching.score(USER);
    expect((await scoreOf(J(3), inherits))?.tagged).toBe(true);
    await matching.updateGlobalDefaults(USER, { alertThreshold: null });
  });

  it('the tag follows the threshold as it is now: editing it retags with no new AI call', async () => {
    reset();
    jobs = [job(70)];
    respond = () => answer(50);
    const id = await target({ alertThreshold: 60 });
    await matching.score(USER);
    const tagged = async (): Promise<boolean | undefined> => (await scoreOf(J(70), id))?.tagged;
    expect(await tagged()).toBe(false);
    expect(await matching.listJobIds(USER, { targetId: id, tagged: true })).toEqual([]);
    expect(await matching.listJobIds(USER, { targetId: id, tagged: false })).toEqual([J(70)]);
    prompts = [];
    await matching.upsertTarget(USER, { name: `t${String(n)}`, criteria: { alertThreshold: 50 } });
    expect(await tagged()).toBe(true);
    expect(await matching.listJobIds(USER, { targetId: id, tagged: true })).toEqual([J(70)]);
    expect(await matching.listJobIds(USER, { targetId: id, tagged: false })).toEqual([]);
    // Back to inheriting: the Global default decides, then the configured default (70).
    await matching.upsertTarget(USER, {
      name: `t${String(n)}`,
      criteria: { alertThreshold: null },
    });
    expect(await tagged()).toBe(false);
    await matching.updateGlobalDefaults(USER, { alertThreshold: 40 });
    expect(await tagged()).toBe(true);
    await matching.updateGlobalDefaults(USER, { alertThreshold: null });
    expect(prompts).toEqual([]);
  });

  it('judges the extracted language requirement in code against the Target ability', async () => {
    reset();
    jobs = [job(4)];
    respond = () =>
      answer(100, [
        { language: 'de', required: 'required', level: 'B2', phrase: 'fliessend Deutsch' },
      ]);
    const cannot = await target({ languageAbility: ['de:A2'] });
    const can = await target({ languageAbility: ['de:C1'] });
    const unknown = await target();
    await matching.score(USER);
    expect(await scoreOf(J(4), cannot)).toMatchObject({
      score: 20,
      tagged: false,
      languageMet: false,
    });
    expect((await scoreOf(J(4), cannot))?.redFlags.join(' ')).toContain('de:B2');
    expect(await scoreOf(J(4), can)).toMatchObject({ score: 100, tagged: true, languageMet: true });
    expect(await scoreOf(J(4), unknown)).toMatchObject({ score: 100, languageMet: null });
    expect((await scoreOf(J(4), cannot))?.languages).toEqual([
      { language: 'de', required: 'required', level: 'B2', phrase: 'fliessend Deutsch' },
    ]);
  });

  it('computes the score from the extracted facts and stores them, with German implied by a German description', async () => {
    reset();
    const german =
      'Wir suchen ab sofort eine Fachkraft für unser Team. Du bist zuverlässig und hast Freude an der Arbeit mit uns.';
    jobs = [
      job(16, {
        raw: {
          job_id: 'id-not-sent',
          job_apply_link: 'https://x.example.invalid',
          job_description: german,
        },
      }),
    ];
    respond = () =>
      JSON.stringify({
        roleMatch: 'related',
        seniority: 'senior',
        employmentType: 'part_time',
        workMode: 'remote',
        inGermany: 'unknown',
        yearsRequired: 3,
        reasons: ['close role'],
        redFlags: [],
        languages: [],
      });
    const english = await target({ languageAbility: ['en:C1'] });
    const noRemote = await target({ remoteAllowed: false });
    await matching.score(USER);
    expect(prompts[0]).toContain('Wir suchen ab sofort');
    expect(prompts[0]).not.toContain('id-not-sent');
    expect(prompts[0]).not.toContain('example.invalid');
    const capped = await scoreOf(J(16), english);
    // related 35 + Germany unknown 10 + any mode 15 = 60, capped at 20 by the implied German B2.
    expect(capped).toMatchObject({
      score: 20,
      languageMet: false,
      languages: [{ language: 'de', required: 'required', level: 'B2', phrase: null }],
      facts: {
        roleMatch: 'related',
        seniority: 'senior',
        employmentType: 'part_time',
        workMode: 'remote',
        inGermany: 'unknown',
        yearsRequired: 3,
        postingLanguage: 'de',
        germanImplied: true,
      },
    });
    expect(capped?.redFlags.join(' ')).toContain('German implied');
    // Remote does not fit a Target that does not want it: 35 + 10, no work mode points.
    expect(await scoreOf(J(16), noRemote)).toMatchObject({ score: 45, languageMet: null });
  });

  it('a failed call leaves the pair unscored, is an error line with its class, and the next pass retries it', async () => {
    reset();
    jobs = [job(5), job(6)];
    const id = await target();
    respond = (p) => {
      if (p.includes('Alpha role 5')) throw new AiError('rate_limit', 'slow down');
      return answer(100);
    };
    const first = await matching.score(USER);
    expect(first).toMatchObject({ scored: 1, tagged: 1, calls: 2 });
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain('rate_limit');
    expect((await scoreOf(J(5), id))?.score).toBeNull();
    expect((await scoreOf(J(6), id))?.score).toBe(100);
    respond = () => answer(50);
    expect(await matching.score(USER)).toMatchObject({ scored: 1, errors: [] });
    expect((await scoreOf(J(5), id))?.score).toBe(50);
  });

  it('scores the oldest candidate first', async () => {
    reset();
    jobs = [job(7)];
    await target();
    // Candidates made by one statement share a time; a later run makes a newer one.
    jobs = [job(7), job(8)];
    await matching.run(USER, [J(8)]);
    await matching.score(USER);
    expect(prompts[0]).toContain('Alpha role 7');
    expect(prompts[1]).toContain('Alpha role 8');
  });

  it('stops a pass after three failures in a row so a dead runner does not burn calls', async () => {
    reset();
    jobs = [job(10), job(11), job(12), job(13), job(14)];
    await target({ keywords: ['alpha'], locations: null });
    respond = () => {
      throw new AiError('auth', 'bad key');
    };
    // Earlier tests left other candidates unscored? No: every earlier pair is scored.
    const result = await matching.score(USER);
    expect(result.calls).toBe(3);
    expect(result.errors.length).toBeGreaterThanOrEqual(1);
    expect(result.errors.join(' ')).toContain('auth');
    reset();
    expect(await matching.score(USER)).toMatchObject({ errors: [] });
  });

  it('an unparseable answer counts as a failure too', async () => {
    reset();
    jobs = [job(15)];
    const id = await target();
    respond = () => 'not json';
    const result = await matching.score(USER);
    expect(result.scored).toBe(0);
    expect((await scoreOf(J(15), id))?.score).toBeNull();
    reset();
    await matching.score(USER);
  });

  it('two workers never score the same pair twice at once', async () => {
    reset();
    jobs = [job(20), job(21), job(22), job(23), job(24), job(25)];
    await target();
    respond = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return answer(75);
    };
    const [a, b] = await Promise.all([make().score(USER), make().score(USER)]);
    expect(a.scored + b.scored).toBe(6);
    expect(prompts).toHaveLength(6);
    expect(new Set(prompts).size).toBe(6);
  });

  it('skips paused Targets and Jobs that Matching may no longer look at', async () => {
    reset();
    jobs = [job(30), job(31)];
    const paused = await target();
    await matching.upsertTarget(USER, { name: `t${String(n)}`, paused: true });
    await matching.score(USER); // scores the pair for the Target above? it is paused, so no
    expect(prompts).toEqual([]);
    await matching.upsertTarget(USER, { name: `t${String(n)}`, paused: false });
    jobs = [job(31)]; // 30 is Dismissed: Discovery no longer serves it
    const result = await matching.score(USER);
    expect(result.calls).toBe(1);
    expect(await scoreOf(J(30), paused)).toMatchObject({ score: null });
  });

  it('keeps scores when a Target is edited and its candidates are replaced, and never scores them again', async () => {
    reset();
    jobs = [job(40)];
    const id = await target();
    await matching.score(USER);
    await matching.upsertTarget(USER, { name: `t${String(n)}`, criteria: { radiusKm: 50 } });
    prompts = [];
    await matching.score(USER);
    expect(prompts).toEqual([]);
    expect((await scoreOf(J(40), id))?.score).toBe(85);
  });

  it('shows per-Target scores with the unknown-location flag, and filters ids by minimum score', async () => {
    reset();
    jobs = [job(50, { location: 'Atlantis' }), job(51)];
    respond = (p) => (p.includes('role 50') ? answer(85) : answer(40));
    const id = await target({ locations: ['Köln'], radiusKm: 10 });
    await matching.score(USER);
    const forJob = (await matching.listScores(USER, J(50))).find((s) => s.targetId === id);
    expect(forJob).toMatchObject({ score: 85, tagged: true, unknownLocation: true });
    expect((await matching.listScores(USER, J(51))).find((s) => s.targetId === id)).toMatchObject({
      unknownLocation: false,
    });
    expect(await matching.listJobIds(USER, { targetId: id, minScore: 85 })).toEqual([J(50)]);
    expect((await matching.listJobIds(USER, { targetId: id, minScore: 0 })).sort()).toEqual([
      J(50),
      J(51),
    ]);
    expect(await matching.listJobIds(USER, { targetId: id, minScore: 86 })).toEqual([]);
    expect((await matching.listJobIds(USER, { targetId: id })).sort()).toEqual([J(50), J(51)]);
  });

  it('with no AI configured nothing is scored', async () => {
    reset();
    jobs = [job(60)];
    const plain = make({ ai: null });
    await target();
    expect(await plain.score(USER)).toEqual({
      scored: 0,
      tagged: 0,
      rejections: 0,
      calls: 0,
      costUsd: null,
      errors: [],
    });
  });

  it('a call that reports no cost adds nothing to the cost', async () => {
    reset();
    cost = null;
    jobs = [job(61)];
    await target();
    expect((await matching.score(USER)).costUsd).toBeNull(); // unknown, not 0
  });

  it('pairs whose answer is never usable do not starve the newer ones', async () => {
    reset();
    jobs = [
      job(80, { title: 'Zeta poison 80' }),
      job(81, { title: 'Zeta poison 81' }),
      job(82, { title: 'Zeta poison 82' }),
    ];
    const id = await target({ keywords: ['zeta'] });
    // Newer candidates, made by a later run.
    jobs = [...jobs, job(83, { title: 'Zeta good 83' }), job(84, { title: 'Zeta good 84' })];
    await matching.run(USER, [J(83), J(84)]);
    respond = (p) => {
      if (p.includes('poison')) throw new AiError('bad_output', 'not json');
      return answer(100);
    };
    // Three bad pairs in a row are per-pair failures, so the pass goes on and scores the good ones.
    const first = await matching.score(USER);
    expect(first).toMatchObject({ scored: 2, calls: 5 });
    expect(first.errors).toHaveLength(3);
    expect((await scoreOf(J(83), id))?.score).toBe(100);
    expect((await scoreOf(J(81), id))?.score).toBeNull();
    // A newer pair goes before the ones that already failed (fewest attempts first).
    jobs = [...jobs, job(85, { title: 'Zeta good 85' })];
    await matching.run(USER, [J(85)]);
    prompts = [];
    await matching.score(USER);
    expect(prompts[0]).toContain('good 85');
    expect(prompts).toHaveLength(4);
  });

  it('a pass makes at most maxCallsPerPass calls and leaves the rest for the next pass, oldest first', async () => {
    reset();
    jobs = [job(90), job(91), job(92), job(93), job(94)];
    const id = await target();
    const capped = make({ maxCallsPerPass: 2 });
    expect(await capped.score(USER)).toMatchObject({ scored: 2, calls: 2 });
    expect(prompts).toHaveLength(2);
    expect(await capped.score(USER)).toMatchObject({ scored: 2, calls: 2 });
    expect(await capped.score(USER)).toMatchObject({ scored: 1, calls: 1 });
    expect(await capped.score(USER)).toMatchObject({ scored: 0, calls: 0 });
    expect(new Set(prompts).size).toBe(5);
    expect((await scoreOf(J(94), id))?.score).toBe(85);
  });

  it("another user's Jobs and scores are invisible, and their scoring pass touches nothing of ours", async () => {
    reset();
    jobs = [job(95)];
    const id = await target();
    await matching.score(USER);
    const OTHER = '00000000-0000-4000-8000-000000000002';
    expect(await matching.listScores(OTHER, J(95))).toEqual([]);
    expect(await matching.listJobIds(OTHER, { targetId: id, minScore: 0 })).toEqual([]);
    expect(await matching.listJobIds(OTHER, { targetId: id, tagged: true })).toEqual([]);
    prompts = [];
    expect(await matching.score(OTHER)).toMatchObject({ scored: 0, calls: 0 });
    expect(prompts).toEqual([]);
  });
});
