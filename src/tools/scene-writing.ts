import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { createPathAuthorizer, sanitizeLocalHttpText } from '../security/index.js';
import { applyConfigUpdates, ConfigEditError, parseConfigText } from '../webgal/config-editor.js';
import { applyPatches, planEdits, PlannerError, type EditOp } from '../webgal/scene-planner.js';
import { parseWebgalScript } from '../webgal/script-parser.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { diffDiagnostics, postValidationSchema, sceneEditSchema } from './scene-planning.js';
import { readSavedSceneFile } from './scene-reading.js';
import { businessError, structuredResult } from './results.js';
import { validateParsedScript } from './script-validation.js';
import { prepareBackup } from './backups.js';
import { applyLineEnding, appliedStateSchema, assertOfflineForWrite, detectLineEnding, encodeUtf8WithBom,
  executeCreateTransaction, executeModifyTransaction, offlineError, serviceCheckSchema, sha256Buffer, transactionError,
  type ServiceCheckStatus, UNVERIFIED_OFFLINE_WRITE_REASON } from './write-transaction.js';

const sha = z.string().regex(/^[a-fA-F0-9]{64}$/);
const label = z.string().min(1).max(120);
const MAX_SCENE_BYTES = 8 * 1024 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
export const commitScenePatchInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  scenePath: z.string().min(1).describe('Relative .txt scene path beneath game/scene'),
  expectedSha256: sha.describe('Required raw-byte SHA-256 from read_scene'),
  edits: z.array(sceneEditSchema).min(1).max(50).optional().describe('Local edit operations from plan_scene_patch'),
  fullText: z.string().max(MAX_SCENE_BYTES).refine((v) => !v.includes('\0')).optional().describe('Complete replacement scene text, up to 8 MiB'),
  baselineTruncated: z.boolean().optional().describe('Must be explicitly false for fullText; true is always rejected'),
  label: label.optional().describe('Backup label'),
  allowValidationErrors: z.boolean().default(false).describe('Allow new static script errors'),
});
export const createSceneInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  scenePath: z.string().min(1).describe('New relative .txt scene path beneath game/scene'),
  content: z.string().max(MAX_SCENE_BYTES).refine((v) => !v.includes('\0')).describe('Initial script text, up to 8 MiB'),
  lineEnding: z.enum(['crlf', 'lf']).optional().describe('Optional line ending to apply'),
  bom: z.boolean().default(false).describe('Write a UTF-8 BOM'),
  allowValidationErrors: z.boolean().default(false).describe('Allow static script errors'),
});
export const updateConfigInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  expectedSha256: sha.describe('Required raw-byte SHA-256 from read_config'),
  updates: z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean(), z.null()]))
    .refine((v) => Object.keys(v).length >= 1 && Object.keys(v).length <= 50).describe('One to fifty config key updates; null deletes a key'),
  label: label.optional().describe('Backup label'),
});
const writeBase = {
  projectId: z.string(), projectRelativePath: z.string(), changed: z.boolean(),
  appliedState: appliedStateSchema, retryable: z.boolean(),
  sha256: z.string(), previousSha256: z.string().optional(), sizeBytes: z.number().int(),
  backupId: z.string().optional(), backupRelativePath: z.string().optional(),
  serviceCheck: serviceCheckSchema, warnings: z.array(z.string()), unverifiedReason: z.string(),
};
export const commitScenePatchOutputSchema = z.object({ ...writeBase, scenePath: z.string(),
  hasBom: z.boolean(), lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']), postValidation: postValidationSchema });
export const createSceneOutputSchema = z.object({ ...writeBase, scenePath: z.string(),
  hasBom: z.boolean(), lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']), postValidation: postValidationSchema });
export const updateConfigOutputSchema = z.object({ ...writeBase,
  hasBom: z.boolean(), lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']),
  values: z.record(z.string(), z.string()),
  updatedKeys: z.array(z.string()), addedKeys: z.array(z.string()), removedKeys: z.array(z.string()) });

function normalized(text: string): string { return text.replace(/\r\n|\r/g, '\n'); }
function safeScenePath(input: string): string | undefined {
  const value = input.replace(/\\/g, '/');
  const parts = value.split('/');
  const name = parts.at(-1) ?? '';
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.')) || !/^[^.].*\.txt$/i.test(name)
    || name.slice(0, -4).length === 0) return undefined;
  return value;
}
function projectRelative(identity: { relativeDir: string }, relative: string) {
  return identity.relativeDir ? `${identity.relativeDir}/${relative}` : relative;
}
function scriptValidation(beforeText: string | undefined, afterText: string, family: Awaited<ReturnType<typeof detectProjectEngine>>['family']) {
  const before = beforeText === undefined ? [] : validateParsedScript(parseWebgalScript(normalized(beforeText)), family).diagnostics;
  const after = validateParsedScript(parseWebgalScript(normalized(afterText)), family).diagnostics;
  const counts = diffDiagnostics(before, after);
  return { valid: !after.some((d) => d.severity === 'error'),
    errorCount: after.filter((d) => d.severity === 'error').length,
    warningCount: after.filter((d) => d.severity === 'warning').length, ...counts };
}
function safeValues(values: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(values)) safe[sanitizeLocalHttpText(key)] = sanitizeLocalHttpText(value);
  return safe;
}
function commonResult(projectId: string, projectRelativePath: string, serviceCheck: ServiceCheckStatus, warnings: string[]) {
  return { projectId, projectRelativePath, serviceCheck, warnings, unverifiedReason: UNVERIFIED_OFFLINE_WRITE_REASON };
}

export async function commitScenePatch(input: z.output<typeof commitScenePatchInputSchema>, options: DiscoveryOptions = {}) {
  if (input.baselineTruncated) return businessError('TRUNCATED_BASELINE_REJECTED', 'A truncated scene cannot be used as a full write baseline', false, { appliedState: 'not_applied' });
  if (!!input.edits === (input.fullText !== undefined) || input.fullText !== undefined && input.baselineTruncated !== false)
    return businessError('INVALID_ARGUMENTS', 'Specify exactly one of edits or fullText; fullText requires baselineTruncated: false', false, { appliedState: 'not_applied' });
  const scenePath = safeScenePath(input.scenePath);
  if (!scenePath) return businessError('INVALID_SCENE_PATH', 'Scene path must name a visible .txt file', false, { appliedState: 'not_applied' });
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory does not exist', false, { appliedState: 'not_applied' });
  const authorizer = createPathAuthorizer(context.state);
  const relative = `game/scene/${scenePath}`;
  let targetPath: string;
  try { targetPath = await authorizer.projectWrite(context.identity.rootId, projectRelative(context.identity, relative)); }
  catch { return businessError('SCENE_NOT_WRITABLE', 'Scene path is not authorized for writing', false, { appliedState: 'not_applied' }); }
  const offline = await assertOfflineForWrite(context.state, options);
  if (!offline.ok) return offlineError(offline);
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, scenePath); }
  catch (error) { return businessError((error as Error).message === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : 'SCENE_NOT_FOUND', 'Scene cannot be read safely', false, { appliedState: 'not_applied' }); }
  if (saved.sha256 !== input.expectedSha256.toLowerCase()) return businessError('SHA256_MISMATCH', 'Saved scene differs from expected SHA-256', true, { appliedState: 'not_applied' });
  let afterText: string, warnings: string[] = [...offline.warnings];
  try {
    if (input.edits) {
      const beforeLf = normalized(saved.fullText);
      const patches = planEdits(beforeLf, parseWebgalScript(beforeLf), input.edits as EditOp[]);
      const applied = applyPatches(beforeLf, patches);
      if (applied.after === beforeLf) {
        afterText = saved.fullText;
      } else {
        const converted = applyLineEnding(applied.after, saved.lineEnding);
        afterText = converted.text; warnings = [...warnings, ...converted.warnings];
      }
    } else {
      const converted = applyLineEnding(normalized(input.fullText!.replace(/^\uFEFF/, '')), saved.lineEnding);
      afterText = converted.text; warnings = [...warnings, ...converted.warnings];
    }
  } catch (error) {
    return businessError(error instanceof PlannerError ? error.code : 'PLANNING_FAILED',
      error instanceof PlannerError ? sanitizeLocalHttpText(error.message) : 'Scene edit could not be applied safely', false, { appliedState: 'not_applied' });
  }
  const intendedBytes = encodeUtf8WithBom(afterText, saved.hasBom);
  if (intendedBytes.length > MAX_SCENE_BYTES) return businessError('FILE_TOO_LARGE', 'Proposed scene exceeds the 8 MiB limit', false, { appliedState: 'not_applied' });
  const family = (await detectProjectEngine(context.projectDir)).family;
  const postValidation = scriptValidation(saved.fullText, afterText, family);
  if (postValidation.newErrorCount && !input.allowValidationErrors) return businessError('VALIDATION_FAILED', 'Proposed scene adds static validation errors', false,
    { appliedState: 'not_applied', newErrorCount: postValidation.newErrorCount,
      diagnostics: postValidation.diagnostics.filter((d) => d.severity === 'error').slice(0, 10) });
  let originalBytes: Buffer;
  try { originalBytes = await readFile(targetPath); }
  catch { return businessError('SCENE_UNREADABLE', 'Scene changed or became unreadable during planning', true, { appliedState: 'not_applied' }); }
  if (sha256Buffer(originalBytes) !== saved.sha256) return businessError('SHA256_MISMATCH', 'Saved scene changed during planning', true, { appliedState: 'not_applied' });
  const common = commonResult(input.projectId, relative, offline.serviceCheck, warnings);
  if (originalBytes.equals(intendedBytes)) return structuredResult(commitScenePatchOutputSchema, { ...common, scenePath,
    changed: false, appliedState: 'not_applied', retryable: false, sha256: saved.sha256, previousSha256: saved.sha256,
    sizeBytes: originalBytes.length, hasBom: saved.hasBom, lineEnding: saved.lineEnding, postValidation });
  let backup: ReturnType<typeof prepareBackup>;
  try { backup = prepareBackup(context.projectDir, 'scene', input.label ?? 'MCP 剧本修改', relative, originalBytes, intendedBytes); }
  catch { return businessError('BACKUP_TOO_LARGE', 'Backup exceeds the 24 MiB limit', false, { appliedState: 'not_applied' }); }
  const tx = await executeModifyTransaction({ targetPath, expectedSha256: saved.sha256, intendedBytes,
    backupPath: backup.backupPath, backupBytes: backup.backupBytes, backupId: backup.backupId,
    backupRelativePath: backup.backupRelativePath, backupProjectRelativePath: projectRelative(context.identity, backup.backupRelativePath),
    authorizer, rootId: context.identity.rootId });
  if (!tx.ok) return transactionError(tx);
  return structuredResult(commitScenePatchOutputSchema, { ...common, scenePath, changed: true, appliedState: tx.appliedState,
    retryable: false, sha256: tx.sha256, previousSha256: saved.sha256, sizeBytes: tx.sizeBytes,
    backupId: tx.backupId, backupRelativePath: tx.backupRelativePath, hasBom: saved.hasBom,
    lineEnding: detectLineEnding(afterText), postValidation, warnings: [...warnings, ...tx.warnings] });
}

export async function createScene(input: z.output<typeof createSceneInputSchema>, options: DiscoveryOptions = {}) {
  const scenePath = safeScenePath(input.scenePath);
  if (!scenePath) return businessError('INVALID_SCENE_PATH', 'Scene path must name a visible .txt file', false, { appliedState: 'not_applied' });
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  const authorizer = createPathAuthorizer(context.state);
  const relative = `game/scene/${scenePath}`;
  let targetPath: string;
  try { targetPath = await authorizer.projectWrite(context.identity.rootId, projectRelative(context.identity, relative)); }
  catch { return businessError('SCENE_NOT_WRITABLE', 'Scene path is not authorized for writing', false, { appliedState: 'not_applied' }); }
  const offline = await assertOfflineForWrite(context.state, options);
  if (!offline.ok) return offlineError(offline);
  const text = input.content.replace(/^\uFEFF/, '').replace(/\r(?!\n)/g, '\n');
  const afterText = input.lineEnding ? applyLineEnding(normalized(text), input.lineEnding).text : text;
  const bytes = encodeUtf8WithBom(afterText, input.bom);
  if (bytes.length > MAX_SCENE_BYTES) return businessError('FILE_TOO_LARGE', 'Scene exceeds the 8 MiB limit', false, { appliedState: 'not_applied' });
  const family = (await detectProjectEngine(context.projectDir)).family;
  const postValidation = scriptValidation(undefined, afterText, family);
  if (postValidation.errorCount && !input.allowValidationErrors) return businessError('VALIDATION_FAILED', 'New scene has static validation errors', false,
    { appliedState: 'not_applied', errorCount: postValidation.errorCount,
      diagnostics: postValidation.diagnostics.filter((d) => d.severity === 'error').slice(0, 10) });
  const tx = await executeCreateTransaction({ targetPath, intendedBytes: bytes, alreadyExistsCode: 'SCENE_ALREADY_EXISTS',
    authorizer, rootId: context.identity.rootId, targetProjectRelativePath: projectRelative(context.identity, relative) });
  if (!tx.ok) return transactionError(tx);
  return structuredResult(createSceneOutputSchema, { ...commonResult(input.projectId, relative, offline.serviceCheck, [...offline.warnings, ...tx.warnings]),
    scenePath, changed: true, appliedState: tx.appliedState, retryable: false, sha256: tx.sha256,
    sizeBytes: tx.sizeBytes, hasBom: input.bom, lineEnding: detectLineEnding(afterText), postValidation });
}

export async function updateConfig(input: z.output<typeof updateConfigInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  const authorizer = createPathAuthorizer(context.state);
  const relative = 'game/config.txt';
  let targetPath: string;
  try { targetPath = await authorizer.projectWrite(context.identity.rootId, projectRelative(context.identity, relative)); }
  catch { return businessError('CONFIG_NOT_WRITABLE', 'Config path is not authorized for writing', false, { appliedState: 'not_applied' }); }
  const offline = await assertOfflineForWrite(context.state, options);
  if (!offline.ok) return offlineError(offline);
  let raw: Buffer;
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) return businessError('CONFIG_UNREADABLE', 'Config path is not a regular file', false, { appliedState: 'not_applied' });
    if (info.size > MAX_CONFIG_BYTES) return businessError('FILE_TOO_LARGE', 'Config exceeds the 1 MiB limit', false, { appliedState: 'not_applied' });
    raw = await readFile(targetPath);
    if (raw.length > MAX_CONFIG_BYTES) return businessError('FILE_TOO_LARGE', 'Config exceeds the 1 MiB limit', false, { appliedState: 'not_applied' });
  } catch (error) { return businessError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'CONFIG_NOT_FOUND' : 'CONFIG_UNREADABLE', 'Config cannot be read', false, { appliedState: 'not_applied' }); }
  const previousSha256 = sha256Buffer(raw);
  if (previousSha256 !== input.expectedSha256.toLowerCase()) return businessError('SHA256_MISMATCH', 'Config differs from expected SHA-256', true, { appliedState: 'not_applied' });
  const hasBom = raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const originalText = raw.subarray(hasBom ? 3 : 0).toString('utf8');
  const currentLineEnding = detectLineEnding(originalText);
  let edited: ReturnType<typeof applyConfigUpdates>;
  try { edited = applyConfigUpdates(originalText, currentLineEnding, input.updates); }
  catch (error) { return businessError(error instanceof ConfigEditError ? error.code : 'INVALID_CONFIG_UPDATE', 'Config update is invalid', false,
    { appliedState: 'not_applied' }); }
  const intendedBytes = encodeUtf8WithBom(edited.afterText, hasBom);
  if (intendedBytes.length > MAX_CONFIG_BYTES) return businessError('FILE_TOO_LARGE', 'Updated config exceeds the 1 MiB limit', false, { appliedState: 'not_applied' });
  const common = commonResult(input.projectId, relative, offline.serviceCheck, [...offline.warnings, ...edited.warnings]);
  const values = safeValues(parseConfigText(edited.afterText).values);
  const keys = { updatedKeys: edited.updatedKeys.map((key) => sanitizeLocalHttpText(key)),
    addedKeys: edited.addedKeys.map((key) => sanitizeLocalHttpText(key)),
    removedKeys: edited.removedKeys.map((key) => sanitizeLocalHttpText(key)) };
  if (raw.equals(intendedBytes)) return structuredResult(updateConfigOutputSchema, { ...common, ...keys, values,
    changed: false, appliedState: 'not_applied', retryable: false, sha256: previousSha256,
    previousSha256, sizeBytes: raw.length, hasBom, lineEnding: currentLineEnding });
  let backup: ReturnType<typeof prepareBackup>;
  try { backup = prepareBackup(context.projectDir, 'config', input.label ?? 'MCP 配置更新', relative, raw, intendedBytes); }
  catch { return businessError('BACKUP_TOO_LARGE', 'Backup exceeds the 24 MiB limit', false, { appliedState: 'not_applied' }); }
  const tx = await executeModifyTransaction({ targetPath, expectedSha256: previousSha256, intendedBytes,
    backupPath: backup.backupPath, backupBytes: backup.backupBytes, backupId: backup.backupId,
    backupRelativePath: backup.backupRelativePath, backupProjectRelativePath: projectRelative(context.identity, backup.backupRelativePath),
    authorizer, rootId: context.identity.rootId });
  if (!tx.ok) return transactionError(tx);
  return structuredResult(updateConfigOutputSchema, { ...common, ...keys, values, changed: true, appliedState: tx.appliedState,
    retryable: false, sha256: tx.sha256, previousSha256, sizeBytes: tx.sizeBytes,
    hasBom, lineEnding: detectLineEnding(edited.afterText),
    backupId: tx.backupId, backupRelativePath: tx.backupRelativePath, warnings: [...common.warnings, ...tx.warnings] });
}
