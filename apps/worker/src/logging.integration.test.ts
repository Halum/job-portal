import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { loadConfig, secretValues } from '@job-portal/config';
import { createLogger } from '@job-portal/shared';
import { assessmentFor, factsFor } from '@job-portal/matching/testing';
import { composeApp, type App } from './compose';

// One JSearch run as main.ts wires it, against a fake network, with every log line collected: the run's lines
// come in step order, each carries the run id, and no key, token, webhook address or search keyword appears.
const KEYS = ['placeholder-ninja-key-1', 'placeholder-ninja-key-2'];
const AI_KEY = 'placeholder-openrouter-key';
const WEBHOOK = 'http://n8n.example.invalid/placeholder-hook';
const KEYWORD = 'hilfskraft';

const jsearch = JSON.stringify({
  data: {
    jobs: [
      {
        job_id: 'log-jsearch-1',
        job_title: 'Beispiel Hilfskraft (m/w/d)',
        employer_name: 'Beispiel Firma Y',
        job_apply_link: 'https://careers.example.invalid/hilfskraft',
        job_location: 'Musterstadt',
        job_city: 'Musterstadt',
        job_posted_at_datetime_utc: '2026-07-09T08:30:00.000Z',
      },
    ],
  },
});

const network = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (url.hostname === 'api.openwebninja.com') return Promise.resolve(new Response(jsearch));
  if (url.hostname === 'openrouter.ai')
    return Promise.resolve(
      Response.json({
        model: 'vendor/model',
        choices: [
          {
            message: {
              content: JSON.stringify(
                typeof init?.body === 'string' && init.body.includes('You classify a job posting')
                  ? factsFor()
                  : assessmentFor(85, { reasons: ['fits'] }),
              ),
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0.001 },
      }),
    );
  if (url.href === WEBHOOK) return Promise.resolve(new Response(''));
  return Promise.reject(new Error(`no network in tests: ${url.hostname}`));
}) as typeof fetch;

describe('log lines of one worker run', () => {
  let pg: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let app: App;
  const lines: string[] = [];

  beforeAll(async () => {
    [pg, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);
    const config = loadConfig({
      DATABASE_URL: pg.getConnectionUri(),
      REDIS_URL: redis.getConnectionUrl(),
      MCP_BEARER_TOKEN: 'placeholder-token-for-tests',
      JSEARCH_INTERVAL_MINUTES: '60',
      OPENWEBNINJA_API_KEYS: KEYS.join(','),
      JSEARCH_PUBLISHERS: 'any',
      AI_RUNNER: 'openrouter',
      OPENROUTER_API_KEY: AI_KEY,
      OPENROUTER_MODEL: 'vendor/model',
      NOTIFY_WEBHOOK_URL: WEBHOOK,
      NOTIFY_TOPIC_ID: 'topic-placeholder',
      NOTIFY_MAX_ATTEMPTS: '1',
      NOTIFY_BACKOFF_MS: '0',
    });
    const logger = createLogger({
      level: 'info',
      secrets: secretValues(config),
      destination: { write: (l) => lines.push(l) },
    });
    app = await composeApp(config, logger, { fetch: network });
    await app.matching.upsertTarget(app.user.id, {
      name: 'odd jobs',
      criteria: { keywords: [KEYWORD], locations: ['Musterstadt'] },
    });
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([pg.stop(), redis.stop()]);
  });

  it('logs the run in step order with one run id, the request and AI lines included, and no secret', async () => {
    lines.length = 0;
    const run = await app.pipeline.execute(app.user.id, 'jsearch');
    expect(run?.status).toBe('completed');

    const out = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const ofRun = out.filter((l) => l['runId'] === run?.id);
    expect(ofRun).toHaveLength(out.length);
    for (const l of ofRun) expect(l).toMatchObject({ source: 'jsearch', userId: app.user.id });

    const names = ofRun.map((l) =>
      typeof l['step'] === 'string' ? `${String(l['event'])}:${l['step']}` : String(l['event']),
    );
    // Consecutive repeats of one line (several requests or calls) count once.
    expect(names.filter((n, i) => n !== names[i - 1])).toEqual([
      'run.start',
      'step.start:discovery',
      'source.request:discovery',
      'step.end:discovery',
      'step.start:matching',
      'step.end:matching',
      'step.start:ai_merge',
      'step.end:ai_merge',
      'step.start:job_facts',
      'ai.call:job_facts',
      'step.end:job_facts',
      'step.start:scoring',
      'ai.call:scoring',
      'step.end:scoring',
      'step.start:notifications',
      'notify.send:notifications',
      'step.end:notifications',
      'run.end',
    ]);
    expect(out.find((l) => l['event'] === 'source.request')).toMatchObject({
      api: 'jsearch',
      keyPosition: 1,
      status: 200,
      jobsReturned: 1,
    });
    expect(out.find((l) => l['event'] === 'ai.call')).toMatchObject({
      feature: 'job_facts',
      outcome: 'ok',
      jobId: expect.any(String) as string,
    });
    expect(out.find((l) => l['event'] === 'ai.call' && l['feature'] === 'fit_score')).toMatchObject(
      {
        feature: 'fit_score',
        outcome: 'ok',
        costUsd: 0.001,
        jobId: expect.any(String) as string,
        targetId: expect.any(String) as string,
      },
    );
    expect(out.at(-1)).toMatchObject({
      event: 'run.end',
      status: 'completed',
      scored: 1,
      classified: 1,
      // One Job facts call and one fit score call.
      aiCostUsd: 0.002,
    });

    const text = lines.join('\n');
    for (const secret of [...KEYS, AI_KEY, WEBHOOK, 'placeholder-token-for-tests', KEYWORD])
      expect(text).not.toContain(secret);
  });
});
