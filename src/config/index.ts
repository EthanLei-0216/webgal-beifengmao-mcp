import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';

const idSchema = z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const rootSchema = z.strictObject({ id: idSchema, path: z.string().min(1) });
const localConfigSchema = z.strictObject({
  projectRoots: z.array(rootSchema.extend({ kind: z.enum(['collection', 'project']) })).min(1),
  installRoot: z.string().min(1).optional(),
  previewBrowserPath: z.string().min(1).optional(),
  sharedAssetRoots: z.array(rootSchema.extend({ libraryId: idSchema.optional() })).optional(),
  exportRoots: z.array(rootSchema).optional(),
});

export const PROTECTED_INSTALL_PATHS = [
  'public', 'video-export', 'assets', 'lib', 'data/derivative-engines', 'data/templates', 'R2程序版本.json', 'webvideo-plus.json',
] as const;

export type ProjectRoot = { id: string; path: string; kind: 'collection' | 'project' };
export type SharedAssetRoot = { id: string; path: string; libraryId?: string };
export type ExportRoot = { id: string; path: string };
export type LocalConfig = {
  projectRoots: ProjectRoot[];
  installRoot?: string;
  previewBrowserPath?: string;
  sharedAssetRoots: SharedAssetRoot[];
  exportRoots: ExportRoot[];
};
export type ConfigState = { status: 'unconfigured' } | { status: 'configured'; config: LocalConfig };

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

async function directoryRealPath(input: string): Promise<string> {
  if (!path.isAbsolute(input)) throw new ConfigError('Configured root must be an absolute directory path');
  try {
    const resolved = await realpath(input);
    if (!(await stat(resolved)).isDirectory()) throw new ConfigError('Configured root is not a directory');
    return path.normalize(resolved);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('Configured root does not exist or cannot be accessed');
  }
}

async function browserRealPath(input: string): Promise<string> {
  if (!path.isAbsolute(input)) throw new ConfigError('Configured preview browser must have an absolute path');
  const allowed = process.platform === 'win32'
    ? new Set(['msedge.exe', 'chrome.exe', 'chromium.exe'])
    : new Set(['msedge', 'google-chrome', 'chromium']);
  try {
    const resolved = await realpath(input);
    const name = process.platform === 'win32' ? path.basename(resolved).toLowerCase() : path.basename(resolved);
    if (!(await stat(resolved)).isFile() || !allowed.has(name)) throw new ConfigError('Configured preview browser is not an allowed executable file');
    return path.normalize(resolved);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('Configured preview browser is unavailable');
  }
}

function normalizeForComparison(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function samePath(a: string, b: string): boolean {
  return normalizeForComparison(path.normalize(a)) === normalizeForComparison(path.normalize(b));
}

function within(root: string, target: string): boolean {
  const a = normalizeForComparison(path.resolve(root));
  const b = normalizeForComparison(path.resolve(target));
  const relative = path.relative(a, b);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function isProtectedInstallRelativePath(relativePosixPath: string): boolean {
  const normalized = normalizeForComparison(relativePosixPath.replace(/\\/g, '/'));
  return PROTECTED_INSTALL_PATHS.some((entry) => {
    const protectedNorm = normalizeForComparison(entry);
    return normalized === protectedNorm || normalized.startsWith(`${protectedNorm}/`);
  });
}

export async function loadLocalConfig(
  options: { configPath?: string; repoRoot?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ConfigState> {
  const env = options.env ?? process.env;
  const explicit = options.configPath ?? env.WEBGAL_MCP_CONFIG;
  const file =
    explicit ||
    path.join(options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'config', 'local.json');
  let source: string;
  try {
    source = await readFile(file, 'utf8');
  } catch (error) {
    if (!explicit && (error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unconfigured' };
    throw new ConfigError('Local configuration file is unavailable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new ConfigError('Local configuration is not valid JSON');
  }
  const result = localConfigSchema.safeParse(parsed);
  if (!result.success) throw new ConfigError('Local configuration has invalid fields');
  const raw = result.data;
  const ids = [...raw.projectRoots, ...(raw.sharedAssetRoots ?? []), ...(raw.exportRoots ?? [])].map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new ConfigError('Configured root IDs must be unique');
  const libraryIds = (raw.sharedAssetRoots ?? []).flatMap((r) => (r.libraryId ? [r.libraryId] : []));
  if (new Set(libraryIds).size !== libraryIds.length) throw new ConfigError('Configured library IDs must be unique');
  const installRoot = raw.installRoot ? await directoryRealPath(raw.installRoot) : undefined;
  const previewBrowserPath = raw.previewBrowserPath ? await browserRealPath(raw.previewBrowserPath) : undefined;
  const projectRoots = await Promise.all(raw.projectRoots.map(async (r) => ({ ...r, path: await directoryRealPath(r.path) })));
  if (installRoot) {
    for (const root of projectRoots) {
      if (samePath(root.path, installRoot) || within(root.path, installRoot)) {
        throw new ConfigError('Project root cannot be or contain the installation root');
      }
      if (within(installRoot, root.path)) {
        const relative = path.relative(installRoot, root.path).replace(/\\/g, '/');
        if (isProtectedInstallRelativePath(relative)) {
          throw new ConfigError('Project root cannot target protected installation program directories');
        }
      }
    }
  }
  const sharedAssetRoots = await Promise.all((raw.sharedAssetRoots ?? []).map(async (r) => ({ ...r, path: await directoryRealPath(r.path) })));
  const exportRoots = await Promise.all((raw.exportRoots ?? []).map(async (r) => ({ ...r, path: await directoryRealPath(r.path) })));
  if (installRoot) {
    for (const root of exportRoots) {
      if (samePath(root.path, installRoot) || within(root.path, installRoot)) {
        throw new ConfigError('Export root cannot be or contain the installation root');
      }
      if (within(installRoot, root.path)) {
        const relative = path.relative(installRoot, root.path).replace(/\\/g, '/');
        if (isProtectedInstallRelativePath(relative)) {
          throw new ConfigError('Export root cannot target protected installation program directories');
        }
      }
    }
  }
  return { status: 'configured', config: { projectRoots, installRoot, previewBrowserPath, sharedAssetRoots, exportRoots } };
}

function validRelativeProjectDir(value: string): string {
  const parts = value.replace(/\\/g, '/').split('/');
  if (
    !parts.length ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        !/^[^<>:"|?*\x00-\x1f]+$/.test(part) ||
        /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  ) {
    throw new ConfigError('Invalid project directory');
  }
  return parts.join('/');
}

export function makeProjectId(root: ProjectRoot, relativeProjectDir = ''): string {
  if (root.kind === 'project') {
    if (relativeProjectDir) throw new ConfigError('Single-project root does not take a relative directory');
    return root.id;
  }
  return `${root.id}/${validRelativeProjectDir(relativeProjectDir)}`;
}

export function parseProjectId(config: LocalConfig, projectId: string): { rootId: string; normalizedRealRoot: string; relativeDir: string } {
  const slash = projectId.indexOf('/');
  const rootId = slash < 0 ? projectId : projectId.slice(0, slash);
  const root = config.projectRoots.find((r) => r.id === rootId);
  if (!root) throw new ConfigError('Unknown project root');
  if (root.kind === 'project') {
    if (slash >= 0) throw new ConfigError('Invalid project ID');
    return { rootId, normalizedRealRoot: root.path, relativeDir: '' };
  }
  if (slash < 0) throw new ConfigError('Invalid project ID');
  const relativeDir = validRelativeProjectDir(projectId.slice(slash + 1));
  if (relativeDir !== projectId.slice(slash + 1)) throw new ConfigError('Invalid project ID');
  return { rootId, normalizedRealRoot: root.path, relativeDir };
}

/**
 * Pure narrowing of local roots by optional client roots.
 * Empty/omitted clientRoots leaves localRoots unchanged; non-absolute client paths are ignored.
 * Callers still execute realpath boundary checks on actual file operations.
 */
export function intersectClientRoots<T extends { path: string; id?: string }>(
  localRoots: readonly T[],
  clientRoots?: readonly { path: string }[],
): T[] {
  if (!clientRoots?.length) return localRoots.map((r) => ({ ...r }));
  const result: T[] = [];
  const seen = new Set<string>();
  for (const local of localRoots) {
    const localPath = path.resolve(local.path);
    for (const client of clientRoots) {
      if (!client.path || !path.isAbsolute(client.path)) continue;
      const clientPath = path.resolve(client.path);
      let narrowedPath: string | undefined;
      if (within(clientPath, localPath)) narrowedPath = localPath;
      else if (within(localPath, clientPath)) narrowedPath = clientPath;
      if (!narrowedPath) continue;
      const key = `${local.id ?? ''}\0${normalizeForComparison(narrowedPath)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ ...local, path: narrowedPath });
    }
  }
  return result;
}
