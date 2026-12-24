import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { Pipeline } from '@job-portal/pipeline';
import { withLogContext, type Logger } from '@job-portal/shared';

export interface WorkerHandle {
  close: () => Promise<void>;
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
  /** The Source ids this worker can run; the Run schedule row picks which of them run, and when. */
  sources: string[];
  goneCold?: ScheduledCheck;
  /** The Gmail poll (run never throws for a Gmail, AI or token failure); null or unset means it is not scheduled. */
  mail?: ScheduledCheck<object> | null;
  logger: Logger;
  connectTimeoutMs?: number;
  /** How often the Run schedule row is reread; default five minutes. */
  scheduleRecheckMs?: number;
}

const QUEUE = 'pipeline';
/** Scheduler id and job name of the Gone cold check; a Source id is never this. */
const GONE_COLD = 'gone-cold';
/** Scheduler id and job name of the mail poll; a Source id is never this. */
const MAIL_JOB = 'mail';
/** Run times in the Run schedule row are times of day here. */
const TIME_ZONE = 'Europe/Berlin';
const DEFAULT_SCHEDULE_RECHECK_MS = 5 * 60_000;
/** The longest wait between two attempts to reach a Redis that went away. */
const MAX_RECONNECT_DELAY_MS = 3_000;
/** Slack for a reconnect timer that fires a little after its due time. */
const RETRY_MARGIN_MS = 100;

/** A daily cron pattern for HH:MM (the row's check constraint guarantees the shape). */
const dailyAt = (time: string): string => {
  const [hour = '0', minute = '0'] = time.split(':');
  return `${String(Number(minute))} ${String(Number(hour))} * * *`;
};

/**
 * Marks stale runs failed, then schedules one BullMQ Job Scheduler per Source and run time of the Run schedule row
 * (scheduler id `<source>@<HH:MM>`, a daily cron in Europe/Berlin, job name the source id), rereads the row every
 * `scheduleRecheckMs` and reconciles, and runs each tick through the Pipeline. A missed run time gets no extra run:
 * the next run's Search window covers the gap.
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
  scheduleRecheckMs = DEFAULT_SCHEDULE_RECHECK_MS,
}: WorkerOptions): Promise<WorkerHandle> {
  /**
   * Off until Redis answered once, so an unreachable Redis fails the start, and off again on close. BullMQ duplicates
   * this connection with its options, so its blocking connection follows it too.
   */
  let reconnect = false;
  /** When the last scheduled reconnect attempt of any of these connections is due. */
  let retryDueAt = 0;
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null, // required by BullMQ
    connectTimeout: connectTimeoutMs,
    retryStrategy: (attempt) => {
      if (!reconnect) return null;
      const delay = Math.min(attempt * 200, MAX_RECONNECT_DELAY_MS);
      retryDueAt = Math.max(retryDueAt, Date.now() + delay);
      return delay;
    },
  });
  const queue = new Queue(QUEUE, { connection });
  let worker: Worker | undefined;
  // The Worker reports the shared connection's errors once it exists; without a listener BullMQ prints them raw.
  queue.on('error', (err) => {
    if (!worker) logger.error({ event: 'worker.error', err }, 'worker error');
  });
  let recheck: ReturnType<typeof setInterval> | undefined;
  /** The reconcile in flight, so close never pulls the queue out from under it. */
  let reconciling: Promise<void> | null = null;
  /** The tick being run, settled either way, so a close while Redis is away still lets it finish. */
  let ticking: Promise<unknown> = Promise.resolve();
  const close = async (): Promise<void> => {
    clearInterval(recheck);
    const redisUp = (): boolean =>
      connection.status === 'ready' && Date.now() > retryDueAt + RETRY_MARGIN_MS;
    if (!redisUp()) await ticking;
    reconnect = false;
    // While a connection waits for its next attempt, BullMQ's normal close cancels that attempt and then waits
    // forever for the connection to end. A forced close does not wait, neither for that nor for a job (awaited above);
    // a reconcile stuck on the lost connection is left behind.
    const force = !redisUp();
    if (!force) await reconciling;
    await worker?.close(force);
    await queue.close();
    connection.disconnect();
  };
  try {
    await queue.waitUntilReady();
    reconnect = true;
    const stale = await pipeline.failStaleRuns();
    if (stale > 0) logger.warn({ event: 'run.stale', stale }, 'marked runs left running as failed');

    const available = new Set(sources);
    const fixed = new Set<string>();
    if (goneCold) fixed.add(GONE_COLD);
    if (mail) fixed.add(MAIL_JOB);
    let warned = '';
    /** Makes the Source schedulers match the Run schedule row; touches only the ones that differ. */
    const reconcile = async (): Promise<void> => {
      const row = await pipeline.getSchedule();
      const skipped = row.sources.filter((s) => !available.has(s));
      if (skipped.join(',') !== warned) {
        warned = skipped.join(',');
        if (skipped.length > 0)
          logger.warn(
            { event: 'schedule.source_skipped', sources: skipped },
            'run schedule names Sources this worker has not configured',
          );
      }
      const wanted = new Map<string, { name: string; pattern: string }>();
      for (const sourceId of row.sources.filter((s) => available.has(s)))
        for (const time of row.runTimes)
          wanted.set(`${sourceId}@${time}`, { name: sourceId, pattern: dailyAt(time) });
      const existing = await queue.getJobSchedulers();
      let changed = false;
      for (const scheduler of existing) {
        if (!wanted.has(scheduler.key) && !fixed.has(scheduler.key)) {
          await queue.removeJobScheduler(scheduler.key);
          changed = true;
        }
      }
      for (const [id, { name, pattern }] of wanted) {
        const now = existing.find((s) => s.key === id);
        if (now?.pattern === pattern && now.tz === TIME_ZONE) continue;
        await queue.upsertJobScheduler(id, { pattern, tz: TIME_ZONE }, { name });
        changed = true;
      }
      if (changed)
        logger.info(
          { event: 'schedule.applied', schedulers: [...wanted.keys()] },
          'run schedule applied',
        );
    };
    await reconcile();
    recheck = setInterval(() => {
      if (reconciling) return;
      reconciling = reconcile()
        .catch((err: unknown) => {
          logger.error({ event: 'schedule.reload_failed', err }, 'run schedule reload failed');
        })
        .finally(() => {
          reconciling = null;
        });
    }, scheduleRecheckMs);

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

    const runTick = async (job: Job): Promise<void> => {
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
    };
    worker = new Worker(
      QUEUE,
      (job) => {
        const tick = runTick(job);
        ticking = tick.catch(() => undefined);
        return tick;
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
  logger.info({ event: 'process.ready', sources }, 'worker ready');
  return { close };
}
