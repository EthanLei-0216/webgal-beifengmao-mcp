import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import { readFileSync } from 'node:fs';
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
import { planScenePatch, planScenePatchInputSchema, planScenePatchOutputSchema, planBatchEdit, planBatchEditInputSchema, planBatchEditOutputSchema } from './tools/scene-planning.js';
import { readCachedTiming, readCachedTimingInputSchema, readCachedTimingOutputSchema } from './tools/cached-timing.js';
import { commitScenePatch, commitScenePatchInputSchema, commitScenePatchOutputSchema,
  createScene, createSceneInputSchema, createSceneOutputSchema,
  updateConfig, updateConfigInputSchema, updateConfigOutputSchema } from './tools/scene-writing.js';
import { listBackups, listBackupsInputSchema, listBackupsOutputSchema,
  previewRestoreDiff, previewRestoreDiffInputSchema, previewRestoreDiffOutputSchema,
  restoreBackup, restoreBackupInputSchema, restoreBackupOutputSchema } from './tools/backups.js';
import { createProject, createProjectInputSchema, createProjectOutputSchema } from './tools/project-creation.js';
import { uploadAsset, uploadAssetInputSchema, uploadAssetOutputSchema } from './tools/asset-writing.js';
import { syncEditorPreview, syncEditorPreviewInputSchema, syncEditorPreviewOutputSchema } from './tools/preview-sync.js';
import { verifyScenePlayback, verifyScenePlaybackInputSchema, verifyScenePlaybackOutputSchema } from './tools/playback-verification.js';
import { getExportCapabilities, getExportCapabilitiesInputSchema, getExportCapabilitiesOutputSchema,
  queueExport, queueExportInputSchema, queueExportOutputSchema,
  getExportJob, getExportJobInputSchema, getExportJobOutputSchema,
  controlExportJob, controlExportJobInputSchema, controlExportJobOutputSchema,
  verifyExportFile, verifyExportFileInputSchema, verifyExportFileOutputSchema } from './tools/video-export.js';

export function createServer(): McpServer;
export function createServer(options: DiscoveryOptions): McpServer;
export function createServer(context: McpRequestContext): McpServer;
export function createServer(options: DiscoveryOptions | McpRequestContext = {}): McpServer {
  const discoveryOptions: DiscoveryOptions = 'era' in options ? {} : options;
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const server = new McpServer({ name: 'webgal-beifengmao-mcp', version });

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
  server.registerTool('read_local_presets', { description: 'Read static mappings, bundled presets, installed engines and UI templates, and project animation metadata from authorized local files.',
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

  server.registerTool('plan_scene_patch', { description: 'Plan local edits to one saved scene with a read-only diff, original-byte SHA-256 and in-memory syntax validation. Does not edit files or read unsaved buffers.',
    inputSchema: planScenePatchInputSchema, outputSchema: planScenePatchOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => planScenePatch(input, discoveryOptions));
  server.registerTool('plan_batch_edit', { description: 'Plan one saved scene with static WebVideo+ batch rules, a read-only diff and in-memory syntax validation. Does not edit files or contact services.',
    inputSchema: planBatchEditInputSchema, outputSchema: planBatchEditOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => planBatchEdit(input, discoveryOptions));
  server.registerTool('read_cached_timing', { description: 'Read saved timing cache and compare it with the saved script; optionally include a static text and wait estimate. Does not start timing analysis or edit files.',
    inputSchema: readCachedTimingInputSchema, outputSchema: readCachedTimingOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => readCachedTiming(input, discoveryOptions));

  server.registerTool('commit_scene_patch', { description: 'Requires projectRoots and installRoot. Commit planned edits or a complete replacement (fullText requires baselineTruncated: false) to one saved scene after offline, SHA-256, and static validation checks; create a backup and verify disk bytes. Does not read unsaved editor buffers.',
    inputSchema: commitScenePatchInputSchema, outputSchema: commitScenePatchOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }, async (input) => commitScenePatch(input, discoveryOptions));
  server.registerTool('create_scene', { description: 'Requires projectRoots and installRoot. Create one new saved scene exclusively after offline and static validation checks; verify disk bytes. Does not overwrite existing files or create a backup.',
    inputSchema: createSceneInputSchema, outputSchema: createSceneOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => createScene(input, discoveryOptions));
  server.registerTool('update_config', { description: 'Requires projectRoots and installRoot. Update selected saved config keys after offline and SHA-256 checks; preserve formatting, create a backup, and verify disk bytes. Does not change unsaved editor settings.',
    inputSchema: updateConfigInputSchema, outputSchema: updateConfigOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }, async (input) => updateConfig(input, discoveryOptions));
  server.registerTool('list_backups', { description: 'List paged WebVideo+ single-file backup metadata, including native and MCP backups. Invalid or cross-project entries are counted in invalidCount and omitted unless includeInvalid is true. Does not include backup text or modify files.',
    inputSchema: listBackupsInputSchema, outputSchema: listBackupsOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => listBackups(input, discoveryOptions));
  server.registerTool('preview_restore_diff', { description: 'Preview a saved backup against the current disk file with paged line differences and static diagnostics. Does not restore or modify files.',
    inputSchema: previewRestoreDiffInputSchema, outputSchema: previewRestoreDiffOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => previewRestoreDiff(input, discoveryOptions));
  server.registerTool('restore_backup', { description: 'Requires projectRoots and installRoot. Restore one scene or config backup after offline and current SHA-256 checks; snapshot the current file before replacement. Does not restore multi-file backup kinds.',
    inputSchema: restoreBackupInputSchema, outputSchema: restoreBackupOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }, async (input) => restoreBackup(input, discoveryOptions));

  server.registerTool('create_project', { description: 'Requires projectRoots and installRoot. Create a new WebGAL project offline inside an authorized collection project root from installed official or derivative templates, with staging, cleanup on failure, and post-write verification. skipAssets: true skips large default media while still copying the engine runtime shell (~60-230 MB) and clearing Title_img (leaving GUI card cover blank until set). Does not overwrite existing projects, contact running services, or modify installRoot.',
    inputSchema: createProjectInputSchema, outputSchema: createProjectOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => createProject(input, discoveryOptions));
  server.registerTool('upload_asset', { description: 'Requires projectRoots and installRoot. Write one new asset file offline into game/<category>/ of an authorized WebGAL project from an authorized shared/project file or bounded inline content, with readback SHA-256 verification. Does not overwrite existing assets, edit scenes/config/animationTable.json, or verify media playback or multi-file model completeness.',
    inputSchema: uploadAssetInputSchema, outputSchema: uploadAssetOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => uploadAsset(input, discoveryOptions));

  server.registerTool('sync_editor_preview', { description: 'Synchronize an already running Terre embedded preview to a statement in a saved scene through its verified local WebSocket, and return the committed stage snapshot. Terre native preview loads assets independently of MCP sharedAssetRoots (unregistered __shared assets can render blank or block MyGO stopBeforeTarget/setCamera). Does not start Terre, capture screenshots, test interaction or audio, or edit files; use verify_scene_playback for isolated visual evidence.',
    inputSchema: syncEditorPreviewInputSchema, outputSchema: syncEditorPreviewOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => syncEditorPreview(input, discoveryOptions));
  server.registerTool('verify_scene_playback', { description: 'Run a saved scene forward in a fresh isolated player. Return bounded multi-offset screenshots (sampleOffsetsMs accepts 1-4 offsets in 0-5000 ms), runtime and WebGL evidence, keyframe interval attribution, and optional manual advance, AUTO cancellation, audio telemetry and bundled ffprobe checks. Audio evidence never represents human listening; saved files are read without editing project or install files or reading unsaved Terre buffers.',
    inputSchema: verifyScenePlaybackInputSchema, outputSchema: verifyScenePlaybackOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } }, async (input) => verifyScenePlayback(input, discoveryOptions));

  server.registerTool('get_export_capabilities', { description: 'Inspect configured export roots, bundled ffprobe availability, local WebVideo+ service options, and optional saved project export readiness. Prefer service.status === "running" here rather than launcher window visibility to confirm service readiness.',
    inputSchema: getExportCapabilitiesInputSchema, outputSchema: getExportCapabilitiesOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => getExportCapabilities(input, discoveryOptions));
  server.registerTool('queue_export', { description: 'Queue one saved scene export with authorized output, deterministic settings, project binding, and request ID reconciliation. Enqueueing does not verify rendering.',
    inputSchema: queueExportInputSchema, outputSchema: queueExportOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => queueExport(input, discoveryOptions));
  server.registerTool('get_export_job', { description: 'Read one export job by job ID or request ID, optionally wait for a stable state, or list filtered job summaries. Completed jobs still require file verification.',
    inputSchema: getExportJobInputSchema, outputSchema: getExportJobOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => getExportJob(input, discoveryOptions));
  server.registerTool('control_export_job', { description: 'Cancel an active export, retry a recoverable job, or continue a needs_attention scan only with matching digest and explicit skipped asset acknowledgment.',
    inputSchema: controlExportJobInputSchema, outputSchema: controlExportJobOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } }, async (input) => controlExportJob(input, discoveryOptions));
  server.registerTool('verify_export_file', { description: 'Verify a nonempty authorized export file offline or against a linked job using bundled ffprobe or SRT parsing, expected media properties, and quality gates.',
    inputSchema: verifyExportFileInputSchema, outputSchema: verifyExportFileOutputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true } }, async (input) => verifyExportFile(input, discoveryOptions));

  return server;
}
