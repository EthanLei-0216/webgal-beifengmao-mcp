import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { ConfigError, loadLocalConfig, type ConfigState } from '../config/index.js';
import { createPathAuthorizer, resolveToolInputPath } from '../security/index.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';

export const listSharedLibrariesInputSchema = z.strictObject({});
export const resolveSharedAssetInputSchema = z.strictObject({
  reference: z.string().min(1).describe('Shared reference __shared/<libraryId>/<relativePath>; no game/category prefix or URL is fetched'),
  projectId: z.string().min(1).optional().describe('Project ID for a materialized copy lookup'),
  category: z.enum(['background', 'figure', 'bgm', 'vocal', 'video', 'tex', 'animation', 'template']).optional().describe('Asset category to check in the project; requires projectId'),
});
const library = z.object({ rootId: z.string(), libraryId: z.string().optional(), available: z.boolean(), registryName: z.string().optional(), registryKind: z.string().optional() });
export const listSharedLibrariesOutputSchema = z.object({
  authorizedLibraries: z.array(library), unauthorizedRegistryLibraries: z.array(z.object({ libraryId: z.string(), name: z.string().optional(), kind: z.string().optional(), authorized: z.literal(false) })),
  registryAvailable: z.boolean(), warnings: z.array(z.string()),
});
export const resolveSharedAssetOutputSchema = z.object({
  reference: z.string(), libraryId: z.string(), relativePath: z.string(), authorized: z.literal(true),
  source: z.enum(['project_materialized_shared', 'shared_library']), rootId: z.string().optional(), projectRelativePath: z.string().optional(),
  registryName: z.string().optional(), registryKind: z.string().optional(), exists: z.boolean(), kind: z.enum(['file', 'directory']).optional(),
  sizeBytes: z.number().int().optional(), extension: z.string().optional(), modifiedAt: z.string().optional(), warnings: z.array(z.string()),
});

export async function sharedState(options: DiscoveryOptions): Promise<Extract<ConfigState, { status: 'configured' }> | ReturnType<typeof businessError>> {
  try {
    const state = options.configState ?? await loadLocalConfig(options);
    return state.status === 'unconfigured' ? businessError('UNCONFIGURED', 'Local configuration is required') : state;
  } catch (error) {
    return businessError('CONFIG_INVALID', error instanceof ConfigError ? error.message : 'Local configuration could not be loaded');
  }
}
export function isToolError(value: Extract<ConfigState, { status: 'configured' }> | ReturnType<typeof businessError>): value is ReturnType<typeof businessError> {
  return 'isError' in value;
}

type RegistryEntry = { libraryId: string; name?: string; kind?: string };
const safeLabel = (value: unknown): string | undefined => typeof value === 'string' && value.length <= 200 && !/[\\/\x00-\x1f]/.test(value) && !/^[A-Za-z]:/.test(value) ? value : undefined;
export async function readSharedRegistry(state: ConfigState): Promise<{ available: boolean; entries: RegistryEntry[]; warnings: string[] }> {
  if (state.status !== 'configured' || !state.config.installRoot) return { available: false, entries: [], warnings: [] };
  try {
    const file = await createPathAuthorizer(state).installRead('WebVideoData/user-data/shared-assets.json');
    if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error('size');
    const raw = await readFile(file);
    if (raw.length > 4 * 1024 * 1024) throw new Error('size');
    const parsed: unknown = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && 'libraries' in parsed ? parsed.libraries : undefined);
    if (!Array.isArray(rows)) throw new Error('shape');
    const entries: RegistryEntry[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      const libraryId = safeLabel(record.id ?? record.libraryId);
      if (libraryId && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(libraryId)) entries.push({ libraryId, ...(safeLabel(record.name) ? { name: safeLabel(record.name) } : {}), ...(safeLabel(record.kind) ? { kind: safeLabel(record.kind) } : {}) });
    }
    return { available: true, entries, warnings: [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /does not exist/.test(String(error))) return { available: false, entries: [], warnings: [] };
    return { available: false, entries: [], warnings: ['Shared library registry could not be parsed or read'] };
  }
}

export function referenceError(reference: string) {
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/webvideo-shared\//i.test(reference)) return businessError('OFFLINE_HTTP_REFERENCE', 'Offline file mode cannot resolve a running shared HTTP service');
  if (/^https?:\/\//i.test(reference) || reference.startsWith('//')) return businessError('EXTERNAL_REFERENCE_UNSUPPORTED', 'External references are not supported in offline file mode');
  return undefined;
}
export function parseSharedReference(reference: string): { libraryId: string; relativePath: string } | undefined {
  const normalized = reference.replace(/\\/g, '/');
  const match = /^__shared\/([A-Za-z0-9][A-Za-z0-9_-]*)\/(.+)$/.exec(normalized);
  if (!match) return undefined;
  const parts = match[2]!.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return undefined;
  return { libraryId: match[1]!, relativePath: parts.join('/') };
}

// A07 has a running WebVideo+ shared API; this stage reads only configured roots and non-path registry metadata.
export async function listSharedLibraries(_input: z.output<typeof listSharedLibrariesInputSchema>, options: DiscoveryOptions = {}) {
  const state = await sharedState(options);
  if (isToolError(state)) return state;
  const registry = await readSharedRegistry(state);
  const roots = state.config.sharedAssetRoots;
  const authorizedLibraries = await Promise.all(roots.map(async (root) => {
    let available = false;
    try { available = (await stat(root.path)).isDirectory(); } catch { /* Unavailable authorized root. */ }
    const info = registry.entries.find((entry) => entry.libraryId === root.libraryId);
    return { rootId: root.id, ...(root.libraryId ? { libraryId: root.libraryId } : {}), available,
      ...(info?.name ? { registryName: info.name } : {}), ...(info?.kind ? { registryKind: info.kind } : {}) };
  }));
  const bound = new Set(roots.map((root) => root.libraryId));
  const unauthorizedRegistryLibraries = registry.entries.filter((entry) => !bound.has(entry.libraryId))
    .map((entry) => ({ libraryId: entry.libraryId, ...(entry.name ? { name: entry.name } : {}), ...(entry.kind ? { kind: entry.kind } : {}), authorized: false as const }));
  return structuredResult(listSharedLibrariesOutputSchema, { authorizedLibraries, unauthorizedRegistryLibraries, registryAvailable: registry.available, warnings: registry.warnings });
}

export type SharedResolution = { file?: string; boundaryRoot: string; source: 'project_materialized_shared' | 'shared_library'; rootId?: string; projectRelativePath?: string; libraryId: string; relativePath: string; registryName?: string; registryKind?: string };
export async function resolveSharedReference(reference: string, projectId: string | undefined, category: string | undefined, options: DiscoveryOptions): Promise<SharedResolution | ReturnType<typeof businessError>> {
  const urlError = referenceError(reference);
  if (urlError) return urlError;
  const parsed = parseSharedReference(reference);
  if (!parsed) return businessError('INVALID_SHARED_REFERENCE', 'Expected a safe __shared/<libraryId>/<relativePath> reference');
  if (category && !projectId) return businessError('INVALID_ARGUMENTS', 'category requires projectId');
  const state = await sharedState(options);
  if (isToolError(state)) return state;
  if (projectId) {
    const project = await sceneProjectContext(projectId, options);
    if (project.error) return project.error;
    if (category) {
      const projectRelativePath = `game/${category}/__shared/${parsed.libraryId}/${parsed.relativePath}`;
      const candidate = path.join(project.projectDir, ...projectRelativePath.split('/'));
      try {
        await lstat(candidate);
        const file = await resolveToolInputPath(project.projectDir, projectRelativePath);
        return { file, boundaryRoot: project.projectDir, source: 'project_materialized_shared', projectRelativePath, ...parsed };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return businessError('ASSET_PATH_UNSAFE', 'Materialized shared asset path is unsafe');
      }
    }
  }
  const root = state.config.sharedAssetRoots.find((item) => item.libraryId === parsed.libraryId);
  if (!root) {
    const registry = await readSharedRegistry(state);
    return businessError('SHARED_LIBRARY_UNAUTHORIZED', 'Shared library is not locally authorized', false,
      { libraryId: parsed.libraryId, registeredInInstall: registry.entries.some((entry) => entry.libraryId === parsed.libraryId) });
  }
  const registry = await readSharedRegistry(state);
  const info = registry.entries.find((entry) => entry.libraryId === parsed.libraryId);
  let file: string | undefined;
  try { file = await createPathAuthorizer(state).sharedReadByLibraryId(parsed.libraryId, parsed.relativePath); }
  catch (error) {
    if (!/does not exist/.test(String(error))) return businessError('ASSET_PATH_UNSAFE', 'Shared asset path is unsafe');
  }
  return { file, boundaryRoot: root.path, source: 'shared_library', rootId: root.id, ...parsed,
    ...(info?.name ? { registryName: info.name } : {}), ...(info?.kind ? { registryKind: info.kind } : {}) };
}
export function isSharedError(value: SharedResolution | ReturnType<typeof businessError>): value is ReturnType<typeof businessError> { return 'isError' in value; }

// A07 references are resolved from local authorized files; no shared HTTP service is contacted.
export async function resolveSharedAsset(input: z.output<typeof resolveSharedAssetInputSchema>, options: DiscoveryOptions = {}) {
  const resolved = await resolveSharedReference(input.reference, input.projectId, input.category, options);
  if (isSharedError(resolved)) return resolved;
  let metadata: { kind: 'file' | 'directory'; sizeBytes?: number; extension?: string; modifiedAt: string } | undefined;
  if (resolved.file) {
    try {
      const info = await stat(resolved.file);
      metadata = { kind: info.isDirectory() ? 'directory' : 'file', ...(info.isFile() ? { sizeBytes: info.size } : {}),
        ...(info.isFile() && path.extname(resolved.relativePath) ? { extension: path.extname(resolved.relativePath).toLowerCase() } : {}), modifiedAt: info.mtime.toISOString() };
    } catch { resolved.file = undefined; }
  }
  return structuredResult(resolveSharedAssetOutputSchema, { reference: input.reference.replace(/\\/g, '/'), libraryId: resolved.libraryId,
    relativePath: resolved.relativePath, authorized: true, source: resolved.source, ...(resolved.rootId ? { rootId: resolved.rootId } : {}),
    ...(resolved.projectRelativePath ? { projectRelativePath: resolved.projectRelativePath } : {}),
    ...(resolved.registryName ? { registryName: resolved.registryName } : {}), ...(resolved.registryKind ? { registryKind: resolved.registryKind } : {}),
    exists: !!resolved.file, ...metadata, warnings: resolved.file ? [] : ['Authorized shared asset is missing'] });
}
