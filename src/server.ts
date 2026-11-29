import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

export function createServer(): McpServer {
  const server = new McpServer({ name: 'webgal-beifengmao-mcp', version: '0.1.0' });

  server.registerTool(
    'ping',
    {
      description: 'Check that the MCP server is responding.',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => ({ content: [{ type: 'text', text: 'pong' }] }),
  );

  server.registerTool(
    'echo',
    {
      description: 'Return the provided text unchanged to verify tool arguments.',
      inputSchema: z.strictObject({ text: z.string().describe('Text to return unchanged') }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ text }) => ({ content: [{ type: 'text', text }] }),
  );

  return server;
}
