import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import { resolveToolInputPath } from '../security/index.js';
import { analyzeChooseStatement, parseWebgalScript } from '../webgal/script-parser.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';
import { readSavedSceneFile } from './scene-reading.js';

const EXPECTED_ANALYSIS_VERSION = 3;
const MAX_AUTHORING_BYTES = 4 * 1024 * 1024;
const engineFamily = z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']);

export const readCachedTimingInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  scenePath: z.string().min(1).describe('Saved .txt path relative to game/scene'),
  includeStaticEstimate: z.boolean().default(true).describe('Include heuristic static duration estimate alongside cache status'),
  charsPerSecond: z.number().min(1).max(50).default(8).describe('Reading speed in characters per second used by staticEstimate'),
  startLine: z.number().int().min(1).optional().describe('Optional 1-based start line filter for lineTimings'),
  endLine: z.number().int().min(1).optional().describe('Optional 1-based end line filter for lineTimings'),
  offset: z.number().int().min(0).default(0).describe('Zero-based offset for paginated lineTimings'),
  limit: z.number().int().min(1).max(200).default(100).describe('Maximum lineTimings entries to return, from 1 to 200'),
});

const cached = z.object({
  analysisVersion: z.number().optional(),
  createdAt: z.string().optional(),
  settingsVerified: z.literal(false),
  cachedSettings: z.object({
    textSpeed: z.number().optional(),
    autoSpeed: z.number().optional(),
    mode: z.string().optional(),
  }).optional(),
  storyDurationSeconds: z.number().optional(),
  storyGlobal: z.boolean().optional(),
  sceneStartSeconds: z.number().optional(),
  sceneEndSeconds: z.number().optional(),
  sceneDurationSeconds: z.number().optional(),
});

export const readCachedTimingOutputSchema = z.object({
  projectId: z.string(),
  scenePath: z.string(),
  projectRelativePath: z.string(),
  sha256: z.string(),
  totalLines: z.number().int(),
  statementCount: z.number().int(),
  cacheStatus: z.enum(['fresh_match', 'stale_script_changed', 'missing_cache', 'invalid_cache']),
  cachedTiming: cached.optional(),
  lineTimingsTotal: z.number().int(),
  offset: z.number().int(),
  limit: z.number().int(),
  truncated: z.boolean(),
  nextOffset: z.number().int().optional(),
  lineTimings: z.array(z.object({
    statementId: z.string(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    startMs: z.number().optional(),
    durationMs: z.number().optional(),
  })),
  staticEstimate: z.object({
    isHeuristicEstimate: z.literal(true),
    charsPerSecond: z.number(),
    dialogueCount: z.number().int(),
    waitCount: z.number().int(),
    singleLineHintCount: z.number().int(),
    estimatedDurationSeconds: z.number(),
    note: z.string(),
  }).optional(),
  warnings: z.array(z.string()),
  analysisScope: z.object({
    sourceMode: z.literal('saved_scene'),
    runtimeVerified: z.literal(false),
    engineFamily,
    parserProfile: z.literal('webgal_4.6.4_beifeng_1.1'),
    limitations: z.array(z.string()),
  }),
});

type PlainObject = Record<string, unknown>;
type CacheStatus = 'fresh_match' | 'stale_script_changed' | 'missing_cache' | 'invalid_cache';
type TimingCandidate = {
  record: PlainObject;
  timing?: PlainObject;
  storyTimeline?: PlainObject;
  sceneEntry?: PlainObject;
  isMultiScene: boolean;
  sourceKind: 'storyTiming' | 'timings';
};

const object = (value: unknown): PlainObject | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as PlainObject : undefined);
const finite = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const safeString = (value: unknown): string | undefined => (typeof value === 'string' && !/[A-Za-z]:[\\/]|\\\\/.test(value) ? value : undefined);
const normSceneKey = (value: string): string => value.trim().replace(/\\/g, '/').replace(/^(?:\.\/)?(?:game\/scene\/)?/i, '').toLowerCase();

// Internal-only WebVideo+ FNV-1a 32-bit fingerprint ("<hex>:<length>"); never exposed in MCP outputs.
function computeWebVideoFingerprint(lfText: string): string {
  let value = 2166136261;
  for (let i = 0; i < lfText.length; i++) value = Math.imul(value ^ lfText.charCodeAt(i), 16777619);
  return `${(value >>> 0).toString(16)}:${lfText.length}`;
}

function staticEstimate(parsed: ReturnType<typeof parseWebgalScript>, charsPerSecond: number) {
  let dialogueCount = 0;
  let waitCount = 0;
  let singleLineHintCount = 0;
  let chars = 0;
  let waitSeconds = 0;
  let hintSeconds = 0;
  for (const s of parsed.statements) {
    if (s.command === 'say' && s.content) {
      dialogueCount++;
      chars += [...s.content].length;
    }
    if (s.command === 'wait' && s.content !== '') {
      const waitMs = Number(s.content);
      if (Number.isFinite(waitMs) && waitMs >= 0) {
        waitCount++;
        waitSeconds += waitMs / 1000;
      }
    }
    if (s.args.wvpHint !== undefined || (s.command === 'choose' && analyzeChooseStatement(s).isSingleLineHint)) {
      singleLineHintCount++;
      const rawHint = typeof s.args.wvpHint === 'number'
        ? s.args.wvpHint
        : typeof s.args.wvpHint === 'string' && s.args.wvpHint !== '' ? Number(s.args.wvpHint) : Number.NaN;
      const hintMs = Number.isFinite(rawHint) ? Math.min(60_000, Math.max(100, rawHint)) : 1800;
      hintSeconds += hintMs / 1000;
    }
  }
  return {
    isHeuristicEstimate: true as const,
    charsPerSecond,
    dialogueCount,
    waitCount,
    singleLineHintCount,
    estimatedDurationSeconds: Math.round((chars / charsPerSecond + waitSeconds + hintSeconds) * 1000) / 1000,
    note: 'Static text length, wait, and single-line hint estimate only; audio duration, text speed settings, and runtime pauses are unverified',
  };
}

function extractCandidate(record: PlainObject, targetKey: string, sourceKind: 'storyTiming' | 'timings'): TimingCandidate | undefined {
  const timing = object(record.timing);
  const storyTimeline = object(timing?.storyTimeline);
  const scenes = Array.isArray(storyTimeline?.scenes)
    ? storyTimeline.scenes.map(object).filter((entry): entry is PlainObject => !!entry)
    : [];
  const sceneEntry = scenes.find((entry) => typeof entry.scene === 'string' && normSceneKey(entry.scene) === targetKey);
  if (sceneEntry) return { record, timing, storyTimeline, sceneEntry, isMultiScene: scenes.length > 1, sourceKind };
  if (sourceKind === 'timings') return { record, timing, storyTimeline, isMultiScene: scenes.length > 1, sourceKind };
  if (scenes.length > 0) return undefined;
  const current = typeof storyTimeline?.currentScene === 'string' ? normSceneKey(storyTimeline.currentScene) : undefined;
  const root = typeof storyTimeline?.rootScene === 'string' ? normSceneKey(storyTimeline.rootScene) : undefined;
  if (current === targetKey || root === targetKey) return { record, timing, storyTimeline, isMultiScene: false, sourceKind };
  return undefined;
}

function evaluateCandidate(candidate: TimingCandidate, fnv: string, normalizedSha: string): 'fresh_match' | 'stale_script_changed' | 'invalid_cache' {
  const checks: boolean[] = [];
  if (candidate.sceneEntry) {
    if (typeof candidate.sceneEntry.fingerprint === 'string') checks.push(candidate.sceneEntry.fingerprint.toLowerCase() === fnv);
    if (typeof candidate.sceneEntry.hash === 'string') checks.push(candidate.sceneEntry.hash.toLowerCase() === normalizedSha);
  }
  if (!checks.length && !candidate.isMultiScene) {
    if (typeof candidate.record.fingerprint === 'string') checks.push(candidate.record.fingerprint.toLowerCase() === fnv);
    if (typeof candidate.record.sourceHash === 'string') checks.push(candidate.record.sourceHash.toLowerCase() === normalizedSha);
  }
  if (!checks.length) return 'invalid_cache';
  return checks.every(Boolean) ? 'fresh_match' : 'stale_script_changed';
}

function mapLineTimings(
  parsed: ReturnType<typeof parseWebgalScript>,
  rawLineTimes: unknown[],
  scopeEndMs: number | undefined,
): z.output<typeof readCachedTimingOutputSchema>['lineTimings'] {
  const nextIndex: Array<number | undefined> = new Array(rawLineTimes.length + 1).fill(undefined);
  let latestFinite: number | undefined;
  for (let i = rawLineTimes.length - 1; i >= 0; i--) {
    const value = rawLineTimes[i];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) latestFinite = i;
    nextIndex[i] = latestFinite;
  }
  return parsed.statements.flatMap((statement) => {
    const startIdx = statement.startLine - 1;
    if (startIdx < 0 || startIdx >= rawLineTimes.length) return [];
    const matchedIdx = nextIndex[startIdx];
    if (matchedIdx === undefined || matchedIdx >= statement.endLine) return [];
    const startRaw = rawLineTimes[matchedIdx] as number;
    const nextAfterIdx = statement.endLine < nextIndex.length ? nextIndex[statement.endLine] : undefined;
    const endRaw = nextAfterIdx !== undefined ? (rawLineTimes[nextAfterIdx] as number) : scopeEndMs;
    const durationMs = endRaw !== undefined ? Math.max(0, Math.round(endRaw - startRaw)) : undefined;
    return [{
      statementId: `${statement.startLine}:${statement.endLine}`,
      startLine: statement.startLine,
      endLine: statement.endLine,
      startMs: Math.round(startRaw),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }];
  });
}

export async function readCachedTiming(input: z.output<typeof readCachedTimingInputSchema>, options: DiscoveryOptions = {}) {
  if (input.startLine && input.endLine && input.endLine < input.startLine) {
    return businessError('INVALID_ARGUMENTS', 'endLine must be at least startLine');
  }
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory is missing');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
  catch (error) {
    const code = (error as Error).message;
    return businessError(['INVALID_SCENE_PATH', 'SCENE_NOT_FOUND', 'FILE_TOO_LARGE'].includes(code) ? code : 'SCENE_UNREADABLE', 'Saved scene cannot be read safely');
  }
  const family = (await detectProjectEngine(context.projectDir)).family;
  const parsed = parseWebgalScript(saved.fullText);
  const warnings: string[] = [];
  let cacheStatus: CacheStatus = 'missing_cache';
  let cachedTiming: z.output<typeof cached> | undefined;
  let lineTimings: z.output<typeof readCachedTimingOutputSchema>['lineTimings'] = [];

  let authoringFile: string | undefined;
  try {
    authoringFile = await resolveToolInputPath(context.projectDir, '.webvideo-plus/authoring.json', { expectedType: 'file' });
  } catch (error) {
    if (!/does not exist/i.test(String(error))) {
      cacheStatus = 'invalid_cache';
      warnings.push('Saved timing cache is invalid or unreadable');
    } else {
      warnings.push('No saved timing cache is available');
    }
  }

  if (authoringFile) {
    try {
      const info = await stat(authoringFile);
      if (info.size > MAX_AUTHORING_BYTES) throw new Error('Invalid cache');
      const raw = await readFile(authoringFile);
      if (raw.length > MAX_AUTHORING_BYTES) throw new Error('Invalid cache');
      const data = object(JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')));
      if (!data) throw new Error('Invalid cache');

      const targetKey = normSceneKey(saved.scenePath);
      const normalized = saved.fullText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const normalizedSha = createHash('sha256').update(normalized, 'utf8').digest('hex');
      const fnv = computeWebVideoFingerprint(normalized);

      const evaluated: Array<{ candidate: TimingCandidate; status: 'fresh_match' | 'stale_script_changed' | 'invalid_cache' }> = [];
      let sawCorruptSource = false;

      if (data.storyTiming !== undefined && data.storyTiming !== null) {
        const storyRecord = object(data.storyTiming);
        if (!storyRecord) sawCorruptSource = true;
        else {
          const candidate = extractCandidate(storyRecord, targetKey, 'storyTiming');
          if (candidate) evaluated.push({ candidate, status: evaluateCandidate(candidate, fnv, normalizedSha) });
        }
      }

      if (data.timings !== undefined && data.timings !== null) {
        const timingsMap = object(data.timings);
        if (!timingsMap) sawCorruptSource = true;
        else {
          for (const [key, value] of Object.entries(timingsMap)) {
            if (normSceneKey(key) !== targetKey) continue;
            const timingRecord = object(value);
            if (!timingRecord) sawCorruptSource = true;
            else {
              const candidate = extractCandidate(timingRecord, targetKey, 'timings');
              if (candidate) evaluated.push({ candidate, status: evaluateCandidate(candidate, fnv, normalizedSha) });
            }
          }
        }
      }

      if (!evaluated.length) {
        cacheStatus = sawCorruptSource ? 'invalid_cache' : 'missing_cache';
        warnings.push(cacheStatus === 'missing_cache' ? 'No saved timing cache is available for this scene' : 'Saved timing cache is invalid or unreadable');
      } else {
        const rank = { fresh_match: 3, stale_script_changed: 2, invalid_cache: 1 };
        evaluated.sort((a, b) => rank[b.status] - rank[a.status] || (a.candidate.sourceKind === b.candidate.sourceKind ? 0 : a.candidate.sourceKind === 'storyTiming' ? -1 : 1));
        const chosen = evaluated[0]!;
        cacheStatus = chosen.status;
        if (cacheStatus === 'invalid_cache') {
          warnings.push('Saved timing cache is missing integrity tokens or has an unsupported structure');
        } else {
          const { record, timing, storyTimeline, sceneEntry, isMultiScene } = chosen.candidate;
          const settings = object(record.settings);
          const cachedSettings = settings ? {
            ...(finite(settings.textSpeed) !== undefined ? { textSpeed: finite(settings.textSpeed) } : {}),
            ...(finite(settings.autoSpeed) !== undefined ? { autoSpeed: finite(settings.autoSpeed) } : {}),
            ...(safeString(settings.mode) ? { mode: safeString(settings.mode) } : {}),
          } : undefined;
          const analysisVersion = finite(record.analysisVersion);
          const storyDurationSeconds = finite(storyTimeline?.durationSeconds) ?? finite(timing?.durationSeconds);
          const sceneStartSeconds = finite(sceneEntry?.startSeconds);
          const sceneEndSeconds = finite(sceneEntry?.endSeconds);
          const sceneDurationSeconds = finite(sceneEntry?.durationSeconds) ?? (!storyTimeline ? finite(timing?.durationSeconds) : undefined);

          cachedTiming = {
            ...(analysisVersion !== undefined ? { analysisVersion } : {}),
            ...(safeString(record.createdAt) ? { createdAt: safeString(record.createdAt) } : {}),
            settingsVerified: false,
            ...(cachedSettings && Object.keys(cachedSettings).length ? { cachedSettings } : {}),
            ...(storyDurationSeconds !== undefined ? { storyDurationSeconds } : {}),
            ...(typeof storyTimeline?.global === 'boolean' ? { storyGlobal: storyTimeline.global } : {}),
            ...(sceneStartSeconds !== undefined ? { sceneStartSeconds } : {}),
            ...(sceneEndSeconds !== undefined ? { sceneEndSeconds } : {}),
            ...(sceneDurationSeconds !== undefined ? { sceneDurationSeconds } : {}),
          };

          const rawLineTimes = Array.isArray(sceneEntry?.lineTimes)
            ? sceneEntry.lineTimes
            : !isMultiScene && Array.isArray(timing?.lineTimes) ? timing.lineTimes : [];
          const scopeEndSeconds = sceneEndSeconds
            ?? (sceneStartSeconds !== undefined && sceneDurationSeconds !== undefined ? sceneStartSeconds + sceneDurationSeconds : undefined)
            ?? (!isMultiScene ? storyDurationSeconds : undefined);
          lineTimings = mapLineTimings(parsed, rawLineTimes, scopeEndSeconds !== undefined ? scopeEndSeconds * 1000 : undefined);

          if (analysisVersion !== undefined && analysisVersion !== EXPECTED_ANALYSIS_VERSION) {
            warnings.push(`Cached timing uses analysisVersion ${analysisVersion} instead of expected version ${EXPECTED_ANALYSIS_VERSION}`);
          }
          if (cacheStatus === 'stale_script_changed') {
            warnings.push('Cached timing belongs to a different saved script');
          }
        }
      }
    } catch {
      cacheStatus = 'invalid_cache';
      warnings.push('Saved timing cache is invalid or unreadable');
    }
  }

  const filtered = lineTimings.filter((row) => (input.startLine === undefined || row.endLine >= input.startLine) && (input.endLine === undefined || row.startLine <= input.endLine));
  const page = filtered.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + page.length;
  return structuredResult(readCachedTimingOutputSchema, {
    projectId: input.projectId,
    scenePath: saved.scenePath,
    projectRelativePath: saved.projectRelativePath,
    sha256: saved.sha256,
    totalLines: parsed.totalLines,
    statementCount: parsed.statements.length,
    cacheStatus,
    ...(cachedTiming ? { cachedTiming } : {}),
    lineTimingsTotal: filtered.length,
    offset: input.offset,
    limit: input.limit,
    truncated: nextOffset < filtered.length,
    ...(nextOffset < filtered.length ? { nextOffset } : {}),
    lineTimings: page,
    ...(input.includeStaticEstimate ? { staticEstimate: staticEstimate(parsed, input.charsPerSecond) } : {}),
    warnings,
    analysisScope: {
      sourceMode: 'saved_scene',
      runtimeVerified: false,
      engineFamily: family,
      parserProfile: 'webgal_4.6.4_beifeng_1.1',
      limitations: [
        'Cached values are read from disk and settings are not verified against the running editor',
        'Static estimate excludes audio duration and runtime behavior',
      ],
    },
  });
}
