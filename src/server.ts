import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  getProjectVersion, getProjectVersionInputSchema, getProjectVersionOutputSchema,
  listProjects, listProjectsInputSchema, listProjectsOutputSchema, type DiscoveryOptions,
} from './tools/project-discovery.js';
import {
  listScenes, listScenesInputSchema, listScenesOutputSchema,
  readScene, readSceneInputSchema, readSceneOutputSchema,
} from './tools/scene-reading.js';
import {
  listAssets, listAssetsInputSchema, listAssetsOutputSchema,
  readConfig, readConfigInputSchema, readConfigOutputSchema,
} from './tools/config-assets.js';
import { listSharedLibraries, listSharedLibrariesInputSchema, listSharedLibrariesOutputSchema, resolveSharedAsset, resolveSharedAssetInputSchema, resolveSharedAssetOutputSchema } from './tools/shared-assets.js';
import { inspectModel, inspectModelInputSchema, inspectModelOutputSchema } from './tools/model-inspection.js';
import { readLocalPresets, readLocalPresetsInputSchema, readLocalPresetsOutputSchema } from './tools/local-presets.js';
import { validateScript, validateScriptInputSchema, validateScriptOutputSchema, inspectScriptState, inspectScriptStateInputSchema, inspectScriptStateOutputSchema } from './tools/script-validation.js';
import { checkAssetDependencies, checkAssetDependenciesInputSchema, checkAssetDependenciesOutputSchema } from './tools/asset-dependencies.js';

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

  server.registerTool(
    'list_scenes',
    {
      description: 'List saved .txt scenes in one configured WebGAL project, returning paged relative paths and file metadata. Does not read scene contents or edit files.',
      inputSchema: listScenesInputSchema,
      outputSchema: listScenesOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => listScenes(input, discoveryOptions),
  );

  server.registerTool(
    'read_scene',
    {
      description: 'Read saved scene text with original-byte SHA-256, encoding and line metadata, and bounded 1-based continuation. Does not read unsaved editor buffers or modify files.',
      inputSchema: readSceneInputSchema,
      outputSchema: readSceneOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => readScene(input, discoveryOptions),
  );

  server.registerTool(
    'read_config',
    {
      description: 'Read a saved game/config.txt and return parsed values, source lines, raw-byte SHA-256, and optional original text. Does not read unsaved editor settings or modify files.',
      inputSchema: readConfigInputSchema,
      outputSchema: readConfigOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => readConfig(input, discoveryOptions),
  );

  server.registerTool(
    'list_assets',
    {
      description: 'Browse one saved game asset category with relative paths, metadata, filters, pagination, and scan limits. Does not inspect model dependencies, shared libraries, or modify files.',
      inputSchema: listAssetsInputSchema,
      outputSchema: listAssetsOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (input) => listAssets(input, discoveryOptions),
  );

  server.registerTool('list_shared_libraries', { description: 'List locally authorized shared libraries and non-path registration clues; never grants access from the registry.',
    inputSchema: listSharedLibrariesInputSchema, outputSchema: listSharedLibrariesOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => listSharedLibraries(input, discoveryOptions));
  server.registerTool('resolve_shared_asset', { description: 'Resolve an offline shared reference against a project copy or authorized shared library; return metadata only.',
    inputSchema: resolveSharedAssetInputSchema, outputSchema: resolveSharedAssetOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => resolveSharedAsset(input, discoveryOptions));
  server.registerTool('inspect_model', { description: 'Inspect a saved Live2D or MyGO aggregate model and bounded local dependencies without contacting the editor.',
    inputSchema: inspectModelInputSchema, outputSchema: inspectModelOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => inspectModel(input, discoveryOptions));
  server.registerTool('read_local_presets', { description: 'Read static mappings, bundled presets, templates, and project animation metadata from authorized local files.',
    inputSchema: readLocalPresetsInputSchema, outputSchema: readLocalPresetsOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => readLocalPresets(input, discoveryOptions));

  server.registerTool('validate_script', { description: 'Statically validate saved or inline WebGAL syntax, control flow, and engine compatibility with paged diagnostics. Does not check disk assets or edit files.',
    inputSchema: validateScriptInputSchema, outputSchema: validateScriptOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => validateScript(input, discoveryOptions));
  server.registerTool('inspect_script_state', { description: 'Inspect saved statements, static stage state, WebVideo+ issues, and optional authoring markers. Does not perform full syntax or asset checks or edit files.',
    inputSchema: inspectScriptStateInputSchema, outputSchema: inspectScriptStateOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => inspectScriptState(input, discoveryOptions));
  server.registerTool('check_asset_dependencies', { description: 'Check saved scene asset and static scene-chain references against local authorized files and bounded model cores. Does not access network or edit files.',
    inputSchema: checkAssetDependenciesInputSchema, outputSchema: checkAssetDependenciesOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => checkAssetDependencies(input, discoveryOptions));

  return server;
}
