import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { commitScenePatch, commitScenePatchInputSchema, createScene, createSceneInputSchema,
  updateConfig, updateConfigInputSchema } from '../dist/tools/scene-writing.js';
import { listBackups, listBackupsInputSchema, previewRestoreDiff, previewRestoreDiffInputSchema,
  restoreBackup, restoreBackupInputSchema } from '../dist/tools/backups.js';
import { readConfig, readConfigInputSchema } from '../dist/tools/config-assets.js';
import { readScene, readSceneInputSchema } from '../dist/tools/scene-reading.js';
import { planScenePatch, planScenePatchInputSchema } from '../dist/tools/scene-planning.js';
import { parseConfigText } from '../dist/webgal/config-editor.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const sha = (data) => createHash('sha256').update(data).digest('hex');
const value = (result) => JSON.parse(result.content[0].text);
const backupDir = (f) => path.join(f.project, '.webvideo-plus', 'backups');
const target = (statementId) => ({ statementId });

async function fixture(t, sceneText = '\uFEFFAlice:hello;\r\nwait:100;\r\n', configText = '\uFEFF; comment\r\nGame_name: Test; tail\r\n\r\nGame_key: old;\r\n') {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-write-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'story'), sceneDir = path.join(project, 'game', 'scene');
  const install = path.join(base, 'install');
  await mkdir(sceneDir, { recursive: true });
  await mkdir(install);
  const sceneFile = path.join(sceneDir, 'start.txt'), configFile = path.join(project, 'game', 'config.txt');
  await writeFile(sceneFile, sceneText); await writeFile(configFile, configText);
  const config = { projectRoots: [{ id: 'story', kind: 'project', path: project }], installRoot: install, sharedAssetRoots: [], exportRoots: [] };
  const configPath = path.join(base, 'local.json'); await writeFile(configPath, JSON.stringify(config));
  const options = { configState: { status: 'configured', config } };
  const commit = (args) => commitScenePatch(commitScenePatchInputSchema.parse({ projectId: 'story', scenePath: 'start.txt', ...args }), options);
  const create = (args) => createScene(createSceneInputSchema.parse({ projectId: 'story', ...args }), options);
  const update = (args) => updateConfig(updateConfigInputSchema.parse({ projectId: 'story', ...args }), options);
  return { base, project, sceneDir, sceneFile, configFile, install, configPath, options, commit, create, update };
}
async function backupFiles(dir) {
  try { return await readdir(dir); } catch { return []; }
}

test('real stdio exposes 33 tools and six exact contracts with paired structured JSON', async (t) => {
  const f = await fixture(t);
  const client = new Client({ name: 'write-contract', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')],
    cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath } }));
  try {
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 33);
    const annotations = {
      commit_scene_patch: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      create_scene: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      update_config: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      list_backups: { readOnlyHint: true, idempotentHint: true },
      preview_restore_diff: { readOnlyHint: true, idempotentHint: true },
      restore_backup: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    };
    for (const [name, expected] of Object.entries(annotations)) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, name);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
      assert.deepEqual(tool.annotations, expected);
      assert.equal('force' in tool.inputSchema.properties, false);
      assert.equal('ignoreActiveService' in tool.inputSchema.properties, false);
      if (['commit_scene_patch', 'create_scene', 'update_config', 'restore_backup'].includes(name)) {
        assert.deepEqual(tool.outputSchema.properties.appliedState.enum,
          ['not_applied', 'applied', 'partially_applied', 'unknown_needs_recheck']);
        assert.deepEqual(tool.outputSchema.properties.serviceCheck.enum,
          ['offline_no_discovery', 'offline_stale_discovery']);
      }
    }
    const raw = await readFile(f.sceneFile);
    const result = await client.callTool({ name: 'commit_scene_patch', arguments: { projectId: 'story', scenePath: 'start.txt',
      expectedSha256: sha(raw), edits: [{ op: 'replace_content', target: target('1:1'), content: 'hello' }] } });
    assert.deepEqual(value(result), result.structuredContent);
    assert.equal(value(result).changed, false);
    const listed = await client.callTool({ name: 'list_backups', arguments: { projectId: 'story' } });
    assert.deepEqual(value(listed), listed.structuredContent);
    assert.equal(value(listed).total, 0);
    assert.doesNotMatch(JSON.stringify({ result, listed }), /[A-Za-z]:[\\/]|Bearer\s|\\\\[^\s]+/);
  } finally { await client.close(); }
});

test('planned edits, fullText, byte hash, BOM and CRLF round-trip; truncated and stale baselines reject', async (t) => {
  const f = await fixture(t), original = await readFile(f.sceneFile), baseSha = sha(original);
  const edits = [{ op: 'replace_content', target: target('1:1'), content: 'new line' }];
  const plan = value(await planScenePatch(planScenePatchInputSchema.parse({ projectId: 'story', scenePath: 'start.txt',
    expectedSha256: baseSha, includeProposedText: true, edits }), f.options));
  const committed = value(await f.commit({ expectedSha256: baseSha, edits }));
  assert.equal(committed.appliedState, 'applied');
  assert.equal(committed.sha256, sha(await readFile(f.sceneFile)));
  assert.equal((await readFile(f.sceneFile)).toString('utf8'), `\uFEFF${plan.proposedText}`);
  assert.equal(committed.serviceCheck, 'offline_no_discovery');
  const saved = await readFile(f.sceneFile), savedSha = sha(saved);
  for (const args of [
    { expectedSha256: savedSha, edits, baselineTruncated: true },
    { expectedSha256: savedSha, fullText: 'Alice:x;', baselineTruncated: true },
  ]) assert.equal(value(await f.commit(args)).errorCode, 'TRUNCATED_BASELINE_REJECTED');
  assert.equal(value(await f.commit({ expectedSha256: savedSha, fullText: 'Alice:x;' })).errorCode, 'INVALID_ARGUMENTS');
  assert.equal(value(await f.commit({ expectedSha256: '0'.repeat(64), fullText: 'Alice:x;', baselineTruncated: false })).errorCode, 'SHA256_MISMATCH');
  assert.deepEqual(await readFile(f.sceneFile), saved);
  const full = value(await f.commit({ expectedSha256: savedSha, fullText: '\uFEFFAlice:final;\nwait:200;\n', baselineTruncated: false }));
  assert.equal(full.appliedState, 'applied');
  assert.equal((await readFile(f.sceneFile)).toString('utf8'), '\uFEFFAlice:final;\r\nwait:200;\r\n');
  const beforeNoop = await backupFiles(backupDir(f));
  const noOp = value(await f.commit({ expectedSha256: full.sha256, fullText: 'Alice:final;\nwait:200;\n', baselineTruncated: false }));
  assert.equal(noOp.changed, false); assert.equal(noOp.appliedState, 'not_applied');
  assert.deepEqual(await backupFiles(backupDir(f)), beforeNoop);
  assert.equal(JSON.stringify({ committed, full, noOp }).includes(f.base), false);
});

test('mixed line ending scene short-circuits logical no-op edits without modifying disk or writing backups', async (t) => {
  const f = await fixture(t, 'Alice:hello;\r\nwait:100;\n'), before = await readFile(f.sceneFile);
  const noOp = value(await f.commit({
    expectedSha256: sha(before),
    edits: [{ op: 'find_replace_text', find: 'missing-token', replace: 'x' }],
  }));
  assert.equal(noOp.changed, false);
  assert.equal(noOp.appliedState, 'not_applied');
  assert.equal(noOp.lineEnding, 'mixed');
  assert.deepEqual(await readFile(f.sceneFile), before);
  assert.deepEqual(await backupFiles(backupDir(f)), []);
});

test('new syntax errors reject, existing errors can be reduced, and explicit override permits them', async (t) => {
  const f = await fixture(t, 'wait:bad;\nAlice:hello;\n');
  let raw = await readFile(f.sceneFile);
  const rejected = value(await f.commit({ expectedSha256: sha(raw), fullText: 'wait:bad;\nwait:oops;\n', baselineTruncated: false }));
  assert.equal(rejected.errorCode, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(rejected.details.diagnostics) && rejected.details.diagnostics.length > 0);
  assert.ok(rejected.details.diagnostics.every((item) => item.severity === 'error'));
  assert.deepEqual(await readFile(f.sceneFile), raw);
  const reduced = value(await f.commit({ expectedSha256: sha(raw), edits: [{ op: 'replace_statement', target: target('1:1'), text: 'wait:100;' }] }));
  assert.equal(reduced.appliedState, 'applied');
  assert.equal(reduced.postValidation.newErrorCount, 0);
  raw = await readFile(f.sceneFile);
  const override = value(await f.commit({ expectedSha256: sha(raw), fullText: 'wait:oops;\n', baselineTruncated: false, allowValidationErrors: true }));
  assert.equal(override.appliedState, 'applied');
  assert.ok(override.postValidation.errorCount > 0);
});

test('scene creation is exclusive, supports nested directories and encoding, and makes no backup', async (t) => {
  const f = await fixture(t);
  const root = value(await f.create({ scenePath: 'next.txt', content: '\uFEFFAlice:next;\n', bom: true, lineEnding: 'crlf' }));
  assert.equal(root.appliedState, 'applied');
  assert.equal((await readFile(path.join(f.sceneDir, 'next.txt'))).toString('utf8'), '\uFEFFAlice:next;\r\n');
  const nested = value(await f.create({ scenePath: 'chapter/ending.txt', content: 'Alice:end;\r\n' }));
  assert.equal(nested.appliedState, 'applied');
  assert.equal((await readFile(path.join(f.sceneDir, 'chapter', 'ending.txt'))).toString('utf8'), 'Alice:end;\r\n');
  assert.equal(value(await f.create({ scenePath: 'next.txt', content: 'Alice:overwrite;' })).errorCode, 'SCENE_ALREADY_EXISTS');
  for (const name of ['.hidden.txt', 'sub/.hidden.txt', 'image.png', '../escape.txt', '.txt'])
    assert.equal(value(await f.create({ scenePath: name, content: 'Alice:x;' })).errorCode, 'INVALID_SCENE_PATH');
  const createFailed = value(await f.create({ scenePath: 'bad.txt', content: 'wait:bad;' }));
  assert.equal(createFailed.errorCode, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(createFailed.details.diagnostics) && createFailed.details.diagnostics.length > 0);
  assert.deepEqual(await backupFiles(backupDir(f)), []);
});

test('config updates preserve comments and styles, remove duplicate keys, and create config backups', async (t) => {
  const f = await fixture(t, 'Alice:hi;\n', '\uFEFF; comment\r\nGame_name: Old; note\r\n\r\nGame_key: first;\r\nGame_key: second;\r\nTitle_img: old;\r\n');
  const original = await readFile(f.configFile), expectedSha256 = sha(original);
  const result = value(await f.update({ expectedSha256, updates: { Game_name: 'New', Game_key: '', Title_img: null, Added: 'yes' } }));
  assert.equal(result.appliedState, 'applied');
  assert.equal(result.hasBom, true); assert.equal(result.lineEnding, 'crlf');
  assert.ok(result.warnings.some((warning) => warning.includes('Duplicate')));
  const text = (await readFile(f.configFile)).toString('utf8');
  assert.equal(text, '\uFEFF; comment\r\nGame_name: New; note\r\n\r\nGame_key:;\r\nAdded: yes;\r\n');
  assert.deepEqual(result.updatedKeys.sort(), ['Game_key', 'Game_name']);
  assert.deepEqual(result.addedKeys, ['Added']); assert.deepEqual(result.removedKeys, ['Title_img']);
  assert.equal(result.values.Game_key, '');
  assert.match(result.backupRelativePath, /^\.webvideo-plus\/backups\/config\/[^/]+\.json$/);
  const data = JSON.parse(await readFile(path.join(f.project, ...result.backupRelativePath.split('/')), 'utf8'));
  assert.equal(data.beforeHasBom, true); assert.equal(data.before, original.toString('utf8').slice(1));
  assert.equal(data.path, 'games/story/game/config.txt');
  const mygoEmptyStyle = value(await f.update({ expectedSha256: result.sha256, updates: { Empty_key: '', Spaced_extra: '1' } }));
  assert.equal(mygoEmptyStyle.appliedState, 'applied');
  assert.match((await readFile(f.configFile)).toString('utf8'), /Empty_key:;\r\nSpaced_extra: 1;/);
  const noOp = value(await f.update({ expectedSha256: mygoEmptyStyle.sha256, updates: { Game_name: 'New' } }));
  assert.equal(noOp.changed, false);
  assert.equal(noOp.hasBom, true); assert.equal(noOp.lineEnding, 'crlf');
  assert.equal(value(await f.update({ expectedSha256: '0'.repeat(64), updates: { Game_name: 'x' } })).errorCode, 'SHA256_MISMATCH');
  assert.equal(value(await f.update({ expectedSha256: mygoEmptyStyle.sha256, updates: { Game_name: 'a', ' Game_name ': 'b' } })).errorCode, 'INVALID_CONFIG_UPDATE');
  for (const bad of ['semi;colon', 'line\nbreak'])
    assert.equal(value(await f.update({ expectedSha256: mygoEmptyStyle.sha256, updates: { Game_name: bad } })).errorCode, 'INVALID_CONFIG_UPDATE');
  const official = parseConfigText('Game_name:Old;\n');
  assert.equal(official.values.Game_name, 'Old');
  assert.equal((await backupFiles(path.join(backupDir(f), 'config'))).length, 2);
});

test('offline checks reject missing installRoot and distinguish stale discovery, active service and mismatch', async (t) => {
  const f = await fixture(t);
  const noInstall = { configState: { status: 'configured', config: { ...f.options.configState.config, installRoot: undefined } } };
  let raw = await readFile(f.sceneFile);
  const blocked = value(await createScene(createSceneInputSchema.parse({ projectId: 'story', scenePath: 'unverified.txt', content: 'Alice:ok;' }), noInstall));
  assert.equal(blocked.errorCode, 'INSTALL_ROOT_UNCONFIGURED');
  assert.equal(blocked.retryable, false);
  assert.equal(blocked.details.appliedState, 'not_applied');
  const noInstallCommit = value(await commitScenePatch(commitScenePatchInputSchema.parse({ projectId: 'story', scenePath: 'start.txt',
    expectedSha256: sha(raw), fullText: 'Alice:changed;', baselineTruncated: false }), noInstall));
  const configBeforeNoInstall = await readFile(f.configFile);
  const noInstallUpdate = value(await updateConfig(updateConfigInputSchema.parse({ projectId: 'story',
    expectedSha256: sha(configBeforeNoInstall), updates: { Game_name: 'Changed' } }), noInstall));
  for (const result of [noInstallCommit, noInstallUpdate]) {
    assert.equal(result.errorCode, 'INSTALL_ROOT_UNCONFIGURED');
    assert.equal(result.retryable, false);
    assert.equal(result.details.appliedState, 'not_applied');
  }
  assert.deepEqual(await readFile(f.sceneFile), raw);
  assert.deepEqual(await readFile(f.configFile), configBeforeNoInstall);
  assert.deepEqual(await backupFiles(backupDir(f)), []);
  await assert.rejects(readFile(path.join(f.sceneDir, 'unverified.txt')), { code: 'ENOENT' });
  for (const read of [
    await readScene(readSceneInputSchema.parse({ projectId: 'story', scenePath: 'start.txt' }), noInstall),
    await readConfig(readConfigInputSchema.parse({ projectId: 'story' }), noInstall),
    await listBackups(listBackupsInputSchema.parse({ projectId: 'story' }), noInstall),
  ]) assert.equal(read.isError, undefined);
  const publicAssets = path.join(f.install, 'public', 'assets'); await mkdir(publicAssets, { recursive: true });
  const discoveryFile = path.join(publicAssets, 'video-export-service.json');
  const serviceId = 'a'.repeat(32), token = 'b'.repeat(48);
  const server = createHttpServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', pid: process.pid, serviceId, version: 'test' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  await writeFile(discoveryFile, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token, pid: process.pid, serviceId, version: 'test' }));
  const active = value(await f.commit({ expectedSha256: sha(raw), fullText: 'Alice:x;', baselineTruncated: false }));
  assert.equal(active.errorCode, 'EDITOR_SERVICE_ACTIVE'); assert.equal(active.retryable, true);
  assert.deepEqual(await readFile(f.sceneFile), raw);
  assert.equal(value(await f.create({ scenePath: 'active.txt', content: 'Alice:x;' })).errorCode, 'EDITOR_SERVICE_ACTIVE');
  const configBefore = await readFile(f.configFile);
  assert.equal(value(await f.update({ expectedSha256: sha(configBefore), updates: { Game_name: 'x' } })).errorCode, 'EDITOR_SERVICE_ACTIVE');
  assert.deepEqual(await readFile(f.configFile), configBefore);
  await assert.rejects(readFile(path.join(f.sceneDir, 'active.txt')), { code: 'ENOENT' });
  await writeFile(discoveryFile, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token, pid: process.pid, serviceId: 'c'.repeat(32), version: 'test' }));
  assert.equal(value(await f.create({ scenePath: 'mismatch.txt', content: 'Alice:x;' })).errorCode, 'EDITOR_SERVICE_STATUS_UNCERTAIN');
  await new Promise((resolve) => server.close(resolve));
  const stalePort = port;
  await writeFile(discoveryFile, JSON.stringify({ baseUrl: `http://127.0.0.1:${stalePort}`, token, pid: 2147483647, serviceId, version: 'test' }));
  const stale = value(await f.create({ scenePath: 'stale.txt', content: 'Alice:stale;' }));
  assert.equal(stale.serviceCheck, 'offline_stale_discovery'); assert.ok(stale.warnings.length);
  await rm(discoveryFile);
  const missing = value(await f.create({ scenePath: 'missing.txt', content: 'Alice:ok;' }));
  assert.equal(missing.serviceCheck, 'offline_no_discovery');
  assert.equal(JSON.stringify({ active, stale, missing }).includes(token), false);
});

test('a loopback health timeout fails closed without changing the target', async (t) => {
  const f = await fixture(t), before = await readFile(f.sceneFile);
  const serviceId = 'f'.repeat(32), token = 'a'.repeat(48);
  const server = createHttpServer(() => { /* Leave /health pending until the client times out. */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const discovery = path.join(f.install, 'public', 'assets', 'video-export-service.json');
  await mkdir(path.dirname(discovery), { recursive: true });
  await writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}`, token,
    pid: process.pid, serviceId, version: 'test' }));
  try {
    const options = { ...f.options, localHttp: { timeoutMs: 100 } };
    const result = value(await createScene(createSceneInputSchema.parse({ projectId: 'story', scenePath: 'timeout.txt',
      content: 'Alice:x;' }), options));
    assert.equal(result.errorCode, 'EDITOR_SERVICE_STATUS_UNCERTAIN');
    assert.equal(result.details.reasonCode, 'REQUEST_TIMEOUT');
    assert.deepEqual(await readFile(f.sceneFile), before);
    assert.equal(JSON.stringify(result).includes(token), false);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('active export jobs block scene writes with no disk changes; missing summary preserves editor-active behavior', async (t) => {
  const f = await fixture(t), before = await readFile(f.sceneFile);
  const serviceId = 'c'.repeat(32), token = 'd'.repeat(48);
  let summaryAvailable = true;
  const server = createHttpServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') return res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter',
      pid: process.pid, serviceId, version: 'test' }));
    if (req.url === '/api/jobs/summary' && summaryAvailable) return res.end(JSON.stringify([
      { id: '12345678-1234-1234-1234-123456789abc', state: 'running', analysisOnly: false },
      { id: '12345678-1234-1234-1234-123456789abd', state: 'queued', analysisOnly: true },
    ]));
    res.writeHead(404).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const discovery = path.join(f.install, 'public', 'assets', 'video-export-service.json');
  await mkdir(path.dirname(discovery), { recursive: true });
  await writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}`,
    token, pid: process.pid, serviceId, version: 'test' }));
  const blocked = value(await f.commit({ expectedSha256: sha(before), fullText: 'Alice:changed;', baselineTruncated: false }));
  assert.equal(blocked.errorCode, 'EXPORT_JOB_ACTIVE');
  assert.equal(blocked.retryable, true);
  assert.equal(blocked.details.activeJobCount, 2);
  assert.equal(blocked.details.activeExportJobCount, 1);
  assert.equal(blocked.details.activeJobIds.length, 2);
  assert.deepEqual(await readFile(f.sceneFile), before);
  summaryAvailable = false;
  const fallback = value(await f.commit({ expectedSha256: sha(before), fullText: 'Alice:changed;', baselineTruncated: false }));
  assert.equal(fallback.errorCode, 'EDITOR_SERVICE_ACTIVE');
  assert.deepEqual(await readFile(f.sceneFile), before);
  assert.doesNotMatch(JSON.stringify({ blocked, fallback }), /webgal-write-|Bearer|video-export-service\.json/);
});

test('existing intermediate junctions reject writes', async (t) => {
  const f = await fixture(t), outside = path.join(f.base, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'target.txt'), 'Alice:outside;\n');
  const junction = path.join(f.sceneDir, 'linked');
  try { await symlink(outside, junction, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Junction creation requires host privilege'); throw error; }
  assert.equal(value(await f.create({ scenePath: 'linked/escape.txt', content: 'Alice:x;' })).errorCode, 'SCENE_NOT_WRITABLE');
  assert.equal(value(await f.commit({ scenePath: 'linked/target.txt', expectedSha256: sha('Alice:outside;\n'), fullText: 'Alice:x;', baselineTruncated: false })).errorCode, 'SCENE_NOT_WRITABLE');
  const inside = path.join(f.sceneDir, 'inside'); await mkdir(inside);
  await writeFile(path.join(inside, 'sub.txt'), 'Alice:inside;\n');
  const nested = path.join(f.sceneDir, 'nested');
  try { await symlink(inside, nested, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Junction creation requires host privilege'); throw error; }
  assert.equal(value(await f.create({ scenePath: 'nested/blocked.txt', content: 'Alice:x;' })).errorCode, 'SCENE_NOT_WRITABLE');
  assert.equal(value(await f.commit({ scenePath: 'nested/sub.txt', expectedSha256: sha('Alice:inside;\n'), fullText: 'Alice:x;', baselineTruncated: false })).errorCode, 'SCENE_NOT_WRITABLE');
});

test('collection projectRoots work end-to-end across write, create, config, and backup restore', async (t) => {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-col-write-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), gamesDir = path.join(base, 'games'), story = path.join(gamesDir, 'story');
  const sceneDir = path.join(story, 'game', 'scene');
  await mkdir(sceneDir, { recursive: true });
  const sceneFile = path.join(sceneDir, 'start.txt'), configFile = path.join(story, 'game', 'config.txt');
  await writeFile(sceneFile, '\uFEFFAlice:collection;\r\n');
  await writeFile(configFile, 'Game_name: Collection;\n');
  const options = { configState: { status: 'configured', config: { projectRoots: [{ id: 'games', kind: 'collection', path: gamesDir }],
    installRoot: path.join(base, 'install'), sharedAssetRoots: [], exportRoots: [] } } };
  await mkdir(options.configState.config.installRoot);
  const projectId = 'games/story';
  const sceneBefore = await readFile(sceneFile), configBefore = await readFile(configFile);
  const patched = value(await commitScenePatch(commitScenePatchInputSchema.parse({
    projectId, scenePath: 'start.txt', expectedSha256: sha(sceneBefore),
    edits: [{ op: 'replace_content', target: target('1:1'), content: 'edited' }],
  }), options));
  assert.equal(patched.appliedState, 'applied');
  assert.equal(patched.serviceCheck, 'offline_no_discovery');
  const created = value(await createScene(createSceneInputSchema.parse({
    projectId, scenePath: 'ep2.txt', content: 'Bob:ep2;\n',
  }), options));
  assert.equal(created.appliedState, 'applied');
  const updated = value(await updateConfig(updateConfigInputSchema.parse({
    projectId, expectedSha256: sha(configBefore), updates: { Game_name: 'Updated' },
  }), options));
  assert.equal(updated.appliedState, 'applied');
  const listed = value(await listBackups(listBackupsInputSchema.parse({ projectId }), options));
  assert.equal(listed.total, 2);
  const diff = value(await previewRestoreDiff(previewRestoreDiffInputSchema.parse({ projectId, backupId: patched.backupId }), options));
  assert.equal(diff.changed, true);
  const restored = value(await restoreBackup(restoreBackupInputSchema.parse({
    projectId, backupId: patched.backupId, expectedCurrentSha256: patched.sha256,
  }), options));
  assert.equal(restored.appliedState, 'applied');
  assert.deepEqual(await readFile(sceneFile), sceneBefore);
  assert.equal(JSON.stringify({ patched, created, updated, listed, diff, restored }).includes(base), false);
});

test('protected install paths reject writes', async (t) => {
  const f = await fixture(t);
  const installProject = path.join(f.install, 'public'); await mkdir(path.join(installProject, 'game', 'scene'), { recursive: true });
  await writeFile(path.join(installProject, 'game', 'config.txt'), 'Game_name:x;');
  const protectedOptions = { configState: { status: 'configured', config: { ...f.options.configState.config,
    projectRoots: [{ id: 'install', kind: 'project', path: installProject }] } } };
  const protectedResult = value(await createScene(createSceneInputSchema.parse({ projectId: 'install', scenePath: 'blocked.txt', content: 'Alice:x;' }), protectedOptions));
  assert.equal(protectedResult.errorCode, 'SCENE_NOT_WRITABLE');
});
