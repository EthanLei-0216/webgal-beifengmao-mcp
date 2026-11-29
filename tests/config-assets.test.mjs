import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { listAssets, listAssetsInputSchema, readConfig } from '../dist/tools/config-assets.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(repoRoot, 'dist', 'index.js');

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-config-assets-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw);
  const collection = path.join(base, 'projects');
  const project = path.join(collection, 'story');
  const game = path.join(project, 'game');
  const figure = path.join(game, 'figure');
  const outside = path.join(base, 'outside');
  await Promise.all([path.join(game, 'scene'), path.join(figure, '新', 'sub'), outside].map((dir) => mkdir(dir, { recursive: true })));
  const configPath = path.join(base, 'local.json');
  const configFile = path.join(game, 'config.txt');
  await writeFile(configFile, 'Game_name:Story;\n');
  await writeFile(configPath, JSON.stringify({ projectRoots: [{ id: 'projects', path: collection, kind: 'collection' }] }));
  await writeFile(path.join(figure, 'hero.PNG'), 'png');
  await writeFile(path.join(figure, '新', 'a.webp'), 'webp');
  await writeFile(path.join(figure, '新', 'sub', 'b.png'), 'png2');
  await writeFile(path.join(figure, '新', '.secret'), 'hidden');
  await mkdir(path.join(figure, '.cache'));
  await writeFile(path.join(figure, '.cache', 'x.png'), 'hidden');
  await writeFile(path.join(outside, 'escape.png'), 'outside');
  return { base, project, game, figure, outside, configFile, configPath, projectId: 'projects/story' };
}

async function connected(configPath) {
  const client = new Client({ name: 'config-assets-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: repoRoot,
    env: { ...process.env, WEBGAL_MCP_CONFIG: configPath } });
  await client.connect(transport);
  return client;
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const value = JSON.parse(result.content[0].text);
  if (!result.isError) assert.deepEqual(value, result.structuredContent);
  return { result, value };
}

test('tools/list exposes both read-only contracts and stdio returns matching structured JSON', { timeout: 15_000 }, async (t) => {
  const { base, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    const listed = await client.listTools();
    for (const name of ['read_config', 'list_assets']) {
      const tool = listed.tools.find((item) => item.name === name);
      assert.ok(tool);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
    }
    const config = await call(client, 'read_config', { projectId });
    const assets = await call(client, 'list_assets', { projectId, category: 'figure' });
    assert.equal(config.value.values.Game_name, 'Story');
    assert.equal(assets.value.total, 2);
    assert.equal(assets.value.recursive, false);
    assert.ok(!JSON.stringify({ config: config.value, assets: assets.value }).includes(base));
  } finally { await client.close(); }
});

test('read_config parses BOM, CRLF, Chinese, empty values, comments, duplicate keys, and unknown lines', { timeout: 15_000 }, async (t) => {
  const { configFile, configPath, projectId } = await fixture(t);
  const source = '\uFEFF; heading\r\nGame_name: 北风猫; inline comment\r\nTitle_img:;\r\nStage_Width: 2560;\r\nGame_name: 新标题; more\r\nnot a setting\r\n  \r\n';
  const raw = Buffer.from(source, 'utf8');
  await writeFile(configFile, raw);
  const client = await connected(configPath);
  try {
    const full = (await call(client, 'read_config', { projectId })).value;
    assert.equal(full.projectRelativePath, 'game/config.txt');
    assert.equal(full.sha256, createHash('sha256').update(raw).digest('hex'));
    assert.equal(full.sizeBytes, raw.length);
    assert.equal(full.hasBom, true);
    assert.equal(full.lineEnding, 'crlf');
    assert.equal(full.totalLines, 7);
    assert.equal(full.commentLineCount, 1);
    assert.equal(full.rawText, source);
    assert.deepEqual(full.entries, [
      { line: 2, key: 'Game_name', value: '北风猫' },
      { line: 3, key: 'Title_img', value: '' },
      { line: 4, key: 'Stage_Width', value: '2560' },
      { line: 5, key: 'Game_name', value: '新标题' },
    ]);
    assert.deepEqual(full.values, { Game_name: '新标题', Title_img: '', Stage_Width: '2560' });
    assert.deepEqual(full.unparsedLines, [{ line: 6, text: 'not a setting' }]);
    assert.equal(full.warnings.length, 2);
    const noRaw = (await call(client, 'read_config', { projectId, includeRaw: false })).value;
    assert.equal(Object.hasOwn(noRaw, 'rawText'), false);
  } finally { await client.close(); }
});

test('read_config reports missing and oversized files', { timeout: 15_000 }, async (t) => {
  const { configFile, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    await rm(configFile);
    const missing = await call(client, 'read_config', { projectId });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.value.errorCode, 'CONFIG_NOT_FOUND');
    await writeFile(configFile, Buffer.alloc(1024 * 1024 + 1));
    const large = await call(client, 'read_config', { projectId });
    assert.equal(large.result.isError, true);
    assert.equal(large.value.errorCode, 'FILE_TOO_LARGE');
  } finally { await client.close(); }
});

test('list_assets browses levels, filters recursive paths, and paginates deterministically', { timeout: 15_000 }, async (t) => {
  const { configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    const root = (await call(client, 'list_assets', { projectId, category: 'figure' })).value;
    assert.deepEqual(root.entries.map((item) => [item.kind, item.assetPath]), [
      ['directory', '新'], ['file', 'hero.PNG'],
    ]);
    for (const prefix of ['新', '新/', './新']) {
      const level = (await call(client, 'list_assets', { projectId, category: 'figure', prefix })).value;
      assert.equal(level.prefix, '新');
      assert.deepEqual(level.entries.map((item) => item.assetPath), ['新/sub', '新/a.webp']);
    }
    const recursive = (await call(client, 'list_assets', { projectId, category: 'figure', recursive: true })).value;
    assert.deepEqual(recursive.entries.map((item) => item.assetPath), ['新', '新/sub', 'hero.PNG', '新/a.webp', '新/sub/b.png']);
    assert.ok(recursive.entries.every((item) => !item.assetPath.includes('.cache') && !item.assetPath.includes('.secret')));
    assert.equal(recursive.entries.find((item) => item.assetPath === 'hero.PNG').extension, '.png');
    assert.ok(recursive.entries.every((item) => !Number.isNaN(Date.parse(item.modifiedAt))));
    const queried = (await call(client, 'list_assets', { projectId, category: 'figure', recursive: true, query: 'SUB' })).value;
    assert.deepEqual(queried.entries.map((item) => item.assetPath), ['新/sub', '新/sub/b.png']);
    const filtered = (await call(client, 'list_assets', { projectId, category: 'figure', recursive: true, extensions: ['PNG'] })).value;
    assert.deepEqual(filtered.entries.map((item) => item.assetPath), ['hero.PNG', '新/sub/b.png']);
    const page = (await call(client, 'list_assets', { projectId, category: 'figure', recursive: true, offset: 1, limit: 2 })).value;
    assert.equal(page.total, 5);
    assert.equal(page.directoryCount, 2);
    assert.equal(page.fileCount, 3);
    assert.equal(page.truncated, true);
    assert.equal(page.scanTruncated, false);
    assert.equal(page.nextOffset, 3);
    assert.deepEqual(page.entries.map((item) => item.assetPath), ['新/sub', 'hero.PNG']);
  } finally { await client.close(); }
});

test('list_assets rejects escaping and cyclic junctions and handles absent categories', { timeout: 15_000 }, async (t) => {
  const { base, figure, outside, configPath, projectId } = await fixture(t);
  await symlink(outside, path.join(figure, 'escape'), 'junction');
  await symlink(path.join(figure, '新', 'sub'), path.join(figure, '新', 'sub', 'loop'), 'junction');
  const client = await connected(configPath);
  try {
    const recursive = (await call(client, 'list_assets', { projectId, category: 'figure', recursive: true })).value;
    assert.ok(!recursive.entries.some((item) => item.assetPath.includes('escape') || item.assetPath.includes('loop')));
    assert.equal(recursive.total, 5);
    assert.ok(!JSON.stringify(recursive).includes(base));
    const empty = await call(client, 'list_assets', { projectId, category: 'vocal' });
    assert.equal(empty.result.isError, undefined);
    assert.equal(empty.value.total, 0);
    assert.ok(empty.value.warnings.some((warning) => warning.includes('game/vocal')));
    const missing = await call(client, 'list_assets', { projectId, category: 'vocal', prefix: 'sub' });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.value.errorCode, 'ASSET_DIR_NOT_FOUND');
  } finally { await client.close(); }
});

test('recursive scan limit returns partial success with an explicit warning', async (t) => {
  const { configPath, projectId } = await fixture(t);
  const input = listAssetsInputSchema.parse({ projectId, category: 'figure', recursive: true });
  const result = await listAssets(input, { configPath, maxScanEntries: 2 });
  const value = JSON.parse(result.content[0].text);
  assert.equal(result.isError, undefined);
  assert.equal(value.scanTruncated, true);
  assert.equal(value.truncated, true);
  assert.ok(value.warnings.some((warning) => warning.includes('recursive: false') && warning.includes('prefix')));
});

test('recursive depth limit skips deep descendants without aborting sibling directories', async (t) => {
  const { figure, configPath, projectId } = await fixture(t);
  await mkdir(path.join(figure, '00_deep', 'lvl1', 'lvl2'), { recursive: true });
  await mkdir(path.join(figure, 'zz_shallow'), { recursive: true });
  await writeFile(path.join(figure, '00_deep', 'lvl1', 'lvl2', 'too-deep.png'), 'deep');
  await writeFile(path.join(figure, '00_deep', 'z_after_deep.png'), 'sibling');
  await writeFile(path.join(figure, 'zz_shallow', 'keep-later.png'), 'shallow');
  const input = listAssetsInputSchema.parse({ projectId, category: 'figure', recursive: true });
  const result = await listAssets(input, { configPath, maxScanDepth: 1 });
  const value = JSON.parse(result.content[0].text);
  const paths = value.entries.map((item) => item.assetPath);
  assert.equal(result.isError, undefined);
  assert.equal(value.scanTruncated, true);
  assert.equal(value.truncated, true);
  assert.ok(paths.includes('00_deep/lvl1'));
  assert.ok(paths.includes('00_deep/z_after_deep.png'));
  assert.ok(paths.includes('zz_shallow/keep-later.png'));
  assert.ok(paths.includes('hero.PNG'));
  assert.ok(!paths.some((item) => item.includes('too-deep.png') || item.includes('新/sub/b.png')));
});

test('invalid arguments, unsafe paths, project IDs, and absent local configuration return errors', { timeout: 15_000 }, async (t) => {
  const { base, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    for (const [name, args, code] of [
      ['list_assets', { projectId, category: 'figure', prefix: '../outside' }, 'ASSET_DIR_NOT_FOUND'],
      ['list_assets', { projectId, category: 'figure', prefix: path.join(base, 'outside') }, 'ASSET_DIR_NOT_FOUND'],
      ['list_assets', { projectId, category: 'figure', prefix: '.cache' }, 'ASSET_DIR_NOT_FOUND'],
      ['list_assets', { projectId: 'projects/../story', category: 'figure' }, 'INVALID_PROJECT_ID'],
      ['read_config', { projectId: 'unknown/story' }, 'PROJECT_NOT_FOUND'],
    ]) {
      const { result, value } = await call(client, name, args);
      assert.equal(result.isError, true);
      assert.equal(value.errorCode, code);
      assert.ok(!JSON.stringify(value).includes(base));
    }
    for (const [name, args] of [
      ['list_assets', { projectId, category: 'scene' }],
      ['list_assets', { projectId, category: 'figure', extra: 1 }],
      ['read_config', { projectId, extra: 1 }],
    ]) assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  } finally { await client.close(); }
  const emptyRepo = path.join(base, 'empty-repo');
  await mkdir(emptyRepo);
  const options = { repoRoot: emptyRepo, env: {} };
  const config = await readConfig({ projectId, includeRaw: true }, options);
  const assets = await listAssets(listAssetsInputSchema.parse({ projectId, category: 'figure' }), options);
  assert.equal(JSON.parse(config.content[0].text).errorCode, 'UNCONFIGURED');
  assert.equal(JSON.parse(assets.content[0].text).errorCode, 'UNCONFIGURED');
});
