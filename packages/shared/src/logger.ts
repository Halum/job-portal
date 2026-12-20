import { AsyncLocalStorage } from 'node:async_hooks';
import { pino, type Logger } from 'pino';

export type { Logger } from 'pino';

/** Levels a process may be configured with (LOG_LEVEL). */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
/** 'silent' is logger-only, for tests. */
export type LogLevel = (typeof LOG_LEVELS)[number] | 'silent';

/** Fields every line written inside withLogContext carries (runId, source, userId, jobId, targetId, requestId, job). */
export type LogContext = Record<string, string | number | string[]>;

const context = new AsyncLocalStorage<LogContext>();

/** Runs fn with the given fields added to every log line written inside it, nested calls adding to the outer ones. */
export function withLogContext<T>(fields: LogContext, fn: () => Promise<T>): Promise<T> {
  return context.run({ ...context.getStore(), ...fields }, fn);
}

export interface SerializedError {
  type: string;
  message: string;
  stack?: string;
  code?: string;
  constraint?: string;
  table?: string;
  column?: string;
  errorClass?: string;
  status?: number;
  cause?: SerializedError;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The one error shape for logs and run rows. Only known fields are copied, never every enumerable one:
 * drizzle's failed query error carries the query parameters (the owner's data) in its message, stack and
 * `params`, and a Postgres error echoes key values in `detail`. So a failed query keeps its SQL only, a
 * Postgres error keeps code, constraint, table and column, and a data exception (class 22, whose message
 * quotes the bad value) keeps its code only.
 */
export function serializeError(err: unknown): SerializedError {
  if (!(err instanceof Error)) return { type: typeof err, message: String(err) };
  const e = err as Error & Record<string, unknown>;
  const code = str(e['code']);
  const isPostgres = e['severity'] !== undefined && code !== undefined;
  const query = str(e['query']);
  let message = e.message;
  if (query !== undefined && Array.isArray(e['params'])) message = `Failed query: ${query}`;
  else if (isPostgres && code.startsWith('22')) message = `postgres error ${code}`;
  const frames = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l));
  // drizzle's DrizzleQueryError keeps the name "Error"; its class name says what it is.
  const type = e.name === 'Error' ? e.constructor.name : e.name;
  const out: SerializedError = {
    type,
    message,
    ...(frames.length > 0 ? { stack: [`${type}: ${message}`, ...frames].join('\n') } : {}),
  };
  if (code !== undefined) out.code = code;
  const constraint = str(e['constraint_name']) ?? str(e['constraint']);
  if (constraint !== undefined) out.constraint = constraint;
  const table = str(e['table_name']) ?? str(e['table']);
  if (table !== undefined) out.table = table;
  const column = str(e['column_name']) ?? str(e['column']);
  if (column !== undefined) out.column = column;
  const errorClass = str(e['errorClass']);
  if (errorClass !== undefined) out.errorClass = errorClass;
  if (typeof e['status'] === 'number') out.status = e['status'];
  if (e.cause !== undefined) out.cause = serializeError(e.cause);
  return out;
}

/** The safe one-line message of an error, with its cause, for a run row or any stored error text. */
export function errorMessage(err: unknown): string {
  const s = serializeError(err);
  return s.cause ? `${s.message}: ${s.cause.message}` : s.message;
}

/** Field names whose values never reach a line, wherever they are logged. */
const REDACT_PATHS = [
  'apiKey',
  '*.apiKey',
  'authorization',
  '*.authorization',
  'headers.authorization',
  'token',
  '*.token',
  'refreshToken',
  'clientSecret',
  'webhookUrl',
  '*.webhookUrl',
  'password',
];

/** Shorter values would blank out unrelated text (a topic id, a port). */
const MIN_SECRET_LENGTH = 8;

export interface CreateLoggerOptions {
  level?: LogLevel;
  /** Process name (api, worker) attached to every log line. */
  name?: string;
  /** Where lines go; stdout by default. Tests inject a collector. */
  destination?: { write: (line: string) => void };
  /** Secret values (keys, tokens, URLs with credentials) replaced in every finished line; those under 8 characters are ignored. */
  secrets?: string[];
}

/** Structured JSON logger to stdout: string level, the log context on every line, safe errors, secrets scrubbed. */
export function createLogger({
  level = 'info',
  name,
  destination,
  secrets = [],
}: CreateLoggerOptions = {}): Logger {
  const scrub = secrets.filter((s) => s.length >= MIN_SECRET_LENGTH);
  return pino(
    {
      level,
      name,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      // A copy: pino merges each line's fields into the object mixin returns.
      mixin: () => ({ ...context.getStore() }),
      serializers: { err: serializeError },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      // ponytail: one string scan per secret per line; fine at a few hundred lines per run
      ...(scrub.length > 0
        ? {
            hooks: {
              streamWrite: (s: string) =>
                scrub.reduce((line, v) => line.split(v).join('[redacted]'), s),
            },
          }
        : {}),
    },
    destination,
  );
}

/**
 * Logs an uncaught exception or unhandled rejection as one fatal JSON line, then exits 1 (the default
 * destination writes synchronously, so the line is out before the exit).
 */
export function logProcessFailures(logger: Logger): void {
  const crash = (err: unknown): void => {
    logger.fatal({ event: 'process.crash', err }, 'process crashed');
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}
