import { readFile, stat } from 'node:fs/promises';
import { resolveToolInputPath, sanitizeLocalHttpText, sanitizeServicePayload } from '../security/index.js';
import { ADD_NEXT_ARG_LIST, hasRuntimeVariable, type Statement } from './script-parser.js';

export type TimelineCommand = 'setAnimation' | 'setTempAnimation' | 'setTransform' | 'setCamera';
export type Keyframe = { index: number; atMs: number; properties: Record<string, unknown>; ease?: string };
export type KeyframeTimeline = {
  sourceCommand: TimelineCommand;
  sourceLine: number;
  statementId: string;
  triggerScope: 'current_beat' | 'prior_statement';
  targetKey: string;
  animationName?: string;
  animationFile?: string;
  totalDurationMs: number;
  editFile: string;
  frames: Keyframe[];
  note?: string;
};
export type KeyframeAttribution = Omit<KeyframeTimeline, 'frames' | 'editFile'> & {
  phase: 'before_start' | 'at_keyframe' | 'interpolating' | 'after_end' | 'unbounded_or_unknown';
  interpolationModel: 'exact_endpoint' | 'nominal_linear_interval_only' | 'not_applicable';
  fromKeyframe?: Keyframe;
  toKeyframe?: Keyframe;
  nominalLinearProgress?: number;
  runtimeAnimationActive: boolean;
  editTarget: { file: string; line: number; statementId: string; keyframeRange: string };
};

const TIMELINE_COMMANDS = new Set<string>(['setAnimation', 'setTempAnimation', 'setTransform', 'setCamera']);
const MAX_ANIMATION_BYTES = 1024 * 1024;
const MAX_TIMELINES = 16;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function safe(value: string): string { return sanitizeLocalHttpText(value).slice(0, 200); }
function targetFor(statement: Statement): string {
  if (statement.command === 'setCamera') {
    try {
      const body = record(JSON.parse(statement.content));
      const objects = record(body?.objects);
      const keys = objects ? Object.keys(objects).slice(0, 4).map(safe) : [];
      return keys.length ? `camera:${keys.join(',')}` : 'camera';
    } catch { return 'camera'; }
  }
  const value = statement.args.target;
  return typeof value === 'string' && value ? safe(value) : typeof value === 'number' ? String(value) : 'unspecified';
}
function frameProperties(value: Record<string, unknown>, keys?: readonly string[]): Record<string, unknown> {
  const entries = keys ? keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]] as const)
    : Object.entries(value).filter(([key]) => key !== 'duration' && key !== 'ease');
  return sanitizeServicePayload(Object.fromEntries(entries)) as Record<string, unknown>;
}
function durationOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function timedFrames(raw: unknown, camera: boolean): Keyframe[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const frames: Keyframe[] = camera ? [{ index: 0, atMs: 0, properties: {} }] : [];
  let atMs = 0;
  for (let index = 0; index < raw.length; index++) {
    const value = record(raw[index]);
    const duration = durationOf(value?.duration);
    if (!value || duration === undefined) return undefined;
    atMs += duration;
    if (!Number.isFinite(atMs)) return undefined;
    const properties = camera
      ? frameProperties(value, ['zoom', 'zoomX', 'zoomY', 'x', 'y', 'duration', 'focus', 'target', 'height', 'offsetX', 'offsetY'])
      : frameProperties(value);
    frames.push({ index: camera ? index + 1 : index, atMs, properties,
      ...(typeof value.ease === 'string' ? { ease: safe(value.ease) } : {}) });
  }
  return frames;
}

async function parseTimeline(statement: Statement, scope: KeyframeTimeline['triggerScope'], projectDir: string, scenePath: string): Promise<KeyframeTimeline> {
  const sourceCommand = statement.command as TimelineCommand;
  const statementId = `${statement.startLine}:${statement.endLine}`;
  const base: KeyframeTimeline = { sourceCommand, sourceLine: statement.startLine, statementId,
    triggerScope: scope, targetKey: targetFor(statement), totalDurationMs: 0,
    editFile: `game/scene/${scenePath}`, frames: [] };
  if (sourceCommand === 'setAnimation') {
    const name = statement.content.trim();
    if (!name || hasRuntimeVariable(name)) return { ...base, note: 'Animation name is empty or dynamic' };
    const relative = name.toLowerCase().endsWith('.json') ? name : `${name}.json`;
    const animationFile = `game/animation/${relative.replace(/\\/g, '/')}`;
    // A bad path must be rejected by the shared authorizer; only absent or malformed files degrade.
    let filePath: string;
    try { filePath = await resolveToolInputPath(projectDir, `game/animation/${relative}`, { expectedType: 'file' }); }
    catch (error) {
      if (error instanceof Error && /Path does not exist|Expected a regular file/.test(error.message)) {
        return { ...base, animationName: safe(name), animationFile,
          editFile: animationFile, note: 'Animation JSON is missing' };
      }
      throw error;
    }
    const named = { ...base, animationName: safe(name), animationFile, editFile: animationFile };
    try {
      if ((await stat(filePath)).size > MAX_ANIMATION_BYTES) return { ...named, note: 'Animation JSON exceeds 1 MiB' };
      const bytes = await readFile(filePath);
      if (bytes.length > MAX_ANIMATION_BYTES) return { ...named, note: 'Animation JSON exceeds 1 MiB' };
      const frames = timedFrames(JSON.parse(bytes.toString('utf8')), false);
      return frames ? { ...named, frames, totalDurationMs: frames.at(-1)!.atMs }
        : { ...named, note: 'Animation JSON has invalid keyframes or durations' };
    } catch { return { ...named, note: 'Animation JSON could not be parsed' }; }
  }
  if (sourceCommand === 'setTempAnimation') {
    try {
      const frames = timedFrames(JSON.parse(statement.content), false);
      return frames ? { ...base, frames, totalDurationMs: frames.at(-1)!.atMs }
        : { ...base, note: 'Inline animation has invalid keyframes or durations' };
    } catch { return { ...base, note: 'Inline animation JSON could not be parsed' }; }
  }
  if (sourceCommand === 'setTransform') {
    try {
      const properties = record(JSON.parse(statement.content));
      const duration = statement.args.duration === undefined ? 0 : durationOf(statement.args.duration);
      if (!properties || duration === undefined) return { ...base, note: 'Transform JSON or duration is invalid' };
      const frames: Keyframe[] = [{ index: 0, atMs: 0, properties: {} },
        { index: 1, atMs: duration, properties: frameProperties(properties),
          ...(typeof statement.args.ease === 'string' ? { ease: safe(statement.args.ease) } : {}) }];
      return { ...base, frames, totalDurationMs: duration };
    } catch { return { ...base, note: 'Transform JSON could not be parsed' }; }
  }
  try {
    const body = record(JSON.parse(statement.content));
    const frames = timedFrames(body?.points, true);
    return frames ? { ...base, frames, totalDurationMs: frames.at(-1)!.atMs }
      : { ...base, note: 'Camera points or durations are invalid' };
  } catch { return { ...base, note: 'Camera JSON could not be parsed' }; }
}

/** Read the contiguous auto-continued beat, then the nearest earlier declaration per untouched target. */
export async function collectTimelinesForTarget(
  statements: readonly Statement[], row: Statement, projectDir: string, scenePath: string,
): Promise<KeyframeTimeline[]> {
  const rowIndex = statements.findIndex((item) => item === row || item.startLine === row.startLine && item.endLine === row.endLine);
  if (rowIndex < 0) return [];
  let beatStart = rowIndex;
  while (beatStart > 0) {
    const previous = statements[beatStart - 1]!;
    if (previous.args.next !== true && !ADD_NEXT_ARG_LIST.has(previous.command)) break;
    beatStart--;
  }
  const chosen: Array<{ statement: Statement; scope: KeyframeTimeline['triggerScope'] }> = [];
  const touchedTargets = new Set<string>();
  for (let index = rowIndex; index >= beatStart && chosen.length < MAX_TIMELINES; index--) {
    const statement = statements[index]!;
    if (!TIMELINE_COMMANDS.has(statement.command)) continue;
    chosen.push({ statement, scope: 'current_beat' });
    touchedTargets.add(targetFor(statement));
  }
  for (let index = beatStart - 1; index >= 0 && chosen.length < MAX_TIMELINES; index--) {
    const statement = statements[index]!;
    if (!TIMELINE_COMMANDS.has(statement.command)) continue;
    const target = targetFor(statement);
    if (touchedTargets.has(target)) continue;
    touchedTargets.add(target);
    chosen.push({ statement, scope: 'prior_statement' });
  }
  chosen.sort((a, b) => a.statement.startLine - b.statement.startLine);
  return Promise.all(chosen.map(({ statement, scope }) => parseTimeline(statement, scope, projectDir, scenePath)));
}

function keyframeRange(timeline: KeyframeTimeline, from?: Keyframe, to?: Keyframe): string {
  const frames = timeline.frames;
  if (!frames.length) return 'unknown';
  const start = from ?? frames[0]!;
  const end = to ?? from ?? frames.at(-1)!;
  if (timeline.sourceCommand === 'setCamera') {
    const segment = Math.min(frames.length - 2, Math.max(0, (to ?? from ?? frames.at(-1)!).index - 1));
    return `points[${segment}] (${frames[segment]!.atMs}ms-${frames[segment + 1]!.atMs}ms)`;
  }
  if (timeline.sourceCommand === 'setTransform') return `transform[0] (${frames[0]!.atMs}ms-${frames[1]!.atMs}ms)`;
  return `keyframes[${start.index}${start.index === end.index ? '' : `..${end.index}`}] (${start.atMs}ms-${end.atMs}ms)`;
}

/** Static interval attribution only: nominal progress is not the engine's eased physical value. */
export function attributeTimelinesAtOffset(
  timelines: readonly KeyframeTimeline[], elapsedMs: number,
  activeRuntimeAnimations: readonly { key: string; targetKey?: string }[],
): KeyframeAttribution[] {
  return timelines.map((timeline) => {
    const frames = timeline.frames;
    const isFadeTransition = (key: string): boolean => /-(?:softin|softoff)$/.test(key);
    const runtimeAnimationActive = activeRuntimeAnimations.some((entry) => timeline.targetKey.startsWith('camera')
      ? entry.key.startsWith('camera') || (entry.targetKey?.startsWith('camera') ?? false)
      : !isFadeTransition(entry.key) && (entry.targetKey === timeline.targetKey || entry.key === timeline.targetKey));
    const base = { sourceCommand: timeline.sourceCommand, sourceLine: timeline.sourceLine,
      statementId: timeline.statementId, triggerScope: timeline.triggerScope, targetKey: timeline.targetKey,
      ...(timeline.animationName ? { animationName: timeline.animationName } : {}),
      ...(timeline.animationFile ? { animationFile: timeline.animationFile } : {}),
      totalDurationMs: timeline.totalDurationMs, runtimeAnimationActive,
      ...(timeline.note ? { note: timeline.note } : {}) };
    let phase: KeyframeAttribution['phase'] = 'unbounded_or_unknown';
    let interpolationModel: KeyframeAttribution['interpolationModel'] = 'not_applicable';
    let fromKeyframe: Keyframe | undefined, toKeyframe: Keyframe | undefined, nominalLinearProgress: number | undefined;
    if (frames.length && Number.isFinite(elapsedMs)) {
      if (elapsedMs < frames[0]!.atMs) { phase = 'before_start'; toKeyframe = frames[0]; }
      else if (elapsedMs > frames.at(-1)!.atMs) { phase = 'after_end'; fromKeyframe = frames.at(-1); }
      else {
        const exact = [...frames].reverse().find((frame) => frame.atMs === elapsedMs);
        if (exact) { phase = 'at_keyframe'; interpolationModel = 'exact_endpoint'; fromKeyframe = exact; }
        else {
          const toIndex = frames.findIndex((frame) => frame.atMs > elapsedMs);
          if (toIndex > 0) {
            fromKeyframe = frames[toIndex - 1]; toKeyframe = frames[toIndex];
            const span = toKeyframe!.atMs - fromKeyframe!.atMs;
            phase = 'interpolating'; interpolationModel = 'nominal_linear_interval_only';
            nominalLinearProgress = Math.round((elapsedMs - fromKeyframe!.atMs) / span * 10_000) / 10_000;
          }
        }
      }
    }
    const editTarget = { file: timeline.editFile, line: timeline.sourceLine, statementId: timeline.statementId,
      keyframeRange: keyframeRange(timeline, fromKeyframe, toKeyframe) };
    return { ...base, phase, interpolationModel, ...(fromKeyframe ? { fromKeyframe } : {}),
      ...(toKeyframe ? { toKeyframe } : {}),
      ...(nominalLinearProgress !== undefined ? { nominalLinearProgress } : {}), editTarget };
  });
}
