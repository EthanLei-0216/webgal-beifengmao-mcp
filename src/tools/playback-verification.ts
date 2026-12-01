import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { createPathAuthorizer, resolveToolInputPath, sanitizeLocalHttpText, sanitizeServicePayload } from '../security/index.js';
import { createBrowserSession, type BrowserSession, type EffectiveStageProbe } from '../preview/browser-session.js';
import { startPreviewServer, type PreviewServer } from '../preview/preview-server.js';
import { committedStageSchema, summarizeStageSnapshot } from '../preview/protocol.js';
import { parseWebgalScript, type Statement } from '../webgal/script-parser.js';
import { analyzeStageState } from '../webgal/stage-state.js';
import { sceneProjectContext } from './project-context.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { readSavedSceneFile } from './scene-reading.js';
import { businessError, structuredMediaResult, type InlineImage } from './results.js';
import { assertOfflineForWrite } from './write-transaction.js';

export const verifyScenePlaybackInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Authorized project ID'),
  scenePath: z.string().min(1).default('start.txt').describe('Saved scene path beneath game/scene'),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('Optional raw-byte SHA-256 of the saved scene'),
  entryMode: z.enum(['scene_fresh_replay', 'fresh_jump_with_preroll', 'title_to_start']).default('scene_fresh_replay').describe('Fresh player entry mode'),
  targetLines: z.array(z.number().int().min(1)).min(1).max(6).optional().describe('Strictly increasing physical lines to sample'),
  preRollStatements: z.number().int().min(0).max(20).default(3).describe('Statements before the first target for fresh_jump_with_preroll'),
  maxForwardSteps: z.number().int().min(1).max(200).default(60).describe('Maximum forward clicks'),
  viewport: z.strictObject({ width: z.number().int().min(640).max(1920).default(1280),
    height: z.number().int().min(360).max(1080).default(720) }).default({ width: 1280, height: 720 }).describe('Browser viewport'),
  includeImages: z.boolean().default(true).describe('Include bounded MCP image blocks'),
  imageFormat: z.enum(['jpeg', 'png']).default('jpeg').describe('Screenshot encoding'),
  jpegQuality: z.number().int().min(50).max(95).default(85).describe('JPEG quality'),
  maxScreenshots: z.number().int().min(0).max(6).default(4).describe('Maximum inline screenshots'),
  settleMs: z.number().int().min(100).max(3000).default(450).describe('Wait before each same-frame probe and screenshot'),
  timeoutMs: z.number().int().min(5000).max(120000).default(35000).describe('Overall execution deadline'),
});

const screenshotSchema = z.object({ sampleIndex: z.number().int(), contentIndex: z.number().int(),
  mimeType: z.enum(['image/jpeg', 'image/png']), width: z.number().int(), height: z.number().int(),
  bytes: z.number().int(), sha256: z.string() });
export const verifyScenePlaybackOutputSchema = z.object({
  projectId: z.string(), scenePath: z.string(), projectRelativePath: z.string(), sceneSha256: z.string(),
  editorServiceActive: z.boolean(),
  engine: z.object({ family: z.string(), id: z.string().optional(), version: z.string().optional(),
    shellSource: z.enum(['project', 'install_overlay', 'unavailable']) }),
  playerEnvironment: z.object({ status: z.enum(['ready', 'unavailable']), browserFamily: z.string().optional(),
    browserVersion: z.string().optional(), viewport: z.object({ width: z.number().int(), height: z.number().int() }),
    mutedAudio: z.literal(true), webgl: z.object({ available: z.boolean(), contextLost: z.boolean().optional(), renderer: z.string().optional() }).optional(),
    unavailableReason: z.string().optional() }),
  layers: z.object({
    savedScript: z.object({ status: z.literal('verified'), sha256: z.string(), totalLines: z.number().int(), statementCount: z.number().int(),
      noopCommandsDetected: z.array(z.object({ line: z.number().int(), command: z.string() })) }),
    playerExecution: z.object({ status: z.enum(['verified', 'failed', 'unverified']), reasonCode: z.string().optional(),
      entryMode: z.enum(['scene_fresh_replay', 'fresh_jump_with_preroll', 'title_to_start']),
      qa39Protection: z.object({ isolatedFreshInstance: z.literal(true), backwardJumpOccurred: z.literal(false),
        riskLevel: z.enum(['none_fresh_replay', 'low_forward_only_fresh_instance']), notes: z.string() }),
      reachedSceneName: z.string().optional(), reachedSentenceId: z.number().int().optional(),
      consoleErrorCount: z.number().int(), pageExceptionCount: z.number().int(), failedAssetRequestCount: z.number().int(),
      consoleErrors: z.array(z.string()), pageExceptions: z.array(z.string()),
      failedAssetRequests: z.array(z.object({ urlPath: z.string(), status: z.number().int() })),
      blockedExternalRequests: z.array(z.string()), unverifiedReason: z.string().optional() }),
    evidence: z.object({
      visual: z.object({ status: z.enum(['verified', 'failed', 'unverified', 'not_requested']), screenshotCount: z.number().int(),
        inlineImagesIncluded: z.boolean(), imagesTruncated: z.boolean(), screenshots: z.array(screenshotSchema),
        unverifiedReason: z.string().optional() }),
      continuousPlayback: z.object({ status: z.enum(['verified', 'unverified', 'not_requested']), stepsExecuted: z.number().int(),
        unverifiedReason: z.string().optional() }),
      manualAdvance: z.object({ status: z.literal('not_requested'), unverifiedReason: z.string() }),
      autoControl: z.object({ status: z.literal('not_requested'), unverifiedReason: z.string() }),
      audio: z.object({ status: z.literal('unverified'), perceptualListeningStatus: z.literal('unverified'), unverifiedReason: z.string() }),
    }),
  }),
  samples: z.array(z.object({ label: z.string(), line: z.number().int(), statementId: z.string().optional(),
    stagePhase: z.string(), screenshotIndex: z.number().int().optional(),
    declared: z.object({ targetLine: z.number().int(), statementId: z.string(), command: z.string(), stageState: z.unknown() }),
    committed: committedStageSchema.optional(), effective: z.unknown().optional(), comparisonNotes: z.array(z.string()) })),
  knownEngineCaveats: z.array(z.string()), warnings: z.array(z.string()),
});
type PlaybackOutput = z.output<typeof verifyScenePlaybackOutputSchema>;

const safe = (text: string, limit = 400) => sanitizeLocalHttpText(text).slice(0, limit);
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function imageDimensions(bytes: Buffer, format: 'jpeg' | 'png'): { width: number; height: number } | undefined {
  if (format === 'png') {
    return bytes.length >= 24 && bytes.subarray(1, 4).toString('ascii') === 'PNG'
      ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : undefined;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  for (let offset = 2; offset + 9 < bytes.length;) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9 || marker === 0xda) break;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + length + 2 > bytes.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    offset += length + 2;
  }
  return undefined;
}

const OPTIONAL_OFFICIAL_LIVE2D_SDKS = new Set(['/lib/live2d.min.js', '/lib/live2dcubismcore.min.js']);

function normalizeSceneName(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^game\/scene\//, '');
}

function normalizeAssetRef(value: string, category: 'background' | 'figure'): string {
  let normalized = value.replace(/\\/g, '/').trim();
  try { normalized = decodeURIComponent(normalized); } catch { /* Keep original if escape sequence is malformed. */ }
  return normalized.replace(/^\.\//, '').replace(new RegExp(`^game/${category}/`, 'i'), '');
}

function snapshotAt(snapshot: unknown, scenePath: string): number | undefined {
  const value = object(snapshot);
  if (typeof value.sceneName !== 'string' || normalizeSceneName(value.sceneName) !== normalizeSceneName(scenePath)) return undefined;
  return typeof value.sentenceId === 'number' && Number.isInteger(value.sentenceId) ? value.sentenceId : undefined;
}

function notesFor(row: Statement, declared: ReturnType<typeof analyzeStageState>['stageState'],
  committed: ReturnType<typeof summarizeStageSnapshot>, effective: EffectiveStageProbe): string[] {
  const notes: string[] = [];
  if (row.command === 'setFilter') notes.push('setFilter is a declared no-op in the referenced engines');
  for (const item of effective.objects) {
    const bounds = object(item.bounds);
    if (item.kind === 'background' && bounds.coversStage === false) notes.push(`Background ${safe(String(item.key), 100)} does not cover the stage`);
    if (item.kind === 'figure' && bounds.outOfFrame === true) notes.push(`Figure ${safe(String(item.key), 100)} is outside the stage`);
    const live2d = object(item.live2d);
    if (typeof live2d.selectionError === 'string') notes.push(`Live2D selection error on ${safe(String(item.key), 100)}: ${safe(live2d.selectionError, 200)}`);
  }
  if (effective.multiTrackTargets.length) notes.push(`Multiple active animation tracks target: ${effective.multiTrackTargets.map((key) => safe(key, 100)).join(', ')}`);
  if (declared.background && committed.bgName
    && normalizeAssetRef(declared.background, 'background') !== normalizeAssetRef(committed.bgName, 'background')) {
    notes.push('Declared and committed backgrounds differ');
  }
  const committedFigureNames = new Set(committed.figures.flatMap((figure) => figure.name ? [normalizeAssetRef(figure.name, 'figure')] : []));
  if (declared.activeFigures.some((figure) => committedFigureNames.size && !committedFigureNames.has(normalizeAssetRef(figure.file, 'figure')))) {
    notes.push('Declared and committed figure names differ');
  }
  return notes;
}

async function findShell(projectDir: string, state: Extract<Awaited<ReturnType<typeof sceneProjectContext>>, { error?: never }>['state'],
  family: string, version?: string): Promise<{ source: PlaybackOutput['engine']['shellSource']; overlayDir?: string }> {
  try { await resolveToolInputPath(projectDir, 'index.html', { expectedType: 'file' }); return { source: 'project' }; }
  catch (error) { if (!(error instanceof Error) || !/does not exist/i.test(error.message)) return { source: 'unavailable' }; }
  if (state.status !== 'configured' || !state.config.installRoot) return { source: 'unavailable' };
  const auth = createPathAuthorizer(state);
  let overlayDir: string;
  try {
    if (family === 'webgal') overlayDir = await auth.installOfficialTemplateDir();
    else if (family === 'mygo' && version && /^\d+(?:\.\d+)*$/.test(version)) overlayDir = await auth.installDerivativeEngineDir(`MyGO_v${version}`);
    else return { source: 'unavailable' };
    await resolveToolInputPath(overlayDir, 'index.html', { expectedType: 'file' });
    return { source: 'install_overlay', overlayDir };
  } catch { return { source: 'unavailable' }; }
}

export async function verifyScenePlayback(input: z.output<typeof verifyScenePlaybackInputSchema>, options: DiscoveryOptions = {}) {
  if (input.entryMode === 'title_to_start' && input.scenePath !== 'start.txt') {
    return businessError('INVALID_ARGUMENTS', 'title_to_start requires scenePath start.txt');
  }
  if (input.targetLines?.some((line, index, lines) => index > 0 && line <= lines[index - 1]!)) {
    return businessError('INVALID_ARGUMENTS', 'targetLines must be strictly increasing without duplicates');
  }
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
  catch { return businessError('SCENE_NOT_FOUND', 'Saved scene does not exist or is not authorized'); }
  if (input.expectedSha256 && input.expectedSha256 !== saved.sha256) return businessError('SHA256_MISMATCH', 'Saved scene SHA-256 has changed; read it again');
  const parsed = parseWebgalScript(saved.fullText);
  if (input.targetLines?.some((line) => line > parsed.totalLines)) return businessError('INVALID_ARGUMENTS', 'targetLines exceed the saved scene line count');
  const executable = parsed.statements.filter((row) => row.command !== 'comment');
  const targetLines = input.targetLines ?? executable.slice(0, 4).map((row) => row.endLine);
  const targets = targetLines.map((line) => executable.find((row) => row.startLine <= line && line <= row.endLine));
  if (!targets.length || targets.some((row) => !row)) return businessError('STATEMENT_NOT_FOUND', 'A target line does not identify an executable statement');
  const rows = targets as Statement[];
  const engine = await detectProjectEngine(context.projectDir);
  const shell = await findShell(context.projectDir, context.state, engine.family, engine.version);
  const noopCommandsDetected = executable.filter((row) => row.command === 'setFilter' && row.startLine <= rows.at(-1)!.endLine)
    .map((row) => ({ line: row.startLine, command: row.command }));
  const knownEngineCaveats = ['QA-39: backward editor preview jumps can retain later actions; this run uses a fresh isolated player'];
  const sceneUsesLive2d = executable.some((row) => /live2d|\.(?:model3?\.json|jsonl|wmd)\b/i.test(row.source));
  if (engine.family === 'mygo' || sceneUsesLive2d) {
    knownEngineCaveats.push('QA-05: Live2D preview lip-sync/mouth behavior was reverted by design and is not treated as a blocking bug');
  }
  if (noopCommandsDetected.length) knownEngineCaveats.push('setFilter parses but may not change the rendered image in the referenced engines');
  const warnings: string[] = [];
  let editorServiceActive = false;
  if (context.state.status === 'configured' && context.state.config.installRoot) {
    const service = await assertOfflineForWrite(context.state, options);
    if (!service.ok && service.errorCode === 'EDITOR_SERVICE_ACTIVE') {
      editorServiceActive = true;
      warnings.push('A Terre/WebVideo+ editor service is active; this isolated preview reads saved disk bytes only and excludes unsaved editor buffers');
    }
  }
  const output: PlaybackOutput = {
    projectId: input.projectId, scenePath: saved.scenePath, projectRelativePath: saved.projectRelativePath,
    sceneSha256: saved.sha256, editorServiceActive,
    engine: { family: engine.family, ...(engine.id ? { id: safe(engine.id, 100) } : {}),
      ...(engine.version ? { version: safe(engine.version, 100) } : {}), shellSource: shell.source },
    playerEnvironment: { status: 'unavailable', viewport: input.viewport, mutedAudio: true },
    layers: {
      savedScript: { status: 'verified', sha256: saved.sha256, totalLines: parsed.totalLines,
        statementCount: parsed.statements.length, noopCommandsDetected },
      playerExecution: { status: 'unverified', entryMode: input.entryMode,
        qa39Protection: { isolatedFreshInstance: true, backwardJumpOccurred: false,
          riskLevel: input.entryMode === 'fresh_jump_with_preroll' ? 'low_forward_only_fresh_instance' : 'none_fresh_replay',
          notes: 'Fresh browser context; scene progression is forward only' },
        consoleErrorCount: 0, pageExceptionCount: 0, failedAssetRequestCount: 0,
        consoleErrors: [], pageExceptions: [], failedAssetRequests: [], blockedExternalRequests: [] },
      evidence: {
        visual: { status: input.includeImages && input.maxScreenshots > 0 ? 'unverified' : 'not_requested', screenshotCount: 0,
          inlineImagesIncluded: false, imagesTruncated: false, screenshots: [] },
        continuousPlayback: { status: 'unverified', stepsExecuted: 0,
          unverifiedReason: 'No continuous forward player progression was observed' },
        manualAdvance: { status: 'not_requested', unverifiedReason: 'Manual click interaction verification is scheduled for Stage 6.2' },
        autoControl: { status: 'not_requested', unverifiedReason: 'AUTO toggle and cancellation verification is scheduled for Stage 6.2' },
        audio: { status: 'unverified', perceptualListeningStatus: 'unverified',
          unverifiedReason: 'Audio telemetry and perceptual listening are not verified in Stage 6.1' },
      },
    }, samples: [], knownEngineCaveats, warnings,
  };
  const images: InlineImage[] = [];
  const result = () => structuredMediaResult(verifyScenePlaybackOutputSchema, output, images);
  if (shell.source === 'unavailable') {
    output.layers.playerExecution.reasonCode = 'ENGINE_SHELL_MISSING';
    output.layers.playerExecution.unverifiedReason = 'No authorized player index.html was available';
    output.layers.evidence.visual.unverifiedReason = 'A player shell is required for screenshots';
    output.playerEnvironment.unavailableReason = 'Engine shell is missing';
    return result();
  }

  let server: PreviewServer | undefined;
  let browser: BrowserSession | undefined;
  const deadline = Date.now() + input.timeoutMs;
  let reached = 0;
  let totalImageBytes = 0;
  let ignoredOptionalSdk404s = 0;
  try {
    server = await startPreviewServer({ projectDir: context.projectDir, configState: context.state, overlayDir: shell.overlayDir });
    const launch = await (options.previewBrowserFactory ?? createBrowserSession)({ previewPort: server.port, viewport: input.viewport,
      ...(context.state.status === 'configured' && context.state.config.previewBrowserPath
        ? { previewBrowserPath: context.state.config.previewBrowserPath } : {}) });
    if (!launch.ok) {
      output.layers.playerExecution.reasonCode = launch.reasonCode;
      output.layers.playerExecution.unverifiedReason = launch.message;
      output.layers.evidence.visual.unverifiedReason = launch.message;
      output.playerEnvironment.unavailableReason = launch.message;
      return result();
    }
    browser = launch.session;
    output.playerEnvironment = { status: 'ready', browserFamily: safe(browser.browserFamily, 100),
      browserVersion: safe(browser.browserVersion, 100), viewport: input.viewport, mutedAudio: true };
    await browser.navigate(`${server.url}/index.html`, Math.max(1000, deadline - Date.now()));
    await server.waitForReady(Math.max(1000, deadline - Date.now()));
    if (input.entryMode === 'title_to_start') {
      try {
        await browser.waitForVisible('.html-body__title-enter', 1500);
        await browser.click('.html-body__title-enter', 1500);
        await browser.waitForHidden('.html-body__title-enter', Math.max(1500, Math.min(4000, deadline - Date.now())));
      } catch { /* Some shells show the title immediately. */ }
      const startButton = '.title__enter-game-target + div > div > div, [class*="Title_buttonList"] > [class*="Title_button"]';
      const beforeStart = server.snapshotCount;
      await browser.waitForVisible(startButton, Math.max(1000, deadline - Date.now()));
      await browser.click(startButton, Math.max(1000, deadline - Date.now()));
      try {
        await server.waitForSnapshot((snapshot) => snapshotAt(snapshot, saved.scenePath) !== undefined,
          Math.max(500, Math.min(5000, deadline - Date.now())), beforeStart);
      } catch { /* Continue to forward stepping if the shell enters without an immediate snapshot. */ }
    } else {
      let preRollLine = 0;
      if (input.entryMode === 'fresh_jump_with_preroll') {
        const targetIndex = executable.indexOf(rows[0]!);
        if (input.preRollStatements === 0) preRollLine = rows[0]!.endLine;
        else if (targetIndex > input.preRollStatements) preRollLine = executable[targetIndex - input.preRollStatements - 1]!.endLine;
      }
      const beforeSync = server.snapshotCount;
      await server.sendCommand('preview.command.sync-scene', { sceneName: saved.scenePath, sentenceId: preRollLine,
        legacySyncMessage: 'Sync', settleMode: input.entryMode === 'fresh_jump_with_preroll' ? 'immediate' : 'normal', debugVariables: [] },
      Math.max(1000, deadline - Date.now()));
      await server.waitForSnapshot((snapshot) => {
        const currentLine = snapshotAt(snapshot, saved.scenePath);
        return currentLine !== undefined && currentLine >= preRollLine;
      }, Math.max(1000, deadline - Date.now()), beforeSync);
    }

    for (const [targetIndex, row] of rows.entries()) {
      let current = snapshotAt(server.latestSnapshot, saved.scenePath);
      while ((current === undefined || current < row.endLine) && output.layers.evidence.continuousPlayback.stepsExecuted < input.maxForwardSteps && Date.now() < deadline) {
        const before = server.snapshotCount;
        await browser.click('#FullScreenClick', Math.max(500, Math.min(3000, deadline - Date.now())));
        output.layers.evidence.continuousPlayback.stepsExecuted++;
        try { await server.waitForSnapshot(() => true, Math.max(200, Math.min(1000, deadline - Date.now())), before); }
        catch { /* A click can dismiss text animation without changing the committed sentence. */ }
        current = snapshotAt(server.latestSnapshot, saved.scenePath);
      }
      const declaration = analyzeStageState(parsed.statements, row.endLine).stageState;
      const sample: PlaybackOutput['samples'][number] = { label: `line-${targetLines[targetIndex]}`, line: targetLines[targetIndex]!,
        statementId: `${row.startLine}:${row.endLine}`, stagePhase: 'unreached',
        declared: { targetLine: targetLines[targetIndex]!, statementId: `${row.startLine}:${row.endLine}`, command: row.command,
          stageState: sanitizeServicePayload(declaration) }, comparisonNotes: [] };
      if (current === undefined || current < row.endLine) {
        sample.comparisonNotes.push('Target statement was not reached before the deadline or forward step limit');
        output.samples.push(sample);
        break;
      }
      await browser.settle(input.settleMs);
      const effective = await browser.probe();
      const committed = summarizeStageSnapshot(server.latestSnapshot);
      sample.stagePhase = current === row.endLine ? 'at_target' : 'passed_target';
      sample.committed = committed;
      sample.effective = effective;
      sample.comparisonNotes = notesFor(row, declaration, committed, effective);
      if (current > row.endLine) sample.comparisonNotes.push('Player advanced beyond the exact target sentence before sampling');
      if (!output.playerEnvironment.webgl) output.playerEnvironment.webgl = effective.webgl;
      if (input.includeImages && images.length < input.maxScreenshots && !output.layers.evidence.visual.imagesTruncated) {
        const bytes = await browser.screenshot(input.imageFormat, input.jpegQuality);
        if (bytes.length > 2 * 1024 * 1024 || totalImageBytes + bytes.length > 6 * 1024 * 1024) {
          output.layers.evidence.visual.imagesTruncated = true;
        } else {
          const index = images.length;
          const dimensions = imageDimensions(bytes, input.imageFormat);
          if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
            output.layers.evidence.visual.imagesTruncated = true;
            sample.comparisonNotes.push('Screenshot bytes were not a valid image of the requested format');
            output.samples.push(sample);
            reached++;
            continue;
          }
          totalImageBytes += bytes.length;
          images.push({ type: 'image', data: bytes.toString('base64'), mimeType: input.imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png' });
          output.layers.evidence.visual.screenshots.push({ sampleIndex: targetIndex, contentIndex: index + 1,
            mimeType: input.imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png', width: dimensions.width,
            height: dimensions.height, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
          sample.screenshotIndex = index;
        }
      } else if (input.includeImages && input.maxScreenshots > 0 && images.length >= input.maxScreenshots && targetIndex + 1 < rows.length) {
        output.layers.evidence.visual.imagesTruncated = true;
      }
      output.samples.push(sample);
      reached++;
    }
    const last = object(server.latestSnapshot);
    if (typeof last.sceneName === 'string') output.layers.playerExecution.reachedSceneName = safe(last.sceneName, 200);
    if (typeof last.sentenceId === 'number' && Number.isInteger(last.sentenceId)) output.layers.playerExecution.reachedSentenceId = last.sentenceId;
  } catch (error) {
    output.layers.playerExecution.status = 'failed';
    output.layers.playerExecution.reasonCode = error instanceof Error && /READY_TIMEOUT/.test(error.message) ? 'PREVIEW_READY_TIMEOUT' : 'PLAYER_EXECUTION_FAILED';
    output.layers.playerExecution.unverifiedReason = 'The isolated player did not complete the requested execution';
  } finally {
    if (browser) {
      const diag = browser.diagnostics;
      output.layers.playerExecution.consoleErrors = diag.consoleErrors.map((value) => safe(value));
      output.layers.playerExecution.pageExceptions = diag.pageExceptions.map((value) => safe(value));
      const rawFailedAssets = diag.failedAssetRequests.map((item) => ({ urlPath: safe(item.urlPath, 300), status: item.status }));
      const ignoreOptionalLive2dSdk = engine.family === 'webgal' && !sceneUsesLive2d;
      const filteredFailedAssets = ignoreOptionalLive2dSdk
        ? rawFailedAssets.filter((item) => {
          const isOptionalSdk404 = item.status === 404 && OPTIONAL_OFFICIAL_LIVE2D_SDKS.has(item.urlPath);
          if (isOptionalSdk404) ignoredOptionalSdk404s++;
          return !isOptionalSdk404;
        })
        : rawFailedAssets;
      output.layers.playerExecution.failedAssetRequests = filteredFailedAssets;
      output.layers.playerExecution.blockedExternalRequests = diag.blockedExternalRequests.map((value) => safe(value));
      output.layers.playerExecution.consoleErrorCount = diag.consoleErrorCount ?? diag.consoleErrors.length;
      output.layers.playerExecution.pageExceptionCount = diag.pageExceptionCount ?? diag.pageExceptions.length;
      const totalFailedAssets = diag.failedAssetRequestCount ?? diag.failedAssetRequests.length;
      output.layers.playerExecution.failedAssetRequestCount = Math.max(0, totalFailedAssets - ignoredOptionalSdk404s);
      await browser.close();
    }
    if (server) await server.close();
  }
  if (output.layers.playerExecution.pageExceptionCount > 0) {
    output.layers.playerExecution.status = 'failed';
    output.layers.playerExecution.reasonCode = 'PAGE_EXCEPTION';
  } else if (reached < rows.length) {
    output.layers.playerExecution.status = 'failed';
    output.layers.playerExecution.reasonCode ??= 'TARGET_NOT_REACHED';
  } else if (output.layers.playerExecution.status !== 'failed') output.layers.playerExecution.status = 'verified';
  if (ignoredOptionalSdk404s > 0) warnings.push('Official WebGAL probed optional unbundled Live2D runtime scripts (404 ignored for non-Live2D scene)');
  if (output.layers.playerExecution.failedAssetRequestCount > 0) warnings.push('One or more player asset requests returned HTTP errors; see failedAssetRequests');
  if (output.layers.playerExecution.blockedExternalRequests.length) warnings.push('One or more external browser requests were blocked');
  output.layers.evidence.visual.screenshotCount = images.length;
  output.layers.evidence.visual.inlineImagesIncluded = images.length > 0;
  if (input.includeImages && input.maxScreenshots > 0) {
    output.layers.evidence.visual.status = images.length === 0 ? 'unverified'
      : output.layers.playerExecution.pageExceptionCount || output.layers.playerExecution.failedAssetRequestCount || reached < rows.length ? 'failed' : 'verified';
    if (images.length === 0) output.layers.evidence.visual.unverifiedReason = 'No bounded player screenshot was captured';
  }
  const progressed = output.layers.evidence.continuousPlayback.stepsExecuted > 0
    || (input.entryMode === 'title_to_start' && reached > 0);
  output.layers.evidence.continuousPlayback.status = input.entryMode !== 'fresh_jump_with_preroll'
    && progressed && reached === rows.length
    && output.layers.playerExecution.status === 'verified' ? 'verified' : 'unverified';
  if (output.layers.evidence.continuousPlayback.status === 'verified') delete output.layers.evidence.continuousPlayback.unverifiedReason;
  else output.layers.evidence.continuousPlayback.unverifiedReason = 'Full continuous progression and Stage 6.2 interaction cycles were not verified';
  return result();
}
