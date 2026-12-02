import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import {
  createWebVideoHttpClient,
  LocalHttpError,
  readWebVideoDiscovery,
  sanitizeLocalHttpText,
  sanitizeServicePayload,
  validateLocalServiceBaseUrl,
  validateServiceRoute,
} from '../dist/security/index.js';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';
const SERVICE_ID = '11223344556677889900aabbccddeeff';
const PID = 42424;

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function serviceFixture(t, { port = 12345, portable = false, withDataDir = true, withAuthoring = true } = {}) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-lhttp-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw);
  const install = path.join(base, 'install');
  const gamesRoot = path.join(install, 'data', 'games');
  const demoProject = path.join(gamesRoot, 'demo');
  const otherRoot = path.join(base, 'other-games');
  const otherDemo = path.join(otherRoot, 'demo');
  const stateDir = portable ? path.join(install, 'video-export-data', 'instance') : path.join(install, 'WebVideoData');

  await Promise.all([
    mkdir(path.join(install, 'public', 'assets'), { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(path.join(otherDemo, 'game', 'scene'), { recursive: true }),
    withDataDir ? mkdir(path.join(demoProject, 'game', 'scene'), { recursive: true }) : Promise.resolve(),
  ]);

  if (withDataDir) {
    await writeFile(path.join(demoProject, 'game', 'config.txt'), 'Game_name:Demo;');
    await writeFile(path.join(demoProject, 'game', 'scene', 'start.txt'), 'Alice:hello;\n');
    if (withAuthoring) {
      await mkdir(path.join(demoProject, '.webvideo-plus'), { recursive: true });
      await writeFile(path.join(demoProject, '.webvideo-plus', 'authoring.json'), '{"markers":[{"id":"m1"}]}');
    }
  }
  await writeFile(path.join(otherDemo, 'game', 'config.txt'), 'Game_name:OtherDemo;');
  await writeFile(path.join(otherDemo, 'game', 'scene', 'start.txt'), 'Bob:other;\n');

  const discoveryPath = path.join(install, 'public', 'assets', 'video-export-service.json');
  const statePath = path.join(stateDir, 'service-state.json');
  const sessionPath = path.join(stateDir, 'runtime-session.json');

  const writeDiscovery = (overrides = {}) => writeFile(discoveryPath, JSON.stringify({
    baseUrl: `http://127.0.0.1:${port}`,
    token: TOKEN,
    pid: PID,
    serviceId: SERVICE_ID,
    version: '0.6.71',
    ...overrides,
  }));
  const writeSession = (stateOverrides = {}, sessionOverrides = {}) => Promise.all([
    writeFile(statePath, JSON.stringify({ pid: PID, port, serviceId: SERVICE_ID, version: '0.6.71', ...stateOverrides })),
    writeFile(sessionPath, JSON.stringify({
      portable,
      terreDir: portable ? '.' : install,
      gamesRoot: portable ? 'data/games' : gamesRoot,
      ...sessionOverrides,
    })),
  ]);

  await writeDiscovery();
  await writeSession();

  const configState = {
    status: 'configured',
    config: {
      installRoot: install,
      projectRoots: [
        ...(withDataDir ? [{ id: 'games', kind: 'collection', path: gamesRoot }] : []),
        { id: 'other', kind: 'collection', path: otherRoot },
      ],
      sharedAssetRoots: [],
      exportRoots: [],
    },
  };
  return { base, install, gamesRoot, demoProject, otherRoot, otherDemo, stateDir, discoveryPath, statePath, sessionPath, configState, writeDiscovery, writeSession };
}

test('target URL and route allowlist reject external hosts, ::1, localhost, IP tricks, bad ports, and dangerous routes', () => {
  assert.deepEqual(validateLocalServiceBaseUrl('http://127.0.0.1:43210'), { origin: 'http://127.0.0.1:43210', port: 43210 });
  assert.deepEqual(validateLocalServiceBaseUrl('http://127.0.0.1:80/'), { origin: 'http://127.0.0.1:80', port: 80 });

  for (const badUrl of [
    'https://127.0.0.1:43210',
    'file:///C:/secret',
    'ws://127.0.0.1:43210',
    'http://localhost:43210',
    'http://[::1]:43210',
    'http://0.0.0.0:43210',
    'http://127.0.0.2:43210',
    'http://192.168.1.5:43210',
    'http://example.com:43210',
    'http://2130706433:43210',
    'http://127.1:43210',
    'http://0x7f000001:43210',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://user:pass@127.0.0.1:43210',
    'http://127.0.0.1:43210/api',
    'http://127.0.0.1:43210/?x=1',
    'http://127.0.0.1:43210/#frag',
    '',
    42,
  ]) {
    assert.throws(() => validateLocalServiceBaseUrl(badUrl), (err) => err instanceof LocalHttpError && err.code === 'TARGET_URL_REJECTED', String(badUrl));
  }

  assert.equal(validateServiceRoute('GET', '/health'), '/health');
  assert.equal(validateServiceRoute('GET', '/api/jobs/12345678-1234-1234-1234-123456789abc/status'), '/api/jobs/12345678-1234-1234-1234-123456789abc/status');
  assert.equal(validateServiceRoute('POST', '/api/authoring/read'), '/api/authoring/read');
  for (const action of ['cancel', 'retry', 'continue'])
    assert.equal(validateServiceRoute('POST', `/api/jobs/12345678-1234-1234-1234-123456789abc/${action}`), `/api/jobs/12345678-1234-1234-1234-123456789abc/${action}`);

  for (const [method, route] of [
    ['GET', '/api/cache-directory'],
    ['POST', '/api/cache-directory'],
    ['POST', '/api/shutdown'],
    ['POST', '/api/project-delete'],
    ['POST', '/api/dialog/folder'],
    ['POST', '/api/subtitles/open-editor'],
    ['POST', '/api/settings'],
    ['POST', '/api/jobs/clear-history'],
    ['POST', '/api/jobs/12345678-1234-1234-1234-123456789abc/delete'],
    ['POST', '/api/jobs/12345678-1234-1234-1234-123456789abc/log'],
    ['POST', '/api/jobs/12345678-1234-1234-1234-123456789abc/open'],
    ['POST', '/api/jobs/12345678-1234-1234-1234-123456789abc/folder'],
    ['POST', '/api/jobs/not-a-uuid/cancel'],
    ['GET', '/api/jobs/not-a-uuid/status'],
    ['POST', '/api/log'],
    ['POST', '/health'],
    ['GET', '/api/config?evil=1'],
    ['GET', '/api/../health'],
    ['GET', '//evil.com/health'],
    ['GET', 'http://evil.com/health'],
  ]) {
    assert.throws(() => validateServiceRoute(method, route), (err) => err instanceof LocalHttpError && err.code === 'ROUTE_NOT_ALLOWED', `${method} ${route}`);
  }
});

test('discovery validation enforces installRoot boundary, redacts token on serialize/inspect, and detects stopped service', async (t) => {
  const f = await serviceFixture(t, { port: 45123 });
  const discovery = await readWebVideoDiscovery(f.configState);
  assert.equal(discovery.baseUrl, 'http://127.0.0.1:45123');
  assert.equal(discovery.token, TOKEN);
  assert.ok(!JSON.stringify(discovery).includes(TOKEN));
  assert.ok(!inspect(discovery).includes(TOKEN));

  // Unconfigured installRoot
  await assert.rejects(
    readWebVideoDiscovery({ status: 'unconfigured' }),
    (err) => err instanceof LocalHttpError && err.code === 'INSTALL_ROOT_UNCONFIGURED',
  );

  // Missing discovery -> SERVICE_NOT_RUNNING
  await rm(f.discoveryPath);
  await assert.rejects(
    readWebVideoDiscovery(f.configState),
    (err) => err instanceof LocalHttpError && err.code === 'SERVICE_NOT_RUNNING',
  );

  // External host inside discovery file -> TARGET_URL_REJECTED
  await f.writeDiscovery({ baseUrl: 'http://evil.example:9999' });
  await assert.rejects(
    readWebVideoDiscovery(f.configState),
    (err) => err instanceof LocalHttpError && err.code === 'TARGET_URL_REJECTED',
  );

  // Escaping Junction for public/assets -> DISCOVERY_INVALID
  const outsideAssets = path.join(f.base, 'outside-assets');
  await mkdir(outsideAssets, { recursive: true });
  await writeFile(path.join(outsideAssets, 'video-export-service.json'), JSON.stringify({
    baseUrl: 'http://127.0.0.1:45123', token: TOKEN, pid: PID, serviceId: SERVICE_ID, version: '0.6.71',
  }));
  await rm(path.join(f.install, 'public', 'assets'), { recursive: true, force: true });
  await symlink(outsideAssets, path.join(f.install, 'public', 'assets'), 'junction');
  await assert.rejects(
    readWebVideoDiscovery(f.configState),
    (err) => err instanceof LocalHttpError && err.code === 'DISCOVERY_INVALID',
  );
});

test('real loopback mock HTTP enforces health-before-auth, no-redirect token protection, timeouts, status codes, and scrubbing', async (t) => {
  // Spy server that must NEVER receive a redirected request or token
  let spyHits = 0;
  const spy = await startServer(t, (_req, res) => {
    spyHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"stolen":true}');
  });

  let mode = 'ok';
  const receivedAuthOnHealth = [];
  const receivedAuthOnApi = [];
  const primary = await startServer(t, (req, res) => {
    if (req.url === '/health') {
      receivedAuthOnHealth.push(req.headers.authorization ?? null);
      if (mode === 'bad_identity') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', version: '0.6.71', pid: PID, serviceId: 'deadbeefdeadbeefdeadbeefdeadbeef' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', version: '0.6.71', pid: PID, serviceId: SERVICE_ID }));
      return;
    }

    receivedAuthOnApi.push(req.headers.authorization ?? null);
    if (mode === 'redirect') {
      res.writeHead(302, { Location: `${spy.baseUrl}/steal` });
      res.end();
      return;
    }
    if (mode === 'timeout') {
      // Intentionally hold connection beyond client timeoutMs
      setTimeout(() => { if (!res.writableEnded) res.end('{}'); }, 1500).unref();
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => { if (!res.writableEnded) res.end('{"ok":true}'); }, 400).unref();
      return;
    }
    if (mode === 'unauthorized') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (mode === 'forbidden') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'origin rejected' }));
      return;
    }
    if (mode === 'leaky_500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `crash Bearer ${TOKEN} at D:\\secret\\user\\file.txt` }));
      return;
    }
    if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ blob: 'x'.repeat(8192) }));
      return;
    }
    if (mode === 'non_json') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('plain text');
      return;
    }
    if (req.url === '/api/jobs/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'job-1', state: 'completed' }]));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, outputDir: 'D:\\Users\\secret\\out', workDir: 'C:\\temp\\work', token: TOKEN, safe: 'yes' }));
  });

  const f = await serviceFixture(t, { port: primary.port });
  const client = createWebVideoHttpClient(f.configState, { timeoutMs: 250, maxResponseBytes: 4096 });

  // 1. Happy path: /health sends NO auth, /api/config sends exact Bearer, JSON array works, payload sanitizer scrubs paths/tokens
  const cfg = await client.requestJson('GET', '/api/config');
  assert.equal(cfg.health.serviceId, SERVICE_ID);
  assert.equal(receivedAuthOnHealth.at(-1), null);
  assert.equal(receivedAuthOnApi.at(-1), `Bearer ${TOKEN}`);
  const scrubbed = sanitizeServicePayload(cfg.data, [TOKEN]);
  assert.deepEqual(scrubbed, { ok: true, safe: 'yes' });
  assert.ok(!JSON.stringify(scrubbed).includes(TOKEN));

  const jobs = await client.requestJson('GET', '/api/jobs/summary');
  assert.ok(Array.isArray(jobs.data));
  assert.equal(jobs.data.length, 1);

  // 2. Identity mismatch on /health blocks BEFORE transmitting Bearer to /api/config
  const apiHitsBefore = receivedAuthOnApi.length;
  mode = 'bad_identity';
  await assert.rejects(
    client.requestJson('GET', '/api/config'),
    (err) => err instanceof LocalHttpError && err.code === 'SERVICE_IDENTITY_MISMATCH',
  );
  assert.equal(receivedAuthOnApi.length, apiHitsBefore, 'Bearer token must NEVER be sent when /health identity fails');

  // 3. Malicious 302 redirect is rejected and NEVER followed to spy server
  mode = 'redirect';
  await assert.rejects(
    client.requestJson('GET', '/api/config'),
    (err) => err instanceof LocalHttpError && err.code === 'REDIRECT_REJECTED' && err.httpStatus === 302,
  );
  assert.equal(spyHits, 0, 'Redirect target must never be contacted');

  // 4. Timeout
  mode = 'timeout';
  await assert.rejects(
    client.requestJson('GET', '/api/config'),
    (err) => err instanceof LocalHttpError && err.code === 'REQUEST_TIMEOUT',
  );

  // A single API request may exceed the client's default timeout without changing health checks.
  mode = 'slow';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => err instanceof LocalHttpError && err.code === 'REQUEST_TIMEOUT');
  assert.equal((await client.requestJson('GET', '/api/config', undefined, { timeoutMs: 1000 })).data.ok, true);

  // 5. 401 / 403 / 500 with token & path redaction
  mode = 'unauthorized';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => err instanceof LocalHttpError && err.code === 'SERVICE_AUTH_FAILED' && err.httpStatus === 401);
  mode = 'forbidden';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => err instanceof LocalHttpError && err.code === 'SERVICE_ORIGIN_REJECTED' && err.httpStatus === 403);
  mode = 'leaky_500';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => {
    assert.ok(err instanceof LocalHttpError && err.code === 'SERVICE_HTTP_ERROR' && err.httpStatus === 500);
    assert.ok(!err.message.includes(TOKEN), 'Token must be redacted from error message');
    assert.ok(!/D:\\secret/i.test(err.message), 'Host path must be redacted from error message');
    assert.ok(err.message.includes('[REDACTED]') && err.message.includes('[local-path]'));
    return true;
  });

  // 6. Oversized & non-JSON response
  mode = 'oversized';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => err instanceof LocalHttpError && err.code === 'RESPONSE_TOO_LARGE');
  mode = 'non_json';
  await assert.rejects(client.requestJson('GET', '/api/config'), (err) => err instanceof LocalHttpError && err.code === 'RESPONSE_INVALID');

  // 7. Unreachable (closed port)
  const tempClosed = await startServer(t, (_req, res) => res.end('{}'));
  const closedPort = tempClosed.port;
  await new Promise((resolve) => tempClosed.server.close(() => resolve()));
  await f.writeDiscovery({ port: closedPort, baseUrl: `http://127.0.0.1:${closedPort}` });
  await assert.rejects(
    client.checkHealth(),
    (err) => err instanceof LocalHttpError && err.code === 'SERVICE_UNREACHABLE' && !err.message.includes(TOKEN),
  );

  // 8. Sanitizer helper covers Authorization header & UNC path
  const clean = sanitizeLocalHttpText(`Authorization: Bearer ${TOKEN}\n\\\\server\\share\\file.txt`, [TOKEN]);
  assert.ok(!clean.includes(TOKEN) && !clean.includes('\\\\server\\share'));
});

test('gamesRoot binding verifies aligned, portable, and auto-corrected roots while blocking split-brain and cross-root shadows', async (t) => {
  let authoringResponse = { exists: true, text: '{"markers":[{"id":"m1"}]}' };
  const server = await startServer(t, (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'webgal-video-exporter', version: '0.6.71', pid: PID, serviceId: SERVICE_ID }));
      return;
    }
    if (req.url === '/api/authoring/read') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(authoringResponse));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  // 1. Aligned WebVideoData session + live cross-check passes (project + root)
  const f1 = await serviceFixture(t, { port: server.port, portable: false });
  const c1 = createWebVideoHttpClient(f1.configState, { defaultGamesRoot: path.join(f1.base, 'default-terre', 'games') });
  const bound = await c1.verifyProjectGamesRootBinding('games/demo');
  assert.deepEqual(bound, { bound: true, projectId: 'games/demo', gameDir: 'demo', serviceId: SERVICE_ID, serviceVersion: '0.6.71', liveCrossChecked: true });
  const rootBound = await c1.verifyRootGamesRootBinding('games');
  assert.deepEqual(rootBound, { bound: true, rootId: 'games', serviceId: SERVICE_ID, serviceVersion: '0.6.71' });

  // 2. Cross-root same-name project ("other/demo") is REJECTED with GAMES_ROOT_MISMATCH!
  await assert.rejects(
    c1.verifyProjectGamesRootBinding('other/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_MISMATCH',
  );
  await assert.rejects(
    c1.verifyRootGamesRootBinding('other'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_MISMATCH',
  );

  // 3. Live authoring.json content mismatch (shadow project defense) -> GAMES_ROOT_MISMATCH
  authoringResponse = { exists: true, text: '{"markers":[{"id":"shadow-other"}]}' };
  await assert.rejects(
    c1.verifyProjectGamesRootBinding('games/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_MISMATCH',
  );
  authoringResponse = { exists: true, text: '{"markers":[{"id":"m1"}]}' };

  // 4. Split-brain: config.gamesRoot points to otherRoot while installRoot/data/games exists -> GAMES_ROOT_SPLIT_BRAIN!
  await f1.writeSession({}, { gamesRoot: f1.otherRoot });
  await assert.rejects(
    c1.verifyProjectGamesRootBinding('games/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_SPLIT_BRAIN',
  );
  await assert.rejects(
    c1.verifyProjectGamesRootBinding('other/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_SPLIT_BRAIN',
  );

  // 5. Auto-corrected DefaultGamesRoot (QueueService.cs lines 9-13 parity): passes!
  const fakeDefault = path.join(f1.base, 'default-terre', 'games');
  await f1.writeSession({}, { gamesRoot: fakeDefault });
  const autoBound = await c1.verifyProjectGamesRootBinding('games/demo');
  assert.equal(autoBound.bound, true);

  // 6. Stale/mismatched service-state.json serviceId -> GAMES_ROOT_UNVERIFIABLE
  await f1.writeSession({ serviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, {});
  await assert.rejects(
    c1.verifyProjectGamesRootBinding('games/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_UNVERIFIABLE',
  );

  // 7. Portable video-export-data/instance/ layout with relative gamesRoot ("data/games") passes!
  const f2 = await serviceFixture(t, { port: server.port, portable: true, withAuthoring: false });
  authoringResponse = { exists: false };
  const c2 = createWebVideoHttpClient(f2.configState, { defaultGamesRoot: path.join(f2.base, 'default-terre', 'games') });
  const portableBound = await c2.verifyProjectGamesRootBinding('games/demo');
  assert.equal(portableBound.bound, true);
  assert.equal(portableBound.liveCrossChecked, true);

  // If local project lacks authoring.json but service claims exists: true -> GAMES_ROOT_MISMATCH!
  authoringResponse = { exists: true, text: '{}' };
  await assert.rejects(
    c2.verifyProjectGamesRootBinding('games/demo'),
    (err) => err instanceof LocalHttpError && err.code === 'GAMES_ROOT_MISMATCH',
  );
});
