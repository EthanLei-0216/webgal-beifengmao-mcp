import * as z from 'zod/v4';
import { sanitizeLocalHttpText } from '../security/local-http.js';

export const EDITOR_PREVIEW_SUBPROTOCOL = 'webgal-editor-preview-sync.v1';

export type PreviewEnvelope =
  | { kind: 'request' | 'response'; type: string; requestId: string; payload: unknown }
  | { kind: 'error'; type: string; requestId: string; error: { code: string; message?: string } }
  | { kind: 'event'; type: string; payload: unknown };

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const short = (value: unknown, max = 400): string | undefined =>
  typeof value === 'string' && value.trim() ? sanitizeLocalHttpText(value.trim()).slice(0, max) : undefined;
const finite = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export function requestEnvelope(type: string, requestId: string, payload: unknown): PreviewEnvelope {
  return { kind: 'request', type, requestId, payload };
}
export function responseEnvelope(type: string, requestId: string, payload: unknown): PreviewEnvelope {
  return { kind: 'response', type, requestId, payload };
}

export function parsePreviewEnvelope(raw: string): PreviewEnvelope | undefined {
  let parsed: Record<string, unknown> | undefined;
  try { parsed = object(JSON.parse(raw)); } catch { return undefined; }
  if (!parsed || typeof parsed.type !== 'string' || !/^[a-z][a-z0-9.-]{0,100}$/.test(parsed.type)) return undefined;
  if (parsed.kind === 'event' && parsed.payload !== undefined) return { kind: 'event', type: parsed.type, payload: parsed.payload };
  if (typeof parsed.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(parsed.requestId)) return undefined;
  if ((parsed.kind === 'request' || parsed.kind === 'response') && parsed.payload !== undefined) {
    return { kind: parsed.kind, type: parsed.type, requestId: parsed.requestId, payload: parsed.payload };
  }
  if (parsed.kind === 'error') {
    const error = object(parsed.error);
    if (!error || typeof error.code !== 'string') return undefined;
    return { kind: 'error', type: parsed.type, requestId: parsed.requestId,
      error: { code: short(error.code, 80) ?? 'PREVIEW_ERROR', ...(short(error.message) ? { message: short(error.message) } : {}) } };
  }
  return undefined;
}

const figureSchema = z.object({
  key: z.string(),
  name: z.string().optional(),
  basePosition: z.union([z.string(), z.object({ x: z.number(), y: z.number() })]).optional(),
});
const transformSchema = z.object({
  position: z.object({ x: z.number(), y: z.number() }).optional(),
  scale: z.object({ x: z.number(), y: z.number() }).optional(),
  alpha: z.number().optional(), rotation: z.number().optional(), blur: z.number().optional(),
});
export const committedStageSchema = z.object({
  sceneName: z.string().optional(), sentenceId: z.number().int().optional(),
  bgName: z.string().optional(), showName: z.string().optional(), showText: z.string().optional(),
  bgmSrc: z.string().optional(), vocalSrc: z.string().optional(),
  enableFilm: z.boolean().optional(), isDisableTextbox: z.boolean().optional(),
  figures: z.array(figureSchema),
  effects: z.array(z.object({ target: z.string().optional(), transform: transformSchema.optional() })),
  live2dMotions: z.array(z.object({ target: z.string().optional(), motion: z.string().optional() })),
  live2dExpressions: z.array(z.object({ target: z.string().optional(), expression: z.string().optional() })),
  performCount: z.number().int(),
});
export type CommittedStage = z.output<typeof committedStageSchema>;

function vector(raw: unknown): { x: number; y: number } | undefined {
  const item = object(raw);
  const x = finite(item?.x), y = finite(item?.y);
  return x !== undefined && y !== undefined ? { x, y } : undefined;
}
function transform(raw: unknown): z.output<typeof transformSchema> | undefined {
  const item = object(raw);
  if (!item) return undefined;
  const result = { ...(vector(item.position) ? { position: vector(item.position) } : {}),
    ...(vector(item.scale) ? { scale: vector(item.scale) } : {}),
    ...(finite(item.alpha) !== undefined ? { alpha: finite(item.alpha) } : {}),
    ...(finite(item.rotation) !== undefined ? { rotation: finite(item.rotation) } : {}),
    ...(finite(item.blur) !== undefined ? { blur: finite(item.blur) } : {}) };
  return Object.keys(result).length ? result : undefined;
}

/** Compact the committed Redux stage state without reflecting disk paths or service metadata. */
export function summarizeStageSnapshot(rawSnapshot: unknown): CommittedStage {
  const snapshot = object(rawSnapshot) ?? {};
  const stage = object(snapshot.stageState) ?? {};
  const slots = ['figName', 'figNameLeft', 'figNameRight', 'figNameLeft13', 'figNameRight13', 'figNameLeft14', 'figNameRight14'];
  const figures: CommittedStage['figures'] = [];
  for (const key of slots) {
    const name = short(stage[key], 200);
    if (name) figures.push({ key, name });
  }
  for (const [index, raw] of (Array.isArray(stage.freeFigure) ? stage.freeFigure : []).slice(0, 40).entries()) {
    const item = object(raw);
    if (!item) continue;
    const basePosition = vector(item.basePosition) ?? short(item.basePosition, 60);
    figures.push({ key: short(item.key, 100) ?? `freeFigure[${index}]`,
      ...(short(item.name ?? item.figName, 200) ? { name: short(item.name ?? item.figName, 200) } : {}),
      ...(basePosition !== undefined ? { basePosition } : {}) });
  }
  const effects = (Array.isArray(stage.effects) ? stage.effects : []).slice(0, 60).map((raw) => {
    const item = object(raw) ?? {};
    return { ...(short(item.target, 100) ? { target: short(item.target, 100) } : {}),
      ...(transform(item.transform) ? { transform: transform(item.transform) } : {}) };
  });
  const rawMotions = Array.isArray(stage.live2dMotion) ? stage.live2dMotion
    : Array.isArray(stage.live2dMotions) ? stage.live2dMotions : [];
  const motions = rawMotions.slice(0, 40).map((raw) => {
    const item = object(raw) ?? {};
    return { ...(short(item.target, 100) ? { target: short(item.target, 100) } : {}),
      ...(short(item.motion, 100) ? { motion: short(item.motion, 100) } : {}) };
  });
  const rawExpressions = Array.isArray(stage.live2dExpression) ? stage.live2dExpression
    : Array.isArray(stage.live2dExpressions) ? stage.live2dExpressions : [];
  const expressions = rawExpressions.slice(0, 40).map((raw) => {
    const item = object(raw) ?? {};
    return { ...(short(item.target, 100) ? { target: short(item.target, 100) } : {}),
      ...(short(item.expression, 100) ? { expression: short(item.expression, 100) } : {}) };
  });
  const bgmSrc = short(stage.bgmSrc, 200) ?? short(object(stage.bgm)?.src, 200);
  const vocalSrc = short(stage.vocalSrc, 200) ?? short(stage.playVocal, 200)
    ?? short(stage.vocal, 200) ?? short(object(stage.vocal)?.src, 200);
  const enableFilm = typeof stage.enableFilm === 'boolean' ? stage.enableFilm
    : typeof stage.enableFilm === 'string'
      ? stage.enableFilm.trim().length > 0 && !/^(none|false)$/i.test(stage.enableFilm.trim())
      : undefined;
  return committedStageSchema.parse({
    ...(short(snapshot.sceneName, 200) ? { sceneName: short(snapshot.sceneName, 200) } : {}),
    ...(finite(snapshot.sentenceId) !== undefined ? { sentenceId: finite(snapshot.sentenceId) } : {}),
    ...Object.fromEntries(['bgName', 'showName', 'showText'].flatMap((key) =>
      short(stage[key], key === 'showText' ? 400 : 200) ? [[key, short(stage[key], key === 'showText' ? 400 : 200)]] : [])),
    ...(bgmSrc ? { bgmSrc } : {}),
    ...(vocalSrc ? { vocalSrc } : {}),
    ...(enableFilm !== undefined ? { enableFilm } : {}),
    ...(typeof stage.isDisableTextbox === 'boolean' ? { isDisableTextbox: stage.isDisableTextbox } : {}),
    figures, effects, live2dMotions: motions, live2dExpressions: expressions,
    performCount: Array.isArray(stage.PerformList) ? stage.PerformList.length : 0,
  });
}
