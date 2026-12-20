import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { migrationsBefore } from '@job-portal/db/testing';
import { reviewMigrations } from './index';

const USER = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-000000000701';

// The fact-matching release (spec #53) deletes the pending AI fit rejections: their scores are recomputed from Job
// facts. Decided items stay, and so do the other kinds.
describe('the fact-matching release migration of review items against real Postgres', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let dir: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    dir = mkdtempSync(path.join(tmpdir(), 'review-release-'));
    const url = container.getConnectionUri();
    await runMigrationsWithLock(url, [migrationsBefore(reviewMigrations, 1, dir)]);
    handle = createDb(url);
    const subject = (n: number) => JSON.stringify({ jobId: JOB, targetId: `t${String(n)}` });
    await handle.db.execute(sql`
      insert into review.items (user_id, kind, subject, model, status) values
        (${USER}, 'ai_fit_rejection', ${subject(1)}::jsonb, 'm', 'pending'),
        (${USER}, 'ai_fit_rejection', ${subject(2)}::jsonb, 'm', 'confirmed'),
        (${USER}, 'ai_fit_rejection', ${subject(3)}::jsonb, 'm', 'disagreed'),
        (${USER}, 'ai_merge', ${subject(4)}::jsonb, 'm', 'pending')`);
    await runMigrationsWithLock(url, [reviewMigrations]);
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
    rmSync(dir, { recursive: true });
  });

  it('deletes only the pending ai_fit_rejection items', async () => {
    const rows = await handle.db.execute<{ kind: string; status: string }>(
      sql`select kind, status from review.items order by kind, status`,
    );
    expect(rows.map((r) => `${r.kind}:${r.status}`)).toEqual([
      'ai_fit_rejection:confirmed',
      'ai_fit_rejection:disagreed',
      'ai_merge:pending',
    ]);
  });
});
