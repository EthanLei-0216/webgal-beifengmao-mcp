import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, intersectClientRoots, loadLocalConfig, makeProjectId, parseProjectId } from '../dist/config/index.js';

async function fixture(t) {
  const rawDir = await mkdtemp(path.join(os.tmpdir(), 'webgal-config-'));
  t.after(() => rm(rawDir, { recursive: true, force: true }));
  const dir = await realpath(rawDir);
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  await Promise.all([mkdir(first), mkdir(second)]);
  const configPath = path.join(dir, 'local.json');
  return { dir, first, second, configPath };
}

test('missing local configuration is unconfigured; explicit missing file is an error', async (t) => {
  const { dir } = await fixture(t);
  assert.deepEqual(await loadLocalConfig({ repoRoot: dir, env: {} }), { status: 'unconfigured' });
  await assert.rejects(loadLocalConfig({ configPath: path.join(dir, 'missing.json'), env: {} }), ConfigError);
});

test('projectRoots alone loads (including UTF-8 BOM) and resolves real directory paths', async (t) => {
  const { first, configPath } = await fixture(t);
  await writeFile(configPath, `\uFEFF${JSON.stringify({ projectRoots: [{ id: 'main', path: first, kind: 'collection' }] })}`);
  const state = await loadLocalConfig({ configPath, env: {} });
  assert.equal(state.status, 'configured');
  assert.equal(state.config.projectRoots[0].path, first);
  assert.deepEqual(state.config.sharedAssetRoots, []);
});

test('environment configuration takes precedence over repository local file', async (t) => {
  const { dir, first, second } = await fixture(t);
  const repoConfig = path.join(dir, 'config');
  await mkdir(repoConfig);
  await writeFile(path.join(repoConfig, 'local.json'), JSON.stringify({ projectRoots: [{ id: 'fallback', path: first, kind: 'project' }] }));
  const explicit = path.join(dir, 'explicit.json');
  await writeFile(explicit, JSON.stringify({ projectRoots: [{ id: 'explicit', path: second, kind: 'project' }] }));
  const state = await loadLocalConfig({ repoRoot: dir, env: { WEBGAL_MCP_CONFIG: explicit } });
  assert.equal(state.status, 'configured');
  assert.equal(state.config.projectRoots[0].id, 'explicit');
});

test('invalid IDs, duplicate IDs, non-directory roots and unsafe install/project overlaps fail', async (t) => {
  const { dir, first, configPath } = await fixture(t);
  const install = path.join(dir, 'install');
  const installPublic = path.join(install, 'public');
  const installGames = path.join(install, 'data', 'games');
  await Promise.all([mkdir(installPublic, { recursive: true }), mkdir(installGames, { recursive: true })]);
  const save = (value) => writeFile(configPath, JSON.stringify(value));

  await save({ projectRoots: [{ id: '../bad', path: first, kind: 'project' }] });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  await save({ projectRoots: [{ id: 'same', path: first, kind: 'project' }], exportRoots: [{ id: 'same', path: first }] });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  await save({ projectRoots: [{ id: 'main', path: configPath, kind: 'project' }] });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  await save({ projectRoots: [{ id: 'main', path: install, kind: 'project' }], installRoot: install });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  // Parent directory containing installRoot must not be configured as projectRoot.
  await save({ projectRoots: [{ id: 'parent', path: dir, kind: 'collection' }], installRoot: install });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  // Protected installation subdirectory must not be configured as projectRoot.
  await save({ projectRoots: [{ id: 'prog', path: installPublic, kind: 'project' }], installRoot: install });
  await assert.rejects(loadLocalConfig({ configPath, env: {} }), ConfigError);

  // Nested games directory under installRoot IS allowed.
  await save({ projectRoots: [{ id: 'games', path: installGames, kind: 'collection' }], installRoot: install });
  const nested = await loadLocalConfig({ configPath, env: {} });
  assert.equal(nested.status, 'configured');
  assert.equal(nested.config.projectRoots[0].path, installGames);
});

test('same project names across roots produce distinct stable IDs and parse bindings', async (t) => {
  const { first, second, configPath } = await fixture(t);
  await writeFile(
    configPath,
    JSON.stringify({
      projectRoots: [
        { id: 'one', path: first, kind: 'collection' },
        { id: 'two', path: second, kind: 'collection' },
      ],
    }),
  );
  const { config } = await loadLocalConfig({ configPath, env: {} });
  const [one, two] = config.projectRoots;
  assert.equal(makeProjectId(one, 'same'), 'one/same');
  assert.equal(makeProjectId(two, 'same'), 'two/same');
  assert.deepEqual(parseProjectId(config, 'one/same'), { rootId: 'one', normalizedRealRoot: first, relativeDir: 'same' });
  assert.deepEqual(parseProjectId(config, 'two/same'), { rootId: 'two', normalizedRealRoot: second, relativeDir: 'same' });
  assert.throws(() => parseProjectId(config, 'one/../other'), ConfigError);
});

test('client roots only narrow local roots, reject out-of-scope or relative paths, and deduplicate', async (t) => {
  const { dir, first, second } = await fixture(t);
  const local = [
    { id: 'one', path: first },
    { id: 'two', path: second },
  ];
  assert.deepEqual(intersectClientRoots(local), local);
  assert.deepEqual(intersectClientRoots([], [{ path: first }]), []);
  assert.deepEqual(intersectClientRoots(local, [{ path: path.join(first, 'game') }]), [{ id: 'one', path: path.join(first, 'game') }]);
  assert.deepEqual(intersectClientRoots(local, [{ path: dir }]), local);
  // Truly out-of-scope client root must produce an empty intersection.
  assert.deepEqual(intersectClientRoots(local, [{ path: path.join(dir, 'outside') }]), []);
  // Non-absolute client paths are ignored rather than resolved against process.cwd().
  assert.deepEqual(intersectClientRoots(local, [{ path: 'first' }]), []);
  // Overlapping client roots covering the same local root are deduplicated.
  assert.deepEqual(intersectClientRoots([local[0]], [{ path: dir }, { path: first }]), [local[0]]);
});

test('previewBrowserPath accepts an existing allowed executable and rejects unsafe paths', async (t) => {
  const { dir, first, configPath } = await fixture(t);
  const allowedName = process.platform === 'win32' ? 'msedge.exe' : 'msedge';
  const browserFile = path.join(dir, allowedName);
  const wrongFile = path.join(dir, process.platform === 'win32' ? 'browser.exe' : 'browser');
  const save = (previewBrowserPath) => writeFile(configPath, JSON.stringify({
    projectRoots: [{ id: 'main', path: first, kind: 'project' }], previewBrowserPath,
  }));
  await writeFile(browserFile, 'fixture');
  await writeFile(wrongFile, 'fixture');
  await save(browserFile);
  assert.equal((await loadLocalConfig({ configPath, env: {} })).config.previewBrowserPath, browserFile);
  for (const invalid of [allowedName, first, path.join(dir, 'missing', allowedName), wrongFile]) {
    await save(invalid);
    await assert.rejects(loadLocalConfig({ configPath, env: {} }), (error) =>
      error instanceof ConfigError && !error.message.includes(dir));
  }
});
