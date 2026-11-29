import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { inspectModel, inspectModelInputSchema } from '../dist/tools/model-inspection.js';
import { listSharedLibraries, resolveSharedAsset, resolveSharedAssetInputSchema } from '../dist/tools/shared-assets.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-model-shared-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), figure = path.join(project, 'game', 'figure');
  const shared = path.join(base, 'shared'), install = path.join(base, 'install');
  await Promise.all([figure, shared, path.join(install, 'WebVideoData', 'user-data')].map((d) => mkdir(d, { recursive: true })));
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Test;');
  const state = { status: 'configured', config: { projectRoots: [{ id: 'project', kind: 'project', path: project }], sharedAssetRoots: [{ id: 'shared', libraryId: 'lib', path: shared }], installRoot: install, exportRoots: [] } };
  await writeFile(path.join(install, 'WebVideoData', 'user-data', 'shared-assets.json'), JSON.stringify({ libraries: [
    { id: 'lib', name: 'Known', kind: 'figure', root: path.join(base, 'secret') }, { id: 'other', name: 'Unbound', root: path.join(base, 'secret') },
  ] }));
  const configPath = path.join(base, 'local.json');
  await writeFile(configPath, JSON.stringify(state.config));
  return { base, project, figure, shared, install, state, configPath };
}
const value = (r) => JSON.parse(r.content[0].text);
async function client(configPath) {
  const c = new Client({ name: 'stage25-test', version: '1.0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')], cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: configPath } }));
  return c;
}
test('stdio lists four read-only schemas and returns matching structured JSON without paths', async (t) => {
  const f = await fixture(t), c = await client(f.configPath);
  try {
    const listed = await c.listTools();
    assert.equal(listed.tools.length, 12);
    for (const name of ['list_shared_libraries', 'resolve_shared_asset', 'inspect_model', 'read_local_presets']) {
      const tool = listed.tools.find((x) => x.name === name);
      assert.ok(tool);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
    }
    const result = await c.callTool({ name: 'list_shared_libraries', arguments: {} });
    assert.deepEqual(value(result), result.structuredContent);
    assert.equal(value(result).unauthorizedRegistryLibraries[0].authorized, false);
    assert.ok(!JSON.stringify(result).includes(f.base));
    const error = await c.callTool({ name: 'resolve_shared_asset', arguments: { reference: '__shared/other/x.png' } });
    assert.equal(value(error).errorCode, 'SHARED_LIBRARY_UNAUTHORIZED');
    assert.ok(!JSON.stringify(error).includes(f.base));
  } finally { await c.close(); }
});
test('shared assets prefer project copies and reject unauthorized, HTTP and traversal', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  await writeFile(path.join(f.shared, 'asset.png'), 'shared');
  const materialized = path.join(f.figure, '__shared', 'lib');
  await mkdir(materialized, { recursive: true });
  await writeFile(path.join(materialized, 'asset.png'), 'project');
  const input = (reference, extras = {}) => resolveSharedAssetInputSchema.parse({ reference, ...extras });
  assert.equal(value(await resolveSharedAsset(input('__shared/lib/asset.png', { projectId: 'project', category: 'figure' }), options)).source, 'project_materialized_shared');
  assert.equal(value(await resolveSharedAsset(input('__shared/lib/asset.png'), options)).source, 'shared_library');
  assert.equal(value(await resolveSharedAsset(input('__shared/lib/missing.png'), options)).exists, false);
  await mkdir(path.join(f.shared, 'MyGO_v3.2.1'));
  const sharedDir = value(await resolveSharedAsset(input('__shared/lib/MyGO_v3.2.1'), options));
  assert.equal(sharedDir.kind, 'directory');
  assert.equal(Object.hasOwn(sharedDir, 'extension'), false);
  for (const [ref, code] of [['__shared/other/x', 'SHARED_LIBRARY_UNAUTHORIZED'], ['http://127.0.0.1:2289/webvideo-shared/x', 'OFFLINE_HTTP_REFERENCE'], ['https://example.com/x', 'EXTERNAL_REFERENCE_UNSUPPORTED'], ['__shared/lib/../secret', 'INVALID_SHARED_REFERENCE']]) {
    assert.equal(value(await resolveSharedAsset(input(ref), options)).errorCode, code);
  }
  const outside = path.join(f.base, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'x'), 'x');
  try { await symlink(outside, path.join(f.shared, 'escape'), 'junction');
    assert.equal(value(await resolveSharedAsset(input('__shared/lib/escape/x'), options)).errorCode, 'ASSET_PATH_UNSAFE');
  } catch (error) { if (error.code !== 'EPERM') throw error; }
  assert.ok(!JSON.stringify(value(await listSharedLibraries({}, options))).includes(f.base));
});
test('Cubism 3 and 2 parse valid cross-directory dependencies, filtering and missing files', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  const modern = path.join(f.figure, '新', 'hero');
  await mkdir(modern, { recursive: true }); await mkdir(path.join(f.figure, '.compat'));
  await writeFile(path.join(modern, 'hero.moc3'), 'moc');
  await writeFile(path.join(f.figure, '.compat', 'run.motion3.json'), '{}');
  await writeFile(path.join(f.figure, '.compat', 'smile.exp3.json'), '{}');
  await writeFile(path.join(modern, 'hero.model3.json'), JSON.stringify({ Name: 'Hero', Version: 3, BeifengFigureLibrary: { character: 'hero', borrowedMotionCount: 1 }, FileReferences: {
    Moc: 'hero.moc3', Textures: ['missing.png'], Motions: { Run: [{ File: '../../.compat/run.motion3.json' }], '借用/Other': [{ File: '../../.compat/run.motion3.json' }] },
    Expressions: [{ Name: 'Smile', File: '../../.compat/smile.exp3.json' }, { Name: '借用/Other', File: '../../.compat/smile.exp3.json' }],
  } }));
  const input = (modelPath, extra = {}) => inspectModelInputSchema.parse({ projectId: 'project', modelPath, ...extra });
  const first = value(await inspectModel(input('新/hero/hero.model3.json'), options));
  assert.equal(first.format, 'live2d_cubism3'); assert.equal(first.motionSummary.borrowedCount, 1); assert.equal(first.motions.length, 1);
  assert.equal(first.dependencySummary.checkScope, 'core_and_returned_page');
  assert.equal(first.dependencySummary.uncheckedCount, first.dependencySummary.totalUniqueReferences - first.dependencySummary.checkedCount);
  assert.equal(first.dependencySummary.missingCount, 1);
  assert.equal(first.beifengMetadata.character, 'hero');
  const second = value(await inspectModel(input('新/hero/hero.model3.json', { includeBorrowed: true, motionQuery: '借用', expressionQuery: '借用', limit: 1 }), options));
  assert.equal(second.motions[0].borrowed, true); assert.equal(second.expressions[0].borrowed, true);
  const old = path.join(f.figure, '旧'); await mkdir(old); await mkdir(path.join(f.figure, '.mtn_exp'));
  await mkdir(path.join(old, '.chara')); await writeFile(path.join(old, '.chara', 'model.moc'), 'moc'); await writeFile(path.join(f.figure, '.mtn_exp', 'idle.mtn'), 'mtn');
  await writeFile(path.join(old, 'model.json'), JSON.stringify({ model: '.chara/model.moc', textures: [], motions: { idle: [{ file: '../.mtn_exp/idle.mtn' }] } }));
  assert.equal(value(await inspectModel(input('旧/model.json'), options)).format, 'live2d_cubism2');
});
test('aggregate cycle and limits, unsafe borrowed dependency, large and malformed models', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  const input = (modelPath) => inspectModelInputSchema.parse({ projectId: 'project', modelPath });
  const write = (name, data) => writeFile(path.join(f.figure, name), data);
  await write('a.wmdl', JSON.stringify({ modelRelativePath: 'b.wmdl' }));
  await write('b.wmdl', JSON.stringify({ modelRelativePath: 'a.wmdl' }));
  assert.equal(value(await inspectModel(input('a.wmdl'), options)).errorCode, 'MODEL_REFERENCE_CYCLE');
  assert.equal(value(await inspectModel(input('a.wmdl'), { ...options, maxDepth: 0 })).errorCode, 'MODEL_REFERENCE_LIMIT_EXCEEDED');
  assert.equal(value(await inspectModel(input('missing.model3.json'), options)).errorCode, 'MODEL_NOT_FOUND');
  assert.equal(value(await inspectModel(input('../outside.json'), options)).errorCode, 'MODEL_PATH_UNSAFE');
  await write('one.jsonl', '\uFEFF' + JSON.stringify({ motions: { idle: [] }, path: '../../../../ignored.json' }) + '\n'
    + JSON.stringify({ path: 'game/figure/旧/model.json' }) + '\n'
    + JSON.stringify({ path: 'game/figure/旧/missing.model3.json' }) + '\n');
  await mkdir(path.join(f.figure, '旧')); await writeFile(path.join(f.figure, '旧', 'model.json'), JSON.stringify({ model: 'missing.moc' }));
  const aggregate = value(await inspectModel(input('one.jsonl'), options));
  assert.equal(aggregate.format, 'mygo_aggregate');
  assert.ok(aggregate.dependencySummary.missingSample.includes('game/figure/旧/missing.model3.json'));
  await write('bad.model3.json', JSON.stringify({ FileReferences: { Motions: { '借用/evil': [{ File: '../../../../outside.txt' }] } } }));
  assert.equal(value(await inspectModel(input('bad.model3.json'), options)).errorCode, 'MODEL_DEPENDENCY_UNSAFE');
  await write('huge.json', ' '.repeat(8 * 1024 * 1024 + 1));
  assert.equal(value(await inspectModel(input('huge.json'), options)).errorCode, 'FILE_TOO_LARGE');
  await write('broken.json', '{');
  assert.equal(value(await inspectModel(input('broken.json'), options)).errorCode, 'INVALID_MODEL_FILE');
});

test('shared model roots, external dependencies, node limits and unsafe junctions', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  await mkdir(path.join(f.shared, 'models', 'hero'), { recursive: true });
  await mkdir(path.join(f.shared, '.compat'));
  await writeFile(path.join(f.shared, '.compat', 'idle.motion3.json'), '{}');
  await writeFile(path.join(f.shared, 'models', 'hero', 'hero.model3.json'), JSON.stringify({ FileReferences: {
    Moc: 'https://example.com/hero.moc3', Textures: [], Motions: { Idle: [{ File: '../../.compat/idle.motion3.json' }] },
  } }));
  const input = (modelPath) => inspectModelInputSchema.parse({ projectId: 'project', modelPath });
  const shared = value(await inspectModel(input('__shared/lib/models/hero/hero.model3.json'), options));
  assert.equal(shared.source, 'shared_library'); assert.equal(shared.dependencySummary.externalCount, 1);
  assert.equal(shared.dependencySummary.existingCount, 1);
  const materialized = path.join(f.figure, '__shared', 'lib', 'models', 'hero');
  await mkdir(materialized, { recursive: true });
  await writeFile(path.join(materialized, 'hero.model3.json'), JSON.stringify({ FileReferences: { Textures: [] } }));
  assert.equal(value(await inspectModel(input('__shared/lib/models/hero/hero.model3.json'), options)).source, 'project_materialized_shared');
  assert.equal(value(await inspectModel(input('__shared/other/hero.model3.json'), options)).errorCode, 'SHARED_LIBRARY_UNAUTHORIZED');
  assert.equal(value(await inspectModel(input('http://localhost:2289/webvideo-shared/x'), options)).errorCode, 'OFFLINE_HTTP_REFERENCE');
  await writeFile(path.join(f.figure, 'leaf.json'), JSON.stringify({ model: 'missing.moc' }));
  await writeFile(path.join(f.figure, 'root.wmdl'), JSON.stringify({ modelRelativePath: 'leaf.json' }));
  assert.equal(value(await inspectModel(input('root.wmdl'), options)).format, 'mygo_aggregate');
  assert.equal(value(await inspectModel(input('root.wmdl'), { ...options, maxNodes: 1 })).errorCode, 'MODEL_REFERENCE_LIMIT_EXCEEDED');
  const outside = path.join(f.base, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'x.moc3'), 'x');
  try {
    await symlink(outside, path.join(f.figure, 'escape'), 'junction');
    await writeFile(path.join(f.figure, 'unsafe.model3.json'), JSON.stringify({ FileReferences: { Moc: 'escape/x.moc3' } }));
    assert.equal(value(await inspectModel(input('unsafe.model3.json'), options)).errorCode, 'MODEL_DEPENDENCY_UNSAFE');
  } catch (error) { if (error.code !== 'EPERM') throw error; }
});

test('unconfigured lookup uses an isolated empty repository', async (t) => {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-empty-repo-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const emptyRepo = await realpath(raw);
  assert.equal(value(await listSharedLibraries({}, { repoRoot: emptyRepo, env: {} })).errorCode, 'UNCONFIGURED');
});
