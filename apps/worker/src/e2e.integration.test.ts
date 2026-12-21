import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApiServer } from '@job-portal/api';
import { loadConfig } from '@job-portal/config';
import { createDb } from '@job-portal/db';
import { createLogger } from '@job-portal/shared';
import { createFakeGmail, type FakeGmail } from '@job-portal/mail/testing';
import { factsFor } from '@job-portal/matching/testing';
import { DROP_REASONS, EMPLOYMENT_TYPES, ROLE_FAMILIES, SENIORITIES } from '@job-portal/matching';
import { CAREER_EDIT_REASONS, CAREER_ITEM_KINDS, MASTER_KINDS } from '@job-portal/documents';
import { composeApp, type App } from './compose';
import { startWorker, type WorkerHandle } from './worker';

// End to end: the worker as main.ts wires it (composeApp from real env settings) runs two scheduled sources and
// the Gmail poll against saved fixtures and fake services, and everything is then checked through the real MCP
// endpoint over HTTP. The only fake is the network: one fetch routes each host to its stand-in.
const TOKEN = 'placeholder-token-for-tests';
const WEBHOOK = 'http://n8n.example.invalid/hook';
const fixture = (file: string): string =>
  readFileSync(
    new URL(`../../../packages/discovery/src/sources/fixtures/${file}`, import.meta.url),
    'utf8',
  );

// The Bundesagentur answer gets one more posting: the same job as bambase's "Beispiel Stelle 1", so one rule
// merge (same company, title and city) puts two Postings into one Job.
const bundesagentur = (() => {
  const body = JSON.parse(fixture('bundesagentur-search.json')) as {
    ergebnisliste: Record<string, unknown>[];
  };
  const base = body.ergebnisliste[1] ?? {};
  body.ergebnisliste.push({
    ...base,
    stellenangebotsTitel: 'Beispiel Stelle 1 (m/w/d)',
    firma: 'Beispiel Firma A',
    referenznummer: '10002-0000000009-S',
    externeURL: 'https://jobs.example.invalid/ad/9',
  });
  return JSON.stringify(body);
})();
const bodyText = (init?: RequestInit): string => (typeof init?.body === 'string' ? init.body : '');
interface JobOut {
  id: string;
  title: string;
  postings: unknown[];
  tracking: { applicationStatus: string | null };
  timeline: { to: string; actor: string; evidence?: string }[];
  scores: { score: number; tagged: boolean }[];
  facts: { runner: string; model: string; facts: { primaryFamily: string } } | null;
}
interface RunOut {
  status: string;
  classified: number;
  fetched: number;
  prerankPassed: number;
  scored: number;
  aiRejections: number;
  searchWindow: string | null;
}
const bambase = fixture('bambase-jobs.html');

// JSearch lists one job on LinkedIn; the test later adds the same LinkedIn job by hand from another host.
const JSEARCH_LINKEDIN_ID = '4098765432';
// The LinkedIn API lists the same job under its own id: both postings end as one Job (ADR agent 0024).
const linkedinApi = JSON.stringify({
  status: 'OK',
  data: [
    {
      job_uid: JSEARCH_LINKEDIN_ID,
      job_title: 'Beispiel Hilfskraft (m/w/d)',
      employer_name: 'Beispiel Firma Y',
      job_publisher: 'LinkedIn',
      job_location: 'Musterstadt, Deutschland',
      job_city: 'Musterstadt',
      job_posted_at_datetime_utc: '2026-07-09T08:30:00.000Z',
    },
  ],
});
const jsearch = JSON.stringify({
  data: {
    jobs: [
      {
        job_id: 'e2e-jsearch-1',
        job_title: 'Beispiel Hilfskraft (m/w/d)',
        employer_name: 'Beispiel Firma Y',
        job_publisher: 'LinkedIn',
        job_apply_link: 'https://careers.example.invalid/hilfskraft',
        apply_options: [
          {
            publisher: 'LinkedIn',
            apply_link: `https://de.linkedin.com/jobs/view/beispiel-hilfskraft-at-beispiel-firma-y-${JSEARCH_LINKEDIN_ID}`,
          },
        ],
        job_location: 'Musterstadt  •  über LinkedIn',
        job_city: 'Musterstadt',
        job_posted_at_datetime_utc: '2026-07-09T08:30:00.000Z',
      },
    ],
  },
});

describe('worker cycle through the real MCP endpoint', () => {
  let pg: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let app: App;
  let worker: WorkerHandle;
  let server: Server;
  let client: Client;
  let gmail: FakeGmail;
  const webhook: { topicId: string; kind: string; text: string }[] = [];
  const aiPrompts: string[] = [];
  /** The API, key and date_posted of every OpenWeb Ninja request. */
  const apiRequests: { api: string; key: string; datePosted: string | null }[] = [];
  /** The Job the scripted mail classifier names; set before the worker starts. */
  let appliedJobId = '';

  const aiAnswer = (prompt: string): object => {
    if (prompt.includes('You classify a job posting into fixed facts')) {
      // Koch is backend work (85 for the Target), the merged "Beispiel Stelle 1" only touches it (58, below the
      // threshold), every other posting has no software core and drops on its role family.
      const notes = { inGermany: 'unknown' as const };
      if (prompt.includes('"title":"Koch (m/w/d)"'))
        return factsFor({ ...notes, reasons: ['kitchen role'] });
      if (prompt.includes('"title":"Beispiel Stelle 1 (m/w/d)"'))
        return factsFor({
          ...notes,
          primaryFamily: 'other',
          secondaryFamilies: ['backend'],
          seniority: 'unknown',
          reasons: ['unrelated role'],
        });
      return factsFor({ primaryFamily: 'other', reasons: ['unrelated role'] });
    }
    if (prompt.includes('You sort a reply')) {
      return { kind: 'rejection', jobId: appliedJobId, confidence: 'high', summary: 'A refusal.' };
    }
    throw new Error('unexpected AI prompt');
  };

  const network = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.hostname.endsWith('arbeitsagentur.de'))
      return Promise.resolve(new Response(bundesagentur));
    if (url.hostname.endsWith('bambase.de')) return Promise.resolve(new Response(bambase));
    if (url.hostname === 'api.openwebninja.com') {
      const api = url.pathname.split('/')[1] ?? '';
      apiRequests.push({
        api,
        key: new Headers(init?.headers).get('x-api-key') ?? '',
        datePosted: url.searchParams.get('date_posted'),
      });
      return Promise.resolve(
        new Response(api === 'realtime-linkedin-data' ? linkedinApi : jsearch),
      );
    }
    if (url.hostname === 'openrouter.ai') {
      const { messages } = JSON.parse(bodyText(init)) as { messages: { content: string }[] };
      const prompt = messages[0]?.content ?? '';
      aiPrompts.push(prompt);
      return Promise.resolve(
        Response.json({
          model: 'vendor/model',
          choices: [{ message: { content: JSON.stringify(aiAnswer(prompt)) } }],
          usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0.001 },
        }),
      );
    }
    if (url.hostname.endsWith('googleapis.com')) return gmail.fetch(input, init);
    if (url.href === WEBHOOK) {
      webhook.push(JSON.parse(bodyText(init)) as (typeof webhook)[number]);
      return Promise.resolve(new Response(''));
    }
    return Promise.reject(new Error(`no network in tests: ${url.hostname}`));
  }) as typeof fetch;

  const call = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const res = await client.callTool({ name, arguments: args });
    expect(res.isError, JSON.stringify(res.content)).not.toBe(true);
    return res.structuredContent as T;
  };

  beforeAll(async () => {
    [pg, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);
    gmail = createFakeGmail([]);
    const config = loadConfig({
      DATABASE_URL: pg.getConnectionUri(),
      REDIS_URL: redis.getConnectionUrl(),
      MCP_BEARER_TOKEN: TOKEN,
      LOG_LEVEL: 'error',
      // A leftover of the interval settings in a deployed .env: ignored, it must not break boot.
      JSEARCH_INTERVAL_MINUTES: '720',
      OPENWEBNINJA_API_KEYS: 'test-key-1',
      JSEARCH_PUBLISHERS: 'linkedin',
      AI_RUNNER: 'openrouter',
      OPENROUTER_API_KEY: 'placeholder-key',
      OPENROUTER_MODEL: 'vendor/model',
      GMAIL_CLIENT_ID: 'client-id-placeholder',
      GMAIL_CLIENT_SECRET: 'client-secret-placeholder',
      GMAIL_REFRESH_TOKEN: 'refresh-token-placeholder',
      GMAIL_START_DATE: '2026-01-01',
      NOTIFY_WEBHOOK_URL: WEBHOOK,
      NOTIFY_TOPIC_ID: 'topic-placeholder',
      NOTIFY_MAX_ATTEMPTS: '1',
      NOTIFY_BACKOFF_MS: '0',
    });
    const logger = createLogger({ level: 'silent' });
    app = await composeApp(config, logger, { fetch: network });

    server = createApiServer({
      accounts: app.accounts,
      documents: app.documents,
      review: app.review,
      mail: app.mail,
      ...(app.notifications ? { notify: app.notifications } : {}),
      discovery: app.discovery,
      matching: app.matching,
      pipeline: app.pipeline,
      tracker: app.tracker,
      aiLog: app.aiLog,
      boards: {
        watchlist: app.watchlist,
        fetch: () => Promise.reject(new Error('no network in tests')),
        allowAddBoard: () => Promise.resolve(true),
      },
      logger,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`);
    client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );

    // The user's side, before the first tick: a Target, and a job applied for whose rejection is already in the inbox.
    await call('upsert_target', {
      name: 'odd minijob',
      criteria: {
        keywords: ['koch', 'beispiel stelle 1 (m/w/d)'],
        roleFamilies: ['backend'],
        locations: ['Musterstadt'],
        radiusKm: 7,
      },
    });
    appliedJobId = (
      await call<{ jobId: string }>('add_job', {
        title: 'Lagerhelfer (m/w/d)',
        company: 'Beispiel Firma C',
        url: 'https://careers.beispielfirmac.example/1',
      })
    ).jobId;
    await call('set_status', { jobId: appliedJobId, applicationStatus: 'applied' });
    gmail.mails.push({
      id: 'reply-1',
      from: 'Hiring <hr@beispielfirmac.example>',
      subject: 'Your application',
      body: 'Dear applicant, Beispiel Firma C has decided to go with another candidate.',
      receivedAt: new Date(),
    });

    // The owner edits the Run schedule row directly in the database.
    const owner = createDb(config.databaseUrl);
    await owner.db.execute(
      `update pipeline.schedule set sources = '{bundesagentur,bambase,jsearch}'`,
    );
    await owner.close();

    worker = await startWorker({
      redisUrl: config.redisUrl,
      pipeline: app.pipeline,
      userId: app.user.id,
      sources: app.sourceIds,
      mail: app.mailSchedule,
      goneCold: { intervalMinutes: config.goneColdIntervalMinutes, run: app.goneCold.run },
      logger,
    });
    // A run time arrives: each Source's cron scheduler adds its job.
    const tickConnection = new Redis(config.redisUrl);
    const tick = new Queue('pipeline', { connection: tickConnection });
    const schedulers = (await tick.getJobSchedulers()).map((s) => s.key).sort();
    expect(schedulers.filter((k) => k.includes('@'))).toEqual([
      'bambase@10:00',
      'bambase@18:00',
      'bundesagentur@10:00',
      'bundesagentur@18:00',
      'jsearch@10:00',
      'jsearch@18:00',
    ]);
    for (const sourceId of ['bundesagentur', 'bambase', 'jsearch']) await tick.add(sourceId, {});
    await tick.close();
    tickConnection.disconnect();
  });

  afterAll(async () => {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    await worker.close();
    await app.close();
    await Promise.all([pg.stop(), redis.stop()]);
  });

  it('fetches, merges, classifies, drops, scores, sends the digest and applies the mail, all visible through MCP', async () => {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const { runs } = await call<{ runs: RunOut[] }>('get_run_history');
      const { job } = await call<{ job: JobOut }>('get_job', { jobId: appliedJobId });
      if (
        runs.filter((r) => r.status === 'completed').length >= 3 &&
        job.tracking.applicationStatus === 'rejected'
      )
        break;
      if (Date.now() > deadline) throw new Error('the cycle did not finish');
      await new Promise((r) => setTimeout(r, 100));
    }

    // Fetch and dedupe: 6 + 12 + 1 postings, one rule merge, plus the job added by hand.
    const { jobs } = await call<{ jobs: JobOut[] }>('list_jobs', { limit: 100 });
    expect(jobs).toHaveLength(19);
    const merged = jobs.find((j) => j.title === 'Beispiel Stelle 1 (m/w/d)');
    expect(merged?.postings).toHaveLength(2);
    const koch = jobs.find((j) => j.title === 'Koch (m/w/d)');

    // Job facts and fit score: two candidates, one tagged and one below the threshold with its Review item.
    const history = await call<{ runs: RunOut[]; aiTotals: object }>('get_run_history');
    // The JSearch run fetched two postings: one from JSearch and one from the LinkedIn API, merged into one Job.
    expect(history.runs.map((r) => r.fetched).sort((x, y) => x - y)).toEqual([2, 6, 12]);
    // No run had completed before: each asked for the longest catch-up window.
    expect(history.runs.map((r) => r.searchWindow)).toEqual(['month', 'month', 'month']);
    expect(history.runs.reduce((n, r) => n + r.scored, 0)).toBe(2);
    expect(history.runs.reduce((n, r) => n + r.aiRejections, 0)).toBe(1);
    // Job facts: every Job but the one with an application status is classified once.
    expect(history.runs.reduce((n, r) => n + r.classified, 0)).toBe(18);
    expect(history.runs.reduce((n, r) => n + r.prerankPassed, 0)).toBe(2);
    // 18 Job facts and one mail: the fit score needs no AI call.
    expect(history.aiTotals).toMatchObject({ calls: 19, failures: 0 });
    const target = (await call<{ targets: { id: string }[] }>('list_targets')).targets[0];
    const byTarget = await call<{ jobs: JobOut[] }>('list_jobs', {
      targetId: target?.id,
      minScore: 70,
    });
    expect(byTarget.jobs.map((j) => j.id)).toEqual([koch?.id]);
    // Every other classified Job is dropped for the Target on its role family, shown in get_job.
    const dropped = await call<{ jobs: { id: string; drop: { reason: string } }[] }>('list_jobs', {
      targetId: target?.id,
      dropped: true,
      limit: 100,
    });
    expect(new Set(dropped.jobs.map((j) => j.drop.reason))).toEqual(new Set(['role_family']));
    const other = await call<{ job: { drops: { reason: string; detail: unknown }[] } }>('get_job', {
      jobId: dropped.jobs[0]?.id,
    });
    expect(other.job.drops).toEqual([
      expect.objectContaining({
        reason: 'role_family',
        detail: { primaryFamily: 'other', secondaryFamilies: [] },
      }),
    ]);

    // Digest to the webhook: the tagged Job is in it, the rejected one is not.
    const digests = webhook
      .filter((m) => m.kind === 'digest')
      .map((m) => m.text)
      .join('\n');
    expect(webhook.every((m) => m.topicId === 'topic-placeholder')).toBe(true);
    expect(digests).toContain('Koch (m/w/d)');
    expect(digests).toContain('kitchen role');
    expect(digests).not.toContain('Beispiel Stelle 1');

    // Gmail: the reply sets Rejected through the Timeline and one Telegram line goes out.
    const applied = await call<{ job: JobOut }>('get_job', { jobId: appliedJobId });
    expect(applied.job.timeline).toEqual([
      expect.objectContaining({ to: 'applied', actor: 'user' }),
      expect.objectContaining({ to: 'rejected', actor: 'gmail', evidence: 'gmail:reply-1' }),
    ]);
    const lines = webhook.filter((m) => m.kind === 'line');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toContain('Rejected: Lagerhelfer (m/w/d) at Beispiel Firma C');

    // The user disagrees with the AI's rejection: the Job is tagged, and the stats record it.
    const { items } = await call<{ items: { id: string; score: number }[] }>('list_reviews', {
      kind: 'ai_fit_rejection',
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.score).toBe(58);
    await call('decide_review', { id: items[0]?.id, decision: 'disagree' });
    const detail = await call<{ job: JobOut }>('get_job', { jobId: merged?.id });
    expect(detail.job.scores[0]).toMatchObject({ score: 58, tagged: true });
    // Every Job was classified once into Job facts, shown with the runner and model that answered.
    expect(detail.job.facts).toMatchObject({
      runner: 'openrouter',
      model: 'vendor/model',
      facts: {
        primaryFamily: 'other',
        secondaryFamilies: ['backend'],
        employmentType: 'full_time',
      },
    });
    const tagged = await call<{ jobs: JobOut[] }>('list_jobs', {
      targetId: target?.id,
      tagged: true,
    });
    expect(tagged.jobs.map((j) => j.id).sort()).toEqual([koch?.id, merged?.id].sort());
    expect(await call('review_stats')).toMatchObject({
      pending: 0,
      counts: [{ kind: 'ai_fit_rejection', model: 'vendor/model', agreed: 0, disagreed: 1 }],
    });
  }, 90_000);

  it('a JSearch posting is one Job with the LinkedIn job added by hand: created false, seenBefore names jsearch with its publisher', async () => {
    // The Target has two keywords: the scheduled run searched JSearch key 1, then the LinkedIn API key 1.
    expect(apiRequests).toEqual([
      { api: 'jsearch', key: 'test-key-1', datePosted: 'month' },
      { api: 'realtime-linkedin-data', key: 'test-key-1', datePosted: 'month' },
    ]);

    const added = await call<{
      jobId: string;
      created: boolean;
      seenBefore: { sourceId: string; publisher: string | null; firstSeenAt: string }[];
    }>('add_job', {
      title: 'Beispiel Hilfskraft (m/w/d)',
      company: 'Beispiel Firma Y',
      source: 'linkedin',
      url: `https://www.linkedin.com/jobs/view/${JSEARCH_LINKEDIN_ID}?trk=x`,
    });
    expect(added.created).toBe(false);
    const seen = {
      sourceId: 'jsearch',
      publisher: 'LinkedIn',
      firstSeenAt: expect.any(String) as string,
    };
    expect(added.seenBefore).toEqual([seen, seen]);
    const { jobs } = await call<{ jobs: { id: string; postings: { sourceId: string }[] }[] }>(
      'list_jobs',
      { url: `https://de.linkedin.com/jobs/view/${JSEARCH_LINKEDIN_ID}` },
    );
    expect(jobs.map((j) => j.id)).toEqual([added.jobId]);
    expect(jobs[0]?.postings.map((p) => p.sourceId).sort()).toEqual([
      'jsearch',
      'jsearch',
      'linkedin',
    ]);
  });

  it('a manual add then a linkedin add of the same job is one Job: created false, seenBefore names manual', async () => {
    const input = { title: 'Beispiel Spüler', company: 'Beispiel Firma Z', city: 'Musterstadt' };
    const manual = await call<{ jobId: string; created: boolean; seenBefore: unknown[] }>(
      'add_job',
      { ...input, url: 'https://www.linkedin.com/jobs/view/beispiel-spueler-4012345678' },
    );
    expect(manual).toMatchObject({ created: true, seenBefore: [] });

    const linkedin = await call<{
      jobId: string;
      created: boolean;
      seenBefore: { sourceId: string; publisher: string | null; firstSeenAt: string }[];
    }>('add_job', {
      ...input,
      source: 'linkedin',
      url: 'https://de.linkedin.com/jobs/view/4012345678',
    });
    expect(linkedin.jobId).toBe(manual.jobId);
    expect(linkedin.created).toBe(false);
    expect(linkedin.seenBefore).toMatchObject([{ sourceId: 'manual', publisher: null }]);

    const totalBefore = (await call<{ jobs: unknown[] }>('list_jobs', { limit: 200 })).jobs.length;
    const found = await call<{ jobs: { id: string; postings: unknown[] }[] }>('list_jobs', {
      url: 'https://www.linkedin.com/jobs/view/some-other-slug-4012345678?trk=x',
    });
    expect(found.jobs.map((j) => j.id)).toEqual([manual.jobId]);
    expect(found.jobs[0]?.postings).toHaveLength(2);
    const totalAfter = (await call<{ jobs: unknown[] }>('list_jobs', { limit: 200 })).jobs.length;
    expect(totalAfter).toBe(totalBefore);
  });

  it('every backticked snake_case tool name in any skill file is a registered tool', async () => {
    const registered = new Set((await client.listTools()).tools.map((t) => t.name));
    // Enum values the skills quote (document kinds, Career bank kinds, a revision reason, Target criteria values, Drop reasons); everything else must be a tool.
    const values = new Set<string>([
      ...MASTER_KINDS,
      ...CAREER_ITEM_KINDS,
      ...CAREER_EDIT_REASONS,
      ...ROLE_FAMILIES,
      ...EMPLOYMENT_TYPES,
      ...SENIORITIES,
      ...DROP_REASONS,
    ]);
    const dir = new URL('../../../skills/', import.meta.url);
    const files = readdirSync(dir)
      .map((name) => new URL(`${name}/SKILL.md`, dir))
      .filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(0);
    const unknown = files.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)]
        .map((m) => m[1] ?? '')
        .filter((name) => !registered.has(name) && !values.has(name))
        .map((name) => `${fileURLToPath(file)}: ${name}`),
    );
    expect(unknown).toEqual([]);
  });

  it('the skill file names every tool the MCP server registers', async () => {
    const { tools } = await client.listTools();
    const skill = readFileSync(
      new URL('../../../skills/job-hunter/SKILL.md', import.meta.url),
      'utf8',
    );
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.map((t) => t.name).filter((name) => !skill.includes(`\`${name}\``))).toEqual([]);
  });
});
