import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';

export type Db = PostgresJsDatabase;
/** The handle inside `db.transaction`; modules pass it to each other so one change stays one transaction. */
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface DbHandle {
  db: Db;
  close: () => Promise<void>;
}

export function createDb(databaseUrl: string): DbHandle {
  const client = postgres(databaseUrl);
  return { db: drizzle(client), close: () => client.end({ timeout: 5 }) };
}

/** Resolves when the database answers a trivial query, rejects when it does not. */
export async function pingDb(db: Db): Promise<void> {
  await db.execute(sql`select 1`);
}
