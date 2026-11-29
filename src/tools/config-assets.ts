import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { resolveToolInputPath } from '../security/index.js';
import { sceneProjectContext } from './project-context.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { businessError, structuredResult } from './results.js';

const MAX_CONFIG_BYTES = 1024 * 1024;
const DEFAULT_SCAN_DEPTH = 16;
const DEFAULT_SCAN_ENTRIES = 5000;
const categories = ['background', 'figure', 'bgm', 'vocal', 'video', 'tex', 'animation', 'template'] as const;

export const readConfigInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  includeRaw: z.boolean().default(true).describe('Include the complete saved config text, including comments and formatting'),
});
export const listAssetsInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  category: z.enum(categories).describe('Asset directory beneath game; scene is listed with list_scenes'),
  prefix: z.string().min(1).optional().describe('Optional relative subdirectory beneath the asset category'),
  recursive: z.boolean().default(false).describe('Descend into subdirectories; defaults to one directory level'),
  query: z.string().min(1).optional().describe('Case-insensitive substring of the category-relative asset path'),
  extensions: z.array(z.string().regex(/^\.?[A-Za-z0-9]+$/)).max(20).optional().describe('File extensions to include, with or without leading dots; directories are omitted'),
  offset: z.number().int().min(0).default(0).describe('Zero-based offset into sorted matching entries'),
  limit: z.number().int().min(1).max(200).default(100).describe('Maximum entries to return, from 1 to 200'),
});

const configEntrySchema = z.object({ line: z.number().int(), key: z.string(), value: z.string() });
const unparsedLineSchema = z.object({ line: z.number().int(), text: z.string() });
export const readConfigOutputSchema = z.object({
  projectId: z.string(), projectRelativePath: z.string(), sha256: z.string(), sizeBytes: z.number().int(),
  hasBom: z.boolean(), lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']), totalLines: z.number().int(),
  commentLineCount: z.number().int(), entries: z.array(configEntrySchema), values: z.record(z.string(), z.string()),
  unparsedLines: z.array(unparsedLineSchema), warnings: z.array(z.string()), rawText: z.string().optional(),
});
const assetEntrySchema = z.object({
  assetPath: z.string(), projectRelativePath: z.string(), kind: z.enum(['directory', 'file']),
  sizeBytes: z.number().int().optional(), extension: z.string().optional(), modifiedAt: z.string(),
});
export const listAssetsOutputSchema = z.object({
  projectId: z.string(), category: z.enum(categories), prefix: z.string(), recursive: z.boolean(),
  total: z.number().int(), directoryCount: z.number().int(), fileCount: z.number().int(),
  offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(),
  scanTruncated: z.boolean(), nextOffset: z.number().int().optional(), warnings: z.array(z.string()),
  entries: z.array(assetEntrySchema),
});

function linesOf(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (/(?:\r\n|\r|\n)$/.test(text)) lines.pop();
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

// A04 has an editor API tied to its running session. Reading saved config text needs no editor state.
export async function readConfig(input: z.output<typeof readConfigInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  let file: string;
  try { file = await resolveToolInputPath(context.projectDir, 'game/config.txt', { expectedType: 'file' }); }
  catch { return businessError('CONFIG_NOT_FOUND', 'game/config.txt does not exist or is not authorized'); }
  let raw: Buffer;
  try {
    const info = await stat(file);
    if (info.size > MAX_CONFIG_BYTES) return businessError('FILE_TOO_LARGE', 'Config file exceeds the 1 MiB read limit');
    raw = await readFile(file);
    if (raw.length > MAX_CONFIG_BYTES) return businessError('FILE_TOO_LARGE', 'Config file exceeds the 1 MiB read limit');
  } catch { return businessError('CONFIG_UNREADABLE', 'game/config.txt cannot be read'); }

  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const rawText = raw.toString('utf8');
  const parsedText = hasBom ? rawText.slice(1) : rawText;
  const lines = linesOf(parsedText);
  const entries: z.output<typeof configEntrySchema>[] = [];
  const unparsedLines: z.output<typeof unparsedLineSchema>[] = [];
  const warnings: string[] = [];
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  let commentLineCount = 0;
  for (const [index, text] of lines.entries()) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(';')) { commentLineCount++; continue; }
    const match = text.match(/^\s*([^:;]+?)\s*:\s*(.*?)\s*;.*$/);
    const key = match?.[1]?.trim();
    if (!match || !key) {
      unparsedLines.push({ line: index + 1, text });
      warnings.push(`Line ${index + 1} could not be parsed`);
      continue;
    }
    const value = match[2]!.trim();
    if (Object.hasOwn(values, key)) warnings.push(`Duplicate key at line ${index + 1}; later value used`);
    entries.push({ line: index + 1, key, value });
    values[key] = value;
  }
  return structuredResult(readConfigOutputSchema, {
    projectId: input.projectId, projectRelativePath: 'game/config.txt',
    sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: raw.length, hasBom,
    lineEnding: lineEnding(parsedText), totalLines: lines.length, commentLineCount, entries, values,
    unparsedLines, warnings, ...(input.includeRaw ? { rawText } : {}),
  });
}

type AssetsOptions = DiscoveryOptions & { maxScanDepth?: number; maxScanEntries?: number };
function normalizedPrefix(value: string): string | undefined {
  const trimmed = value.replace(/[\\/]+$/, '');
  if (!trimmed) return undefined;
  const parts = trimmed.replace(/\\/g, '/').split('/');
  if (parts.some((part) => part.startsWith('.') && part !== '.')) return undefined;
  return trimmed;
}
function compareEntries(a: z.output<typeof assetEntrySchema>, b: z.output<typeof assetEntrySchema>): number {
  if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
  return a.assetPath < b.assetPath ? -1 : a.assetPath > b.assetPath ? 1 : 0;
}

// A05's editor resource API depends on a running editor; this reads saved project assets only.
export async function listAssets(input: z.output<typeof listAssetsInputSchema>, options: AssetsOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  const categoryRelative = `game/${input.category}`;
  const warnings: string[] = [];
  const empty = () => structuredResult(listAssetsOutputSchema, {
    projectId: input.projectId, category: input.category, prefix: '', recursive: input.recursive,
    total: 0, directoryCount: 0, fileCount: 0, offset: input.offset, limit: input.limit,
    truncated: false, scanTruncated: false, warnings, entries: [],
  });
  try { await lstat(path.join(context.projectDir, 'game', input.category)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !input.prefix) {
      warnings.push(`${categoryRelative} directory is missing`);
      return empty();
    }
    return businessError('ASSET_DIR_NOT_FOUND', 'Asset directory does not exist or is not authorized');
  }
  let categoryDir: string;
  try { categoryDir = await resolveToolInputPath(context.projectDir, categoryRelative, { expectedType: 'directory' }); }
  catch { return businessError('ASSET_DIR_NOT_FOUND', 'Asset directory does not exist or is not authorized'); }

  let prefix = '';
  let startDir = categoryDir;
  if (input.prefix) {
    const trimmed = normalizedPrefix(input.prefix);
    if (!trimmed) return businessError('ASSET_DIR_NOT_FOUND', 'Asset subdirectory is invalid or not authorized');
    try {
      startDir = await resolveToolInputPath(categoryDir, trimmed, { expectedType: 'directory' });
      const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
      prefix = normalized === '.' ? '' : normalized;
    } catch { return businessError('ASSET_DIR_NOT_FOUND', 'Asset subdirectory does not exist or is not authorized'); }
  }
  const maxScanDepth = options.maxScanDepth ?? DEFAULT_SCAN_DEPTH;
  const maxScanEntries = options.maxScanEntries ?? DEFAULT_SCAN_ENTRIES;
  const extensions = input.extensions?.length
    ? input.extensions.map((extension) => `.${extension.replace(/^\./, '').toLowerCase()}`)
    : undefined;
  const query = input.query?.toLowerCase();
  const entries: z.output<typeof assetEntrySchema>[] = [];
  const visited = new Set<string>();
  let scanned = 0;
  let scanTruncated = false;
  let entryLimitReached = false;
  const keyOf = (real: string) => process.platform === 'win32' ? real.toLowerCase() : real;
  const walk = async (dir: string, relative: string, depth: number): Promise<void> => {
    visited.add(keyOf(dir));
    const children = await readdir(dir, { withFileTypes: true });
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const child of children) {
      if (entryLimitReached) return;
      if (child.name.startsWith('.')) continue;
      if (input.recursive && scanned >= maxScanEntries) { entryLimitReached = true; scanTruncated = true; return; }
      scanned++;
      const assetPath = relative ? `${relative}/${child.name}` : child.name;
      try {
        const actual = await resolveToolInputPath(categoryDir, assetPath);
        const info = await stat(actual);
        if (info.isDirectory()) {
          if (input.recursive && visited.has(keyOf(actual))) continue;
          if (!extensions && (!query || assetPath.toLowerCase().includes(query))) {
            entries.push({ assetPath, projectRelativePath: `${categoryRelative}/${assetPath}`,
              kind: 'directory', modifiedAt: info.mtime.toISOString() });
          }
          if (input.recursive) {
            if (depth >= maxScanDepth) scanTruncated = true;
            else await walk(actual, assetPath, depth + 1);
          }
        } else if (info.isFile()) {
          const extension = path.extname(child.name).toLowerCase();
          if ((!extensions || extensions.includes(extension)) && (!query || assetPath.toLowerCase().includes(query))) {
            entries.push({ assetPath, projectRelativePath: `${categoryRelative}/${assetPath}`,
              kind: 'file', sizeBytes: info.size, ...(extension ? { extension } : {}), modifiedAt: info.mtime.toISOString() });
          }
        }
      } catch {
        // Inaccessible and boundary-crossing entries are not advertised as assets.
      }
    }
  };
  try { await walk(startDir, prefix, 0); }
  catch { return businessError('ASSET_UNREADABLE', 'Asset directory cannot be read'); }
  if (scanTruncated) warnings.push('Scan limit reached; use recursive: false for layered browsing or narrow prefix');
  entries.sort(compareEntries);
  const total = entries.length;
  const directoryCount = entries.filter((item) => item.kind === 'directory').length;
  const fileCount = total - directoryCount;
  const selected = entries.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + selected.length;
  return structuredResult(listAssetsOutputSchema, {
    projectId: input.projectId, category: input.category, prefix, recursive: input.recursive,
    total, directoryCount, fileCount, offset: input.offset, limit: input.limit, truncated: scanTruncated || nextOffset < total,
    scanTruncated, ...(nextOffset < total ? { nextOffset } : {}), warnings, entries: selected,
  });
}
