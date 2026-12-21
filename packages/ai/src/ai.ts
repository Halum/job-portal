import { desc, eq, sql } from 'drizzle-orm';
import type { Db } from '@job-portal/db';
import type { Logger } from '@job-portal/shared';
import {
  AiError,
  isRunnerWide,
  type FailedAttempt,
  type AiFeature,
  type AiResult,
  type AiRunner,
  type FeatureModels,
} from './runner';
import { calls } from './schema';

export interface AiTotals {
  calls: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  /** Sum of the costs the runners reported; calls that reported none add nothing. */
  costUsd: number;
}

export interface CallRecord {
  runner: string;
  model: string | null;
  feature: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  durationMs: number;
  outcome: 'ok' | 'error';
  errorClass: string | null;
  /** The whole unusable answer of a bad_output job_facts or ai_merge call; null otherwise. */
  answer: string | null;
  createdAt: Date;
}

export interface AiLog {
  record: (userId: string, call: Omit<CallRecord, 'createdAt'>) => Promise<void>;
  totals: (userId: string) => Promise<AiTotals>;
  /** The user's latest calls, newest first. */
  recent: (userId: string, limit: number) => Promise<CallRecord[]>;
}

export function createAiLog(db: Db): AiLog {
  return {
    async record(userId, call) {
      await db.insert(calls).values({ userId, ...call });
    },
    async totals(userId) {
      const [row] = await db
        .select({
          calls: sql<number>`count(*)::int`,
          failures: sql<number>`(count(*) filter (where ${calls.outcome} = 'error'))::int`,
          inputTokens: sql<number>`coalesce(sum(${calls.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${calls.outputTokens}), 0)::int`,
          costUsd: sql<number>`coalesce(sum(${calls.costUsd}), 0)::float8`,
        })
        .from(calls)
        .where(eq(calls.userId, userId));
      if (!row) throw new Error('totals returned no row');
      return row;
    },
    async recent(userId, limit) {
      return db
        .select({
          runner: calls.runner,
          model: calls.model,
          feature: calls.feature,
          inputTokens: calls.inputTokens,
          outputTokens: calls.outputTokens,
          costUsd: calls.costUsd,
          durationMs: calls.durationMs,
          outcome: calls.outcome,
          errorClass: calls.errorClass,
          answer: calls.answer,
          createdAt: calls.createdAt,
        })
        .from(calls)
        .where(eq(calls.userId, userId))
        .orderBy(desc(calls.createdAt), desc(calls.id))
        .limit(limit);
    },
  };
}

export interface AiOutput<T> {
  value: T;
  /** The runner that answered (the backup when the primary failed). */
  runner: string;
  /** The model that answered, as the runner reports it. */
  model: string;
  /** The answering attempt's cost where the runner reports it (a runner-wide failure reports none); null when unknown. */
  costUsd: number | null;
  /** Attempts that failed before the answer: the primary, when the backup answered. */
  failed: FailedAttempt[];
}

export interface Ai {
  /**
   * One logged AI call: sends the prompt, parses the answer with `parse` (which throws on a bad one)
   * and records each attempt. A runner-wide failure of the primary is tried once on the backup, for every
   * feature but mail_classify. Throws an AiError, after logging it, when the call or the parse fails; its
   * `attempts` names every failed attempt.
   */
  run: <T>(
    userId: string,
    feature: AiFeature,
    prompt: string,
    parse: (text: string) => T,
  ) => Promise<AiOutput<T>>;
}

/**
 * Features whose prompts hold public job data only, so an unusable answer is kept whole in the call table and the
 * log. Not mail_classify (the owner's mail).
 */
const ANSWER_FEATURES: ReadonlySet<AiFeature> = new Set(['job_facts', 'ai_merge']);

/** The owner's mail never goes to a runner it was not meant for. */
const NO_BACKUP_FEATURES: ReadonlySet<AiFeature> = new Set(['mail_classify']);

/**
 * `logger` gets one ai.call line per attempt, the same values as the call table plus the Job and Target of
 * the log context; an unusable job_facts or ai_merge answer is kept whole in both, a mail_classify answer
 * never. `backup` answers when the primary fails runner-wide (isRunnerWide), with its own model: the feature
 * models are the primary's.
 */
export function createAi(
  log: AiLog,
  runner: AiRunner,
  featureModels: FeatureModels = {},
  logger?: Logger,
  backup?: AiRunner,
): Ai {
  return {
    async run<T>(userId: string, feature: AiFeature, prompt: string, parse: (text: string) => T) {
      const attempt = async (
        r: AiRunner,
        model: string | undefined,
      ): Promise<{ value: T; result: AiResult }> => {
        const started = Date.now();
        const base = { runner: r.name, feature };
        const record = async (
          call: Omit<CallRecord, 'createdAt' | 'answer'>,
          answer?: string,
        ): Promise<void> => {
          const kept =
            call.errorClass === 'bad_output' && answer !== undefined && ANSWER_FEATURES.has(feature)
              ? answer
              : null;
          await log.record(userId, { ...call, answer: kept });
          logger?.[call.outcome === 'ok' ? 'info' : 'warn'](
            { event: 'ai.call', ...call, ...(kept === null ? {} : { answer: kept }) },
            'AI call',
          );
        };
        let result: AiResult;
        try {
          result = await r.complete(prompt, model);
        } catch (err) {
          const error =
            err instanceof AiError ? err : new AiError('request', 'unexpected runner failure');
          await record(
            {
              ...base,
              model: model ?? r.model,
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              durationMs: Date.now() - started,
              outcome: 'error',
              errorClass: error.errorClass,
            },
            error.answer,
          );
          throw error;
        }
        const usage = {
          ...base,
          model: result.model,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          costUsd: result.costUsd,
          durationMs: Date.now() - started,
        };
        let value: T;
        try {
          value = parse(result.text);
        } catch {
          // The call was paid for even though its answer is no use: keep its tokens and cost.
          await record({ ...usage, outcome: 'error', errorClass: 'bad_output' }, result.text);
          throw new AiError('bad_output', 'the answer did not match the expected shape');
        }
        await record({ ...usage, outcome: 'ok', errorClass: null });
        return { value, result };
      };
      const failed: FailedAttempt[] = [];
      const fail = (err: AiError, r: AiRunner): AiError => {
        failed.push({ runner: r.name, errorClass: err.errorClass });
        return new AiError(err.errorClass, err.message, err.answer, [...failed]);
      };
      let answered: { value: T; result: AiResult };
      let by = runner;
      try {
        answered = await attempt(runner, featureModels[feature]);
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        const primaryError = fail(err, runner);
        if (!backup || NO_BACKUP_FEATURES.has(feature) || !isRunnerWide(err.errorClass))
          throw primaryError;
        by = backup;
        try {
          answered = await attempt(backup, undefined);
        } catch (backupErr) {
          if (!(backupErr instanceof AiError)) throw backupErr;
          throw fail(backupErr, backup);
        }
      }
      const { value, result } = answered;
      return { value, runner: by.name, model: result.model, costUsd: result.costUsd, failed };
    },
  };
}
