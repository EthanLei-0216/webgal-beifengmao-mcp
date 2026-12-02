import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeLocalHttpText } from '../security/index.js';
import { resolveToolInputPath } from '../security/index.js';

export const HUMAN_REVIEW = {
  visualInspection: 'unverified' as const,
  perceptualAudioListening: 'unverified' as const,
  reason: 'Technical file and media checks do not replace human visual inspection or perceptual audio listening',
};
export type ExportKind = 'full' | 'stage' | 'dialog' | 'audio' | 'subtitles';
export type ArtifactCheck = 'passed' | 'failed' | 'unverified';
export type DeliveryStatus = 'in_progress' | 'failed' | 'completed_with_warnings' | 'unverified' | 'passed_technical_verification';
const HEX64 = /^[a-f0-9]{64}$/i;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const OFFICIAL_UNINSTRUMENTED_PROBE_RE = /^(?:(?:工程|Terre 模板)\s*WebGAL 运行时无法直接用于导出，将回退内置 4\.6\.4：外部 WebGAL 运行时缺少完整导出探针，改用内置 WebGAL 4\.6\.4 运行时)(?:；(?:工程|Terre 模板)\s*WebGAL 运行时无法直接用于导出，将回退内置 4\.6\.4：外部 WebGAL 运行时缺少完整导出探针，改用内置 WebGAL 4\.6\.4 运行时)*$/;

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function safeText(value: unknown, token?: string, max = 500): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return sanitizeLocalHttpText(value, token ? [token] : []).slice(0, max);
}
function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function safeInteger(value: unknown): number | undefined {
  const n = safeNumber(value);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}
function validHash(value: unknown, token?: string): string | undefined {
  return typeof value === 'string' && HEX64.test(value) && value.toLowerCase() !== token?.toLowerCase() ? value.toLowerCase() : undefined;
}
function safeUuid(value: unknown): string | undefined { return typeof value === 'string' && UUID.test(value) ? value : undefined; }
function issueList(value: unknown, token?: string) {
  const items = Array.isArray(value) ? value : [];
  return { items: items.slice(0, 50).map((item) => {
    const row = object(item) ?? {};
    const kind = safeText(row.kind ?? row.code ?? row.type, token, 80);
    const lines = Array.isArray(row.lines)
      ? row.lines.map((n) => safeInteger(n)).filter((n): n is number => n !== undefined && n >= 1).slice(0, 20)
      : undefined;
    const sceneLines = Array.isArray(row.sceneLines)
      ? row.sceneLines.slice(0, 20).flatMap((entry) => {
        const ref = object(entry);
        const scene = safeText(ref?.scene, token, 200);
        const line = safeInteger(ref?.line);
        return scene && line !== undefined && line >= 1 ? [{ scene, line }] : [];
      })
      : undefined;
    return { ...(kind ? { kind } : {}),
      ...(safeText(row.code, token, 80) ? { code: safeText(row.code, token, 80) } : {}),
      ...(safeText(row.type, token, 80) ? { type: safeText(row.type, token, 80) } : {}),
      ...(safeText(row.command, token, 80) ? { command: safeText(row.command, token, 80) } : {}),
      ...(safeText(row.file, token, 200) ? { file: safeText(row.file, token, 200) } : {}),
      ...(safeText(row.message, token) ? { message: safeText(row.message, token) } : {}),
      ...(lines && lines.length ? { lines } : {}),
      ...(sceneLines && sceneLines.length ? { sceneLines } : {}) };
  }), truncated: items.length > 50, count: items.length };
}

export function evaluateExportJob(job: Record<string, unknown>, options: {
  token?: string; artifactCheck?: ArtifactCheck; ffprobeAvailable?: boolean; outputAuthorized?: boolean;
  projectEngineFamily?: string; continuedSkippedMissing?: boolean;
} = {}) {
  const token = options.token;
  const rawState = job.state;
  if (!['queued', 'running', 'completed', 'needs_attention', 'failed', 'canceled'].includes(String(rawState))) {
    throw new Error('Invalid export job state');
  }
  const state = rawState as 'queued' | 'running' | 'completed' | 'needs_attention' | 'failed' | 'canceled';
  const settings = object(job.settings) ?? {};
  const result = object(job.result) ?? {};
  const engine = object(result.engine);
  const scan = object(job.scanReport) ?? {};
  const issues = issueList(scan.issues, token), warnings = issueList(scan.warnings, token);
  const issueCount = issues.count;
  const warningCount = Math.max(safeInteger(job.scanWarningCount) ?? 0, warnings.count);
  const knownCommands = ['setCamera', 'setLighting', 'setHandheld', 'setWind']
    .filter((command) => (warnings.items as Array<Record<string, unknown>>).some((item) =>
      [item.file, item.command, item.message].some((value) => typeof value === 'string' && value.includes(command))));
  const warningBreakdown = { customCommandCount: 0, runtimeVariableCount: 0, externalResourceCount: 0,
    nonvisualSideEffectCount: 0, otherCount: 0, knownBeifengCommands: knownCommands,
    singleWorkerMitigated: job.effectiveWorkers === 1 };
  for (const item of warnings.items) {
    const code = String(item.kind ?? item.code ?? item.type ?? '').toLowerCase();
    if (/custom.command/.test(code)) warningBreakdown.customCommandCount++;
    else if (/runtime.variable/.test(code)) warningBreakdown.runtimeVariableCount++;
    else if (/external.resource/.test(code)) warningBreakdown.externalResourceCount++;
    else if (/nonvisual.side.effect/.test(code)) warningBreakdown.nonvisualSideEffectCount++;
    else warningBreakdown.otherCount++;
  }
  warningBreakdown.otherCount += Math.max(0, warningCount - warnings.count);
  const scanGate = { status: state === 'needs_attention' ? 'failed_needs_attention' as const
    : issueCount > 0 || options.continuedSkippedMissing === true ? 'degraded_skipped_missing' as const
      : warningCount > 0 ? 'warning' as const : 'passed' as const,
    issueCount, warningCount, canContinue: scan.canContinue === true,
    ...(scan.complete === true && scan.canContinue === true && validHash(scan.digest, token)
      ? { scanDigest: validHash(scan.digest, token) } : {}),
    warningBreakdown, issues: issues.items, warnings: warnings.items,
    truncated: issues.truncated || warnings.truncated };
  const subtitleWarning = safeText(result.subtitleWarning, token);
  const subtitleApplied = result.subtitle !== undefined && result.subtitle !== null ? result.subtitle : job.subtitle;
  const subtitleGate = { status: subtitleWarning ? 'failed' as const : subtitleApplied ? 'passed' as const : 'not_applicable' as const,
    ...(subtitleWarning ? { warning: subtitleWarning } : {}) };
  const exportKind: ExportKind = ['stage', 'dialog', 'audio', 'subtitles'].includes(String(job.exportKind))
    ? job.exportKind as ExportKind : 'full';
  const requestedEngine: 'mygo' | 'webgal' | 'unknown' = settings.engine === 'mygo' ? 'mygo' : settings.engine === 'webgal' ? 'webgal' : 'unknown';
  const inferredFamily = options.projectEngineFamily ?? (object(job.externalEngine)?.engineId === 'webgal-mygo.mygo' ? 'mygo' : undefined);
  const actualEngine = engine ? {
    ...(safeText(engine.id, token, 80) ? { id: safeText(engine.id, token, 80) } : {}),
    ...(safeText(engine.version, token, 80) ? { version: safeText(engine.version, token, 80) } : {}),
    ...(safeText(engine.sourceKind, token, 80) ? { sourceKind: safeText(engine.sourceKind, token, 80) } : {}),
    ...(typeof engine.runtimeParity === 'boolean' ? { runtimeParity: engine.runtimeParity } : {}),
    ...(typeof engine.canonicalMygo === 'boolean' ? { canonicalMygo: engine.canonicalMygo } : {}),
    ...(safeText(engine.fallbackReason, token) ? { fallbackReason: safeText(engine.fallbackReason, token) } : {}),
    ...(validHash(engine.sourceHash, token) ? { sourceHash: validHash(engine.sourceHash, token) } : {}),
  } : undefined;
  const familyConflict = inferredFamily === 'mygo' && requestedEngine === 'webgal';
  const expectedOfficialBundled = requestedEngine === 'webgal'
    && inferredFamily !== 'mygo'
    && inferredFamily !== 'lovelive'
    && actualEngine?.id === 'webgal'
    && actualEngine?.version === '4.6.4'
    && actualEngine?.sourceKind === 'bundled-runtime'
    && typeof actualEngine.fallbackReason === 'string'
    && OFFICIAL_UNINSTRUMENTED_PROBE_RE.test(actualEngine.fallbackReason);
  const engineStatus = familyConflict || (actualEngine?.id && requestedEngine !== 'unknown' && actualEngine.id !== requestedEngine)
    ? 'mismatch' as const
    : requestedEngine === 'unknown' ? 'unverified' as const
      : exportKind === 'audio' || exportKind === 'subtitles' ? 'not_reported_for_kind' as const
      : state === 'completed' && !actualEngine?.id ? 'mismatch' as const
        : expectedOfficialBundled ? 'passed' as const
        : actualEngine?.fallbackReason || actualEngine?.runtimeParity === false ? 'fallback_detected' as const
          : actualEngine?.id ? 'passed' as const : 'unverified' as const;
  const engineGate = { status: engineStatus, requestedEngine,
    ...(inferredFamily ? { projectEngineFamily: inferredFamily } : {}),
    ...(actualEngine ? { actualEngine } : {}),
    ...(expectedOfficialBundled ? { note: 'Official WebGAL 4.6.4 template omits embedded export probes; WebVideo+ used its matching bundled WebGAL 4.6.4 export runtime' } : {}) };
  const serviceLayer = { state,
    ...(safeText(job.phase, token, 80) ? { phase: safeText(job.phase, token, 80) } : {}),
    ...(safeNumber(job.progress) !== undefined ? { progress: safeNumber(job.progress) } : {}),
    ...(safeText(job.message, token) ? { message: safeText(job.message, token) } : {}),
    ...(safeText(job.stageDetail, token) ? { stageDetail: safeText(job.stageDetail, token) } : {}),
    ...(safeNumber(job.stageElapsedSeconds) !== undefined ? { stageElapsedSeconds: safeNumber(job.stageElapsedSeconds) } : {}),
    ...(safeNumber(job.etaSeconds) !== undefined ? { etaSeconds: safeNumber(job.etaSeconds) } : {}),
    ...(safeInteger(job.effectiveWorkers) !== undefined ? { effectiveWorkers: safeInteger(job.effectiveWorkers) } : {}),
    ...(safeText(job.workerReductionReason, token, 100) ? { workerReductionReason: safeText(job.workerReductionReason, token, 100) } : {}),
    ...(safeInteger(job.totalParts) !== undefined ? { totalParts: safeInteger(job.totalParts) } : {}),
    ...(safeInteger(job.completedParts) !== undefined ? { completedParts: safeInteger(job.completedParts) } : {}),
    ...(safeText(job.effectiveCodec, token, 80) ? { effectiveCodec: safeText(job.effectiveCodec, token, 80) } : {}),
    ...(safeText(job.gpuRawMode, token, 80) ? { encodingMode: safeText(job.gpuRawMode, token, 80) } : {}),
    ...(safeNumber(job.durationSeconds ?? result.durationSeconds) !== undefined ? { durationSeconds: safeNumber(job.durationSeconds ?? result.durationSeconds) } : {}),
    requiresNewExport: job.requiresNewExport === true };
  const hardFailure = ['failed', 'canceled', 'needs_attention'].includes(state)
    || subtitleGate.status === 'failed' || ['failed_needs_attention', 'degraded_skipped_missing'].includes(scanGate.status)
    || ['mismatch', 'fallback_detected'].includes(engineGate.status) || options.artifactCheck === 'failed';
  const deliveryStatus: DeliveryStatus = state === 'queued' || state === 'running' ? 'in_progress'
    : hardFailure ? 'failed' : state !== 'completed' || options.artifactCheck !== 'passed'
      || options.ffprobeAvailable === false || options.outputAuthorized === false
      || engineGate.status === 'unverified' ? 'unverified'
        : scanGate.status === 'warning' ? 'completed_with_warnings' : 'passed_technical_verification';
  return { serviceLayer, qualityGates: { subtitleGate, scanGate, engineGate }, deliveryStatus,
    deliveryPassed: deliveryStatus === 'passed_technical_verification', humanReview: HUMAN_REVIEW,
    exportKind, ...(safeUuid(job.id) ? { jobId: safeUuid(job.id) } : {}),
    ...(safeText(job.projectName, token, 120) ? { projectName: safeText(job.projectName, token, 120) } : {}),
    ...(safeText(job.title, token, 200) ? { title: safeText(job.title, token, 200) } : {}) };
}

export async function readMusicProjectSummary(projectDir: string) {
  let file: string;
  try { file = await resolveToolInputPath(projectDir, 'video-project.json', { expectedType: 'file' }); }
  catch { return { present: false, valid: false, trackCount: 0, enabledTrackCount: 0 }; }
  try {
    if ((await stat(file)).size > 1024 * 1024) throw new Error('Music configuration exceeds 1 MiB');
    const data = object(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
    const tracks = data?.tracks ?? [];
    if (!data || ![undefined, 1, 2].includes(data.schemaVersion as number | undefined) || !Array.isArray(tracks) || tracks.length > 64) throw new Error('Music configuration is invalid');
    const enabled = tracks.filter((track) => object(track)?.enabled !== false);
    const ends = enabled.map((track) => {
      const row = object(track)!;
      return typeof row.startSeconds === 'number' && typeof row.durationSeconds === 'number' ? row.startSeconds + row.durationSeconds : 0;
    });
    return { present: true, valid: true, schemaVersion: data.schemaVersion === 2 ? 2 : 1, enabled: data.enabled !== false,
      trackCount: tracks.length, enabledTrackCount: enabled.length, replaceGameBgm: data.replaceGameBgm === true,
      totalMusicEndSec: Math.max(0, ...ends) };
  } catch { return { present: true, valid: false, trackCount: 0, enabledTrackCount: 0, warning: 'Music configuration is invalid or unreadable' }; }
}

export async function countUnmaterializedSharedReferences(projectDir: string, sceneText: string): Promise<number> {
  let config = '';
  try {
    const file = await resolveToolInputPath(projectDir, 'game/config.txt', { expectedType: 'file' });
    if ((await stat(file)).size <= 1024 * 1024) config = await readFile(file, 'utf8');
  } catch { /* Optional config. */ }
  const refs = [...new Set((`${sceneText}\n${config}`.match(/(?:__shared\/[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+|\/webvideo-shared\/[A-Za-z0-9_./-]+)/g) ?? []).slice(0, 200))];
  let missing = 0;
  for (const ref of refs) {
    if (ref.startsWith('/webvideo-shared/')) { missing++; continue; }
    let exists = false;
    for (const category of ['bgm', 'vocal', 'background', 'figure', 'animation', 'video', 'scene']) {
      try { await resolveToolInputPath(projectDir, `game/${category}/${ref}`, { expectedType: 'file' }); exists = true; break; }
      catch { /* Check next category. */ }
    }
    if (!exists) missing++;
  }
  return missing;
}

export type SrtCheck = { status: 'passed' | 'failed'; cueCount: number; firstCueStartSec?: number;
  lastCueEndSec?: number; malformedBlocks: number; nonMonotonicCount: number; error?: string };
function timeMs(value: string): number | undefined {
  const m = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(value);
  if (!m || Number(m[2]) >= 60 || Number(m[3]) >= 60) return undefined;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
}
export async function verifySrtFile(file: string, expectedCueCount?: number): Promise<SrtCheck> {
  const failed = (error: string): SrtCheck => ({ status: 'failed', cueCount: 0, malformedBlocks: 0, nonMonotonicCount: 0, error });
  let bytes: Buffer;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size <= 0 || info.size > 16 * 1024 * 1024) return failed('SRT file is empty, too large, or not a regular file');
    bytes = await readFile(file);
    if (!bytes.length || bytes.length > 16 * 1024 * 1024) return failed('SRT file is empty or too large');
  } catch { return failed('SRT file cannot be read'); }
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '').replace(/\r\n?|\n/g, '\n'); }
  catch { return failed('SRT file is not valid UTF-8'); }
  const blocks = content.trim().split(/\n\s*\n/);
  let cueCount = 0, malformedBlocks = 0, nonMonotonicCount = 0, firstCueStartSec: number | undefined, lastCueEndSec: number | undefined;
  let previousStart = -1, previousEnd = -1;
  for (const block of blocks) {
    const lines = block.split('\n');
    const match = /^([^\s]+)\s+-->\s+([^\s]+)$/.exec(lines[1] ?? '');
    const start = match ? timeMs(match[1]!) : undefined, end = match ? timeMs(match[2]!) : undefined;
    if (!/^\d+$/.test(lines[0] ?? '') || Number(lines[0]) !== cueCount + 1 || start === undefined || end === undefined
      || end <= start || lines.length < 3 || !lines.slice(2).join('').trim()) { malformedBlocks++; continue; }
    if (start < previousStart || start < previousEnd) nonMonotonicCount++;
    cueCount++;
    firstCueStartSec ??= start / 1000;
    lastCueEndSec = end / 1000;
    previousStart = start; previousEnd = end;
  }
  return { status: malformedBlocks || nonMonotonicCount || cueCount === 0 || expectedCueCount !== undefined && cueCount !== expectedCueCount ? 'failed' : 'passed',
    cueCount, ...(firstCueStartSec !== undefined ? { firstCueStartSec } : {}),
    ...(lastCueEndSec !== undefined ? { lastCueEndSec } : {}), malformedBlocks, nonMonotonicCount,
    ...(expectedCueCount !== undefined && cueCount !== expectedCueCount ? { error: 'SRT cue count does not match linked job' } : {}) };
}

export function canonicalSourceHash(text: string): string {
  return createHash('sha256').update(text.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n'), 'utf8').digest('hex');
}
