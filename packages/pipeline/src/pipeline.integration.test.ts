import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import {
  createDiscovery,
  discoveryMigrations,
  type PollResult,
  type Source,
} from '@job-portal/discovery';
import { emptyClassifyResult, type ClassifyResult } from '@job-portal/matching';
import { createPipeline, pipelineMigrations } from './index';

/** A classification step result with the given counts. */
const classified = (over: Partial<ClassifyResult>): Promise<ClassifyResult> =>
  Promise.resolve({ ...emptyClassifyResult(), ...over });

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER_USER = '00000000-0000-4000-8000-000000000002';

describe('pipeline against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let poll: (userId: string, sourceId: string) => Promise<PollResult>;
  const pipeline = (): ReturnType<typeof createPipeline> =>
    createPipeline(handle.db, { poll: (u, s) => poll(u, s) });

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [
      pipelineMigrations,
      discoveryMigrations,
    ]);
    handle = createDb(container.getConnectionUri());
  });

  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  it('records a completed run with its counts', async () => {
    poll = () => Promise.resolve({ fetched: 5, newPostings: 3, jobIds: [], errors: [] });
    const run = await pipeline().execute(USER, 'src-a');
    expect(run).toMatchObject({
      sourceId: 'src-a',
      status: 'completed',
      fetched: 5,
      newPostings: 3,
      errors: [],
    });
    expect(run?.finishedAt).toBeInstanceOf(Date);
    expect(await pipeline().listRuns(USER, 10)).toContainEqual(run);
  });

  it('runs Matching over the Jobs the poll created and records its candidates as prerankPassed', async () => {
    poll = () => Promise.resolve({ fetched: 3, newPostings: 2, jobIds: ['j1', 'j2'], errors: [] });
    const seen: string[][] = [];
    const matched = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        matching: {
          run: (_user, ids) => {
            seen.push(ids);
            return Promise.resolve({ candidates: 4, scored: 3, tagged: 1 });
          },
        },
      },
    );
    const run = await matched.execute(USER, 'src-m1');
    expect(seen).toEqual([['j1', 'j2']]);
    expect(run).toMatchObject({
      status: 'completed',
      fetched: 3,
      prerankPassed: 4,
      scored: 3,
      tagged: 1,
    });
    expect((await matched.listRuns(USER, 50)).find((r) => r.sourceId === 'src-m1')).toMatchObject({
      prerankPassed: 4,
    });
  });

  it('sums the candidates and scores of the matching and job_facts steps, even when the poll found nothing new', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const scored = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        matching: { run: () => Promise.resolve({ candidates: 2, scored: 2, tagged: 1 }) },
        jobFacts: {
          classify: () =>
            classified({
              classified: 3,
              candidates: 3,
              scored: 3,
              tagged: 2,
              rejections: 1,
              calls: 4,
              costUsd: 0.07,
            }),
        },
      },
    );
    const run = await scored.execute(USER, 'src-s1');
    expect(run).toMatchObject({
      status: 'completed',
      prerankPassed: 5,
      scored: 5,
      tagged: 3,
      classified: 3,
      aiRejections: 1,
      aiCalls: 4,
      aiCostUsd: 0.07,
    });
    expect((await scored.listRuns(USER, 50)).find((r) => r.sourceId === 'src-s1')).toMatchObject({
      prerankPassed: 5,
      aiRejections: 1,
      aiCalls: 4,
    });
  });

  it('classifies Jobs into Job facts after the merge check, records the count and opens the AI failure type of a failed call', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const order: string[] = [];
    let failing: string[] = [];
    const classifying = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        aiMerge: {
          run: () => {
            order.push('ai_merge');
            return Promise.resolve({ asked: 1, calls: 1, items: 0, costUsd: 0.01, errors: [] });
          },
        },
        jobFacts: {
          classify: () => {
            order.push('job_facts');
            return classified({
              classified: 2,
              calls: 3,
              costUsd: 0.03,
              errors: ['job facts failed (rate_limit) for a Job'],
            });
          },
        },
        notifications: {
          afterRun: (_u, seen) => {
            failing = seen.failing;
            return Promise.resolve({ digestSent: false, alertsSent: 0, unsent: 0 });
          },
        },
        aiRunnerName: 'openrouter',
      },
    );
    const run = await classifying.execute(USER, 'src-f1');
    expect(order).toEqual(['ai_merge', 'job_facts']);
    expect(run).toMatchObject({
      status: 'completed_with_errors',
      classified: 2,
      aiCalls: 4,
      errors: ['job facts failed (rate_limit) for a Job'],
    });
    expect(run?.aiCostUsd).toBeCloseTo(0.04);
    expect(failing).toEqual(['ai:openrouter:rate_limit']);
    expect(
      (await classifying.listRuns(USER, 50)).find((r) => r.sourceId === 'src-f1'),
    ).toMatchObject({
      classified: 2,
    });
  });

  it('a classification crash is an error line, not a failed run', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const run = await createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      { jobFacts: { classify: () => Promise.reject(new Error('db down')) } },
    ).execute(USER, 'src-f2');
    expect(run).toMatchObject({
      status: 'completed_with_errors',
      errors: ['job facts failed: db down'],
    });
  });

  it('runs the AI merge check after the poll and adds its calls and cost to the run', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const merged = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        aiMerge: {
          run: () => Promise.resolve({ asked: 2, calls: 2, items: 1, costUsd: 0.02, errors: [] }),
        },
        jobFacts: { classify: () => classified({ classified: 1, calls: 1, costUsd: 0.05 }) },
      },
    );
    const run = await merged.execute(USER, 'src-m1');
    expect(run).toMatchObject({ status: 'completed', aiMergeItems: 1, aiCalls: 3 });
    expect(run?.aiCostUsd).toBeCloseTo(0.07);
    expect(await merged.listRuns(USER, 50)).toContainEqual(run);
  });

  it('merge errors and crashes are error lines, a merge-only cost is kept, no cost stays unknown', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const failing = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        aiMerge: {
          run: () =>
            Promise.resolve({
              asked: 1,
              calls: 1,
              items: 0,
              costUsd: 0.01,
              errors: ['AI merge check failed (cap) for a pair of Jobs'],
            }),
        },
      },
    );
    const run = await failing.execute(USER, 'src-m2');
    expect(run).toMatchObject({ status: 'completed_with_errors', aiCalls: 1, aiCostUsd: 0.01 });
    expect(run?.errors).toEqual(['AI merge check failed (cap) for a pair of Jobs']);

    const crashing = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      { aiMerge: { run: () => Promise.reject(new Error('db down')) } },
    );
    const crashed = await crashing.execute(USER, 'src-m3');
    expect(crashed).toMatchObject({
      status: 'completed_with_errors',
      aiMergeItems: 0,
      aiCostUsd: null,
    });
    expect(crashed?.errors).toEqual(['AI merge failed: db down']);
  });

  it('a failed AI call ends the run completed with errors and keeps the other counts', async () => {
    poll = () => Promise.resolve({ fetched: 1, newPostings: 1, jobIds: ['j1'], errors: [] });
    const scored = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        jobFacts: {
          classify: () =>
            classified({
              classified: 1,
              candidates: 1,
              scored: 1,
              calls: 2,
              costUsd: 0,
              errors: ['job facts failed (rate_limit) for a Job'],
            }),
        },
      },
    );
    const run = await scored.execute(USER, 'src-s2');
    expect(run).toMatchObject({
      status: 'completed_with_errors',
      fetched: 1,
      scored: 1,
      aiCalls: 2,
    });
    expect(run?.errors).toEqual(['job facts failed (rate_limit) for a Job']);
  });

  it('a run whose AI calls reported no cost has an unknown cost, not 0', async () => {
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    const scored = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      {
        jobFacts: {
          classify: () => classified({ classified: 1, candidates: 1, scored: 1, calls: 1 }),
        },
      },
    );
    expect(await scored.execute(USER, 'src-s4')).toMatchObject({ scored: 1, aiCostUsd: null });
    const none = createPipeline(handle.db, { poll: (u, s) => poll(u, s) });
    expect(await none.execute(USER, 'src-s5')).toMatchObject({ scored: 0, aiCostUsd: null });
  });

  it('a Matching failure is an error line: the run keeps its fetch counts and ends with errors', async () => {
    poll = () => Promise.resolve({ fetched: 3, newPostings: 2, jobIds: ['j1'], errors: [] });
    const matched = createPipeline(
      handle.db,
      { poll: (u, s) => poll(u, s) },
      { matching: { run: () => Promise.reject(new Error('boom')) } },
    );
    expect(await matched.execute(USER, 'src-m2')).toMatchObject({
      status: 'completed_with_errors',
      fetched: 3,
      newPostings: 2,
      prerankPassed: 0,
      errors: ['matching failed: boom'],
    });
  });

  it('ends "completed with errors" when the source reports errors', async () => {
    poll = () => Promise.resolve({ fetched: 2, newPostings: 1, jobIds: [], errors: ['bad entry'] });
    const run = await pipeline().execute(USER, 'src-b');
    expect(run).toMatchObject({ status: 'completed_with_errors', errors: ['bad entry'] });
  });

  const oneListing = (id: string, title: string): Source => ({
    id: 'real',
    fetch: () =>
      Promise.resolve({
        postings: [
          {
            sourcePostingId: id,
            title,
            company: 'Beispiel GmbH',
            location: 'Musterstadt',
            url: `https://jobs.example.invalid/${id}`,
            raw: {},
          },
        ],
        errors: [],
      }),
  });

  it('ends "completed with errors" when Discovery cannot store one Posting', async () => {
    const bad = oneListing('1', `Bad${String.fromCharCode(0)}title`);
    const run = await createPipeline(handle.db, createDiscovery(handle.db, [bad])).execute(
      USER,
      'real',
    );
    expect(run).toMatchObject({
      status: 'completed_with_errors',
      errors: ['posting 1 could not be stored'],
    });
  });

  it('ends "failed" when Discovery loses its database connection', async () => {
    const lost = createDb(container.getConnectionUri());
    await lost.close();
    const run = await createPipeline(
      handle.db,
      createDiscovery(lost.db, [oneListing('2', 'Koch')]),
    ).execute(USER, 'real-lost');
    expect(run?.status).toBe('failed');
  });

  it('ends "failed" with the error message when the poll throws', async () => {
    poll = () => Promise.reject(new Error('HTTP 503'));
    const run = await pipeline().execute(USER, 'src-c');
    expect(run).toMatchObject({
      status: 'failed',
      fetched: 0,
      newPostings: 0,
      errors: ['HTTP 503'],
    });
  });

  it('allows one active run per source: a second run while one is running is skipped', async () => {
    let release: () => void = () => undefined;
    poll = () =>
      new Promise((resolve) => {
        release = () => {
          resolve({ fetched: 1, newPostings: 1, jobIds: [], errors: [] });
        };
      });
    const first = pipeline().execute(USER, 'src-d');
    await new Promise((r) => setTimeout(r, 100));
    expect(await pipeline().execute(USER, 'src-d')).toBeNull();
    release();
    expect((await first)?.status).toBe('completed');
    // Once finished, the source can run again.
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    expect((await pipeline().execute(USER, 'src-d'))?.status).toBe('completed');
  });

  it("on start fails only runs older than the time bound, so another worker's live run survives", async () => {
    poll = () => new Promise(() => undefined); // never finishes: simulates a crashed worker
    void pipeline().execute(USER, 'src-e');
    await new Promise((r) => setTimeout(r, 100));

    // A second worker starting now sees a fresh run: it must not touch it.
    expect(await pipeline().failStaleRuns()).toBe(0);
    expect((await pipeline().listRuns(USER, 50)).find((r) => r.sourceId === 'src-e')?.status).toBe(
      'running',
    );

    // Once the run is older than the bound, the sweep fails it, and only it.
    const patient = createPipeline(handle.db, { poll: (u, s) => poll(u, s) }, { staleAfterMs: 50 });
    expect(await patient.failStaleRuns()).toBe(1);
    const runs = await pipeline().listRuns(USER, 50);
    const stale = runs.find((r) => r.sourceId === 'src-e');
    expect(stale).toMatchObject({
      status: 'failed',
      errors: ['run did not finish within the time bound'],
    });
    expect(stale?.finishedAt).toBeInstanceOf(Date);
    expect(runs.find((r) => r.sourceId === 'src-a')?.status).toBe('completed');
    // The source is free again.
    poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
    expect((await pipeline().execute(USER, 'src-e'))?.status).toBe('completed');
  });

  it('recovers a source whose run never finished: the next tick fails the old run after the bound', async () => {
    poll = () => new Promise(() => undefined); // a run that never finishes and is never marked
    void pipeline().execute(USER, 'src-f');
    await new Promise((r) => setTimeout(r, 100));
    expect(await pipeline().execute(USER, 'src-f')).toBeNull(); // within the bound it still blocks

    poll = () => Promise.resolve({ fetched: 1, newPostings: 1, jobIds: [], errors: [] });
    const patient = createPipeline(handle.db, { poll: (u, s) => poll(u, s) }, { staleAfterMs: 50 });
    expect((await patient.execute(USER, 'src-f'))?.status).toBe('completed');
    const runs = (await patient.listRuns(USER, 50)).filter((r) => r.sourceId === 'src-f');
    expect(runs.map((r) => r.status).sort()).toEqual(['completed', 'failed']);
    expect(runs.find((r) => r.status === 'failed')?.errors).toEqual([
      'run did not finish within the time bound',
    ]);
  });

  it('a run failed as lost cannot later overwrite its failed row when it finishes', async () => {
    let release: () => void = () => undefined;
    poll = () =>
      new Promise((resolve) => {
        release = () => {
          resolve({ fetched: 9, newPostings: 9, jobIds: [], errors: [] });
        };
      });
    const slow = pipeline().execute(USER, 'src-g');
    await new Promise((r) => setTimeout(r, 100));

    const patient = createPipeline(
      handle.db,
      { poll: () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] }) },
      { staleAfterMs: 50 },
    );
    expect((await patient.execute(USER, 'src-g'))?.status).toBe('completed');

    release(); // the old run finishes late
    expect((await slow)?.status).toBe('failed');
    const runs = (await pipeline().listRuns(USER, 50)).filter((r) => r.sourceId === 'src-g');
    expect(runs.map((r) => r.status).sort()).toEqual(['completed', 'failed']);
    expect(runs.find((r) => r.status === 'failed')).toMatchObject({ fetched: 0, newPostings: 0 });
  });

  it('lists the newest runs first, limited, scoped to the user', async () => {
    const runs = await pipeline().listRuns(USER, 2);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.startedAt.getTime()).toBeGreaterThanOrEqual(runs[1]?.startedAt.getTime() ?? 0);
    expect(await pipeline().listRuns(OTHER_USER, 10)).toEqual([]);
  });

  describe('Notifications after a run', () => {
    interface Report {
      since: Date;
      failing: string[];
      checked: string[];
    }
    const withNotifications = (
      sink: Report[],
      facts?: { calls: number; errors: string[] },
      afterRun: () => Promise<void> = () => Promise.resolve(),
      merge?: { calls: number; errors: string[] },
    ): ReturnType<typeof createPipeline> =>
      createPipeline(
        handle.db,
        { poll: (u, s) => poll(u, s) },
        {
          notifications: {
            afterRun: async (_user, report) => {
              sink.push(report);
              await afterRun();
              return { digestSent: false, alertsSent: 0, unsent: 0 };
            },
          },
          aiRunnerName: 'openrouter',
          ...(merge
            ? {
                aiMerge: {
                  run: () =>
                    Promise.resolve({
                      asked: merge.calls,
                      calls: merge.calls,
                      items: 0,
                      costUsd: null,
                      errors: merge.errors,
                    }),
                },
              }
            : {}),
          ...(facts
            ? {
                jobFacts: {
                  classify: () => classified({ calls: facts.calls, errors: facts.errors }),
                },
              }
            : {}),
        },
      );

    it('reports a clean run as checked with nothing failing, with the run start as the instant', async () => {
      poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
      const reports: Report[] = [];
      const run = await withNotifications(reports).execute(USER, 'src-n1');
      expect(reports).toEqual([
        { since: run?.startedAt, failing: [], checked: ['source:src-n1', 'board:src-n1:'] },
      ]);
    });

    it('turns board lines and AI error classes into failure types, and checks the AI types only when calls were made', async () => {
      poll = () =>
        Promise.resolve({
          fetched: 0,
          newPostings: 0,
          jobIds: [],
          errors: ['src-n2 board acme: HTTP 404', 'src-n2 board beta-co: HTTP 500'],
        });
      const reports: Report[] = [];
      await withNotifications(reports, {
        calls: 2,
        errors: [
          'job facts failed (rate_limit) for a Job',
          'job facts failed (rate_limit) for a Job',
          'job facts failed (bad_output) for a Job',
        ],
      }).execute(USER, 'src-n2');
      expect(reports[0]?.failing.sort()).toEqual([
        'ai:openrouter:bad_output',
        'ai:openrouter:rate_limit',
        'board:src-n2:acme',
        'board:src-n2:beta-co',
      ]);
      expect(reports[0]?.checked).toEqual(['source:src-n2', 'board:src-n2:', 'ai:']);

      const idle: Report[] = [];
      await withNotifications(idle, { calls: 0, errors: [] }).execute(USER, 'src-n2b');
      expect(idle[0]?.checked).toEqual(['source:src-n2b', 'board:src-n2b:']);
    });

    it('opens the failure type of the runner each AI line names: a primary the backup covered and a failing backup', async () => {
      poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
      const reports: Report[] = [];
      await withNotifications(reports, {
        calls: 2,
        errors: [
          'job facts failed (rate_limit) on tokenharbor for a Job',
          'job facts failed (auth) on tokenharbor for a Job',
          'job facts failed (timeout) on openrouter for a Job',
        ],
      }).execute(USER, 'src-n5');
      expect(reports[0]?.failing.sort()).toEqual([
        'ai:openrouter:timeout',
        'ai:tokenharbor:auth',
        'ai:tokenharbor:rate_limit',
      ]);
    });

    it('opens the primary failure type of a merge check the backup answered, and checks the AI types when only merge checks ran', async () => {
      poll = () => Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
      const reports: Report[] = [];
      await withNotifications(reports, undefined, undefined, {
        calls: 1,
        errors: ['AI merge check failed (rate_limit) on tokenharbor for a pair of Jobs'],
      }).execute(USER, 'src-n6');
      expect(reports[0]).toMatchObject({
        failing: ['ai:tokenharbor:rate_limit'],
        checked: ['source:src-n6', 'board:src-n6:', 'ai:'],
      });
    });

    it('a failed run is a failing source and checks nothing else, since boards and the runner were not reached', async () => {
      poll = () => Promise.reject(new Error('source is down'));
      const reports: Report[] = [];
      const run = await withNotifications(reports).execute(USER, 'src-n3');
      expect(run?.status).toBe('failed');
      expect(reports[0]).toMatchObject({
        failing: ['source:src-n3'],
        checked: ['source:src-n3'],
      });
    });

    it('a Notifications crash is an error line, not a failed run', async () => {
      poll = () => Promise.resolve({ fetched: 1, newPostings: 0, jobIds: [], errors: [] });
      const run = await withNotifications([], undefined, () =>
        Promise.reject(new Error('db went away')),
      ).execute(USER, 'src-n4');
      expect(run).toMatchObject({ status: 'completed_with_errors', fetched: 1 });
      expect(run?.errors).toEqual(['notifications failed: db went away']);
    });

    it('without Notifications nothing changes', async () => {
      poll = () => Promise.resolve({ fetched: 1, newPostings: 0, jobIds: [], errors: [] });
      expect((await pipeline().execute(USER, 'src-n5'))?.status).toBe('completed');
    });
  });

  describe('run schedule and search window', () => {
    it('reads the seeded run schedule', async () => {
      expect(await pipeline().getSchedule()).toEqual({
        runTimes: ['10:00', '18:00'],
        longestWindow: 'month',
        sources: ['jsearch'],
      });
    });

    it('searches the longest window until a run completes, then since the last completed run, and records it', async () => {
      const windows: (string | undefined)[] = [];
      let fail = true;
      const p = createPipeline(handle.db, {
        poll: (_u, _s, options) => {
          windows.push(options?.window);
          if (fail) return Promise.reject(new Error('source down'));
          return Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
        },
      });
      const failed = await p.execute(USER, 'src-w');
      fail = false;
      const first = await p.execute(USER, 'src-w');
      const second = await p.execute(USER, 'src-w');
      // A completed run of another source says nothing about this one.
      const other = await p.execute(USER, 'src-w-other');
      expect(windows).toEqual(['month', 'month', 'today', 'month']);
      expect([failed, first, second, other].map((r) => [r?.status, r?.searchWindow])).toEqual([
        ['failed', 'month'],
        ['completed', 'month'],
        ['completed', 'today'],
        ['completed', 'month'],
      ]);
      expect((await p.listRuns(USER, 50)).find((r) => r.id === second?.id)?.searchWindow).toBe(
        'today',
      );
    });

    it('counts a run whose searches all succeeded even when Jobs failed classification', async () => {
      const windows: (string | undefined)[] = [];
      const p = createPipeline(
        handle.db,
        {
          poll: (_u, _s, options) => {
            windows.push(options?.window);
            return Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
          },
        },
        {
          jobFacts: {
            classify: () => classified({ errors: ['job facts failed (bad_output) for a Job'] }),
          },
        },
      );
      const first = await p.execute(USER, 'src-c');
      await p.execute(USER, 'src-c');
      expect(first?.status).toBe('completed_with_errors');
      expect(windows).toEqual(['month', 'today']);
    });

    it('a run with a failed search leaves the window open', async () => {
      const windows: (string | undefined)[] = [];
      const p = createPipeline(handle.db, {
        poll: (_u, _s, options) => {
          windows.push(options?.window);
          return Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: ['bad item'] });
        },
      });
      await p.execute(USER, 'src-x');
      await p.execute(USER, 'src-x');
      expect(windows).toEqual(['month', 'month']);
    });

    it('caps the window at the longest catch-up window of the row', async () => {
      await handle.db.execute(sql`update pipeline.schedule set longest_window = '3days'`);
      const windows: (string | undefined)[] = [];
      const p = createPipeline(handle.db, {
        poll: (_u, _s, options) => {
          windows.push(options?.window);
          return Promise.resolve({ fetched: 0, newPostings: 0, jobIds: [], errors: [] });
        },
      });
      await p.execute(USER, 'src-y');
      expect(windows).toEqual(['3days']);
      expect((await p.getSchedule()).longestWindow).toBe('3days');
      await handle.db.execute(sql`update pipeline.schedule set longest_window = 'month'`);
    });

    it('refuses a run time that is not a time of day and a window outside the list', async () => {
      await expect(
        handle.db.execute(sql`update pipeline.schedule set run_times = '{25:00}'`),
      ).rejects.toThrow();
      await expect(
        handle.db.execute(sql`update pipeline.schedule set longest_window = 'year'`),
      ).rejects.toThrow();
      // array_to_string skips NULL elements, so the pattern alone would let them through.
      await expect(
        handle.db.execute(sql`update pipeline.schedule set run_times = '{10:00,NULL}'`),
      ).rejects.toThrow();
      await expect(
        handle.db.execute(sql`update pipeline.schedule set sources = '{jsearch,NULL}'`),
      ).rejects.toThrow();
    });
  });
});
