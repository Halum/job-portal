import { sql } from 'drizzle-orm';
import { SEARCH_WINDOWS, type SearchWindow } from '@job-portal/discovery';
import {
  boolean,
  check,
  doublePrecision,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Each module owns one Postgres schema; no other module queries it. */
export const pipelineSchema = pgSchema('pipeline');

export const RUN_STATUSES = ['running', 'completed', 'completed_with_errors', 'failed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const runs = pipelineSchema.table(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // No foreign key to accounts.users: modules never reference each other's schema.
    userId: uuid('user_id').notNull(),
    sourceId: text('source_id').notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    fetched: integer('fetched').notNull().default(0),
    newPostings: integer('new_postings').notNull().default(0),
    /** Job and Target pairs that became candidates in this run (the name is kept from the prerank for the dashboard). */
    prerankPassed: integer('prerank_passed').notNull().default(0),
    /** Job and Target pairs that got a fit score in this run, computed in code from the Job facts. */
    scored: integer('scored').notNull().default(0),
    /** Of those, the pairs at or above the alert threshold. */
    tagged: integer('tagged').notNull().default(0),
    /** Jobs classified into Job facts in this run (any Job of the user, not only new ones). */
    classified: integer('classified').notNull().default(0),
    /** ai_fit_rejection Review items raised in this run for scores below the threshold, after a classification. */
    aiRejections: integer('ai_rejections').notNull().default(0),
    /** ai_merge Review items raised in this run. */
    aiMergeItems: integer('ai_merge_items').notNull().default(0),
    aiCalls: integer('ai_calls').notNull().default(0),
    /** US dollars the runner reported for this run's AI calls; null when it reported none (unknown, not 0). */
    aiCostUsd: doublePrecision('ai_cost_usd'),
    /** The Search window this run asked the Source for; null on runs from before it existed. */
    searchWindow: text('search_window').$type<SearchWindow>(),
    /** Every search of the run succeeded (the poll returned no error), whatever later steps did: the Search window counts from such runs. */
    searched: boolean('searched').notNull().default(false),
    errors: jsonb('errors').$type<string[]>().notNull().default([]),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'runs_status',
      sql`${t.status} in (${sql.raw(RUN_STATUSES.map((s) => `'${s}'`).join(', '))})`,
    ),
    // At most one active run per user and source, enforced by the database.
    uniqueIndex('runs_one_running')
      .on(t.userId, t.sourceId)
      .where(sql`${t.status} = 'running'`),
  ],
);

const TIME_OF_DAY = '([01][0-9]|2[0-3]):[0-5][0-9]';

/**
 * The Run schedule: one row, seeded by the migration and edited directly in the database (no tool yet). The worker
 * rereads it every few minutes, so a change needs no redeploy.
 */
export const schedule = pipelineSchema.table(
  'schedule',
  {
    id: smallint('id').primaryKey().default(1),
    /** Run times as HH:MM in Europe/Berlin; every listed Source runs at each. */
    runTimes: text('run_times')
      .array()
      .notNull()
      .default(sql`'{10:00,18:00}'`),
    /** The longest catch-up window: the Search window of a run never goes past it. */
    longestWindow: text('longest_window').$type<SearchWindow>().notNull().default('month'),
    /** The Source ids that run; a Source the worker has not configured is skipped with a warning. */
    sources: text('sources')
      .array()
      .notNull()
      .default(sql`'{jsearch}'`),
  },
  (t) => [
    check('schedule_one_row', sql`${t.id} = 1`),
    check(
      'schedule_longest_window',
      sql`${t.longestWindow} in (${sql.raw(SEARCH_WINDOWS.map((w) => `'${w}'`).join(', '))})`,
    ),
    check(
      'schedule_run_times',
      // array_to_string skips NULL elements, so they are refused on their own.
      sql`array_position(${t.runTimes}, NULL) is null and array_to_string(${t.runTimes}, ',') ~ ${sql.raw(`'^(${TIME_OF_DAY}(,${TIME_OF_DAY})*)?$'`)}`,
    ),
    check('schedule_sources', sql`array_position(${t.sources}, NULL) is null`),
  ],
);
