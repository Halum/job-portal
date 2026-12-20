import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Logger } from '@job-portal/shared';

type Handler = (...args: unknown[]) => unknown;

const flaggedError = (result: unknown): boolean =>
  typeof result === 'object' && result !== null && 'isError' in result && result.isError === true;

/**
 * Wraps registerTool once, so every tool registered after it logs one mcp.tool line per call: the tool, the
 * duration and isError (refusals come back as results with isError, not as throws). Never the arguments or
 * the result, which can hold the owner's documents.
 */
export function logToolCalls(mcp: McpServer, logger: Logger): void {
  // registerTool is an overloaded generic in the SDK: the wrapper passes config and handler through untouched,
  // so they are cast to never instead of restating every overload.
  const register = mcp.registerTool.bind(mcp);
  const logged = (tool: string, config: unknown, handler: Handler): unknown =>
    register(
      tool,
      config as never,
      (async (...args: unknown[]) => {
        const t = Date.now();
        try {
          const result = await handler(...args);
          const isError = flaggedError(result);
          logger[isError ? 'warn' : 'info'](
            { event: 'mcp.tool', tool, isError, durationMs: Date.now() - t },
            'tool call',
          );
          return result;
        } catch (err) {
          logger.error(
            { event: 'mcp.tool', tool, isError: true, durationMs: Date.now() - t, err },
            'tool call failed',
          );
          throw err;
        }
      }) as never,
    );
  mcp.registerTool = logged as typeof mcp.registerTool;
}
