import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { createPathAuthorizer, createWebVideoHttpClient, LocalHttpError, readWebVideoDiscovery } from '../security/index.js';
import type { ConfigState } from '../config/index.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { businessError } from './results.js';

export const appliedStateSchema = z.enum(['not_applied', 'applied', 'partially_applied', 'unknown_needs_recheck']);
export const serviceCheckSchema = z.enum(['offline_no_discovery', 'offline_stale_discovery']);
export type AppliedState = z.output<typeof appliedStateSchema>;
export type ServiceCheckStatus = z.output<typeof serviceCheckSchema>;
export type WriteFsOps = Pick<typeof fs, 'open' | 'readFile' | 'lstat' | 'mkdir' | 'rmdir' | 'rm' | 'rename'> & { isPidAlive(pid: number): boolean };
const defaultFsOps: WriteFsOps = {
  open: fs.open, readFile: fs.readFile, lstat: fs.lstat, mkdir: fs.mkdir, rmdir: fs.rmdir, rm: fs.rm, rename: fs.rename,
  isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  },
};
export const UNVERIFIED_OFFLINE_WRITE_REASON = 'Only local disk bytes and the post-write raw-byte SHA-256 were verified; unsaved editor buffers, independently running Terre outside the launcher, actual player execution, and visual/audio effects were not verified';

export function sha256Buffer(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
export function encodeUtf8WithBom(text: string, hasBom: boolean): Buffer {
  return Buffer.from((hasBom ? '\uFEFF' : '') + text, 'utf8');
}
export function detectLineEnding(text: string): 'crlf' | 'lf' | 'mixed' | 'none' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  if (!crlf && !lf && !cr) return 'none';
  if (crlf && !lf && !cr) return 'crlf';
  if (lf && !crlf && !cr) return 'lf';
  return 'mixed';
}
export function applyLineEnding(lfText: string, originalEnding: 'crlf' | 'lf' | 'mixed' | 'none') {
  return { text: lfText.replace(/\r\n|\r|\n/g, originalEnding === 'crlf' ? '\r\n' : '\n'),
    warnings: originalEnding === 'mixed' ? ['Mixed line endings were normalized to LF'] : [] };
}

type OfflineOk = { ok: true; serviceCheck: ServiceCheckStatus; warnings: string[] };
type OfflineError = { ok: false; errorCode: 'INSTALL_ROOT_UNCONFIGURED' | 'EDITOR_SERVICE_ACTIVE' | 'EDITOR_SERVICE_STATUS_UNCERTAIN' | 'EXPORT_JOB_ACTIVE'; retryable: boolean; details: Record<string, unknown> };
export async function assertOfflineForWrite(state: ConfigState, options: DiscoveryOptions = {}, fsOps: Pick<WriteFsOps, 'isPidAlive'> = defaultFsOps): Promise<OfflineOk | OfflineError> {
  if (state.status !== 'configured' || !state.config.installRoot) return { ok: false, errorCode: 'INSTALL_ROOT_UNCONFIGURED', retryable: false,
    details: { appliedState: 'not_applied' } };
  let pid: number;
  try { pid = (await readWebVideoDiscovery(state, { fileOps: options.localHttp?.fileOps })).pid; }
  catch (error) {
    if (error instanceof LocalHttpError && error.code === 'SERVICE_NOT_RUNNING') return { ok: true, serviceCheck: 'offline_no_discovery', warnings: [] };
    return { ok: false, errorCode: 'EDITOR_SERVICE_STATUS_UNCERTAIN', retryable: false,
      details: { appliedState: 'not_applied', reasonCode: error instanceof LocalHttpError ? error.code : 'DISCOVERY_INVALID' } };
  }
  try {
    const client = createWebVideoHttpClient(state, { ...options.localHttp, timeoutMs: 1500 });
    const health = await client.checkHealth();
    try {
      const { data } = await client.requestJson('GET', '/api/jobs/summary', undefined, { timeoutMs: 1500 });
      if (Array.isArray(data)) {
        const active = data.filter((item): item is Record<string, unknown> => item && typeof item === 'object'
          && (item.state === 'queued' || item.state === 'running'));
        if (active.length) {
          const uuid = /^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/;
          return { ok: false, errorCode: 'EXPORT_JOB_ACTIVE', retryable: true,
            details: { appliedState: 'not_applied', serviceVersion: health.version, activeJobCount: active.length,
              activeExportJobCount: active.filter((item) => item.analysisOnly !== true).length,
              activeJobIds: active.map((item) => item.id).filter((id): id is string => typeof id === 'string' && uuid.test(id)).slice(0, 5) } };
        }
      }
    } catch { /* Summary is best effort; preserve the established editor-active result. */ }
    return { ok: false, errorCode: 'EDITOR_SERVICE_ACTIVE', retryable: true,
      details: { appliedState: 'not_applied', serviceVersion: health.version } };
  } catch (error) {
    const code = error instanceof LocalHttpError ? error.code : 'SERVICE_UNREACHABLE';
    if (code === 'SERVICE_UNREACHABLE') {
      if (!fsOps.isPidAlive(pid)) return { ok: true, serviceCheck: 'offline_stale_discovery',
        warnings: ['Stale video-export-service.json detected (process not alive and port unreachable); proceeded in offline mode'] };
      return { ok: false, errorCode: 'EDITOR_SERVICE_STATUS_UNCERTAIN', retryable: true,
        details: { appliedState: 'not_applied', reasonCode: 'SERVICE_UNREACHABLE_PID_ALIVE' } };
    }
    return { ok: false, errorCode: 'EDITOR_SERVICE_STATUS_UNCERTAIN', retryable: !['DISCOVERY_INVALID', 'TARGET_URL_REJECTED'].includes(code),
      details: { appliedState: 'not_applied', reasonCode: code } };
  }
}
export function offlineError(result: OfflineError) {
  return businessError(result.errorCode, result.errorCode === 'INSTALL_ROOT_UNCONFIGURED'
    ? 'installRoot must be configured for offline write, project creation, and backup restore tools to verify that local editor and export services are offline'
    : result.errorCode === 'EDITOR_SERVICE_ACTIVE'
    ? 'Save and close the editor before an offline write' : result.errorCode === 'EXPORT_JOB_ACTIVE'
      ? 'Writing to a project is forbidden while export jobs are active. Do not forcibly close the service; wait for export to finish or cancel it with control_export_job before closing the editor for an offline write'
      : 'Cannot verify that the local editor service is offline', result.retryable, result.details);
}

export class AtomicWriteError extends Error {
  constructor(readonly stage: 'before_rename' | 'rename') { super('Atomic file write failed'); }
}
export async function retryRename(from: string, to: string, renameFn: typeof fs.rename = fs.rename): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await renameFn(from, to); return; }
    catch (error) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 + attempt * 15));
    }
  }
}
export async function atomicWriteFile(targetPath: string, bytes: Buffer, fsOps: WriteFsOps = defaultFsOps): Promise<void> {
  const temp = path.join(path.dirname(targetPath), `.wvp-mcp-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let stage: 'before_rename' | 'rename' = 'before_rename';
  let renamed = false;
  try {
    handle = await fsOps.open(temp, 'wx');
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = undefined;
    stage = 'rename';
    await retryRename(temp, targetPath, fsOps.rename); renamed = true;
  } catch {
    throw new AtomicWriteError(stage);
  } finally {
    if (handle) { try { await handle.close(); } catch { /* Best effort. */ } }
    if (!renamed) { try { await fsOps.rm(temp, { force: true }); } catch { /* Best effort. */ } }
  }
}

export async function ensureSafeParentDirs(
  authorizer: ReturnType<typeof createPathAuthorizer>, rootId: string, relativeFilePath: string, fsOps: WriteFsOps = defaultFsOps,
): Promise<string[]> {
  const parts = relativeFilePath.replace(/\\/g, '/').split('/').slice(0, -1);
  const created: string[] = [];
  try {
    for (let i = 1; i <= parts.length; i++) {
      const dir = await authorizer.projectWrite(rootId, parts.slice(0, i).join('/'));
      try {
        const info = await fsOps.lstat(dir);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe parent directory');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await fsOps.mkdir(dir);
        created.push(dir);
      }
    }
    return created;
  } catch (error) {
    await cleanupEmptyDirs(created, fsOps);
    throw error;
  }
}
async function cleanupEmptyDirs(dirs: string[], fsOps: WriteFsOps): Promise<boolean> {
  let cleaned = true;
  for (const dir of [...dirs].reverse()) { try { await fsOps.rmdir(dir); } catch { cleaned = false; } }
  return cleaned;
}

type TxError = { ok: false; errorCode: string; appliedState: AppliedState; retryable: boolean;
  backupId?: string; backupRelativePath?: string; observedSha256?: string };
type TxSuccess = { ok: true; appliedState: 'applied'; retryable: false; sha256: string; sizeBytes: number;
  backupId?: string; backupRelativePath?: string; warnings: string[] };
export type TxResult = TxError | TxSuccess;
function txError(errorCode: string, appliedState: AppliedState, retryable: boolean,
  backup?: { backupId: string; backupRelativePath: string }, observedSha256?: string): TxError {
  return { ok: false, errorCode, appliedState, retryable, ...backup,
    ...(observedSha256 ? { observedSha256 } : {}) };
}
export function transactionError(result: TxError) {
  const { errorCode, appliedState, retryable, backupId, backupRelativePath, observedSha256 } = result;
  return businessError(errorCode, `Controlled file transaction failed: ${errorCode}`, retryable,
    { appliedState, ...(backupId ? { backupId, backupRelativePath } : {}), ...(observedSha256 ? { observedSha256 } : {}) });
}

type ModifyInput = { targetPath: string; expectedSha256: string; intendedBytes: Buffer; backupPath: string; backupBytes: Buffer;
  backupId: string; backupRelativePath: string; authorizer: ReturnType<typeof createPathAuthorizer>; rootId: string;
  backupProjectRelativePath: string; fsOps?: WriteFsOps };
export async function executeModifyTransaction(input: ModifyInput): Promise<TxResult> {
  const ops = input.fsOps ?? defaultFsOps;
  const backup = { backupId: input.backupId, backupRelativePath: input.backupRelativePath };
  const intendedSha = sha256Buffer(input.intendedBytes);
  let createdDirs: string[] = [];
  try {
    createdDirs = await ensureSafeParentDirs(input.authorizer, input.rootId, input.backupProjectRelativePath, ops);
    await atomicWriteFile(input.backupPath, input.backupBytes, ops);
  } catch {
    try { await ops.rm(input.backupPath, { force: true }); } catch { /* Best effort. */ }
    await cleanupEmptyDirs(createdDirs, ops);
    return txError('BACKUP_WRITE_FAILED', 'not_applied', true);
  }
  const discardBackup = async () => {
    try { await ops.rm(input.backupPath); await cleanupEmptyDirs(createdDirs, ops); return true; }
    catch { return false; }
  };
  try {
    const info = await ops.lstat(input.targetPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      const discarded = await discardBackup();
      return txError('WRITE_TARGET_UNSAFE', discarded ? 'not_applied' : 'partially_applied', false, discarded ? undefined : backup);
    }
    if (sha256Buffer(await ops.readFile(input.targetPath)) !== input.expectedSha256) {
      const discarded = await discardBackup();
      return txError('SHA256_MISMATCH', discarded ? 'not_applied' : 'partially_applied', discarded, discarded ? undefined : backup);
    }
  } catch {
    const discarded = await discardBackup();
    return txError('SHA256_MISMATCH', discarded ? 'not_applied' : 'partially_applied', discarded, discarded ? undefined : backup);
  }
  try { await atomicWriteFile(input.targetPath, input.intendedBytes, ops); }
  catch (error) {
    if (error instanceof AtomicWriteError && error.stage === 'rename') {
      try {
        const observed = await ops.readFile(input.targetPath);
        const observedSha = sha256Buffer(observed);
        if (observedSha === intendedSha) return { ok: true, appliedState: 'applied', retryable: false, sha256: intendedSha,
          sizeBytes: observed.length, ...backup, warnings: ['Rename reported an error, but the intended bytes were verified on disk'] };
        if (observedSha !== input.expectedSha256) return txError('WRITE_STATE_UNKNOWN', 'unknown_needs_recheck', false, backup, observedSha);
      } catch { return txError('WRITE_STATE_UNKNOWN', 'unknown_needs_recheck', false, backup); }
    }
    const discarded = await discardBackup();
    return txError('WRITE_FAILED', discarded ? 'not_applied' : 'partially_applied', discarded, discarded ? undefined : backup);
  }
  try {
    const observed = await ops.readFile(input.targetPath);
    const observedSha = sha256Buffer(observed);
    if (observedSha !== intendedSha) return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false, backup, observedSha);
    return { ok: true, appliedState: 'applied', retryable: false, sha256: observedSha, sizeBytes: observed.length, ...backup, warnings: [] };
  } catch { return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false, backup); }
}

type CreateInput = { targetPath: string; intendedBytes: Buffer; alreadyExistsCode: string;
  authorizer: ReturnType<typeof createPathAuthorizer>; rootId: string; targetProjectRelativePath: string; fsOps?: WriteFsOps };
export async function executeCreateTransaction(input: CreateInput): Promise<TxResult> {
  const ops = input.fsOps ?? defaultFsOps;
  try { await ops.lstat(input.targetPath); return txError(input.alreadyExistsCode, 'not_applied', false); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return txError('WRITE_FAILED', 'not_applied', true); }
  let createdDirs: string[] = [];
  try { createdDirs = await ensureSafeParentDirs(input.authorizer, input.rootId, input.targetProjectRelativePath, ops); }
  catch { return txError('WRITE_FAILED', 'not_applied', true); }
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined, created = false;
  try {
    handle = await ops.open(input.targetPath, 'wx'); created = true;
    await handle.writeFile(input.intendedBytes); await handle.sync(); await handle.close(); handle = undefined;
  } catch (error) {
    if (handle) { try { await handle.close(); } catch { /* Best effort. */ } }
    let cleaned = true;
    if (created) { try { await ops.rm(input.targetPath); } catch { cleaned = false; } }
    cleaned = await cleanupEmptyDirs(createdDirs, ops) && cleaned;
    if (!created && (error as NodeJS.ErrnoException).code === 'EEXIST') return txError(input.alreadyExistsCode, 'not_applied', false);
    return txError('WRITE_FAILED', cleaned ? 'not_applied' : 'partially_applied', cleaned);
  }
  const intendedSha = sha256Buffer(input.intendedBytes);
  try {
    const observed = await ops.readFile(input.targetPath);
    const observedSha = sha256Buffer(observed);
    if (observedSha !== intendedSha) return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false, undefined, observedSha);
    return { ok: true, appliedState: 'applied', retryable: false, sha256: observedSha, sizeBytes: observed.length, warnings: [] };
  } catch { return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false); }
}

type CreateFromFileInput = { sourcePath: string; targetPath: string; alreadyExistsCode: string; maxBytes: number; minBytes?: number;
  authorizer: ReturnType<typeof createPathAuthorizer>; rootId: string; targetProjectRelativePath: string; fsOps?: WriteFsOps };
async function streamFileHash(file: string, ops: WriteFsOps): Promise<{ sha256: string; sizeBytes: number }> {
  const handle = await ops.open(file, 'r');
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
  let sizeBytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead)); sizeBytes += bytesRead;
    }
  } finally { await handle.close(); }
  return { sha256: hash.digest('hex'), sizeBytes };
}
export async function executeCreateFromFileTransaction(input: CreateFromFileInput): Promise<TxResult> {
  const ops = input.fsOps ?? defaultFsOps;
  try { await ops.lstat(input.targetPath); return txError(input.alreadyExistsCode, 'not_applied', false); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return txError('WRITE_FAILED', 'not_applied', true); }
  let createdDirs: string[] = [];
  try { createdDirs = await ensureSafeParentDirs(input.authorizer, input.rootId, input.targetProjectRelativePath, ops); }
  catch { return txError('WRITE_FAILED', 'not_applied', true); }
  let target: Awaited<ReturnType<typeof fs.open>> | undefined;
  let source: Awaited<ReturnType<typeof fs.open>> | undefined;
  let created = false, sizeBytes = 0;
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    target = await ops.open(input.targetPath, 'wx'); created = true;
    source = await ops.open(input.sourcePath, 'r');
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      sizeBytes += bytesRead;
      if (sizeBytes > input.maxBytes) throw new Error('Source exceeds copy limit');
      hash.update(buffer.subarray(0, bytesRead));
      for (let offset = 0; offset < bytesRead;) {
        const written = await target.write(buffer, offset, bytesRead - offset, null);
        if (!written.bytesWritten) throw new Error('Source copy made no progress');
        offset += written.bytesWritten;
      }
    }
    if (sizeBytes < (input.minBytes ?? 1)) throw new Error('Source is empty');
    await target.sync();
    await source.close(); source = undefined;
    await target.close(); target = undefined;
  } catch (error) {
    if (source) { try { await source.close(); } catch { /* Best effort. */ } }
    if (target) { try { await target.close(); } catch { /* Best effort. */ } }
    let cleaned = true;
    if (created) { try { await ops.rm(input.targetPath); } catch { cleaned = false; } }
    cleaned = await cleanupEmptyDirs(createdDirs, ops) && cleaned;
    if (!created && (error as NodeJS.ErrnoException).code === 'EEXIST') return txError(input.alreadyExistsCode, 'not_applied', false);
    return txError('WRITE_FAILED', cleaned ? 'not_applied' : 'partially_applied', cleaned);
  }
  const intendedSha = hash.digest('hex');
  try {
    const observed = await streamFileHash(input.targetPath, ops);
    if (observed.sha256 !== intendedSha || observed.sizeBytes !== sizeBytes)
      return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false, undefined, observed.sha256);
    return { ok: true, appliedState: 'applied', retryable: false, sha256: observed.sha256, sizeBytes: observed.sizeBytes, warnings: [] };
  } catch { return txError('POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false); }
}
