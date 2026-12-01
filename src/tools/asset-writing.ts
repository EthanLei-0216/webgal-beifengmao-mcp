import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { createPathAuthorizer, isSafeVisibleName, resolveToolInputPath } from '../security/index.js';
import { ASSET_CATEGORIES, type AssetCategory } from './config-assets.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';
import { appliedStateSchema, assertOfflineForWrite, executeCreateFromFileTransaction, executeCreateTransaction,
  offlineError, serviceCheckSchema, transactionError, type WriteFsOps } from './write-transaction.js';

const MAX_INLINE_BYTES = 4 * 1024 * 1024;
const MAX_COPY_BYTES = 64 * 1024 * 1024;
const MAX_ANIMATION_BYTES = 1024 * 1024;
const image = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.svg'];
const visual = [...image, '.mp4', '.webm', '.mov', '.mkv'];
const extensions: Record<AssetCategory, readonly string[]> = {
  background: visual,
  figure: [...visual, '.json', '.jsonl', '.wmdl', '.moc', '.moc3', '.mtn', '.skel', '.atlas', '.bin', '.bytes', '.glb'],
  bgm: ['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.webm', '.opus'],
  vocal: ['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.webm', '.opus'],
  video: ['.mp4', '.webm', '.mov', '.mkv'],
  tex: image,
  animation: ['.json'],
  template: ['.json', '.scss', '.css', '.ttf', '.otf', '.woff', '.woff2', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg', '.txt'],
};
export type UploadAssetOptions = DiscoveryOptions & { maxCopyBytes?: number; maxInlineBytes?: number; fsOps?: WriteFsOps };

export const uploadAssetInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  category: z.enum(ASSET_CATEGORIES).describe('Target asset directory beneath game; scene is managed by create_scene/commit_scene_patch'),
  assetPath: z.string().min(1).max(240).describe('Target relative file path beneath game/<category>/; visible segments only, up to 8 levels deep'),
  source: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('shared_asset'), rootId: z.string().min(1).optional().describe('Configured sharedAssetRoots ID; specify exactly one of rootId or libraryId'),
      libraryId: z.string().min(1).optional().describe('Configured sharedAssetRoots libraryId; specify exactly one of rootId or libraryId'),
      relativePath: z.string().min(1).describe('Relative file path inside the authorized shared library') }),
    z.strictObject({ type: z.literal('project_asset'), projectId: z.string().min(1).describe('Authorized source project ID'),
      category: z.enum(ASSET_CATEGORIES).describe('Source asset category beneath game'),
      assetPath: z.string().min(1).describe('Relative asset path inside source game/<category>/') }),
    z.strictObject({ type: z.literal('inline_base64'), base64: z.string().min(1).describe('Base64-encoded file bytes; decoded size must be 1 byte to 4 MiB') }),
    z.strictObject({ type: z.literal('inline_text'), text: z.string().min(1).describe('UTF-8 text content without NUL bytes; encoded size must be 1 byte to 4 MiB') }),
  ]).describe('Authorized source file or bounded inline content'),
});
export const uploadAssetOutputSchema = z.object({
  projectId: z.string(), category: z.enum(ASSET_CATEGORIES), assetPath: z.string(), projectRelativePath: z.string(),
  sourceType: z.enum(['shared_asset', 'project_asset', 'inline_base64', 'inline_text']), extension: z.string(),
  sizeBytes: z.number().int(), sha256: z.string(), changed: z.literal(true), appliedState: appliedStateSchema,
  retryable: z.boolean(), serviceCheck: serviceCheckSchema, animationTableRegistered: z.boolean().optional(),
  warnings: z.array(z.string()), unverifiedReason: z.string(),
});

type PathCheck = { ok: true; value: string; extension: string } | { ok: false; code: string };
function checkAssetPath(category: AssetCategory, value: string): PathCheck {
  const normalized = value.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.length > 8 || parts.some((part) => !isSafeVisibleName(part))) return { ok: false, code: 'INVALID_ASSET_PATH' };
  if (parts[0]!.toLowerCase() === '__shared') return { ok: false, code: 'RESERVED_ASSET_PREFIX' };
  if (category === 'animation' && normalized.toLowerCase() === 'animationtable.json') return { ok: false, code: 'RESERVED_ASSET_FILE' };
  const extension = path.posix.extname(parts.at(-1)!).toLowerCase();
  if (!extension || !extensions[category].includes(extension)) return { ok: false, code: 'UNSUPPORTED_ASSET_EXTENSION' };
  return { ok: true, value: normalized, extension };
}
const fail = (code: string, message: string, retryable = false) => businessError(code, message, retryable, { appliedState: 'not_applied' });
const projectRelative = (relativeDir: string, relative: string) => relativeDir ? `${relativeDir}/${relative}` : relative;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' || /does not exist/.test(String(error));
async function sourceFileInfo(file: string, limit: number, lstatFn: typeof fs.lstat) {
  const info = await lstatFn(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('UNAUTHORIZED_SOURCE');
  if (!info.size) throw new Error('EMPTY_ASSET_REJECTED');
  if (info.size > limit) throw new Error('FILE_TOO_LARGE');
}
async function animationTableRegistered(projectDir: string, stem: string): Promise<boolean> {
  try {
    const file = await resolveToolInputPath(projectDir, 'game/animation/animationTable.json', { expectedType: 'file', rejectSymlinkTarget: true });
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > MAX_ANIMATION_BYTES) return false;
    const raw = await fs.readFile(file);
    if (raw.length > MAX_ANIMATION_BYTES) return false;
    const parsed: unknown = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    if (Array.isArray(parsed)) return parsed.some((entry) => entry === stem);
    if (parsed && typeof parsed === 'object') return Object.hasOwn(parsed, stem);
    return false;
  } catch { return false; }
}

// A05: assets are single files; editor registration and model dependency imports remain separate operations.
export async function uploadAsset(input: z.output<typeof uploadAssetInputSchema>, options: UploadAssetOptions = {}) {
  const checked = checkAssetPath(input.category, input.assetPath);
  if (!checked.ok) return fail(checked.code, 'Asset path or extension is invalid for this category');
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return context.error;
  const authorizer = createPathAuthorizer(context.state);
  const projectRelativePath = `game/${input.category}/${checked.value}`;
  const targetProjectRelativePath = projectRelative(context.identity.relativeDir, projectRelativePath);
  let targetPath: string;
  try { targetPath = await authorizer.projectWrite(context.identity.rootId, targetProjectRelativePath); }
  catch { return fail('ASSET_NOT_WRITABLE', 'Asset target is not authorized for writing'); }
  const offline = await assertOfflineForWrite(context.state, options, options.fsOps);
  if (!offline.ok) return offlineError(offline);
  const lstatFn = options.fsOps?.lstat ?? fs.lstat;
  try { await lstatFn(targetPath); return fail('ASSET_ALREADY_EXISTS', 'Asset already exists'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return fail('ASSET_NOT_WRITABLE', 'Asset target cannot be inspected'); }
  const inlineLimit = Math.min(options.maxInlineBytes ?? MAX_INLINE_BYTES, input.category === 'animation' ? MAX_ANIMATION_BYTES : MAX_INLINE_BYTES);
  const copyLimit = Math.min(options.maxCopyBytes ?? MAX_COPY_BYTES, input.category === 'animation' ? MAX_ANIMATION_BYTES : MAX_COPY_BYTES);
  let bytes: Buffer | undefined, sourcePath: string | undefined;
  if (input.source.type === 'inline_text') {
    if (input.source.text.includes('\0')) return fail('INVALID_TEXT_CONTENT', 'Inline text cannot contain NUL bytes');
    bytes = Buffer.from(input.source.text, 'utf8');
    if (bytes.length > inlineLimit) return fail('PAYLOAD_TOO_LARGE', 'Inline content exceeds the size limit; use an authorized shared asset source');
  } else if (input.source.type === 'inline_base64') {
    const compact = input.source.base64.replace(/[\r\n\t ]/g, '');
    if (!compact || compact.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return fail('INVALID_BASE64', 'Inline Base64 is malformed');
    const estimated = compact.length / 4 * 3 - (compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0);
    if (estimated > inlineLimit) return fail('PAYLOAD_TOO_LARGE', 'Inline content exceeds the size limit; use authorized sharedAssetRoots with shared_asset');
    bytes = Buffer.from(compact, 'base64');
    if (bytes.length > inlineLimit) return fail('PAYLOAD_TOO_LARGE', 'Inline content exceeds the size limit; use an authorized shared asset source');
  } else if (input.source.type === 'shared_asset') {
    if (Boolean(input.source.rootId) === Boolean(input.source.libraryId)) return fail('INVALID_ARGUMENTS', 'Specify exactly one shared rootId or libraryId');
    try {
      sourcePath = input.source.rootId
        ? await authorizer.sharedRead(input.source.rootId, input.source.relativePath, { expectedType: 'file', rejectSymlinkTarget: true })
        : await authorizer.sharedReadByLibraryId(input.source.libraryId!, input.source.relativePath, { expectedType: 'file', rejectSymlinkTarget: true });
    } catch (error) { return fail(isMissing(error) ? 'SOURCE_ASSET_NOT_FOUND' : 'UNAUTHORIZED_SOURCE', 'Shared asset is missing or unauthorized'); }
  } else {
    const sourceChecked = checkAssetPath(input.source.category, input.source.assetPath);
    if (!sourceChecked.ok) return fail(sourceChecked.code, 'Source asset path is invalid');
    const sourceContext = await sceneProjectContext(input.source.projectId, options);
    if (sourceContext.error) return fail('UNAUTHORIZED_SOURCE', 'Source project is not authorized');
    try { sourcePath = await resolveToolInputPath(sourceContext.projectDir,
      `game/${input.source.category}/${sourceChecked.value}`, { expectedType: 'file', rejectSymlinkTarget: true }); }
    catch (error) { return fail(isMissing(error) ? 'SOURCE_ASSET_NOT_FOUND' : 'UNAUTHORIZED_SOURCE', 'Source asset is missing or unauthorized'); }
    const same = process.platform === 'win32' ? sourcePath.toLowerCase() === targetPath.toLowerCase() : sourcePath === targetPath;
    if (same) return fail('ASSET_ALREADY_EXISTS', 'Source and target asset are the same file');
  }
  if (sourcePath) {
    try { await sourceFileInfo(sourcePath, copyLimit, lstatFn); }
    catch (error) {
      const code = (error as Error).message;
      return fail(['UNAUTHORIZED_SOURCE', 'EMPTY_ASSET_REJECTED', 'FILE_TOO_LARGE'].includes(code) ? code : isMissing(error) ? 'SOURCE_ASSET_NOT_FOUND' : 'UNAUTHORIZED_SOURCE', 'Source asset cannot be copied');
    }
  }
  if (bytes?.length === 0) return fail('EMPTY_ASSET_REJECTED', 'Zero-byte assets are not supported');
  if (input.category === 'animation') {
    try {
      bytes ??= await fs.readFile(sourcePath!);
      if (bytes.length > MAX_ANIMATION_BYTES) return fail('FILE_TOO_LARGE', 'Animation JSON exceeds the 1 MiB limit');
      const parsed: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(parsed)) throw new Error('Invalid animation');
    } catch { return fail('INVALID_ANIMATION_JSON', 'Animation asset must be a JSON array'); }
  }
  const tx = bytes
    ? await executeCreateTransaction({ targetPath, intendedBytes: bytes, alreadyExistsCode: 'ASSET_ALREADY_EXISTS',
      authorizer, rootId: context.identity.rootId, targetProjectRelativePath, fsOps: options.fsOps })
    : await executeCreateFromFileTransaction({ sourcePath: sourcePath!, targetPath, alreadyExistsCode: 'ASSET_ALREADY_EXISTS',
      maxBytes: copyLimit, authorizer, rootId: context.identity.rootId, targetProjectRelativePath, fsOps: options.fsOps });
  if (!tx.ok) return transactionError(tx);
  const warnings = [...offline.warnings, ...tx.warnings];
  let registered: boolean | undefined;
  if (input.category === 'animation') {
    registered = await animationTableRegistered(context.projectDir, checked.value.slice(0, -5));
    if (!registered) warnings.push('game/animation/animationTable.json was not modified; check_asset_dependencies may report this animation as unregistered until Terre refreshes it or an explicit later update');
  }
  if (input.category === 'figure' && ['.json', '.jsonl', '.wmdl'].includes(checked.extension))
    warnings.push('Single-file model upload does not import external .moc/.moc3, textures, motions, or expressions; add dependencies and recheck with inspect_model and check_asset_dependencies');
  return structuredResult(uploadAssetOutputSchema, { projectId: input.projectId, category: input.category, assetPath: checked.value,
    projectRelativePath, sourceType: input.source.type, extension: checked.extension, sizeBytes: tx.sizeBytes, sha256: tx.sha256,
    changed: true, appliedState: tx.appliedState, retryable: false, serviceCheck: offline.serviceCheck,
    ...(registered !== undefined ? { animationTableRegistered: registered } : {}), warnings,
    unverifiedReason: 'Only local disk bytes and post-write raw SHA-256 were verified; media decoding, player rendering, audio playback, editor refresh, and multi-file model completeness were not verified' });
}
