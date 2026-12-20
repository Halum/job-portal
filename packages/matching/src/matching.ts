import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { AiError, isRunnerWide, type Ai } from '@job-portal/ai';
import type { Db } from '@job-portal/db';
import { withLogContext } from '@job-portal/shared';
import { fitRejectionSubject, type Review, type ReviewDecision } from '@job-portal/review';
import {
  applyPatch,
  criteriaSchema,
  emptyCriteria,
  resolveCriteria,
  type Criteria,
  type CriteriaPatch,
  type ResolvedCriteria,
} from './criteria';
import { matchTarget, type Drop, type MatchableJob } from './filters';
import { germanPlaces, type PlaceTable } from './places';
import { parseSearchUrl, queryKey } from './search-url';
import {
  buildJobFactsPrompt,
  parseJobFacts,
  withPostingLanguage,
  type JobFacts,
} from './job-facts';
import {
  candidates,
  drops,
  globalDefaults,
  jobFacts,
  scores,
  tagOverrides,
  targets,
} from './schema';

export interface TargetView {
  id: string;
  name: string;
  paused: boolean;
  /** The fields set on the Target itself; null means inherit. */
  criteria: Criteria;
  /** What the Target uses after falling back to the Global defaults. */
  resolved: ResolvedCriteria;
}

export interface UpsertTargetInput {
  name: string;
  paused?: boolean;
  criteria?: CriteriaPatch;
}

/** One text search: a keyword, a location or both, with the radius only when a location is set. */
export interface TextQuery {
  keyword?: string;
  location?: string;
  radiusKm?: number;
}

/** One request's worth of search parameters for a Source that searches by text and place. */
export interface SearchQuery {
  was?: string;
  wo?: string;
  umkreis?: number;
  arbeitszeit?: string;
  angebotsart?: string;
  sort?: string;
}

export interface MatchingDeps {
  /**
   * The Jobs among `ids` that may be matched. Discovery supplies it and leaves out Dismissed and
   * Expired Jobs, so Matching never reads another module's tables. Without `ids` it returns every
   * matchable Job of the user (used to rematch a Target that was just created or edited).
   */
  loadJobs: (userId: string, ids?: string[]) => Promise<MatchableJob[]>;
  /** Ids among `ids` that already have an application status; those are skipped. Wired by the Tracker. */
  hasApplication?: (userId: string, ids: string[]) => Promise<Set<string>>;
  /** Classifies Jobs into Job facts; without it `classify` does nothing. */
  ai?: Pick<Ai, 'run'>;
  /** Receives an item for each score below the threshold after a classification; without it nothing is raised. */
  review?: Pick<Review, 'create'>;
  /** Used when neither the Target nor the Global defaults set alertThreshold. */
  defaultAlertThreshold?: number;
  /**
   * Most AI calls one classification pass makes (a throughput limit, not a spend cap): the Jobs left over wait
   * for the next pass, oldest first, so nothing is dropped. Default 50.
   */
  maxCallsPerPass?: number;
  places?: PlaceTable;
}

/** What matching some Jobs against the active Targets did. */
export interface MatchResult {
  /** Job and Target pairs that became candidates. */
  candidates: number;
  /** Of those, the pairs that got a new fit score. */
  scored: number;
  /** Of those, the ones at or above the alert threshold (the Job is tagged with the Target). */
  tagged: number;
}

/** A Postgres array literal of uuids, bound as one parameter (drizzle spreads a JS array into many). */
const uuidArray = (ids: string[]): string => `{${ids.join(',')}}`;

/** What one classification pass did, the matching of the newly classified Jobs included. */
export interface ClassifyResult extends MatchResult {
  /** Jobs that got their Job facts. */
  classified: number;
  /** Review items raised for scores below the threshold (not counting ones that already existed). */
  rejections: number;
  /** AI calls made, failed ones included. */
  calls: number;
  /** Sum of the costs the runner reported; null when no call reported one (unknown, not 0). */
  costUsd: number | null;
  /** One line per failed call, with its error class. */
  errors: string[];
}

/** A pass that did nothing. */
export const emptyClassifyResult = (): ClassifyResult => ({
  classified: 0,
  candidates: 0,
  scored: 0,
  tagged: 0,
  rejections: 0,
  calls: 0,
  costUsd: null,
  errors: [],
});

/** A classified Job's facts with the runner, model and time that produced them. */
export interface JobFactsView {
  facts: JobFacts;
  runner: string;
  model: string;
  classifiedAt: Date;
}

/** A Job and Target pair that is tagged now and is new to a digest. */
export interface NewTag {
  jobId: string;
  targetId: string;
  targetName: string;
  /** null only for an override on a pair that was never scored. */
  score: number | null;
  reasons: string[];
  /** The user disagreed with an AI fit rejection, so the pair is tagged whatever its score. */
  override: boolean;
}

/** One Job's standing with one Target it is a candidate for. */
export interface JobScore {
  targetId: string;
  targetName: string;
  /** The place could not be resolved, so the radius was not checked. */
  unknownLocation: boolean;
  /** null only for a candidate made before fit scores were computed with it. */
  score: number | null;
  reasons: string[];
  redFlags: string[];
  tagged: boolean;
}

/** Why a Job is not a candidate of one Target. */
export type JobDrop = Drop & {
  jobId: string;
  targetId: string;
  targetName: string;
  evaluatedAt: Date;
};

export interface Matching {
  /**
   * Hard filters and fact checks of each active Target over the given Jobs: candidates with their fit scores, a
   * Drop reason for every other Job (awaiting_facts for a Job not classified yet). Raises no Review items.
   */
  run: (userId: string, jobIds: string[]) => Promise<MatchResult>;
  listTargets: (userId: string) => Promise<TargetView[]>;
  /**
   * Creates the Target or updates the one with this name; criteria keys not given keep their value, null clears one.
   * Then rematches it over every matchable Job and replaces its candidates, Drop reasons and scores (a paused
   * Target keeps none). A rematch raises no Review items.
   */
  upsertTarget: (userId: string, input: UpsertTargetInput) => Promise<TargetView>;
  getGlobalDefaults: (userId: string) => Promise<Criteria>;
  updateGlobalDefaults: (userId: string, patch: CriteriaPatch) => Promise<Criteria>;
  /** Ids of the candidates of a Target, for list_jobs. */
  listJobIds: (
    userId: string,
    filter: { targetId: string; minScore?: number; tagged?: boolean },
  ) => Promise<string[]>;
  /**
   * Classifies the user's unclassified Jobs into Job facts (Jobs with an application status never), fewest
   * failed attempts first then oldest, up to the per-pass call limit; stops after the runner fails three
   * times in a row. Then matches every active Target over the Jobs it classified (replacing their awaiting_facts
   * Drop reasons) and raises an ai_fit_rejection item for each new score below the threshold. Without an AI
   * runner it does nothing.
   */
  classify: (userId: string) => Promise<ClassifyResult>;
  /** The Job's facts; null while it is unclassified. */
  getJobFacts: (userId: string, jobId: string) => Promise<JobFactsView | null>;
  /**
   * Applies a decided ai_fit_rejection item inside the decision's transaction: a disagreement tags the Job
   * with the Target (a stored override, so the tag survives threshold edits), a confirmation changes nothing.
   * Idempotent. Throws when the subject is not a Job and Target pair.
   */
  applyFitRejection: (
    tx: Pick<Db, 'insert' | 'select'>,
    userId: string,
    subject: Record<string, string>,
    decision: ReviewDecision,
  ) => Promise<void>;
  /**
   * The Job's score and tag for each Target it is a candidate for. The tag is derived on every read: a
   * score at or above the threshold the Target resolves to now, so editing a threshold retags without a new call.
   */
  listScores: (userId: string, jobId: string) => Promise<JobScore[]>;
  /** The Drop reasons of one Job (per Target) or of one Target (per Job), ordered by Target name then Job id. */
  listDrops: (userId: string, filter: { jobId?: string; targetId?: string }) => Promise<JobDrop[]>;
  /**
   * The pairs tagged now that were scored at or after `since`, plus every tag override whatever its date (the
   * caller, the digest, remembers which pairs it already listed). Candidates of active Targets only; a pair
   * whose score fell under a raised threshold is not listed.
   */
  listNewTags: (userId: string, since: Date) => Promise<NewTag[]>;
  /** Search parameters for the active Targets: one per keyword and location, none for a Target that sets neither. */
  searchQueries: (userId: string) => Promise<SearchQuery[]>;
  /**
   * The keyword and location pairs of the active Targets for text-search Sources (JSearch): saved URL searches
   * never included, a radius only with a location, a pair once, at most MAX_QUERIES.
   */
  textQueries: (userId: string) => Promise<TextQuery[]>;
}

const DEFAULT_ALERT_THRESHOLD = 70;
const DEFAULT_MAX_CALLS_PER_PASS = 50;
/** A dead runner fails every call; this many runner-wide failures in a row end the pass. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Most search requests one fetch makes (keywords x places over all active Targets). */
export const MAX_QUERIES = 50;
/** Drop rows per insert: 7 columns each stays far under the 65535 parameters of one statement. */
const DROP_CHUNK = 1000;

const read = (stored: unknown): Criteria =>
  criteriaSchema.parse({ ...emptyCriteria(), ...(stored as object) });

export function createMatching(
  db: Db,
  {
    loadJobs,
    hasApplication,
    ai,
    review,
    defaultAlertThreshold = DEFAULT_ALERT_THRESHOLD,
    maxCallsPerPass = DEFAULT_MAX_CALLS_PER_PASS,
    places,
  }: MatchingDeps,
): Matching {
  const table = places ?? germanPlaces();

  const getGlobals = async (userId: string): Promise<Criteria> => {
    const [row] = await db.select().from(globalDefaults).where(eq(globalDefaults.userId, userId));
    return row ? read(row.criteria) : emptyCriteria();
  };

  /** The alert threshold a Target uses: its own, then the Global default, then the configured one. 0 is real. */
  const thresholdOf = (globals: Criteria, target: Criteria): number =>
    resolveCriteria(globals, target).alertThreshold ?? defaultAlertThreshold;

  const view = (globals: Criteria, t: typeof targets.$inferSelect): TargetView => {
    const criteria = read(t.criteria);
    return {
      id: t.id,
      name: t.name,
      paused: t.paused,
      criteria,
      resolved: resolveCriteria(globals, criteria),
    };
  };

  const activeTargets = async (userId: string): Promise<TargetView[]> => {
    const globals = await getGlobals(userId);
    const rows = await db
      .select()
      .from(targets)
      .where(and(eq(targets.userId, userId), eq(targets.paused, false)))
      .orderBy(asc(targets.name));
    return rows.map((t) => view(globals, t));
  };

  /**
   * Jobs Matching may look at (all of the user's when `jobIds` is not given), split into those with an
   * application status (never matched) and the rest.
   */
  const matchable = async (
    userId: string,
    jobIds?: string[],
  ): Promise<{ jobs: MatchableJob[]; applied: string[] }> => {
    const all = await loadJobs(userId, jobIds);
    if (!hasApplication || all.length === 0) return { jobs: all, applied: [] };
    const blocked = await hasApplication(
      userId,
      all.map((j) => j.id),
    );
    return {
      jobs: all.filter((j) => !blocked.has(j.id)),
      applied: all.filter((j) => blocked.has(j.id)).map((j) => j.id),
    };
  };

  /** The classified facts (with the model that answered) of the given Jobs, or of every Job of the user. */
  const factsOf = async (
    q: Pick<Db, 'select'>,
    userId: string,
    jobIds?: string[],
  ): Promise<Map<string, { facts: JobFacts; model: string }>> => {
    if (jobIds?.length === 0) return new Map();
    const rows = await q
      .select({ jobId: jobFacts.jobId, facts: jobFacts.facts, model: jobFacts.model })
      .from(jobFacts)
      .where(
        and(
          eq(jobFacts.userId, userId),
          isNotNull(jobFacts.facts),
          jobIds === undefined
            ? undefined
            : sql`${jobFacts.jobId} = any(${uuidArray(jobIds)}::uuid[])`,
        ),
      );
    return new Map(
      // A classified row always has its model: classify writes both in one update.
      rows.flatMap((r) =>
        r.facts && r.model !== null ? [[r.jobId, { facts: r.facts, model: r.model }] as const] : [],
      ),
    );
  };

  /** The hard filters and fact checks of a Target, with the Drop reason of every Job that did not pass. */
  const matchFor = (
    c: ResolvedCriteria,
    { jobs, applied }: Awaited<ReturnType<typeof matchable>>,
    facts: ReadonlyMap<string, { facts: JobFacts }>,
  ) => {
    const byJob = new Map([...facts].map(([id, f]) => [id, f.facts]));
    const { passed, dropped } = matchTarget(jobs, c, table, byJob);
    const already: Drop = { reason: 'already_applied', detail: null };
    return {
      passed,
      dropped: [
        ...applied.map((jobId) => ({ jobId, drop: already })),
        ...dropped.map((d) => ({ jobId: d.job.id, drop: d.drop })),
      ],
    };
  };

  /**
   * Stores a Target's outcome: new candidates with their fit scores, their Drop rows removed, and a Drop row
   * (replacing an older one) for each dropped Job that is not a candidate already (a run sees only new Jobs, and
   * an older pass stands until a rematch). With `raise` (the model that classified each Job, given only after a
   * classification) a new score below the threshold raises an ai_fit_rejection item in the same transaction.
   */
  const store = async (
    tx: Pick<Db, 'insert' | 'delete' | 'select'>,
    userId: string,
    target: TargetView,
    globals: Criteria,
    { passed, dropped }: ReturnType<typeof matchFor>,
    raise?: ReadonlyMap<string, { model: string }>,
  ): Promise<MatchResult & { rejections: number }> => {
    const out = { candidates: 0, scored: 0, tagged: 0, rejections: 0 };
    const targetId = target.id;
    if (passed.length > 0) {
      // Counted only when new: a Job that is already a candidate (seen again through a new Posting) is not.
      out.candidates = (
        await tx
          .insert(candidates)
          .values(
            passed.map((s) => ({
              userId,
              targetId,
              jobId: s.job.id,
              unknownLocation: s.unknownLocation,
            })),
          )
          .onConflictDoNothing()
          .returning({ jobId: candidates.jobId })
      ).length;
      // The fit score is computed in code whenever a Job becomes a candidate (ADR agent 0034).
      const inserted = await tx
        .insert(scores)
        .values(
          passed.map((s) => ({
            userId,
            targetId,
            jobId: s.job.id,
            score: s.score,
            reasons: s.facts.reasons,
            redFlags: s.facts.redFlags,
          })),
        )
        .onConflictDoNothing()
        .returning({ jobId: scores.jobId, score: scores.score });
      const threshold = thresholdOf(globals, target.criteria);
      for (const row of inserted) {
        out.scored += 1;
        // Only the score is stored: the tag is derived when read (see listScores). This count is the run's.
        if (row.score >= threshold) out.tagged += 1;
        else if (review && raise?.has(row.jobId)) {
          const item = await review.create(
            userId,
            {
              kind: 'ai_fit_rejection',
              subject: { jobId: row.jobId, targetId },
              model: raise.get(row.jobId)?.model ?? 'unknown',
            },
            tx,
          );
          if (item.created) out.rejections += 1;
        }
      }
      await tx.delete(drops).where(
        and(
          eq(drops.targetId, targetId),
          inArray(
            drops.jobId,
            passed.map((s) => s.job.id),
          ),
        ),
      );
    }
    // Chunked: a rematch drops nearly every stored Job, and one insert has at most 65535 parameters.
    for (let i = 0; i < dropped.length; i += DROP_CHUNK) {
      const chunk = dropped.slice(i, i + DROP_CHUNK);
      const kept = await tx
        .select({ jobId: candidates.jobId })
        .from(candidates)
        .where(
          and(
            eq(candidates.targetId, targetId),
            inArray(
              candidates.jobId,
              chunk.map((d) => d.jobId),
            ),
          ),
        );
      const candidate = new Set(kept.map((k) => k.jobId));
      const rows = chunk
        .filter((d) => !candidate.has(d.jobId))
        .map((d) => ({ userId, targetId, jobId: d.jobId, ...d.drop }));
      if (rows.length === 0) continue;
      await tx
        .insert(drops)
        .values(rows)
        .onConflictDoUpdate({
          target: [drops.targetId, drops.jobId],
          set: {
            reason: sql`excluded.reason`,
            detail: sql`excluded.detail`,
            evaluatedAt: sql`now()`,
          },
        });
    }
    return out;
  };

  /**
   * Jobs stored before an edit never reach `run` again, so an edited Target is matched over all of them and its
   * candidates, Drop reasons and scores replaced (role families and seniorities change the scores). Raises no
   * Review items. The caller holds the Target's row lock and runs this in its transaction.
   */
  const rematch = async (
    tx: Pick<Db, 'insert' | 'delete' | 'select'>,
    userId: string,
    globals: Criteria,
    target: typeof targets.$inferSelect,
  ): Promise<void> => {
    await tx.delete(candidates).where(eq(candidates.targetId, target.id));
    await tx.delete(scores).where(eq(scores.targetId, target.id));
    await tx.delete(drops).where(eq(drops.targetId, target.id));
    if (target.paused) return;
    const t = view(globals, target);
    await store(
      tx,
      userId,
      t,
      globals,
      matchFor(t.resolved, await matchable(userId), await factsOf(tx, userId)),
    );
  };

  /** Matches each active Target over the Jobs, each under its Target row lock, and sums the counts. */
  const matchActive = async (
    userId: string,
    jobs: Awaited<ReturnType<typeof matchable>>,
    facts: ReadonlyMap<string, { facts: JobFacts; model: string }>,
    raise: boolean,
  ): Promise<MatchResult & { rejections: number }> => {
    const total = { candidates: 0, scored: 0, tagged: 0, rejections: 0 };
    const globals = await getGlobals(userId);
    for (const { id } of await activeTargets(userId)) {
      // The Target row lock keeps a run from adding candidates computed from criteria a concurrent
      // edit has just replaced; the criteria are read again under the lock.
      const counts = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(targets).where(eq(targets.id, id)).for('update');
        if (!row || row.paused) return null;
        const t = view(globals, row);
        return store(
          tx,
          userId,
          t,
          globals,
          matchFor(t.resolved, jobs, facts),
          raise ? facts : undefined,
        );
      });
      if (!counts) continue;
      total.candidates += counts.candidates;
      total.scored += counts.scored;
      total.tagged += counts.tagged;
      total.rejections += counts.rejections;
    }
    return total;
  };

  return {
    async run(userId, jobIds) {
      const none = { candidates: 0, scored: 0, tagged: 0 };
      if (jobIds.length === 0) return none;
      const jobs = await matchable(userId, jobIds);
      if (jobs.jobs.length === 0 && jobs.applied.length === 0) return none;
      const {
        candidates: c,
        scored,
        tagged,
      } = await matchActive(
        userId,
        jobs,
        await factsOf(
          db,
          userId,
          jobs.jobs.map((j) => j.id),
        ),
        false,
      );
      return { candidates: c, scored, tagged };
    },

    async listTargets(userId) {
      const globals = await getGlobals(userId);
      const rows = await db
        .select()
        .from(targets)
        .where(eq(targets.userId, userId))
        .orderBy(asc(targets.name));
      return rows.map((t) => view(globals, t));
    },

    async upsertTarget(userId, { name, paused, criteria }) {
      const patch = criteria ?? {};
      if (patch.goneColdDays !== undefined) {
        throw new Error('goneColdDays is a Global default: set it with update_global_defaults');
      }
      const updated = await db.transaction(async (tx) => {
        // The row lock serializes two edits of the same Target, so neither patch is lost.
        await tx
          .insert(targets)
          .values({ userId, name, criteria: emptyCriteria() })
          .onConflictDoNothing();
        const [row] = await tx
          .select()
          .from(targets)
          .where(and(eq(targets.userId, userId), eq(targets.name, name)))
          .for('update');
        if (!row) throw new Error('target vanished during upsert');
        const [saved] = await tx
          .update(targets)
          .set({
            criteria: applyPatch(read(row.criteria), patch),
            paused: paused ?? row.paused,
            updatedAt: new Date(),
          })
          .where(eq(targets.id, row.id))
          .returning();
        if (!saved) throw new Error('target update returned no row');
        await rematch(tx, userId, await getGlobals(userId), saved);
        return saved;
      });
      return view(await getGlobals(userId), updated);
    },

    getGlobalDefaults: getGlobals,

    async updateGlobalDefaults(userId, patch) {
      return db.transaction(async (tx) => {
        await tx
          .insert(globalDefaults)
          .values({ userId, criteria: emptyCriteria() })
          .onConflictDoNothing();
        const [row] = await tx
          .select()
          .from(globalDefaults)
          .where(eq(globalDefaults.userId, userId))
          .for('update');
        const next = applyPatch(read(row?.criteria), patch);
        await tx
          .update(globalDefaults)
          .set({ criteria: next, updatedAt: new Date() })
          .where(eq(globalDefaults.userId, userId));
        // Targets inherit from the defaults, so each one is matched again under its own row lock.
        // (upsertTarget locks only its Target row and reads the defaults without a lock, so no lock cycle.)
        const rows = await tx
          .select()
          .from(targets)
          .where(and(eq(targets.userId, userId), eq(targets.paused, false)))
          .orderBy(asc(targets.name))
          .for('update');
        for (const t of rows) await rematch(tx, userId, next, t);
        return next;
      });
    },

    async listJobIds(userId, { targetId, minScore, tagged }) {
      const where = and(eq(candidates.userId, userId), eq(candidates.targetId, targetId));
      // minScore 0 is a real filter (it needs a score), so it is tested against undefined, not falsy.
      const conditions = [];
      if (minScore !== undefined) conditions.push(gte(scores.score, minScore));
      if (tagged !== undefined) {
        const [t] = await db
          .select()
          .from(targets)
          .where(and(eq(targets.id, targetId), eq(targets.userId, userId)));
        if (!t) return [];
        const threshold = thresholdOf(await getGlobals(userId), read(t.criteria));
        // A Job with a tag override (the user disagreed with its rejection) is tagged whatever its score.
        conditions.push(
          tagged
            ? or(gte(scores.score, threshold), isNotNull(tagOverrides.id))
            : and(lt(scores.score, threshold), isNull(tagOverrides.id)),
        );
      }
      const rows =
        conditions.length === 0
          ? await db.select({ jobId: candidates.jobId }).from(candidates).where(where)
          : await db
              .select({ jobId: candidates.jobId })
              .from(candidates)
              .innerJoin(
                scores,
                and(eq(scores.targetId, candidates.targetId), eq(scores.jobId, candidates.jobId)),
              )
              .leftJoin(
                tagOverrides,
                and(
                  eq(tagOverrides.userId, candidates.userId),
                  eq(tagOverrides.targetId, candidates.targetId),
                  eq(tagOverrides.jobId, candidates.jobId),
                ),
              )
              .where(and(where, ...conditions));
      return rows.map((r) => r.jobId);
    },

    async listScores(userId, jobId) {
      const rows = await db
        .select({ c: candidates, t: targets, s: scores, o: tagOverrides.id })
        .from(candidates)
        .innerJoin(targets, eq(targets.id, candidates.targetId))
        .leftJoin(
          scores,
          and(eq(scores.targetId, candidates.targetId), eq(scores.jobId, candidates.jobId)),
        )
        .leftJoin(
          tagOverrides,
          and(
            eq(tagOverrides.userId, candidates.userId),
            eq(tagOverrides.targetId, candidates.targetId),
            eq(tagOverrides.jobId, candidates.jobId),
          ),
        )
        .where(and(eq(candidates.userId, userId), eq(candidates.jobId, jobId)))
        .orderBy(asc(targets.name));
      const globals = await getGlobals(userId);
      return rows.map(({ c, t, s, o }) => ({
        targetId: c.targetId,
        targetName: t.name,
        unknownLocation: c.unknownLocation,
        score: s?.score ?? null,
        reasons: s?.reasons ?? [],
        redFlags: s?.redFlags ?? [],
        tagged: o !== null || (s !== null && s.score >= thresholdOf(globals, read(t.criteria))),
      }));
    },

    async listDrops(userId, { jobId, targetId }) {
      const rows = await db
        .select({ d: drops, targetName: targets.name })
        .from(drops)
        .innerJoin(targets, eq(targets.id, drops.targetId))
        .where(
          and(
            eq(drops.userId, userId),
            jobId === undefined ? undefined : eq(drops.jobId, jobId),
            targetId === undefined ? undefined : eq(drops.targetId, targetId),
          ),
        )
        .orderBy(asc(targets.name), asc(drops.jobId));
      return rows.map(({ d, targetName }) => ({
        ...({ reason: d.reason, detail: d.detail } as Drop),
        jobId: d.jobId,
        targetId: d.targetId,
        targetName,
        evaluatedAt: d.evaluatedAt,
      }));
    },

    async listNewTags(userId, since) {
      const rows = await db
        .select({ jobId: candidates.jobId, t: targets, s: scores, o: tagOverrides.id })
        .from(candidates)
        .innerJoin(targets, eq(targets.id, candidates.targetId))
        .leftJoin(
          scores,
          and(eq(scores.targetId, candidates.targetId), eq(scores.jobId, candidates.jobId)),
        )
        .leftJoin(
          tagOverrides,
          and(
            eq(tagOverrides.userId, candidates.userId),
            eq(tagOverrides.targetId, candidates.targetId),
            eq(tagOverrides.jobId, candidates.jobId),
          ),
        )
        .where(and(eq(candidates.userId, userId), eq(targets.paused, false)))
        .orderBy(asc(candidates.jobId), asc(targets.name));
      const globals = await getGlobals(userId);
      return rows.flatMap(({ jobId, t, s, o }) => {
        const override = o !== null;
        const byScore =
          s !== null && s.scoredAt >= since && s.score >= thresholdOf(globals, read(t.criteria));
        if (!override && !byScore) return [];
        return [
          {
            jobId,
            targetId: t.id,
            targetName: t.name,
            score: s?.score ?? null,
            reasons: s?.reasons ?? [],
            override,
          },
        ];
      });
    },

    async applyFitRejection(tx, userId, subject, decision) {
      const { jobId, targetId } = fitRejectionSubject.parse(subject);
      if (decision === 'confirm') return;
      // The subject comes from the user's own item, but the module that writes an override checks it.
      const [owned] = await tx
        .select({ id: targets.id })
        .from(targets)
        .where(and(eq(targets.id, targetId), eq(targets.userId, userId)));
      if (!owned) throw new Error("the Target of this item is not the user's");
      await tx.insert(tagOverrides).values({ userId, targetId, jobId }).onConflictDoNothing();
    },

    async classify(userId) {
      const result = emptyClassifyResult();
      if (!ai) return result;
      // ponytail: loads every matchable Job each pass to find the ones without a row; an ids-only loader
      // from Discovery if the Job count makes this slow.
      const { jobs } = await matchable(userId);
      const byId = new Map(jobs.map((j) => [j.id, j]));
      for (let i = 0; i < jobs.length; i += DROP_CHUNK) {
        await db
          .insert(jobFacts)
          .values(
            jobs
              .slice(i, i + DROP_CHUNK)
              .map((j) => ({ userId, jobId: j.id, jobSeenAt: j.recency })),
          )
          .onConflictDoNothing();
      }
      // Jobs classified by an earlier pass whose matching never ran (it threw, or the worker stopped between the
      // commits and the match) still carry awaiting_facts: match them first, raising no Review item.
      const stuck = (
        await db
          .selectDistinct({ jobId: drops.jobId })
          .from(drops)
          .innerJoin(
            jobFacts,
            and(eq(jobFacts.userId, drops.userId), eq(jobFacts.jobId, drops.jobId)),
          )
          .where(
            and(
              eq(drops.userId, userId),
              eq(drops.reason, 'awaiting_facts'),
              isNotNull(jobFacts.facts),
            ),
          )
      ).flatMap(({ jobId }) => byId.get(jobId) ?? []);
      if (stuck.length > 0) {
        const healed = await matchActive(
          userId,
          { jobs: stuck, applied: [] },
          await factsOf(
            db,
            userId,
            stuck.map((j) => j.id),
          ),
          false,
        );
        result.candidates += healed.candidates;
        result.scored += healed.scored;
        result.tagged += healed.tagged;
      }
      const ids = [...byId.keys()];
      const seen: string[] = [];
      const classifiedIds: string[] = [];
      let runnerFailuresInARow = 0;
      while (
        ids.length > 0 &&
        runnerFailuresInARow < MAX_CONSECUTIVE_FAILURES &&
        result.calls < maxCallsPerPass
      ) {
        // The row lock is held through the AI call, as scoring does: a second worker skips this Job, and the
        // database frees it if this worker dies.
        const step = await db.transaction(
          async (
            tx,
          ): Promise<'none' | 'skipped' | 'classified' | 'job_failed' | 'runner_failed'> => {
            const [picked] = await tx
              .select({ id: jobFacts.id, jobId: jobFacts.jobId })
              .from(jobFacts)
              .where(
                and(
                  eq(jobFacts.userId, userId),
                  isNull(jobFacts.facts),
                  // One array literal parameter, so any number of Jobs fits in the query.
                  sql`${jobFacts.jobId} = any(${uuidArray(ids)}::uuid[])`,
                  seen.length > 0
                    ? sql`not (${jobFacts.id} = any(${uuidArray(seen)}::uuid[]))`
                    : undefined,
                ),
              )
              .orderBy(asc(jobFacts.attempts), asc(jobFacts.jobSeenAt), asc(jobFacts.id))
              .limit(1)
              .for('update', { skipLocked: true });
            if (!picked) return 'none';
            seen.push(picked.id);
            const job = byId.get(picked.jobId);
            if (!job) return 'skipped';
            result.calls += 1;
            let answered;
            try {
              answered = await withLogContext({ jobId: picked.jobId }, () =>
                ai.run(userId, 'job_facts', buildJobFactsPrompt(job), parseJobFacts),
              );
            } catch (err) {
              const cls = err instanceof AiError ? err.errorClass : 'request';
              // One line per failed attempt, naming its runner: the Pipeline opens ai:<runner>:<class> from it.
              const attempts = err instanceof AiError ? err.attempts : [];
              if (attempts.length === 0) result.errors.push(`job facts failed (${cls}) for a Job`);
              for (const f of attempts)
                result.errors.push(`job facts failed (${f.errorClass}) on ${f.runner} for a Job`);
              if (isRunnerWide(cls)) return 'runner_failed';
              await tx
                .update(jobFacts)
                .set({ attempts: sql`${jobFacts.attempts} + 1` })
                .where(eq(jobFacts.id, picked.id));
              return 'job_failed';
            }
            // The backup answered: the primary's failed attempt still opens its failure type.
            for (const f of answered.failed)
              result.errors.push(`job facts failed (${f.errorClass}) on ${f.runner} for a Job`);
            if (answered.costUsd !== null)
              result.costUsd = (result.costUsd ?? 0) + answered.costUsd;
            await tx
              .update(jobFacts)
              .set({
                facts: withPostingLanguage(answered.value, job),
                runner: answered.runner,
                model: answered.model,
                classifiedAt: sql`now()`,
              })
              .where(eq(jobFacts.id, picked.id));
            result.classified += 1;
            classifiedIds.push(picked.jobId);
            return 'classified';
          },
        );
        if (step === 'none') break;
        runnerFailuresInARow = step === 'runner_failed' ? runnerFailuresInARow + 1 : 0;
      }
      if (classifiedIds.length > 0) {
        // The newly classified Jobs are matched now, replacing their awaiting_facts Drop reasons.
        const matched = await matchActive(
          userId,
          { jobs: classifiedIds.flatMap((id) => byId.get(id) ?? []), applied: [] },
          await factsOf(db, userId, classifiedIds),
          true,
        );
        result.candidates += matched.candidates;
        result.scored += matched.scored;
        result.tagged += matched.tagged;
        result.rejections = matched.rejections;
      }
      return result;
    },

    async getJobFacts(userId, jobId) {
      const [row] = await db
        .select()
        .from(jobFacts)
        .where(and(eq(jobFacts.userId, userId), eq(jobFacts.jobId, jobId)));
      if (!row?.facts || row.runner === null || row.model === null || row.classifiedAt === null)
        return null;
      return {
        facts: row.facts,
        runner: row.runner,
        model: row.model,
        classifiedAt: row.classifiedAt,
      };
    },

    async searchQueries(userId) {
      const seen = new Map<string, SearchQuery>();
      const targets = await activeTargets(userId);
      // Saved URL searches first, each with its own filters; criteria validation already accepted them.
      for (const { resolved: c } of targets) {
        for (const url of c.bundesagenturSearches ?? []) {
          const parsed = parseSearchUrl(url);
          if ('query' in parsed) seen.set(queryKey(parsed.query), parsed.query);
        }
      }
      for (const { resolved: c } of targets) {
        const words = c.keywords ?? [];
        const places = c.locations ?? [];
        if (words.length === 0 && places.length === 0) continue; // nothing to search for
        for (const was of words.length > 0 ? words : [undefined]) {
          for (const wo of places.length > 0 ? places : [undefined]) {
            const q: SearchQuery = {
              ...(was === undefined ? {} : { was }),
              ...(wo === undefined ? {} : { wo }),
              ...(wo !== undefined && c.radiusKm !== null ? { umkreis: c.radiusKm } : {}),
            };
            seen.set(queryKey(q), q);
          }
        }
      }
      // ponytail: first MAX_QUERIES in Target name order; a fair split per Target if someone needs more than that.
      return [...seen.values()].slice(0, MAX_QUERIES);
    },

    async textQueries(userId) {
      const seen = new Map<string, TextQuery>();
      for (const { resolved: c } of await activeTargets(userId)) {
        const words = c.keywords ?? [];
        const places = c.locations ?? [];
        for (const keyword of words.length > 0 ? words : [undefined]) {
          for (const location of places.length > 0 ? places : [undefined]) {
            if (keyword === undefined && location === undefined) continue; // nothing to search for
            const q: TextQuery = {
              ...(keyword === undefined ? {} : { keyword }),
              ...(location === undefined ? {} : { location }),
              ...(location !== undefined && c.radiusKm !== null ? { radiusKm: c.radiusKm } : {}),
            };
            seen.set(JSON.stringify(Object.entries(q).sort()), q);
          }
        }
      }
      return [...seen.values()].slice(0, MAX_QUERIES);
    },
  };
}
