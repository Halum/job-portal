import { and, desc, eq, lt, sql, type SQL } from 'drizzle-orm';
import type { Db } from '@job-portal/db';
import {
  emptyAiMergeResult,
  type AiMerge,
  type Discovery,
  type SearchWindow,
} from '@job-portal/discovery';
import { emptyClassifyResult, type Matching } from '@job-portal/matching';
import type { Notifications } from '@job-portal/notifications';
import { errorMessage, withLogContext, type Logger } from '@job-portal/shared';
import { runs, schedule, type RunStatus } from './schema';
import { searchWindow } from './window';

export interface Run {
  id: string;
  sourceId: string;
  status: RunStatus;
  fetched: number;
  newPostings: number;
  /** Job and Target pairs that became candidates in this run (matching and job_facts steps together). */
  prerankPassed: number;
  /** Of those, the pairs that got a fit score (computed in code). */
  scored: number;
  tagged: number;
  /** Jobs classified into Job facts in this run. */
  classified: number;
  /** ai_fit_rejection Review items raised in this run for scores below the threshold. */
  aiRejections: number;
  /** ai_merge Review items raised in this run for pairs of Jobs the AI judged to be one job. */
  aiMergeItems: number;
  /** AI calls of this run: classification and merge checks together. */
  aiCalls: number;
  /** null when no call reported a cost. */
  aiCostUsd: number | null;
  /** The Search window the run asked its Source for; null on runs from before it existed. */
  searchWindow: SearchWindow | null;
  errors: string[];
  startedAt: Date;
  finishedAt: Date | null;
}

/** The Run schedule row (see the schedule table). */
export interface RunSchedule {
  /** HH:MM in Europe/Berlin. */
  runTimes: string[];
  longestWindow: SearchWindow;
  sources: string[];
}

export interface Pipeline {
  /**
   * Runs one source once and records the Run. Returns null, without polling, when a run for this
   * user and source is already active.
   */
  execute: (userId: string, sourceId: string) => Promise<Run | null>;
  /**
   * Fails runs left "running" for longer than the time bound; call on worker start. A fresh run,
   * which may belong to another live worker, is left alone. Returns how many.
   */
  failStaleRuns: () => Promise<number>;
  /** The Run schedule row, read fresh on every call. */
  getSchedule: () => Promise<RunSchedule>;
  /** The user's Runs, newest first. */
  listRuns: (userId: string, limit: number) => Promise<Run[]>;
}

const columns = {
  id: runs.id,
  sourceId: runs.sourceId,
  status: runs.status,
  fetched: runs.fetched,
  newPostings: runs.newPostings,
  prerankPassed: runs.prerankPassed,
  scored: runs.scored,
  tagged: runs.tagged,
  classified: runs.classified,
  aiRejections: runs.aiRejections,
  aiMergeItems: runs.aiMergeItems,
  aiCalls: runs.aiCalls,
  aiCostUsd: runs.aiCostUsd,
  searchWindow: runs.searchWindow,
  errors: runs.errors,
  startedAt: runs.startedAt,
  finishedAt: runs.finishedAt,
};

export interface PipelineOptions {
  /**
   * A run still "running" after this long is treated as lost (its worker died or its status write
   * failed) and is failed by the next execute for the same source. Default one hour.
   */
  staleAfterMs?: number;
  /** Runs after each poll over the Jobs it created; a failure there is an error line, not a failed run. */
  matching?: Pick<Matching, 'run'>;
  /**
   * Runs after Matching: asks the AI about near-duplicate Jobs and raises ai_merge Review items (nothing
   * merges until the user confirms). Covers every Job of the user, so a pair whose call failed is asked
   * again by the next run of any source. A failure is an error line, not a failed run.
   */
  aiMerge?: Pick<AiMerge, 'run'>;
  /**
   * Runs after the merge check: classifies every unclassified Job of the user into Job facts, not only this
   * run's Jobs, so a Job whose call failed is retried by the next run of any source, then matches and scores the
   * Jobs it classified. A failed call is an error line.
   */
  jobFacts?: Pick<Matching, 'classify'>;
  /**
   * Runs last, after classification: sends the digest and the failure alerts. A crash there is an error line, never
   * a failed run (a webhook that is down is not a crash: Notifications keeps the messages).
   */
  notifications?: Pick<Notifications, 'afterRun'>;
  /** Names the AI runner in failure types (`ai:<runner>:<class>`) when an error line names none. Default "ai". */
  aiRunnerName?: string;
  /**
   * Gets run.start, step.start and step.end per step and run.end lines; every line written during the run,
   * by any module, carries runId, source and userId through the log context.
   */
  log?: Logger;
}

const DEFAULT_STALE_AFTER_MS = 60 * 60 * 1000;

const BOARD_LINE = /^(\S+) board (.+?): /;
// "on <runner>" names the runner of the failed attempt (the primary or the backup); older lines name none.
const AI_LINE = /^(?:job facts|AI merge check) failed \((\w+)\)(?: on (\w+))? for /;

/**
 * The failure types one finished run shows, from the stable error lines Discovery (a failing board) and
 * Matching and the AI merge check (a failed AI call attempt with its class and runner) write. A run sees only its own source's boards, and the AI
 * types only when it made calls; whatever it could not see stays as it was.
 */
function observeFailures(
  sourceId: string,
  errors: string[],
  aiCalls: number,
  runner: string,
): { failing: string[]; checked: string[] } {
  const failing = new Set<string>();
  for (const line of errors) {
    const board = BOARD_LINE.exec(line);
    if (board?.[1] === sourceId) failing.add(`board:${sourceId}:${board[2] ?? ''}`);
    const ai = AI_LINE.exec(line);
    if (ai) failing.add(`ai:${ai[2] ?? runner}:${ai[1] ?? ''}`);
  }
  return {
    failing: [...failing],
    checked: [`source:${sourceId}`, `board:${sourceId}:`, ...(aiCalls > 0 ? ['ai:'] : [])],
  };
}

/**
 * ponytail: stages are Discovery (fetch and store), Matching, the AI merge check, Job facts and Notifications; Review is
 * not a stage (Matching raises its items). Any number of workers may share one database: the unique index
 * allows one running run per source, and only runs older than the time bound are ever failed as lost.
 */
export function createPipeline(
  db: Db,
  discovery: Pick<Discovery, 'poll'>,
  {
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
    matching,
    aiMerge,
    jobFacts,
    notifications,
    aiRunnerName = 'ai',
    log,
  }: PipelineOptions = {},
): Pipeline {
  /** Fails runs still "running" past the time bound that also match `scope`; returns how many. */
  const failLost = async (...scope: (SQL | undefined)[]): Promise<number> => {
    const failed = await db
      .update(runs)
      .set({
        status: 'failed',
        errors: ['run did not finish within the time bound'],
        finishedAt: sql`now()`,
      })
      .where(
        and(
          eq(runs.status, 'running'),
          lt(runs.startedAt, sql`now() - ${staleAfterMs} * interval '1 millisecond'`),
          ...scope,
        ),
      )
      .returning({ id: runs.id });
    return failed.length;
  };

  /** Times one step and logs its start and end; the end line carries the step's counts or its error. */
  const step = async <T>(
    name: string,
    fn: () => Promise<T>,
    counts: (result: T) => Record<string, unknown>,
  ): Promise<T> => {
    const t = Date.now();
    log?.info({ event: 'step.start', step: name }, `${name} started`);
    try {
      const result = await withLogContext({ step: name }, fn);
      log?.info(
        { event: 'step.end', step: name, ok: true, durationMs: Date.now() - t, ...counts(result) },
        `${name} done`,
      );
      return result;
    } catch (err) {
      log?.error(
        { event: 'step.end', step: name, ok: false, durationMs: Date.now() - t, err },
        `${name} failed`,
      );
      throw err;
    }
  };

  /** The counts of a step result that carries error lines: everything but the lines, plus how many. */
  const withErrorCount = ({ errors, ...rest }: { errors: string[] }): Record<string, unknown> => ({
    ...rest,
    errorCount: errors.length,
  });

  const getSchedule = async (): Promise<RunSchedule> => {
    const [row] = await db
      .select({
        runTimes: schedule.runTimes,
        longestWindow: schedule.longestWindow,
        sources: schedule.sources,
      })
      .from(schedule);
    if (!row) throw new Error('the run schedule row is missing');
    return row;
  };

  /** The Search window of a new run: since the start of this source's last run whose searches all succeeded. */
  const windowFor = async (userId: string, sourceId: string): Promise<SearchWindow> => {
    const [{ longestWindow }, [last]] = await Promise.all([
      getSchedule(),
      db
        .select({
          ms: sql<string | null>`extract(epoch from now() - max(${runs.startedAt})) * 1000`,
        })
        .from(runs)
        .where(
          and(eq(runs.userId, userId), eq(runs.sourceId, sourceId), eq(runs.searched, true)),
        ),
    ]);
    return searchWindow(last?.ms == null ? null : Number(last.ms), longestWindow);
  };

  /** One run after its row exists. */
  const runOnce = async (
    userId: string,
    sourceId: string,
    started: { id: string; startedAt: Date; searchWindow: SearchWindow },
  ): Promise<Run> => {
    /** Never throws: a failed Notifications step is returned as an error line. */
    const notify = async (failing: string[], checked: string[]): Promise<string[]> => {
      if (!notifications) return [];
      try {
        await step(
          'notifications',
          () => notifications.afterRun(userId, { since: started.startedAt, failing, checked }),
          (sent) => ({ ...sent }),
        );
        return [];
      } catch (err) {
        return [`notifications failed: ${errorMessage(err)}`];
      }
    };

    const finish = async (
      values: Pick<
        Run,
        | 'status'
        | 'fetched'
        | 'newPostings'
        | 'prerankPassed'
        | 'scored'
        | 'tagged'
        | 'classified'
        | 'aiRejections'
        | 'aiMergeItems'
        | 'aiCalls'
        | 'aiCostUsd'
        | 'errors'
      > & { searched: boolean },
    ): Promise<Run> => {
      // Only a run still "running" may finish: one failed as lost keeps its failed row.
      const [run] = await db
        .update(runs)
        .set({ ...values, finishedAt: sql`now()` })
        .where(and(eq(runs.id, started.id), eq(runs.status, 'running')))
        .returning(columns);
      if (run) return run;
      const [current] = await db.select(columns).from(runs).where(eq(runs.id, started.id));
      if (!current) throw new Error('run vanished');
      return current;
    };

    try {
      const { fetched, newPostings, jobIds, errors } = await step(
        'discovery',
        () => discovery.poll(userId, sourceId, { window: started.searchWindow }),
        (r) => ({
          fetched: r.fetched,
          newPostings: r.newPostings,
          newJobs: r.jobIds.length,
          errorCount: r.errors.length,
        }),
      );
      // Read before later steps add their error lines: those never make the search a failure.
      const searched = errors.length === 0;
      let matched = { candidates: 0, scored: 0, tagged: 0 };
      if (matching) {
        try {
          matched = await step(
            'matching',
            () => matching.run(userId, jobIds),
            (r) => ({ ...r }),
          );
        } catch (err) {
          errors.push(`matching failed: ${errorMessage(err)}`);
        }
      }
      let merge = emptyAiMergeResult();
      if (aiMerge) {
        try {
          merge = await step('ai_merge', () => aiMerge.run(userId), withErrorCount);
          errors.push(...merge.errors);
        } catch (err) {
          errors.push(`AI merge failed: ${errorMessage(err)}`);
        }
      }
      let facts = emptyClassifyResult();
      if (jobFacts) {
        try {
          facts = await step('job_facts', () => jobFacts.classify(userId), withErrorCount);
          errors.push(...facts.errors);
        } catch (err) {
          errors.push(`job facts failed: ${errorMessage(err)}`);
        }
      }
      const seen = observeFailures(sourceId, errors, merge.calls + facts.calls, aiRunnerName);
      errors.push(...(await notify(seen.failing, seen.checked)));
      return await finish({
        status: errors.length > 0 ? 'completed_with_errors' : 'completed',
        searched,
        fetched,
        newPostings,
        // The column keeps its name for the dashboard; it counts the pairs that became candidates.
        prerankPassed: matched.candidates + facts.candidates,
        scored: matched.scored + facts.scored,
        tagged: matched.tagged + facts.tagged,
        classified: facts.classified,
        aiRejections: facts.rejections,
        aiMergeItems: merge.items,
        aiCalls: merge.calls + facts.calls,
        // null stays null (unknown) until some call reported a cost; 0 is a real cost.
        aiCostUsd:
          merge.costUsd === null && facts.costUsd === null
            ? null
            : (merge.costUsd ?? 0) + (facts.costUsd ?? 0),
        errors,
      });
    } catch (err) {
      const key = `source:${sourceId}`;
      return finish({
        status: 'failed',
        searched: false,
        fetched: 0,
        newPostings: 0,
        prerankPassed: 0,
        scored: 0,
        tagged: 0,
        classified: 0,
        aiRejections: 0,
        aiMergeItems: 0,
        aiCalls: 0,
        aiCostUsd: null,
        errors: [errorMessage(err), ...(await notify([key], [key]))],
      });
    }
  };

  return {
    async execute(userId, sourceId) {
      // A lost run would otherwise hold the one-active-run index until the next worker start.
      await failLost(eq(runs.userId, userId), eq(runs.sourceId, sourceId));
      const window = await windowFor(userId, sourceId);
      const [started] = await db
        .insert(runs)
        .values({ userId, sourceId, status: 'running', searchWindow: window })
        .onConflictDoNothing()
        .returning({ id: runs.id, startedAt: runs.startedAt });
      if (!started) return null;

      return withLogContext({ runId: started.id, source: sourceId, userId }, async () => {
        const t = Date.now();
        log?.info({ event: 'run.start', searchWindow: window }, 'run started');
        const run = await runOnce(userId, sourceId, { ...started, searchWindow: window });
        const {
          id: _id,
          sourceId: _source,
          startedAt: _start,
          finishedAt: _end,
          errors,
          ...counts
        } = run;
        const level =
          run.status === 'completed' ? 'info' : run.status === 'failed' ? 'error' : 'warn';
        log?.[level](
          {
            event: 'run.end',
            ...counts,
            errorCount: errors.length,
            ...(errors.length > 0 ? { errors } : {}),
            durationMs: Date.now() - t,
          },
          'run finished',
        );
        return run;
      });
    },

    failStaleRuns() {
      return failLost();
    },

    getSchedule,

    listRuns(userId, limit) {
      return db
        .select(columns)
        .from(runs)
        .where(eq(runs.userId, userId))
        .orderBy(desc(runs.startedAt))
        .limit(limit);
    },
  };
}
