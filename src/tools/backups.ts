import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { createPathAuthorizer, resolveToolInputPath, sanitizeLocalHttpText } from '../security/index.js';
import { diffConfigValues, parseConfigText } from '../webgal/config-editor.js';
import { parseWebgalScript } from '../webgal/script-parser.js';
import { diffTextLines } from '../webgal/text-diff.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { diffDiagnostics, postValidationSchema } from './scene-planning.js';
import { businessError, structuredResult } from './results.js';
import { validateParsedScript } from './script-validation.js';
import { assertOfflineForWrite, appliedStateSchema, detectLineEnding, encodeUtf8WithBom, executeCreateTransaction,
  executeModifyTransaction, offlineError, serviceCheckSchema, sha256Buffer, transactionError, UNVERIFIED_OFFLINE_WRITE_REASON } from './write-transaction.js';

const MAX_BACKUP_BYTES = 24 * 1024 * 1024;
const MAX_CURRENT_SCENE_BYTES = 8 * 1024 * 1024;
const MAX_CURRENT_CONFIG_BYTES = 1024 * 1024;
type BackupKind = 'scene' | 'config' | 'storySet' | 'music';
type BackupData = { schemaVersion?: number; id?: string; kind?: string; label?: string; path?: string;
  createdAt?: string; existed?: boolean; before?: unknown; after?: unknown; beforeHasBom?: boolean;
  fileCount?: unknown; source?: string };
type LoadedBackup = { backupId: string; backupRelativePath: string; kind: BackupKind; label: string;
  projectRelativePath: string; scenePath?: string; createdAt: string; restorable: boolean;
  nonRestorableReason?: string; fileCount?: number; sizeBytes: number; source: 'mcp' | 'webvideo_plus';
  before?: string; beforeHasBom?: boolean; raw: BackupData };

export const listBackupsInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  kind: z.enum(['all', 'scene', 'config', 'storySet', 'music']).default('all').describe('Backup kind filter'),
  scenePath: z.string().min(1).optional().describe('Optional scene path relative to game/scene'),
  includeInvalid: z.boolean().default(false).describe('Include malformed or cross-project backup entries'),
  offset: z.number().int().min(0).default(0).describe('Zero-based backup offset'),
  limit: z.number().int().min(1).max(200).default(50).describe('Maximum backups per page'),
});
export const previewRestoreDiffInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  backupId: z.string().min(1).describe('Backup ID returned by list_backups'),
  offset: z.number().int().min(0).default(0).describe('Zero-based hunk offset'),
  limit: z.number().int().min(1).max(200).default(50).describe('Maximum hunks per page'),
});
export const restoreBackupInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  backupId: z.string().min(1).describe('Backup ID returned by list_backups'),
  expectedCurrentSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe('Current raw-byte SHA-256 required when target exists'),
  expectTargetMissing: z.boolean().default(false).describe('Require a missing target and recreate it exclusively'),
  label: z.string().min(1).max(120).optional().describe('Label for the safety backup created before restore'),
});

const lineEndingSchema = z.enum(['crlf', 'lf', 'mixed', 'none']);
const backupEntrySchema = z.object({ backupId: z.string(), backupRelativePath: z.string(),
  kind: z.enum(['scene', 'config', 'storySet', 'music']).optional(),
  label: z.string().optional(), projectRelativePath: z.string().optional(), scenePath: z.string().optional(),
  fileCount: z.number().int().optional(), sizeBytes: z.number().int().optional(),
  createdAt: z.string().optional(), restorable: z.boolean(), nonRestorableReason: z.string().optional(),
  valid: z.boolean(), reasonCode: z.string().optional(), source: z.enum(['mcp', 'webvideo_plus']).optional() });
export const listBackupsOutputSchema = z.object({ projectId: z.string(), total: z.number().int(),
  invalidCount: z.number().int(), offset: z.number().int(),
  limit: z.number().int(), truncated: z.boolean(), nextOffset: z.number().int().optional(), scanTruncated: z.boolean(),
  warnings: z.array(z.string()), backups: z.array(backupEntrySchema) });
const textHunkSchema = z.object({ hunkIndex: z.number().int(), startLineBefore: z.number().int(), endLineBefore: z.number().int(),
  startLineAfter: z.number().int(), endLineAfter: z.number().int(), beforeText: z.string(), afterText: z.string() });
const configDiffSchema = z.object({ addedKeys: z.array(z.string()), modifiedKeys: z.array(z.string()), removedKeys: z.array(z.string()) });
export const previewRestoreDiffOutputSchema = z.object({
  projectId: z.string(), backupId: z.string(), kind: z.enum(['scene', 'config']),
  label: z.string(), createdAt: z.string(), projectRelativePath: z.string(),
  scenePath: z.string().optional(), targetExists: z.boolean(), currentSha256: z.string().optional(),
  currentHasBom: z.boolean().optional(), currentLineEnding: lineEndingSchema.optional(),
  restoredHasBom: z.boolean(), restoredLineEnding: lineEndingSchema, changed: z.boolean(),
  hunksTotal: z.number().int(), offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(),
  nextOffset: z.number().int().optional(), hunks: z.array(textHunkSchema), unifiedDiff: z.string(),
  diffTruncated: z.boolean(), postValidation: postValidationSchema.optional(), configDiff: configDiffSchema.optional(),
  warnings: z.array(z.string()), unverifiedReason: z.string(),
});
export const restoreBackupOutputSchema = z.object({
  projectId: z.string(), backupId: z.string(), kind: z.enum(['scene', 'config']), projectRelativePath: z.string(),
  scenePath: z.string().optional(), changed: z.boolean(), appliedState: appliedStateSchema,
  retryable: z.boolean(), sha256: z.string().optional(), previousSha256: z.string().optional(), sizeBytes: z.number().int().optional(),
  hasBom: z.boolean(), lineEnding: lineEndingSchema,
  safetyBackupId: z.string().optional(), safetyBackupRelativePath: z.string().optional(), serviceCheck: serviceCheckSchema,
  warnings: z.array(z.string()), unverifiedReason: z.string(),
});

function safeLabel(label: string): string {
  return sanitizeLocalHttpText(label.replace(/[\x00-\x1f\x7f]/g, ' ').trim()).slice(0, 120);
}
function validBackupId(value: string): boolean {
  if (!/^(?:config\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) return false;
  const leaf = value.split('/').at(-1)!;
  return !leaf.includes('..') && !/[. ]$/.test(leaf) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf);
}
function projectRelative(context: { identity: { relativeDir: string } }, relative: string): string {
  return context.identity.relativeDir ? `${context.identity.relativeDir}/${relative}` : relative;
}
function backupLocation(projectDir: string, kind: 'scene' | 'config') {
  const id = randomUUID();
  const backupId = kind === 'config' ? `config/${id}` : id;
  const backupRelativePath = `.webvideo-plus/backups/${backupId}.json`;
  return { backupId, backupRelativePath, backupPath: path.join(projectDir, ...backupRelativePath.split('/')), id };
}
function bytesText(raw: Buffer) {
  const hasBom = raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  return { text: raw.subarray(hasBom ? 3 : 0).toString('utf8'), hasBom };
}
export class BackupSizeError extends Error {
  constructor() { super('Backup exceeds the 24 MiB size limit'); }
}
export function makeBackupRecord(input: { id: string; kind: 'scene' | 'config'; label: string; projectDir: string;
  projectRelativePath: string; beforeBytes: Buffer; afterBytes: Buffer }) {
  const before = bytesText(input.beforeBytes), after = bytesText(input.afterBytes);
  const data = { schemaVersion: 1, id: input.id, kind: input.kind, label: safeLabel(input.label),
    path: `games/${path.basename(input.projectDir)}/${input.projectRelativePath.replace(/\\/g, '/')}`,
    createdAt: new Date().toISOString(), existed: true, before: before.text, after: after.text,
    beforeHasBom: before.hasBom, source: 'webgal-beifengmao-mcp' };
  return Buffer.from(JSON.stringify(data, null, 2), 'utf8');
}
export function prepareBackup(projectDir: string, kind: 'scene' | 'config', label: string,
  projectRelativePath: string, beforeBytes: Buffer, afterBytes: Buffer) {
  const location = backupLocation(projectDir, kind);
  const backupBytes = makeBackupRecord({ id: location.id, kind, label, projectDir,
    projectRelativePath, beforeBytes, afterBytes });
  if (backupBytes.length > MAX_BACKUP_BYTES) throw new BackupSizeError();
  return { ...location, backupBytes };
}

class BackupError extends Error {
  constructor(readonly code: 'BACKUP_INVALID' | 'BACKUP_NOT_FOUND' | 'BACKUP_KIND_UNSUPPORTED', message: string) { super(message); }
}
function validateGamePath(projectDir: string, rawPath: unknown) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('games/')) throw new BackupError('BACKUP_INVALID', 'Backup path is invalid');
  const parts = rawPath.split('/');
  const gameDir = parts[1] ?? '';
  const expected = path.basename(projectDir);
  const sameGame = process.platform === 'win32' ? gameDir.toLowerCase() === expected.toLowerCase() : gameDir === expected;
  if (!sameGame || parts.length < 3) throw new BackupError('BACKUP_INVALID', 'Backup belongs to another project');
  return parts.slice(2).join('/');
}
async function loadBackup(projectDir: string, backupId: string): Promise<LoadedBackup> {
  if (!validBackupId(backupId)) throw new BackupError('BACKUP_INVALID', 'Backup ID is invalid');
  const backupRelativePath = `.webvideo-plus/backups/${backupId}.json`;
  let file: string;
  try { file = await resolveToolInputPath(projectDir, backupRelativePath, { expectedType: 'file' }); }
  catch { throw new BackupError('BACKUP_NOT_FOUND', 'Backup does not exist or is not authorized'); }
  let raw: Buffer;
  try {
    if ((await stat(file)).size > MAX_BACKUP_BYTES) throw new Error('too large');
    raw = await readFile(file);
    if (raw.length > MAX_BACKUP_BYTES) throw new Error('too large');
  } catch { throw new BackupError('BACKUP_INVALID', 'Backup cannot be read within the size limit'); }
  let data: BackupData;
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    data = parsed as BackupData;
  } catch { throw new BackupError('BACKUP_INVALID', 'Backup JSON is invalid'); }
  const rel = validateGamePath(projectDir, data.path);
  try { await resolveToolInputPath(projectDir, rel, { allowMissing: true }); }
  catch { throw new BackupError('BACKUP_INVALID', 'Backup target path is unsafe'); }
  let kind: BackupKind;
  if (rel === 'game/scene' && data.kind === 'storySet') kind = 'storySet';
  else if (rel === 'video-project.json' && data.kind === 'music') kind = 'music';
  else if (rel === 'game/config.txt' && (data.kind === 'config' || !data.kind)) kind = 'config';
  else if (rel.startsWith('game/scene/') && rel.toLowerCase().endsWith('.txt') && (data.kind === 'scene' || !data.kind)) kind = 'scene';
  else throw new BackupError('BACKUP_INVALID', 'Backup kind or target path is inconsistent');
  if (kind === 'scene' && rel.split('/').some((part) => part.startsWith('.'))) throw new BackupError('BACKUP_INVALID', 'Hidden scene path is unsupported');
  if ((kind === 'scene' || kind === 'config') && typeof data.before !== 'string') throw new BackupError('BACKUP_INVALID', 'Backup has no restorable before text');
  const createdAt = typeof data.createdAt === 'string' && Number.isFinite(Date.parse(data.createdAt)) ? data.createdAt : '';
  const label = typeof data.label === 'string' ? safeLabel(data.label) : '';
  const fileCount = typeof data.fileCount === 'number' && Number.isSafeInteger(data.fileCount) && data.fileCount >= 0 ? data.fileCount : undefined;
  const nonRestorableReason = kind === 'storySet'
    ? 'Multi-file storySet backups cannot be restored by single-file restore_backup; use WebVideo+ backup panel'
    : kind === 'music' ? 'Music timeline backups are outside single-file scene/config restore scope' : undefined;
  const source: 'mcp' | 'webvideo_plus' = data.source === 'webgal-beifengmao-mcp' ? 'mcp' : 'webvideo_plus';
  return { backupId, backupRelativePath, kind, label, projectRelativePath: rel,
    ...(kind === 'scene' ? { scenePath: rel.slice('game/scene/'.length) } : {}),
    createdAt, restorable: kind === 'scene' || kind === 'config',
    ...(nonRestorableReason ? { nonRestorableReason } : {}),
    ...(fileCount !== undefined ? { fileCount } : {}), sizeBytes: raw.length, source,
    ...(typeof data.before === 'string' ? { before: data.before } : {}),
    ...(typeof data.beforeHasBom === 'boolean' ? { beforeHasBom: data.beforeHasBom } : {}), raw: data };
}
function backupError(error: unknown) {
  if (error instanceof BackupError) return businessError(error.code, error.message);
  return businessError('BACKUP_INVALID', 'Backup could not be read safely');
}
function restoreBytes(backup: LoadedBackup, currentHasBom?: boolean): Buffer {
  const value = backup.before!;
  const hadLeadingBom = value.startsWith('\uFEFF');
  const text = hadLeadingBom ? value.slice(1) : value;
  const hasBom = backup.beforeHasBom ?? (hadLeadingBom || currentHasBom || false);
  return encodeUtf8WithBom(text, hasBom);
}
async function readCurrent(projectDir: string, backup: LoadedBackup) {
  let file: string;
  try { file = await resolveToolInputPath(projectDir, backup.projectRelativePath, { allowMissing: true }); }
  catch { throw new BackupError('BACKUP_INVALID', 'Backup target is unsafe'); }
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new BackupError('BACKUP_INVALID', 'Backup target is not a regular file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false as const };
    throw new BackupError('BACKUP_INVALID', 'Backup target is not a regular file');
  }
  try {
    const max = backup.kind === 'config' ? MAX_CURRENT_CONFIG_BYTES : MAX_CURRENT_SCENE_BYTES;
    if ((await stat(file)).size > max) throw new Error('too large');
    const bytes = await readFile(file);
    if (bytes.length > max) throw new Error('too large');
    return { exists: true as const, bytes, ...bytesText(bytes), sha256: sha256Buffer(bytes) };
  } catch { throw new BackupError('BACKUP_INVALID', 'Current target cannot be read within the size limit'); }
}

export async function listBackups(input: z.output<typeof listBackupsInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  const ids: string[] = [];
  let scanTruncated = false;
  for (const directory of ['', 'config']) {
    const relative = `.webvideo-plus/backups${directory ? `/${directory}` : ''}`;
    let dir: string;
    try { dir = await resolveToolInputPath(context.projectDir, relative, { expectedType: 'directory' }); }
    catch (error) {
      if (error instanceof Error && error.message === 'Path does not exist') continue;
      return businessError('BACKUP_UNREADABLE', 'Backup directory is not authorized or cannot be read');
    }
    let children;
    try { children = await readdir(dir, { withFileTypes: true }); }
    catch { return businessError('BACKUP_UNREADABLE', 'Backup directory cannot be read'); }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (!child.isFile() || !child.name.endsWith('.json')) continue;
      if (ids.length >= 2000) { scanTruncated = true; break; }
      ids.push(`${directory ? 'config/' : ''}${child.name.slice(0, -5)}`);
    }
    if (scanTruncated) break;
  }
  const entries: z.output<typeof backupEntrySchema>[] = [];
  const filterScenePath = input.scenePath ? path.posix.normalize(input.scenePath.replace(/\\/g, '/')).replace(/^\.\//, '') : undefined;
  let invalidCount = 0;
  for (const backupId of ids) {
    try {
      const backup = await loadBackup(context.projectDir, backupId);
      if (input.kind !== 'all' && backup.kind !== input.kind) continue;
      if (filterScenePath && backup.scenePath !== filterScenePath) continue;
      entries.push({ backupId, backupRelativePath: backup.backupRelativePath, kind: backup.kind, label: backup.label,
        projectRelativePath: backup.projectRelativePath, ...(backup.scenePath ? { scenePath: backup.scenePath } : {}),
        ...(backup.fileCount !== undefined ? { fileCount: backup.fileCount } : {}), sizeBytes: backup.sizeBytes,
        createdAt: backup.createdAt, restorable: backup.restorable,
        ...(backup.nonRestorableReason ? { nonRestorableReason: backup.nonRestorableReason } : {}),
        valid: true, source: backup.source });
    } catch (error) {
      invalidCount++;
      if (!input.includeInvalid || input.kind !== 'all' || filterScenePath) continue;
      entries.push({ backupId: sanitizeLocalHttpText(backupId),
        backupRelativePath: `.webvideo-plus/backups/${sanitizeLocalHttpText(backupId)}.json`,
        restorable: false, valid: false, reasonCode: error instanceof BackupError ? error.code : 'BACKUP_INVALID' });
    }
  }
  entries.sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0) || a.backupId.localeCompare(b.backupId));
  const total = entries.length, selected = entries.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + selected.length;
  const warnings: string[] = [];
  if (scanTruncated) warnings.push('Backup scan stopped after 2000 files');
  if (invalidCount > 0 && !input.includeInvalid) warnings.push(`${invalidCount} invalid or foreign backup file(s) omitted; set includeInvalid: true to list them`);
  return structuredResult(listBackupsOutputSchema, { projectId: input.projectId, total, invalidCount, offset: input.offset, limit: input.limit,
    truncated: nextOffset < total, ...(nextOffset < total ? { nextOffset } : {}), scanTruncated, warnings, backups: selected });
}

export async function previewRestoreDiff(input: z.output<typeof previewRestoreDiffInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  let backup: LoadedBackup;
  try { backup = await loadBackup(context.projectDir, input.backupId); } catch (error) { return backupError(error); }
  if (!backup.restorable) return businessError('BACKUP_KIND_UNSUPPORTED', 'This backup kind cannot be restored as one file');
  let current: Awaited<ReturnType<typeof readCurrent>>;
  try { current = await readCurrent(context.projectDir, backup); } catch (error) { return backupError(error); }
  const restored = restoreBytes(backup, current.exists ? current.hasBom : undefined);
  const restoredMeta = bytesText(restored);
  const restoredText = restoredMeta.text;
  const currentText = current.exists ? current.text : '';
  const diff = diffTextLines(currentText.replace(/\r\n|\r/g, '\n'),
    restoredText.replace(/\r\n|\r/g, '\n'),
    backup.projectRelativePath, { offset: input.offset, limit: input.limit });
  const family = backup.kind === 'scene' ? (await detectProjectEngine(context.projectDir)).family : undefined;
  const checkedBefore = family ? validateParsedScript(parseWebgalScript(currentText), family).diagnostics : [];
  const checkedAfter = family ? validateParsedScript(parseWebgalScript(restoredText), family).diagnostics : [];
  const counts = diffDiagnostics(checkedBefore, checkedAfter);
  const postValidation = family ? { valid: !checkedAfter.some((d) => d.severity === 'error'),
    errorCount: checkedAfter.filter((d) => d.severity === 'error').length,
    warningCount: checkedAfter.filter((d) => d.severity === 'warning').length, ...counts } : undefined;
  const configDiff = backup.kind === 'config'
    ? diffConfigValues(parseConfigText(currentText).values, parseConfigText(restoredText).values) : undefined;
  const safeConfigDiff = configDiff && { addedKeys: configDiff.addedKeys.map((key) => sanitizeLocalHttpText(key)),
    modifiedKeys: configDiff.modifiedKeys.map((key) => sanitizeLocalHttpText(key)),
    removedKeys: configDiff.removedKeys.map((key) => sanitizeLocalHttpText(key)) };
  return structuredResult(previewRestoreDiffOutputSchema, { projectId: input.projectId, backupId: input.backupId,
    kind: backup.kind as 'scene' | 'config', label: backup.label, createdAt: backup.createdAt,
    projectRelativePath: backup.projectRelativePath,
    ...(backup.scenePath ? { scenePath: backup.scenePath } : {}), targetExists: current.exists,
    ...(current.exists ? { currentSha256: current.sha256, currentHasBom: current.hasBom, currentLineEnding: detectLineEnding(currentText) } : {}),
    restoredHasBom: restoredMeta.hasBom, restoredLineEnding: detectLineEnding(restoredText),
    changed: !current.exists || !current.bytes.equals(restored), ...diff,
    ...(postValidation ? { postValidation } : {}), ...(safeConfigDiff ? { configDiff: safeConfigDiff } : {}),
    unverifiedReason: 'Preview compares saved disk bytes against the backup snapshot only; unsaved editor buffers and runtime rendering are unverified' });
}

export async function restoreBackup(input: z.output<typeof restoreBackupInputSchema>, options: DiscoveryOptions = {}) {
  if (!!input.expectedCurrentSha256 === input.expectTargetMissing) return businessError('INVALID_ARGUMENTS', 'Specify exactly one of expectedCurrentSha256 or expectTargetMissing', false, { appliedState: 'not_applied' });
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  let backup: LoadedBackup;
  try { backup = await loadBackup(context.projectDir, input.backupId); } catch (error) { return backupError(error); }
  if (!backup.restorable) return businessError('BACKUP_KIND_UNSUPPORTED', 'This backup kind cannot be restored as one file', false, { appliedState: 'not_applied' });
  const authorizer = createPathAuthorizer(context.state);
  let targetPath: string;
  try { targetPath = await authorizer.projectWrite(context.identity.rootId, projectRelative(context, backup.projectRelativePath)); }
  catch { return businessError('BACKUP_INVALID', 'Backup target is not writable', false, { appliedState: 'not_applied' }); }
  const offline = await assertOfflineForWrite(context.state, options);
  if (!offline.ok) return offlineError(offline);
  let current: Awaited<ReturnType<typeof readCurrent>>;
  try { current = await readCurrent(context.projectDir, backup); } catch (error) { return backupError(error); }
  if (current.exists && input.expectTargetMissing) return businessError('TARGET_ALREADY_EXISTS', 'Restore target already exists', false, { appliedState: 'not_applied' });
  if (!current.exists && input.expectedCurrentSha256) return businessError('TARGET_NOT_FOUND', 'Restore target is missing', false, { appliedState: 'not_applied' });
  if (current.exists && current.sha256 !== input.expectedCurrentSha256?.toLowerCase()) return businessError('SHA256_MISMATCH', 'Current target differs from expected SHA-256', true, { appliedState: 'not_applied' });
  const intendedBytes = restoreBytes(backup, current.exists ? current.hasBom : undefined);
  const intendedMeta = bytesText(intendedBytes);
  const intendedLineEnding = detectLineEnding(intendedMeta.text);
  const common = { projectId: input.projectId, backupId: input.backupId, kind: backup.kind as 'scene' | 'config',
    projectRelativePath: backup.projectRelativePath, ...(backup.scenePath ? { scenePath: backup.scenePath } : {}),
    serviceCheck: offline.serviceCheck, unverifiedReason: UNVERIFIED_OFFLINE_WRITE_REASON };
  if (current.exists && current.bytes.equals(intendedBytes)) return structuredResult(restoreBackupOutputSchema, {
    ...common, changed: false, appliedState: 'not_applied', retryable: false, sha256: current.sha256,
    previousSha256: current.sha256, sizeBytes: current.bytes.length,
    hasBom: current.hasBom, lineEnding: detectLineEnding(current.text), warnings: offline.warnings });
  if (!current.exists) {
    const tx = await executeCreateTransaction({ targetPath, intendedBytes, alreadyExistsCode: 'TARGET_ALREADY_EXISTS',
      authorizer, rootId: context.identity.rootId, targetProjectRelativePath: projectRelative(context, backup.projectRelativePath) });
    if (!tx.ok) return transactionError(tx);
    return structuredResult(restoreBackupOutputSchema, { ...common, changed: true, appliedState: tx.appliedState,
      retryable: false, sha256: tx.sha256, sizeBytes: tx.sizeBytes,
      hasBom: intendedMeta.hasBom, lineEnding: intendedLineEnding, warnings: [...offline.warnings, ...tx.warnings] });
  }
  let safety: ReturnType<typeof prepareBackup>;
  try { safety = prepareBackup(context.projectDir, backup.kind as 'scene' | 'config', input.label ?? `回滚：${backup.label}`,
    backup.projectRelativePath, current.bytes, intendedBytes); }
  catch { return businessError('BACKUP_TOO_LARGE', 'Safety backup exceeds the 24 MiB limit', false, { appliedState: 'not_applied' }); }
  const tx = await executeModifyTransaction({ targetPath, expectedSha256: current.sha256, intendedBytes,
    backupPath: safety.backupPath, backupBytes: safety.backupBytes, backupId: safety.backupId,
    backupRelativePath: safety.backupRelativePath, backupProjectRelativePath: projectRelative(context, safety.backupRelativePath),
    authorizer, rootId: context.identity.rootId });
  if (!tx.ok) return transactionError(tx);
  return structuredResult(restoreBackupOutputSchema, { ...common, changed: true, appliedState: tx.appliedState,
    retryable: false, sha256: tx.sha256, previousSha256: current.sha256, sizeBytes: tx.sizeBytes,
    hasBom: intendedMeta.hasBom, lineEnding: intendedLineEnding,
    safetyBackupId: tx.backupId, safetyBackupRelativePath: tx.backupRelativePath,
    warnings: [...offline.warnings, ...tx.warnings] });
}
