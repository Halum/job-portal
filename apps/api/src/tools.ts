import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { userSchema, type User } from '@job-portal/accounts';
import {
  ADD_JOB_LIMITS,
  ADD_JOB_SOURCES,
  DISCOVERY_STATES,
  DiscoveryError,
  SEARCH_WINDOWS,
  type AiMerge,
  type Discovery,
} from '@job-portal/discovery';
import type { AiLog } from '@job-portal/ai';
import {
  criteriaPatchSchema,
  criteriaSchema,
  DROP_REASONS,
  EMPLOYMENT_TYPES,
  IN_GERMANY,
  ROLE_FAMILIES,
  SENIORITIES,
  WORK_MODES,
  type Matching,
} from '@job-portal/matching';
import { RUN_STATUSES, type Pipeline } from '@job-portal/pipeline';
import type { Mail, Notify } from '@job-portal/mail';
import type { Documents } from '@job-portal/documents';
import type { Review } from '@job-portal/review';
import type { Logger } from '@job-portal/shared';
import { registerBoardTools, type BoardToolDeps } from './board-tools';
import { registerDocumentsTools } from './documents-tools';
import { registerMailTools } from './mail-tools';
import { registerReviewTools } from './review-tools';
import {
  ACTORS,
  APPLICATION_STATUSES,
  STAGES,
  TrackerError,
  type ApplicationTracking,
  type Tracker,
} from '@job-portal/tracker';

export interface ToolDeps {
  discovery: Discovery;
  matching: Matching;
  pipeline: Pipeline;
  /** The AI call log, for the totals in get_run_history. */
  aiLog: Pick<AiLog, 'totals'>;
  boards: BoardToolDeps;
  review: Review;
  documents: Documents;
  /** Applies decided ai_merge items; without it they cannot be decided. */
  aiMerge?: Pick<AiMerge, 'apply'>;
  /** The mail behind list_unmatched_mails and mail_match decisions; without it neither works. */
  mail?: Pick<Mail, 'listUnmatched' | 'getMatch' | 'applyMatch'>;
  notify?: Pick<Notify, 'sendLines'>;
  tracker: Tracker;
  logger: Logger;
}

const isoDate = z.string().describe('ISO 8601 timestamp, UTC');

const postingSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  sourcePostingId: z.string(),
  title: z.string(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  url: z.string(),
  publisher: z
    .string()
    .nullable()
    .describe('The site the posting was listed on; null unless an aggregating Source set it'),
  postedAt: isoDate.nullable(),
  firstSeenAt: isoDate,
  lastSeenAt: isoDate,
});

const jobUrl = z.url({ protocol: /^https?$/ }).max(ADD_JOB_LIMITS.url);

const trackingSchema = z.object({
  discoveryState: z.enum(DISCOVERY_STATES),
  applicationStatus: z.enum(APPLICATION_STATUSES).nullable(),
  furthestStage: z.enum(STAGES).nullable(),
  appliedOn: z.string().nullable().describe('YYYY-MM-DD in the user timezone'),
  applyBy: z.string().nullable().describe('YYYY-MM-DD in the user timezone'),
});

const dayInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

const timelineSchema = z.object({
  id: z.string(),
  field: z.enum(['discovery', 'application']),
  from: z.string().nullable(),
  to: z.string().nullable(),
  actor: z.enum(ACTORS),
  evidence: z.string().nullable(),
  undoes: z.string().nullable(),
  createdAt: isoDate,
});

const noteSchema = z.object({ id: z.string(), text: z.string(), createdAt: isoDate });

const jobSchema = z.object({
  tracking: trackingSchema,
  id: z.string(),
  title: z.string(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  discoveryState: z.enum(DISCOVERY_STATES),
  createdAt: isoDate,
  postings: z.array(postingSchema),
});

const scoreSchema = z.object({
  targetId: z.string(),
  targetName: z.string(),
  unknownLocation: z
    .boolean()
    .describe('The place could not be resolved, so the radius was not checked.'),
  score: z
    .number()
    .nullable()
    .describe(
      'Fit score 0 to 100, computed in code from the Job facts and the Target (role family, Germany, work mode, seniority)',
    ),
  reasons: z.array(z.string()),
  redFlags: z.array(z.string()),
  tagged: z.boolean().describe('Scored at or above the alert threshold.'),
});

const dropSchema = z.object({
  reason: z
    .enum(DROP_REASONS)
    .describe('The first check that kept the Job from becoming a candidate of the Target'),
  detail: z
    .record(z.string(), z.union([z.string(), z.number(), z.array(z.string())]))
    .nullable()
    .describe(
      'What the check found: word (exclusion_word), entry (blocked_company), distanceKm and nearest (too_far), employmentType (employment_type), primaryFamily and secondaryFamilies (role_family), unmet, the required languages above the Target language ability such as de:B2 (language); null for the others (awaiting_facts: the Job waits for its Job facts)',
    ),
});

const jobFactsSchema = z
  .object({
    facts: z.object({
      primaryFamily: z.enum(ROLE_FAMILIES),
      secondaryFamilies: z.array(z.enum(ROLE_FAMILIES)),
      seniority: z.enum(SENIORITIES),
      employmentType: z.enum(EMPLOYMENT_TYPES),
      workMode: z.enum(WORK_MODES),
      inGermany: z.enum(IN_GERMANY),
      yearsRequired: z.number().nullable(),
      languages: z.array(
        z.object({
          language: z.string(),
          required: z.enum(['none', 'optional', 'required']),
          level: z.string().nullable(),
          phrase: z.string().nullable(),
        }),
      ),
      reasons: z.array(z.string()),
      redFlags: z.array(z.string()),
      postingLanguage: z.enum(['de', 'en', 'unknown']).describe('Read in code from common words'),
      germanImplied: z
        .boolean()
        .describe(
          'The posting is in German and names no German requirement, so German at B2 is implied',
        ),
    }),
    runner: z.string(),
    model: z.string(),
    classifiedAt: isoDate,
  })
  .nullable()
  .describe(
    'The Job facts the AI classified once for this Job (role families, seniority, employment type, work mode, inGermany, years, languages), with the runner and model that answered; null while the Job waits for classification',
  );

const runSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  status: z.enum(RUN_STATUSES),
  fetched: z.number(),
  newPostings: z.number(),
  prerankPassed: z
    .number()
    .describe('Job and Target pairs that became candidates in this run (the name is historical)'),
  scored: z.number().describe('Of those, the pairs that got a fit score, computed in code'),
  tagged: z.number().describe('Of those, the pairs at or above the alert threshold'),
  classified: z.number().describe('Jobs classified into Job facts in this run'),
  aiRejections: z
    .number()
    .describe(
      'ai_fit_rejection Review items raised in this run for scores below the threshold, after a classification',
    ),
  aiMergeItems: z
    .number()
    .describe(
      'ai_merge Review items raised in this run for pairs of Jobs the AI judged to be one job',
    ),
  aiCalls: z.number().describe('AI calls of this run: Job facts and merge checks'),
  aiCostUsd: z
    .number()
    .nullable()
    .describe('US dollars the runner reported for this run; null when it reported none'),
  searchWindow: z
    .enum(SEARCH_WINDOWS)
    .nullable()
    .describe(
      'How far back the run asked its Source for postings (date_posted); null on runs from before it was recorded',
    ),
  errors: z.array(z.string()),
  errorCount: z.number().describe('Length of errors'),
  startedAt: isoDate,
  finishedAt: isoDate.nullable(),
});

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const withDates = <T extends { postedAt: Date | null; firstSeenAt: Date; lastSeenAt: Date }>(
  p: T,
): Omit<T, 'postedAt' | 'firstSeenAt' | 'lastSeenAt'> & {
  postedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
} => ({
  ...p,
  postedAt: iso(p.postedAt),
  firstSeenAt: p.firstSeenAt.toISOString(),
  lastSeenAt: p.lastSeenAt.toISOString(),
});

const jobOut = <J extends { createdAt: Date; postings: Parameters<typeof withDates>[0][] }>(
  j: J,
): Omit<J, 'createdAt' | 'postings'> & {
  createdAt: string;
  postings: ReturnType<typeof withDates>[];
} => ({ ...j, createdAt: j.createdAt.toISOString(), postings: j.postings.map(withDates) });

const text = (value: unknown): { type: 'text'; text: string } => ({
  type: 'text',
  text: JSON.stringify(value),
});

const targetSchema = z.object({
  id: z.string(),
  name: z.string(),
  paused: z.boolean(),
  criteria: criteriaSchema.describe(
    'Fields set on this Target; null means inherit the Global default',
  ),
  resolved: criteriaSchema
    .omit({ goneColdDays: true })
    .describe('What the Target uses after falling back to the Global defaults'),
});

/** A tool error: the message of an expected refusal as it is, a fixed text for anything else (never a raw database error). */
const failure = (
  err: unknown,
  fallback: string,
): { isError: true; content: { type: 'text'; text: string }[] } => ({
  isError: true,
  content: [{ type: 'text', text: err instanceof DiscoveryError ? err.message : fallback }],
});

const NO_APPLICATION: ApplicationTracking = {
  applicationStatus: null,
  furthestStage: null,
  appliedOn: null,
  applyBy: null,
};

/** A refused change is a tool error with the reason; anything else is a real failure and propagates. */
async function refusable<T>(
  run: () => Promise<T>,
): Promise<
  | { ok: true; value: T }
  | { ok: false; error: { isError: true; content: { type: 'text'; text: string }[] } }
> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    if (err instanceof TrackerError) {
      return {
        ok: false,
        error: { isError: true, content: [{ type: 'text', text: err.message }] },
      };
    }
    throw err;
  }
}

export function registerTools(
  mcp: McpServer,
  user: User,
  {
    discovery,
    matching,
    pipeline,
    tracker,
    aiLog,
    boards,
    documents,
    review,
    aiMerge,
    mail,
    notify,
    logger,
  }: ToolDeps,
): void {
  registerBoardTools(mcp, user, boards, logger);
  registerDocumentsTools(mcp, user, documents, logger);
  registerReviewTools(mcp, user, { review, discovery, matching, aiMerge, mail, notify, logger });
  if (mail) registerMailTools(mcp, user, mail);

  mcp.registerTool(
    'whoami',
    {
      description: 'Return the id, email and timezone of the authenticated user.',
      outputSchema: userSchema.shape,
    },
    () => ({ content: [text(user)], structuredContent: user }),
  );

  mcp.registerTool(
    'list_jobs',
    {
      description:
        'List stored Jobs with their postings and tracking, ordered and paged by Job id. All filters apply before paging, so a page is full whenever enough Jobs match. Pass nextCursor back as cursor for the next page.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.uuid().optional().describe('The nextCursor of the previous page.'),
        targetId: z
          .uuid()
          .optional()
          .describe(
            'Only the candidates of this Target: Jobs that passed its hard filters and fact checks.',
          ),
        minScore: z
          .number()
          .int()
          .min(0)
          .max(100)
          .optional()
          .describe(
            'With targetId: only Jobs whose fit score for that Target is at least this. Unscored Jobs never match, not even 0.',
          ),
        tagged: z
          .boolean()
          .optional()
          .describe(
            'With targetId: true keeps Jobs scored at or above the threshold the Target uses now, false keeps Jobs scored below it. Unscored Jobs match neither.',
          ),
        dropped: z
          .boolean()
          .optional()
          .describe(
            'With targetId: true lists the Jobs that did not become candidates of that Target instead, each with its drop reason. Not with minScore or tagged.',
          ),
        discoveryState: z.enum(DISCOVERY_STATES).optional(),
        applicationStatus: z.enum(APPLICATION_STATUSES).optional(),
        discoveredSince: z.iso
          .datetime()
          .optional()
          .describe('Only Jobs first seen at or after this instant.'),
        applyByBefore: dayInput
          .optional()
          .describe('Only Jobs with an apply-by date on or before this day.'),
        url: jobUrl
          .optional()
          .describe(
            'A job link: only the Job that has a Posting on the same URL key (LinkedIn and Indeed links by the site job id, so another host or slug still matches). A read-only lookup, it adds nothing.',
          ),
      },
      outputSchema: {
        jobs: z.array(jobSchema.extend({ drop: dropSchema.optional() })),
        nextCursor: z.string().nullable(),
      },
    },
    async ({
      limit,
      cursor,
      targetId,
      minScore,
      tagged,
      dropped,
      discoveryState,
      applicationStatus,
      discoveredSince,
      applyByBefore,
      url,
    }) => {
      if (
        dropped === true &&
        (targetId === undefined || minScore !== undefined || tagged !== undefined)
      ) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'dropped needs targetId and does not go with minScore or tagged: dropped Jobs have no score',
            },
          ],
        };
      }
      if ((minScore !== undefined || tagged !== undefined) && targetId === undefined) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'minScore and tagged need targetId: scores are per Target',
            },
          ],
        };
      }
      const filtered = await refusable(async () =>
        applicationStatus || applyByBefore
          ? tracker.findJobIds(user.id, { applicationStatus, applyByOnOrBefore: applyByBefore })
          : null,
      );
      if (!filtered.ok) return filtered.error;
      const drops =
        dropped === true && targetId
          ? new Map(
              (await matching.listDrops(user.id, { targetId })).map((d) => [
                d.jobId,
                { reason: d.reason, detail: d.detail },
              ]),
            )
          : null;
      const byTarget = drops
        ? new Set(drops.keys())
        : targetId
          ? new Set(await matching.listJobIds(user.id, { targetId, minScore, tagged }))
          : null;
      const jobIds =
        filtered.value && byTarget
          ? filtered.value.filter((id) => byTarget.has(id))
          : (filtered.value ?? (byTarget ? [...byTarget] : undefined));
      const page = await discovery.listJobs(user.id, {
        limit,
        cursor,
        discoveryState,
        jobIds,
        url,
        discoveredSince: discoveredSince ? new Date(discoveredSince) : undefined,
      });
      const states = await tracker.getStates(
        user.id,
        page.jobs.map((j) => j.id),
      );
      const out = {
        jobs: page.jobs.map((j) => ({
          ...jobOut(j),
          tracking: { discoveryState: j.discoveryState, ...(states.get(j.id) ?? NO_APPLICATION) },
          ...(drops?.has(j.id) ? { drop: drops.get(j.id) } : {}),
        })),
        nextCursor: page.nextCursor,
      };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'get_job',
    {
      description:
        'Get one Job with all its postings (each as the source gave it), its Job facts with the runner and model that classified it, its tracking, its Timeline (oldest first), its notes, for each Target it is a candidate for its fit score (computed in code from the Job facts), reasons, red flags, tag and unknown-location flag, for each Target it did not become a candidate of the drop reason (drops), and a packets summary (Application packet count, newest version, version marked sent).',
      inputSchema: { jobId: z.uuid() },
      outputSchema: {
        job: jobSchema.extend({
          postings: z.array(postingSchema.extend({ raw: z.unknown() })),
          timeline: z.array(timelineSchema),
          notes: z.array(noteSchema),
          facts: jobFactsSchema,
          scores: z.array(scoreSchema),
          drops: z
            .array(
              dropSchema.extend({
                targetId: z.string(),
                targetName: z.string(),
                evaluatedAt: isoDate,
              }),
            )
            .describe('Per Target the Job is not a candidate of: the first check that dropped it'),
          packets: z
            .object({
              count: z.number(),
              currentVersion: z.number().nullable(),
              sentVersion: z.number().nullable(),
            })
            .describe('Application packets: how many versions, the newest and the one marked sent'),
        }),
      },
    },
    async ({ jobId }) => {
      const job = await discovery.getJob(user.id, jobId);
      if (!job) return { isError: true, content: [{ type: 'text', text: `No Job ${jobId}` }] };
      const [states, { events, notes }, facts, scores, drops, packets] = await Promise.all([
        tracker.getStates(user.id, [jobId]),
        tracker.getTimeline(user.id, jobId),
        matching.getJobFacts(user.id, jobId),
        matching.listScores(user.id, jobId),
        matching.listDrops(user.id, { jobId }),
        documents.packetsOverview(user.id, jobId),
      ]);
      const out = {
        job: {
          ...job,
          createdAt: job.createdAt.toISOString(),
          postings: job.postings.map(withDates),
          tracking: {
            discoveryState: job.discoveryState,
            ...(states.get(jobId) ?? NO_APPLICATION),
          },
          timeline: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
          notes: notes.map((n) => ({ ...n, createdAt: n.createdAt.toISOString() })),
          facts: facts && { ...facts, classifiedAt: facts.classifiedAt.toISOString() },
          scores,
          drops: drops.map((d) => ({
            targetId: d.targetId,
            targetName: d.targetName,
            reason: d.reason,
            detail: d.detail,
            evaluatedAt: d.evaluatedAt.toISOString(),
          })),
          packets,
        },
      };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'add_job',
    {
      description:
        "Add a job by hand as a Posting. source is manual (default), linkedin or indeed; linkedin and indeed need a job link of that site and are refused otherwise. It goes through the same dedupe, so a later copy from a board merges with it, and adding the same job again returns the same Job. The answer says whether this call created the Job and lists the Job's other Postings (source, publisher, first seen, earliest first) in seenBefore, so you can tell which Sources already had it.",
      inputSchema: {
        title: z.string().min(1).max(ADD_JOB_LIMITS.title),
        company: z.string().min(1).max(ADD_JOB_LIMITS.company).optional(),
        city: z.string().min(1).max(ADD_JOB_LIMITS.city).optional(),
        url: jobUrl,
        source: z.enum(ADD_JOB_SOURCES).optional().describe('Default manual.'),
      },
      outputSchema: {
        jobId: z.string(),
        created: z.boolean().describe('True only when this call made a new Job.'),
        seenBefore: z
          .array(postingSchema.pick({ sourceId: true, publisher: true, firstSeenAt: true }))
          .describe("The Job's other Postings, earliest first; empty for a new Job."),
      },
    },
    async (input) => {
      try {
        const added = await discovery.addJob(user.id, input);
        const out = {
          ...added,
          seenBefore: added.seenBefore.map((s) => ({
            ...s,
            firstSeenAt: s.firstSeenAt.toISOString(),
          })),
        };
        return { content: [text(out)], structuredContent: out };
      } catch (err) {
        return failure(err, 'add_job failed');
      }
    },
  );

  mcp.registerTool(
    'split_job',
    {
      description:
        'Undo a wrong merge: move the given postings (ids from get_job) of a Job into a new Job. Rule and AI merges never put them back. At least one posting must stay in the original Job.',
      inputSchema: { jobId: z.uuid(), postingIds: z.array(z.uuid()).min(1) },
      outputSchema: { jobId: z.string(), splitCount: z.number() },
    },
    async ({ jobId, postingIds }) => {
      try {
        const out = await discovery.splitJob(user.id, jobId, postingIds);
        return { content: [text(out)], structuredContent: out };
      } catch (err) {
        return failure(err, 'split_job failed');
      }
    },
  );

  mcp.registerTool(
    'set_status',
    {
      description:
        'Change one thing about a Job: its discovery state (new, shortlisted, dismissed, expired) or its application status (applied, screening, interview, offer, accepted, declined, rejected, withdrawn). Applied takes appliedOn (default today in the user timezone) and an optional applyBy, only from the user or the skill, and a second Applied is refused with the existing date. Final statuses change only through undo_last_change. Set actor to skill when the applying skill makes the change.',
      inputSchema: {
        jobId: z.uuid(),
        actor: z.enum(['user', 'skill']).default('user'),
        discoveryState: z.enum(DISCOVERY_STATES).optional(),
        applicationStatus: z.enum(APPLICATION_STATUSES).optional(),
        appliedOn: dayInput.optional(),
        applyBy: dayInput.optional(),
        evidence: z.string().optional().describe('Why, for the Timeline.'),
      },
      outputSchema: { tracking: trackingSchema },
    },
    async ({ jobId, actor, discoveryState, applicationStatus, appliedOn, applyBy, evidence }) => {
      if ((discoveryState === undefined) === (applicationStatus === undefined)) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'give exactly one of discoveryState and applicationStatus',
            },
          ],
        };
      }
      const done = await refusable(() =>
        discoveryState
          ? tracker.setDiscoveryState(user.id, jobId, discoveryState, actor, evidence)
          : tracker.setApplicationStatus(user.id, jobId, {
              to: applicationStatus ?? 'applied',
              actor,
              evidence,
              appliedOn,
              applyBy,
              timezone: user.timezone,
            }),
      );
      if (!done.ok) return done.error;
      const out = { tracking: done.value };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'undo_last_change',
    {
      description:
        'Undo the last state change of a Job (discovery state or application status, including a final one). The undo is itself a Timeline event, and a second undo in a row is refused. Notes are not changes.',
      inputSchema: { jobId: z.uuid(), actor: z.enum(['user', 'skill']).default('user') },
      outputSchema: { tracking: trackingSchema },
    },
    async ({ jobId, actor }) => {
      const done = await refusable(() => tracker.undoLastChange(user.id, jobId, actor));
      if (!done.ok) return done.error;
      const out = { tracking: done.value };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'add_note',
    {
      description:
        'Add a free-text note to a Job (who called, what was said). Notes are not state changes.',
      inputSchema: { jobId: z.uuid(), text: z.string().min(1) },
      outputSchema: { note: noteSchema },
    },
    async ({ jobId, text: body }) => {
      if (!(await discovery.getJob(user.id, jobId))) {
        return { isError: true, content: [{ type: 'text' as const, text: `No Job ${jobId}` }] };
      }
      const note = await tracker.addNote(user.id, jobId, body);
      const out = { note: { ...note, createdAt: note.createdAt.toISOString() } };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'list_targets',
    {
      description:
        'List the Targets (named searches) with the criteria set on each and the criteria it ends up using after falling back to the Global defaults.',
      outputSchema: { targets: z.array(targetSchema) },
    },
    async () => {
      const out = { targets: await matching.listTargets(user.id) };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'upsert_target',
    {
      description:
        'Create a Target, or update the one with this name. Only the criteria keys you pass change; null clears a field so it inherits the Global default again. Exclusion words and blocked companies add up with the Global defaults. radiusKm 0 means the same city only; paused stops matching. The Target is matched at once over every stored Job from their Job facts, with no AI call, and its candidates, drop reasons and fit scores are replaced. Keywords only drive the searches; which Jobs become candidates is decided by the hard filters and the Job facts (roleFamilies, employmentTypes, languageAbility), and a Job not classified yet waits with drop reason awaiting_facts. salaryFloor is stored but not enforced yet (no source reports salary). roleFamilies, employmentTypes and seniorities are lists of distinct values from fixed lists (unknown is never one); unset everywhere, they mean every role family except other, every employment type except talent_pool and gig, and every seniority. The fit score is role 50 for a primary family in roleFamilies or 30 for a secondary one, in Germany 25 (unknown 10), work mode fitting remoteAllowed 10, seniority in seniorities 15 (unknown 8). The tag is derived from the score and alertThreshold when read.',
      inputSchema: {
        name: z.string().trim().min(1).max(100),
        paused: z.boolean().optional(),
        criteria: criteriaPatchSchema.optional(),
      },
      outputSchema: { target: targetSchema },
    },
    async (input) => {
      try {
        const out = { target: await matching.upsertTarget(user.id, input) };
        return { content: [text(out)], structuredContent: out };
      } catch (err) {
        return failure(err, 'upsert failed');
      }
    },
  );

  mcp.registerTool(
    'get_global_defaults',
    {
      description: 'Get the Global defaults every Target falls back to.',
      outputSchema: { defaults: criteriaSchema },
    },
    async () => {
      const out = { defaults: await matching.getGlobalDefaults(user.id) };
      return { content: [text(out)], structuredContent: out };
    },
  );

  mcp.registerTool(
    'update_global_defaults',
    {
      description:
        'Change the Global defaults. Only the keys you pass change; null clears a field. goneColdDays (integer of at least 1, null disables) is the number of days without a status change after which an application goes Gone cold; it only applies here, not on a Target. Every active Target is matched again at once, its candidates, drop reasons and fit scores replaced. roleFamilies, employmentTypes and seniorities are lists of distinct values from fixed lists (unknown is never one); unset everywhere, they mean every role family except other, every employment type except talent_pool and gig, and every seniority.',
      inputSchema: { criteria: criteriaPatchSchema },
      outputSchema: { defaults: criteriaSchema },
    },
    async ({ criteria }) => {
      try {
        const out = { defaults: await matching.updateGlobalDefaults(user.id, criteria) };
        return { content: [text(out)], structuredContent: out };
      } catch (err) {
        return failure(err, 'update failed');
      }
    },
  );

  mcp.registerTool(
    'get_run_history',
    {
      description:
        'List recent Runs, newest first: source, status, counts (fetched, new postings, prerankPassed: the pairs that became candidates, scored, tagged, classified, AI rejections, AI calls, AI cost in US dollars) and errors, plus aiTotals: every AI call ever logged for the user (calls, failures, tokens, cost where reported).',
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
      outputSchema: {
        runs: z.array(runSchema),
        aiTotals: z.object({
          calls: z.number(),
          failures: z.number(),
          inputTokens: z.number(),
          outputTokens: z.number(),
          costUsd: z.number().describe('Sum of the costs the runners reported.'),
        }),
      },
    },
    async ({ limit }) => {
      const [runs, aiTotals] = await Promise.all([
        pipeline.listRuns(user.id, limit ?? 20),
        aiLog.totals(user.id),
      ]);
      const out = {
        aiTotals,
        runs: runs.map((r) => ({
          ...r,
          errorCount: r.errors.length,
          startedAt: r.startedAt.toISOString(),
          finishedAt: iso(r.finishedAt),
        })),
      };
      return { content: [text(out)], structuredContent: out };
    },
  );
}
