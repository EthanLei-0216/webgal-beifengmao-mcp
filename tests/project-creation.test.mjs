import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createProject, createProjectInputSchema } from '../dist/tools/project-creation.js';
import { listProjects, listProjectsInputSchema, getProjectVersion, getProjectVersionInputSchema } from '../dist/tools/project-discovery.js';
import { readConfig, readConfigInputSchema, listAssets, listAssetsInputSchema } from '../dist/tools/config-assets.js';
import { listScenes, listScenesInputSchema, readScene, readSceneInputSchema } from '../dist/tools/scene-reading.js';
import { checkAssetDependencies, checkAssetDependenciesInputSchema } from '../dist/tools/asset-dependencies.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const value = (result) => JSON.parse(result.content[0].text);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fault = (code = 'EIO') => Object.assign(new Error('injected'), { code });
const fileOps = { open: fs.open, readFile: fs.readFile, lstat: fs.lstat, mkdir: fs.mkdir,
  rmdir: fs.rmdir, rm: fs.rm, rename: fs.rename, copyFile: fs.copyFile, isPidAlive: () => false };
async function put(file, content) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); }

async function fixture(t) {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'webgal-project-create-'));
  t.after(() => fs.rm(raw, { recursive: true, force: true }));
  const base = await fs.realpath(raw), collection = path.join(base, 'projects'), install = path.join(base, 'install');
  const official = path.join(install, 'assets', 'templates', 'WebGAL_Template');
  const derivative = path.join(install, 'data', 'derivative-engines', 'MyGO_v3.2.1');
  await Promise.all([collection, official, derivative].map((dir) => fs.mkdir(dir, { recursive: true })));
  const config = '\uFEFF; note\r\nGame_name: Old;\r\nGame_key: old;\r\nTitle_img: cover.png;\r\nTitle_bgm: theme.mp3;\r\nGame_Logo: logo.png;\r\n';
  for (const [dir, id] of [[official, 'open-webgal.webgal'], [derivative, 'webgal-mygo.mygo']]) {
    await put(path.join(dir, 'game', 'config.txt'), config);
    await put(path.join(dir, 'game', 'scene', 'start.txt'), 'Alice:hello;\n');
    await put(path.join(dir, 'index.html'), '<html></html>');
    await put(path.join(dir, 'webgal-engine.json'), JSON.stringify({ id, name: id, version: '1.0', webgalVersion: '4.6.4' }));
    await put(path.join(dir, 'game', 'template', 'bundled.txt'), 'bundled');
    await put(path.join(dir, 'game', 'background', 'cover.png'), 'cover');
    await put(path.join(dir, 'game', 'bgm', 'theme.mp3'), 'theme');
    await put(path.join(dir, 'game', 'figure', 'logo.png'), 'logo');
    await put(path.join(dir, 'beifeng-preview.html'), '<script src="assets/beifeng-preview-ab12/live.js"></script>');
    await put(path.join(dir, 'assets', 'beifeng-preview-ab12', 'live.js'), 'active');
    await put(path.join(dir, 'assets', 'beifeng-preview-dead', 'old.js'), 'old');
    await put(path.join(dir, 'assets', 'beifeng-preview-engine.js'), 'skip');
    await put(path.join(dir, 'trace.log'), 'skip');
    await put(path.join(dir, '.webvideo-plus', 'cache'), 'skip');
  }
  await put(path.join(install, 'data', 'templates', 'Blue', 'template.json'), '{"name":"Blue"}');
  await put(path.join(install, 'data', 'templates', 'Blue', 'style.css'), 'blue');
  await put(path.join(install, 'public', 'templates', 'Blue', 'style.css'), 'old-blue');
  await put(path.join(install, 'assets', 'templates', 'WebGAL_Default_Template', 'default.txt'), 'default');
  const configObject = { projectRoots: [{ id: 'stories', kind: 'collection', path: collection }], installRoot: install,
    sharedAssetRoots: [], exportRoots: [] };
  const configPath = path.join(base, 'local.json'); await fs.writeFile(configPath, JSON.stringify(configObject));
  const options = { configState: { status: 'configured', config: configObject } };
  const create = (args, override = {}) => createProject(createProjectInputSchema.parse({ gameDir: 'Story', gameName: 'Story', ...args }), { ...options, ...override });
  return { base, collection, install, official, derivative, options, create, configPath };
}

test('stdio advertises 33 tools and exact new contracts with paired structured JSON', async (t) => {
  const f = await fixture(t), client = new Client({ name: 'project-create-test', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')],
    cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath } }));
  try {
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 33);
    for (const name of ['create_project', 'upload_asset']) {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool, name);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
      assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false });
      assert.deepEqual(tool.outputSchema.properties.appliedState.enum,
        ['not_applied', 'applied', 'partially_applied', 'unknown_needs_recheck']);
    }
    const created = await client.callTool({ name: 'create_project', arguments: { gameDir: 'Stdio', gameName: 'Stdio' } });
    assert.deepEqual(value(created), created.structuredContent);
    assert.equal(value(created).projectId, 'stories/Stdio');
    const uploaded = await client.callTool({ name: 'upload_asset', arguments: { projectId: 'stories/Stdio', category: 'template',
      assetPath: 'note.txt', source: { type: 'inline_text', text: 'hello' } } });
    assert.deepEqual(value(uploaded), uploaded.structuredContent);
    assert.equal(value(uploaded).sha256, sha(Buffer.from('hello')));
    assert.ok(!JSON.stringify({ created, uploaded }).includes(f.base));
  } finally { await client.close(); }
});

test('official full and lightweight projects preserve shell, config style, UI override, and cross-tool reads', async (t) => {
  const f = await fixture(t);
  const full = value(await f.create({ gameDir: 'Full', gameName: 'Full', skipAssets: false }));
  assert.equal(full.appliedState, 'applied'); assert.equal(full.variant, 'self_contained');
  assert.equal(full.engine.family, 'webgal'); assert.equal(full.engineSource, 'official');
  assert.equal(await fs.readFile(path.join(f.collection, 'Full', 'game', 'scene', 'start.txt'), 'utf8'), 'Alice:hello;\n');
  assert.equal(await fs.readFile(path.join(f.collection, 'Full', 'game', 'template', 'bundled.txt'), 'utf8'), 'bundled');
  const light = value(await f.create({ gameDir: 'Light', gameName: ' New ', gameKey: ' key ', templateDir: 'Blue' }));
  assert.equal(light.appliedState, 'applied'); assert.equal(light.templateApplied, 'Blue');
  const projectDir = path.join(f.collection, 'Light'), configRaw = await fs.readFile(path.join(projectDir, 'game', 'config.txt'));
  assert.equal(configRaw.toString('utf8'), '\uFEFF; note\r\nGame_name: New;\r\nGame_key: key;\r\nTitle_img:;\r\nTitle_bgm:;\r\nGame_Logo:;\r\n');
  assert.equal(light.configSha256, sha(configRaw));
  assert.equal(await fs.readFile(path.join(projectDir, 'game', 'template', 'style.css'), 'utf8'), 'blue');
  await assert.rejects(fs.lstat(path.join(projectDir, 'game', 'template', 'bundled.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(projectDir, 'game', 'scene', 'start.txt'), 'utf8'), ':;\n');
  const listed = value(await listProjects(listProjectsInputSchema.parse({}), f.options));
  assert.deepEqual(listed.projects.map((item) => item.projectId), ['stories/Full', 'stories/Light']);
  assert.equal(value(await getProjectVersion(getProjectVersionInputSchema.parse({ projectId: light.projectId }), f.options)).variant, 'self_contained');
  assert.equal(value(await readConfig(readConfigInputSchema.parse({ projectId: light.projectId }), f.options)).sha256, light.configSha256);
  assert.equal(value(await listScenes(listScenesInputSchema.parse({ projectId: light.projectId }), f.options)).total, 1);
  assert.equal(value(await readScene(readSceneInputSchema.parse({ projectId: light.projectId, scenePath: 'start.txt' }), f.options)).totalLines, 1);
  for (const category of ['background', 'figure', 'bgm', 'vocal', 'video', 'scene', 'tex', 'animation']) {
    if (category === 'scene') continue;
    const listedAssets = value(await listAssets(listAssetsInputSchema.parse({ projectId: light.projectId, category }), f.options));
    assert.equal(listedAssets.warnings.length, 0, category);
  }
  const dependencies = value(await checkAssetDependencies(checkAssetDependenciesInputSchema.parse({ projectId: light.projectId,
    scenePath: 'start.txt', includeConfigAssets: true }), f.options));
  assert.equal(dependencies.dependencies?.filter((item) => item.status === 'missing').length ?? 0, 0);
});

test('derivative lightweight project keeps engine template and active preview only', async (t) => {
  const f = await fixture(t);
  const result = value(await f.create({ gameDir: 'Deriv', gameName: 'Deriv', engine: 'MyGO_v3.2.1' }));
  assert.equal(result.appliedState, 'applied'); assert.equal(result.engine.family, 'mygo');
  const project = path.join(f.collection, 'Deriv');
  assert.equal(await fs.readFile(path.join(project, 'game', 'template', 'bundled.txt'), 'utf8'), 'bundled');
  assert.equal(await fs.readFile(path.join(project, 'assets', 'beifeng-preview-ab12', 'live.js'), 'utf8'), 'active');
  for (const relative of ['assets/beifeng-preview-dead/old.js', 'assets/beifeng-preview-engine.js', 'trace.log', '.webvideo-plus/cache'])
    await assert.rejects(fs.lstat(path.join(project, ...relative.split('/'))), { code: 'ENOENT' });
  assert.match(await fs.readFile(path.join(project, 'game', 'config.txt'), 'utf8'), /Game_name: Deriv;/);
});

test('default UI template and LoveLive 3d runtime follow the selected source rules', async (t) => {
  const f = await fixture(t);
  const selected = value(await f.create({ gameDir: 'DefaultUi', templateDir: '__default__' }));
  assert.equal(selected.appliedState, 'applied'); assert.equal(selected.templateApplied, '__default__');
  assert.equal(await fs.readFile(path.join(f.collection, 'DefaultUi', 'game', 'template', 'default.txt'), 'utf8'), 'default');
  await put(path.join(f.derivative, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-lovelive.lovelive', name: 'LoveLive' }));
  await put(path.join(f.derivative, 'game', '3d', 'runtime', 'keep.bin'), 'runtime');
  await put(path.join(f.derivative, 'game', '3d', 'source', 'skip.bin'), 'source');
  const love = value(await f.create({ gameDir: 'Love', engine: 'MyGO_v3.2.1' }));
  assert.equal(love.engine.family, 'lovelive');
  assert.equal(await fs.readFile(path.join(f.collection, 'Love', 'game', '3d', 'runtime', 'keep.bin'), 'utf8'), 'runtime');
  await assert.rejects(fs.lstat(path.join(f.collection, 'Love', 'game', '3d', 'source', 'skip.bin')), { code: 'ENOENT' });
  // Full copy synthesizes default start.txt when a custom source omits it instead of failing post-write verify.
  await fs.rm(path.join(f.official, 'game', 'scene', 'start.txt'));
  const synthesized = value(await f.create({ gameDir: 'MissingStart', skipAssets: false }));
  assert.equal(synthesized.appliedState, 'applied');
  assert.equal(await fs.readFile(path.join(f.collection, 'MissingStart', 'game', 'scene', 'start.txt'), 'utf8'), ':;\n');
});

test('root, name, existence, source, and pre-scan limits reject without staging or overwriting', async (t) => {
  const f = await fixture(t);
  for (const gameDir of ['CON', 'NUL.txt', '.hidden', 'a/b', '..']) assert.equal(value(await f.create({ gameDir })).errorCode, 'INVALID_GAME_DIR');
  assert.equal(value(await f.create({ gameName: 'bad;name' })).errorCode, 'INVALID_GAME_NAME');
  assert.equal(value(await f.create({ gameKey: 'bad\nkey' })).errorCode, 'INVALID_GAME_KEY');
  assert.equal(value(await f.create({ engine: '../outside' })).errorCode, 'INVALID_ENGINE');
  assert.equal(value(await f.create({ templateDir: '../outside' })).errorCode, 'INVALID_TEMPLATE');
  assert.equal(value(await f.create({ engine: 'MissingEngine' })).errorCode, 'ENGINE_NOT_FOUND');
  assert.equal(value(await f.create({ templateDir: 'MissingTemplate' })).errorCode, 'TEMPLATE_NOT_FOUND');
  assert.equal(value(await f.create({ rootId: 'missing' })).errorCode, 'UNAUTHORIZED_PATH');
  const single = { ...f.options.configState.config, projectRoots: [{ id: 'one', kind: 'project', path: f.collection }] };
  assert.equal(value(await f.create({ rootId: 'one' }, { configState: { status: 'configured', config: single } })).errorCode, 'PROJECT_ROOT_NOT_COLLECTION');
  const many = { ...f.options.configState.config, projectRoots: [...f.options.configState.config.projectRoots,
    { id: 'other', kind: 'collection', path: f.collection }] };
  const ambiguous = value(await f.create({}, { configState: { status: 'configured', config: many } }));
  assert.equal(ambiguous.errorCode, 'AMBIGUOUS_PROJECT_ROOT');
  assert.deepEqual(ambiguous.details.availableCollectionRootIds, ['stories', 'other']);
  assert.ok(!JSON.stringify(ambiguous).includes(f.base));
  const noInstall = value(await f.create({}, { configState: { status: 'configured', config: { ...single,
    projectRoots: f.options.configState.config.projectRoots, installRoot: undefined } } }));
  assert.equal(noInstall.errorCode, 'INSTALL_ROOT_UNCONFIGURED');
  assert.equal(noInstall.details.appliedState, 'not_applied');
  assert.equal(noInstall.retryable, false);
  await assert.rejects(fs.lstat(path.join(f.collection, 'Story')), { code: 'ENOENT' });
  const nestedRoot = path.join(f.install, 'data', 'games'); await fs.mkdir(nestedRoot, { recursive: true });
  const nestedGamesConfig = { ...f.options.configState.config, projectRoots: [{ id: 'games', kind: 'collection', path: nestedRoot }] };
  const nestedCreated = value(await f.create({ gameDir: 'NestedStory' }, { configState: { status: 'configured', config: nestedGamesConfig } }));
  assert.equal(nestedCreated.appliedState, 'applied');
  assert.equal(nestedCreated.projectId, 'games/NestedStory');
  const protectedRoot = path.join(f.install, 'data', 'derivative-engines');
  const protectedConfig = { ...f.options.configState.config, projectRoots: [{ id: 'protected', kind: 'collection', path: protectedRoot }] };
  assert.equal(value(await f.create({ gameDir: 'Blocked' }, { configState: { status: 'configured', config: protectedConfig } })).errorCode, 'PROJECT_NOT_WRITABLE');
  await assert.rejects(fs.lstat(path.join(protectedRoot, 'Blocked')), { code: 'ENOENT' });
  const assetsProtectedConfig = { ...f.options.configState.config, projectRoots: [{ id: 'assets', kind: 'collection', path: path.join(f.install, 'assets') }] };
  assert.equal(value(await f.create({ gameDir: 'BlockedAssets' }, { configState: { status: 'configured', config: assetsProtectedConfig } })).errorCode, 'PROJECT_NOT_WRITABLE');
  const first = value(await f.create({ gameDir: 'Already' })); assert.equal(first.appliedState, 'applied');
  const before = await fs.readFile(path.join(f.collection, 'Already', 'game', 'config.txt'));
  assert.equal(value(await f.create({ gameDir: 'Already' })).errorCode, 'PROJECT_ALREADY_EXISTS');
  assert.deepEqual(await fs.readFile(path.join(f.collection, 'Already', 'game', 'config.txt')), before);
  if (process.platform === 'win32') assert.equal(value(await f.create({ gameDir: 'already' })).errorCode, 'PROJECT_ALREADY_EXISTS');
  const filesLimit = value(await f.create({ gameDir: 'TooMany', skipAssets: false }, { maxFiles: 1 }));
  assert.equal(filesLimit.errorCode, 'TEMPLATE_TOO_LARGE_FOR_FULL_COPY'); assert.equal(filesLimit.details.limitExceeded, 'maxFiles');
  const bytesLimit = value(await f.create({ gameDir: 'TooBig', skipAssets: false }, { maxBytes: 1 }));
  assert.equal(bytesLimit.errorCode, 'TEMPLATE_TOO_LARGE_FOR_FULL_COPY'); assert.equal(bytesLimit.details.limitExceeded, 'maxBytes');
  assert.equal((await fs.readdir(f.collection)).some((name) => name.startsWith('.wvp-mcp-create-')), false);
});

test('source junction is rejected; staged copy and cleanup faults report actual state', async (t) => {
  const f = await fixture(t), outside = path.join(f.base, 'outside'); await fs.mkdir(outside);
  try {
    await fs.symlink(outside, path.join(f.official, 'unsafe-link'), 'junction');
    assert.equal(value(await f.create({ gameDir: 'Unsafe' })).errorCode, 'UNSAFE_TEMPLATE_SOURCE');
    await fs.rm(path.join(f.official, 'unsafe-link'));
    // Pruned skipped media directories are not traversed during skipAssets: true scans.
    await fs.symlink(outside, path.join(f.official, 'game', 'figure', 'deep-link'), 'junction');
    const pruned = value(await f.create({ gameDir: 'PrunedSkip', skipAssets: true }));
    assert.equal(pruned.appliedState, 'applied');
    assert.equal(value(await f.create({ gameDir: 'UnprunedFull', skipAssets: false })).errorCode, 'UNSAFE_TEMPLATE_SOURCE');
    await fs.rm(path.join(f.official, 'game', 'figure', 'deep-link'));
    await fs.rm(path.join(f.collection, 'PrunedSkip'), { recursive: true, force: true });
  } catch (error) { if (error.code !== 'EPERM') throw error; t.diagnostic('Junction creation needs Windows privilege in this environment'); }
  const failedCopy = { ...fileOps, copyFile: async (from, to, flags) => {
    if (from.endsWith('index.html')) throw fault(); return fs.copyFile(from, to, flags);
  } };
  const failed = value(await f.create({ gameDir: 'FailCopy' }, { fsOps: failedCopy }));
  assert.deepEqual([failed.errorCode, failed.details.appliedState, failed.retryable], ['CREATE_PROJECT_FAILED', 'not_applied', true]);
  assert.equal((await fs.readdir(f.collection)).length, 0);
  const partial = value(await f.create({ gameDir: 'FailCleanup' }, { fsOps: { ...failedCopy,
    rm: async (target, options) => { if (path.basename(target).startsWith('.wvp-mcp-create-')) throw fault(); return fs.rm(target, options); } } }));
  assert.deepEqual([partial.errorCode, partial.details.appliedState, partial.retryable], ['CREATE_PROJECT_FAILED', 'partially_applied', false]);
  assert.ok(partial.details.cleanupWarning);
  const stage = (await fs.readdir(f.collection)).find((name) => name.startsWith('.wvp-mcp-create-'));
  assert.ok(stage); await fs.rm(path.join(f.collection, stage), { recursive: true, force: true });
  const moved = value(await f.create({ gameDir: 'Moved' }, { fsOps: { ...fileOps,
    rename: async (from, to) => { await fs.rename(from, to); throw fault(); } } }));
  assert.equal(moved.appliedState, 'applied'); assert.ok(moved.warnings.some((text) => text.includes('Rename')));
  const conflict = value(await f.create({ gameDir: 'Conflict' }, { fsOps: { ...fileOps,
    rename: async (_from, to) => { await fs.mkdir(to); throw fault('EEXIST'); } } }));
  assert.equal(conflict.errorCode, 'PROJECT_ALREADY_EXISTS');
  assert.equal((await fs.readdir(f.collection)).some((name) => name.startsWith('.wvp-mcp-create-')), false);
  const verifyFailure = value(await f.create({ gameDir: 'VerifyFail' }, { fsOps: { ...fileOps,
    readFile: async (file) => { if (String(file).includes(path.join('VerifyFail', 'game', 'config.txt'))) throw fault(); return fs.readFile(file); } } }));
  assert.deepEqual([verifyFailure.errorCode, verifyFailure.details.appliedState, verifyFailure.retryable],
    ['POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false]);
  assert.ok((await fs.lstat(path.join(f.collection, 'VerifyFail'))).isDirectory());
});

test('active health blocks creation; stale discovery permits offline creation', async (t) => {
  const f = await fixture(t), serviceId = randomUUID().replaceAll('-', '');
  const discovery = path.join(f.install, 'public', 'assets', 'video-export-service.json');
  await put(discovery, JSON.stringify({ baseUrl: 'http://127.0.0.1:49201', token: 'a'.repeat(32), pid: process.pid,
    serviceId, version: 'test' }));
  const active = value(await f.create({ gameDir: 'Active' }, { localHttp: { fetchImpl: async () => new Response(JSON.stringify({
    ok: true, app: 'webgal-video-exporter', pid: process.pid, serviceId, version: 'test' }), { status: 200 }) } }));
  assert.equal(active.errorCode, 'EDITOR_SERVICE_ACTIVE');
  await fs.writeFile(discovery, JSON.stringify({ baseUrl: 'http://127.0.0.1:49201', token: 'a'.repeat(32), pid: 2147483647,
    serviceId, version: 'test' }));
  const stale = value(await f.create({ gameDir: 'Stale' }, { localHttp: { fetchImpl: async () => { throw new TypeError('unreachable'); } },
    fsOps: fileOps }));
  assert.equal(stale.appliedState, 'applied'); assert.equal(stale.serviceCheck, 'offline_stale_discovery');
  assert.ok(!JSON.stringify({ active, stale }).includes('a'.repeat(32)));
});
