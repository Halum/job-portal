import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ModuleMigrations } from './migrate';

/**
 * A copy of a module's migrations in `dir` without its newest `drop` journal entries: the database as it was
 * before a release, for tests of a data migration.
 */
export function migrationsBefore(m: ModuleMigrations, drop: number, dir: string): ModuleMigrations {
  const folder = path.join(dir, m.name);
  cpSync(m.folder, folder, { recursive: true });
  const journalPath = path.join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, -drop);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { ...m, folder };
}
