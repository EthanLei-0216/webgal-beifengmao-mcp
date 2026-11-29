import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { listScenes, readScene } from '../dist/tools/scene-reading.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(repoRoot, 'dist', 'index.js');

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-scenes-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw);
  const collection = path.join(base, 'projects');
  const project = path.join(collection, 'story');
  const sceneDir = path.join(project, 'game', 'scene');
  const noScenes = path.join(collection, 'no-scenes', 'game');
  const outside = path.join(base, 'outside');
  await Promise.all([sceneDir, noScenes, outside].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Story;\n');
  await writeFile(path.join(noScenes, 'config.txt'), 'Game_name:No scenes;\n');
  await writeFile(path.join(sceneDir, 'start.txt'), '你好\r\n世界\r\n');
  await mkdir(path.join(sceneDir, 'chapter1'));
  await writeFile(path.join(sceneDir, 'chapter1', 'act2.txt'), 'second');
  await writeFile(path.join(sceneDir, 'chapter1', 'act1.TXT'), 'first');
  await writeFile(path.join(sceneDir, 'note.json'), '{}');
  await mkdir(path.join(sceneDir, '.draft'));
  await writeFile(path.join(sceneDir, '.draft', 'hidden.txt'), 'hidden');
  await writeFile(path.join(outside, 'escape.txt'), 'outside');
  await symlink(outside, path.join(sceneDir, 'escape'), 'junction');
  const configPath = path.join(base, 'local.json');
  await writeFile(configPath, JSON.stringify({ projectRoots: [{ id: 'projects', path: collection, kind: 'collection' }] }));
  return { base, sceneDir, configPath, projectId: 'projects/story' };
}

async function connected(configPath) {
  const client = new Client({ name: 'scene-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: repoRoot,
    env: { ...process.env, WEBGAL_MCP_CONFIG: configPath } });
  await client.connect(transport);
  return client;
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = JSON.parse(result.content[0].text);
  if (!result.isError) assert.deepEqual(text, result.structuredContent);
  return { result, value: text };
}

test('tools/list and real stdio expose scene contracts and complete discovery-to-read chain', { timeout: 15_000 }, async (t) => {
  const { base, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    const listed = await client.listTools();
    for (const name of ['list_scenes', 'read_scene']) {
      const tool = listed.tools.find((item) => item.name === name);
      assert.ok(tool);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
    }
    const projects = await call(client, 'list_projects', {});
    assert.ok(projects.value.projects.some((item) => item.projectId === projectId));
    const scenes = await call(client, 'list_scenes', { projectId });
    assert.equal(scenes.value.total, 3);
    const read = await call(client, 'read_scene', { projectId, scenePath: 'start.txt' });
    assert.equal(read.value.text, '你好\r\n世界\r\n');
    assert.ok(!JSON.stringify({ projects: projects.value, scenes: scenes.value, read: read.value }).includes(base));
  } finally { await client.close(); }
});

test('list_scenes sorts POSIX paths, filters, paginates, and skips hidden or escaping entries', { timeout: 15_000 }, async (t) => {
  const { base, sceneDir, configPath, projectId } = await fixture(t);
  // Interior directory cycle junction must terminate cleanly without infinite recursion or duplicates.
  await symlink(path.join(sceneDir, 'chapter1'), path.join(sceneDir, 'chapter1', 'loop'), 'junction');
  const client = await connected(configPath);
  try {
    const all = (await call(client, 'list_scenes', { projectId })).value;
    assert.deepEqual(all.scenes.map((scene) => scene.scenePath), ['chapter1/act1.TXT', 'chapter1/act2.txt', 'start.txt']);
    assert.deepEqual(all.scenes.map((scene) => scene.isEntryCandidate), [false, false, true]);
    assert.equal(all.scenes[0].projectRelativePath, 'game/scene/chapter1/act1.TXT');
    assert.ok(all.scenes.every((scene) => Number.isInteger(scene.sizeBytes) && !Number.isNaN(Date.parse(scene.modifiedAt))));
    const page = (await call(client, 'list_scenes', { projectId, offset: 1, limit: 1 })).value;
    assert.equal(page.total, 3);
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, 2);
    assert.deepEqual(page.scenes.map((scene) => scene.scenePath), ['chapter1/act2.txt']);
    for (const prefixInput of ['chapter1', 'chapter1/', './chapter1']) {
      const prefix = (await call(client, 'list_scenes', { projectId, prefix: prefixInput })).value;
      assert.equal(prefix.total, 2, prefixInput);
      assert.deepEqual(prefix.scenes.map((scene) => scene.scenePath), ['chapter1/act1.TXT', 'chapter1/act2.txt']);
    }
    assert.ok(!JSON.stringify(all).includes(base));
  } finally { await client.close(); }
});

test('missing scene directory returns an empty warning or a prefix error', { timeout: 15_000 }, async (t) => {
  const { configPath } = await fixture(t);
  const client = await connected(configPath);
  try {
    const empty = await call(client, 'list_scenes', { projectId: 'projects/no-scenes' });
    assert.equal(empty.value.total, 0);
    assert.deepEqual(empty.value.scenes, []);
    assert.ok(empty.value.warnings.some((warning) => warning.includes('game/scene')));
    const missing = await call(client, 'list_scenes', { projectId: 'projects/no-scenes', prefix: 'chapter1' });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.value.errorCode, 'SCENE_NOT_FOUND');
  } finally { await client.close(); }
});

test('read_scene preserves raw-byte SHA-256, strips BOM, and detects all line endings', { timeout: 15_000 }, async (t) => {
  const { sceneDir, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文\r\n第二行', 'utf8')]);
    await writeFile(path.join(sceneDir, 'bom.txt'), bom);
    const read = (await call(client, 'read_scene', { projectId, scenePath: 'bom.txt' })).value;
    assert.equal(read.hasBom, true);
    assert.equal(read.text, '中文\r\n第二行');
    assert.equal(read.sha256, createHash('sha256').update(bom).digest('hex'));
    assert.equal(read.sizeBytes, bom.length);
    assert.equal(read.lineEnding, 'crlf');
    assert.equal(read.totalLines, 2);
    for (const [name, content, expected] of [
      ['lf.txt', 'a\nb', 'lf'], ['mixed.txt', 'a\r\nb\nc', 'mixed'], ['none.txt', 'a', 'none'],
    ]) {
      await writeFile(path.join(sceneDir, name), content);
      const value = (await call(client, 'read_scene', { projectId, scenePath: name })).value;
      assert.equal(value.lineEnding, expected);
      assert.equal(value.hasBom, false);
    }
  } finally { await client.close(); }
});

test('read_scene continues by 1-based lines, handles byte limits and empty/out-of-range files', { timeout: 15_000 }, async (t) => {
  const { sceneDir, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    const original = '第一行\n第二行\n第三行';
    await writeFile(path.join(sceneDir, 'pages.txt'), original);
    const first = (await call(client, 'read_scene', { projectId, scenePath: 'pages.txt', maxLines: 1 })).value;
    assert.equal(first.startLine, 1);
    assert.equal(first.endLine, 1);
    assert.equal(first.nextStartLine, 2);
    assert.equal(first.truncated, true);
    assert.equal(first.hasMore, true);
    assert.equal(first.canUseAsFullWriteBaseline, false);
    const second = (await call(client, 'read_scene', { projectId, scenePath: 'pages.txt', startLine: first.nextStartLine, maxLines: 1 })).value;
    const third = (await call(client, 'read_scene', { projectId, scenePath: 'pages.txt', startLine: second.nextStartLine, maxLines: 1 })).value;
    assert.equal(first.text + second.text + third.text, original);
    assert.equal(third.truncated, true);
    assert.equal(third.hasMore, false);
    assert.equal(third.nextStartLine, undefined);
    const full = (await call(client, 'read_scene', { projectId, scenePath: 'pages.txt' })).value;
    assert.equal(full.text, original);
    assert.equal(full.truncated, false);
    assert.equal(full.hasMore, false);
    assert.equal(full.canUseAsFullWriteBaseline, true);
    const out = (await call(client, 'read_scene', { projectId, scenePath: 'pages.txt', startLine: 9 })).value;
    assert.equal(out.returnedLines, 0);
    assert.equal(out.endLine, 0);
    assert.equal(out.text, '');
    assert.equal(out.truncated, true);
    assert.equal(out.hasMore, false);
    await writeFile(path.join(sceneDir, 'empty.txt'), '');
    const empty = (await call(client, 'read_scene', { projectId, scenePath: 'empty.txt' })).value;
    assert.equal(empty.totalLines, 0);
    assert.equal(empty.endLine, 0);
    assert.equal(empty.returnedLines, 0);
    assert.equal(empty.text, '');
    assert.equal(empty.truncated, false);
    assert.equal(empty.hasMore, false);
    await writeFile(path.join(sceneDir, 'long.txt'), '界'.repeat(600) + '\nnext');
    const partial = (await call(client, 'read_scene', { projectId, scenePath: 'long.txt', maxBytes: 1024 })).value;
    assert.equal(Buffer.byteLength(partial.text, 'utf8') <= 1024, true);
    assert.equal(partial.text, '界'.repeat(341));
    assert.equal(partial.truncated, true);
    assert.equal(partial.hasMore, true);
    assert.equal(partial.canUseAsFullWriteBaseline, false);
    assert.equal(partial.nextStartLine, undefined);
    await writeFile(path.join(sceneDir, 'bytes.txt'), 'a'.repeat(900) + '\n' + 'b'.repeat(900));
    const bounded = (await call(client, 'read_scene', { projectId, scenePath: 'bytes.txt', maxBytes: 1024 })).value;
    assert.equal(bounded.endLine, 1);
    assert.equal(bounded.nextStartLine, 2);
    assert.equal(bounded.text, 'a'.repeat(900) + '\n');
  } finally { await client.close(); }
});

test('scene tools reject unsafe paths, unknown projects, oversized files, and invalid arguments', { timeout: 15_000 }, async (t) => {
  const { base, sceneDir, configPath, projectId } = await fixture(t);
  const client = await connected(configPath);
  try {
    for (const [name, args, code] of [
      ['read_scene', { projectId, scenePath: '../config.txt' }, 'SCENE_NOT_FOUND'],
      ['read_scene', { projectId, scenePath: path.join(base, 'outside', 'escape.txt') }, 'SCENE_NOT_FOUND'],
      ['read_scene', { projectId, scenePath: 'NUL.txt' }, 'SCENE_NOT_FOUND'],
      ['read_scene', { projectId, scenePath: 'note.json' }, 'INVALID_SCENE_PATH'],
      ['read_scene', { projectId, scenePath: 'escape/escape.txt' }, 'SCENE_NOT_FOUND'],
      ['read_scene', { projectId, scenePath: 'missing.txt' }, 'SCENE_NOT_FOUND'],
      ['list_scenes', { projectId, prefix: '../outside' }, 'SCENE_NOT_FOUND'],
      ['list_scenes', { projectId, prefix: 'missing' }, 'SCENE_NOT_FOUND'],
      ['list_scenes', { projectId: 'unknown/story' }, 'PROJECT_NOT_FOUND'],
      ['read_scene', { projectId: 'projects/../story', scenePath: 'start.txt' }, 'INVALID_PROJECT_ID'],
    ]) {
      const { result, value } = await call(client, name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.equal(value.errorCode, code);
      assert.ok(!JSON.stringify(value).includes(base));
    }
    await writeFile(path.join(sceneDir, 'huge.txt'), Buffer.alloc(8 * 1024 * 1024 + 1));
    const huge = await call(client, 'read_scene', { projectId, scenePath: 'huge.txt' });
    assert.equal(huge.result.isError, true);
    assert.equal(huge.value.errorCode, 'FILE_TOO_LARGE');
    for (const [name, args] of [
      ['list_scenes', { projectId, typo: 1 }],
      ['read_scene', { projectId, scenePath: 'start.txt', maxBytes: 1 }],
    ]) {
      const invalid = await client.callTool({ name, arguments: args });
      assert.equal(invalid.isError, true);
    }
  } finally { await client.close(); }
  const emptyRepo = path.join(base, 'empty-repo');
  await mkdir(emptyRepo);
  const options = { repoRoot: emptyRepo, env: {} };
  const list = await listScenes({ projectId, offset: 0, limit: 100 }, options);
  const read = await readScene({ projectId, scenePath: 'start.txt', startLine: 1, maxLines: 400, maxBytes: 131072 }, options);
  assert.equal(JSON.parse(list.content[0].text).errorCode, 'UNCONFIGURED');
  assert.equal(JSON.parse(read.content[0].text).errorCode, 'UNCONFIGURED');
});
