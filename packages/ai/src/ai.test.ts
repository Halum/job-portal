import { describe, expect, it } from 'vitest';
import { createLogger, withLogContext } from '@job-portal/shared';
import { createAi, type AiLog, type CallRecord } from './ai';
import { AiError, type AiResult, type AiRunner } from './runner';

const noLog: AiLog = {
  record: () => Promise.resolve(),
  totals: () => Promise.reject(new Error('unused')),
  recent: () => Promise.reject(new Error('unused')),
};

function runner(answer: () => Promise<AiResult>): AiRunner {
  return { name: 'openrouter', model: 'vendor/model', complete: answer };
}

const result = (text: string): AiResult => ({
  text,
  model: 'vendor/model',
  inputTokens: 120,
  outputTokens: 30,
  costUsd: 0.002,
});

function collect() {
  const lines: string[] = [];
  const logger = createLogger({ destination: { write: (l) => lines.push(l) } });
  return {
    logger,
    lines,
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const parseJson = (text: string): unknown => JSON.parse(text);

describe('ai.call log line', () => {
  it('logs a call with feature, model, tokens, cost and the Job and Target of the context', async () => {
    const { logger, parsed } = collect();
    const ai = createAi(
      noLog,
      runner(() => Promise.resolve(result('{"ok":true}'))),
      {},
      logger,
    );
    await withLogContext({ jobId: 'job-1', targetId: 'target-1' }, () =>
      ai.run('user-1', 'fit_score', 'prompt', parseJson),
    );
    expect(parsed()).toEqual([
      expect.objectContaining({
        level: 'info',
        event: 'ai.call',
        feature: 'fit_score',
        runner: 'openrouter',
        model: 'vendor/model',
        inputTokens: 120,
        outputTokens: 30,
        costUsd: 0.002,
        outcome: 'ok',
        errorClass: null,
        jobId: 'job-1',
        targetId: 'target-1',
        durationMs: expect.any(Number) as number,
      }),
    ]);
  });

  it('logs a failed call with its error class', async () => {
    const { logger, parsed } = collect();
    const ai = createAi(
      noLog,
      runner(() => Promise.reject(new AiError('rate_limit', 'HTTP 429'))),
      {},
      logger,
    );
    await expect(ai.run('user-1', 'ai_merge', 'prompt', parseJson)).rejects.toThrow(AiError);
    expect(parsed()[0]).toMatchObject({
      level: 'warn',
      event: 'ai.call',
      outcome: 'error',
      errorClass: 'rate_limit',
    });
  });

  it('adds the first 200 characters of an unusable ai_merge answer', async () => {
    const { logger, parsed } = collect();
    const answer = 'not json '.repeat(40);
    const ai = createAi(
      noLog,
      runner(() => Promise.resolve(result(answer))),
      {},
      logger,
    );
    await expect(ai.run('user-1', 'ai_merge', 'prompt', parseJson)).rejects.toThrow(AiError);
    expect(parsed()[0]).toMatchObject({ errorClass: 'bad_output', snippet: answer.slice(0, 200) });
  });

  it('adds the snippet a runner attached to its own bad_output error', async () => {
    const { logger, parsed } = collect();
    const ai = createAi(
      noLog,
      runner(() =>
        Promise.reject(new AiError('bad_output', 'not the expected JSON', 'raw output')),
      ),
      {},
      logger,
    );
    await expect(ai.run('user-1', 'ai_merge', 'prompt', parseJson)).rejects.toThrow(AiError);
    expect(parsed()[0]).toMatchObject({ errorClass: 'bad_output', snippet: 'raw output' });
  });

  it('never logs the answer of a fit_score call, whose prompt holds the search keywords', async () => {
    const { logger, lines } = collect();
    const ai = createAi(
      noLog,
      runner(() => Promise.resolve(result('echoed keyword known-value'))),
      {},
      logger,
    );
    await expect(ai.run('user-1', 'fit_score', 'prompt', parseJson)).rejects.toThrow(AiError);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bad_output');
    expect(lines[0]).not.toContain('known-value');
    expect(lines[0]).not.toContain('snippet');
  });

  it("never logs the answer of a mail_classify call, which is about the owner's mail", async () => {
    const { logger, lines } = collect();
    const parsing = createAi(
      noLog,
      runner(() => Promise.resolve(result('mail text known-value'))),
      {},
      logger,
    );
    await expect(parsing.run('user-1', 'mail_classify', 'prompt', parseJson)).rejects.toThrow(
      AiError,
    );
    const raised = createAi(
      noLog,
      runner(() =>
        Promise.reject(new AiError('bad_output', 'not the expected JSON', 'mail text known-value')),
      ),
      {},
      logger,
    );
    await expect(raised.run('user-1', 'mail_classify', 'prompt', parseJson)).rejects.toThrow(
      AiError,
    );
    expect(lines).toHaveLength(2);
    expect(lines.join('')).not.toContain('known-value');
    expect(lines.join('')).not.toContain('snippet');
  });
});

describe('backup runner', () => {
  function recordingLog() {
    const rows: Omit<CallRecord, 'createdAt'>[] = [];
    const log: AiLog = { ...noLog, record: (_u, call) => (rows.push(call), Promise.resolve()) };
    return { log, rows };
  }
  const named = (
    name: AiRunner['name'],
    model: string,
    answer: () => Promise<AiResult>,
  ): AiRunner & { calls: number } => {
    const r = {
      name,
      model,
      calls: 0,
      complete: () => {
        r.calls += 1;
        return answer();
      },
    };
    return r;
  };
  const answered = (model: string, costUsd: number): Promise<AiResult> =>
    Promise.resolve({ ...result('{"ok":true}'), model, costUsd });

  it('answers through the backup when the primary fails runner-wide, one log row per attempt', async () => {
    const { log, rows } = recordingLog();
    const { logger, parsed } = collect();
    const primary = named('tokenharbor', 'vendor/primary', () =>
      Promise.reject(new AiError('rate_limit', 'HTTP 429')),
    );
    const backup = named('openrouter', 'vendor/backup', () => answered('vendor/backup', 0.004));
    const ai = createAi(log, primary, {}, logger, backup);
    const out = await ai.run('user-1', 'ai_merge', 'prompt', parseJson);
    expect(out).toMatchObject({
      value: { ok: true },
      runner: 'openrouter',
      model: 'vendor/backup',
      costUsd: 0.004,
      failed: [{ runner: 'tokenharbor', errorClass: 'rate_limit' }],
    });
    expect(rows).toEqual([
      expect.objectContaining({
        runner: 'tokenharbor',
        model: 'vendor/primary',
        outcome: 'error',
        errorClass: 'rate_limit',
      }),
      expect.objectContaining({
        runner: 'openrouter',
        model: 'vendor/backup',
        outcome: 'ok',
        costUsd: 0.004,
      }),
    ]);
    expect(parsed().map((l) => [l.event, l.runner, l.outcome])).toEqual([
      ['ai.call', 'tokenharbor', 'error'],
      ['ai.call', 'openrouter', 'ok'],
    ]);
  });

  it('sends the backup its own model, never the primary feature model', async () => {
    const seen: (string | undefined)[] = [];
    const primary = named('tokenharbor', 'vendor/primary', () =>
      Promise.reject(new AiError('provider', 'HTTP 502')),
    );
    const backup: AiRunner = {
      name: 'openrouter',
      model: 'vendor/backup',
      complete: (_p, model) => (seen.push(model), answered('vendor/backup', 0)),
    };
    const ai = createAi(noLog, primary, { ai_merge: 'vendor/feature' }, undefined, backup);
    await ai.run('user-1', 'ai_merge', 'prompt', parseJson);
    expect(seen).toEqual([undefined]);
  });

  it('answers through the primary alone when it works', async () => {
    const primary = named('tokenharbor', 'vendor/primary', () => answered('vendor/primary', 0.001));
    const backup = named('openrouter', 'vendor/backup', () => answered('vendor/backup', 0.004));
    const out = await createAi(noLog, primary, {}, undefined, backup).run(
      'user-1',
      'ai_merge',
      'prompt',
      parseJson,
    );
    expect(out).toMatchObject({ runner: 'tokenharbor', costUsd: 0.001, failed: [] });
    expect(backup.calls).toBe(0);
  });

  it.each(['bad_output', 'request'] as const)(
    'never retries a %s failure on the backup',
    async (errorClass) => {
      const primary = named('tokenharbor', 'vendor/primary', () =>
        Promise.reject(new AiError(errorClass, 'no')),
      );
      const backup = named('openrouter', 'vendor/backup', () => answered('vendor/backup', 0));
      const err = await createAi(noLog, primary, {}, undefined, backup)
        .run('user-1', 'ai_merge', 'prompt', parseJson)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AiError);
      expect(err).toMatchObject({ errorClass, attempts: [{ runner: 'tokenharbor', errorClass }] });
      expect(backup.calls).toBe(0);
    },
  );

  it('never retries an unparsable answer on the backup', async () => {
    const primary = named('tokenharbor', 'vendor/primary', () =>
      Promise.resolve(result('not json')),
    );
    const backup = named('openrouter', 'vendor/backup', () => answered('vendor/backup', 0));
    await expect(
      createAi(noLog, primary, {}, undefined, backup).run('user-1', 'ai_merge', 'p', parseJson),
    ).rejects.toMatchObject({ errorClass: 'bad_output' });
    expect(backup.calls).toBe(0);
  });

  it('never uses the backup for mail_classify', async () => {
    const primary = named('tokenharbor', 'vendor/primary', () =>
      Promise.reject(new AiError('network', 'down')),
    );
    const backup = named('openrouter', 'vendor/backup', () => answered('vendor/backup', 0));
    await expect(
      createAi(noLog, primary, {}, undefined, backup).run(
        'user-1',
        'mail_classify',
        'p',
        parseJson,
      ),
    ).rejects.toMatchObject({
      errorClass: 'network',
      attempts: [{ runner: 'tokenharbor', errorClass: 'network' }],
    });
    expect(backup.calls).toBe(0);
  });

  it('names both failed attempts when the backup fails too', async () => {
    const { log, rows } = recordingLog();
    const primary = named('tokenharbor', 'vendor/primary', () =>
      Promise.reject(new AiError('auth', 'HTTP 401')),
    );
    const backup = named('openrouter', 'vendor/backup', () =>
      Promise.reject(new AiError('timeout', 'slow')),
    );
    await expect(
      createAi(log, primary, {}, undefined, backup).run('user-1', 'ai_merge', 'p', parseJson),
    ).rejects.toMatchObject({
      errorClass: 'timeout',
      attempts: [
        { runner: 'tokenharbor', errorClass: 'auth' },
        { runner: 'openrouter', errorClass: 'timeout' },
      ],
    });
    expect(rows.map((r) => [r.runner, r.errorClass])).toEqual([
      ['tokenharbor', 'auth'],
      ['openrouter', 'timeout'],
    ]);
  });
});
