import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadLocalConfig } from '../dist/config/index.js';
import { projectAuthorizedExportPath } from '../dist/security/index.js';
import { evaluateExportJob } from '../dist/export/service.js';
import { getExportCapabilities, getExportCapabilitiesInputSchema,
  queueExport, queueExportInputSchema, getExportJob, getExportJobInputSchema,
  controlExportJob, controlExportJobInputSchema, verifyExportFile, verifyExportFileInputSchema } from '../dist/tools/video-export.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0';
const SERVICE_ID = '11223344556677889900aabbccddeeff';
const JOB_ID = '12345678-1234-1234-1234-123456789abc';
const digest = 'c'.repeat(64);
const value = (result) => JSON.parse(result.content[0].text);
const call = (fn, schema, args, options) => fn(schema.parse(args), options);
const sha = (data) => createHash('sha256').update(data).digest('hex');
const goodProbe = (overrides = {}) => JSON.stringify({ format: { duration: '2.0', size: '100', format_name: 'mov,mp4' },
  streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' },
    { codec_type: 'audio', codec_name: 'aac', channels: 2 }], ...overrides });

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-export-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), install = path.join(base, 'install'), gamesRoot = path.join(install, 'data', 'games');
  const project = path.join(gamesRoot, 'demo'), sceneDir = path.join(project, 'game', 'scene');
  const exported = path.join(base, 'exports'), work = path.join(base, 'work');
  await Promise.all([mkdir(sceneDir, { recursive: true }), mkdir(path.join(install, 'public', 'assets'), { recursive: true }),
    mkdir(path.join(install, 'WebVideoData'), { recursive: true }), mkdir(path.join(install, 'video-export', 'bin'), { recursive: true }),
    mkdir(exported), mkdir(work)]);
  await writeFile(path.join(sceneDir, 'start.txt'), 'bgm:__shared/lib/missing.ogg;\nAlice:hello;\n');
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name: Demo;\n');
  await writeFile(path.join(project, 'video-project.json'), JSON.stringify({ schemaVersion: 2, enabled: true, replaceGameBgm: true,
    tracks: [{ id: 'music1', startSeconds: 1, durationSeconds: 2, enabled: true }] }));
  await writeFile(path.join(install, 'video-export', 'bin', 'ffprobe.exe'), 'placeholder');
  const jobs = new Map(), requests = new Map();
  const mock = { jobs, requests, postHits: 0, configOutputDir: exported, configWorkDir: work, summary: undefined,
    holdPost: false, responseStatus: undefined, forceEngineOptions: undefined };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const send = (data, status = 200) => { res.writeHead(status); res.end(JSON.stringify(data)); };
    if (req.url === '/health') return send({ ok: true, app: 'webgal-video-exporter', pid: process.pid, serviceId: SERVICE_ID, version: '0.6.71' });
    if (req.url === '/api/authoring/read') return send({ exists: false });
    if (req.url === '/api/config') return send({ settings: {}, outputDir: mock.configOutputDir, workDir: mock.configWorkDir,
      recommendedCodec: 'nvenc', engineOptions: mock.forceEngineOptions ?? [{ value: 'webgal', label: 'WebGAL' }, { value: 'mygo', label: 'MyGO' }],
      engineNotice: 'Ready', gpuOptions: [{ value: 'auto', label: 'Auto' }], gpuAdapters: [{ id: 'gpu' }],
      token: TOKEN, stateDir: path.join(install, 'WebVideoData') });
    if (req.url === '/api/jobs/summary') return send(mock.summary ?? [...jobs.values()]);
    const byRequest = /^\/api\/jobs\/by-request\/([a-fA-F0-9-]+)$/.exec(req.url);
    if (byRequest) return send({ id: requests.get(byRequest[1])?.id ?? null });
    const status = /^\/api\/jobs\/([a-fA-F0-9-]+)\/status$/.exec(req.url);
    if (status) return jobs.has(status[1]) ? send(jobs.get(status[1])) : send({ error: '任务不存在' }, 400);
    if (req.method === 'POST' && req.url === '/api/jobs') {
      mock.postHits++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      if (mock.responseStatus) return send({ error: mock.responseStatus.error }, mock.responseStatus.status);
      const prior = requests.get(payload.requestId);
      if (prior) return prior.body === body ? send({ id: prior.id }) : send({ error: '请求编号已用于不同任务' }, 400);
      const id = jobs.size ? randomUUID() : JOB_ID;
      const job = { id, state: 'queued', phase: 'queued', progress: 0, projectName: payload.project,
        exportKind: payload.exportKind, settings: payload.settings, includeBackground: payload.includeBackground,
        transparentFormat: payload.transparentFormat, subtitle: payload.subtitle,
        output: path.join(payload.outputDir, payload.fileName), message: 'queued' };
      jobs.set(id, job); requests.set(payload.requestId, { id, body });
      if (mock.holdPost) return;
      return send({ id });
    }
    const action = /^\/api\/jobs\/([a-fA-F0-9-]+)\/(cancel|retry|continue)$/.exec(req.url);
    if (req.method === 'POST' && action && jobs.has(action[1])) {
      jobs.get(action[1]).state = action[2] === 'cancel' ? 'canceled' : 'queued';
      jobs.get(action[1]).phase = jobs.get(action[1]).state;
      if (action[2] === 'retry' || action[2] === 'continue') {
        jobs.get(action[1]).scanReport = null;
        jobs.get(action[1]).scanWarningCount = 0;
      }
      return send({ ok: true });
    }
    send({ error: 'not found' }, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const port = server.address().port;
  const discovery = path.join(install, 'public', 'assets', 'video-export-service.json');
  await writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN,
    pid: process.pid, serviceId: SERVICE_ID, version: '0.6.71' }));
  const statePath = path.join(install, 'WebVideoData', 'service-state.json');
  const sessionPath = path.join(install, 'WebVideoData', 'runtime-session.json');
  await writeFile(statePath, JSON.stringify({ pid: process.pid, port, serviceId: SERVICE_ID, version: '0.6.71' }));
  await writeFile(sessionPath, JSON.stringify({ portable: false, terreDir: install, gamesRoot }));
  const config = { projectRoots: [{ id: 'games', kind: 'collection', path: gamesRoot }], installRoot: install,
    sharedAssetRoots: [], exportRoots: [{ id: 'out', path: exported }] };
  const configPath = path.join(base, 'local.json'); await writeFile(configPath, JSON.stringify(config));
  const options = { configState: { status: 'configured', config }, audioProbeRunner: async () => goodProbe() };
  return { base, install, project, sceneDir, exported, work, config, configPath, options, mock, jobs, server, discovery, statePath, sessionPath };
}

test('real stdio exposes 33 export tool contracts and returns paired structured capability data', async (t) => {
  const f = await fixture(t);
  const client = new Client({ name: 'export-contract', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')],
    cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath } }));
  try {
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 33);
    const names = ['get_export_capabilities', 'queue_export', 'get_export_job', 'control_export_job', 'verify_export_file'];
    const annotations = [true, false, true, false, true];
    for (const [index, name] of names.entries()) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, name);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
      assert.equal(tool.annotations.readOnlyHint, annotations[index]);
      for (const [prop, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        assert.ok(typeof schema.description === 'string' && schema.description.length > 0, `${name}.${prop} missing description`);
      }
    }
    const result = await client.callTool({ name: 'get_export_capabilities', arguments: { projectId: 'games/demo' } });
    assert.deepEqual(value(result), result.structuredContent);
    assert.equal(value(result).service.status, 'running');
    assert.equal(value(result).service.outputDirAuthorized, true);
    assert.deepEqual(value(result).exportRoots, [{ id: 'out' }]);
    assert.equal(value(result).project.musicProject.trackCount, 1);
    assert.equal(value(result).project.unmaterializedSharedReferences, 1);
    assert.doesNotMatch(JSON.stringify(result), /webgal-export-|ffprobe\.exe|Bearer|WebVideoData|stateDir|workDir/);
  } finally { await client.close(); }
});

test('capabilities degrade offline and redact service paths while preserving project readiness', async (t) => {
  const f = await fixture(t);
  f.mock.configOutputDir = path.join(f.base, 'outside');
  const live = value(await call(getExportCapabilities, getExportCapabilitiesInputSchema, { projectId: 'games/demo' }, f.options));
  assert.equal(live.service.outputDirAuthorized, false);
  assert.equal(live.project.gamesRootBound, true);
  assert.equal(live.project.musicProject.totalMusicEndSec, 3);
  assert.doesNotMatch(JSON.stringify(live), /webgal-export-|WebVideoData|workDir|outputDir"/);
  await rm(f.discovery);
  const offline = value(await call(getExportCapabilities, getExportCapabilitiesInputSchema, { projectId: 'games/demo' }, f.options));
  assert.equal(offline.service.status, 'not_running');
  assert.equal(offline.project.sha256.length, 64);
  await writeFile(f.discovery, JSON.stringify({ baseUrl: 'http://127.0.0.1:1', token: TOKEN,
    pid: 2147483647, serviceId: SERVICE_ID, version: '0.6.71' }));
  const stale = value(await call(getExportCapabilities, getExportCapabilitiesInputSchema, {}, f.options));
  assert.equal(stale.service.status, 'stale_discovery');
});

test('configuration and path projection protect installation, export boundaries, and links', async (t) => {
  const f = await fixture(t);
  for (const invalid of [f.install, path.join(f.install, 'public'), path.join(f.install, 'video-export')]) {
    await writeFile(f.configPath, JSON.stringify({ ...f.config, exportRoots: [{ id: 'bad', path: invalid }] }));
    await assert.rejects(loadLocalConfig({ configPath: f.configPath }), /Export root/);
  }
  await writeFile(f.configPath, JSON.stringify(f.config));
  assert.equal((await projectAuthorizedExportPath(f.options.configState, path.join(f.exported, 'ok.mp4'))).authorized, true);
  const outside = await projectAuthorizedExportPath(f.options.configState, path.join(f.base, 'outside', 'secret.mp4'));
  assert.deepEqual(outside, { authorized: false, fileName: 'secret.mp4', reason: 'OUTPUT_OUTSIDE_EXPORT_ROOTS' });
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', outputSubdir: '../outside' }, f.options)).errorCode, 'INVALID_OUTPUT_PATH');
  const linked = path.join(f.exported, 'linked');
  try {
    await symlink(f.work, linked, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(value(await call(queueExport, queueExportInputSchema,
      { projectId: 'games/demo', outputSubdir: 'linked' }, f.options)).errorCode, 'INVALID_OUTPUT_PATH');
    assert.equal((await projectAuthorizedExportPath(f.options.configState, path.join(linked, 'out.mp4'))).authorized, false);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('Junction creation needs host privilege; path-security tests cover the resolver');
  }
  f.mock.configWorkDir = f.exported;
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo' }, f.options)).errorCode, 'OUTPUT_INSIDE_WORK_DIR');
});

test('queue checks scene hash, engine, gamesRoot, idempotency, active conflicts, subtitle path, and timeout reconciliation', async (t) => {
  const f = await fixture(t);
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', expectedSha256: '0'.repeat(64) }, f.options)).errorCode, 'SHA256_MISMATCH');
  const requestId = randomUUID();
  const first = value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', requestId, storyScope: 'sceneOnly', range: { startLine: 1, endLine: 2 } }, f.options));
  assert.equal(first.requestLayer, 'enqueued'); assert.equal(first.deliveryPassed, false);
  assert.equal(first.jobId, JOB_ID);
  assert.match(first.musicTimelineNotice ?? '', /replace script BGM/i);
  assert.equal(f.mock.postHits, 1);
  const submitted = JSON.parse(f.mock.requests.get(requestId).body);
  assert.equal(submitted.sourceText, undefined);
  assert.equal(submitted.range.sourceHash, sha(await readFile(path.join(f.sceneDir, 'start.txt'))));
  assert.deepEqual(submitted.bgmIds, []);
  assert.equal(submitted.settings.width, 1920);
  assert.equal(submitted.settings.gpuRawMode, 'recommended');
  const duplicate = value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', requestId, storyScope: 'sceneOnly', range: { startLine: 1, endLine: 2 } }, f.options));
  assert.equal(duplicate.deduplicated, true);
  const conflict = value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', requestId, fileName: 'other.mp4' }, f.options));
  assert.equal(conflict.errorCode, 'REQUEST_ID_CONFLICT');
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo' }, f.options)).errorCode, 'ACTIVE_EXPORT_CONFLICT');
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', subtitle: { sourceScope: 'project', sourceRelativePath: '../outside.srt', anchor: { type: 'video' } },
      allowConcurrentProjectJobs: true }, f.options)).errorCode, 'INVALID_SUBTITLE_PATH');
  await writeFile(f.sessionPath, JSON.stringify({ portable: false, terreDir: f.install, gamesRoot: f.exported }));
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo' }, f.options)).errorCode, 'GAMES_ROOT_SPLIT_BRAIN');
  await writeFile(f.sessionPath, JSON.stringify({ portable: false, terreDir: f.install, gamesRoot: path.dirname(f.project) }));
  const alternate = path.join(f.base, 'other-games'); await mkdir(alternate);
  const shadow = path.join(alternate, 'demo'); await mkdir(path.join(shadow, 'game', 'scene'), { recursive: true });
  await writeFile(path.join(shadow, 'game', 'scene', 'start.txt'), 'Alice:shadow;');
  const shadowConfig = { ...f.config, projectRoots: [{ id: 'shadow', kind: 'collection', path: alternate }] };
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'shadow/demo' }, { ...f.options, configState: { status: 'configured', config: shadowConfig } })).errorCode, 'GAMES_ROOT_MISMATCH');
  f.mock.jobs.clear(); f.mock.requests.clear();
  const timeoutId = randomUUID();
  const timeoutOptions = { ...f.options, localHttp: { fetchImpl: async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/api/jobs')) { await fetch(url, init); throw new DOMException('timed out', 'TimeoutError'); }
    return fetch(url, init);
  } } };
  const reconciled = value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', requestId: timeoutId }, timeoutOptions));
  assert.equal(reconciled.reconciledAfterTimeout, true);
  f.mock.jobs.clear(); f.mock.requests.clear();
  const unknown = value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', requestId: randomUUID() }, { ...f.options, localHttp: { fetchImpl: async (url, init) => {
      if (init.method === 'POST' && url.endsWith('/api/jobs')) throw new DOMException('timed out', 'TimeoutError');
      return fetch(url, init);
    } } }));
  assert.equal(unknown.errorCode, 'ENQUEUE_STATUS_UNKNOWN');
  assert.equal(unknown.details.appliedState, 'unknown_needs_recheck');
});

test('queue validates kind-specific fields, export roots, engine availability, and MyGO mismatch', async (t) => {
  const f = await fixture(t);
  const noExports = { ...f.options, configState: { status: 'configured', config: { ...f.config, exportRoots: [] } } };
  assert.equal(value(await call(queueExport, queueExportInputSchema, { projectId: 'games/demo' }, noExports)).errorCode, 'EXPORT_ROOTS_UNCONFIGURED');
  const extra = path.join(f.base, 'other-exports'); await mkdir(extra);
  const many = { ...f.options, configState: { status: 'configured', config: { ...f.config,
    exportRoots: [...f.config.exportRoots, { id: 'other', path: extra }] } } };
  assert.deepEqual(value(await call(queueExport, queueExportInputSchema, { projectId: 'games/demo' }, many)).details.availableExportRootIds, ['out', 'other']);
  for (const args of [{ includeBackground: false }, { exportKind: 'audio', transparentFormat: 'webm' },
    { exportKind: 'full', includeSpeaker: true }, { fileName: 'bad.mov' }, { fileName: '../bad.mp4' }]) {
    assert.equal(value(await call(queueExport, queueExportInputSchema, { projectId: 'games/demo', ...args }, f.options)).errorCode, 'INVALID_ARGUMENTS');
  }
  f.mock.forceEngineOptions = [{ value: 'webgal' }];
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', settings: { engine: 'mygo' } }, f.options)).errorCode, 'ENGINE_UNAVAILABLE');
  await writeFile(path.join(f.project, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo' }));
  assert.equal(value(await call(queueExport, queueExportInputSchema,
    { projectId: 'games/demo', settings: { engine: 'webgal' } }, f.options)).errorCode, 'ENGINE_INCOMPATIBLE');
});

test('job status, polling, list filtering, controls, and quality gates preserve structured digests', async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  await call(queueExport, queueExportInputSchema, { projectId: 'games/demo', requestId }, f.options);
  const job = f.mock.jobs.get(JOB_ID);
  const pending = value(await call(getExportJob, getExportJobInputSchema, { requestId, waitMs: 600, pollIntervalMs: 500 }, f.options));
  assert.equal(pending.job.deliveryStatus, 'in_progress'); assert.equal(pending.timedOutWaiting, true);
  assert.equal(value(await call(getExportJob, getExportJobInputSchema, {}, f.options)).jobs.length, 1);
  f.mock.summary = [job, { ...job, id: randomUUID(), analysisOnly: true }, { ...job, id: randomUUID(), projectName: 'other' }];
  assert.equal(value(await call(getExportJob, getExportJobInputSchema, {}, f.options)).total, 2);
  assert.equal(value(await call(getExportJob, getExportJobInputSchema, { projectId: 'games/demo' }, f.options)).total, 1);
  assert.equal(value(await call(getExportJob, getExportJobInputSchema, { includeAnalysisOnly: true }, f.options)).total, 3);
  job.state = 'needs_attention'; job.scanReport = { complete: true, canContinue: true, digest,
    issues: [{ code: 'missing', message: 'missing asset' }], warnings: [] };
  const needs = value(await call(getExportJob, getExportJobInputSchema, { jobId: JOB_ID }, f.options));
  assert.equal(needs.job.qualityGates.scanGate.scanDigest, digest);
  assert.equal(value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'continue' }, f.options)).errorCode, 'CONFIRMATION_REQUIRED');
  assert.equal(value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'continue', expectedScanDigest: '0'.repeat(64), acknowledgeSkippedMissingAssets: true }, f.options)).errorCode, 'SCAN_DIGEST_MISMATCH');
  const continued = value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'continue', expectedScanDigest: digest.toUpperCase(), acknowledgeSkippedMissingAssets: true }, f.options));
  assert.equal(continued.appliedState, 'applied'); assert.equal(job.state, 'queued');
  assert.equal(continued.job.qualityGates.scanGate.status, 'degraded_skipped_missing');
  assert.equal(continued.job.deliveryStatus, 'in_progress');
  // Clear issues before testing normal cancel/retry/completed paths below.
  job.scanReport = { complete: true, canContinue: false, issues: [], warnings: [] };
  const canceled = value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'cancel' }, f.options));
  assert.equal(canceled.job.serviceLayer.state, 'canceled');
  const noOp = value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'cancel' }, f.options));
  assert.equal(noOp.appliedState, 'not_applied'); assert.equal(noOp.alreadyTerminal, true);
  job.requiresNewExport = true;
  assert.equal(value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'retry' }, f.options)).errorCode, 'RETRY_REQUIRES_NEW_EXPORT');
  job.requiresNewExport = false;
  assert.equal(value(await call(controlExportJob, controlExportJobInputSchema,
    { jobId: JOB_ID, action: 'retry' }, f.options)).appliedState, 'applied');
  job.state = 'completed'; job.phase = 'completed'; job.result = { durationSeconds: 2, engine: { id: 'webgal', version: '4.6.4',
    sourceHash: 'b'.repeat(64), runtimeParity: true } };
  assert.equal(value(await call(getExportJob, getExportJobInputSchema, { jobId: JOB_ID }, f.options)).job.deliveryStatus, 'unverified');
  assert.equal(evaluateExportJob({ ...job, result: { ...job.result, subtitleWarning: 'failed' } }, { artifactCheck: 'passed' }).deliveryStatus, 'failed');
  assert.equal(evaluateExportJob({ ...job, result: { ...job.result, engine: { id: 'webgal', fallbackReason: 'fallback' } } }, { artifactCheck: 'passed' }).deliveryStatus, 'failed');
  assert.equal(evaluateExportJob({ ...job, result: { ...job.result, engine: { id: 'webgal', runtimeParity: false } } }, { artifactCheck: 'passed' }).deliveryStatus, 'failed');
  assert.equal(evaluateExportJob({ ...job, result: { ...job.result, engine: { id: 'mygo' } } }, { artifactCheck: 'passed' }).deliveryStatus, 'failed');
  const officialBundled = evaluateExportJob({
    ...job,
    result: {
      ...job.result,
      engine: {
        id: 'webgal',
        version: '4.6.4',
        sourceKind: 'bundled-runtime',
        runtimeParity: false,
        fallbackReason: '工程 WebGAL 运行时无法直接用于导出，将回退内置 4.6.4：外部 WebGAL 运行时缺少完整导出探针，改用内置 WebGAL 4.6.4 运行时；Terre 模板 WebGAL 运行时无法直接用于导出，将回退内置 4.6.4：外部 WebGAL 运行时缺少完整导出探针，改用内置 WebGAL 4.6.4 运行时',
      },
    },
  }, { artifactCheck: 'passed', projectEngineFamily: 'official' });
  assert.equal(officialBundled.qualityGates.engineGate.status, 'passed');
  assert.equal(officialBundled.deliveryStatus, 'passed_technical_verification');
  assert.equal(officialBundled.qualityGates.engineGate.actualEngine.runtimeParity, false);
  assert.match(officialBundled.qualityGates.engineGate.note, /bundled WebGAL 4\.6\.4/);
  // Non-probe fallback on Official 4.6.4 and ANY MyGO derivative fallback must still fail.
  assert.equal(evaluateExportJob({
    ...job,
    result: {
      ...job.result,
      engine: {
        id: 'webgal',
        version: '4.6.4',
        sourceKind: 'bundled-runtime',
        runtimeParity: false,
        fallbackReason: '工程 WebGAL 运行时无法直接用于导出，将回退内置 4.6.4：主 bundle 补丁失败',
      },
    },
  }, { artifactCheck: 'passed', projectEngineFamily: 'official' }).qualityGates.engineGate.status, 'fallback_detected');
  assert.equal(evaluateExportJob({
    ...job,
    settings: { engine: 'mygo' },
    result: {
      ...job.result,
      engine: {
        id: 'mygo',
        version: '3.2.1',
        sourceKind: 'mygo-derivative-runtime',
        runtimeParity: false,
        canonicalMygo: true,
        fallbackReason: '项目内 MyGO 无法直接用于导出，已回退到受支持的 MyGO 基线：补丁不兼容',
      },
    },
  }, { artifactCheck: 'passed', projectEngineFamily: 'mygo' }).qualityGates.engineGate.status, 'fallback_detected');
  assert.equal(evaluateExportJob({ ...job, exportKind: 'audio', result: { durationSeconds: 2 } }, { artifactCheck: 'passed' }).qualityGates.engineGate.status, 'not_reported_for_kind');
  assert.equal(evaluateExportJob({ ...job, exportKind: 'subtitles', result: { cueCount: 2 } }, { artifactCheck: 'passed' }).qualityGates.engineGate.status, 'not_reported_for_kind');
  job.scanReport = { complete: true, canContinue: false,
    warnings: [{ kind: 'custom-command', file: 'setCamera', message: '检测到非标准指令', lines: [5], sceneLines: [{ scene: 'start.txt', line: 5 }] }],
    issues: [] };
  job.scanWarningCount = 1; job.effectiveWorkers = 1;
  const warning = evaluateExportJob(job, { artifactCheck: 'passed' });
  assert.equal(warning.deliveryStatus, 'completed_with_warnings'); assert.equal(warning.deliveryPassed, false);
  assert.equal(warning.qualityGates.scanGate.warningBreakdown.customCommandCount, 1);
  assert.equal(warning.qualityGates.scanGate.warningBreakdown.otherCount, 0);
  assert.deepEqual(warning.qualityGates.scanGate.warningBreakdown.knownBeifengCommands, ['setCamera']);
  assert.equal(warning.qualityGates.scanGate.warnings[0].kind, 'custom-command');
  assert.deepEqual(warning.qualityGates.scanGate.warnings[0].lines, [5]);
  assert.deepEqual(warning.qualityGates.scanGate.warnings[0].sceneLines, [{ scene: 'start.txt', line: 5 }]);
  assert.equal(warning.qualityGates.scanGate.warningBreakdown.singleWorkerMitigated, true);
  job.scanReport = { complete: true, canContinue: true, digest, issues: [{ kind: 'missing', file: 'bg/x.png', message: '找不到资源文件', lines: [2] }], warnings: [] }; job.scanWarningCount = 0;
  assert.equal(evaluateExportJob(job, { artifactCheck: 'passed' }).qualityGates.scanGate.status, 'degraded_skipped_missing');
});

test('offline and linked file verification covers MP4, SRT, WAV, alpha, subtitle, duration, missing, and output authorization', async (t) => {
  const f = await fixture(t);
  const movie = path.join(f.exported, 'movie.mp4'); await writeFile(movie, 'media');
  const offline = value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'movie.mp4', computeSha256: true,
      expected: { exportKind: 'full', width: 1920, height: 1080, fps: 30, expectAudio: true } }, f.options));
  assert.equal(offline.fileCheck.status, 'passed'); assert.equal(offline.mediaCheck.status, 'passed');
  assert.equal(offline.file.sha256, sha('media')); assert.equal(offline.deliveryStatus, 'unverified');
  assert.equal(offline.humanReview.visualInspection, 'unverified');
  const wrong = value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'movie.mp4', expected: { width: 720, minDurationSec: 3 } }, f.options));
  assert.equal(wrong.mediaCheck.status, 'failed');
  const missing = value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'missing.mp4' }, f.options));
  assert.equal(missing.fileCheck.status, 'failed'); assert.equal(missing.deliveryStatus, 'failed');
  await writeFile(path.join(f.exported, 'zero.mp4'), '');
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'zero.mp4' }, f.options)).fileCheck.status, 'failed');
  const srt = path.join(f.exported, 'dialog.srt');
  await writeFile(srt, '1\n00:00:00,000 --> 00:00:01,000\nHi\n');
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'dialog.srt', expected: { exportKind: 'subtitles' } }, f.options)).mediaCheck.status, 'passed');
  const wav = path.join(f.exported, 'audio.wav'); await writeFile(wav, 'media');
  const wavProbe = JSON.stringify({ format: { duration: '2', size: '5' }, streams: [{ codec_type: 'audio', codec_name: 'pcm_s16le' }] });
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'audio.wav', expected: { exportKind: 'audio', expectAudio: true } },
    { ...f.options, audioProbeRunner: async () => wavProbe })).mediaCheck.status, 'passed');
  for (const [name, pixFmt, tags] of [['alpha.mov', 'yuva444p10le', {}], ['alpha.webm', 'yuv420p', { ALPHA_MODE: '1' }]]) {
    await writeFile(path.join(f.exported, name), 'media');
    const probe = JSON.stringify({ format: { duration: '2' }, streams: [{ codec_type: 'video', codec_name: 'vp9', pix_fmt: pixFmt, tags }] });
    const checked = value(await call(verifyExportFile, verifyExportFileInputSchema,
      { exportRootId: 'out', relativePath: name, expected: { exportKind: 'dialog', expectAlpha: true,
        transparentFormat: path.extname(name).slice(1) } }, { ...f.options, audioProbeRunner: async () => probe }));
    assert.equal(checked.mediaCheck.status, 'passed');
  }
  const noAlpha = value(await call(verifyExportFile, verifyExportFileInputSchema,
    { exportRootId: 'out', relativePath: 'alpha.webm', expected: { exportKind: 'dialog', expectAlpha: true } },
    { ...f.options, audioProbeRunner: async () => JSON.stringify({ format: { duration: '2' }, streams: [{ codec_type: 'video', pix_fmt: 'yuv420p' }] }) }));
  assert.equal(noAlpha.mediaCheck.status, 'failed');
  const requestId = randomUUID();
  await call(queueExport, queueExportInputSchema, { projectId: 'games/demo', requestId, fileName: 'movie.mp4' }, f.options);
  const job = f.jobs.get(JOB_ID);
  job.state = 'completed'; job.phase = 'completed'; job.result = { durationSeconds: 2, engine: { id: 'webgal', runtimeParity: true } };
  const linked = value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: JOB_ID }, f.options));
  assert.equal(linked.deliveryStatus, 'passed_technical_verification', JSON.stringify(linked)); assert.equal(linked.deliveryPassed, true);
  assert.equal(linked.linkedJob.deliveryStatus, 'passed_technical_verification');
  assert.equal(linked.humanReview.perceptualAudioListening, 'unverified');
  job.subtitle = { mode: 'soft' };
  const noSubtitleStream = value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: JOB_ID }, f.options));
  assert.equal(noSubtitleStream.deliveryStatus, 'failed');
  const withSubtitleStream = value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: JOB_ID },
    { ...f.options, audioProbeRunner: async () => goodProbe({ streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2 }, { codec_type: 'subtitle', codec_name: 'mov_text' },
    ] }) }));
  assert.equal(withSubtitleStream.deliveryStatus, 'passed_technical_verification');
  const audioId = randomUUID(), srtId = randomUUID();
  f.jobs.set(audioId, { id: audioId, state: 'completed', phase: 'completed', exportKind: 'audio', output: wav,
    settings: { engine: 'webgal' }, result: { durationSeconds: 2 } });
  f.jobs.set(srtId, { id: srtId, state: 'completed', phase: 'completed', exportKind: 'subtitles', output: srt,
    settings: { engine: 'webgal' }, result: { cueCount: 1 } });
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: audioId },
    { ...f.options, audioProbeRunner: async () => wavProbe })).deliveryStatus, 'passed_technical_verification');
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: srtId }, f.options)).deliveryStatus, 'passed_technical_verification');
  // Real JobSummary shape: silent full MP4 (-an), result.subtitle, and result.includeBackground/transparentFormat (no top-level copies).
  const silentId = randomUUID(), stageAlphaId = randomUUID(), softSubId = randomUUID();
  const silentProbe = JSON.stringify({ format: { duration: '2.0', size: '100' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' }] });
  f.jobs.set(silentId, { id: silentId, state: 'completed', phase: 'completed', exportKind: 'full', output: movie,
    settings: { engine: 'webgal', width: 1280, height: 720, fps: 30 },
    result: { durationSeconds: 2, engine: { id: 'webgal', runtimeParity: true }, media: { streams: [{ codec_type: 'video' }] } } });
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: silentId },
    { ...f.options, audioProbeRunner: async () => silentProbe })).deliveryStatus, 'passed_technical_verification');
  f.jobs.set(stageAlphaId, { id: stageAlphaId, state: 'completed', phase: 'completed', exportKind: 'stage',
    output: path.join(f.exported, 'alpha.mov'), settings: { engine: 'webgal', width: 1920, height: 1080, fps: 30 },
    result: { durationSeconds: 2, engine: { id: 'webgal', runtimeParity: true }, includeBackground: false, transparentFormat: 'mov' } });
  assert.equal(value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: stageAlphaId },
    { ...f.options, audioProbeRunner: async () => JSON.stringify({ format: { duration: '2' },
      streams: [{ codec_type: 'video', codec_name: 'prores', width: 1920, height: 1080, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' }] }) })).deliveryStatus, 'failed');
  f.jobs.set(softSubId, { id: softSubId, state: 'completed', phase: 'completed', exportKind: 'full', output: movie,
    settings: { engine: 'webgal', width: 1920, height: 1080, fps: 30 },
    result: { durationSeconds: 2, engine: { id: 'webgal', runtimeParity: true }, subtitle: { mode: 'soft' },
      media: { streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] } } });
  const softChecked = value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: softSubId },
    { ...f.options, audioProbeRunner: async () => goodProbe({ streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2 }, { codec_type: 'subtitle', codec_name: 'mov_text' },
    ] }) }));
  assert.equal(softChecked.linkedJob.qualityGates.subtitleGate.status, 'passed');
  assert.equal(softChecked.deliveryStatus, 'passed_technical_verification');
  const zeroDur = value(await call(verifyExportFile, verifyExportFileInputSchema, { exportRootId: 'out', relativePath: 'movie.mp4' },
    { ...f.options, audioProbeRunner: async () => JSON.stringify({ format: { duration: '0' },
      streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1', pix_fmt: 'yuv420p' }] }) }));
  assert.equal(zeroDur.mediaCheck.status, 'failed');
  job.output = path.join(f.base, 'private', 'secret.mp4');
  const refused = value(await call(verifyExportFile, verifyExportFileInputSchema, { jobId: JOB_ID }, f.options));
  assert.equal(refused.errorCode, 'OUTPUT_OUTSIDE_EXPORT_ROOTS');
  assert.doesNotMatch(JSON.stringify(refused), /webgal-export-|secret\.mp4|private|Bearer|ffprobe\.exe/);
});
