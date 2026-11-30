import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { resolveToolInputPath } from '../security/index.js';
import { businessError, structuredResult } from './results.js';
import { sceneProjectContext } from './project-context.js';
import type { DiscoveryOptions } from './project-discovery.js';

const MAX_SCENE_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_DEPTH = 32;
const MAX_SCAN_ENTRIES = 20_000;

export const listScenesInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  prefix: z.string().min(1).optional().describe('Optional relative directory beneath game/scene'),
  offset: z.number().int().min(0).default(0).describe('Zero-based scene offset'),
  limit: z.number().int().min(1).max(200).default(100).describe('Maximum scenes to return, from 1 to 200'),
});
export const readSceneInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  scenePath: z.string().min(1).describe('Relative .txt path beneath game/scene'),
  startLine: z.number().int().min(1).default(1).describe('One-based first line to return'),
  maxLines: z.number().int().min(1).max(2000).default(400).describe('Maximum lines to return, from 1 to 2000'),
  maxBytes: z.number().int().min(1024).max(262144).default(131072).describe('Maximum UTF-8 text bytes to return, from 1024 to 262144'),
});

const sceneSummarySchema = z.object({
  scenePath: z.string(), projectRelativePath: z.string(), sizeBytes: z.number().int(),
  isEntryCandidate: z.boolean(), modifiedAt: z.string(),
});
export const listScenesOutputSchema = z.object({
  projectId: z.string(), total: z.number().int(), offset: z.number().int(), limit: z.number().int(),
  truncated: z.boolean(), nextOffset: z.number().int().optional(), warnings: z.array(z.string()),
  scenes: z.array(sceneSummarySchema),
});
export const readSceneOutputSchema = z.object({
  projectId: z.string(), scenePath: z.string(), projectRelativePath: z.string(),
  sha256: z.string(), sizeBytes: z.number().int(), hasBom: z.boolean(),
  lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']), totalLines: z.number().int(),
  startLine: z.number().int(), endLine: z.number().int(), returnedLines: z.number().int(),
  truncated: z.boolean(), hasMore: z.boolean(), nextStartLine: z.number().int().optional(),
  canUseAsFullWriteBaseline: z.boolean(), text: z.string(),
});

function posix(value: string): string { return value.replace(/\\/g, '/'); }
function relativeScenePath(value: string): string { return path.posix.normalize(posix(value)); }
function projectRelativePath(scenePath: string): string { return `game/scene/${scenePath}`; }
function invalidHiddenPart(value: string): boolean {
  return posix(value).split('/').some((part) => part !== '.' && part !== '..' && part.startsWith('.'));
}

// The editor keeps an in-memory buffer; these tools deliberately read only the saved scene files.
export async function listScenes(input: z.output<typeof listScenesInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  const warnings: string[] = [];
  if (!context.sceneDir) {
    if (input.prefix) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
    warnings.push('game/scene directory is missing');
    return structuredResult(listScenesOutputSchema, { projectId: input.projectId, total: 0, offset: input.offset,
      limit: input.limit, truncated: false, warnings, scenes: [] });
  }
  const sceneDir = context.sceneDir;
  let startDir = sceneDir;
  let startPrefix = '';
  if (input.prefix) {
    const trimmed = input.prefix.replace(/[\\/]+$/, '');
    if (!trimmed || invalidHiddenPart(trimmed)) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
    try {
      startDir = await resolveToolInputPath(sceneDir, trimmed, { expectedType: 'directory' });
      const normalized = relativeScenePath(trimmed).replace(/\/$/, '');
      startPrefix = normalized === '.' ? '' : normalized;
    } catch { return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist or is not authorized'); }
  }
  const scenes: z.output<typeof sceneSummarySchema>[] = [];
  const visited = new Set<string>();
  let entries = 0;
  const walk = async (dir: string, relative: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) throw new Error('SCENE_SCAN_LIMIT');
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (visited.has(key)) return;
    visited.add(key);
    const children = await readdir(dir, { withFileTypes: true });
    for (const child of children) {
      if (++entries > MAX_SCAN_ENTRIES) throw new Error('SCENE_SCAN_LIMIT');
      if (child.name.startsWith('.')) continue;
      const scenePath = relative ? `${relative}/${child.name}` : child.name;
      try {
        const actual = await resolveToolInputPath(sceneDir, scenePath);
        const info = await stat(actual);
        if (info.isDirectory()) await walk(actual, scenePath, depth + 1);
        else if (info.isFile() && path.extname(child.name).toLowerCase() === '.txt') {
          scenes.push({ scenePath, projectRelativePath: projectRelativePath(scenePath), sizeBytes: info.size,
            isEntryCandidate: scenePath.toLowerCase() === 'start.txt', modifiedAt: info.mtime.toISOString() });
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'SCENE_SCAN_LIMIT') throw error;
        // Invalid, inaccessible, or boundary-crossing entries do not become scene results.
      }
    }
  };
  try { await walk(startDir, startPrefix, 0); }
  catch (error) {
    return error instanceof Error && error.message === 'SCENE_SCAN_LIMIT'
      ? businessError('SCENE_SCAN_LIMIT', 'Scene traversal exceeds its depth or entry limit')
      : businessError('SCENE_UNREADABLE', 'Scene directory cannot be read');
  }
  scenes.sort((a, b) => a.scenePath < b.scenePath ? -1 : a.scenePath > b.scenePath ? 1 : 0);
  const total = scenes.length;
  const selected = scenes.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + selected.length;
  return structuredResult(listScenesOutputSchema, { projectId: input.projectId, total, offset: input.offset,
    limit: input.limit, truncated: nextOffset < total, ...(nextOffset < total ? { nextOffset } : {}), warnings, scenes: selected });
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function lineEnding(text: string): 'crlf' | 'lf' | 'mixed' | 'none' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  if (!crlf && !lf && !cr) return 'none';
  if (crlf && !lf && !cr) return 'crlf';
  if (lf && !crlf && !cr) return 'lf';
  return 'mixed';
}

export async function readSavedSceneFile(sceneDir: string, scenePath: string) {
  if (path.posix.extname(posix(scenePath)).toLowerCase() !== '.txt') throw new Error('INVALID_SCENE_PATH');
  let file: string;
  try { file = await resolveToolInputPath(sceneDir, scenePath, { expectedType: 'file' }); }
  catch { throw new Error('SCENE_NOT_FOUND'); }
  let raw: Buffer;
  try {
    const info = await stat(file);
    if (info.size > MAX_SCENE_BYTES) throw new Error('FILE_TOO_LARGE');
    raw = await readFile(file);
    if (raw.length > MAX_SCENE_BYTES) throw new Error('FILE_TOO_LARGE');
  } catch (error) { if ((error as Error).message === 'FILE_TOO_LARGE') throw error; throw new Error('SCENE_UNREADABLE'); }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const fullText = raw.subarray(hasBom ? 3 : 0).toString('utf8');
  return { fullText, sha256, hasBom, lineEnding: lineEnding(fullText), sizeBytes: raw.length, lines: splitLines(fullText),
    scenePath: relativeScenePath(scenePath), projectRelativePath: projectRelativePath(relativeScenePath(scenePath)) };
}

function utf8Prefix(text: string, budget: number): string {
  let used = 0;
  let result = '';
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (used + bytes > budget) break;
    result += character;
    used += bytes;
  }
  return result;
}

export async function readScene(input: z.output<typeof readSceneInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); }
  catch (error) { const code = (error as Error).message; return businessError(code, code === 'INVALID_SCENE_PATH' ? 'Scene path must name a .txt file' : code === 'FILE_TOO_LARGE' ? 'Scene file exceeds the 8 MiB read limit' : code === 'SCENE_UNREADABLE' ? 'Scene file cannot be read' : 'Scene does not exist or is not authorized'); }
  const { lines, sha256, hasBom, lineEnding: ending } = saved;
  const totalLines = lines.length;
  const first = input.startLine - 1;
  let text = '';
  let returnedLines = 0;
  let partialLine = false;
  let bytes = 0;
  for (let index = first; index < Math.min(totalLines, first + input.maxLines); index++) {
    const line = lines[index];
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (bytes + lineBytes > input.maxBytes) {
      if (returnedLines === 0) {
        text = utf8Prefix(line, input.maxBytes);
        returnedLines = 1;
        partialLine = true;
      }
      break;
    }
    text += line;
    bytes += lineBytes;
    returnedLines++;
  }
  const endLine = returnedLines ? input.startLine + returnedLines - 1 : 0;
  const truncated = partialLine || (totalLines > 0 && (input.startLine > 1 || endLine < totalLines));
  const hasMore = partialLine || (endLine > 0 && endLine < totalLines);
  return structuredResult(readSceneOutputSchema, {
    projectId: input.projectId, scenePath: saved.scenePath,
    projectRelativePath: saved.projectRelativePath, sha256, sizeBytes: saved.sizeBytes,
    hasBom, lineEnding: ending, totalLines, startLine: input.startLine, endLine, returnedLines,
    truncated, hasMore, ...(!partialLine && endLine < totalLines && endLine > 0 ? { nextStartLine: endLine + 1 } : {}),
    canUseAsFullWriteBaseline: !truncated, text,
  });
}
