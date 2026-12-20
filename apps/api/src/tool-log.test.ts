import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createLogger } from '@job-portal/shared';
import { logToolCalls } from './tool-log';

describe('logToolCalls', () => {
  it('logs one mcp.tool line per call with tool, duration and isError, never the arguments', async () => {
    const lines: string[] = [];
    const logger = createLogger({ destination: { write: (l) => lines.push(l) } });
    const mcp = new McpServer({ name: 'test', version: '0.0.0' });
    logToolCalls(mcp, logger);
    mcp.registerTool('echo', { inputSchema: { text: z.string() } }, ({ text }) => ({
      content: [{ type: 'text', text }],
    }));
    mcp.registerTool('refuse', {}, () => ({
      isError: true,
      content: [{ type: 'text', text: 'refused' }],
    }));
    mcp.registerTool('crash', {}, () => {
      throw new Error('boom');
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);

    const echoed = await client.callTool({ name: 'echo', arguments: { text: 'private-argument' } });
    await client.callTool({ name: 'refuse', arguments: {} });
    await client.callTool({ name: 'crash', arguments: {} });
    await client.close();

    expect(echoed.content).toEqual([{ type: 'text', text: 'private-argument' }]);
    const out = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(out).toEqual([
      expect.objectContaining({
        level: 'info',
        event: 'mcp.tool',
        tool: 'echo',
        isError: false,
        durationMs: expect.any(Number) as number,
      }),
      expect.objectContaining({ level: 'warn', event: 'mcp.tool', tool: 'refuse', isError: true }),
      expect.objectContaining({
        level: 'error',
        event: 'mcp.tool',
        tool: 'crash',
        isError: true,
        err: expect.objectContaining({ message: 'boom' }) as unknown,
      }),
    ]);
    expect(lines.join('')).not.toContain('private-argument');
  });
});
