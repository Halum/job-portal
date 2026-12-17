import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Accounts, User } from '@job-portal/accounts';
import { bankPage } from './bank-page';
import { handleFileRoute, isFilePath } from './file-routes';
import { registerTools, type ToolDeps } from './tools';

function buildMcpServer(user: User, deps: ToolDeps): McpServer {
  const mcp = new McpServer({ name: 'job-automation', version: '0.1.0' });
  registerTools(mcp, user, deps);
  return mcp;
}

const MAX_BODY_BYTES = 1024 * 1024;
/** A database that has not answered by then counts as down. */
const HEALTH_TIMEOUT_MS = 2000;

class BodyTooLargeError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function reply(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, headers).end();
}

/**
 * Stateless Streamable HTTP MCP endpoint at /mcp, bearer-authenticated.
 * ponytail: a fresh MCP server and transport per request, no sessions; add sessions only if a tool needs server push.
 */
export interface ApiDeps extends ToolDeps {
  accounts: Accounts;
  /** The user whose Career bank GET /bank shows, with no login (ADR agent 0031 and 0032: private network only). Left out: no Bank page. */
  bankUserId?: string;
  /** Rejects when the database does not answer; backs GET /health. Left out: no health route. */
  checkDatabase?: () => Promise<void>;
}

export function createApiServer({
  accounts,
  bankUserId,
  checkDatabase,
  ...tools
}: ApiDeps): Server {
  const { logger, documents } = tools;
  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health' && checkDatabase !== undefined) {
        // Answered before the bearer check, with the status only: the deploy polls it.
        if (req.method !== 'GET') {
          reply(res, 405, { Allow: 'GET' });
          return;
        }
        const healthy = await Promise.race([
          checkDatabase().then(
            () => true,
            (err: unknown) => {
              logger.warn({ err }, 'health check: the database did not answer');
              return false;
            },
          ),
          delay(HEALTH_TIMEOUT_MS, false, { ref: false }),
        ]);
        reply(res, healthy ? 200 : 503, { 'Cache-Control': 'no-store' });
        return;
      }
      if (url.pathname === '/bank' && bankUserId !== undefined) {
        // Answered before the bearer check: the read-only Bank page has no login.
        if (req.method !== 'GET') {
          reply(res, 405, { Allow: 'GET' });
          return;
        }
        const html = bankPage(await documents.getCareerBank(bankUserId));
        res
          .writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy':
              "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          })
          .end(html);
        return;
      }
      const isFile = isFilePath(url.pathname);
      if (url.pathname !== '/mcp' && !isFile) {
        reply(res, 404);
        return;
      }
      const user = await accounts.authenticate(req.headers.authorization);
      if (!user) {
        reply(res, 401, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      if (isFile) {
        await handleFileRoute(req, res, user, url, documents);
        return;
      }
      if (req.method !== 'POST') {
        reply(res, 405, { Allow: 'POST' });
        return;
      }

      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        reply(res, err instanceof BodyTooLargeError ? 413 : 400, { Connection: 'close' });
        return;
      }
      const mcp = buildMcpServer(user, tools);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch((err: unknown) => {
      logger.error({ err }, 'request failed');
      if (!res.headersSent) reply(res, 500);
    });
  });
}
