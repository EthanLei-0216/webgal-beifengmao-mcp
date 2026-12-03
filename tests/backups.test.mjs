import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPathAuthorizer } from '../dist/security/index.js';
import { commitScenePatch, commitScenePatchInputSchema, updateConfig, updateConfigInputSchema } from '../dist/tools/scene-writing.js';
import { listBackups, listBackupsInputSchema, previewRestoreDiff, previewRestoreDiffInputSchema,
  restoreBackup, restoreBackupInputSchema } from '../dist/tools/backups.js';
import { executeCreateTransaction, executeModifyTransaction } from '../dist/tools/write-transaction.js';
import { diffTextLines } from '../dist/webgal/text-diff.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const sha = (data) => createHash('sha256').update(data).digest('hex');
const value = (result) => JSON.parse(result.content[0].text);
const fault = (code = 'EIO') => Object.assign(new Error('injected'), { code });
const ops = { open: fs.open, readFile: fs.readFile, lstat: fs.lstat, mkdir: fs.mkdir,
  rmdir: fs.rmdir, rm: fs.rm, rename: fs.rename, isPidAlive: () => false };

async function fixture(t) {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'webgal-backup-'));
  t.after(() => fs.rm(raw, { recursive: true, force: true }));
  const base = await fs.realpath(raw), project = path.join(base, 'story');
  const sceneDir = path.join(project, 'game', 'scene'), install = path.join(base, 'install');
  await fs.mkdir(sceneDir, { recursive: true }); await fs.mkdir(install);
  const sceneFile = path.join(sceneDir, 'start.txt'), configFile = path.join(project, 'game', 'config.txt');
  await fs.writeFile(sceneFile, '\uFEFFAlice:original;\r\n'); await fs.writeFile(configFile, 'Game_name: Original;\n');
  const config = { projectRoots: [{ id: 'story', kind: 'project', path: project }], installRoot: install, sharedAssetRoots: [], exportRoots: [] };
  const options = { configState: { status: 'configured', config } };
  const commit = (args) => commitScenePatch(commitScenePatchInputSchema.parse({ projectId: 'story', scenePath: 'start.txt', ...args }), options);
  const update = (args) => updateConfig(updateConfigInputSchema.parse({ projectId: 'story', ...args }), options);
  const list = (args = {}) => listBackups(listBackupsInputSchema.parse({ projectId: 'story', ...args }), options);
  const preview = (args) => previewRestoreDiff(previewRestoreDiffInputSchema.parse({ projectId: 'story', ...args }), options);
  const restore = (args) => restoreBackup(restoreBackupInputSchema.parse({ projectId: 'story', ...args }), options);
  return { base, project, sceneFile, configFile, install, options, commit, update, list, preview, restore };
}
async function nativeBackup(f, id, kind, relative, before, createdAt = '2026-01-01T00:00:00.000Z', extra = {}) {
  const file = path.join(f.project, '.webvideo-plus', 'backups', `${id}.json`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, id, kind, label: id,
    path: `games/story/${relative}`, createdAt, existed: true, before, after: '', ...extra }, null, 2));
  return file;
}

test('scene and config backups use native directories and byte-preserving JSON fields', async (t) => {
  const f = await fixture(t), sceneBefore = await fs.readFile(f.sceneFile), configBefore = await fs.readFile(f.configFile);
  const scene = value(await f.commit({ expectedSha256: sha(sceneBefore), fullText: 'Alice:changed;\n', baselineTruncated: false }));
  const config = value(await f.update({ expectedSha256: sha(configBefore), updates: { Game_name: 'Changed' } }));
  assert.match(scene.backupId, /^[0-9a-f-]{36}$/);
  assert.match(config.backupId, /^config\/[0-9a-f-]{36}$/);
  for (const [result, kind, before, file] of [[scene, 'scene', sceneBefore, f.sceneFile], [config, 'config', configBefore, f.configFile]]) {
    const backup = JSON.parse(await fs.readFile(path.join(f.project, ...result.backupRelativePath.split('/')), 'utf8'));
    assert.deepEqual(Object.keys(backup), ['schemaVersion', 'id', 'kind', 'label', 'path', 'createdAt', 'existed', 'before', 'after', 'beforeHasBom', 'source']);
    assert.equal(backup.kind, kind); assert.equal(backup.existed, true);
    assert.equal(backup.path, `games/story/${kind === 'scene' ? 'game/scene/start.txt' : 'game/config.txt'}`);
    assert.equal(backup.before, before.toString('utf8').replace(/^\uFEFF/, ''));
    assert.equal(backup.after, (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(backup.beforeHasBom, kind === 'scene');
    assert.equal(backup.before.startsWith('\uFEFF'), false);
    assert.equal(backup.source, 'webgal-beifengmao-mcp');
    assert.equal(JSON.stringify(backup).includes(f.base), false);
  }
});

test('list filters, sorts, pages, and excludes invalid backup data without exposing text', async (t) => {
  const f = await fixture(t), sceneBefore = await fs.readFile(f.sceneFile);
  const generated = value(await f.commit({ expectedSha256: sha(sceneBefore), fullText: 'Alice:new;\n', baselineTruncated: false }));
  await nativeBackup(f, 'native-scene', 'scene', 'game/scene/start.txt', 'Alice:native;', '2025-01-01T00:00:00.000Z');
  await nativeBackup(f, 'native-config', 'config', 'game/config.txt', 'Game_name: Native;', '2025-02-01T00:00:00.000Z');
  await nativeBackup(f, 'story-set', 'storySet', 'game/scene', { 'start.txt': 'x' }, '2025-03-01T00:00:00.000Z', { fileCount: 3 });
  await nativeBackup(f, 'music', 'music', 'video-project.json', '{}', '2025-04-01T00:00:00.000Z');
  await nativeBackup(f, 'foreign', 'scene', 'game/scene/start.txt', 'x', '2025-05-01T00:00:00.000Z', { path: 'games/other/game/scene/start.txt' });
  await nativeBackup(f, 'kind-mismatch', 'scene', 'game/scene', 'x', '2025-05-15T00:00:00.000Z');
  const dir = path.join(f.project, '.webvideo-plus', 'backups');
  await fs.writeFile(path.join(dir, 'broken.json'), '{broken');
  const all = value(await f.list());
  assert.equal(all.total, 5);
  assert.equal(all.invalidCount, 3);
  assert.ok(all.warnings.some((warning) => warning.includes('3 invalid')));
  assert.deepEqual(all.backups.map((item) => item.backupId), [generated.backupId, 'music', 'story-set', 'native-config', 'native-scene']);
  assert.equal(all.backups[0].backupRelativePath, generated.backupRelativePath);
  assert.ok(all.backups[0].sizeBytes > 0);
  assert.equal(all.backups[0].source, 'mcp');
  const storyEntry = all.backups.find((item) => item.backupId === 'story-set');
  assert.equal(storyEntry.fileCount, 3);
  assert.equal(storyEntry.restorable, false);
  assert.equal(storyEntry.source, 'webvideo_plus');
  assert.ok(storyEntry.nonRestorableReason);
  assert.equal(JSON.stringify(all).includes('Alice:native'), false);
  const invalid = value(await f.list({ includeInvalid: true }));
  assert.equal(invalid.total, 8);
  assert.equal(invalid.invalidCount, 3);
  assert.equal(invalid.backups.filter((item) => !item.valid).length, 3);
  assert.equal(invalid.backups.find((item) => item.backupId === 'kind-mismatch').reasonCode, 'BACKUP_INVALID');
  assert.deepEqual(value(await f.list({ kind: 'scene' })).backups.map((item) => item.backupId), [generated.backupId, 'native-scene']);
  assert.deepEqual(value(await f.list({ kind: 'scene', scenePath: '.\\start.txt', offset: 1, limit: 1 })).backups.map((item) => item.backupId), ['native-scene']);
  assert.equal(value(await f.list({ kind: 'config' })).total, 1);
  assert.equal(JSON.stringify(invalid).includes(f.base), false);
});

test('preview handles scene, config, BOM-only and deleted targets; unsupported kinds reject', async (t) => {
  const f = await fixture(t), before = await fs.readFile(f.sceneFile), configBefore = await fs.readFile(f.configFile);
  const scene = value(await f.commit({ expectedSha256: sha(before), fullText: 'Alice:after;\n', baselineTruncated: false }));
  const config = value(await f.update({ expectedSha256: sha(configBefore), updates: { Game_name: 'After', Added: 'yes' } }));
  const sceneDiff = value(await f.preview({ backupId: scene.backupId, limit: 1 }));
  assert.equal(sceneDiff.changed, true); assert.equal(sceneDiff.currentSha256, scene.sha256);
  assert.equal(sceneDiff.label, 'MCP 剧本修改');
  assert.ok(Number.isFinite(Date.parse(sceneDiff.createdAt)));
  assert.equal(sceneDiff.currentHasBom, true); assert.equal(sceneDiff.currentLineEnding, 'crlf');
  assert.equal(sceneDiff.restoredHasBom, true); assert.equal(sceneDiff.restoredLineEnding, 'crlf');
  assert.ok(sceneDiff.unverifiedReason.length > 0);
  assert.equal(sceneDiff.postValidation.valid, true); assert.ok(sceneDiff.hunksTotal >= 1);
  assert.equal(sceneDiff.hunks.length, 1); assert.match(sceneDiff.unifiedDiff, /Alice:after/);
  const configDiff = value(await f.preview({ backupId: config.backupId }));
  assert.deepEqual(configDiff.configDiff, { addedKeys: [], modifiedKeys: ['Game_name'], removedKeys: ['Added'] });
  await fs.writeFile(f.sceneFile, 'Alice:original;\r\n');
  const bomOnly = value(await f.preview({ backupId: scene.backupId }));
  assert.equal(bomOnly.changed, true); assert.equal(bomOnly.hunksTotal, 0);
  assert.equal(bomOnly.currentHasBom, false); assert.equal(bomOnly.restoredHasBom, true);
  assert.equal(bomOnly.currentLineEnding, 'crlf'); assert.equal(bomOnly.restoredLineEnding, 'crlf');
  await fs.rm(f.sceneFile);
  const deleted = value(await f.preview({ backupId: scene.backupId }));
  assert.equal(deleted.targetExists, false); assert.equal(deleted.currentSha256, undefined);
  assert.equal(deleted.currentHasBom, undefined); assert.equal(deleted.currentLineEnding, undefined);
  await nativeBackup(f, 'story-set', 'storySet', 'game/scene', {}, '2025-01-01T00:00:00.000Z');
  await nativeBackup(f, 'music', 'music', 'video-project.json', '{}', '2025-01-01T00:00:00.000Z');
  for (const backupId of ['story-set', 'music']) {
    assert.equal(value(await f.preview({ backupId })).errorCode, 'BACKUP_KIND_UNSUPPORTED');
    assert.equal(value(await f.restore({ backupId, expectTargetMissing: true })).errorCode, 'BACKUP_KIND_UNSUPPORTED');
  }
  assert.equal(value(await f.preview({ backupId: 'missing' })).errorCode, 'BACKUP_NOT_FOUND');
  assert.equal(value(await f.preview({ backupId: '../escape' })).errorCode, 'BACKUP_INVALID');
});

test('restore checks current SHA, saves safety snapshot, restores BOM and CRLF, supports no-op and missing targets', async (t) => {
  const f = await fixture(t), before = await fs.readFile(f.sceneFile);
  const changed = value(await f.commit({ expectedSha256: sha(before), fullText: 'Alice:changed;\n', baselineTruncated: false }));
  const noInstall = { configState: { status: 'configured', config: { ...f.options.configState.config, installRoot: undefined } } };
  const blocked = value(await restoreBackup(restoreBackupInputSchema.parse({ projectId: 'story', backupId: changed.backupId,
    expectedCurrentSha256: changed.sha256 }), noInstall));
  assert.equal(blocked.errorCode, 'INSTALL_ROOT_UNCONFIGURED');
  assert.equal(blocked.details.appliedState, 'not_applied');
  assert.equal(blocked.retryable, false);
  assert.equal(sha(await fs.readFile(f.sceneFile)), changed.sha256);
  assert.equal(value(await listBackups(listBackupsInputSchema.parse({ projectId: 'story' }), noInstall)).total, 1);
  assert.equal(value(await previewRestoreDiff(previewRestoreDiffInputSchema.parse({ projectId: 'story',
    backupId: changed.backupId }), noInstall)).changed, true);
  assert.equal(value(await f.list()).total, 1);
  assert.equal(value(await f.restore({ backupId: changed.backupId })).errorCode, 'INVALID_ARGUMENTS');
  assert.equal(value(await f.restore({ backupId: changed.backupId, expectedCurrentSha256: '0'.repeat(64) })).errorCode, 'SHA256_MISMATCH');
  assert.equal(value(await f.restore({ backupId: changed.backupId, expectTargetMissing: true })).errorCode, 'TARGET_ALREADY_EXISTS');
  const restored = value(await f.restore({ backupId: changed.backupId, expectedCurrentSha256: changed.sha256 }));
  assert.equal(restored.appliedState, 'applied'); assert.equal(restored.sha256, sha(before));
  assert.equal(restored.hasBom, true); assert.equal(restored.lineEnding, 'crlf');
  assert.deepEqual(await fs.readFile(f.sceneFile), before);
  assert.match(restored.safetyBackupId, /^[0-9a-f-]{36}$/);
  const safety = JSON.parse(await fs.readFile(path.join(f.project, ...restored.safetyBackupRelativePath.split('/')), 'utf8'));
  assert.equal(safety.before, 'Alice:changed;\r\n'); assert.equal(safety.after, 'Alice:original;\r\n');
  const count = value(await f.list()).total;
  const noOp = value(await f.restore({ backupId: changed.backupId, expectedCurrentSha256: restored.sha256 }));
  assert.equal(noOp.changed, false); assert.equal(noOp.appliedState, 'not_applied');
  assert.equal(noOp.hasBom, true); assert.equal(noOp.lineEnding, 'crlf');
  assert.equal(value(await f.list()).total, count);
  await fs.rm(f.sceneFile);
  assert.equal(value(await f.restore({ backupId: changed.backupId, expectedCurrentSha256: restored.sha256 })).errorCode, 'TARGET_NOT_FOUND');
  const recreated = value(await f.restore({ backupId: changed.backupId, expectTargetMissing: true }));
  assert.equal(recreated.appliedState, 'applied'); assert.equal(recreated.hasBom, true); assert.equal(recreated.lineEnding, 'crlf');
  assert.deepEqual(await fs.readFile(f.sceneFile), before);
  assert.equal(value(await f.list()).total, count);
});

test('active loopback service rejects restore while backup listing and preview stay readable', async (t) => {
  const f = await fixture(t), before = await fs.readFile(f.sceneFile);
  const changed = value(await f.commit({ expectedSha256: sha(before), fullText: 'Alice:changed;\n', baselineTruncated: false }));
  const serviceId = 'd'.repeat(32), token = 'e'.repeat(48);
  const server = createHttpServer((req, res) => { res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', pid: process.pid, serviceId, version: 'test' })); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const discovery = path.join(f.install, 'public', 'assets', 'video-export-service.json');
  await fs.mkdir(path.dirname(discovery), { recursive: true });
  await fs.writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}`, token, pid: process.pid, serviceId, version: 'test' }));
  assert.equal(value(await f.list()).total, 1);
  assert.equal(value(await f.preview({ backupId: changed.backupId })).changed, true);
  const result = value(await f.restore({ backupId: changed.backupId, expectedCurrentSha256: changed.sha256 }));
  assert.equal(result.errorCode, 'EDITOR_SERVICE_ACTIVE'); assert.equal(result.retryable, true);
  assert.equal(sha(await fs.readFile(f.sceneFile)), changed.sha256);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('legitimate script lines with slash/Bearer prose work cleanly while backup labels sanitize paths and tokens', async (t) => {
  const f = await fixture(t), prose = 'A:/hello;\nAlice:Bearer of bad news;\nAuthorization: guest;\nBob:\\\\o/;\n';
  await fs.writeFile(f.sceneFile, prose);
  const before = await fs.readFile(f.sceneFile);
  const committed = value(await f.commit({
    expectedSha256: sha(before),
    fullText: 'A:/updated;\nAlice:updated line;\n',
    baselineTruncated: false,
    label: 'Edit from C:\\Users\\private\\story Bearer abcdef0123456789',
  }));
  assert.equal(committed.appliedState, 'applied');
  const backupJson = await fs.readFile(path.join(f.project, ...committed.backupRelativePath.split('/')), 'utf8');
  assert.equal(backupJson.includes('C:\\Users'), false);
  assert.equal(backupJson.includes('abcdef0123456789'), false);
  const preview = value(await f.preview({ backupId: committed.backupId }));
  assert.equal(preview.changed, true);
  assert.match(preview.unifiedDiff, /A:\/hello/);
  assert.match(preview.unifiedDiff, /Bearer of bad news/);
  assert.match(preview.unifiedDiff, /Authorization: guest/);
  assert.equal(JSON.stringify(preview).includes('C:\\Users'), false);
  assert.equal(JSON.stringify(preview).includes('abcdef0123456789'), false);
  const restored = value(await f.restore({ backupId: committed.backupId, expectedCurrentSha256: committed.sha256 }));
  assert.equal(restored.appliedState, 'applied');
  assert.deepEqual(await fs.readFile(f.sceneFile), before);
});

test('modify transaction reports backup, conflict, unsafe symlink, rename, and verification failure states accurately', async (t) => {
  const cases = [
    { name: 'backup fail', expected: ['BACKUP_WRITE_FAILED', 'not_applied', true], override: (f) => ({
      open: async (file, flags) => { if (String(file).includes('backups')) throw fault(); return fs.open(file, flags); } }) },
    { name: 'symlink target check', expected: ['WRITE_TARGET_UNSAFE', 'not_applied', false], override: (f) => ({
      lstat: async (file) => file === f.sceneFile ? { isFile: () => true, isSymbolicLink: () => true } : fs.lstat(file) }) },
    { name: 'conflict and backup delete fail', expected: ['SHA256_MISMATCH', 'partially_applied', false], override: (f) => ({
      rename: async (from, to) => { await fs.rename(from, to); if (to === f.backupPath) await fs.writeFile(f.sceneFile, 'third'); },
      rm: async (file, options) => { if (file === f.backupPath) throw fault(); return fs.rm(file, options); } }) },
    { name: 'write fail and backup delete fail', expected: ['WRITE_FAILED', 'partially_applied', false], override: (f) => ({
      open: async (file, flags) => { if (path.dirname(file) === path.dirname(f.sceneFile)) throw fault(); return fs.open(file, flags); },
      rm: async (file, options) => { if (file === f.backupPath) throw fault(); return fs.rm(file, options); } }) },
    { name: 'rename error old bytes', expected: ['WRITE_FAILED', 'not_applied', true], override: (f) => ({
      rename: async (from, to) => { if (to === f.sceneFile) throw fault(); return fs.rename(from, to); } }) },
    { name: 'rename error new bytes', expected: [undefined, 'applied', false], override: (f) => ({
      rename: async (from, to) => { await fs.rename(from, to); if (to === f.sceneFile) throw fault(); } }) },
    { name: 'rename error third bytes', expected: ['WRITE_STATE_UNKNOWN', 'unknown_needs_recheck', false], override: (f) => ({
      rename: async (from, to) => { await fs.rename(from, to); if (to === f.sceneFile) { await fs.writeFile(to, 'third'); throw fault(); } } }) },
    { name: 'rename error read failure', expected: ['WRITE_STATE_UNKNOWN', 'unknown_needs_recheck', false], override: (f) => ({
      rename: async (from, to) => { if (to === f.sceneFile) { f.readFail = true; throw fault(); } return fs.rename(from, to); },
      readFile: async (file) => { if (file === f.sceneFile && f.readFail) throw fault(); return fs.readFile(file); } }) },
    { name: 'post-write mismatch', expected: ['POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false], override: (f) => ({
      rename: async (from, to) => { await fs.rename(from, to); if (to === f.sceneFile) await fs.writeFile(to, 'third'); } }) },
  ];
  for (const scenario of cases) {
    const f = await fixture(t), before = await fs.readFile(f.sceneFile);
    f.backupPath = path.join(f.project, '.webvideo-plus', 'backups', `${randomUUID()}.json`);
    const backupRelativePath = path.relative(f.project, f.backupPath).replaceAll('\\', '/');
    const tx = await executeModifyTransaction({ targetPath: f.sceneFile, expectedSha256: sha(before), intendedBytes: Buffer.from('Alice:new;\n'),
      backupPath: f.backupPath, backupBytes: Buffer.from('{}'), backupId: path.basename(f.backupPath, '.json'),
      backupRelativePath, backupProjectRelativePath: backupRelativePath, authorizer: createPathAuthorizer(f.options.configState),
      rootId: 'story', fsOps: { ...ops, ...scenario.override(f) } });
    assert.deepEqual([tx.errorCode, tx.appliedState, tx.retryable], scenario.expected, scenario.name);
    if (['partially_applied', 'unknown_needs_recheck'].includes(tx.appliedState)) assert.ok(tx.backupId, scenario.name);
    if (scenario.name === 'rename error new bytes') assert.equal(tx.sha256, sha(await fs.readFile(f.sceneFile)));
    assert.equal(JSON.stringify(tx).includes(f.base), false, scenario.name);
    assert.doesNotMatch(JSON.stringify(tx), /Bearer\s+[a-z0-9]+/i);
  }
});

test('create transaction cleans a failed exclusive write and reports partial cleanup failure', async (t) => {
  const f = await fixture(t), authorizer = createPathAuthorizer(f.options.configState);
  const targetPath = path.join(f.project, 'game', 'scene', 'chapter', 'new.txt');
  const brokenOps = { ...ops, open: async (file, flags) => {
    const handle = await fs.open(file, flags);
    if (file === targetPath) return { ...handle, writeFile: async () => { throw fault(); }, close: () => handle.close() };
    return handle;
  } };
  const tx = await executeCreateTransaction({ targetPath, intendedBytes: Buffer.from('Alice:new;'), alreadyExistsCode: 'SCENE_ALREADY_EXISTS',
    authorizer, rootId: 'story', targetProjectRelativePath: 'game/scene/chapter/new.txt', fsOps: brokenOps });
  assert.equal(tx.appliedState, 'not_applied'); assert.equal(tx.retryable, true);
  await assert.rejects(fs.lstat(targetPath), { code: 'ENOENT' });
  const partialTarget = path.join(f.project, 'game', 'scene', 'chapter', 'partial.txt');
  const partialOps = { ...brokenOps, rm: async (file, options) => {
    if (file === partialTarget) throw fault();
    return fs.rm(file, options);
  } };
  const partial = await executeCreateTransaction({ targetPath: partialTarget, intendedBytes: Buffer.from('Alice:new;'),
    alreadyExistsCode: 'SCENE_ALREADY_EXISTS', authorizer, rootId: 'story',
    targetProjectRelativePath: 'game/scene/chapter/partial.txt', fsOps: { ...partialOps, open: async (file, flags) => {
      const handle = await fs.open(file, flags);
      if (file === partialTarget) return { writeFile: async () => { throw fault(); }, close: () => handle.close() };
      return handle;
    } } });
  assert.equal(partial.appliedState, 'partially_applied'); assert.equal(partial.retryable, false);
  assert.equal(JSON.stringify(partial).includes(f.base), false);
});

test('line diff caps output and reduces oversized changed regions to one hunk', () => {
  const before = Array.from({ length: 1500 }, (_, i) => `old ${i}\n`).join('');
  const after = Array.from({ length: 1500 }, (_, i) => `new ${i}\n`).join('');
  const diff = diffTextLines(before, after, 'game/scene/start.txt', { maxDiffBytes: 128 });
  assert.equal(diff.hunksTotal, 1); assert.ok(diff.warnings.length);
  assert.equal(diff.diffTruncated, true);
  assert.ok(Buffer.byteLength(diff.unifiedDiff) <= 128);
});
