import { describe, expect, it } from 'vitest';
import {
  createLogger,
  errorMessage,
  serializeError,
  withLogContext,
  type LogLevel,
} from './logger';

/** A logger whose lines are collected and parsed. */
function collect(opts: { level?: LogLevel; secrets?: string[] } = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    ...opts,
    name: 'test',
    destination: { write: (l) => lines.push(l) },
  });
  const parsed = (): Record<string, unknown>[] =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, lines, parsed };
}

/** Shaped like drizzle-orm's DrizzleQueryError around a postgres.js unique violation. */
function failedQuery(): Error {
  const cause = Object.assign(
    new Error('duplicate key value violates unique constraint "users_email_unique"'),
    {
      name: 'PostgresError',
      code: '23505',
      severity: 'ERROR',
      detail: 'Key (email)=(known-value@example.invalid) already exists.',
      constraint_name: 'users_email_unique',
      table_name: 'users',
    },
  );
  const err = new Error(
    'Failed query: insert into "accounts"."users" ("email") values ($1)\nparams: known-value@example.invalid',
    { cause },
  );
  return Object.assign(err, {
    name: 'DrizzleQueryError',
    query: 'insert into "accounts"."users" ("email") values ($1)',
    params: ['known-value@example.invalid'],
  });
}

describe('createLogger', () => {
  it('uses the given level and defaults to info', () => {
    expect(createLogger({ level: 'debug', name: 'api' }).level).toBe('debug');
    expect(createLogger().level).toBe('info');
  });

  it('writes the level as a string', () => {
    const { logger, parsed } = collect();
    logger.warn({ event: 'x.y' }, 'hello');
    expect(parsed()[0]).toMatchObject({ level: 'warn', event: 'x.y', name: 'test', msg: 'hello' });
  });

  it('adds the log context to every line, nested contexts adding to the outer one', async () => {
    const { logger, parsed } = collect();
    await withLogContext({ runId: 'run-1', source: 'jsearch' }, async () => {
      logger.info('outer');
      await withLogContext({ jobId: 'job-1', targetId: 'target-1' }, () => {
        logger.info('inner');
        return Promise.resolve();
      });
      logger.info('outer again');
    });
    logger.info('outside');
    const [outer, inner, again, outside] = parsed();
    expect(outer).toMatchObject({ runId: 'run-1', source: 'jsearch' });
    expect(outer).not.toHaveProperty('jobId');
    expect(inner).toMatchObject({
      runId: 'run-1',
      source: 'jsearch',
      jobId: 'job-1',
      targetId: 'target-1',
    });
    expect(again).not.toHaveProperty('jobId');
    expect(outside).not.toHaveProperty('runId');
  });

  it("never carries one line's fields into the next line of the same context", async () => {
    const { logger, parsed } = collect();
    await withLogContext({ runId: 'run-1' }, () => {
      logger.info({ step: 'discovery' }, 'first');
      logger.info('second');
      return Promise.resolve();
    });
    expect(parsed()[1]).not.toHaveProperty('step');
  });

  it('scrubs secret values of at least 8 characters from every line', () => {
    const { logger, lines } = collect({ secrets: ['placeholder-secret-1', 'short'] });
    logger.info(
      { url: 'https://hook.example.invalid/placeholder-secret-1' },
      'sent placeholder-secret-1',
    );
    logger.info('a short word stays');
    expect(lines.join('')).not.toContain('placeholder-secret-1');
    expect(lines[0]).toContain('[redacted]');
    expect(lines[1]).toContain('short word');
  });

  it('redacts keys and tokens by field name', () => {
    const { logger, lines } = collect();
    logger.info({ apiKey: 'value-a', headers: { authorization: 'Bearer value-b' } }, 'x');
    expect(lines[0]).not.toContain('value-a');
    expect(lines[0]).not.toContain('value-b');
  });

  it('logs a failed query with its SQL but none of its parameters', () => {
    const { logger, lines, parsed } = collect();
    logger.error({ err: failedQuery() }, 'write failed');
    expect(lines.join('')).not.toContain('known-value');
    expect(parsed()[0]?.['err']).toMatchObject({
      type: 'DrizzleQueryError',
      message: 'Failed query: insert into "accounts"."users" ("email") values ($1)',
      cause: {
        type: 'PostgresError',
        code: '23505',
        constraint: 'users_email_unique',
        table: 'users',
      },
    });
  });
});

describe('serializeError', () => {
  it('keeps the stack frames but rewrites the head that held the parameters', () => {
    const out = serializeError(failedQuery());
    expect(out.stack).toMatch(/^DrizzleQueryError: Failed query: insert/);
    expect(out.stack).toContain('    at ');
    expect(JSON.stringify(out)).not.toContain('known-value');
  });

  it('drops the message of a Postgres data exception, which echoes the value', () => {
    const cause = Object.assign(new Error('invalid input syntax for type uuid: "known-value"'), {
      name: 'PostgresError',
      code: '22P02',
      severity: 'ERROR',
    });
    const out = serializeError(cause);
    expect(out).toMatchObject({ code: '22P02', message: 'postgres error 22P02' });
    expect(JSON.stringify(out)).not.toContain('known-value');
  });

  it('keeps the class of an AI error and serializes a thrown string', () => {
    const ai = Object.assign(new Error('request timed out'), {
      name: 'AiError',
      errorClass: 'timeout',
    });
    expect(serializeError(ai)).toMatchObject({ type: 'AiError', errorClass: 'timeout' });
    expect(serializeError('plain')).toEqual({ type: 'string', message: 'plain' });
  });

  it('copies no other field of the error', () => {
    const err = Object.assign(new Error('x'), { payload: 'known-value' });
    expect(JSON.stringify(serializeError(err))).not.toContain('known-value');
  });
});

describe('errorMessage', () => {
  it('is the safe message with the cause, for a run row', () => {
    expect(errorMessage(failedQuery())).toBe(
      'Failed query: insert into "accounts"."users" ("email") values ($1): duplicate key value violates unique constraint "users_email_unique"',
    );
    expect(errorMessage(new Error('boom'))).toBe('boom');
  });
});
