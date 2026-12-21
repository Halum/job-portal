import type { Watchlist } from '@job-portal/boards';
import type { Config } from '@job-portal/config';
import {
  ATS_IDS,
  bundesagenturQuery,
  createAtsSource,
  createBambaseSource,
  createBundesagenturSource,
  createJsearchSource,
  type RequestLog,
  type JsearchStats,
  type Source,
} from '@job-portal/discovery';
import type { Matching } from '@job-portal/matching';
import type { Logger } from '@job-portal/shared';

/**
 * Every Source this worker can run: Bundesagentur, bambase and the ATS boards always, JSearch when it has a key.
 * Which of them run, and when, is the Run schedule row. Discovery snapshots the list it is given, so it must be
 * created from the result of this one call, after all Sources are in it.
 */
export function buildSources(
  config: Pick<Config, 'sources'>,
  deps: {
    matching: Pick<Matching, 'searchQueries' | 'textQueries'>;
    /** The marked directory boards, narrowed by the user's Watchlist. */
    watchlist: Pick<Watchlist, 'listBoards'>;
    /** The rate-limited fetch every ATS board request goes through (shared through Redis). */
    fetch: typeof fetch;
    userId: string;
    /** Where the JSearch Source records every request and reads its round-robin position back. */
    requestLog: RequestLog;
    /** Replaces the network for the Bundesagentur, bambase and JSearch requests (tests and dry runs). */
    directFetch?: typeof fetch;
    /** Gets the JSearch source.request lines. */
    logger?: Logger;
  },
): { sources: Source[]; jsearchStats: (() => JsearchStats) | null } {
  const sources: Source[] = [
    createBundesagenturSource({
      queries: async () => (await deps.matching.searchQueries(deps.userId)).map(bundesagenturQuery),
      ...(deps.directFetch ? { fetch: deps.directFetch } : {}),
    }),
    createBambaseSource(deps.directFetch ? { fetch: deps.directFetch } : {}),
  ];
  let jsearchStats: (() => JsearchStats) | null = null;
  const { jsearch } = config.sources;
  if (jsearch) {
    const source = createJsearchSource({
      apiKeys: jsearch.apiKeys,
      requestLog: deps.requestLog,
      publishers: jsearch.publishers,
      country: jsearch.country,
      language: jsearch.language,
      queries: () => deps.matching.textQueries(deps.userId),
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(deps.directFetch ? { fetch: deps.directFetch } : {}),
    });
    sources.push(source);
    jsearchStats = source.stats;
  }
  // Company boards: only marked boards of the Board directory (narrowed by the Watchlist) are fetched.
  for (const ats of ATS_IDS) {
    sources.push(
      createAtsSource(ats, {
        listBoards: () => deps.watchlist.listBoards(deps.userId, ats),
        fetch: deps.fetch,
      }),
    );
  }
  return { sources, jsearchStats };
}
