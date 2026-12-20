import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { discoveryMigrations } from '@job-portal/discovery';
import { createLogger, withLogContext } from '@job-portal/shared';
import { createPipeline, pipelineMigrations } from './index';
import { runs } from './schema';

const USER = '00000000-0000-4000-8000-000000000001';
/** A value the owner might have written: it must reach no log line and no run row. */
const KNOWN = 'known-value-7f3a';

describe('pipeline log lines', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (l) => lines.push(l) } });
  const parsed = (): Record<string, unknown>[] =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>);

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

  /** Makes a real write fail with a unique violation whose query parameters and detail hold KNOWN. */
  const failingWrite = async (): Promise<never> => {
    const row = { userId: USER, sourceId: KNOWN, status: 'running' as const };
    await handle.db.insert(runs).values(row).onConflictDoNothing();
    await handle.db.insert(runs).values(row);
    throw new Error('the second insert should have failed');
  };

  it('logs every step of a run in order, each line with the run id, source and user', async () => {
    lines.length = 0;
    const pipeline = createPipeline(
      handle.db,
      { poll: () => Promise.resolve({ fetched: 4, newPostings: 2, jobIds: ['j1'], errors: [] }) },
      {
        log: logger,
        matching: { run: () => Promise.resolve({ candidates: 1, scored: 0, tagged: 0 }) },
        aiMerge: {
          run: () => Promise.resolve({ asked: 0, calls: 0, items: 0, costUsd: null, errors: [] }),
        },
        jobFacts: {
          classify: async () => {
            // A line written deep inside a step, as the AI client does, gets the run's fields for free.
            await withLogContext({ jobId: 'j1', targetId: 't1' }, () => {
              logger.info({ event: 'ai.call' }, 'AI call');
              return Promise.resolve();
            });
            return {
              classified: 1,
              candidates: 1,
              scored: 1,
              tagged: 1,
              rejections: 0,
              calls: 1,
              costUsd: 0.01,
              errors: ['job facts failed (timeout) for a Job'],
            };
          },
        },
        notifications: {
          afterRun: () => Promise.resolve({ digestSent: true, alertsSent: 0, unsent: 0 }),
        },
      },
    );
    const run = await pipeline.execute(USER, 'src-log');
    const out = parsed();
    expect(
      out.map((l) =>
        typeof l['step'] === 'string' ? `${String(l['event'])}:${l['step']}` : String(l['event']),
      ),
    ).toEqual([
      'run.start',
      'step.start:discovery',
      'step.end:discovery',
      'step.start:matching',
      'step.end:matching',
      'step.start:ai_merge',
      'step.end:ai_merge',
      'step.start:job_facts',
      'ai.call:job_facts',
      'step.end:job_facts',
      'step.start:notifications',
      'step.end:notifications',
      'run.end',
    ]);
    for (const l of out)
      expect(l).toMatchObject({ runId: run?.id, source: 'src-log', userId: USER });
    expect(out.find((l) => l['event'] === 'ai.call')).toMatchObject({
      jobId: 'j1',
      targetId: 't1',
    });
    expect(out.find((l) => l['event'] === 'step.end' && l['step'] === 'discovery')).toMatchObject({
      ok: true,
      fetched: 4,
      newPostings: 2,
      newJobs: 1,
      errorCount: 0,
      durationMs: expect.any(Number) as number,
    });
    expect(out.find((l) => l['event'] === 'step.end' && l['step'] === 'matching')).toMatchObject({
      ok: true,
      candidates: 1,
      scored: 0,
      tagged: 0,
    });
    expect(out.find((l) => l['event'] === 'step.end' && l['step'] === 'job_facts')).toMatchObject({
      ok: true,
      classified: 1,
      candidates: 1,
      scored: 1,
      tagged: 1,
      rejections: 0,
      calls: 1,
      costUsd: 0.01,
      errorCount: 1,
    });
    expect(out.at(-1)).toMatchObject({
      level: 'warn',
      event: 'run.end',
      status: 'completed_with_errors',
      fetched: 4,
      prerankPassed: 2,
      scored: 1,
      classified: 1,
      aiCostUsd: 0.01,
      errorCount: 1,
      errors: ['job facts failed (timeout) for a Job'],
      durationMs: expect.any(Number) as number,
    });
  });

  it('a failed write leaves its values in no log line and no run row', async () => {
    lines.length = 0;
    const failingPoll = createPipeline(handle.db, { poll: failingWrite }, { log: logger });
    const failed = await failingPoll.execute(USER, 'src-private-1');
    const failingStep = createPipeline(
      handle.db,
      { poll: () => Promise.resolve({ fetched: 1, newPostings: 0, jobIds: [], errors: [] }) },
      { log: logger, matching: { run: failingWrite } },
    );
    const withErrors = await failingStep.execute(USER, 'src-private-2');

    expect(failed?.status).toBe('failed');
    expect(failed?.errors[0]).toMatch(/^Failed query: insert into "pipeline"."runs"/);
    expect(withErrors?.status).toBe('completed_with_errors');
    expect(withErrors?.errors[0]).toMatch(/^matching failed: Failed query: insert into/);
    const rows = await failingPoll.listRuns(USER, 50);
    expect(JSON.stringify(rows.filter((r) => r.sourceId !== KNOWN))).not.toContain(KNOWN);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(KNOWN);
    const failedStep = parsed().find((l) => l['event'] === 'step.end' && l['ok'] === false);
    expect(failedStep).toMatchObject({
      level: 'error',
      step: 'discovery',
      err: { type: 'DrizzleQueryError', cause: { code: '23505' } },
    });
    expect(
      parsed().find((l) => l['event'] === 'run.end' && l['status'] === 'failed'),
    ).toMatchObject({
      level: 'error',
    });
  });
});
