import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { ConfigError, loadLocalConfig, type ConfigState } from '../config/index.js';
import { probeExportMediaFile } from '../media/ffprobe.js';
import { createPathAuthorizer, createWebVideoHttpClient, isSafeVisibleName, LocalHttpError,
  projectAuthorizedExportPath, readWebVideoDiscovery, resolveToolInputPath } from '../security/index.js';
import { canonicalSourceHash, countUnmaterializedSharedReferences, evaluateExportJob, HUMAN_REVIEW,
  object, readMusicProjectSummary, safeText, verifySrtFile, type DeliveryStatus, type ExportKind } from '../export/service.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { readSavedSceneFile } from './scene-reading.js';
import { businessError, structuredResult } from './results.js';

const uuid = z.string().regex(/^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/);
const digest = z.string().regex(/^[a-fA-F0-9]{64}$/);
const exportKind = z.enum(['full', 'stage', 'dialog', 'audio', 'subtitles']);
const settingsInputSchema = z.strictObject({
  engine: z.enum(['auto', 'webgal', 'mygo']).optional().describe('Export runtime engine; auto selects mygo for MyGO projects and webgal otherwise'),
  resolution: z.enum(['720p', '1080p', '1440p', '2160p']).optional().describe('Target video resolution preset'),
  fps: z.union([z.literal(30), z.literal(60)]).optional().describe('Target frame rate (30 or 60)'),
  workers: z.number().int().min(1).max(32).optional().describe('Parallel worker process count (1-32)'),
  qualityMode: z.enum(['recommended', 'quality', 'lossless', 'traditional']).optional().describe('WebVideo+ encoding pipeline mode'),
  mode: z.enum(['auto', 'manual']).optional().describe('Playback pacing mode'),
  holdSeconds: z.number().min(0).max(60).optional().describe('Post-line hold duration in seconds for manual mode'),
  textSpeed: z.number().min(-500).max(100).optional().describe('Text reveal speed (-500 to 100, default 50)'),
  autoSpeed: z.number().min(-500).max(100).optional().describe('Auto-advance speed (-500 to 100, default 50)'),
  hideExportMenu: z.boolean().optional().describe('Hide the player menu bar during export'),
  gpu: z.enum(['auto', 'high', 'low']).optional().describe('GPU preference hint'),
  gpuAdapterLuid: z.string().regex(/^(?:-?\d+,\d+)?$/).refine((value) => value !== '0,0').optional().describe('Optional GPU adapter LUID in high,low format'),
  alphaCaptureMode: z.enum(['fast', 'screenshot']).optional().describe('Transparent video capture pipeline'),
  preciseTextboxLoopAnimations: z.boolean().optional().describe('Capture looping textbox animations precisely'),
  allowDecorativePixiCuts: z.boolean().optional().describe('Allow splitting segments across built-in decorative Pixi effects'),
  strictSegmentCuts: z.boolean().optional().describe('Forbid splitting segments during active Live2D/WMDL models'),
  notendVisualTail: z.boolean().optional().describe('Preserve visual fade-in tail for -notend transitions'),
  cubismCoreInitialMemoryMiB: z.number().int().refine((n) => n === 0 || n >= 16 && n <= 1024).optional().describe('Per-worker Cubism Core initial memory in MiB (0 for default, or 16-1024)'),
  textboxFont: z.number().int().min(0).optional().describe('Optional font option index'),
  textSize: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('Optional text size index (0-2)'),
});
const subtitleAnchorSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('video').describe('Align subtitle timestamps to video start 00:00:00') }),
  z.strictObject({ type: z.literal('manual').describe('Align subtitle start to a manual timestamp'), seconds: z.number().min(0).max(86400).describe('Manual offset in seconds (0-86400)') }),
  z.strictObject({ type: z.literal('timeline').describe('Align subtitle start to a saved scene line'), scenePath: z.string().min(1).optional().describe('Optional scene path beneath game/scene; defaults to target scenePath'), line: z.number().int().min(1).describe('1-based line number in the anchor scene') }),
  z.strictObject({ type: z.literal('music').describe('Align subtitle start to a saved musicTimeline track'), musicId: z.string().min(1).describe('Stable track ID from video-project.json') }),
]);
const subtitleSchema = z.strictObject({
  sourceScope: z.enum(['project', 'export']).describe('Authorized scope of the subtitle file: project or export'),
  sourceExportRootId: z.string().min(1).optional().describe('Required exportRootId when sourceScope is export'),
  sourceRelativePath: z.string().min(1).describe('Relative .srt, .ass, or .ssa path inside the authorized scope'),
  mode: z.enum(['soft', 'burn']).default('soft').describe('Subtitle post-processing mode: soft muxed track or burned into video'),
  anchor: subtitleAnchorSchema.describe('Subtitle time alignment anchor'),
});

export const getExportCapabilitiesInputSchema = z.strictObject({
  projectId: z.string().min(1).optional().describe('Optional authorized project ID for project-specific readiness checks'),
  scenePath: z.string().min(1).default('start.txt').describe('Saved .txt scene path beneath game/scene when projectId is provided'),
});
export const queueExportInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Authorized project ID to export'),
  scenePath: z.string().min(1).default('start.txt').describe('Saved .txt scene path beneath game/scene'),
  expectedSha256: digest.optional().describe('Optional expected raw-byte SHA-256 of the saved scene'),
  exportRootId: z.string().min(1).optional().describe('Configured export root ID; optional only when exactly one exportRoot is configured'),
  outputSubdir: z.string().optional().describe('Optional safe relative subdirectory inside exportRootId'),
  fileName: z.string().min(1).optional().describe('Optional bare output filename with required extension (.mp4/.mov/.webm/.wav/.srt)'),
  requestId: uuid.optional().describe('Optional UUID for idempotent request deduplication; generated if omitted'),
  exportKind: exportKind.default('full').describe('Export content kind: full, stage, dialog, audio, or subtitles'),
  storyScope: z.enum(['full', 'fromScene', 'sceneOnly']).default('full').describe('Story chain scope: full, fromScene, or sceneOnly'),
  range: z.strictObject({ startLine: z.number().int().min(1).describe('1-based start line'), endLine: z.number().int().min(1).describe('1-based inclusive end line') })
    .refine((r) => r.endLine >= r.startLine).optional().describe('Optional exact line range within scenePath'),
  includeBackground: z.boolean().optional().describe('Stage export only: include background (false produces transparent video)'),
  includeFigures: z.boolean().optional().describe('Stage export only: include figure sprites/models'),
  transparentFormat: z.enum(['mov', 'webm']).optional().describe('Transparent video container (mov ProRes 4444 or webm VP9 Alpha)'),
  includeSpeaker: z.boolean().optional().describe('Subtitles export only: prefix cues with speaker name'),
  useMusicTimeline: z.boolean().optional().describe('Full export only: apply saved video-project.json music timeline (default true)'),
  replaceGameBgm: z.boolean().optional().describe('Full export only: replace script BGM when music timeline has tracks (default true)'),
  subtitle: subtitleSchema.optional().describe('Full export only: optional authorized subtitle post-processing configuration'),
  settings: settingsInputSchema.optional().describe('Deterministic export settings override'),
  allowConcurrentProjectJobs: z.boolean().default(false).describe('Allow queueing another job while this project already has a queued or running job'),
});
export const getExportJobInputSchema = z.strictObject({
  jobId: uuid.optional().describe('Export job UUID to inspect (mutually exclusive with requestId)'),
  requestId: uuid.optional().describe('Client request UUID to resolve and inspect (mutually exclusive with jobId)'),
  projectId: z.string().min(1).optional().describe('Optional authorized project ID filter in list mode or engine context in single mode'),
  includeAnalysisOnly: z.boolean().default(false).describe('Include timing analysis jobs in list mode'),
  waitMs: z.number().int().min(0).max(30_000).default(0).describe('Bounded poll wait in milliseconds (0-30000) for single-job mode'),
  pollIntervalMs: z.number().int().min(500).max(5000).default(1500).describe('Poll interval in milliseconds when waitMs > 0'),
  offset: z.number().int().min(0).default(0).describe('Zero-based offset in list mode'),
  limit: z.number().int().min(1).max(50).default(20).describe('Maximum jobs to return in list mode (1-50)'),
});
export const controlExportJobInputSchema = z.strictObject({
  jobId: uuid.describe('Target export job UUID'),
  action: z.enum(['cancel', 'retry', 'continue']).describe('Control action: cancel active job, retry recoverable job, or continue needs_attention scan'),
  expectedScanDigest: digest.optional().describe('Required 64-hex scanDigest from get_export_job when action is continue'),
  acknowledgeSkippedMissingAssets: z.boolean().optional().describe('Must be true when action is continue to acknowledge degraded skipped-asset output'),
});
const expectedSchema = z.strictObject({
  exportKind: exportKind.optional().describe('Expected export kind'),
  width: z.number().int().min(1).optional().describe('Expected video width in pixels'),
  height: z.number().int().min(1).optional().describe('Expected video height in pixels'),
  fps: z.number().positive().optional().describe('Expected video frame rate'),
  minDurationSec: z.number().min(0).optional().describe('Minimum acceptable duration in seconds'),
  maxDurationSec: z.number().min(0).optional().describe('Maximum acceptable duration in seconds'),
  expectAudio: z.boolean().optional().describe('Whether an audio stream is expected'),
  expectAlpha: z.boolean().optional().describe('Whether video alpha transparency is expected'),
  expectSubtitleStream: z.boolean().optional().describe('Whether an embedded soft subtitle stream is expected'),
  transparentFormat: z.enum(['mov', 'webm']).optional().describe('Expected transparent file extension'),
});
export const verifyExportFileInputSchema = z.strictObject({
  exportRootId: z.string().min(1).optional().describe('Configured export root ID (pair with relativePath for offline or cross-checked verification)'),
  relativePath: z.string().min(1).optional().describe('Relative file path inside exportRootId'),
  jobId: uuid.optional().describe('Optional export job UUID to link expected properties and quality gates from the running service'),
  expected: expectedSchema.optional().describe('Optional explicit media expectation overrides'),
  computeSha256: z.boolean().default(false).describe('Compute streaming SHA-256 of the verified output file'),
});

const serviceSchema = z.object({ status: z.enum(['running', 'not_running', 'stale_discovery', 'unconfigured', 'unreachable', 'identity_mismatch']),
  version: z.string().optional(), guidance: z.string().optional(), recommendedCodec: z.string().optional(),
  engineOptions: z.array(z.object({ value: z.string(), label: z.string().optional() })).optional(),
  engineNotice: z.string().optional(), gpuOptions: z.array(z.object({ value: z.string(), label: z.string().optional() })).optional(),
  gpuAdaptersCount: z.number().int().optional(), outputDirAuthorized: z.boolean().optional(), exportRootId: z.string().optional(),
  relativeDir: z.string().optional() });
const humanReviewSchema = z.object({ visualInspection: z.literal('unverified'), perceptualAudioListening: z.literal('unverified'), reason: z.string() });
const deliveryStatusSchema = z.enum(['in_progress', 'failed', 'completed_with_warnings', 'unverified', 'passed_technical_verification']);
export const getExportCapabilitiesOutputSchema = z.object({ configured: z.boolean(), exportRoots: z.array(z.object({ id: z.string() })),
  ffprobeAvailable: z.boolean(), service: serviceSchema, project: z.object({ projectId: z.string(), scenePath: z.string(), sha256: digest,
    engine: z.object({ family: z.string(), id: z.string().optional(), version: z.string().optional(), webgalVersion: z.string().optional() }),
    recommendedEngine: z.enum(['webgal', 'mygo']), musicProject: z.object({ present: z.boolean(), valid: z.boolean(),
      schemaVersion: z.number().optional(), enabled: z.boolean().optional(), trackCount: z.number().int(),
      enabledTrackCount: z.number().int(), replaceGameBgm: z.boolean().optional(), totalMusicEndSec: z.number().optional(), warning: z.string().optional() }),
    unmaterializedSharedReferences: z.number().int(), sharedAssetWarning: z.string().optional(),
    gamesRootBound: z.boolean().optional(), gamesRootErrorCode: z.string().optional() }).optional() });
export const queueExportOutputSchema = z.object({ requestLayer: z.literal('enqueued'), jobId: uuid, requestId: uuid,
  deduplicated: z.boolean(), reconciledAfterTimeout: z.boolean(), qualityGates: z.literal('pending'),
  artifactVerification: z.literal('unverified'), deliveryStatus: z.literal('in_progress'), deliveryPassed: z.literal(false),
  musicTimelineNotice: z.string().optional(), sideEffectNotes: z.array(z.string()), humanReview: humanReviewSchema });
const serviceLayerSchema = z.object({ state: z.enum(['queued', 'running', 'completed', 'needs_attention', 'failed', 'canceled']),
  phase: z.string().optional(), progress: z.number().optional(), message: z.string().optional(), stageDetail: z.string().optional(),
  stageElapsedSeconds: z.number().optional(), etaSeconds: z.number().optional(), effectiveWorkers: z.number().int().optional(),
  workerReductionReason: z.string().optional(), totalParts: z.number().int().optional(), completedParts: z.number().int().optional(),
  effectiveCodec: z.string().optional(), encodingMode: z.string().optional(), durationSeconds: z.number().optional(),
  requiresNewExport: z.boolean() });
const scanItemSchema = z.object({ kind: z.string().optional(), code: z.string().optional(), type: z.string().optional(),
  command: z.string().optional(), file: z.string().optional(), message: z.string().optional(),
  lines: z.array(z.number().int()).optional(),
  sceneLines: z.array(z.object({ scene: z.string(), line: z.number().int() })).optional() });
const qualityGatesSchema = z.object({ subtitleGate: z.object({ status: z.enum(['passed', 'failed', 'not_applicable']), warning: z.string().optional() }),
  scanGate: z.object({ status: z.enum(['passed', 'failed_needs_attention', 'degraded_skipped_missing', 'warning']),
    issueCount: z.number().int(), warningCount: z.number().int(), canContinue: z.boolean(), scanDigest: digest.optional(),
    warningBreakdown: z.object({ customCommandCount: z.number().int(), runtimeVariableCount: z.number().int(),
      externalResourceCount: z.number().int(), nonvisualSideEffectCount: z.number().int(), otherCount: z.number().int(),
      knownBeifengCommands: z.array(z.string()), singleWorkerMitigated: z.boolean() }),
    issues: z.array(scanItemSchema), warnings: z.array(scanItemSchema), truncated: z.boolean() }),
  engineGate: z.object({ status: z.enum(['passed', 'fallback_detected', 'mismatch', 'not_reported_for_kind', 'unverified']),
    requestedEngine: z.enum(['webgal', 'mygo', 'unknown']), projectEngineFamily: z.string().optional(),
    actualEngine: z.object({ id: z.string().optional(), version: z.string().optional(), sourceKind: z.string().optional(),
      runtimeParity: z.boolean().optional(), canonicalMygo: z.boolean().optional(), fallbackReason: z.string().optional(),
      sourceHash: digest.optional() }).optional(),
    note: z.string().optional() }) });
const outputProjectionSchema = z.discriminatedUnion('authorized', [
  z.object({ authorized: z.literal(true), exportRootId: z.string(), relativePath: z.string(), readablePath: z.string() }),
  z.object({ authorized: z.literal(false), fileName: z.string().optional(),
    reason: z.enum(['OUTPUT_OUTSIDE_EXPORT_ROOTS', 'EXPORT_ROOTS_UNCONFIGURED', 'INVALID_OUTPUT_PATH']) }),
]);
const jobViewSchema = z.object({ jobId: uuid, exportKind, projectName: z.string().optional(), title: z.string().optional(),
  serviceLayer: serviceLayerSchema, qualityGates: qualityGatesSchema,
  deliveryStatus: deliveryStatusSchema, deliveryPassed: z.boolean(), humanReview: humanReviewSchema,
  output: outputProjectionSchema, retryGuidance: z.string().optional() });
export const getExportJobOutputSchema = z.object({ mode: z.enum(['single', 'list']), job: jobViewSchema.optional(), jobs: z.array(jobViewSchema).optional(),
  total: z.number().int().optional(), offset: z.number().int().optional(), limit: z.number().int().optional(),
  timedOutWaiting: z.boolean().optional() });
export const controlExportJobOutputSchema = z.object({ jobId: uuid, action: z.enum(['cancel', 'retry', 'continue']),
  appliedState: z.enum(['applied', 'not_applied']), alreadyTerminal: z.boolean(), job: jobViewSchema,
  warning: z.string().optional() });
export const verifyExportFileOutputSchema = z.object({ file: z.object({ exportRootId: z.string(), relativePath: z.string(), readablePath: z.string(),
  sizeBytes: z.number().int().optional(), sha256: digest.optional() }),
  fileCheck: z.object({ status: z.enum(['passed', 'failed']), reason: z.string().optional() }),
  mediaCheck: z.object({ status: z.enum(['not_run', 'passed', 'failed', 'unverified']), reason: z.string().optional(),
    error: z.string().optional(), cueCount: z.number().int().optional(), firstCueStartSec: z.number().optional(),
    lastCueEndSec: z.number().optional(), malformedBlocks: z.number().int().optional(), nonMonotonicCount: z.number().int().optional(),
    format: z.object({ formatName: z.string().optional(), durationSec: z.number().optional(), sizeBytes: z.number().optional(),
      bitRateBps: z.number().optional() }).optional(), videoStreams: z.array(z.unknown()).optional(),
    audioStreams: z.array(z.unknown()).optional(), subtitleStreams: z.array(z.unknown()).optional(), notices: z.array(z.string()).optional() }),
  expectationChecks: z.array(z.object({ name: z.string(), expected: z.unknown(), actual: z.unknown(), passed: z.boolean() })),
  linkedJob: jobViewSchema.optional(), deliveryStatus: deliveryStatusSchema,
  deliveryPassed: z.boolean(), humanReview: humanReviewSchema });

async function configState(options: DiscoveryOptions): Promise<ConfigState | ReturnType<typeof businessError>> {
  try { return options.configState ?? await loadLocalConfig(options); }
  catch (error) { return businessError('CONFIG_INVALID', error instanceof ConfigError ? error.message : 'Local configuration could not be loaded'); }
}
function isError(value: unknown): value is ReturnType<typeof businessError> { return !!value && typeof value === 'object' && 'isError' in value; }
function client(state: ConfigState, options: DiscoveryOptions) { return createWebVideoHttpClient(state, options.localHttp); }
function serviceError(error: unknown, fallback = 'SERVICE_UNREACHABLE') {
  if (error instanceof LocalHttpError) return businessError(error.code, error.message, ['REQUEST_TIMEOUT', 'SERVICE_UNREACHABLE'].includes(error.code));
  return businessError(fallback, 'Local WebVideo+ service operation failed');
}
function validJobId(value: unknown): value is string { return typeof value === 'string' && uuid.safeParse(value).success; }
function within(root: string, target: string): boolean {
  const a = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  const b = process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target);
  const rel = path.relative(a, b);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
async function tokenFor(state: ConfigState, options: DiscoveryOptions = {}): Promise<string | undefined> {
  try { return (await readWebVideoDiscovery(state, { fileOps: options.localHttp?.fileOps })).token; } catch { return undefined; }
}
function jobView(job: Record<string, unknown>, state: ConfigState, token: string | undefined,
  projection: Awaited<ReturnType<typeof projectAuthorizedExportPath>>, projectEngineFamily?: string,
  artifactCheck?: 'passed' | 'failed' | 'unverified', ffprobeAvailable?: boolean, continuedSkippedMissing?: boolean) {
  if (!validJobId(job.id)) throw new Error('Invalid export job ID');
  const evaluated = evaluateExportJob(job, { token, outputAuthorized: projection.authorized, projectEngineFamily, artifactCheck, ffprobeAvailable, continuedSkippedMissing });
  const output = projection.authorized
    ? { authorized: true as const, exportRootId: projection.exportRootId, relativePath: projection.relativePath, readablePath: projection.readablePath }
    : projection;
  const retryGuidance = evaluated.serviceLayer.requiresNewExport ? 'Work cache was cleaned; submit a new queue_export request'
    : evaluated.serviceLayer.state === 'needs_attention' ? 'Inspect scan issues and use control_export_job continue only after acknowledging skipped assets'
      : evaluated.serviceLayer.state === 'failed' || evaluated.serviceLayer.state === 'canceled' ? 'Use control_export_job retry if work cache remains' : undefined;
  return { ...evaluated, jobId: job.id, output,
    ...(retryGuidance ? { retryGuidance } : {}) };
}
async function getStatus(state: ConfigState, options: DiscoveryOptions, jobId: string) {
  try {
    const row = object((await client(state, options).requestJson('GET', `/api/jobs/${jobId}/status`)).data);
    if (!row || row.id !== jobId) throw new LocalHttpError('RESPONSE_INVALID', 'Service returned an invalid export job identity');
    return row;
  }
  catch (error) {
    if (error instanceof LocalHttpError && error.httpStatus === 400 && /(?:任务不存在|not found)/i.test(error.message)) return undefined;
    throw error;
  }
}

export async function getExportCapabilities(input: z.output<typeof getExportCapabilitiesInputSchema>, options: DiscoveryOptions = {}) {
  const state = await configState(options);
  if (isError(state)) return state;
  if (state.status !== 'configured') return businessError('UNCONFIGURED', 'Configure projectRoots in a local configuration file');
  const authorizer = createPathAuthorizer(state);
  let ffprobeAvailable = false;
  try { await authorizer.installFfprobePath(); ffprobeAvailable = true; } catch { /* Capability only. */ }
  const exportRoots = state.config.exportRoots.map(({ id }) => ({ id }));
  let project: z.output<typeof getExportCapabilitiesOutputSchema>['project'];
  let context: Awaited<ReturnType<typeof sceneProjectContext>> | undefined;
  if (input.projectId) {
    context = await sceneProjectContext(input.projectId, { ...options, configState: state });
    if (context.error) return context.error;
    if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
    let saved;
    try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
    catch { return businessError('SCENE_NOT_FOUND', 'Scene is missing, unreadable, or unauthorized'); }
    const engine = await detectProjectEngine(context.projectDir);
    const unmaterializedSharedReferences = await countUnmaterializedSharedReferences(context.projectDir, saved.fullText);
    project = { projectId: input.projectId, scenePath: saved.scenePath, sha256: saved.sha256, engine,
      recommendedEngine: engine.family === 'mygo' ? 'mygo' : 'webgal',
      musicProject: await readMusicProjectSummary(context.projectDir), unmaterializedSharedReferences,
      ...(unmaterializedSharedReferences ? { sharedAssetWarning: 'WebVideo+ export reads its own shared-assets.json; MCP sharedAssetRoots do not register assets with the export service' } : {}) };
  }
  let service: z.output<typeof serviceSchema> = { status: 'unconfigured', guidance: 'Configure installRoot and start WebGAL Terre / WebVideo+' };
  if (state.config.installRoot) {
    const http = client(state, options);
    try {
      const health = await http.checkHealth();
      let bound = false;
      if (input.projectId && project) {
        try { await http.verifyProjectGamesRootBinding(input.projectId); bound = true; }
        catch (error) { project.gamesRootBound = false; project.gamesRootErrorCode = error instanceof LocalHttpError ? error.code : 'GAMES_ROOT_UNVERIFIABLE'; }
        if (bound) project.gamesRootBound = true;
      }
      const response = await http.requestJson(bound ? 'POST' : 'GET', '/api/config',
        bound && context && !context.error ? { project: path.basename(context.projectDir), scene: input.scenePath } : undefined,
        { timeoutMs: 30_000 });
      const data = object(response.data) ?? {};
      const projection = await projectAuthorizedExportPath(state, data.outputDir);
      const optionList = (value: unknown) => Array.isArray(value) ? value.slice(0, 30).flatMap((item) => {
        const row = object(item);
        const id = safeText(row?.value, undefined, 80);
        return id ? [{ value: id, ...(safeText(row?.label, undefined, 100) ? { label: safeText(row?.label, undefined, 100) } : {}) }] : [];
      }) : [];
      service = { status: 'running', version: health.version, ...(safeText(data.recommendedCodec) ? { recommendedCodec: safeText(data.recommendedCodec) } : {}),
        engineOptions: optionList(data.engineOptions), ...(safeText(data.engineNotice) ? { engineNotice: safeText(data.engineNotice) } : {}),
        gpuOptions: optionList(data.gpuOptions), gpuAdaptersCount: Array.isArray(data.gpuAdapters) ? data.gpuAdapters.length : 0,
        outputDirAuthorized: projection.authorized,
        ...(projection.authorized ? { exportRootId: projection.exportRootId, relativeDir: projection.relativePath } : {}) };
    } catch (error) {
      const code = error instanceof LocalHttpError ? error.code : 'SERVICE_UNREACHABLE';
      let stale = false;
      if (code === 'SERVICE_UNREACHABLE') {
        try { process.kill((await readWebVideoDiscovery(state, { fileOps: options.localHttp?.fileOps })).pid, 0); }
        catch (pidError) { stale = (pidError as NodeJS.ErrnoException).code === 'ESRCH'; }
      }
      service = { status: code === 'SERVICE_NOT_RUNNING' ? 'not_running' : code === 'SERVICE_IDENTITY_MISMATCH' ? 'identity_mismatch'
        : stale ? 'stale_discovery' : 'unreachable',
      guidance: 'Start WebGAL Terre / WebVideo+ and refresh capabilities' };
    }
  }
  return structuredResult(getExportCapabilitiesOutputSchema, { configured: true, exportRoots, ffprobeAvailable, service,
    ...(project ? { project } : {}) });
}

const dimensions = { '720p': [1280, 720], '1080p': [1920, 1080], '1440p': [2560, 1440], '2160p': [3840, 2160] } as const;
function outputExtension(kind: ExportKind, includeBackground: boolean, transparentFormat: 'mov' | 'webm') {
  return kind === 'audio' ? '.wav' : kind === 'subtitles' ? '.srt'
    : kind === 'dialog' || kind === 'stage' && !includeBackground ? `.${transparentFormat}` : '.mp4';
}
function resolvedSettings(input: z.output<typeof settingsInputSchema> | undefined, engine: 'webgal' | 'mygo') {
  const widthHeight = dimensions[input?.resolution ?? '1080p'];
  return { width: widthHeight[0], height: widthHeight[1], fps: input?.fps ?? 30,
    mode: input?.mode ?? 'auto', bgmBaseMode: 'auto', workers: input?.workers ?? 4,
    textSpeed: input?.textSpeed ?? 50, autoSpeed: input?.autoSpeed ?? 50,
    hideExportMenu: input?.hideExportMenu ?? true, holdSeconds: input?.holdSeconds ?? 1,
    gpu: input?.gpu ?? 'auto', gpuAdapterLuid: input?.gpuAdapterLuid ?? '', engine,
    gpuRawMode: input?.qualityMode ?? 'recommended', gpuRawPreferenceVersion: 2,
    gpuRawDom: true, alphaCaptureMode: input?.alphaCaptureMode ?? 'fast',
    preciseTextboxLoopAnimations: input?.preciseTextboxLoopAnimations ?? false,
    allowDecorativePixiCuts: input?.allowDecorativePixiCuts ?? false,
    notendVisualTail: input?.notendVisualTail ?? true, strictSegmentCuts: input?.strictSegmentCuts ?? false,
    segmentCutMode: 'auto', manualCutPoints: '', cubismCoreInitialMemoryMiB: input?.cubismCoreInitialMemoryMiB ?? 128,
    ...(input?.textboxFont !== undefined ? { textboxFont: input.textboxFont } : {}),
    ...(input?.textSize !== undefined ? { textSize: input.textSize } : {}) };
}

export async function queueExport(input: z.output<typeof queueExportInputSchema>, options: DiscoveryOptions = {}) {
  const state = await configState(options);
  if (isError(state)) return state;
  if (state.status !== 'configured') return businessError('UNCONFIGURED', 'Configure projectRoots in a local configuration file');
  const context = await sceneProjectContext(input.projectId, { ...options, configState: state });
  if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
  catch { return businessError('SCENE_NOT_FOUND', 'Scene is missing, unreadable, or unauthorized'); }
  if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== saved.sha256.toLowerCase()) {
    return businessError('SHA256_MISMATCH', 'Saved scene changed; read it again before queueing export');
  }
  const engine = await detectProjectEngine(context.projectDir);
  if (engine.family === 'mygo' && input.settings?.engine === 'webgal') return businessError('ENGINE_INCOMPATIBLE', 'MyGO project requires MyGO export engine');
  const chosenEngine = input.settings?.engine === 'auto' || !input.settings?.engine
    ? engine.family === 'mygo' ? 'mygo' : 'webgal' : input.settings.engine;
  const roots = state.config.exportRoots;
  if (!roots.length) return businessError('EXPORT_ROOTS_UNCONFIGURED', 'Configure at least one exportRoot');
  if (!input.exportRootId && roots.length > 1) return businessError('EXPORT_ROOT_ID_REQUIRED', 'Choose an exportRootId', false,
    { availableExportRootIds: roots.map((r) => r.id) });
  const root = roots.find((r) => r.id === (input.exportRootId ?? roots[0]?.id));
  if (!root) return businessError('EXPORT_ROOT_NOT_FOUND', 'Export root ID is not authorized');
  if (input.exportKind !== 'stage' && (input.includeBackground !== undefined || input.includeFigures !== undefined)) {
    return businessError('INVALID_ARGUMENTS', 'includeBackground and includeFigures are only valid for stage export');
  }
  const includeBackground = input.includeBackground ?? true;
  if (input.transparentFormat && !(input.exportKind === 'dialog' || input.exportKind === 'stage' && !includeBackground)) {
    return businessError('INVALID_ARGUMENTS', 'transparentFormat is only valid for dialog or backgroundless stage export');
  }
  if (input.includeSpeaker !== undefined && input.exportKind !== 'subtitles'
    || (input.useMusicTimeline !== undefined || input.replaceGameBgm !== undefined || input.subtitle !== undefined) && input.exportKind !== 'full') {
    return businessError('INVALID_ARGUMENTS', 'Kind-specific export options do not match exportKind');
  }
  if (input.subtitle?.anchor.type === 'music' && input.useMusicTimeline === false) {
    return businessError('INVALID_ARGUMENTS', 'Music anchor requires useMusicTimeline');
  }
  const transparentFormat = input.transparentFormat ?? 'mov';
  const extension = outputExtension(input.exportKind, includeBackground, transparentFormat);
  const sceneStem = path.posix.basename(saved.scenePath).replace(/\.txt$/i, '');
  const fileName = input.fileName ?? `${sceneStem}${extension}`;
  if (!isSafeVisibleName(fileName) || !fileName.toLowerCase().endsWith(extension)) {
    return businessError('INVALID_ARGUMENTS', `Output filename must be a safe bare name ending in ${extension}`);
  }
  const authorizer = createPathAuthorizer(state);
  let outputDir: string;
  try {
    outputDir = await authorizer.exportDir(root.id, input.outputSubdir ?? '');
    await authorizer.exportWrite(root.id, [input.outputSubdir, fileName].filter(Boolean).join('/'));
  } catch { return businessError('INVALID_OUTPUT_PATH', 'Output path is not authorized or contains a symbolic link'); }
  const http = client(state, options);
  let binding: Awaited<ReturnType<typeof http.verifyProjectGamesRootBinding>>;
  try { binding = await http.verifyProjectGamesRootBinding(input.projectId); }
  catch (error) { return serviceError(error); }
  let serviceConfig: Record<string, unknown>;
  try {
    serviceConfig = object((await http.requestJson('POST', '/api/config', { project: binding.gameDir, scene: saved.scenePath }, { timeoutMs: 30_000 })).data) ?? {};
  } catch (error) { return serviceError(error); }
  let workDir = serviceConfig.workDir;
  if (typeof workDir === 'string' && path.isAbsolute(workDir)) {
    try { workDir = await realpath(workDir); } catch { /* Lexical check still applies. */ }
  }
  if (typeof workDir === 'string' && path.isAbsolute(workDir) && within(workDir, outputDir)) {
    return businessError('OUTPUT_INSIDE_WORK_DIR', 'Export output directory cannot be inside service work cache');
  }
  const engineOptions = Array.isArray(serviceConfig.engineOptions) ? serviceConfig.engineOptions.map((item) => object(item)?.value) : [];
  if (engineOptions.length && !engineOptions.includes(chosenEngine)) return businessError('ENGINE_UNAVAILABLE', 'Selected export engine is unavailable in the running service');
  let subtitle: Record<string, unknown> | undefined;
  if (input.subtitle) {
    const source = input.subtitle;
    if (source.sourceScope === 'project' && source.sourceExportRootId) return businessError('INVALID_ARGUMENTS', 'sourceExportRootId is only valid for export subtitle sources');
    if (source.sourceScope === 'export' && !source.sourceExportRootId) return businessError('INVALID_ARGUMENTS', 'sourceExportRootId is required for export subtitle sources');
    if (!/\.(?:srt|ass|ssa)$/i.test(source.sourceRelativePath)) return businessError('INVALID_SUBTITLE_PATH', 'Subtitle source must be .srt, .ass, or .ssa');
    let sourcePath: string;
    try { sourcePath = source.sourceScope === 'project'
      ? await resolveToolInputPath(context.projectDir, source.sourceRelativePath, { expectedType: 'file', rejectSymlinkTarget: true })
      : await authorizer.exportVerify(source.sourceExportRootId!, source.sourceRelativePath); }
    catch { return businessError('INVALID_SUBTITLE_PATH', 'Subtitle source is missing or outside authorized roots'); }
    let anchor: Record<string, unknown> = source.anchor;
    if (source.anchor.type === 'timeline') {
      let anchorScene;
      try { anchorScene = await readSavedSceneFile(context.sceneDir, source.anchor.scenePath ?? saved.scenePath); }
      catch { return businessError('INVALID_SCENE_PATH', 'Subtitle timeline anchor scene is missing'); }
      anchor = { type: 'timeline', scene: anchorScene.scenePath, line: source.anchor.line, sourceHash: canonicalSourceHash(anchorScene.fullText) };
    }
    subtitle = { sourcePath, mode: source.mode, anchor };
  }
  const requestId = input.requestId ?? randomUUID();
  let existing = false;
  if (input.requestId) {
    try { existing = validJobId(object((await http.requestJson('GET', `/api/jobs/by-request/${requestId}`)).data)?.id); }
    catch (error) { return serviceError(error); }
  }
  if (!existing && !input.allowConcurrentProjectJobs) {
    try {
      const data = (await http.requestJson('GET', '/api/jobs/summary')).data;
      const active = Array.isArray(data) ? data.filter((row) => {
        const item = object(row);
        return item?.projectName === binding.gameDir && (item.state === 'queued' || item.state === 'running');
      }) : [];
      if (active.length) return businessError('ACTIVE_EXPORT_CONFLICT', 'This project already has an active export job; wait, cancel it, or set allowConcurrentProjectJobs', false,
        { activeJobIds: active.map((row) => object(row)?.id).filter(validJobId).slice(0, 5) });
    } catch (error) { return serviceError(error); }
  }
  try { await mkdir(outputDir, { recursive: true }); await authorizer.exportDir(root.id, input.outputSubdir ?? ''); }
  catch { return businessError('INVALID_OUTPUT_PATH', 'Output directory could not be created safely'); }
  const settings = resolvedSettings(input.settings, chosenEngine);
  const body: Record<string, unknown> = { project: binding.gameDir, scene: saved.scenePath,
    ...(input.range ? { range: { ...input.range, sourceHash: canonicalSourceHash(saved.fullText) } } : {}),
    storyScope: input.storyScope, exportKind: input.exportKind, includeBackground, includeFigures: input.includeFigures ?? true,
    transparentFormat, includeSpeaker: input.includeSpeaker ?? false,
    useMusicTimeline: input.exportKind === 'full' ? input.useMusicTimeline ?? true : false,
    replaceGameBgm: input.exportKind === 'full' ? input.replaceGameBgm ?? true : false,
    ...(subtitle ? { subtitle } : {}), settings, outputDir, fileName, bgmIds: [], requestId };
  let jobId: string | undefined;
  let reconciledAfterTimeout = false;
  try { jobId = object((await http.requestJson('POST', '/api/jobs', body, { timeoutMs: 60_000 })).data)?.id as string | undefined; }
  catch (error) {
    if (error instanceof LocalHttpError && error.httpStatus === 400 && /请求编号已用于不同任务/.test(error.message)) {
      return businessError('REQUEST_ID_CONFLICT', 'Request ID was already used for a different export', false, { appliedState: 'not_applied', requestId });
    }
    if (error instanceof LocalHttpError && ['REQUEST_TIMEOUT', 'SERVICE_UNREACHABLE'].includes(error.code)) {
      try { jobId = object((await http.requestJson('GET', `/api/jobs/by-request/${requestId}`)).data)?.id as string | undefined; }
      catch { /* Unknown application state. */ }
      if (validJobId(jobId)) reconciledAfterTimeout = true;
      else return businessError('ENQUEUE_STATUS_UNKNOWN', 'Queue request may have been applied; check get_export_job by requestId before retrying', true,
        { appliedState: 'unknown_needs_recheck', requestId });
    } else return serviceError(error);
  }
  if (!validJobId(jobId)) return businessError('RESPONSE_INVALID', 'Service did not return a valid export job ID');
  const music = await readMusicProjectSummary(context.projectDir);
  const useMusic = input.exportKind === 'full' && (input.useMusicTimeline ?? true);
  const musicTimelineNotice = useMusic && music.present && music.valid && music.enabled && music.enabledTrackCount > 0
    ? ((input.replaceGameBgm ?? true)
      ? `Saved video-project.json has ${music.enabledTrackCount} enabled music track(s) and replaceGameBgm is true; WebVideo+ will replace script BGM during export`
      : `Saved video-project.json has ${music.enabledTrackCount} enabled music track(s); WebVideo+ will mix them alongside script BGM`)
    : useMusic && (!music.present || !music.valid || !music.enabled)
      ? 'No valid enabled saved video-project.json music timeline was found; the export service may use scene BGM only'
      : undefined;
  return structuredResult(queueExportOutputSchema, { requestLayer: 'enqueued', jobId, requestId, deduplicated: existing,
    reconciledAfterTimeout, qualityGates: 'pending', artifactVerification: 'unverified', deliveryStatus: 'in_progress', deliveryPassed: false,
    ...(musicTimelineNotice ? { musicTimelineNotice } : {}),
    sideEffectNotes: ['The service queues work; rendering is not yet verified',
      'Non-subtitle exports update the service last-output directory and may add a (2) suffix to an occupied filename'], humanReview: HUMAN_REVIEW });
}

export async function getExportJob(input: z.output<typeof getExportJobInputSchema>, options: DiscoveryOptions = {}) {
  if (input.jobId && input.requestId) return businessError('INVALID_ARGUMENTS', 'Provide jobId or requestId, not both');
  const state = await configState(options);
  if (isError(state)) return state;
  if (state.status !== 'configured') return businessError('UNCONFIGURED', 'Configure local roots before reading export jobs');
  let projectName: string | undefined;
  let projectEngineFamily: string | undefined;
  if (input.projectId) {
    const context = await sceneProjectContext(input.projectId, { ...options, configState: state });
    if (context.error) return context.error;
    projectName = path.basename(context.projectDir);
    projectEngineFamily = (await detectProjectEngine(context.projectDir)).family;
  }
  const http = client(state, options);
  const token = await tokenFor(state, options);
  if (input.jobId || input.requestId) {
    let id = input.jobId;
    if (input.requestId) {
      try { id = object((await http.requestJson('GET', `/api/jobs/by-request/${input.requestId}`)).data)?.id as string | undefined; }
      catch (error) { return serviceError(error); }
      if (!validJobId(id)) return businessError('JOB_NOT_FOUND', 'No export job matches this requestId');
    }
    let job: Record<string, unknown> | undefined;
    try { job = await getStatus(state, options, id!); }
    catch (error) { return serviceError(error); }
    if (!job) return businessError('JOB_NOT_FOUND', 'Export job was not found');
    const end = Date.now() + input.waitMs;
    let timedOutWaiting = false;
    while (input.waitMs > 0 && (job.state === 'queued' || job.state === 'running' || job.state === 'completed' && job.phase === 'cleanup')) {
      const remaining = end - Date.now();
      if (remaining <= 0) { timedOutWaiting = true; break; }
      await new Promise((resolve) => setTimeout(resolve, Math.min(input.pollIntervalMs, remaining)));
      try { job = await getStatus(state, options, id!); }
      catch (error) { return serviceError(error); }
      if (!job) return businessError('JOB_NOT_FOUND', 'Export job was not found during polling');
    }
    let view;
    try { view = jobView(job, state, token, await projectAuthorizedExportPath(state, job.output), projectEngineFamily); }
    catch { return businessError('RESPONSE_INVALID', 'Export job status is invalid'); }
    return structuredResult(getExportJobOutputSchema, { mode: 'single', job: view, timedOutWaiting });
  }
  let jobs: unknown;
  try { jobs = (await http.requestJson('GET', '/api/jobs/summary')).data; }
  catch (error) { return serviceError(error); }
  if (!Array.isArray(jobs)) return businessError('RESPONSE_INVALID', 'Job summary response was not an array');
  const selected = jobs.map(object).filter((job): job is Record<string, unknown> => !!job && validJobId(job.id)
    && (input.includeAnalysisOnly || job.analysisOnly !== true) && (!projectName || job.projectName === projectName));
  const page = selected.slice(input.offset, input.offset + input.limit);
  const views = [];
  for (const job of page) {
    try { views.push(jobView(job, state, token, await projectAuthorizedExportPath(state, job.output), projectEngineFamily)); }
    catch { /* Invalid service row is excluded rather than reflected. */ }
  }
  return structuredResult(getExportJobOutputSchema, { mode: 'list', jobs: views, total: selected.length, offset: input.offset, limit: input.limit });
}

export async function controlExportJob(input: z.output<typeof controlExportJobInputSchema>, options: DiscoveryOptions = {}) {
  const state = await configState(options);
  if (isError(state)) return state;
  if (state.status !== 'configured') return businessError('UNCONFIGURED', 'Configure local roots before controlling export jobs');
  let job: Record<string, unknown> | undefined;
  try { job = await getStatus(state, options, input.jobId); }
  catch (error) { return serviceError(error); }
  if (!job) return businessError('JOB_NOT_FOUND', 'Export job was not found');
  const stateName = job.state;
  let alreadyTerminal = false;
  if (input.action === 'cancel') {
    alreadyTerminal = ['completed', 'failed', 'canceled', 'needs_attention'].includes(String(stateName));
    if (!alreadyTerminal && stateName !== 'queued' && stateName !== 'running') return businessError('INVALID_JOB_STATE', 'Job is not cancelable');
  } else {
    if (!['failed', 'canceled', 'needs_attention'].includes(String(stateName))) return businessError('INVALID_JOB_STATE', 'Job is not retryable in its current state');
    if (job.requiresNewExport === true) return businessError('RETRY_REQUIRES_NEW_EXPORT', 'Work cache has been cleaned; submit a new queue_export request', false);
    if (input.action === 'continue') {
      const scan = object(job.scanReport);
      if (stateName !== 'needs_attention' || scan?.complete !== true || scan.canContinue !== true) {
        return businessError('INVALID_JOB_STATE', 'This scan cannot continue by skipping missing assets');
      }
      if (input.acknowledgeSkippedMissingAssets !== true || !input.expectedScanDigest) {
        return businessError('CONFIRMATION_REQUIRED', 'Acknowledge skipped assets and provide the current scan digest');
      }
      const token = await tokenFor(state, options);
      const current = typeof scan.digest === 'string' && /^[a-fA-F0-9]{64}$/.test(scan.digest) && scan.digest.toLowerCase() !== token?.toLowerCase()
        ? scan.digest : undefined;
      if (!current || current.toLowerCase() !== input.expectedScanDigest.toLowerCase()) {
        return businessError('SCAN_DIGEST_MISMATCH', 'Scan digest changed; inspect the latest get_export_job result');
      }
    }
  }
  if (!alreadyTerminal) {
    try { await client(state, options).requestJson('POST', `/api/jobs/${input.jobId}/${input.action}`, {}); }
    catch (error) { return serviceError(error); }
    try { job = await getStatus(state, options, input.jobId); }
    catch (error) { return serviceError(error); }
    if (!job) return businessError('JOB_NOT_FOUND', 'Export job disappeared after control request');
  }
  let view;
  try {
    view = jobView(job, state, await tokenFor(state, options), await projectAuthorizedExportPath(state, job.output),
      undefined, undefined, undefined, input.action === 'continue' && !alreadyTerminal);
  }
  catch { return businessError('RESPONSE_INVALID', 'Export job status is invalid'); }
  return structuredResult(controlExportJobOutputSchema, { jobId: input.jobId, action: input.action,
    appliedState: alreadyTerminal ? 'not_applied' : 'applied', alreadyTerminal, job: view,
    ...(input.action === 'continue' ? { warning: 'Skipping missing assets produces degraded output; it will not be judged a clean delivery pass' } : {}) });
}

type Expected = z.output<typeof expectedSchema>;
function expectedFromJob(job: Record<string, unknown>): Expected {
  const settings = object(job.settings) ?? {};
  const result = object(job.result) ?? {};
  const subtitle = object(result.subtitle) ?? object(job.subtitle);
  const kind = exportKind.safeParse(job.exportKind).success ? job.exportKind as ExportKind : 'full';
  const includeBackground = typeof result.includeBackground === 'boolean' ? result.includeBackground
    : typeof job.includeBackground === 'boolean' ? job.includeBackground : true;
  const transparentFormat = result.transparentFormat ?? job.transparentFormat;
  const isTransparent = kind === 'dialog' || (kind === 'stage' && includeBackground === false);
  const fps = typeof settings.fps === 'number' && settings.fps > 0 ? settings.fps : undefined;
  const duration = typeof result.durationSeconds === 'number' && result.durationSeconds > 0 ? result.durationSeconds
    : typeof job.durationSeconds === 'number' && job.durationSeconds > 0 ? job.durationSeconds : undefined;
  const tolerance = fps ? Math.max(0.25, 2 / fps) : 0.25;
  const reportedStreams = Array.isArray(object(result.media)?.streams) ? (object(result.media)!.streams as unknown[]) : undefined;
  const reportedHasAudio = reportedStreams
    ? reportedStreams.some((stream) => object(stream)?.codec_type === 'audio')
    : undefined;
  const expectAudio = kind === 'audio' ? true
    : kind === 'stage' || kind === 'dialog' ? false
      : kind === 'full' ? reportedHasAudio : undefined;
  return { exportKind: kind,
    ...(kind !== 'audio' && kind !== 'subtitles' && typeof settings.width === 'number' ? { width: settings.width } : {}),
    ...(kind !== 'audio' && kind !== 'subtitles' && typeof settings.height === 'number' ? { height: settings.height } : {}),
    ...(kind !== 'audio' && kind !== 'subtitles' && fps ? { fps } : {}),
    ...(duration ? { minDurationSec: Math.max(0, duration - tolerance), maxDurationSec: duration + tolerance } : {}),
    ...(expectAudio !== undefined ? { expectAudio } : {}),
    ...(kind !== 'audio' && kind !== 'subtitles' ? { expectAlpha: isTransparent } : {}),
    ...(kind === 'full' && subtitle?.mode === 'soft' ? { expectSubtitleStream: true } : {}),
    ...(isTransparent && (transparentFormat === 'mov' || transparentFormat === 'webm')
      ? { transparentFormat } : {}) };
}
function sameNormalizedPath(a: string, b: string): boolean {
  const left = path.normalize(a); const right = path.normalize(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function sameRelativePosixPath(a: string, b: string): boolean {
  const left = path.posix.normalize(a.replace(/\\/g, '/'));
  const right = path.posix.normalize(b.replace(/\\/g, '/'));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
async function streamingSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function verifyExportFile(input: z.output<typeof verifyExportFileInputSchema>, options: DiscoveryOptions = {}) {
  if (!input.jobId && (!input.exportRootId || !input.relativePath)) {
    return businessError('INVALID_ARGUMENTS', 'Provide jobId or exportRootId and relativePath');
  }
  if (!!input.exportRootId !== !!input.relativePath) return businessError('INVALID_ARGUMENTS', 'exportRootId and relativePath must be provided together');
  const state = await configState(options);
  if (isError(state)) return state;
  if (state.status !== 'configured') return businessError('UNCONFIGURED', 'Configure exportRoots for file verification');
  let job: Record<string, unknown> | undefined;
  let projection: Awaited<ReturnType<typeof projectAuthorizedExportPath>> | undefined;
  if (input.jobId) {
    try { job = await getStatus(state, options, input.jobId); }
    catch (error) { return serviceError(error); }
    if (!job) return businessError('JOB_NOT_FOUND', 'Export job was not found');
    projection = await projectAuthorizedExportPath(state, job.output);
    if (!projection.authorized) return businessError(projection.reason, 'Export output is outside authorized export roots');
    if (input.exportRootId && (input.exportRootId !== projection.exportRootId || !sameRelativePosixPath(input.relativePath ?? '', projection.relativePath))) {
      return businessError('OUTPUT_PATH_MISMATCH', 'Provided export path does not match the linked job output');
    }
  }
  const exportRootId = projection?.authorized ? projection.exportRootId : input.exportRootId!;
  const relativePath = projection?.authorized ? projection.relativePath : input.relativePath!.replace(/\\/g, '/');
  const authorizer = createPathAuthorizer(state);
  let filePath: string;
  try { filePath = await authorizer.exportVerify(exportRootId, relativePath); }
  catch {
    try { filePath = await authorizer.exportWrite(exportRootId, relativePath); }
    catch { return businessError('INVALID_OUTPUT_PATH', 'File path is not authorized or contains a symbolic link'); }
  }
  if (projection?.authorized && !sameNormalizedPath(filePath, projection.readablePath)) {
    return businessError('OUTPUT_PATH_MISMATCH', 'Linked job output path changed during verification');
  }
  const file: { exportRootId: string; relativePath: string; readablePath: string; sizeBytes?: number; sha256?: string } =
    { exportRootId, relativePath, readablePath: filePath };
  let fileCheck: { status: 'passed' | 'failed'; reason?: string };
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0) fileCheck = { status: 'failed', reason: 'Output is not a nonempty regular file' };
    else { file.sizeBytes = info.size; fileCheck = { status: 'passed' }; }
  } catch { fileCheck = { status: 'failed', reason: 'Output file is missing or unreadable' }; }
  if (fileCheck.status === 'passed' && input.computeSha256) {
    try { file.sha256 = await streamingSha256(filePath); }
    catch { fileCheck = { status: 'failed', reason: 'Output hash could not be computed' }; }
  }
  const expected: Expected = { ...(job ? expectedFromJob(job) : {}), ...(input.expected ?? {}) };
  const kind = expected.exportKind ?? (relativePath.toLowerCase().endsWith('.srt') ? 'subtitles'
    : relativePath.toLowerCase().endsWith('.wav') ? 'audio' : undefined);
  const expectationChecks: Array<{ name: string; expected: unknown; actual: unknown; passed: boolean }> = [];
  const addCheck = (name: string, wanted: unknown, actual: unknown, passed: boolean) =>
    expectationChecks.push({ name, expected: wanted, actual, passed });
  let mediaCheck: z.output<typeof verifyExportFileOutputSchema>['mediaCheck'] = { status: 'not_run' };
  let ffprobeAvailable = true;
  if (fileCheck.status === 'passed' && (kind === 'subtitles' || path.extname(relativePath).toLowerCase() === '.srt')) {
    const cueCount = typeof object(job?.result)?.cueCount === 'number' ? object(job?.result)!.cueCount as number : undefined;
    mediaCheck = await verifySrtFile(filePath, cueCount);
  } else if (fileCheck.status === 'passed') {
    const probe = await probeExportMediaFile(filePath, state, { audioProbeRunner: options.audioProbeRunner });
    ffprobeAvailable = probe.ffprobeAvailable;
    mediaCheck = { status: probe.probeStatus === 'ok' ? 'passed' : probe.probeStatus === 'probe_unavailable' ? 'unverified' : 'failed',
      ...(probe.error ? { reason: probe.error } : {}), ...(probe.format ? { format: probe.format } : {}),
      videoStreams: probe.videoStreams, audioStreams: probe.audioStreams, subtitleStreams: probe.subtitleStreams, notices: probe.notices };
    if (probe.probeStatus === 'ok') {
      const video = probe.videoStreams[0];
      const duration = probe.format?.durationSec ?? video?.durationSec ?? probe.audioStreams[0]?.durationSec;
      if (kind === 'audio') {
        addCheck('video_stream', false, probe.videoStreams.length > 0, probe.videoStreams.length === 0);
        if (expected.expectAudio === undefined) addCheck('audio_stream', true, probe.audioStreams.length > 0, probe.audioStreams.length > 0);
      } else {
        addCheck('video_stream', true, probe.videoStreams.length > 0, probe.videoStreams.length > 0);
      }
      if (duration !== undefined) addCheck('duration_positive', '> 0', duration, duration > 0);
      if (expected.width !== undefined) addCheck('width', expected.width, video?.width, video?.width === expected.width);
      if (expected.height !== undefined) addCheck('height', expected.height, video?.height, video?.height === expected.height);
      if (expected.fps !== undefined) addCheck('fps', expected.fps, video?.fps, video?.fps !== undefined && Math.abs(video.fps - expected.fps) <= 0.2);
      if (expected.minDurationSec !== undefined) addCheck('min_duration', expected.minDurationSec, duration, duration !== undefined && duration >= expected.minDurationSec);
      if (expected.maxDurationSec !== undefined) addCheck('max_duration', expected.maxDurationSec, duration, duration !== undefined && duration <= expected.maxDurationSec);
      if (expected.expectAudio !== undefined) addCheck('audio_stream', expected.expectAudio, probe.audioStreams.length > 0,
        (probe.audioStreams.length > 0) === expected.expectAudio);
      if (expected.expectAlpha !== undefined) addCheck('alpha', expected.expectAlpha, video?.hasAlpha ?? false,
        (video?.hasAlpha ?? false) === expected.expectAlpha);
      if (expected.expectSubtitleStream !== undefined) addCheck('subtitle_stream', expected.expectSubtitleStream, probe.subtitleStreams.length > 0,
        (probe.subtitleStreams.length > 0) === expected.expectSubtitleStream);
      if (expected.transparentFormat) addCheck('transparent_format', expected.transparentFormat, path.extname(relativePath).slice(1).toLowerCase(),
        path.extname(relativePath).slice(1).toLowerCase() === expected.transparentFormat);
    }
  }
  if (mediaCheck.status === 'passed' && expectationChecks.some((check) => !check.passed)) mediaCheck.status = 'failed';
  const artifactCheck = fileCheck.status === 'failed' || mediaCheck.status === 'failed' ? 'failed'
    : fileCheck.status === 'passed' && mediaCheck.status === 'passed' ? 'passed' : 'unverified';
  let linkedJob: ReturnType<typeof jobView> | undefined;
  let deliveryStatus: DeliveryStatus = artifactCheck === 'failed' ? 'failed' : 'unverified';
  let deliveryPassed = false;
  if (job && projection?.authorized) {
    const token = await tokenFor(state, options);
    try {
      linkedJob = jobView(job, state, token, projection, undefined, artifactCheck, ffprobeAvailable);
      const evaluated = evaluateExportJob(job, { token, artifactCheck, ffprobeAvailable, outputAuthorized: true });
      deliveryStatus = evaluated.deliveryStatus;
      deliveryPassed = evaluated.deliveryPassed;
    } catch { return businessError('RESPONSE_INVALID', 'Linked export job status is invalid'); }
  }
  return structuredResult(verifyExportFileOutputSchema, { file, fileCheck, mediaCheck, expectationChecks,
    ...(linkedJob ? { linkedJob } : {}), deliveryStatus, deliveryPassed, humanReview: HUMAN_REVIEW });
}
