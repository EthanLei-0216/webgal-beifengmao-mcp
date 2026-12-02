import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { WebSocketServer } from 'ws';
import { syncEditorPreview, syncEditorPreviewInputSchema } from '../dist/tools/preview-sync.js';
import { EDITOR_PREVIEW_SUBPROTOCOL } from '../dist/preview/protocol.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const token = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';
const serviceId = '11223344556677889900aabbccddeeff';
const instanceId = 'terre-instance-test';
const pid = 42424;
const json = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const value = (result) => { assert.equal(result.isError, undefined, JSON.stringify(result.content)); return result.structuredContent; };
const errorCode = (result) => { assert.equal(result.isError, true); return JSON.parse(result.content[0].text).errorCode; };
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-preview-sync-'));
  const dir = await realpath(raw);
  const install = path.join(dir, 'install');
  const games = path.join(install, 'data', 'games');
  const project = path.join(games, 'demo');
  const other = path.join(dir, 'other', 'demo');
  const stateDir = path.join(install, 'WebVideoData');
  await Promise.all([
    mkdir(path.join(install, 'public', 'assets'), { recursive: true }),
    mkdir(path.join(project, 'game', 'scene'), { recursive: true }),
    mkdir(path.join(project, '.webvideo-plus'), { recursive: true }),
    mkdir(path.join(other, 'game', 'scene'), { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);
  const authoring = '{"markers":[]}';
  await writeFile(path.join(project, '.webvideo-plus', 'authoring.json'), authoring);
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Demo;');
  await writeFile(path.join(project, 'game', 'scene', 'start.txt'), 'Alice:hello;\nsetFilter:sepia;\n');
  await writeFile(path.join(project, 'webgal-engine.json'), JSON.stringify({ id: 'open-webgal.webgal', version: '4.6.4' }));
  await writeFile(path.join(other, 'game', 'config.txt'), 'Game_name:Other;');
  await writeFile(path.join(other, 'game', 'scene', 'start.txt'), 'Bob:other;\n');

  let terreMode = 'success';
  const terreHttp = http.createServer((req, res) => {
    if (req.url === '/assets/video-export-instance.json') {
      if (terreMode === 'redirect') { res.writeHead(302, { Location: 'http://example.invalid/' }); res.end(); return; }
      json(res, { id: terreMode === 'mismatch' ? 'different-instance' : instanceId }); return;
    }
    res.writeHead(404).end();
  });
  const terreWs = new WebSocketServer({ server: terreHttp, path: '/api/webgalsync',
    handleProtocols: (protocols) => protocols.has(EDITOR_PREVIEW_SUBPROTOCOL) ? EDITOR_PREVIEW_SUBPROTOCOL : false });
  terreWs.on('connection', (ws) => ws.on('message', (data) => {
    const envelope = JSON.parse(data.toString());
    if (envelope.type === 'preview.query.base-transform') {
      if (terreMode === 'inactive') ws.send(JSON.stringify({ kind: 'error', type: envelope.type, requestId: envelope.requestId,
        error: { code: 'NO_ACTIVE_EDITOR_PREVIEW', message: 'No active embedded preview' } }));
      else if (terreMode !== 'silent') ws.send(JSON.stringify({ kind: 'response', type: envelope.type, requestId: envelope.requestId, payload: {} }));
    } else if (envelope.type === 'preview.command.sync-scene') {
      ws.send(JSON.stringify({ kind: 'response', type: envelope.type, requestId: envelope.requestId, payload: {} }));
      if (terreMode === 'fast_timeout') {
        ws.send(JSON.stringify({ kind: 'event', type: 'preview.event.fast-preview-timeout', payload: {} }));
        return;
      }
      ws.send(JSON.stringify({ kind: 'event', type: 'stage.snapshot.updated', payload: { sceneName: envelope.payload.sceneName,
        sentenceId: envelope.payload.stopBeforeTarget ? Math.max(0, envelope.payload.sentenceId - 1) : envelope.payload.sentenceId,
        stageState: terreMode === 'mygo_real_shape'
          ? {
            bgName: './game/background/__shared/mygobg/bg.webp',
            showName: 'Anon',
            showText: `hello /Users/alice/secret/file ${token} ${dir}`,
            bgm: { src: './game/bgm/theme.mp3', enter: 0, volume: 100 },
            playVocal: './game/vocal/line1.wav',
            enableFilm: 'enable',
            freeFigure: [{ key: 'ann', name: './game/figure/__shared/mygofig/新/anon.model3.json', basePosition: 'center' }],
            live2dMotion: [{ target: 'ann', motion: 'idle01' }],
            live2dExpression: [{ target: 'ann', expression: 'smile01' }],
            effects: [{ target: 'bg-main', transform: { alpha: 0.5 } }],
            PerformList: [{ id: 1 }],
          }
          : { bgName: 'bg.png', showName: 'Alice', showText: `hello ${token} ${dir}`,
            figName: 'alice.png', effects: [{ target: 'bg-main', transform: { alpha: 0.5 } }], PerformList: [] } } }));
    }
  }));
  const terrePort = await listen(terreHttp);
  const videoHttp = http.createServer(async (req, res) => {
    if (req.url === '/health') { json(res, { ok: true, app: 'webgal-video-exporter', version: '0.6.71', pid, serviceId }); return; }
    if (req.url === '/api/authoring/read') { json(res, { exists: true, text: authoring }); return; }
    res.writeHead(404).end();
  });
  const videoPort = await listen(videoHttp);
  const discovery = path.join(install, 'public', 'assets', 'video-export-service.json');
  const session = path.join(stateDir, 'runtime-session.json');
  const writeDiscovery = () => writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${videoPort}`, token, pid, serviceId, version: '0.6.71' }));
  await writeDiscovery();
  await writeFile(path.join(stateDir, 'service-state.json'), JSON.stringify({ pid, serviceId, port: videoPort }));
  const writeSession = (overrides = {}) => writeFile(session, JSON.stringify({ terreDir: install, gamesRoot: games,
    terreUrl: `http://localhost:${terrePort}`, instanceId, ...overrides }));
  await writeSession();
  const configState = { status: 'configured', config: {
    projectRoots: [{ id: 'games', kind: 'collection', path: games }, { id: 'other', kind: 'collection', path: path.dirname(other) }],
    installRoot: install, sharedAssetRoots: [], exportRoots: [],
  } };
  t.after(async () => {
    for (const ws of terreWs.clients) ws.terminate();
    await new Promise((resolve) => terreWs.close(resolve));
    terreHttp.closeAllConnections(); videoHttp.closeAllConnections();
    await Promise.all([new Promise((resolve) => terreHttp.close(resolve)), new Promise((resolve) => videoHttp.close(resolve))]);
    await rm(raw, { recursive: true, force: true });
  });
  return { dir, install, games, project, other, session, configState, writeSession, writeDiscovery,
    setTerreMode(mode) { terreMode = mode; } };
}

test('real stdio advertises 33 tools and the preview synchronization contract', { timeout: 15000 }, async () => {
  const client = new Client({ name: 'preview-sync-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'dist', 'index.js')], cwd: root });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 33);
    const tool = tools.find((item) => item.name === 'sync_editor_preview');
    assert.ok(tool);
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.outputSchema);
    const invalid = await client.callTool({ name: 'sync_editor_preview', arguments: { projectId: 'games/demo', scenePath: 'start.txt', line: 1, statementId: '1:1' } });
    assert.equal(errorCode(invalid), 'INVALID_ARGUMENTS');
  } finally { await client.close(); }
});

test('verified Terre target synchronizes saved physical line, returns committed snapshot, and keeps evidence unverified', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const input = syncEditorPreviewInputSchema.parse({ projectId: 'games/demo', scenePath: 'start.txt', line: 2, stopBeforeTarget: true });
  const result = await syncEditorPreview(input, { configState: f.configState });
  const data = value(result);
  assert.equal(data.sync.status, 'synced');
  assert.equal(data.sync.gamesRootBound, true);
  assert.equal(data.sync.targetWindowProjectVerified, false);
  assert.equal(data.sync.committedStage.bgName, 'bg.png');
  assert.equal(data.target.sentSentenceId, 2);
  assert.equal(data.target.statementId, '2:2');
  assert.ok(data.qa39Warning.includes('QA-39'));
  assert.ok(data.warnings.some((warning) => warning.includes('setFilter')));
  assert.ok(data.warnings.some((warning) => warning.includes('stopBeforeTarget')));
  assert.equal(data.evidenceStatus.visual, 'unverified');
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  assert.ok(!JSON.stringify(result).includes(f.dir));
  assert.ok(!JSON.stringify(result).includes(token));
});

test('MyGO stopBeforeTarget matches sentenceId - 1 and preserves real stageState asset paths', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo', version: '3.2.1' }));
  f.setTerreMode('mygo_real_shape');
  const input = syncEditorPreviewInputSchema.parse({ projectId: 'games/demo', scenePath: 'start.txt', line: 2, stopBeforeTarget: true });
  const result = await syncEditorPreview(input, { configState: f.configState });
  const data = value(result);
  assert.equal(data.sync.status, 'synced');
  assert.equal(data.target.sentSentenceId, 2);
  assert.equal(data.sync.reachedSentenceId, 1);
  assert.ok(!data.warnings.some((warning) => warning.includes('stopBeforeTarget')));
  assert.equal(data.sync.committedStage.bgName, './game/background/__shared/mygobg/bg.webp');
  assert.equal(data.sync.committedStage.bgmSrc, './game/bgm/theme.mp3');
  assert.equal(data.sync.committedStage.vocalSrc, './game/vocal/line1.wav');
  assert.equal(data.sync.committedStage.enableFilm, true);
  assert.deepEqual(data.sync.committedStage.figures, [
    { key: 'ann', name: './game/figure/__shared/mygofig/新/anon.model3.json', basePosition: 'center' },
  ]);
  assert.deepEqual(data.sync.committedStage.live2dMotions, [{ target: 'ann', motion: 'idle01' }]);
  assert.deepEqual(data.sync.committedStage.live2dExpressions, [{ target: 'ann', expression: 'smile01' }]);
  assert.equal(data.sync.committedStage.performCount, 1);
  assert.ok(!JSON.stringify(result).includes('/Users/alice/secret'));
  assert.ok(!JSON.stringify(result).includes(f.dir));
  assert.ok(!JSON.stringify(result).includes(token));
});

test('Terre fast-preview timeout is failed and does not invent a matching snapshot', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  f.setTerreMode('fast_timeout');
  const input = syncEditorPreviewInputSchema.parse({ projectId: 'games/demo', scenePath: 'start.txt', line: 1 });
  const data = value(await syncEditorPreview(input, { configState: f.configState }));
  assert.equal(data.sync.status, 'failed');
  assert.equal(data.sync.reasonCode, 'FAST_PREVIEW_TIMEOUT');
  assert.equal(data.sync.snapshotReceived, false);
});

test('missing preview, absent service configuration, and invalid target identity return honest statuses', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  const input = syncEditorPreviewInputSchema.parse({ projectId: 'games/demo', scenePath: 'start.txt', statementId: '1:1' });
  f.setTerreMode('inactive');
  assert.equal(value(await syncEditorPreview(input, { configState: f.configState })).sync.reasonCode, 'NO_ACTIVE_EDITOR_PREVIEW');
  f.setTerreMode('silent');
  assert.equal(value(await syncEditorPreview({ ...input, timeoutMs: 1000 }, { configState: f.configState })).sync.reasonCode, 'NO_ACTIVE_EDITOR_PREVIEW');
  f.setTerreMode('success');
  assert.equal(value(await syncEditorPreview(input, { configState: { status: 'configured', config: { ...f.configState.config, installRoot: undefined } } })).sync.reasonCode, 'INSTALL_ROOT_UNCONFIGURED');
  await f.writeSession({ terreUrl: undefined });
  assert.equal(value(await syncEditorPreview(input, { configState: f.configState })).sync.reasonCode, 'TERRE_NOT_RUNNING');
  await rm(path.join(f.install, 'public', 'assets', 'video-export-service.json'));
  assert.equal(value(await syncEditorPreview(input, { configState: f.configState })).sync.reasonCode, 'SERVICE_NOT_RUNNING');
  await f.writeDiscovery();
  await f.writeSession({ terreUrl: 'http://example.invalid:1234' });
  assert.equal(errorCode(await syncEditorPreview(input, { configState: f.configState })), 'TARGET_URL_REJECTED');
  await f.writeSession({ terreUrl: 'http://localhost:1234', gamesRoot: path.dirname(f.other) });
  assert.equal(errorCode(await syncEditorPreview(input, { configState: f.configState })), 'GAMES_ROOT_SPLIT_BRAIN');
  await f.writeSession();
  assert.equal(errorCode(await syncEditorPreview({ ...input, projectId: 'other/demo' }, { configState: f.configState })), 'GAMES_ROOT_MISMATCH');
  f.setTerreMode('redirect');
  assert.equal(errorCode(await syncEditorPreview(input, { configState: f.configState })), 'REDIRECT_REJECTED');
  f.setTerreMode('mismatch');
  assert.equal(errorCode(await syncEditorPreview(input, { configState: f.configState })), 'SERVICE_IDENTITY_MISMATCH');
  assert.equal(errorCode(await syncEditorPreview({ ...input, expectedSha256: '0'.repeat(64) }, { configState: f.configState })), 'SHA256_MISMATCH');
  for (const result of [await syncEditorPreview(input, { configState: f.configState }),
    await syncEditorPreview({ ...input, projectId: 'other/demo' }, { configState: f.configState })]) {
    assert.ok(!JSON.stringify(result).includes(f.dir));
    assert.ok(!JSON.stringify(result).includes(token));
  }
});
