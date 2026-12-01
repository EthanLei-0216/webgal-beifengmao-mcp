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
import { collectAudioTelemetry, collectAutoControlState, collectEffectiveStageProbe,
  isAllowedBrowserRequest, isAllowedBrowserWebSocket } from '../dist/preview/browser-session.js';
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

test('multi-offset samples attribute keyframe intervals and share the screenshot budget', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.project, 'game', 'animation'), { recursive: true });
  await writeFile(path.join(f.project, 'game', 'animation', 'shake.json'), JSON.stringify([
    { position: { x: 0, y: 0 }, duration: 0 }, { position: { x: 100, y: 0 }, duration: 1000, ease: 'easeInOut' },
  ]));
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'),
    'setAnimation:shake -target=fig-center -next\nAlice:One;\nAlice:Two;\nAlice:Three;\nAlice:Four;\nAlice:Five;\n');
  const result = await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [2, 3],
    sampleOffsetsMs: [0, 30, 60], maxScreenshots: 2, imageFormat: 'png' });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const data = result.structuredContent;
  assert.deepEqual(data.samples.map((sample) => sample.label), [
    'line-2@0ms', 'line-2@30ms', 'line-2@60ms', 'line-3@0ms', 'line-3@30ms', 'line-3@60ms',
  ]);
  assert.deepEqual(data.samples.map((sample) => sample.offsetMs), [0, 30, 60, 0, 30, 60]);
  assert.ok(data.samples.every((sample) => sample.actualElapsedMs >= 0));
  assert.equal(data.samples[0].keyframeAttribution[0].sourceCommand, 'setAnimation');
  assert.equal(data.samples[0].keyframeAttribution[0].animationFile, 'game/animation/shake.json');
  assert.equal(data.samples[0].keyframeAttribution[0].runtimeAnimationActive, true);
  assert.equal(data.layers.evidence.visual.screenshots.length, 2);
  assert.deepEqual(data.layers.evidence.visual.screenshots.map((s) => s.sampleIndex), [0, 1]);
  assert.equal(data.layers.evidence.visual.imagesTruncated, true);
  assert.equal(result.content.filter((item) => item.type === 'image').length, 2);
  assert.ok(!JSON.stringify(result).includes(f.dir));

  for (const args of [
    { targetLines: [2], sampleOffsetsMs: [30, 20] },
    { targetLines: [1, 2, 3, 4, 5], sampleOffsetsMs: [0, 30, 60] },
  ]) {
    const invalid = await stdioCall(f, 'success', { projectId: 'games/demo', ...args });
    assert.equal(invalid.isError, true);
    assert.equal(JSON.parse(invalid.content[0].text).errorCode, 'INVALID_ARGUMENTS');
  }
});

test('manual advance reports forward progress, scene end, and a stalled click', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'), 'Alice:One;\nAlice:Two;\nAlice:Three;\nAlice:Four;\n');
  const checks = { manualAdvance: true };
  const advanced = (await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [1], checks,
    includeImages: false })).structuredContent;
  assert.equal(advanced.layers.evidence.manualAdvance.status, 'verified');
  assert.ok(advanced.layers.evidence.manualAdvance.afterSentenceId > advanced.layers.evidence.manualAdvance.beforeSentenceId);
  const ended = (await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [4], checks,
    includeImages: false })).structuredContent;
  assert.equal(ended.layers.evidence.manualAdvance.status, 'unverified');
  assert.equal(ended.layers.evidence.manualAdvance.reasonCode, 'NO_REMAINING_STATEMENTS');
  const stalled = (await stdioCall(f, 'manual_stalled', { projectId: 'games/demo', targetLines: [1], checks,
    entryMode: 'fresh_jump_with_preroll', preRollStatements: 0, includeImages: false })).structuredContent;
  assert.equal(stalled.layers.evidence.manualAdvance.status, 'failed');
  assert.equal(stalled.layers.evidence.manualAdvance.reasonCode, 'MANUAL_ADVANCE_STALLED');
});

test('AUTO button and MyGO KeyA verify progression and cancellation; unavailable and drift remain explicit', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'),
    ['filmMode:enable -next', ...Array.from({ length: 8 }, (_, index) => `Alice:Line ${index + 1};`)].join('\n'));
  const args = { projectId: 'games/demo', targetLines: [2], checks: { autoControl: true }, includeImages: false };
  const button = (await stdioCall(f, 'success', args)).structuredContent.layers.evidence.autoControl;
  assert.equal(button.status, 'verified');
  assert.equal(button.triggerMethod, 'control_panel_button');
  assert.ok(button.autoAdvancedSteps >= 1);
  assert.equal(button.postCancelDrift, false);
  const clickOnly = (await stdioCall(f, 'success', { ...args, autoCancelMode: 'click' })).structuredContent.layers.evidence.autoControl;
  assert.equal(clickOnly.status, 'verified');
  const buttonOnly = (await stdioCall(f, 'success', { ...args, autoCancelMode: 'button' })).structuredContent.layers.evidence.autoControl;
  assert.equal(buttonOnly.status, 'verified');
  const unavailable = (await stdioCall(f, 'auto_unavailable', args)).structuredContent.layers.evidence.autoControl;
  assert.equal(unavailable.status, 'unverified');
  assert.equal(unavailable.reasonCode, 'AUTO_CONTROL_UNAVAILABLE_IN_CURRENT_UI');
  await writeFile(path.join(f.project, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo', version: '3.2.1' }));
  const keyA = (await stdioCall(f, 'auto_key_a', args)).structuredContent.layers.evidence.autoControl;
  assert.equal(keyA.status, 'verified');
  assert.equal(keyA.triggerMethod, 'mygo_key_a');
  const drift = (await stdioCall(f, 'auto_key_a,auto_drift', args)).structuredContent.layers.evidence.autoControl;
  assert.equal(drift.status, 'failed');
  assert.equal(drift.reasonCode, 'AUTO_POST_CANCEL_DRIFT');
  assert.equal(drift.postCancelDrift, true);
  assert.match(drift.unverifiedReason, /advancing after AUTO cancellation/i);
  const autoPageErr = (await stdioCall(f, 'auto_key_a,page_error', args)).structuredContent.layers.evidence.autoControl;
  assert.equal(autoPageErr.status, 'failed');
  assert.equal(autoPageErr.reasonCode, 'PAGE_EXCEPTION');
});

test('browser probes prefer live BeifengShortcuts.status() and ignore empty/data audio elements', async () => {
  const priorWin = globalThis.window;
  const priorDoc = globalThis.document;
  const priorStyle = globalThis.getComputedStyle;
  const makeAudio = (id, rawSrc, currentSrc, errorCode) => ({
    id, currentSrc, src: rawSrc || 'http://127.0.0.1:43123/index.html',
    readyState: rawSrc ? 4 : 0, networkState: rawSrc ? 1 : 3, paused: !rawSrc, ended: false, muted: false, volume: 1,
    duration: rawSrc ? 12 : NaN, currentTime: rawSrc ? 1 : 0,
    error: errorCode ? { code: errorCode } : null,
    getAttribute: (name) => (name === 'src' ? rawSrc : null),
    querySelector: () => null,
  });
  const bgmEl = makeAudio('currentBgm', './game/bgm/theme.mp3', 'http://127.0.0.1:43123/game/bgm/theme.mp3');
  const emptyVocal = makeAudio('currentVocal', '', '', 4);
  const uiSe = makeAudio('', 'data:audio/mpeg;base64,AAA=', 'data:audio/mpeg;base64,AAA=');
  const realSe = makeAudio('', './game/vocal/ping.wav', 'http://127.0.0.1:43123/game/vocal/ping.wav');
  globalThis.window = {
    BeifengShortcuts: { status: () => ({ hidden: false, auto: false }) },
    __webgalMcpAudioLog: [
      { element: bgmEl, channel: 'bgm', srcPath: '/game/bgm/theme.mp3', playResolved: true },
      { element: uiSe, channel: 'se', srcPath: '', playResolved: true },
      { element: realSe, channel: 'se', srcPath: '/game/vocal/ping.wav', playResolved: true },
    ],
  };
  globalThis.document = {
    baseURI: 'http://127.0.0.1:43123/index.html',
    documentElement: { dataset: { bftShortcut: '{"hidden":false,"auto":true}' } },
    querySelector: (sel) => sel === '#currentBgm' ? bgmEl : sel === '#currentVocal' ? emptyVocal : null,
  };
  globalThis.getComputedStyle = () => ({ display: 'none', visibility: 'hidden' });
  try {
    const auto = await collectAutoControlState({ evaluate: async (fn) => fn() });
    assert.equal(auto.bftShortcutAuto, false);
    assert.equal(auto.isAuto, false);
    const channels = await collectAudioTelemetry({ evaluate: async (fn) => fn() });
    assert.deepEqual(channels.map((c) => [c.channel, c.srcPath]), [
      ['bgm', '/game/bgm/theme.mp3'],
      ['se', '/game/vocal/ping.wav'],
    ]);
    assert.ok(channels.every((c) => c.mediaErrorCode === undefined));
  } finally {
    globalThis.window = priorWin;
    globalThis.document = priorDoc;
    globalThis.getComputedStyle = priorStyle;
  }
});

test('unsafe setAnimation path degrades attribution cleanly without failing player execution', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'), 'setAnimation:../secret -target=fig-center -next\nAlice:Continue;\n');
  const res = (await stdioCall(f, 'success', { projectId: 'games/demo', targetLines: [2], includeImages: false })).structuredContent;
  assert.equal(res.layers.playerExecution.status, 'verified');
  assert.ok(res.warnings.some((w) => /security policy/i.test(w)));
  assert.ok(res.samples[0].comparisonNotes.some((n) => /security policy/i.test(n)));
});

async function audioFixture(f, withProbe) {
  await Promise.all([
    mkdir(path.join(f.project, 'game', 'bgm'), { recursive: true }),
    mkdir(path.join(f.project, 'game', 'vocal'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(path.join(f.project, 'game', 'bgm', 'music.ogg'), 'music'),
    writeFile(path.join(f.project, 'game', 'vocal', 'voice.ogg'), 'voice'),
    writeFile(path.join(f.project, 'game', 'vocal', 'fx.wav'), 'effect'),
  ]);
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'),
    'bgm:music.ogg;\nAlice:Line -voice.ogg;\nplayEffect:fx.wav;\nAlice:End;\n');
  if (withProbe) {
    const install = path.join(f.dir, 'install');
    await mkdir(path.join(install, 'video-export', 'bin'), { recursive: true });
    await writeFile(path.join(install, 'video-export', 'bin', 'ffprobe.exe'), 'test placeholder');
    const config = JSON.parse(await readFile(f.configPath, 'utf8'));
    config.installRoot = install;
    await writeFile(f.configPath, JSON.stringify(config));
  }
}

test('audio telemetry and bundled file probe remain machine evidence only, with failures and absent probe reported', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await audioFixture(f, true);
  const args = { projectId: 'games/demo', targetLines: [3], checks: { audio: true }, includeImages: false };
  const passed = await stdioCall(f, 'audio_ok', args);
  assert.equal(passed.isError, undefined, JSON.stringify(passed.content));
  const evidence = passed.structuredContent.layers.evidence.audio;
  assert.equal(evidence.status, 'verified_telemetry_only');
  assert.equal(evidence.telemetryStatus, 'verified');
  assert.equal(evidence.fileProbeStatus, 'verified');
  assert.equal(evidence.perceptualListeningStatus, 'unverified');
  assert.deepEqual(evidence.channels.map((channel) => channel.channel), ['bgm', 'vocal', 'se']);
  assert.deepEqual(evidence.probedFiles.map((file) => file.probeStatus), ['ok', 'ok', 'ok']);
  assert.ok(!JSON.stringify(passed).includes(f.dir));
  assert.ok(!JSON.stringify(passed).includes(token));
  const invalid = (await stdioCall(f, 'audio_ok,audio_invalid_media', args)).structuredContent.layers.evidence.audio;
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.fileProbeStatus, 'failed');
  const httpError = (await stdioCall(f, 'audio_404', args)).structuredContent.layers.evidence.audio;
  assert.equal(httpError.status, 'failed');
  assert.equal(httpError.telemetryStatus, 'failed');
  await rm(path.join(f.project, 'game', 'vocal', 'fx.wav'));
  const missing = (await stdioCall(f, 'audio_ok', args)).structuredContent.layers.evidence.audio;
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fileProbeStatus, 'failed');

  const noProbe = await fixture(t);
  await audioFixture(noProbe, false);
  const unavailable = (await stdioCall(noProbe, 'audio_ok', args)).structuredContent.layers.evidence.audio;
  assert.equal(unavailable.status, 'verified_telemetry_only');
  assert.equal(unavailable.fileProbeStatus, 'unverified');
  assert.ok(unavailable.unverifiedReason.includes('ffprobe'));
  const probeDisabled = (await stdioCall(noProbe, 'audio_ok', { ...args, probeAudioFiles: false })).structuredContent.layers.evidence.audio;
  assert.equal(probeDisabled.status, 'verified_telemetry_only');
  assert.equal(probeDisabled.fileProbeStatus, 'not_requested');
  await writeFile(path.join(noProbe.project, 'game', 'scene', 'start.txt'), 'Alice:No audio;\n');
  const noAudio = (await stdioCall(noProbe, 'success', { projectId: 'games/demo', targetLines: [1],
    checks: { audio: true }, includeImages: false })).structuredContent.layers.evidence.audio;
  assert.equal(noAudio.status, 'unverified');
  assert.equal(noAudio.reasonCode, 'NO_AUDIO_IN_REACHED_SCOPE');
});

test('start.txt drains the initial boot snapshot and title_to_start waits for sentenceId > 0 without settling active animations', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.project, 'game', 'animation'), { recursive: true });
  await writeFile(path.join(f.project, 'game', 'animation', 'shake.json'), JSON.stringify([
    { position: { x: 0, y: 0 }, duration: 0 }, { position: { x: 100, y: 0 }, duration: 1000 },
  ]));
  await writeFile(path.join(f.project, 'game', 'scene', 'start.txt'),
    'setAnimation:shake -target=fig-center -next;\nAlice:Shake beat.;\n');
  const fresh = (await stdioCall(f, 'boot_race', { projectId: 'games/demo', scenePath: 'start.txt',
    entryMode: 'scene_fresh_replay', targetLines: [2], sampleOffsetsMs: [0, 30], includeImages: false })).structuredContent;
  assert.equal(fresh.layers.playerExecution.status, 'verified');
  assert.equal(fresh.layers.evidence.continuousPlayback.stepsExecuted, 1);
  assert.ok(fresh.samples.every((sample) => sample.keyframeAttribution[0]?.runtimeAnimationActive === true));

  const title = (await stdioCall(f, 'boot_race', { projectId: 'games/demo', scenePath: 'start.txt',
    entryMode: 'title_to_start', targetLines: [2], sampleOffsetsMs: [0, 30], includeImages: false })).structuredContent;
  assert.equal(title.layers.playerExecution.status, 'verified');
  assert.equal(title.layers.evidence.continuousPlayback.stepsExecuted, 0);
  assert.ok(title.samples.every((sample) => sample.keyframeAttribution[0]?.runtimeAnimationActive === true));
});
