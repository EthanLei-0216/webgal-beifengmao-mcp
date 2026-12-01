import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { ConfigError, loadLocalConfig, makeProjectId, type ConfigState, type ProjectRoot } from '../config/index.js';
import { createPathAuthorizer, isSafeVisibleName, resolveToolInputPath } from '../security/index.js';
import { applyConfigUpdates, parseConfigText } from '../webgal/config-editor.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { businessError, structuredResult } from './results.js';
import { appliedStateSchema, assertOfflineForWrite, detectLineEnding, encodeUtf8WithBom, offlineError,
  retryRename, serviceCheckSchema, type WriteFsOps } from './write-transaction.js';

const MAX_CREATE_FILES = 2000;
const MAX_CREATE_BYTES = 512 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const STANDARD_DIRS = ['figure', 'background', 'bgm', 'vocal', 'video', 'scene', 'tex', 'animation'] as const;
const SKIPPED_ASSETS = new Set(['figure', 'background', 'bgm', 'vocal', 'video', 'scene']);
type CreateFsOps = WriteFsOps & { copyFile?: typeof fs.copyFile };
export type CreateProjectOptions = DiscoveryOptions & { maxFiles?: number; maxBytes?: number; fsOps?: CreateFsOps };

export const createProjectInputSchema = z.strictObject({
  rootId: z.string().min(1).optional().describe('Target authorized collection project root ID; optional only when exactly one collection root is configured'),
  gameDir: z.string().min(1).max(120).describe('Single visible directory name for the new project beneath the collection root'),
  gameName: z.string().min(1).max(120).describe('Initial Game_name written to game/config.txt; no semicolons or newlines'),
  engine: z.string().min(1).max(120).default('official').describe('Engine key: "official" or a derivative engine directory name from read_local_presets(install_engines)'),
  templateDir: z.string().min(1).max(120).optional().describe('Optional UI template directory name from read_local_presets(install_templates), or "__default__"; omit to keep the engine bundled template'),
  skipAssets: z.boolean().default(true).describe('Skip bundled default media assets (figure/background/bgm/vocal/video/scene) and initialize a minimal start.txt; recommended for large derivative engines'),
  gameKey: z.string().max(120).optional().describe('Optional Game_key written to game/config.txt; omit to keep template default'),
});
export const createProjectOutputSchema = z.object({
  projectId: z.string(), rootId: z.string(), gameDir: z.string(), gameName: z.string(), variant: z.literal('self_contained'),
  engine: z.object({ status: z.enum(['detected', 'unknown']), family: z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']),
    id: z.string().optional(), name: z.string().optional(), version: z.string().optional(), webgalVersion: z.string().optional() }),
  engineSource: z.string(), templateApplied: z.string(), skipAssets: z.boolean(), copiedFileCount: z.number().int(), copiedBytes: z.number().int(),
  entryScenePath: z.literal('start.txt'), configRelativePath: z.literal('game/config.txt'), configSha256: z.string(),
  appliedState: appliedStateSchema, retryable: z.boolean(), serviceCheck: serviceCheckSchema,
  warnings: z.array(z.string()), unverifiedReason: z.string(),
});

type CopyEntry = { source: string; relative: string; size: number };
class SourceUnsafeError extends Error {}
class SourceLimitError extends Error {
  constructor(readonly limitExceeded: 'maxFiles' | 'maxBytes', readonly scannedFileCount: number, readonly scannedBytes: number) { super('Source copy limit exceeded'); }
}
const safeMetadata = (value: unknown): string | undefined => typeof value === 'string' && value.trim()
  && !path.isAbsolute(value) && !path.win32.isAbsolute(value) && !/[A-Za-z]:[\\/]|\\\\/.test(value) ? value.trim() : undefined;
const fail = (code: string, message: string, retryable = false, appliedState = 'not_applied', extra: Record<string, unknown> = {}) =>
  businessError(code, message, retryable, { appliedState, ...extra });
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' || /does not exist/.test(String(error));

async function requiredSourceFile(root: string, relative: string): Promise<string> {
  const file = await resolveToolInputPath(root, relative, { expectedType: 'file', rejectSymlinkTarget: true });
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new SourceUnsafeError();
  return file;
}
async function readMetadata(file: string): Promise<Record<string, unknown>> {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > MAX_METADATA_BYTES) throw new Error('Invalid metadata');
  const raw = await fs.readFile(file);
  if (raw.length > MAX_METADATA_BYTES) throw new Error('Invalid metadata');
  const parsed: unknown = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid metadata');
  return parsed as Record<string, unknown>;
}
function includeEngineDir(relative: string, skipAssets: boolean, hasTemplate: boolean, lovelive: boolean, activePreview?: string): boolean {
  const parts = relative.split('/');
  if (parts.includes('.webvideo-plus')) return false;
  if (parts[0] === 'assets' && parts[1]?.startsWith('beifeng-preview-') && parts[1] !== activePreview) return false;
  if (parts[0] !== 'game') return true;
  if (hasTemplate && parts[1] === 'template') return false;
  if (skipAssets && SKIPPED_ASSETS.has(parts[1] ?? '')) return false;
  if (skipAssets && lovelive && parts[1] === '3d' && parts.length >= 3 && parts[2] !== 'runtime') return false;
  return true;
}
function includeEngineFile(relative: string, skipAssets: boolean, hasTemplate: boolean, lovelive: boolean, activePreview?: string): boolean {
  const parts = relative.split('/');
  if (parts.includes('.webvideo-plus') || relative.toLowerCase().endsWith('.log')) return false;
  if (parts[0] === 'assets' && parts[1] === 'beifeng-preview-engine.js') return false;
  if (parts[0] === 'assets' && parts[1]?.startsWith('beifeng-preview-') && parts[1] !== activePreview) return false;
  if (parts[0] !== 'game') return true;
  if (hasTemplate && parts[1] === 'template') return false;
  if (skipAssets && SKIPPED_ASSETS.has(parts[1] ?? '')) return false;
  if (skipAssets && lovelive && parts[1] === '3d' && parts[2] !== 'runtime') return false;
  return true;
}
async function collectFiles(root: string, targetPrefix: string, includeDir: (relative: string) => boolean,
  include: (relative: string) => boolean, entries: CopyEntry[], count: { bytes: number }, maxFiles: number, maxBytes: number): Promise<void> {
  const walk = async (dir: string, relative: string): Promise<void> => {
    const children = await fs.readdir(dir, { withFileTypes: true });
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const child of children) {
      const next = relative ? `${relative}/${child.name}` : child.name;
      const source = path.join(dir, child.name);
      const info = await fs.lstat(source);
      if (info.isSymbolicLink()) throw new SourceUnsafeError();
      if (info.isDirectory()) { if (includeDir(next)) await walk(source, next); continue; }
      if (!info.isFile()) throw new SourceUnsafeError();
      if (!include(next)) continue;
      entries.push({ source, relative: `${targetPrefix}${next}`, size: info.size });
      count.bytes += info.size;
      if (entries.length > maxFiles) throw new SourceLimitError('maxFiles', entries.length, count.bytes);
      if (count.bytes > maxBytes) throw new SourceLimitError('maxBytes', entries.length, count.bytes);
    }
  };
  await walk(root, '');
}
async function exists(file: string, lstatFn: typeof fs.lstat): Promise<boolean> {
  try { await lstatFn(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function cleanupStage(root: string, stage: string, ops: Pick<CreateFsOps, 'lstat' | 'rm'>): Promise<boolean> {
  const relative = path.relative(root, stage);
  if (!relative.startsWith('.wvp-mcp-create-') || relative.includes(path.sep) || relative === '..' || path.isAbsolute(relative)) return false;
  try {
    const info = await ops.lstat(stage);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    await ops.rm(stage, { recursive: true, force: true });
    return true;
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}
async function copyEntries(stage: string, entries: CopyEntry[], ops: CreateFsOps | undefined): Promise<void> {
  let next = 0, failed = false;
  const worker = async () => {
    while (!failed && next < entries.length) {
      const entry = entries[next++]!;
      const sourceInfo = await fs.lstat(entry.source);
      if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw new SourceUnsafeError();
      const target = path.join(stage, ...entry.relative.split('/'));
      await (ops?.mkdir ?? fs.mkdir)(path.dirname(target), { recursive: true });
      await (ops?.copyFile ?? fs.copyFile)(entry.source, target, fs.constants.COPYFILE_EXCL);
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: 4 }, async () => { try { await worker(); } catch (error) { failed = true; throw error; } }));
  const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}
async function verifyProject(target: string, gameName: string, gameKey: string | undefined, ops: CreateFsOps | undefined) {
  const info = await (ops?.lstat ?? fs.lstat)(target);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Target is unsafe');
  for (const relative of ['index.html', 'webgal-engine.json', 'game/scene/start.txt', 'game/config.txt']) {
    const file = await resolveToolInputPath(target, relative, { expectedType: 'file', rejectSymlinkTarget: true });
    const entry = await (ops?.lstat ?? fs.lstat)(file);
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Critical project file is unsafe');
  }
  const raw = await (ops?.readFile ?? fs.readFile)(path.join(target, 'game', 'config.txt'));
  const values = parseConfigText(raw.toString('utf8').replace(/^\uFEFF/, '')).values;
  if (values.Game_name !== gameName || gameKey !== undefined && values.Game_key !== gameKey) throw new Error('Config verification failed');
  const detected = await detectProjectEngine(target);
  const descriptor = await readMetadata(path.join(target, 'webgal-engine.json'));
  return { configSha256: createHash('sha256').update(raw).digest('hex'),
    engine: { status: detected.id ? 'detected' as const : 'unknown' as const, family: detected.family,
      ...(detected.id ? { id: detected.id } : {}), ...(safeMetadata(descriptor.name) ? { name: safeMetadata(descriptor.name) } : {}),
      ...(detected.version ? { version: detected.version } : {}), ...(detected.webgalVersion ? { webgalVersion: detected.webgalVersion } : {}) } };
}

// A01/A03: installed templates provide the running shell; creation stays offline because service creation is tied to its gamesRoot.
export async function createProject(input: z.output<typeof createProjectInputSchema>, options: CreateProjectOptions = {}) {
  if (!isSafeVisibleName(input.gameDir)) return fail('INVALID_GAME_DIR', 'gameDir must be one safe visible directory name');
  const gameName = input.gameName.trim(), gameKey = input.gameKey?.trim();
  if (!gameName || gameName.length > 120 || /[;\r\n\0]/.test(gameName)) return fail('INVALID_GAME_NAME', 'gameName is invalid');
  if (gameKey !== undefined && (gameKey.length > 120 || /[;\r\n\0]/.test(gameKey))) return fail('INVALID_GAME_KEY', 'gameKey is invalid');
  if (input.engine !== 'official' && !isSafeVisibleName(input.engine)) return fail('INVALID_ENGINE', 'engine key is invalid');
  if (input.templateDir !== undefined && input.templateDir !== '__default__' && !isSafeVisibleName(input.templateDir)) return fail('INVALID_TEMPLATE', 'templateDir is invalid');
  let state: ConfigState;
  try { state = options.configState ?? await loadLocalConfig(options); }
  catch (error) { return fail('CONFIG_INVALID', error instanceof ConfigError ? error.message : 'Local configuration is invalid'); }
  if (state.status === 'unconfigured') return fail('UNCONFIGURED', 'Local configuration is required');
  if (!state.config.installRoot) return fail('INSTALL_ROOT_UNCONFIGURED', 'installRoot is required to create a project');
  let root: ProjectRoot | undefined;
  if (input.rootId) {
    root = state.config.projectRoots.find((item) => item.id === input.rootId);
    if (!root) return fail('UNAUTHORIZED_PATH', 'Root ID is not configured');
    if (root.kind !== 'collection') return fail('PROJECT_ROOT_NOT_COLLECTION', 'Project creation requires a collection root');
  } else {
    const roots = state.config.projectRoots.filter((item) => item.kind === 'collection');
    if (!roots.length) return fail('NO_COLLECTION_ROOT', 'No collection root is configured');
    if (roots.length > 1) return fail('AMBIGUOUS_PROJECT_ROOT', 'Specify one collection root ID', false, 'not_applied',
      { availableCollectionRootIds: roots.map((item) => item.id) });
    root = roots[0]!;
  }
  const authorizer = createPathAuthorizer(state);
  let target: string;
  try { target = await authorizer.projectWrite(root.id, input.gameDir); }
  catch { return fail('PROJECT_NOT_WRITABLE', 'Target project directory is not authorized for writing'); }
  const offline = await assertOfflineForWrite(state, options, options.fsOps);
  if (!offline.ok) return offlineError(offline);
  const lstatFn = options.fsOps?.lstat ?? fs.lstat;
  try { if (await exists(target, lstatFn)) return fail('PROJECT_ALREADY_EXISTS', 'Target project already exists'); }
  catch { return fail('PROJECT_NOT_WRITABLE', 'Target project cannot be inspected'); }
  let engineDir: string;
  try { engineDir = input.engine === 'official' ? await authorizer.installOfficialTemplateDir() : await authorizer.installDerivativeEngineDir(input.engine); }
  catch (error) { return fail(isMissing(error) ? 'ENGINE_NOT_FOUND' : 'UNSAFE_TEMPLATE_SOURCE', 'Engine template is missing or unsafe'); }
  let descriptor: Record<string, unknown>;
  try {
    await Promise.all(['game/config.txt', 'index.html'].map((relative) => requiredSourceFile(engineDir, relative)));
    descriptor = await readMetadata(await requiredSourceFile(engineDir, 'webgal-engine.json'));
  } catch { return fail('ENGINE_INVALID', 'Engine template is missing required regular files or metadata'); }
  let templateDir: string | undefined;
  if (input.templateDir) {
    try { templateDir = input.templateDir === '__default__' ? await authorizer.installDefaultUiTemplateDir() : await authorizer.installUiTemplateDir(input.templateDir); }
    catch (error) { return fail(isMissing(error) ? 'TEMPLATE_NOT_FOUND' : 'UNSAFE_TEMPLATE_SOURCE', 'UI template is missing or unsafe'); }
  }
  let activePreview: string | undefined;
  try {
    const file = await requiredSourceFile(engineDir, 'beifeng-preview.html');
    if ((await fs.lstat(file)).size <= MAX_METADATA_BYTES) activePreview = /assets\/(beifeng-preview-[a-f0-9]+)\//.exec(await fs.readFile(file, 'utf8'))?.[1];
  } catch { /* Optional preview metadata. */ }
  const maxFiles = options.maxFiles ?? MAX_CREATE_FILES, maxBytes = options.maxBytes ?? MAX_CREATE_BYTES;
  const entries: CopyEntry[] = [], count = { bytes: 0 };
  try {
    const isLoveLive = descriptor.id === 'webgal-lovelive.lovelive';
    await collectFiles(
      engineDir,
      '',
      (relative) => includeEngineDir(relative, input.skipAssets, !!templateDir, isLoveLive, activePreview),
      (relative) => includeEngineFile(relative, input.skipAssets, !!templateDir, isLoveLive, activePreview),
      entries,
      count,
      maxFiles,
      maxBytes,
    );
    if (templateDir) await collectFiles(templateDir, 'game/template/', () => true, () => true, entries, count, maxFiles, maxBytes);
  } catch (error) {
    if (error instanceof SourceLimitError) return fail('TEMPLATE_TOO_LARGE_FOR_FULL_COPY', 'Selected template exceeds the copy limits', false,
      'not_applied', { limitExceeded: error.limitExceeded, scannedFileCount: error.scannedFileCount, scannedBytes: error.scannedBytes,
        maxFiles, maxBytes, recommendedSkipAssets: true });
    return fail('UNSAFE_TEMPLATE_SOURCE', 'Template source contains an unsafe or unreadable entry');
  }
  const stageName = `.wvp-mcp-create-${randomUUID()}`;
  let stage: string;
  try { stage = await authorizer.projectWrite(root.id, stageName); }
  catch { return fail('PROJECT_NOT_WRITABLE', 'Staging directory is not authorized for writing'); }
  const ops = options.fsOps;
  let renameAttempted = false;
  try {
    await (ops?.mkdir ?? fs.mkdir)(stage);
    await copyEntries(stage, entries, ops);
    const configFile = path.join(stage, 'game', 'config.txt');
    await fs.chmod(configFile, 0o666);
    for (const dir of STANDARD_DIRS) await (ops?.mkdir ?? fs.mkdir)(path.join(stage, 'game', dir), { recursive: true });
    const startFile = path.join(stage, 'game', 'scene', 'start.txt');
    if (input.skipAssets || !(await exists(startFile, lstatFn))) await fs.writeFile(startFile, ':;\n');
    const raw = await (ops?.readFile ?? fs.readFile)(configFile);
    const hasBom = raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const original = raw.subarray(hasBom ? 3 : 0).toString('utf8');
    const parsedValues = parseConfigText(original).values;
    const updates: Record<string, string> = { Game_name: gameName };
    if (gameKey !== undefined) updates.Game_key = gameKey;
    if (input.skipAssets) for (const key of ['Title_img', 'Title_bgm', 'Game_Logo']) {
      if (Object.hasOwn(parsedValues, key)) updates[key] = '';
    }
    const edited = applyConfigUpdates(original, detectLineEnding(original), updates);
    await fs.writeFile(configFile, encodeUtf8WithBom(edited.afterText, hasBom));
    if (await exists(target, lstatFn)) throw Object.assign(new Error('Target project exists'), { code: 'EEXIST' });
    renameAttempted = true;
    await retryRename(stage, target, ops?.rename ?? fs.rename);
  } catch (error) {
    let targetExists: boolean;
    try { targetExists = await exists(target, lstatFn); }
    catch { return fail('POST_WRITE_VERIFY_FAILED', 'Project target cannot be inspected after a write error', false, 'unknown_needs_recheck'); }
    if (targetExists && renameAttempted) {
      let stageExists: boolean;
      try { stageExists = await exists(stage, lstatFn); }
      catch { return fail('POST_WRITE_VERIFY_FAILED', 'Project staging state cannot be inspected', false, 'unknown_needs_recheck'); }
      if (stageExists) {
        const cleaned = await cleanupStage(root.path, stage, { lstat: lstatFn, rm: ops?.rm ?? fs.rm });
        return cleaned ? fail('PROJECT_ALREADY_EXISTS', 'Target project already exists')
          : fail('CREATE_PROJECT_FAILED', 'Project staging cleanup failed after a target conflict', false, 'partially_applied',
            { cleanupWarning: 'Staging directory may remain and requires manual inspection' });
      }
      try {
        const verified = await verifyProject(target, gameName, gameKey, ops);
        const cleaned = await cleanupStage(root.path, stage, { lstat: lstatFn, rm: ops?.rm ?? fs.rm });
        return structuredResult(createProjectOutputSchema, { projectId: makeProjectId(root, input.gameDir), rootId: root.id, gameDir: input.gameDir,
          gameName, variant: 'self_contained', engine: verified.engine, engineSource: input.engine, templateApplied: input.templateDir ?? 'engine_bundled',
          skipAssets: input.skipAssets, copiedFileCount: entries.length, copiedBytes: count.bytes, entryScenePath: 'start.txt', configRelativePath: 'game/config.txt',
          configSha256: verified.configSha256, appliedState: 'applied', retryable: false, serviceCheck: offline.serviceCheck,
          warnings: [...offline.warnings, 'Rename reported an error, but the project was verified on disk',
            ...(cleaned ? [] : ['Staging directory cleanup could not be confirmed'])],
          unverifiedReason: 'Only local critical files and the saved config SHA-256 were verified; editor reopening, asset loading, and player execution were not verified' });
      } catch { return fail('POST_WRITE_VERIFY_FAILED', 'Project state could not be verified after a write error', false, 'unknown_needs_recheck'); }
    }
    const cleaned = await cleanupStage(root.path, stage, { lstat: lstatFn, rm: ops?.rm ?? fs.rm });
    if (!cleaned) return fail('CREATE_PROJECT_FAILED', 'Project creation failed and staging cleanup failed', false, 'partially_applied',
      { cleanupWarning: 'Staging directory may remain and requires manual inspection' });
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTEMPTY')
      return fail('PROJECT_ALREADY_EXISTS', 'Target project already exists');
    return fail('CREATE_PROJECT_FAILED', 'Project creation failed; staging was removed', true);
  }
  let verified: Awaited<ReturnType<typeof verifyProject>>;
  try { verified = await verifyProject(target, gameName, gameKey, ops); }
  catch { return fail('POST_WRITE_VERIFY_FAILED', 'Saved project could not be verified', false, 'unknown_needs_recheck'); }
  return structuredResult(createProjectOutputSchema, {
    projectId: makeProjectId(root, input.gameDir), rootId: root.id, gameDir: input.gameDir, gameName, variant: 'self_contained',
    engine: verified.engine, engineSource: input.engine, templateApplied: input.templateDir ?? 'engine_bundled', skipAssets: input.skipAssets,
    copiedFileCount: entries.length, copiedBytes: count.bytes, entryScenePath: 'start.txt', configRelativePath: 'game/config.txt',
    configSha256: verified.configSha256, appliedState: 'applied', retryable: false, serviceCheck: offline.serviceCheck,
    warnings: [...offline.warnings, ...(input.skipAssets ? ['Bundled default media assets were skipped; use authorized sharedAssetRoots or upload_asset to add them as needed'] : [])],
    unverifiedReason: 'Only local critical files and the saved config SHA-256 were verified; editor reopening, asset loading, and player execution were not verified',
  });
}
