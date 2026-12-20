import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { migrationsBefore } from '@job-portal/db/testing';
import { matchingMigrations } from '@job-portal/matching';
import { reviewMigrations } from '@job-portal/review';
import { allMigrations } from './index';

// The fact-matching release (spec #53) as a process applies it, every module in order: a (Job, Target) pair
// already listed in a Digest stays listed, so a rescored pair is never announced twice.
describe('the fact-matching release over every module against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let dir: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    dir = mkdtempSync(path.join(tmpdir(), 'release-'));
    const url = container.getConnectionUri();
    const released = new Map([
      [matchingMigrations.name, matchingMigrations],
      [reviewMigrations.name, reviewMigrations],
    ]);
    await runMigrationsWithLock(
      url,
      allMigrations.map((m) => (released.has(m.name) ? migrationsBefore(m, 1, dir) : m)),
    );
    handle = createDb(url);
    await handle.db.execute(
      `insert into notifications.digest_pairs (user_id, job_id, target_id) values
        ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000701',
         '00000000-0000-4000-8000-000000000801')`,
    );
    await runMigrationsWithLock(url, allMigrations);
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
    rmSync(dir, { recursive: true });
  });

  it('keeps the digest pairs', async () => {
    const rows = await handle.db.execute<{ n: number }>(
      'select count(*)::int as n from notifications.digest_pairs',
    );
    expect(rows[0]?.n).toBe(1);
  });
});
