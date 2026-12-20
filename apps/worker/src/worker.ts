import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { Pipeline } from '@job-portal/pipeline';
import { withLogContext, type Logger } from '@job-portal/shared';

export interface WorkerHandle {
  close: () => Promise<void>;
}

export interface ScheduledSource {
  sourceId: string;
  /** Integer of at least 1; validated by loadConfig. */
  intervalMinutes: number;
}

/** A check that runs on its own schedule next to the sources, such as the daily Gone cold check. */
export interface ScheduledCheck<T = unknown> {
  /** Integer of at least 1; validated by loadConfig. */
  intervalMinutes: number;
  run: () => Promise<T>;
}

export interface WorkerOptions {
  redisUrl: string;
  pipeline: Pipeline;
  userId: string;
  sources: ScheduledSource[];
  goneCold?: ScheduledCheck;
  /** The Gmail poll (run never throws for a Gmail, AI or token failure); null or unset means it is not scheduled. */
  mail?: ScheduledCheck<object> | null;
  logger: Logger;
  connectTimeoutMs?: number;
}

const QUEUE = 'pipeline';
/** Scheduler id and job name of the Gone cold check; a Source id is never this. */
const GONE_COLD = 'gone-cold';
/** Scheduler id and job name of the mail poll; a Source id is never this. */
const MAIL_JOB = 'mail';

/**
 * Marks stale runs failed, then schedules one BullMQ Job Scheduler per source (scheduler id =
 * source id, so re-registering on restart updates it) and runs each tick through the Pipeline.
 * ponytail: concurrency 1, so runs go one at a time; the Pipeline's one-active-run rule is the real guard.
 */
export async function startWorker({
  redisUrl,
  pipeline,
  userId,
  sources,
  goneCold,
  mail = null,
  logger,
  connectTimeoutMs = 10_000,
}: WorkerOptions): Promise<WorkerHandle> {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null, // required by BullMQ
    connectTimeout: connectTimeoutMs,
    retryStrategy: () => null,
  });
  const queue = new Queue(QUEUE, { connection });
  let worker: Worker | undefined;
  const close = async (): Promise<void> => {
    await worker?.close();
    await queue.close();
    connection.disconnect();
  };
  try {
    await queue.waitUntilReady();
    const stale = await pipeline.failStaleRuns();
    if (stale > 0) logger.warn({ event: 'run.stale', stale }, 'marked runs left running as failed');

    const wanted = new Set(sources.map((s) => s.sourceId));
    if (goneCold) wanted.add(GONE_COLD);
    if (mail) wanted.add(MAIL_JOB);
    for (const scheduler of await queue.getJobSchedulers()) {
      if (!wanted.has(scheduler.key)) await queue.removeJobScheduler(scheduler.key);
    }
    for (const { sourceId, intervalMinutes } of sources) {
      await queue.upsertJobScheduler(
        sourceId,
        { every: intervalMinutes * 60_000 },
        { name: sourceId },
      );
    }

    if (goneCold) {
      await queue.upsertJobScheduler(
        GONE_COLD,
        { every: goneCold.intervalMinutes * 60_000 },
        { name: GONE_COLD },
      );
    }

    if (mail) {
      await queue.upsertJobScheduler(
        MAIL_JOB,
        { every: mail.intervalMinutes * 60_000 },
        { name: MAIL_JOB },
      );
    }

    worker = new Worker(
      QUEUE,
      async (job) => {
        if (job.name === MAIL_JOB) {
          await withLogContext({ job: MAIL_JOB, userId }, async () => {
            const t = Date.now();
            const outcome = mail ? await mail.run() : {};
            logger.info(
              { event: 'mail.poll', ...outcome, durationMs: Date.now() - t },
              'mail poll done',
            );
          });
          return;
        }
        if (job.name === GONE_COLD) {
          await withLogContext({ job: GONE_COLD, userId }, async () => {
            const moved = goneCold ? await goneCold.run() : 0;
            logger.info({ event: 'gone_cold.check', moved }, 'gone cold check done');
          });
          return;
        }
        // The Pipeline logs the run itself (run.start, step lines, run.end).
        const run = await pipeline.execute(userId, job.name);
        if (run === null)
          logger.warn(
            { event: 'run.skipped', source: job.name },
            'run skipped: one is already active',
          );
      },
      { connection, concurrency: 1 },
    );
    worker.on('error', (err) => {
      logger.error({ event: 'worker.error', err }, 'worker error');
    });
    // A tick that threw (the database down before the run row, a run that vanished, a mail poll crash).
    worker.on('failed', (job, err) => {
      logger.error({ event: 'job.failed', job: job?.name, err }, 'scheduled job failed');
    });
    await worker.waitUntilReady();
  } catch (err) {
    await close();
    throw err;
  }
  logger.info({ event: 'process.ready', sources: sources.map((s) => s.sourceId) }, 'worker ready');
  return { close };
}
