import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { migrationsBefore } from '@job-portal/db/testing';
import { matchingMigrations } from './index';

const USER = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-000000000701';

describe('the fact-matching release migration against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let dir: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    dir = mkdtempSync(path.join(tmpdir(), 'release-migration-'));
    const url = container.getConnectionUri();
    await runMigrationsWithLock(url, [migrationsBefore(matchingMigrations, 1, dir)]);
    handle = createDb(url);
    const { db } = handle;
    // Data in the shape the prerank and the fit_score call left behind.
    const [target] = await db.execute<{ id: string }>(sql`
      insert into matching.targets (user_id, name, criteria)
      values (${USER}, 'old', '{"keywords":["alpha"],"prerankTopN":5}'::jsonb) returning id`);
    if (!target) throw new Error('no target');
    await db.execute(sql`
      insert into matching.global_defaults (user_id, criteria)
      values (${USER}, '{"prerankTopN":7,"alertThreshold":60}'::jsonb)`);
    await db.execute(sql`
      insert into matching.candidates (user_id, target_id, job_id, prerank_score, unknown_location)
      values (${USER}, ${target.id}, ${JOB}, 3, false)`);
    await db.execute(sql`
      insert into matching.scores (user_id, target_id, job_id, score, reasons, red_flags, languages)
      values (${USER}, ${target.id}, ${JOB}, 85, '[]', '[]', '[]')`);
    await db.execute(sql`
      insert into matching.drops (user_id, target_id, job_id, reason)
      values (${USER}, ${target.id}, '00000000-0000-4000-8000-000000000702', 'no_keyword_match')`);
    await db.execute(sql`
      insert into matching.tag_overrides (user_id, target_id, job_id) values (${USER}, ${target.id}, ${JOB})`);
    await runMigrationsWithLock(url, [matchingMigrations]);
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
    rmSync(dir, { recursive: true });
  });

  const count = async (table: string): Promise<number> => {
    const [row] = await handle.db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)}`,
    );
    return row?.n ?? -1;
  };

  it('clears candidates, scores and drops, and keeps the tag overrides', async () => {
    expect(await count('matching.candidates')).toBe(0);
    expect(await count('matching.scores')).toBe(0);
    expect(await count('matching.drops')).toBe(0);
    expect(await count('matching.tag_overrides')).toBe(1);
  });

  it('removes the stored prerankTopN values and keeps the other criteria', async () => {
    const [t] = await handle.db.execute<{ criteria: object }>(
      sql`select criteria from matching.targets`,
    );
    const [g] = await handle.db.execute<{ criteria: object }>(
      sql`select criteria from matching.global_defaults`,
    );
    expect(t?.criteria).toEqual({ keywords: ['alpha'] });
    expect(g?.criteria).toEqual({ alertThreshold: 60 });
  });
});
