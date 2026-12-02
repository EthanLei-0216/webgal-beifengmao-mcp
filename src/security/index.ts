import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  isProtectedInstallRelativePath,
  parseProjectId,
  type ConfigState,
  type LocalConfig,
} from '../config/index.js';

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathSecurityError';
  }
}

type FileOps = { lstat: typeof lstat; realpath: typeof realpath; stat: typeof stat };
const defaultFileOps: FileOps = { lstat, realpath, stat };
export type ResolveOptions = {
  expectedType?: 'file' | 'directory';
  allowMissing?: boolean;
  /** Reject writing through an existing symbolic link or Windows junction target. */
  rejectSymlinkTarget?: boolean;
  /** Authorized shared libraries for references that leave the project boundary. */
  sharedRoots?: readonly string[];
  /** Filesystem adapter for isolated tests. */
  fileOps?: FileOps;
};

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

function validateRelative(input: string, permitParent: boolean): string {
  if (!input || path.isAbsolute(input) || path.win32.isAbsolute(input) || /^[A-Za-z]:/.test(input) || /[\x00-\x1f]/.test(input)) {
    throw new PathSecurityError('Path must be a safe relative path');
  }
  const parts = input.replace(/\\/g, '/').split('/');
  for (const part of parts) {
    if (part === '..') {
      if (!permitParent) throw new PathSecurityError('Parent traversal is not allowed in tool paths');
      continue;
    }
    if (part === '.') continue;
    if (!part || /[<>:"|?*]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new PathSecurityError('Path contains an invalid component');
    }
  }
  return parts.join(path.sep);
}

export function isSafeVisibleName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !name.startsWith('.')
    && !/[\\/<>:"|?*\x00-\x1f]/.test(name) && !/[. ]$/.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

async function realDirectory(root: string, ops: FileOps): Promise<string> {
  try {
    const actual = await ops.realpath(root);
    if (!(await ops.stat(actual)).isDirectory()) throw new PathSecurityError('Authorized boundary is not a directory');
    return path.normalize(actual);
  } catch (error) {
    if (error instanceof PathSecurityError) throw error;
    throw new PathSecurityError('Authorized boundary is unavailable');
  }
}

async function checkCandidate(candidate: string, roots: readonly string[], options: ResolveOptions): Promise<string> {
  const ops = options.fileOps ?? defaultFileOps;
  const resolvedRoots = roots.map((root) => path.resolve(root));
  const realRoots = await Promise.all(roots.map((root) => realDirectory(root, ops)));
  const inLogicalBoundary =
    resolvedRoots.some((root) => within(root, candidate)) || realRoots.some((root) => within(root, candidate));
  if (!inLogicalBoundary) throw new PathSecurityError('Path is outside the authorized boundary');

  if (options.rejectSymlinkTarget) {
    const rootIndex = resolvedRoots.findIndex((root) => within(root, candidate));
    const index = rootIndex >= 0 ? rootIndex : realRoots.findIndex((root) => within(root, candidate));
    const base = rootIndex >= 0 ? resolvedRoots[index]! : realRoots[index]!;
    const segments = path.relative(base, candidate).split(path.sep).filter(Boolean);
    let current = realRoots[index]!;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        if ((await ops.lstat(current)).isSymbolicLink()) throw new PathSecurityError('Cannot write through a symbolic link or junction');
      } catch (error) {
        if (error instanceof PathSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw new PathSecurityError('Path cannot be inspected');
      }
    }
  }

  let ancestor = candidate;
  let ancestorStat: Awaited<ReturnType<typeof lstat>> | undefined;
  while (!ancestorStat) {
    try {
      ancestorStat = await ops.lstat(ancestor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PathSecurityError('Path cannot be inspected');
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new PathSecurityError('Path cannot be inspected');
      ancestor = parent;
    }
  }

  const isRootItself =
    resolvedRoots.some((root) => samePath(root, ancestor)) || realRoots.some((root) => samePath(root, ancestor));
  if (options.rejectSymlinkTarget && !isRootItself && ancestorStat.isSymbolicLink()) {
    throw new PathSecurityError('Cannot write through a symbolic link or junction');
  }

  let actual: string;
  try {
    actual = await ops.realpath(ancestor);
  } catch {
    throw new PathSecurityError('Path cannot be resolved');
  }
  if (!realRoots.some((root) => within(root, actual))) throw new PathSecurityError('Path resolves outside the authorized boundary');
  if (ancestor !== candidate) {
    if (!options.allowMissing) throw new PathSecurityError('Path does not exist');
    return path.resolve(actual, path.relative(ancestor, candidate));
  }
  if (options.expectedType) {
    let info;
    try {
      info = await ops.stat(actual);
    } catch {
      throw new PathSecurityError('Path cannot be inspected');
    }
    if (options.expectedType === 'file' && !info.isFile()) throw new PathSecurityError('Expected a regular file');
    if (options.expectedType === 'directory' && !info.isDirectory()) throw new PathSecurityError('Expected a directory');
  }
  return actual;
}

/** Resolve an MCP argument under one authorized root. Parent segments are always rejected. */
export async function resolveToolInputPath(boundaryRoot: string, userRelativePath: string, options: ResolveOptions = {}): Promise<string> {
  const relative = validateRelative(userRelativePath, false);
  return checkCandidate(path.resolve(boundaryRoot, relative), [boundaryRoot], options);
}

/** Resolve a reference from a file, using the whole project and authorized libraries as boundaries. */
export async function resolveInternalReferencePath(
  boundaryRoot: string,
  referencingFilePath: string,
  refRelativePath: string,
  options: ResolveOptions = {},
): Promise<string> {
  const roots = [boundaryRoot, ...(options.sharedRoots ?? [])];
  const file = path.resolve(referencingFilePath);
  const resolvedFile = await checkCandidate(file, roots, { ...options, allowMissing: false, expectedType: 'file' });
  const relative = validateRelative(refRelativePath, true);
  return checkCandidate(path.resolve(path.dirname(resolvedFile), relative), roots, options);
}

export async function walkInternalReferences(
  boundaryRoot: string,
  entryFile: string,
  readReferences: (file: string) => Promise<readonly string[]>,
  options: ResolveOptions & { maxDepth?: number; maxNodes?: number } = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? 32;
  const maxNodes = options.maxNodes ?? 1000;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || !Number.isSafeInteger(maxNodes) || maxNodes < 1) {
    throw new PathSecurityError('Invalid reference traversal limits');
  }
  const roots = [boundaryRoot, ...(options.sharedRoots ?? [])];
  const active = new Set<string>();
  const visited = new Map<string, string>();
  const visit = async (file: string, depth: number): Promise<void> => {
    if (depth > maxDepth) throw new PathSecurityError('Reference depth limit exceeded');
    const resolved = await checkCandidate(path.resolve(file), roots, { ...options, expectedType: 'file', allowMissing: false });
    const key = normalizeForComparison(resolved);
    if (active.has(key)) throw new PathSecurityError('Circular file reference');
    if (visited.has(key)) return;
    if (visited.size >= maxNodes) throw new PathSecurityError('Reference node limit exceeded');
    visited.set(key, resolved);
    active.add(key);
    try {
      for (const ref of await readReferences(resolved)) {
        await visit(await resolveInternalReferencePath(boundaryRoot, resolved, ref, { ...options, expectedType: 'file' }), depth + 1);
      }
    } finally {
      active.delete(key);
    }
  };
  await visit(entryFile, 0);
  return [...visited.values()];
}

const installReadAllowlist = new Set([
  'R2程序版本.json',
  'webvideo-plus.json',
  'video-export/product.json',
  'public/assets/video-export-service.json',
  'WebVideoData/service-state.json',
  'WebVideoData/runtime-session.json',
  'video-export-data/instance/service-state.json',
  'video-export-data/instance/runtime-session.json',
  'WebVideoData/user-data/character-map/characters.json',
  'WebVideoData/user-data/anogo-actions/actions.json',
  'WebVideoData/user-data/shared-assets.json',
  'video-export/browser/navigation-metadata.js',
]);

export function createPathAuthorizer(state: ConfigState) {
  const config: LocalConfig | undefined = state.status === 'configured' ? state.config : undefined;
  const requireConfig = (): LocalConfig => {
    if (!config) throw new PathSecurityError('Local configuration is required');
    return config;
  };
  const rootById = <T extends { id: string; path: string }>(roots: readonly T[], id: string): T => {
    const root = roots.find((item) => item.id === id);
    if (!root) throw new PathSecurityError('Authorized root is not configured');
    return root;
  };
  const installRoot = (): string => {
    const root = requireConfig().installRoot;
    if (!root) throw new PathSecurityError('Installation root is not configured');
    return root;
  };
  const installDirectory = (relative: string, options: ResolveOptions = {}) =>
    resolveToolInputPath(installRoot(), relative, { ...options, expectedType: 'directory', allowMissing: false, rejectSymlinkTarget: true });
  const optionalInstallDirectory = async (relative: string, options: ResolveOptions = {}): Promise<string | undefined> => {
    const candidate = path.join(installRoot(), ...relative.split('/'));
    try { await (options.fileOps ?? defaultFileOps).lstat(candidate); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new PathSecurityError('Installation directory cannot be inspected');
    }
    return installDirectory(relative, options);
  };
  const namedInstallDirectory = async (name: string, roots: readonly string[], options: ResolveOptions = {}): Promise<string> => {
    if (!isSafeVisibleName(name)) throw new PathSecurityError('Invalid installation directory name');
    for (const root of roots) {
      const found = await optionalInstallDirectory(`${root}/${name}`, options);
      if (found) return found;
    }
    throw new PathSecurityError('Installation directory does not exist');
  };
  return {
    async projectRead(rootId: string, relativePath: string, options: ResolveOptions = {}) {
      return resolveToolInputPath(rootById(requireConfig().projectRoots, rootId).path, relativePath, { ...options, allowMissing: false });
    },
    async projectReference(
      projectId: string,
      referencingFilePath: string,
      refRelativePath: string,
      options: Omit<ResolveOptions, 'sharedRoots'> & { libraryId?: string } = {},
    ) {
      const current = requireConfig();
      let identity: ReturnType<typeof parseProjectId>;
      try {
        identity = parseProjectId(current, projectId);
      } catch {
        throw new PathSecurityError('Project ID is not authorized');
      }
      const root = rootById(current.projectRoots, identity.rootId);
      const boundary = identity.relativeDir
        ? await resolveToolInputPath(root.path, identity.relativeDir, { expectedType: 'directory', fileOps: options.fileOps })
        : root.path;
      const sharedRoots = options.libraryId
        ? [current.sharedAssetRoots.find((item) => item.libraryId === options.libraryId)?.path]
        : [];
      if (sharedRoots.some((item) => !item)) throw new PathSecurityError('Shared library is not authorized');
      return resolveInternalReferencePath(boundary, referencingFilePath, refRelativePath, {
        ...options,
        sharedRoots: sharedRoots as string[],
      });
    },
    async projectWrite(rootId: string, relativePath: string, options: ResolveOptions = {}) {
      const current = requireConfig();
      const ops = options.fileOps ?? defaultFileOps;
      const projectRoot = rootById(current.projectRoots, rootId);
      const realProjectRoot = await realDirectory(projectRoot.path, ops);
      const target = await resolveToolInputPath(projectRoot.path, relativePath, {
        ...options,
        allowMissing: true,
        rejectSymlinkTarget: true,
      });
      if (samePath(realProjectRoot, target)) {
        throw new PathSecurityError('Cannot write directly to the authorized root directory');
      }
      if (current.installRoot) {
        const install = await realDirectory(current.installRoot, ops);
        const candidate = path.resolve(target);
        if (within(install, candidate)) {
          const relative = path.relative(install, candidate).replace(/\\/g, '/');
          if (isProtectedInstallRelativePath(relative)) {
            throw new PathSecurityError('Installation program files cannot be modified');
          }
        }
      }
      return target;
    },
    async installRead(relativePath: string, options: ResolveOptions = {}) {
      const root = requireConfig().installRoot;
      if (!root) throw new PathSecurityError('Installation root is not configured');
      const normalized = path.posix.normalize(validateRelative(relativePath, false).split(path.sep).join('/'));
      if (!installReadAllowlist.has(normalized)) throw new PathSecurityError('Installation file is not on the read allowlist');
      return resolveToolInputPath(root, normalized, { ...options, expectedType: 'file', allowMissing: false });
    },
    async installFfprobePath(options: ResolveOptions = {}) {
      return resolveToolInputPath(installRoot(), 'video-export/bin/ffprobe.exe', {
        ...options, expectedType: 'file', allowMissing: false, rejectSymlinkTarget: true,
      });
    },
    async installTemplatesDir(options: ResolveOptions = {}) {
      const root = requireConfig().installRoot;
      if (!root) throw new PathSecurityError('Installation root is not configured');
      return resolveToolInputPath(root, 'public/templates', { ...options, expectedType: 'directory', allowMissing: false });
    },
    async installOfficialTemplateDir(options: ResolveOptions = {}) {
      return installDirectory('assets/templates/WebGAL_Template', options);
    },
    async installDefaultUiTemplateDir(options: ResolveOptions = {}) {
      return installDirectory('assets/templates/WebGAL_Default_Template', options);
    },
    async installDerivativeEngineRootDirs(options: ResolveOptions = {}) {
      const dirs: string[] = [];
      for (const relative of ['data/derivative-engines', 'assets/templates/Derivative_Engine']) {
        const found = await optionalInstallDirectory(relative, options);
        if (found) dirs.push(found);
      }
      return dirs;
    },
    async installDerivativeEngineDir(name: string, options: ResolveOptions = {}) {
      return namedInstallDirectory(name, ['data/derivative-engines', 'assets/templates/Derivative_Engine'], options);
    },
    async installUiTemplateRootDirs(options: ResolveOptions = {}) {
      const dirs: string[] = [];
      for (const relative of ['data/templates', 'public/templates']) {
        const found = await optionalInstallDirectory(relative, options);
        if (found) dirs.push(found);
      }
      return dirs;
    },
    async installUiTemplateDir(name: string, options: ResolveOptions = {}) {
      return namedInstallDirectory(name, ['data/templates', 'public/templates'], options);
    },
    async sharedRead(rootId: string, relativePath: string, options: ResolveOptions = {}) {
      return resolveToolInputPath(rootById(requireConfig().sharedAssetRoots, rootId).path, relativePath, { ...options, allowMissing: false });
    },
    async sharedReadByLibraryId(libraryId: string, relativePath: string, options: ResolveOptions = {}) {
      const root = requireConfig().sharedAssetRoots.find((item) => item.libraryId === libraryId);
      if (!root) throw new PathSecurityError('Shared library is not authorized');
      return resolveToolInputPath(root.path, relativePath, { ...options, allowMissing: false });
    },
    async exportWrite(rootId: string, relativePath: string, options: ResolveOptions = {}) {
      const ops = options.fileOps ?? defaultFileOps;
      const current = requireConfig();
      const exportRoot = rootById(current.exportRoots, rootId);
      const realExportRoot = await realDirectory(exportRoot.path, ops);
      const target = await resolveToolInputPath(exportRoot.path, relativePath, {
        ...options,
        allowMissing: true,
        rejectSymlinkTarget: true,
      });
      if (samePath(realExportRoot, target)) {
        throw new PathSecurityError('Cannot write directly to the authorized root directory');
      }
      await rejectProtectedInstallTarget(current, target, ops);
      return target;
    },
    async exportDir(rootId: string, relativeSubdir = '', options: ResolveOptions = {}) {
      const current = requireConfig();
      const ops = options.fileOps ?? defaultFileOps;
      const root = rootById(current.exportRoots, rootId);
      const target = relativeSubdir
        ? await resolveToolInputPath(root.path, relativeSubdir, { ...options, allowMissing: true, rejectSymlinkTarget: true })
        : await realDirectory(root.path, ops);
      await rejectProtectedInstallTarget(current, target, ops);
      try {
        if (!(await ops.lstat(target)).isDirectory()) throw new PathSecurityError('Export directory is a regular file');
      } catch (error) {
        if (error instanceof PathSecurityError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PathSecurityError('Export directory cannot be inspected');
      }
      return target;
    },
    async exportVerify(rootId: string, relativePath: string, options: ResolveOptions = {}) {
      return resolveToolInputPath(rootById(requireConfig().exportRoots, rootId).path, relativePath, {
        ...options,
        expectedType: 'file',
        allowMissing: false,
        rejectSymlinkTarget: true,
      });
    },
  };
}

async function rejectProtectedInstallTarget(config: LocalConfig, target: string, ops: FileOps): Promise<void> {
  if (!config.installRoot) return;
  const install = await realDirectory(config.installRoot, ops);
  if (!within(install, target)) return;
  const relative = path.relative(install, target).replace(/\\/g, '/');
  if (isProtectedInstallRelativePath(relative)) throw new PathSecurityError('Installation program files cannot be modified');
}

export type ProjectedExportPath =
  | { authorized: true; exportRootId: string; relativePath: string; readablePath: string }
  | { authorized: false; fileName?: string; reason: 'OUTPUT_OUTSIDE_EXPORT_ROOTS' | 'EXPORT_ROOTS_UNCONFIGURED' | 'INVALID_OUTPUT_PATH' };

/** Project a service-owned host path onto the explicit local export authorization. */
export async function projectAuthorizedExportPath(
  state: ConfigState, rawHostPath: unknown, options: ResolveOptions = {},
): Promise<ProjectedExportPath> {
  const invalid = (reason: Extract<ProjectedExportPath, { authorized: false }>['reason']): ProjectedExportPath => {
    const basename = typeof rawHostPath === 'string' ? path.basename(rawHostPath) : '';
    const fileName = isSafeVisibleName(basename) && basename.length <= 128 && !/[a-fA-F0-9]{16,}/.test(basename)
      ? basename : undefined;
    return { authorized: false, ...(fileName ? { fileName } : {}), reason };
  };
  if (state.status !== 'configured' || !state.config.exportRoots.length) return invalid('EXPORT_ROOTS_UNCONFIGURED');
  if (typeof rawHostPath !== 'string' || !rawHostPath || !path.isAbsolute(rawHostPath) || /[\x00-\x1f]/.test(rawHostPath)) {
    return invalid('INVALID_OUTPUT_PATH');
  }
  const candidate = path.normalize(rawHostPath);
  for (const root of state.config.exportRoots) {
    if (!within(root.path, candidate)) continue;
    const relative = path.relative(root.path, candidate).replace(/\\/g, '/');
    try {
      const resolved = await resolveToolInputPath(root.path, relative || '.', {
        ...options, allowMissing: true, rejectSymlinkTarget: true,
      });
      await rejectProtectedInstallTarget(state.config, resolved, options.fileOps ?? defaultFileOps);
      return { authorized: true, exportRootId: root.id, relativePath: relative, readablePath: path.normalize(resolved) };
    } catch { return invalid('INVALID_OUTPUT_PATH'); }
  }
  return invalid('OUTPUT_OUTSIDE_EXPORT_ROOTS');
}

export * from './local-http.js';
