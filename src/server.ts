import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  getProjectVersion, getProjectVersionInputSchema, getProjectVersionOutputSchema,
  listProjects, listProjectsInputSchema, listProjectsOutputSchema, type DiscoveryOptions,
} from './tools/project-discovery.js';

export function createServer(): McpServer;
export function createServer(options: DiscoveryOptions): McpServer;
export function createServer(context: McpRequestContext): McpServer;
export function createServer(options: DiscoveryOptions | McpRequestContext = {}): McpServer {
  const discoveryOptions: DiscoveryOptions = 'era' in options ? {} : options;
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

  server.registerTool(
    'list_projects',
    {
      description: 'Discover WebGAL projects in configured roots and return paged project summaries, variants, and engine clues. Does not read installation versions or modify projects.',
      inputSchema: listProjectsInputSchema,
      outputSchema: listProjectsOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => listProjects(input, discoveryOptions),
  );

  server.registerTool(
    'get_project_version',
    {
      description: 'Read one project’s engine, external engine reference, entry script, and configured installation version metadata. Does not discover other projects, resolve the engine registry, or modify files.',
      inputSchema: getProjectVersionInputSchema,
      outputSchema: getProjectVersionOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => getProjectVersion(input, discoveryOptions),
  );

  return server;
}
