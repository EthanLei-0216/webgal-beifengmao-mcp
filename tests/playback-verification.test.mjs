import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import WebSocket from 'ws';
import { startPreviewServer } from '../dist/preview/preview-server.js';
import { EDITOR_PREVIEW_SUBPROTOCOL } from '../dist/preview/protocol.js';
import { collectEffectiveStageProbe, isAllowedBrowserRequest, isAllowedBrowserWebSocket } from '../dist/preview/browser-session.js';
import { verifyScenePlayback, verifyScenePlaybackInputSchema } from '../dist/tools/playback-verification.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const token = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';

async function fixture(t, withIndex = true) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-playback-'));
  const dir = await realpath(raw);
  const games = path.join(dir, 'games');
  const project = path.join(games, 'demo');
  const shared = path.join(dir, 'shared');
  const overlay = path.join(dir, 'overlay');
  await Promise.all([
    mkdir(path.join(project, 'game', 'scene'), { recursive: true }),
    mkdir(path.join(project, 'game', 'background'), { recursive: true }),
    mkdir(path.join(shared), { recursive: true }),
    mkdir(path.join(overlay, 'assets'), { recursive: true }),
    mkdir(path.join(overlay, 'game'), { recursive: true }),
  ]);
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Demo;');
  await writeFile(path.join(project, 'game', 'scene', 'start.txt'), 'changeBg:bg.png;\nchangeFigure:alice.png;\nsetFilter:blur;\n');
  await writeFile(path.join(project, 'webgal-engine.json'), JSON.stringify({ id: 'open-webgal.webgal', version: '4.6.4' }));
  if (withIndex) await writeFile(path.join(project, 'index.html'), '<html>demo</html>');
  await writeFile(path.join(project, 'game', 'background', 'bg.png'), 'project-bg');
  await mkdir(path.join(project, 'game', 'figure', '新', '.compat'), { recursive: true });
  await mkdir(path.join(project, 'game', 'figure', '.hidden'), { recursive: true });
  await mkdir(path.join(project, 'game', 'scene', '.compat'), { recursive: true });
  await mkdir(path.join(shared, '新', '.mtn_exp'), { recursive: true });
  await writeFile(path.join(project, 'game', 'figure', '新', '.compat', 'compat.json'), '{}');
  await writeFile(path.join(project, 'game', 'figure', '.hidden', 'secret.txt'), 'secret');
  await writeFile(path.join(project, 'game', 'scene', '.compat', 'nope.txt'), 'nope');
  await writeFile(path.join(shared, '新', '.mtn_exp', 'smile.exp3.json'), '{}');
  await writeFile(path.join(shared, 'shared.png'), 'shared-file');
  await writeFile(path.join(overlay, 'index.html'), '<html>overlay</html>');
  await writeFile(path.join(overlay, 'assets', 'engine.js'), 'engine');
  await writeFile(path.join(overlay, 'game', 'secret.txt'), 'should-not-fall-back');
  const configPath = path.join(dir, 'local.json');
  const config = { projectRoots: [{ id: 'games', kind: 'collection', path: games }],
    sharedAssetRoots: [{ id: 'shared', libraryId: 'lib', path: shared }] };
  await writeFile(configPath, JSON.stringify(config));
  const configState = { status: 'configured', config: { ...config, exportRoots: [] } };
  t.after(() => rm(raw, { recursive: true, force: true }));
  return { dir, games, project, shared, overlay, configPath, configState, marker: path.join(dir, 'closed.txt') };
}

function httpRequest(port, requestPath, method = 'GET', host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: requestPath, method, headers: { Host: host } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject); request.end();
  });
}

test('isolated preview server enforces loopback Host, read-only static boundaries, shared authorization, and overlay scope', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const server = await startPreviewServer({ projectDir: f.project, configState: f.configState });
  t.after(() => server.close());
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await httpRequest(server.port, '/index.html')).status, 200);
  assert.equal((await httpRequest(server.port, '/index.html')).headers['cache-control'], 'no-store');
  assert.equal((await httpRequest(server.port, '/index.html', 'HEAD')).body, '');
  assert.equal((await httpRequest(server.port, '/index.html', 'POST')).status, 405);
  assert.equal((await httpRequest(server.port, '/index.html', 'GET', 'evil.invalid')).status, 403);
  assert.equal((await httpRequest(server.port, '/%2e%2e/outside.txt')).status, 403);
  assert.equal((await httpRequest(server.port, '/.webvideo-plus/authoring.json')).status, 403);
  assert.equal((await httpRequest(server.port, `/game/figure/${encodeURIComponent('新')}/.compat/compat.json`)).status, 200);
  assert.equal((await httpRequest(server.port, `/game/figure/__shared/lib/${encodeURIComponent('新')}/.mtn_exp/smile.exp3.json`)).status, 200);
  assert.equal((await httpRequest(server.port, '/game/figure/.hidden/secret.txt')).status, 403);
  assert.equal((await httpRequest(server.port, '/game/scene/.compat/nope.txt')).status, 403);
  assert.equal((await httpRequest(server.port, '/game/background/__shared/lib/shared.png')).body, 'shared-file');
  assert.equal((await httpRequest(server.port, '/game/background/__shared/unknown/shared.png')).status, 403);
  const outside = path.join(f.dir, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'private.txt'), 'private');
  await symlink(outside, path.join(f.project, 'game', 'background', 'escape'), 'junction');
  assert.equal((await httpRequest(server.port, '/game/background/escape/private.txt')).status, 403);

  const noIndex = await fixture(t, false);
  const overlayServer = await startPreviewServer({ projectDir: noIndex.project, configState: noIndex.configState, overlayDir: noIndex.overlay });
  t.after(() => overlayServer.close());
  assert.equal((await httpRequest(overlayServer.port, '/index.html')).body, '<html>overlay</html>');
  assert.equal((await httpRequest(overlayServer.port, '/assets/engine.js')).status, 200);
  assert.equal((await httpRequest(overlayServer.port, '/game/secret.txt')).status, 404);
});

test('preview WebSocket requires protocol and Origin and handles registration, ready, snapshots, and commands', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const server = await startPreviewServer({ projectDir: f.project, configState: f.configState });
  t.after(() => server.close());
  const url = `ws://127.0.0.1:${server.port}/api/webgalsync`;
  const rejected = new WebSocket(url, 'wrong-protocol', { origin: server.url });
  await assert.rejects(new Promise((resolve, reject) => { rejected.once('open', resolve); rejected.once('error', reject); }));
  const wrongOrigin = new WebSocket(url, EDITOR_PREVIEW_SUBPROTOCOL, { origin: 'http://example.invalid' });
  await assert.rejects(new Promise((resolve, reject) => { wrongOrigin.once('open', resolve); wrongOrigin.once('error', reject); }));
  const ws = new WebSocket(url, EDITOR_PREVIEW_SUBPROTOCOL, { origin: server.url });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const registration = new Promise((resolve) => ws.once('message', (raw) => resolve(JSON.parse(raw.toString()))));
  ws.send(JSON.stringify({ kind: 'request', type: 'session.register-preview', requestId: 'r1', payload: {} }));
  assert.deepEqual(await registration, { kind: 'response', type: 'session.register-preview', requestId: 'r1', payload: {} });
  ws.send(JSON.stringify({ kind: 'event', type: 'preview.ready.updated', payload: { ready: true } }));
  await server.waitForReady(1000);
  ws.send(JSON.stringify({ kind: 'event', type: 'stage.snapshot.updated', payload: { sceneName: 'start.txt', sentenceId: 1, stageState: {} } }));
  assert.equal((await server.waitForSnapshot((snapshot) => snapshot.sentenceId === 1, 1000)).sentenceId, 1);
  ws.on('message', (raw) => { const envelope = JSON.parse(raw.toString()); if (envelope.kind === 'request') {
    ws.send(JSON.stringify({ kind: 'response', type: envelope.type, requestId: envelope.requestId, payload: { ok: true } }));
  } });
  assert.deepEqual(await server.sendCommand('preview.command.sync-scene', {}, 1000), { ok: true });
});

test('effective probe computes alphaFilterVal, bounds, animation collisions, and Live2D errors in one evaluate', async () => {
  const prior = globalThis.window;
  globalThis.window = {
    __PIXI_APP__: { renderer: { gl: { RENDERER: 1, getParameter: () => 'GPU', isContextLost: () => false } } },
    PIXIapp: { stageWidth: 1280, stageHeight: 720,
      backgroundObjects: new Map([['bg-main', { pixiContainer: { visible: true, alpha: 0.8, alphaFilterVal: 0.5,
        getBounds: () => ({ x: 10, y: 0, width: 1270, height: 720 }), filters: [] } }]]),
      figureObjects: new Map([['fig', { sourceType: 'live2d', selectionError: 'missing motion',
        models: [{ ready: true }], pixiContainer: { visible: true, alpha: 1, getBounds: () => ({ x: 1400, y: 0, width: 100, height: 200 }) } }]]),
      stageAnimations: new Map([['a', { targetKey: 'fig' }], ['b', { targetKey: 'fig' }]]),
      lockTransformTarget: new Set(['fig']) },
    WebGALCamera: { status: { ready: true, preview: false, scope: 'main', animations: [] } },
    HermesLighting: { status: { ready: true, lastError: 'none' } },
  };
  try {
    const effective = await collectEffectiveStageProbe({ evaluate: async (fn) => fn() });
    assert.equal(effective.webgl.available, true);
    assert.equal(effective.objects.find((item) => item.key === 'bg-main').effectiveAlpha, 0.4);
    assert.equal(effective.objects.find((item) => item.key === 'bg-main').bounds.coversStage, false);
    assert.equal(effective.objects.find((item) => item.key === 'fig').bounds.outOfFrame, true);
    assert.equal(effective.objects.find((item) => item.key === 'fig').live2d.selectionError, 'missing motion');
    assert.deepEqual(effective.multiTrackTargets, ['fig']);
    assert.deepEqual(effective.lockedTargets, ['fig']);
  } finally { globalThis.window = prior; }
});

test('effective probe handles real MyGO function status(), array stageAnimations/locks, and Live2D children', async () => {
  const prior = globalThis.window;
  globalThis.window = {
    __PIXI_APP__: { renderer: { gl: { RENDERER: 1, getParameter: () => 'WebKit WebGL', isContextLost: () => false } } },
    PIXIapp: {
      stageWidth: 2560, stageHeight: 1440,
      backgroundObjects: [{ key: 'bg-main', sourceType: 'img', pixiContainer: { visible: true, alpha: 1, alphaFilterVal: 0.75,
        position: { x: 1280, y: 720 }, baseX: 1280, baseY: 720, scale: { x: 1, y: 1 },
        getBounds: () => ({ x: 0, y: 0, width: 2560, height: 1440 }), filters: [{}] } }],
      figureObjects: [{ key: 'ann', sourceType: 'live2d', pixiContainer: { visible: true, alpha: 1, alphaFilterVal: 1,
        position: { x: 1280, y: 720 }, baseX: 1280, baseY: 720, scale: { x: 1, y: 1 },
        getBounds: () => ({ x: 680, y: 0, width: 1200, height: 1440 }),
        children: [{
          internalModel: {
            motionManager: { playing: true, state: { currentGroup: 'idle01', reservedGroup: 'smile01' } },
            expressionManager: { currentExpressionIndex: 2 },
          },
          __bftSelectionError: { kind: 'motion', value: 'missing', message: 'not found' },
        }] } }],
      stageAnimations: [{ key: 'bg-main-softin', targetKey: 'bg-main' }, { key: 'camera:ann', targetKey: 'ann' }],
      lockTransformTarget: ['bg-main', 'ann'],
    },
    WebGALCamera: { status: () => ({ ready: true, preview: false, scope: 'stage' }) },
    HermesLighting: { status: () => ({ ready: true, lastError: '', previewPerformanceActive: true }) },
  };
  try {
    const effective = await collectEffectiveStageProbe({ evaluate: async (fn) => fn() });
    const fig = effective.objects.find((item) => item.key === 'ann');
    assert.deepEqual(fig.basePosition, { x: 1280, y: 720 });
    assert.equal(fig.live2d.modelCount, 1);
    assert.equal(fig.live2d.readyCount, 1);
    assert.equal(fig.live2d.motionPlaying, true);
    assert.equal(fig.live2d.currentMotionGroup, 'idle01');
    assert.equal(fig.live2d.reservedMotionGroup, 'smile01');
    assert.equal(fig.live2d.currentExpressionIndex, 2);
    assert.match(fig.live2d.selectionError, /not found/);
    assert.deepEqual(effective.activeAnimations, [{ key: 'bg-main-softin', targetKey: 'bg-main' }, { key: 'camera:ann', targetKey: 'ann' }]);
    assert.deepEqual(effective.lockedTargets, ['bg-main', 'ann']);
    assert.deepEqual(effective.camera, { ready: true, preview: false, scope: 'stage', activeCameraAnimationCount: 1 });
    assert.deepEqual(effective.lighting, { ready: true, previewPerformanceActive: true });
  } finally { globalThis.window = prior; }
});

test('browser request policies reject external HTTP and WebSocket targets', () => {
  const port = 43123;
  assert.equal(isAllowedBrowserRequest(`http://127.0.0.1:${port}/index.html`, port), true);
  assert.equal(isAllowedBrowserRequest('data:image/png;base64,AA==', port), true);
  assert.equal(isAllowedBrowserRequest('blob:http://127.0.0.1/id', port), true);
  for (const url of [`http://localhost:${port}/x`, `http://127.0.0.1:${port + 1}/x`,
    'https://example.invalid/x', 'http://example.invalid/x', `http://user:pass@127.0.0.1:${port}/x`]) {
    assert.equal(isAllowedBrowserRequest(url, port), false, url);
  }
  assert.equal(isAllowedBrowserWebSocket(`ws://127.0.0.1:${port}/api/webgalsync`, port, [EDITOR_PREVIEW_SUBPROTOCOL]), true);
  for (const url of [`ws://localhost:${port}/api/webgalsync`, `wss://127.0.0.1:${port}/api/webgalsync`,
    `ws://127.0.0.1:${port}/api/other`, `ws://127.0.0.1:${port}/api/webgalsync?x=1`]) {
    assert.equal(isAllowedBrowserWebSocket(url, port, [EDITOR_PREVIEW_SUBPROTOCOL]), false, url);
  }
  assert.equal(isAllowedBrowserWebSocket(`ws://127.0.0.1:${port}/api/webgalsync`, port, []), false);
});

async function stdioCall(f, mode, arguments_) {
  const client = new Client({ name: 'playback-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.join(repo, 'tests', 'fixtures', 'preview-stdio.mjs')], cwd: repo,
    env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath, WEBGAL_TEST_PREVIEW_MODE: mode,
      WEBGAL_TEST_CLOSE_MARKER: f.marker } });
  try {
    await client.connect(transport);
    const listed = (await client.listTools()).tools;
    assert.equal(listed.length, 28);
    const tool = listed.find((item) => item.name === 'verify_scene_playback');
    assert.ok(tool.outputSchema);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, false);
    return await client.callTool({ name: 'verify_scene_playback', arguments: arguments_ });
  } finally { await client.close(); }
}

test('real stdio accepts JSON plus MCP image blocks and returns declared, committed, effective samples', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const result = await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [1, 3], imageFormat: 'png' });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const data = result.structuredContent;
  assert.equal(result.content[0].text, JSON.stringify(data));
  assert.equal(result.content[1].type, 'image');
  assert.equal(result.content[1].mimeType, 'image/png');
  assert.equal(data.layers.playerExecution.status, 'verified');
  assert.equal(data.layers.savedScript.status, 'verified');
  assert.equal(data.layers.evidence.visual.status, 'verified');
  assert.equal(data.layers.evidence.audio.status, 'unverified');
  assert.equal(data.layers.evidence.manualAdvance.status, 'not_requested');
  assert.equal(data.layers.evidence.autoControl.status, 'not_requested');
  assert.equal(data.samples.length, 2);
  assert.equal(data.samples[1].declared.command, 'setFilter');
  assert.equal(data.samples[1].committed.bgName, 'bg.png');
  assert.equal(data.samples[1].effective.objects[0].effectiveAlpha, 0.5);
  assert.ok(data.samples[1].comparisonNotes.some((note) => note.includes('Multiple active animation tracks')));
  assert.ok(data.samples[1].comparisonNotes.some((note) => note.includes('does not cover')));
  assert.ok(data.samples[1].comparisonNotes.some((note) => note.includes('Live2D selection')));
  assert.equal(data.layers.evidence.visual.screenshots[0].contentIndex, 1);
  assert.equal(data.layers.evidence.visual.screenshots[0].width, 1);
  assert.equal(await readFile(f.marker, 'utf8'), 'closed');
  assert.ok(!JSON.stringify(result).includes(f.dir));
  assert.ok(!JSON.stringify(result).includes(token));
});

test('fresh jump, title entry, asset failures, and step limits preserve separate evidence states', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const jump = (await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [3],
    entryMode: 'fresh_jump_with_preroll', preRollStatements: 0, includeImages: false })).structuredContent;
  assert.equal(jump.layers.playerExecution.status, 'verified');
  assert.equal(jump.layers.evidence.continuousPlayback.status, 'unverified');
  assert.equal(jump.layers.evidence.visual.status, 'not_requested');
  const title = (await stdioCall(f, 'success', { projectId: 'games/demo', entryMode: 'title_to_start',
    targetLines: [1], includeImages: false })).structuredContent;
  assert.equal(title.layers.playerExecution.status, 'verified');
  assert.equal(title.layers.evidence.continuousPlayback.stepsExecuted, 1);
  const asset = (await stdioCall(f, 'asset_error', { projectId: 'games/demo', targetLines: [1], imageFormat: 'png' })).structuredContent;
  assert.equal(asset.layers.playerExecution.failedAssetRequestCount, 1);
  assert.equal(asset.layers.playerExecution.failedAssetRequests[0].urlPath, '/game/background/missing.png');
  assert.equal(asset.layers.evidence.visual.status, 'failed');
  assert.ok(asset.warnings.some((warning) => warning.includes('asset requests')));
  const optionalSdk = (await stdioCall(f, 'optional_sdk_404', { projectId: 'games/demo', targetLines: [1], imageFormat: 'png' })).structuredContent;
  assert.equal(optionalSdk.layers.playerExecution.failedAssetRequestCount, 0);
  assert.deepEqual(optionalSdk.layers.playerExecution.failedAssetRequests, []);
  assert.equal(optionalSdk.layers.evidence.visual.status, 'verified');
  assert.ok(optionalSdk.warnings.some((warning) => warning.includes('optional unbundled Live2D')));
  assert.ok(!optionalSdk.samples[0].comparisonNotes.some((note) => note.includes('backgrounds differ')));
  assert.ok(!optionalSdk.samples[0].comparisonNotes.some((note) => note.includes('figure names differ')));
  const short = (await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [3], maxForwardSteps: 1,
    includeImages: false })).structuredContent;
  assert.equal(short.layers.playerExecution.status, 'failed');
  assert.equal(short.layers.playerExecution.reasonCode, 'TARGET_NOT_REACHED');
  const exception = (await stdioCall(f, 'page_error', { projectId: 'games/demo', targetLines: [1],
    includeImages: false })).structuredContent;
  assert.equal(exception.layers.playerExecution.reasonCode, 'PAGE_EXCEPTION');
});

test('invalid line order, missing shell, missing browser, timeout cleanup, and active editor are reported honestly', { timeout: 35000 }, async (t) => {
  const f = await fixture(t);
  const reversed = await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [3, 1] });
  assert.equal(reversed.isError, true);
  assert.equal(JSON.parse(reversed.content[0].text).errorCode, 'INVALID_ARGUMENTS');
  const notFound = await stdioCall(f, 'not_found', { projectId: 'games/demo', targetLines: [1] });
  assert.equal(notFound.structuredContent.playerEnvironment.status, 'unavailable');
  assert.equal(notFound.structuredContent.layers.playerExecution.reasonCode, 'BROWSER_NOT_FOUND');
  assert.equal(notFound.structuredContent.layers.playerExecution.status, 'unverified');
  const noShell = await fixture(t, false);
  const noShellResult = await verifyScenePlayback(verifyScenePlaybackInputSchema.parse({ projectId: 'games/demo' }), { configState: noShell.configState });
  assert.equal(noShellResult.structuredContent.layers.playerExecution.reasonCode, 'ENGINE_SHELL_MISSING');
  assert.equal(noShellResult.structuredContent.layers.evidence.visual.status, 'unverified');
  const overlayInstall = path.join(noShell.dir, 'overlay-install');
  const officialShell = path.join(overlayInstall, 'assets', 'templates', 'WebGAL_Template');
  const mygoShell = path.join(overlayInstall, 'data', 'derivative-engines', 'MyGO_v3.2.1');
  await Promise.all([mkdir(officialShell, { recursive: true }), mkdir(mygoShell, { recursive: true })]);
  await Promise.all([writeFile(path.join(officialShell, 'index.html'), '<html>official</html>'),
    writeFile(path.join(mygoShell, 'index.html'), '<html>mygo</html>')]);
  const overlayOptions = { configState: { status: 'configured', config: { ...noShell.configState.config, installRoot: overlayInstall } },
    previewBrowserFactory: async () => ({ ok: false, reasonCode: 'BROWSER_NOT_FOUND', message: 'No browser' }) };
  const official = await verifyScenePlayback(verifyScenePlaybackInputSchema.parse({ projectId: 'games/demo' }), overlayOptions);
  assert.equal(official.structuredContent.engine.shellSource, 'install_overlay');
  await writeFile(path.join(noShell.project, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo', version: '3.2.1' }));
  const mygo = await verifyScenePlayback(verifyScenePlaybackInputSchema.parse({ projectId: 'games/demo' }), overlayOptions);
  assert.equal(mygo.structuredContent.engine.shellSource, 'install_overlay');
  const timedOut = await stdioCall(f, 'timeout', { projectId: 'games/demo', targetLines: [1], timeoutMs: 5000 });
  assert.equal(timedOut.structuredContent.layers.playerExecution.status, 'failed');
  assert.equal(await readFile(f.marker, 'utf8'), 'closed');

  const install = path.join(f.dir, 'install');
  await mkdir(path.join(install, 'public', 'assets'), { recursive: true });
  const service = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', version: '0.6.71', pid: 42424,
      serviceId: '11223344556677889900aabbccddeeff' }));
  });
  const port = await new Promise((resolve) => service.listen(0, '127.0.0.1', () => resolve(service.address().port)));
  t.after(() => new Promise((resolve) => service.close(resolve)));
  await writeFile(path.join(install, 'public', 'assets', 'video-export-service.json'), JSON.stringify({
    baseUrl: `http://127.0.0.1:${port}`, token, pid: 42424, serviceId: '11223344556677889900aabbccddeeff', version: '0.6.71',
  }));
  const active = await verifyScenePlayback(verifyScenePlaybackInputSchema.parse({ projectId: 'games/demo' }), {
    configState: { status: 'configured', config: { ...f.configState.config, installRoot: install } },
    previewBrowserFactory: async () => ({ ok: false, reasonCode: 'BROWSER_NOT_FOUND', message: 'No browser' }),
  });
  assert.equal(active.structuredContent.editorServiceActive, true);
  assert.ok(active.structuredContent.warnings.some((warning) => warning.includes('unsaved editor buffers')));
  for (const result of [notFound, timedOut, active]) {
    assert.ok(!JSON.stringify(result).includes(f.dir));
    assert.ok(!JSON.stringify(result).includes(token));
  }
});
