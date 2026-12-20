import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createAccounts } from '@job-portal/accounts';
import { createAiLog } from '@job-portal/ai';
import { createWatchlist } from '@job-portal/boards';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { createDiscovery } from '@job-portal/discovery';
import { BANK_SECTIONS, createDocuments } from '@job-portal/documents';
import { allMigrations } from '@job-portal/migrations';
import { createMatching } from '@job-portal/matching';
import { createPipeline } from '@job-portal/pipeline';
import { createReview } from '@job-portal/review';
import { createLogger } from '@job-portal/shared';
import { createTracker } from '@job-portal/tracker';
import { createApiServer } from './server';

const TOKEN = 'placeholder-token-for-tests';
const tags = (...bankTags: string[]) => ({ meta: { bankTags } });

describe('the Bank page', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), allMigrations);
    handle = createDb(container.getConnectionUri());
    const accounts = createAccounts(handle.db, TOKEN);
    const userId = (await accounts.seedUser('user@example.invalid')).id;
    const discovery = createDiscovery(handle.db, []);
    const documents = createDocuments(handle.db);
    await documents.importCareerBank(
      userId,
      {
        workExperiences: [
          {
            role: 'Line cook',
            organisation: 'Example Bistro',
            start: '2021-04',
            end: null,
            place: null,
            points: [{ text: 'Prepared <b>sauces</b> & stocks', skills: ['cooking'] }],
          },
          {
            role: 'Old hidden role',
            organisation: 'Gone Ltd',
            start: '2015',
            end: '2016',
            place: null,
            points: [{ text: 'Point under a hidden role', skills: [] }],
          },
        ],
        resumeEntries: [
          {
            kind: 'skill',
            name: 'Knife work',
            level: 'advanced',
            category: 'Kitchen',
            meta: { onRequest: true, usageRule: 'Only for kitchen jobs', bankTags: [] },
          },
          { kind: 'skill', name: 'Patience', category: 'Soft skills' },
          { kind: 'language', name: 'Esperanto', level: 'B2' },
          {
            kind: 'education',
            institution: 'Example University',
            degree: 'BSc Testing',
            start: null,
            end: null,
            place: null,
          },
        ],
        coverLetterOutline: [
          {
            name: 'Opening',
            ...tags('group:tech'),
            paragraphs: [
              {
                text: 'I am applying for {role / position} [optional: at {company}] <script>alert(1)</script>',
                themes: [],
                skills: [],
              },
            ],
          },
          { name: 'Sign-off', paragraphs: [] },
          {
            name: 'Hidden section',
            ...tags('group:tech'),
            paragraphs: [{ text: 'Hidden paragraph', themes: [], skills: [] }],
          },
          { name: 'Shared ending', ...tags('group:tech', 'group:odd_jobs'), paragraphs: [] },
        ],
        items: [
          { kind: 'section_note', value: { section: 'skills', text: 'Pick at most ten skills.' } },
          { kind: 'interest', value: { text: 'Hiking', ...tags('group:outdoor') } },
          {
            kind: 'project',
            value: { name: 'Recipe tracker', link: null, start: '2024-01', end: null },
            children: [
              { kind: 'experience_point', value: { text: 'Built a recipe search', skills: [] } },
            ],
          },
          {
            kind: 'project',
            value: { name: 'Hidden project', link: null, start: null, end: null },
            children: [
              { kind: 'experience_point', value: { text: 'Hidden project point', skills: [] } },
            ],
          },
        ],
      },
      'skill',
    );
    const bank = await documents.getCareerBank(userId);
    const hiddenRole = bank.workExperiences.find((w) => w.role === 'Old hidden role');
    if (!hiddenRole) throw new Error('seed failed');
    await documents.hideItem(userId, hiddenRole.id, 'user');
    for (const hidden of [
      bank.projects.find((p) => p.name === 'Hidden project'),
      bank.coverLetterOutline.find((s) => s.name === 'Hidden section'),
    ]) {
      if (!hidden) throw new Error('seed failed');
      await documents.hideItem(userId, hidden.id, 'user');
    }
    const shown = bank.workExperiences.find((w) => w.role === 'Line cook');
    if (!shown) throw new Error('seed failed');
    await documents
      .upsertItem(userId, {
        itemKind: 'experience_point',
        parentId: shown.id,
        value: { text: 'Hidden point', skills: [] },
        reason: 'user_edit',
        actor: 'user',
      })
      .then((p) => documents.hideItem(userId, p.id, 'user'));

    server = createApiServer({
      accounts,
      documents,
      bankUserId: userId,
      review: createReview(handle.db),
      discovery,
      matching: createMatching(handle.db, {
        loadJobs: (u, ids) => discovery.listMatchable(u, ids),
      }),
      pipeline: createPipeline(handle.db, discovery),
      tracker: createTracker(handle.db, discovery),
      aiLog: createAiLog(handle.db),
      boards: {
        watchlist: createWatchlist(handle.db),
        fetch: () => Promise.reject(new Error('no network in tests')),
        allowAddBoard: () => Promise.resolve(true),
      },
      logger: createLogger({ level: 'silent' }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await handle.close();
    await container.stop();
  });

  /** The HTML of one tab, between its section tag and the next. */
  const tab = (html: string, id: string) => {
    const start = html.indexOf(`<section id="${id}"`);
    expect(start, id).toBeGreaterThan(-1);
    return html.slice(start, html.indexOf('</section>', start));
  };

  it('serves the bank without a token, one tab per section, hidden items left out, text escaped', async () => {
    const res = await fetch(`${base}/bank`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await res.text();
    expect(html).not.toMatch(/<script/i);
    for (const section of BANK_SECTIONS) {
      expect(html).toContain(`href="#${section}"`);
      tab(html, section);
    }

    const skills = tab(html, 'skills');
    expect(skills).toContain('Pick at most ten skills.');
    expect(skills).toContain('Knife work');
    expect(skills).toContain('advanced');
    expect(skills).toContain('Kitchen');
    expect(skills).toContain('On request');
    expect(skills).toContain('Only for kitchen jobs');
    expect(skills).not.toContain('Patience');
    expect(tab(html, 'soft_skills')).toContain('Patience');
    expect(tab(html, 'languages')).toContain('Esperanto');
    expect(tab(html, 'education')).toContain('Example University');
    expect(tab(html, 'interests')).toContain('group:outdoor');

    /** True when the child text sits inside the item whose field ends with parent, before that item closes. */
    const nested = (html: string, parent: string, child: string) => {
      const from = html.indexOf(`${parent}</dd>`);
      const item = html.slice(from, html.indexOf('</li>', from));
      return from > -1 && item.includes(child, item.indexOf('<ul><li>'));
    };
    const experience = tab(html, 'experience');
    expect(experience).toContain('Line cook');
    expect(experience).toContain('Prepared &lt;b&gt;sauces&lt;/b&gt; &amp; stocks');
    expect(nested(experience, 'Example Bistro', 'Prepared')).toBe(true);
    expect(experience).not.toContain('Old hidden role');
    expect(experience).not.toContain('Point under a hidden role');
    expect(experience).not.toContain('Hidden point');
    const projects = tab(html, 'projects');
    expect(nested(projects, 'Recipe tracker', 'Built a recipe search')).toBe(true);
    expect(projects).not.toContain('Hidden project');

    const letters = tab(html, 'letter_paragraphs');
    expect(letters).toContain(
      'I am applying for {role / position} [optional: at {company}] &lt;script&gt;alert(1)&lt;/script&gt;',
    );
    const groups = letters.split('<h3>').slice(1);
    const group = (name: string) => groups.find((g) => g.startsWith(name)) ?? '';
    expect(nested(group('group:tech'), 'Opening', 'I am applying')).toBe(true);
    expect(letters).not.toContain('Hidden section');
    expect(letters).not.toContain('Hidden paragraph');
    expect(group('group:tech')).toContain('Shared ending');
    expect(group('group:odd_jobs')).toContain('Shared ending');
    expect(group('group:odd_jobs')).not.toContain('Opening');
    expect(group('Other')).toContain('Sign-off');
  });

  it('refuses other methods with 405', async () => {
    const res = await fetch(`${base}/bank`, { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET');
  });
});
