import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import * as z from 'zod/v4';
import { createWebVideoHttpClient, LocalHttpError, sanitizeLocalHttpText } from '../security/index.js';
import { EDITOR_PREVIEW_SUBPROTOCOL, committedStageSchema, parsePreviewEnvelope, requestEnvelope, summarizeStageSnapshot } from '../preview/protocol.js';
import { parseWebgalScript, type Statement } from '../webgal/script-parser.js';
import { sceneProjectContext } from './project-context.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { readSavedSceneFile } from './scene-reading.js';
import { businessError, structuredResult } from './results.js';

export const syncEditorPreviewInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Authorized project ID'),
  scenePath: z.string().min(1).describe('Saved .txt path beneath game/scene'),
  line: z.number().int().min(1).optional().describe('Physical line within the target statement'),
  statementId: z.string().regex(/^\d+:\d+$/).optional().describe('Exact startLine:endLine statement identifier'),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('Optional raw-byte SHA-256 of the saved scene'),
  settleMode: z.enum(['immediate', 'normal']).default('immediate').describe('Terre preview settle mode'),
  stopBeforeTarget: z.boolean().default(false).describe('MyGO-only forward synchronization option'),
  timeoutMs: z.number().int().min(1000).max(15000).default(5000).describe('Maximum wait for each preview protocol step'),
});

const targetSchema = z.object({
  statementId: z.string(), startLine: z.number().int(), endLine: z.number().int(),
  sentSentenceId: z.number().int(), command: z.string(), sourcePreview: z.string(),
});
export const syncEditorPreviewOutputSchema = z.object({
  projectId: z.string(), scenePath: z.string(), projectRelativePath: z.string(), sceneSha256: z.string(),
  engineFamily: z.string(), target: targetSchema,
  sync: z.object({
    status: z.enum(['synced', 'unverified', 'failed']), reasonCode: z.string().optional(),
    gamesRootBound: z.boolean(), targetWindowProjectVerified: z.literal(false),
    serviceVersion: z.string().optional(), snapshotReceived: z.boolean(),
    reachedSceneName: z.string().optional(), reachedSentenceId: z.number().int().optional(),
    committedStage: committedStageSchema.optional(), unverifiedReason: z.string().optional(),
  }),
  qa39Warning: z.string(),
  evidenceStatus: z.object({
    visual: z.literal('unverified'), continuousPlayback: z.literal('unverified'),
    manualAdvance: z.literal('unverified'), autoControl: z.literal('unverified'), audio: z.literal('unverified'), reason: z.string(),
  }),
  warnings: z.array(z.string()),
});

export const QA39_WARNING = 'QA-39: syncing an existing Terre preview, especially backward, may retain later actions; use verify_scene_playback for a fresh replay comparison';
const evidenceStatus = { visual: 'unverified' as const, continuousPlayback: 'unverified' as const,
  manualAdvance: 'unverified' as const, autoControl: 'unverified' as const, audio: 'unverified' as const,
  reason: 'Terre synchronization confirms only a committed stage snapshot; visual, interaction, and audio evidence were not captured' };

function normalizeSceneName(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^game\/scene\//, '');
}

function matchScene(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && normalizeSceneName(actual) === normalizeSceneName(expected);
}

type EditorSocket = {
  query(type: string, payload: unknown): Promise<unknown>;
  command(type: string, payload: unknown): Promise<unknown>;
  snapshots: unknown[];
  snapshotCount: number;
  fastPreviewTimedOut: boolean;
  waitSnapshot(predicate: (snapshot: unknown) => boolean, afterIndex: number): Promise<unknown>;
  close(): Promise<void>;
};

async function connectEditorSocket(wsUrl: string, port: number, timeoutMs: number): Promise<EditorSocket> {
  const ws = new WebSocket(wsUrl, EDITOR_PREVIEW_SUBPROTOCOL, {
    handshakeTimeout: timeoutMs, origin: `http://127.0.0.1:${port}`, maxPayload: 16 * 1024 * 1024,
  });
  ws.on('error', () => { /* The connection promise and pending requests classify failures. */ });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', () => reject(new Error('WebSocket connection failed'))); }),
      new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error('WebSocket connection timed out')), timeoutMs); }),
    ]);
  } catch {
    ws.terminate();
    throw new Error('TERRE_NOT_RUNNING');
  } finally { if (timer) clearTimeout(timer); }

  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const snapshots: unknown[] = [];
  let snapshotCount = 0;
  let fastPreviewTimedOut = false;
  const waiters = new Set<{ afterIndex: number; predicate(snapshot: unknown): boolean; resolve(snapshot: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  ws.on('message', (raw) => {
    const envelope = parsePreviewEnvelope(raw.toString());
    if (!envelope) return;
    if (envelope.kind === 'event') {
      if (envelope.type === 'preview.event.fast-preview-timeout') {
        fastPreviewTimedOut = true;
        for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(new Error('FAST_PREVIEW_TIMEOUT')); }
        waiters.clear();
      }
      if (envelope.type === 'stage.snapshot.updated') {
        const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload as Record<string, unknown> : {};
        const snapshot = payload.snapshot ?? envelope.payload;
        snapshotCount++;
        snapshots.push(snapshot);
        if (snapshots.length > 200) snapshots.shift();
        for (const waiter of waiters) {
          if (snapshotCount > waiter.afterIndex && waiter.predicate(snapshot)) {
            clearTimeout(waiter.timer); waiters.delete(waiter); waiter.resolve(snapshot);
          }
        }
      }
      return;
    }
    if (envelope.kind === 'response' || envelope.kind === 'error') {
      const request = pending.get(envelope.requestId);
      if (!request) return;
      pending.delete(envelope.requestId); clearTimeout(request.timer);
      if (envelope.kind === 'error') request.reject(new Error(`${envelope.error.code}: ${envelope.error.message ?? 'Preview request failed'}`));
      else request.resolve(envelope.payload);
    }
  });
  ws.on('close', () => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('PREVIEW_DISCONNECTED')); }
    pending.clear();
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(new Error('PREVIEW_DISCONNECTED')); }
    waiters.clear();
  });
  function send(type: string, payload: unknown): Promise<unknown> {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('PREVIEW_DISCONNECTED'));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const requestTimer = setTimeout(() => { pending.delete(requestId); reject(new Error('PREVIEW_TIMEOUT')); }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer: requestTimer });
      ws.send(JSON.stringify(requestEnvelope(type, requestId, payload)), (error) => {
        if (error) { clearTimeout(requestTimer); pending.delete(requestId); reject(new Error('PREVIEW_DISCONNECTED')); }
      });
    });
  }
  function waitSnapshot(predicate: (snapshot: unknown) => boolean, afterIndex: number): Promise<unknown> {
    const firstStoredSequence = snapshotCount - snapshots.length + 1;
    for (let index = Math.max(0, afterIndex - firstStoredSequence + 1); index < snapshots.length; index++) {
      if (predicate(snapshots[index])) return Promise.resolve(snapshots[index]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { afterIndex, predicate, resolve, reject,
        timer: setTimeout(() => { waiters.delete(waiter); reject(new Error('SNAPSHOT_TIMEOUT')); }, timeoutMs) };
      waiters.add(waiter);
    });
  }
  return { query: send, command: send, snapshots, get snapshotCount() { return snapshotCount; },
    get fastPreviewTimedOut() { return fastPreviewTimedOut; }, waitSnapshot,
    async close() { ws.terminate(); } };
}

function findStatement(statements: Statement[], line?: number, statementId?: string): Statement | undefined {
  if (line !== undefined) return statements.find((row) => row.command !== 'comment' && row.startLine <= line && line <= row.endLine);
  return statements.find((row) => row.command !== 'comment' && `${row.startLine}:${row.endLine}` === statementId);
}

export async function syncEditorPreview(input: z.output<typeof syncEditorPreviewInputSchema>, options: DiscoveryOptions = {}) {
  if ((input.line === undefined) === (input.statementId === undefined)) {
    return businessError('INVALID_ARGUMENTS', 'Specify exactly one of line or statementId');
  }
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
  catch { return businessError('SCENE_NOT_FOUND', 'Saved scene does not exist or is not authorized'); }
  if (input.expectedSha256 && input.expectedSha256 !== saved.sha256) return businessError('SHA256_MISMATCH', 'Saved scene SHA-256 has changed; read it again');
  const parsed = parseWebgalScript(saved.fullText);
  const row = findStatement(parsed.statements, input.line, input.statementId);
  if (!row) return businessError('STATEMENT_NOT_FOUND', 'Target line or statement ID does not identify a saved statement');
  const engine = await detectProjectEngine(context.projectDir);
  const warnings: string[] = [];
  if (row.command === 'setFilter') warnings.push('setFilter parses but is a no-op in the referenced engines; visual effect remains unverified');
  if (['unlockCg', 'unlockBgm'].includes(row.command) && !row.source.includes(';')) warnings.push(`${row.command} requires a semicolon in the saved script`);
  if (input.stopBeforeTarget && engine.family !== 'mygo') warnings.push('stopBeforeTarget is supported only by MyGO 3.2.1 and was ignored');
  const base = { projectId: input.projectId, scenePath: saved.scenePath, projectRelativePath: saved.projectRelativePath,
    sceneSha256: saved.sha256, engineFamily: engine.family,
    target: { statementId: `${row.startLine}:${row.endLine}`, startLine: row.startLine, endLine: row.endLine,
      sentSentenceId: row.endLine, command: row.command, sourcePreview: sanitizeLocalHttpText(row.source.trim()).slice(0, 200) },
    qa39Warning: QA39_WARNING, evidenceStatus, warnings };
  const unverified = (reasonCode: string, reason: string, gamesRootBound = false, serviceVersion?: string) =>
    structuredResult(syncEditorPreviewOutputSchema, { ...base, sync: { status: 'unverified', reasonCode,
      gamesRootBound, targetWindowProjectVerified: false, snapshotReceived: false,
      ...(serviceVersion ? { serviceVersion: sanitizeLocalHttpText(serviceVersion) } : {}), unverifiedReason: reason } });

  let target: Awaited<ReturnType<ReturnType<typeof createWebVideoHttpClient>['resolveVerifiedTerrePreviewTarget']>>;
  try {
    target = await createWebVideoHttpClient(context.state, options.localHttp).resolveVerifiedTerrePreviewTarget(input.projectId);
  } catch (error) {
    const code = error instanceof LocalHttpError ? error.code : 'SERVICE_UNREACHABLE';
    if (['INSTALL_ROOT_UNCONFIGURED', 'SERVICE_NOT_RUNNING', 'TERRE_NOT_RUNNING', 'SERVICE_UNREACHABLE', 'REQUEST_TIMEOUT'].includes(code)) {
      return unverified(code, 'The running Terre editor preview could not be verified');
    }
    return businessError(code, error instanceof LocalHttpError ? sanitizeLocalHttpText(error.message) : 'Terre preview target validation failed');
  }
  let socket: EditorSocket | undefined;
  try {
    try { socket = await connectEditorSocket(target.wsUrl, target.port, input.timeoutMs); }
    catch { return unverified('TERRE_NOT_RUNNING', 'Verified Terre WebSocket is not available', true, target.serviceVersion); }
    try { await socket.query('preview.query.base-transform', {}); }
    catch { return unverified('NO_ACTIVE_EDITOR_PREVIEW', 'No active embedded editor preview responded', true, target.serviceVersion); }
    const afterIndex = socket.snapshotCount;
    const applyStopBeforeTarget = Boolean(input.stopBeforeTarget && engine.family === 'mygo');
    const expectedSentenceId = applyStopBeforeTarget ? Math.max(0, row.endLine - 1) : row.endLine;
    try {
      await socket.command('preview.command.sync-scene', { sceneName: saved.scenePath, sentenceId: row.endLine,
        legacySyncMessage: 'Sync', settleMode: input.settleMode,
        ...(applyStopBeforeTarget ? { stopBeforeTarget: true } : {}), debugVariables: [] });
      if (socket.fastPreviewTimedOut) throw new Error('FAST_PREVIEW_TIMEOUT');
      const snapshot = await socket.waitSnapshot((value) => {
        const item = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        return matchScene(item.sceneName, saved.scenePath) && item.sentenceId === expectedSentenceId;
      }, afterIndex);
      const committedStage = summarizeStageSnapshot(snapshot);
      return structuredResult(syncEditorPreviewOutputSchema, { ...base, sync: { status: 'synced', gamesRootBound: true,
        targetWindowProjectVerified: false, serviceVersion: sanitizeLocalHttpText(target.serviceVersion), snapshotReceived: true,
        reachedSceneName: committedStage.sceneName, reachedSentenceId: committedStage.sentenceId, committedStage } });
    } catch (error) {
      const code = socket.fastPreviewTimedOut ? 'FAST_PREVIEW_TIMEOUT'
        : /SNAPSHOT_TIMEOUT|PREVIEW_TIMEOUT/.test(String(error)) ? 'PREVIEW_TIMEOUT' : 'PREVIEW_SYNC_FAILED';
      const snapshotReceived = socket.snapshotCount > afterIndex;
      const committedStage = snapshotReceived ? summarizeStageSnapshot(socket.snapshots.at(-1)) : undefined;
      const priorSnapshot = !snapshotReceived && socket.snapshots.length > 0 ? summarizeStageSnapshot(socket.snapshots.at(-1)) : undefined;
      if (priorSnapshot && (priorSnapshot.sceneName !== undefined || priorSnapshot.sentenceId !== undefined)) {
        warnings.push(`Last pre-command snapshot was ${priorSnapshot.sceneName ?? 'unknown'}:${priorSnapshot.sentenceId ?? 'unknown'}`);
      }
      const timeoutHint = code === 'PREVIEW_TIMEOUT' && applyStopBeforeTarget
        ? 'Terre did not confirm the requested saved statement snapshot before timeout; MyGO stopBeforeTarget/setCamera waits for stage assets to load in Terre (unregistered __shared assets can block it)'
        : 'Terre did not confirm the requested saved statement snapshot';
      return structuredResult(syncEditorPreviewOutputSchema, { ...base, sync: { status: 'failed', reasonCode: code,
        gamesRootBound: true, targetWindowProjectVerified: false, serviceVersion: sanitizeLocalHttpText(target.serviceVersion),
        snapshotReceived, ...(committedStage ? { committedStage, reachedSceneName: committedStage.sceneName,
          reachedSentenceId: committedStage.sentenceId } : {}),
        unverifiedReason: timeoutHint } });
    }
  } finally { await socket?.close(); }
}
