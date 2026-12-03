import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { uploadAsset, uploadAssetInputSchema } from '../dist/tools/asset-writing.js';
import { listAssets, listAssetsInputSchema } from '../dist/tools/config-assets.js';
import { commitScenePatch, commitScenePatchInputSchema } from '../dist/tools/scene-writing.js';
import { checkAssetDependencies, checkAssetDependenciesInputSchema } from '../dist/tools/asset-dependencies.js';

const value = (result) => JSON.parse(result.content[0].text);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fault = (code = 'EIO') => Object.assign(new Error('injected'), { code });
const fileOps = { open: fs.open, readFile: fs.readFile, lstat: fs.lstat, mkdir: fs.mkdir,
  rmdir: fs.rmdir, rm: fs.rm, rename: fs.rename, isPidAlive: () => false };
async function put(file, content) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); }
async function fixture(t) {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'webgal-asset-write-'));
  t.after(() => fs.rm(raw, { recursive: true, force: true }));
  const base = await fs.realpath(raw), collection = path.join(base, 'projects'), shared = path.join(base, 'shared'), install = path.join(base, 'install');
  const first = path.join(collection, 'first'), second = path.join(collection, 'second');
  await Promise.all([first, second, shared, install].map((dir) => fs.mkdir(dir, { recursive: true })));
  for (const project of [first, second]) {
    await put(path.join(project, 'game', 'config.txt'), 'Game_name:Test;\n');
    await put(path.join(project, 'game', 'scene', 'start.txt'), ':;\n');
    await put(path.join(project, 'webgal-engine.json'), '{"id":"open-webgal.webgal"}');
  }
  await put(path.join(shared, 'background', 'bg.png'), 'shared-background');
  await put(path.join(shared, 'background', 'other.png'), 'other-background');
  await put(path.join(second, 'game', 'figure', 'hero.png'), 'hero');
  const config = { projectRoots: [{ id: 'stories', kind: 'collection', path: collection }], installRoot: install,
    sharedAssetRoots: [{ id: 'assets', libraryId: 'library', path: shared }], exportRoots: [] };
  const options = { configState: { status: 'configured', config } };
  const upload = (args, override = {}) => uploadAsset(uploadAssetInputSchema.parse({ projectId: 'stories/first', category: 'background',
    assetPath: 'bg.png', source: { type: 'inline_text', text: 'test' }, ...args }), { ...options, ...override });
  return { base, collection, first, second, shared, install, options, upload };
}

test('four source types create distinct files and integrate with list_assets, scene patch, and dependencies', async (t) => {
  const f = await fixture(t);
  const sharedRoot = value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', relativePath: 'background/bg.png' } }));
  assert.equal(sharedRoot.appliedState, 'applied'); assert.equal(sharedRoot.sha256, sha(Buffer.from('shared-background')));
  const library = value(await f.upload({ assetPath: 'nested/other.png', source: { type: 'shared_asset', libraryId: 'library', relativePath: 'background/other.png' } }));
  assert.equal(library.appliedState, 'applied'); assert.equal(library.sourceType, 'shared_asset');
  const project = value(await f.upload({ category: 'figure', assetPath: 'hero.png', source: { type: 'project_asset',
    projectId: 'stories/second', category: 'figure', assetPath: 'hero.png' } }));
  assert.equal(project.appliedState, 'applied'); assert.equal(project.sha256, sha(Buffer.from('hero')));
  const base64 = value(await f.upload({ category: 'bgm', assetPath: 'theme.mp3', source: { type: 'inline_base64', base64: ' YWJj\r\n' } }));
  assert.equal(base64.appliedState, 'applied'); assert.equal(base64.sizeBytes, 3);
  const text = value(await f.upload({ category: 'template', assetPath: 'nested/deep/theme.css', source: { type: 'inline_text', text: 'body{}' } }));
  assert.equal(text.appliedState, 'applied');
  assert.equal(await fs.readFile(path.join(f.first, 'game', 'template', 'nested', 'deep', 'theme.css'), 'utf8'), 'body{}');
  const listed = value(await listAssets(listAssetsInputSchema.parse({ projectId: 'stories/first', category: 'background', recursive: true }), f.options));
  assert.deepEqual(listed.entries.filter((item) => item.kind === 'file').map((item) => item.assetPath), ['bg.png', 'nested/other.png']);
  const original = await fs.readFile(path.join(f.first, 'game', 'scene', 'start.txt'));
  const patch = value(await commitScenePatch(commitScenePatchInputSchema.parse({ projectId: 'stories/first', scenePath: 'start.txt',
    expectedSha256: sha(original), fullText: 'changeBg:bg.png;\n', baselineTruncated: false }), f.options));
  assert.equal(patch.appliedState, 'applied');
  const deps = value(await checkAssetDependencies(checkAssetDependenciesInputSchema.parse({ projectId: 'stories/first',
    scenePath: 'start.txt' }), f.options));
  assert.ok(deps.dependencies.some((item) => item.reference === 'bg.png' && item.status === 'ok_project'));
  assert.ok(!JSON.stringify({ sharedRoot, library, project, base64, text }).includes(f.base));
});

test('all eight categories accept their listed extension; animation table and model warnings remain honest', async (t) => {
  const f = await fixture(t);
  const cases = [
    ['background', 'cover.avif', 'x'], ['figure', 'hero.model3.json', '{}'], ['bgm', 'music.opus', 'x'],
    ['vocal', 'voice.flac', 'x'], ['video', 'intro.mkv', 'x'], ['tex', 'texture.svg', '<svg/>'],
    ['animation', 'motion.json', '[]'], ['template', 'style.scss', 'x'],
  ];
  const table = path.join(f.first, 'game', 'animation', 'animationTable.json');
  await put(table, '[]'); const before = await fs.readFile(table);
  for (const [category, assetPath, text] of cases) {
    const result = value(await f.upload({ category, assetPath, source: { type: 'inline_text', text } }));
    assert.equal(result.appliedState, 'applied', category);
    assert.equal(result.extension, path.extname(assetPath).toLowerCase(), category);
    if (category === 'animation') {
      assert.equal(result.animationTableRegistered, false);
      assert.ok(result.warnings.some((warning) => warning.includes('animationTable.json')));
    }
    if (category === 'figure') assert.ok(result.warnings.some((warning) => warning.includes('inspect_model')));
  }
  assert.deepEqual(await fs.readFile(table), before);
  await fs.writeFile(table, '["idle"]');
  const registered = value(await f.upload({ category: 'animation', assetPath: 'idle.json', source: { type: 'inline_text', text: '[]' } }));
  assert.equal(registered.animationTableRegistered, true);
  await fs.writeFile(table, '{"group":{"nested":true}}');
  const nestedOnly = value(await f.upload({ category: 'animation', assetPath: 'nested.json', source: { type: 'inline_text', text: '[]' } }));
  assert.equal(nestedOnly.animationTableRegistered, false);
});

test('path, extension, content, size, and overwrite rejection preserves target bytes', async (t) => {
  const f = await fixture(t);
  for (const assetPath of ['../escape.png', 'sub/.hidden.png', 'a/b/c/d/e/f/g/h/i.png', 'NUL.txt', 'CON.png', 'a//b.png'])
    assert.equal(value(await f.upload({ assetPath })).errorCode, 'INVALID_ASSET_PATH', assetPath);
  assert.equal(value(await f.upload({ assetPath: '__shared/lib/x.png' })).errorCode, 'RESERVED_ASSET_PREFIX');
  assert.equal(value(await f.upload({ category: 'animation', assetPath: 'animationTable.json' })).errorCode, 'RESERVED_ASSET_FILE');
  for (const assetPath of ['bad.exe', 'bad.js', 'bad.html', 'noextension'])
    assert.equal(value(await f.upload({ assetPath })).errorCode, 'UNSUPPORTED_ASSET_EXTENSION', assetPath);
  assert.equal(uploadAssetInputSchema.safeParse({ projectId: 'stories/first', category: 'scene', assetPath: 'start.txt',
    source: { type: 'inline_text', text: 'x' } }).success, false);
  assert.equal(value(await f.upload({ source: { type: 'inline_base64', base64: '???=' } })).errorCode, 'INVALID_BASE64');
  assert.equal(value(await f.upload({ source: { type: 'inline_text', text: 'a\0b' } })).errorCode, 'INVALID_TEXT_CONTENT');
  assert.equal(value(await f.upload({ category: 'animation', assetPath: 'bad.json', source: { type: 'inline_text', text: '{}' } })).errorCode, 'INVALID_ANIMATION_JSON');
  const empty = path.join(f.shared, 'empty.png'); await fs.writeFile(empty, '');
  assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', relativePath: 'empty.png' } })).errorCode, 'EMPTY_ASSET_REJECTED');
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1, 'a').toString('base64');
  assert.equal(value(await f.upload({ source: { type: 'inline_base64', base64: oversized } })).errorCode, 'PAYLOAD_TOO_LARGE');
  const hugeFile = path.join(f.shared, 'huge.png'); const handle = await fs.open(hugeFile, 'w');
  await handle.truncate(64 * 1024 * 1024 + 1); await handle.close();
  assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', relativePath: 'huge.png' } })).errorCode, 'FILE_TOO_LARGE');
  const created = value(await f.upload({})); assert.equal(created.appliedState, 'applied');
  const before = await fs.readFile(path.join(f.first, 'game', 'background', 'bg.png'));
  assert.equal(value(await f.upload({ source: { type: 'inline_text', text: 'overwrite' } })).errorCode, 'ASSET_ALREADY_EXISTS');
  assert.deepEqual(await fs.readFile(path.join(f.first, 'game', 'background', 'bg.png')), before);
});

test('shared and project authorization, target junction, and offline guard reject safely', async (t) => {
  const f = await fixture(t);
  assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'unknown', relativePath: 'background/bg.png' } })).errorCode, 'UNAUTHORIZED_SOURCE');
  assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', libraryId: 'library', relativePath: 'background/bg.png' } })).errorCode, 'INVALID_ARGUMENTS');
  assert.equal(value(await f.upload({ source: { type: 'project_asset', projectId: 'outside/other', category: 'figure', assetPath: 'hero.png' } })).errorCode, 'UNAUTHORIZED_SOURCE');
  assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', relativePath: '../outside.png' } })).errorCode, 'UNAUTHORIZED_SOURCE');
  const outside = path.join(f.base, 'outside'); await fs.mkdir(outside);
  try {
    await fs.mkdir(path.join(f.first, 'game', 'background'), { recursive: true });
    await fs.symlink(outside, path.join(f.first, 'game', 'background', 'bridge'), 'junction');
    assert.equal(value(await f.upload({ assetPath: 'bridge/escape.png' })).errorCode, 'ASSET_NOT_WRITABLE');
    await fs.symlink(outside, path.join(f.shared, 'escape'), 'junction');
    assert.equal(value(await f.upload({ source: { type: 'shared_asset', rootId: 'assets', relativePath: 'escape/x.png' } })).errorCode, 'UNAUTHORIZED_SOURCE');
  } catch (error) { if (error.code !== 'EPERM') throw error; t.diagnostic('Junction creation needs Windows privilege in this environment'); }
  const noInstall = { configState: { status: 'configured', config: { ...f.options.configState.config, installRoot: undefined } } };
  const unverified = value(await f.upload({ assetPath: 'unverified.png' }, noInstall));
  assert.equal(unverified.errorCode, 'INSTALL_ROOT_UNCONFIGURED');
  assert.equal(unverified.details.appliedState, 'not_applied');
  assert.equal(unverified.retryable, false);
  await assert.rejects(fs.lstat(path.join(f.first, 'game', 'background', 'unverified.png')), { code: 'ENOENT' });
  const nested = path.join(f.install, 'data', 'games', 'inside');
  await put(path.join(nested, 'game', 'config.txt'), 'Game_name:Inside;\n');
  const insideConfig = { ...f.options.configState.config, projectRoots: [{ id: 'inside', kind: 'project', path: nested }] };
  const inside = value(await uploadAsset(uploadAssetInputSchema.parse({ projectId: 'inside', category: 'background',
    assetPath: 'allowed.png', source: { type: 'inline_text', text: 'x' } }),
  { configState: { status: 'configured', config: insideConfig } }));
  assert.equal(inside.appliedState, 'applied');
  const protectedDir = path.join(f.install, 'data', 'derivative-engines', 'MyGO');
  await put(path.join(protectedDir, 'game', 'config.txt'), 'Game_name:Protected;\n');
  const protectedConfig = { ...f.options.configState.config, projectRoots: [{ id: 'prot', kind: 'project', path: protectedDir }] };
  const blocked = value(await uploadAsset(uploadAssetInputSchema.parse({ projectId: 'prot', category: 'background',
    assetPath: 'blocked.png', source: { type: 'inline_text', text: 'x' } }),
  { configState: { status: 'configured', config: protectedConfig } }));
  assert.equal(blocked.errorCode, 'ASSET_NOT_WRITABLE');
  await assert.rejects(fs.lstat(path.join(protectedDir, 'game', 'background', 'blocked.png')), { code: 'ENOENT' });
  const serviceId = randomUUID().replaceAll('-', ''), discovery = path.join(f.install, 'public', 'assets', 'video-export-service.json');
  await put(discovery, JSON.stringify({ baseUrl: 'http://127.0.0.1:49202', token: 'b'.repeat(32), pid: process.pid, serviceId, version: 'test' }));
  const active = value(await f.upload({ assetPath: 'blocked.png' }, { localHttp: { fetchImpl: async () => new Response(JSON.stringify({
    ok: true, app: 'webgal-video-exporter', pid: process.pid, serviceId, version: 'test' }), { status: 200 }) } }));
  assert.equal(active.errorCode, 'EDITOR_SERVICE_ACTIVE');
  await assert.rejects(fs.lstat(path.join(f.first, 'game', 'background', 'blocked.png')), { code: 'ENOENT' });
});

test('streamed exclusive copy cleans failed writes, reports partial cleanup, and detects readback mismatch', async (t) => {
  const f = await fixture(t);
  const source = { type: 'shared_asset', rootId: 'assets', relativePath: 'background/bg.png' };
  const failed = { ...fileOps, open: async (file, flags) => {
    const handle = await fs.open(file, flags);
    if (flags === 'wx') return { write: async () => { throw fault(); }, sync: () => handle.sync(), close: () => handle.close() };
    return handle;
  } };
  const noWrite = value(await f.upload({ assetPath: 'new/deep/failed.png', source }, { fsOps: failed }));
  assert.deepEqual([noWrite.errorCode, noWrite.details.appliedState, noWrite.retryable], ['WRITE_FAILED', 'not_applied', true]);
  await assert.rejects(fs.lstat(path.join(f.first, 'game', 'background', 'new')), { code: 'ENOENT' });
  const partial = value(await f.upload({ assetPath: 'new/deep/partial.png', source }, { fsOps: { ...failed,
    rm: async (file, options) => { if (String(file).endsWith('partial.png')) throw fault(); return fs.rm(file, options); } } }));
  assert.deepEqual([partial.errorCode, partial.details.appliedState, partial.retryable], ['WRITE_FAILED', 'partially_applied', false]);
  const mismatch = value(await f.upload({ assetPath: 'mismatch.png', source }, { fsOps: { ...fileOps,
    open: async (file, flags) => {
      const handle = await fs.open(file, flags);
      if (flags !== 'r' || !String(file).endsWith('mismatch.png')) return handle;
      let read = false;
      return { read: async (buffer) => { if (read) return { bytesRead: 0, buffer }; read = true; buffer.write('bad'); return { bytesRead: 3, buffer }; },
        close: () => handle.close() };
    } } }));
  assert.deepEqual([mismatch.errorCode, mismatch.details.appliedState, mismatch.retryable],
    ['POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false]);
  assert.equal(typeof mismatch.details.observedSha256, 'string');
  const inlineMismatch = value(await f.upload({ assetPath: 'inline-mismatch.png' }, { fsOps: { ...fileOps,
    readFile: async (file) => String(file).endsWith('inline-mismatch.png') ? Buffer.from('bad') : fs.readFile(file) } }));
  assert.deepEqual([inlineMismatch.errorCode, inlineMismatch.details.appliedState, inlineMismatch.retryable],
    ['POST_WRITE_VERIFY_FAILED', 'unknown_needs_recheck', false]);
});
