import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Criteria } from './criteria';
import { DROP_REASONS, type Drop } from './filters';
import type { JobFacts } from './job-facts';
import type { LanguageRequirement, ScoreFacts } from './scoring';

/** Each module owns one Postgres schema; no other module queries it. */
export const matchingSchema = pgSchema('matching');

// No foreign keys to other modules' schemas: Jobs are referenced by id only.
export const globalDefaults = matchingSchema.table('global_defaults', {
  userId: uuid('user_id').primaryKey(),
  criteria: jsonb('criteria').$type<Criteria>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const targets = matchingSchema.table(
  'targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    /** A paused Target stops matching; its criteria and existing candidates stay. */
    paused: boolean('paused').notNull().default(false),
    criteria: jsonb('criteria').$type<Criteria>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('targets_user_name').on(t.userId, t.name)],
);

/** A Job that passed the hard filters and the prerank of a Target. */
export const candidates = matchingSchema.table(
  'candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => targets.id),
    jobId: uuid('job_id').notNull(),
    prerankScore: integer('prerank_score').notNull(),
    /** The place could not be resolved, so the radius was not checked. */
    unknownLocation: boolean('unknown_location').notNull(),
    /** AI calls on this pair that failed for a reason of its own (an unusable answer); later ones wait behind fresher pairs. */
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('candidates_target_job').on(t.targetId, t.jobId),
    index('candidates_user_idx').on(t.userId, t.targetId),
  ],
);

/**
 * The Job facts of one Job: Target-independent, classified once by the AI. A row with null facts is a Job
 * waiting for classification; rows are claimed with FOR UPDATE SKIP LOCKED so two workers never classify one Job.
 */
export const jobFacts = matchingSchema.table(
  'job_facts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    jobId: uuid('job_id').notNull(),
    /** null until the Job is classified. */
    facts: jsonb('facts').$type<JobFacts>(),
    /** The runner and model that answered; null until classified. */
    runner: text('runner'),
    model: text('model'),
    classifiedAt: timestamp('classified_at', { withTimezone: true }),
    /** Calls that failed for this Job alone (an unusable answer, a refused request); it waits behind the others. */
    attempts: integer('attempts').notNull().default(0),
    /** When the Job's posting appeared, for oldest first. */
    jobSeenAt: timestamp('job_seen_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('job_facts_user_job').on(t.userId, t.jobId),
    index('job_facts_unclassified_idx')
      .on(t.userId, t.attempts, t.jobSeenAt)
      .where(sql`${t.facts} is null`),
  ],
);

/**
 * A Job the user rescued from an AI fit rejection (decided "disagree"): it counts as tagged for the Target
 * whatever the score. Written only by Matching when it applies a Review decision.
 */
export const tagOverrides = matchingSchema.table(
  'tag_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => targets.id),
    jobId: uuid('job_id').notNull(),
    /** When the Job gained its tag, for a digest that lists what is new. */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // No user id in the key: a Target belongs to one user, so (target, job) is already per user.
    unique('tag_overrides_target_job').on(t.targetId, t.jobId),
    index('tag_overrides_user_idx').on(t.userId, t.createdAt),
  ],
);

/** The AI fit score of one Job against one Target. A pair with no row here is unscored. */
export const scores = matchingSchema.table(
  'scores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => targets.id),
    jobId: uuid('job_id').notNull(),
    /** 0 to 100, after the language cap. */
    score: integer('score').notNull(),
    reasons: jsonb('reasons').$type<string[]>().notNull(),
    redFlags: jsonb('red_flags').$type<string[]>().notNull(),
    /** What the posting demands, as the model extracted it. */
    languages: jsonb('languages').$type<LanguageRequirement[]>().notNull(),
    /** Judged in code against the Target's language ability; null when the Target sets none. */
    languageMet: boolean('language_met'),
    /** The facts the model extracted and the posting language read in code; null on scores made before them. */
    facts: jsonb('facts').$type<ScoreFacts>(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('scores_target_job').on(t.targetId, t.jobId),
    index('scores_user_idx').on(t.userId, t.targetId),
    check('scores_range', sql`${t.score} between 0 and 100`),
  ],
);

/**
 * Why a Job did not become a candidate of a Target: the first check that dropped it. Replaced the way
 * candidates are; a Job that becomes a candidate loses its row.
 */
const inList = (values: readonly string[]): ReturnType<typeof sql.raw> =>
  sql.raw(values.map((v) => `'${v}'`).join(', '));

export const drops = matchingSchema.table(
  'drops',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => targets.id),
    jobId: uuid('job_id').notNull(),
    reason: text('reason').$type<Drop['reason']>().notNull(),
    detail: jsonb('detail').$type<Drop['detail']>(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('drops_target_job').on(t.targetId, t.jobId),
    check('drops_reason', sql`${t.reason} in (${inList(DROP_REASONS)})`),
    index('drops_user_job_idx').on(t.userId, t.jobId),
  ],
);
