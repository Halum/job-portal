import { describe, expect, it } from 'vitest';
import { createLogger, withLogContext } from '@job-portal/shared';
import { createAi, type AiLog } from './ai';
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
