import { describe, expect, it } from 'vitest';
import { loadConfig } from '@job-portal/config';
import { buildSources } from './sources';

const deps = {
  matching: { searchQueries: () => Promise.resolve([]), textQueries: () => Promise.resolve([]) },
  watchlist: { listBoards: () => Promise.resolve([]) },
  fetch: () => Promise.reject(new Error('no network in tests')),
  userId: '00000000-0000-4000-8000-000000000001',
  requestLog: { record: () => Promise.resolve(), lastSlot: () => Promise.resolve(null) },
};

const base = {
  DATABASE_URL: 'postgres://x.invalid/db',
  REDIS_URL: 'redis://x.invalid',
  MCP_BEARER_TOKEN: 'a-token-of-enough-length-1234567890',
  SEED_USER_EMAIL: 'user@example.invalid',
};

describe('buildSources', () => {
  it('builds every Source with a key for JSearch, ATS boards included', () => {
    const config = loadConfig({ ...base, OPENWEBNINJA_API_KEYS: 'test-key-1' });
    const { sources, jsearchStats } = buildSources(config, deps);
    expect(sources.map((s) => s.id).sort()).toEqual(
      ['ashby', 'bambase', 'bundesagentur', 'greenhouse', 'jsearch', 'lever'].sort(),
    );
    expect(jsearchStats?.()).toEqual({
      requests: 0,
      slots: [
        { api: 'jsearch', keyPosition: 1, requests: 0 },
        { api: 'linkedin', keyPosition: 1, requests: 0 },
        { api: 'indeed', keyPosition: 1, requests: 0 },
      ],
    });
  });

  it('builds no JSearch Source without a key, the rest always', () => {
    const { sources, jsearchStats } = buildSources(loadConfig(base), deps);
    expect(sources.map((s) => s.id).sort()).toEqual(
      ['ashby', 'bambase', 'bundesagentur', 'greenhouse', 'lever'].sort(),
    );
    expect(jsearchStats).toBeNull();
  });

  it('feeds JSearch from the text queries of the active Targets, over the replaceable fetch', async () => {
    const urls: string[] = [];
    const config = loadConfig({
      ...base,
      OPENWEBNINJA_API_KEYS: 'test-key-1',
      JSEARCH_PUBLISHERS: 'any',
    });
    const { sources } = buildSources(config, {
      ...deps,
      matching: {
        ...deps.matching,
        textQueries: () =>
          Promise.resolve([{ keyword: 'koch', location: 'Musterstadt', radiusKm: 7 }]),
      },
      directFetch: ((u: string) => {
        urls.push(u);
        return Promise.resolve(Response.json({ data: { jobs: [] } }));
      }) as unknown as typeof fetch,
    });
    await sources.find((s) => s.id === 'jsearch')?.fetch();
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0] ?? '').searchParams.get('query')).toBe('koch in Musterstadt');
    expect(new URL(urls[0] ?? '').searchParams.get('radius')).toBe('7');
  });
});
