import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { getProjectVersion, listProjects } from '../dist/tools/project-discovery.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(repoRoot, 'dist', 'index.js');

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-discovery-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw);
  const first = path.join(base, 'first');
  const second = path.join(base, 'second');
  const single = path.join(base, 'single');
  const outside = path.join(base, 'outside');
  const install = path.join(base, 'install');
  await Promise.all([first, second, single, outside, path.join(install, 'video-export')].map((dir) => mkdir(dir, { recursive: true })));
  const addProject = async (dir, { name, id, version, index = true, external = false, scene = true, config = true } = {}) => {
    if (scene) await mkdir(path.join(dir, 'game', 'scene'), { recursive: true });
    else if (config) await mkdir(path.join(dir, 'game'), { recursive: true });
    if (config) await writeFile(path.join(dir, 'game', 'config.txt'), `Game_name:${name ?? 'Untitled'};\n`);
    if (id) await writeFile(path.join(dir, 'webgal-engine.json'), '\uFEFF' + JSON.stringify({ id, name: 'Engine', version, webgalVersion: '4.6.4', type: 'derivative' }));
    if (index) await writeFile(path.join(dir, 'index.html'), '<script defer type="module" src="./assets/main.js"></script>');
    if (external) await writeFile(path.join(dir, '.webvideo-engine.json'), JSON.stringify({ schemaVersion: 1, id: 'external.ref', name: 'External', version: '1.2.3' }));
  };
  await addProject(path.join(first, 'same'), { name: 'MyGO', id: 'webgal-mygo.mygo', version: '3.2.1' });
  await addProject(path.join(second, 'same'), { name: 'Official', id: 'open-webgal.webgal', version: '4.6.4' });
  await addProject(path.join(first, 'template'), { name: 'Template', index: false });
  await addProject(path.join(first, 'external'), { name: 'External', index: false, external: true });
  await addProject(single, { name: 'Standalone', id: 'webgal-lovelive.lovelive', version: '2.0' });
  await addProject(path.join(first, '.webvideo-create'), { name: 'Hidden' });
  await mkdir(path.join(first, 'empty'));
  await addProject(outside, { name: 'Outside' });
  await symlink(outside, path.join(first, 'escape'), 'junction');
  const configPath = path.join(base, 'local.json');
  const config = { projectRoots: [
    { id: 'first', path: first, kind: 'collection' },
    { id: 'second', path: second, kind: 'collection' },
    { id: 'single', path: single, kind: 'project' },
  ] };
  await writeFile(configPath, JSON.stringify(config));
  return { base, first, second, single, install, configPath, config };
}

async function connected(configPath) {
  const client = new Client({ name: 'discovery-test', version: '1.0.0' });
  const env = { ...process.env };
  if (configPath === undefined) delete env.WEBGAL_MCP_CONFIG;
  else env.WEBGAL_MCP_CONFIG = configPath;
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: repoRoot, env });
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) return { result, error: JSON.parse(result.content[0].text) };
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return { result, value: result.structuredContent };
}

test('tools/list exposes read-only object output contracts and stdio result parity', { timeout: 15_000 }, async (t) => {
  const { configPath } = await fixture(t);
  const client = await connected(configPath);
  try {
    const listed = await client.listTools();
    for (const name of ['list_projects', 'get_project_version']) {
      const tool = listed.tools.find((item) => item.name === name);
      assert.ok(tool);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
      assert.equal(tool.outputSchema.type, 'object');
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
    assert.deepEqual(listed.tools.find((item) => item.name === 'get_project_version').inputSchema.required, ['projectId']);
    const list = await call(client, 'list_projects');
    assert.equal(list.value.total, 5);
    const version = await call(client, 'get_project_version', { projectId: 'first/same' });
    assert.equal(version.value.engine.family, 'mygo');
  } finally { await client.close(); }
});

test('list_projects finds all variants, keeps stable IDs, filters and paginates without paths', { timeout: 15_000 }, async (t) => {
  const { base, configPath } = await fixture(t);
  const client = await connected(configPath);
  try {
    const { value } = await call(client, 'list_projects');
    assert.deepEqual(value.projects.map((project) => project.projectId),
      ['first/external', 'first/same', 'first/template', 'second/same', 'single']);
    assert.deepEqual(value.projects.map((project) => project.variant),
      ['external_engine', 'self_contained', 'template_dependent', 'self_contained', 'self_contained']);
    assert.equal(value.projects.find((project) => project.projectId === 'first/template').engine.family, 'unknown');
    assert.equal(value.projects.find((project) => project.projectId === 'first/same').name, 'MyGO');
    assert.equal(value.projects.find((project) => project.projectId === 'single').relativeDir, '');
    const filtered = await call(client, 'list_projects', { rootId: 'second' });
    assert.deepEqual(filtered.value.projects.map((project) => project.projectId), ['second/same']);
    const page = await call(client, 'list_projects', { offset: 1, limit: 2 });
    assert.deepEqual(page.value.projects.map((project) => project.projectId), ['first/same', 'first/template']);
    assert.equal(page.value.truncated, true);
    assert.equal(page.value.nextOffset, 3);
    assert.ok(!JSON.stringify(value).includes(base));
  } finally { await client.close(); }
});

test('get_project_version reads project clues without requiring installRoot and warns on corrupt metadata', { timeout: 15_000 }, async (t) => {
  const { first, configPath } = await fixture(t);
  const client = await connected(configPath);
  try {
    const mygo = (await call(client, 'get_project_version', { projectId: 'first/same' })).value;
    assert.equal(mygo.installation.configured, false);
    assert.equal(mygo.engine.version, '3.2.1');
    assert.equal(mygo.engine.webgalVersion, '4.6.4');
    assert.equal(mygo.entryHtml.moduleScript, './assets/main.js');
    const official = (await call(client, 'get_project_version', { projectId: 'second/same' })).value;
    assert.equal(official.engine.family, 'webgal');
    const external = (await call(client, 'get_project_version', { projectId: 'first/external' })).value;
    assert.equal(external.externalEngine.id, 'external.ref');
    assert.equal(external.externalEngine.schemaVersion, 1);
    await writeFile(path.join(first, 'same', 'webgal-engine.json'), '{bad');
    const damagedList = (await call(client, 'list_projects', { rootId: 'first' })).value;
    assert.ok(damagedList.warnings.some((warning) => warning.startsWith('first/same: webgal-engine.json')));
    const damaged = (await call(client, 'get_project_version', { projectId: 'first/same' })).value;
    assert.equal(damaged.engine.family, 'unknown');
    assert.match(damaged.warnings.join(' '), /webgal-engine\.json/);
  } finally { await client.close(); }
});

test('installation version fields are allowlisted and missing files are reported', { timeout: 15_000 }, async (t) => {
  const { configPath, config, install } = await fixture(t);
  const secret = 'D:\\secret\\WebVideoData\\config.json';
  await writeFile(path.join(install, 'R2程序版本.json'), JSON.stringify({ release: 20261127, name: 'R2', builtAt: '2026-11-27', editor: 'Terre', upstream: 'WebGAL', knownUnfixedBugs: ['one'] }));
  await writeFile(path.join(install, 'webvideo-plus.json'), JSON.stringify({
    name: 'WebVideo+', version: '1.1.19', kernelVersion: '0.6.71', internalVersion: '0.8.19',
    distributionRelease: '20261127', modules: ['timelineNavigator', 'videoWorkflow', 'exporter'], config: secret,
  }));
  await writeFile(configPath, JSON.stringify({ ...config, installRoot: install }));
  const client = await connected(configPath);
  try {
    const { result, value } = await call(client, 'get_project_version', { projectId: 'single' });
    assert.equal(value.installation.configured, true);
    assert.equal(value.installation.release.release, 20261127);
    assert.equal(value.installation.release.knownUnfixedBugsCount, 1);
    assert.equal(value.installation.webvideoPlus.version, '1.1.19');
    assert.equal(value.installation.webvideoPlus.moduleCount, 3);
    assert.deepEqual(value.installation.missingFiles, ['video-export/product.json']);
    assert.ok(!JSON.stringify(value).includes(secret));
    assert.ok(!JSON.stringify(result.content).includes(secret));
    await writeFile(path.join(install, 'video-export', 'product.json'), JSON.stringify({
      name: 'WebVideo+', version: '1.1.19', kernelVersion: '0.6.71', terreVersion: '4.6.4',
      internalVersion: '0.8.19', distributionRelease: '20261127', modules: ['a', 'b', 'c', 'd'],
    }));
    const complete = (await call(client, 'get_project_version', { projectId: 'single' })).value;
    assert.equal(complete.installation.videoExport.terreVersion, '4.6.4');
    assert.equal(complete.installation.videoExport.moduleCount, 4);
    assert.deepEqual(complete.installation.missingFiles, []);
  } finally { await client.close(); }
});

test('business and argument errors are isError results exempt from outputSchema', { timeout: 15_000 }, async (t) => {
  const { base, configPath } = await fixture(t);
  const client = await connected(configPath);
  try {
    for (const [name, args, expected] of [
      ['list_projects', { rootId: 'unknown' }, 'UNAUTHORIZED_PATH'],
      ['get_project_version', { projectId: 'first/missing' }, 'PROJECT_NOT_FOUND'],
      ['get_project_version', { projectId: 'first/../other' }, 'INVALID_PROJECT_ID'],
    ]) {
      const { result, error } = await call(client, name, args);
      assert.equal(result.isError, true);
      assert.equal(error.errorCode, expected);
      assert.equal(error.retryable, false);
    }
    const invalid = await client.callTool({ name: 'list_projects', arguments: { extra: 1 } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); }
  const missingExplicit = await connected(path.join(base, 'missing-config.json'));
  try {
    const error = await call(missingExplicit, 'list_projects');
    assert.equal(error.result.isError, true);
    assert.equal(error.error.errorCode, 'CONFIG_INVALID');
    const ping = await missingExplicit.callTool({ name: 'ping' });
    assert.equal(ping.content[0].text, 'pong');
  } finally { await missingExplicit.close(); }
  // Test UNCONFIGURED against an isolated empty repoRoot so local config/local.json cannot break tests.
  const emptyRepo = path.join(base, 'empty-repo');
  await mkdir(emptyRepo);
  const unconfiguredList = await listProjects({ offset: 0, limit: 50 }, { repoRoot: emptyRepo, env: {} });
  assert.equal(unconfiguredList.isError, true);
  assert.equal(JSON.parse(unconfiguredList.content[0].text).errorCode, 'UNCONFIGURED');
  const unconfiguredVersion = await getProjectVersion({ projectId: 'single' }, { repoRoot: emptyRepo, env: {} });
  assert.equal(unconfiguredVersion.isError, true);
  assert.equal(JSON.parse(unconfiguredVersion.content[0].text).errorCode, 'UNCONFIGURED');
});
