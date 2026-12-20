import { desc, eq, sql } from 'drizzle-orm';
import type { Db } from '@job-portal/db';
import type { Logger } from '@job-portal/shared';
import {
  AiError,
  SNIPPET_CHARS,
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
  /** The runner that answered. */
  runner: AiRunner['name'];
  /** The model that answered, as the runner reports it. */
  model: string;
  /** What the call cost where the runner reports it; null when unknown. */
  costUsd: number | null;
}

export interface Ai {
  /**
   * One logged AI call: sends the prompt, parses the answer with `parse` (which throws on a bad one)
   * and records the call. Throws an AiError, after logging it, when the call or the parse fails.
   */
  run: <T>(
    userId: string,
    feature: AiFeature,
    prompt: string,
    parse: (text: string) => T,
  ) => Promise<AiOutput<T>>;
}

/**
 * Features whose prompts hold public job data only, so an unusable answer may be quoted in the log. Not
 * fit_score (its prompt holds the Target's search keywords) and not mail_classify (the owner's mail).
 */
const SNIPPET_FEATURES: ReadonlySet<AiFeature> = new Set(['job_facts', 'ai_merge']);

/**
 * `logger` gets one ai.call line per call, the same values as the call table plus the Job and Target of the
 * log context; an unusable job_facts or ai_merge answer adds its first characters, a fit_score or mail_classify answer never.
 */
export function createAi(
  log: AiLog,
  runner: AiRunner,
  featureModels: FeatureModels = {},
  logger?: Logger,
): Ai {
  return {
    async run(userId, feature, prompt, parse) {
      const started = Date.now();
      const base = { runner: runner.name, feature };
      const model = featureModels[feature];
      const record = async (
        call: Omit<CallRecord, 'createdAt'>,
        snippet?: string,
      ): Promise<void> => {
        await log.record(userId, call);
        const quoted =
          call.errorClass === 'bad_output' && snippet !== undefined && SNIPPET_FEATURES.has(feature)
            ? { snippet: snippet.slice(0, SNIPPET_CHARS) }
            : {};
        logger?.[call.outcome === 'ok' ? 'info' : 'warn'](
          { event: 'ai.call', ...call, ...quoted },
          'AI call',
        );
      };
      let result: AiResult;
      try {
        result = await runner.complete(prompt, model);
      } catch (err) {
        const error =
          err instanceof AiError ? err : new AiError('request', 'unexpected runner failure');
        await record(
          {
            ...base,
            model: model ?? runner.model,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            durationMs: Date.now() - started,
            outcome: 'error',
            errorClass: error.errorClass,
          },
          error.snippet,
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
      let value: ReturnType<typeof parse>;
      try {
        value = parse(result.text);
      } catch {
        // The call was paid for even though its answer is no use: keep its tokens and cost.
        await record({ ...usage, outcome: 'error', errorClass: 'bad_output' }, result.text);
        throw new AiError('bad_output', 'the answer did not match the expected shape');
      }
      await record({ ...usage, outcome: 'ok', errorClass: null });
      return { value, runner: runner.name, model: result.model, costUsd: result.costUsd };
    },
  };
}
