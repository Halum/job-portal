import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import {
  createBambaseSource,
  createBundesagenturSource,
  createDiscovery,
  type Discovery,
} from '@job-portal/discovery';
import { allMigrations } from '@job-portal/migrations';
import { createPipeline, type Pipeline } from '@job-portal/pipeline';
import { createLogger } from '@job-portal/shared';
import { startWorker, type WorkerHandle } from './worker';

const USER = '00000000-0000-4000-8000-000000000001';
const fixture = readFileSync(
  new URL(
    '../../../packages/discovery/src/sources/fixtures/bundesagentur-search.json',
    import.meta.url,
  ),
  'utf8',
);
const bambaseFixture = readFileSync(
  new URL('../../../packages/discovery/src/sources/fixtures/bambase-jobs.html', import.meta.url),
  'utf8',
);
// Recorded responses by host: no test reaches the network.
const fakeFetch: typeof fetch = (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return Promise.resolve(
    new Response(url.startsWith('https://bambase.de') ? bambaseFixture : fixture, { status: 200 }),
  );
};

/** A host port free right now, so a Redis started twice on it keeps its URL. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });

async function eventually<T>(read: () => Promise<T | undefined>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('worker against real Postgres and Redis', () => {
  let pg: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let handle: DbHandle;
  let discovery: Discovery;
  let pipeline: Pipeline;
  let worker: WorkerHandle | undefined;
  const logger = createLogger({ level: 'silent' });
  /** The row is edited in the database directly, as the owner does (test literals only). */
  const setSchedule = (runTimes: string, sources: string): Promise<unknown> =>
    handle.db.execute(
      `update pipeline.schedule set run_times = '${runTimes}', sources = '${sources}'`,
    );
  /** The schedulers as [id, cron pattern, time zone], sorted. */
  const schedulers = async (): Promise<(string | undefined)[][]> => {
    const connection = new Redis(redis.getConnectionUrl());
    const queue = new Queue('pipeline', { connection });
    const list = (await queue.getJobSchedulers()).map((s) => [
      s.key,
      s.pattern ?? undefined,
      s.tz ?? undefined,
    ]);
    await queue.close();
    connection.disconnect();
    return list.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  };

  beforeAll(async () => {
    [pg, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);
    await runMigrationsWithLock(pg.getConnectionUri(), allMigrations);
    handle = createDb(pg.getConnectionUri());
    discovery = createDiscovery(handle.db, [
      createBundesagenturSource({ query: 'wo=Musterstadt', fetch: fakeFetch }),
      createBambaseSource({ fetch: fakeFetch }),
    ]);
    pipeline = createPipeline(handle.db, discovery);
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
    await setSchedule('{10:00,18:00}', '{jsearch}');
  });

  afterAll(async () => {
    await handle.close();
    await Promise.all([pg.stop(), redis.stop()]);
  });

  const start = (
    sources = ['bundesagentur', 'bambase'],
    scheduleRecheckMs?: number,
  ): Promise<WorkerHandle> =>
    startWorker({
      redisUrl: redis.getConnectionUrl(),
      pipeline,
      userId: USER,
      sources,
      logger,
      ...(scheduleRecheckMs === undefined ? {} : { scheduleRecheckMs }),
    });

  it('creates one scheduler per Source and run time of the row, a daily cron in Europe/Berlin', async () => {
    await setSchedule('{10:00,18:30}', '{bundesagentur,bambase}');
    worker = await start();
    expect(await schedulers()).toEqual([
      ['bambase@10:00', '0 10 * * *', 'Europe/Berlin'],
      ['bambase@18:30', '30 18 * * *', 'Europe/Berlin'],
      ['bundesagentur@10:00', '0 10 * * *', 'Europe/Berlin'],
      ['bundesagentur@18:30', '30 18 * * *', 'Europe/Berlin'],
    ]);
  });

  it('follows a change of the row within the recheck, without a restart, and drops a Source taken out', async () => {
    await setSchedule('{10:00}', '{bundesagentur,bambase}');
    worker = await start(undefined, 200);
    await setSchedule('{07:15}', '{bambase}');
    const wanted = [['bambase@07:15', '15 7 * * *', 'Europe/Berlin']];
    await eventually(async () => {
      const now = await schedulers();
      return JSON.stringify(now) === JSON.stringify(wanted) ? now : undefined;
    });
  });

  it('skips a Source of the row the worker has not configured, and removes an old interval scheduler', async () => {
    const connection = new Redis(redis.getConnectionUrl());
    const queue = new Queue('pipeline', { connection });
    await queue.upsertJobScheduler('bambase', { every: 60_000 }, { name: 'bambase' });
    await queue.close();
    connection.disconnect();
    await setSchedule('{10:00}', '{bambase,jsearch}');
    worker = await start(['bambase']);
    expect(await schedulers()).toEqual([['bambase@10:00', '0 10 * * *', 'Europe/Berlin']]);
  });

  it('runs a tick of a Source through the Pipeline with its Search window and stores its postings', async () => {
    await setSchedule('{10:00}', '{bundesagentur}');
    worker = await start();
    const connection = new Redis(redis.getConnectionUrl());
    const queue = new Queue('pipeline', { connection });
    await queue.add('bundesagentur', {}); // what the cron scheduler adds at a run time
    await queue.close();
    connection.disconnect();
    const run = await eventually(async () =>
      (await pipeline.listRuns(USER, 10)).find(
        (r) => r.sourceId === 'bundesagentur' && r.status !== 'running',
      ),
    );
    expect(run).toMatchObject({
      status: 'completed',
      searchWindow: 'month',
      fetched: 5,
      newPostings: 5,
      errors: [],
    });
    const { jobs } = await discovery.listJobs(USER, { limit: 200 });
    expect(jobs.filter((j) => j.postings.some((p) => p.sourceId === 'bundesagentur'))).toHaveLength(
      5,
    );
  });

  it('schedules the Gone cold check next to the sources and runs it on a tick', async () => {
    let runs = 0;
    worker = await startWorker({
      redisUrl: redis.getConnectionUrl(),
      pipeline,
      userId: USER,
      sources: [],
      goneCold: {
        intervalMinutes: 1440,
        run: () => {
          runs += 1;
          return Promise.resolve(0);
        },
      },
      logger,
    });
    await eventually(() => Promise.resolve(runs > 0 ? runs : undefined));
    const queue = new Queue('pipeline', { connection: new Redis(redis.getConnectionUrl()) });
    expect((await queue.getJobSchedulers()).map((s) => [s.key, s.every])).toEqual([
      ['gone-cold', 86_400_000],
    ]);
    await queue.close();
    await worker.close();
    worker = await start([]);
    const after = new Queue('pipeline', { connection: new Redis(redis.getConnectionUrl()) });
    expect(await after.getJobSchedulers()).toEqual([]);
    await after.close();
  });

  it('on start fails runs older than the time bound and leaves a live run of another worker', async () => {
    const hanging = createPipeline(handle.db, { poll: () => new Promise(() => undefined) });
    void hanging.execute(USER, 'left-behind');
    await eventually(async () =>
      (await pipeline.listRuns(USER, 50)).find(
        (r) => r.sourceId === 'left-behind' && r.status === 'running',
      ),
    );
    const statusOf = async (): Promise<string | undefined> =>
      (await pipeline.listRuns(USER, 50)).find((r) => r.sourceId === 'left-behind')?.status;

    await (await start([])).close(); // a second worker starts: the run is fresh, so it survives
    expect(await statusOf()).toBe('running');

    await new Promise((r) => setTimeout(r, 100));
    const impatient = createPipeline(handle.db, discovery, { staleAfterMs: 50 });
    worker = await startWorker({
      redisUrl: redis.getConnectionUrl(),
      pipeline: impatient,
      userId: USER,
      sources: [],
      logger,
    });
    expect(await statusOf()).toBe('failed');
  });

  it('schedules the mail poll beside the sources, runs it, and removes it when unset', async () => {
    let polls = 0;
    worker = await startWorker({
      redisUrl: redis.getConnectionUrl(),
      pipeline,
      userId: USER,
      sources: [],
      mail: {
        intervalMinutes: 10,
        run: () => {
          polls += 1;
          return Promise.resolve({});
        },
      },
      logger,
    });
    await eventually(() => Promise.resolve(polls > 0 ? true : undefined));
    const queue = new Queue('pipeline', { connection: new Redis(redis.getConnectionUrl()) });
    expect((await queue.getJobSchedulers()).map((s) => [s.key, s.every])).toEqual([
      ['mail', 600_000],
    ]);
    await worker.close();
    worker = await start([]);
    expect(await queue.getJobSchedulers()).toEqual([]);
    await queue.close();
  });

  /** A Redis of its own that a test can stop and start again under the same URL. */
  const ownRedis = async (): Promise<{
    url: string;
    start: () => Promise<void>;
    stop: () => Promise<void>;
  }> => {
    const port = await freePort();
    let container: StartedRedisContainer | undefined;
    const start = async (): Promise<void> => {
      container = await new RedisContainer('redis:7-alpine')
        .withExposedPorts({ container: 6379, host: port })
        .start();
    };
    await start();
    const url = container?.getConnectionUrl() ?? '';
    return {
      url,
      start,
      stop: async () => {
        await container?.stop();
        container = undefined;
      },
    };
  };

  it('reconnects after Redis went away: the reconcile and a tick work again', async () => {
    const own = await ownRedis();
    let checks = 0;
    try {
      await setSchedule('{10:00}', '{bambase}');
      worker = await startWorker({
        redisUrl: own.url,
        pipeline,
        userId: USER,
        sources: ['bambase'],
        goneCold: {
          intervalMinutes: 1440,
          run: () => {
            checks += 1;
            return Promise.resolve(0);
          },
        },
        logger,
        scheduleRecheckMs: 200,
      });
      await eventually(() => Promise.resolve(checks > 0 ? true : undefined));

      await own.stop();
      await new Promise((r) => setTimeout(r, 1_000)); // several reconnects fail
      await own.start();

      const connection = new Redis(own.url);
      const queue = new Queue('pipeline', { connection });
      // The new Redis is empty: only a reconcile that worked puts the scheduler there.
      await eventually(async () =>
        (await queue.getJobSchedulers()).some((s) => s.key === 'bambase@10:00') ? true : undefined,
      );
      const before = checks;
      await queue.add('gone-cold', {});
      await eventually(() => Promise.resolve(checks > before ? true : undefined));
      await queue.close();
      connection.disconnect();
      await worker.close();
      worker = undefined;
    } finally {
      await own.stop();
    }
  }, 60_000);

  it('ends a close while Redis is down and no reconcile is in flight', async () => {
    const own = await ownRedis();
    try {
      // The default recheck interval: nothing else holds the close until the connections gave up.
      const closing = await startWorker({
        redisUrl: own.url,
        pipeline,
        userId: USER,
        sources: [],
        logger,
      });
      await own.stop();
      await new Promise((r) => setTimeout(r, 1_000)); // between two reconnect attempts
      const ended = await Promise.race([
        closing.close().then(() => 'closed'),
        new Promise((r) => setTimeout(r, 8_000, 'still closing after 8 s')),
      ]);
      expect(ended).toBe('closed');
    } finally {
      await own.stop();
    }
  });

  it('lets a running check finish when it closes while Redis is down', async () => {
    const own = await ownRedis();
    let started = false;
    let finished = false;
    try {
      const closing = await startWorker({
        redisUrl: own.url,
        pipeline,
        userId: USER,
        sources: [],
        goneCold: {
          intervalMinutes: 1440,
          run: async () => {
            started = true;
            await new Promise((r) => setTimeout(r, 3_000));
            finished = true;
            return 0;
          },
        },
        logger,
      });
      await eventually(() => Promise.resolve(started ? true : undefined));
      await own.stop();
      expect(finished).toBe(false);
      await closing.close();
      expect(finished).toBe(true);
    } finally {
      await own.stop();
    }
  });

  it('fails fast when Redis is unreachable', async () => {
    await expect(
      startWorker({
        redisUrl: 'redis://127.0.0.1:1',
        pipeline,
        userId: USER,
        sources: [],
        logger,
        connectTimeoutMs: 500,
      }),
    ).rejects.toThrow();
  });
});
