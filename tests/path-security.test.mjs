import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, lstat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createPathAuthorizer,
  PathSecurityError,
  resolveInternalReferencePath,
  resolveToolInputPath,
  walkInternalReferences,
} from '../dist/security/index.js';

async function fixture(t) {
  const rawBase = await mkdtemp(path.join(os.tmpdir(), 'webgal-path-'));
  t.after(() => rm(rawBase, { recursive: true, force: true }));
  const base = await realpath(rawBase);
  const project = path.join(base, 'proj');
  const outside = path.join(base, 'proj-secret');
  await Promise.all([mkdir(project), mkdir(outside)]);
  await writeFile(path.join(project, 'good.txt'), 'good');
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  return { base, project, outside };
}

test('tool paths reject traversal, absolute and Windows-dangerous components', async (t) => {
  const { project } = await fixture(t);
  for (const value of [
    '../proj-secret/secret.txt',
    '..\\proj-secret\\secret.txt',
    'folder/../good.txt',
    path.join(project, 'good.txt'),
    'C:foo',
    'C:\\other\\file',
    '\\\\server\\share',
    '//server/share',
    '\\\\?\\C:\\file',
    '\\\\.\\C:\\file',
    'bad\0name',
    'bad\x1fname',
    'file:stream',
    'NUL.txt',
    'COM1',
    'folder/LPT9.log',
    'foo.',
    'foo ',
    'folder\\bar. ',
    '',
  ]) {
    await assert.rejects(resolveToolInputPath(project, value, { allowMissing: true }), PathSecurityError, value);
  }
});

test('mixed separators work, and similar-prefix directory remains outside', async (t) => {
  const { project, outside } = await fixture(t);
  await mkdir(path.join(project, 'a', 'b'), { recursive: true });
  await writeFile(path.join(project, 'a', 'b', 'ok.txt'), 'ok');
  assert.equal(
    await resolveToolInputPath(project, 'a\\b/ok.txt', { expectedType: 'file' }),
    await realpath(path.join(project, 'a', 'b', 'ok.txt')),
  );
  await assert.rejects(resolveInternalReferencePath(project, path.join(project, 'good.txt'), '../proj-secret/secret.txt'), PathSecurityError);
  assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
});

test('new targets require an existing authorized parent and valid remaining components', async (t) => {
  const { project } = await fixture(t);
  assert.equal(await resolveToolInputPath(project, 'new/sub/file.txt', { allowMissing: true }), path.join(project, 'new', 'sub', 'file.txt'));
  await assert.rejects(resolveToolInputPath(project, 'new/NUL.txt', { allowMissing: true }), PathSecurityError);
  await assert.rejects(resolveToolInputPath(project, 'new/file.txt'), PathSecurityError);
  await assert.rejects(resolveToolInputPath(project, 'good.txt', { expectedType: 'directory' }), PathSecurityError);
});

test('junction escapes are rejected for existing and new targets', async (t) => {
  const { project, outside } = await fixture(t);
  const link = path.join(project, 'escape');
  await symlink(outside, link, 'junction');
  await assert.rejects(resolveToolInputPath(project, 'escape/secret.txt'), PathSecurityError);
  await assert.rejects(resolveToolInputPath(project, 'escape/new/file.txt', { allowMissing: true }), PathSecurityError);
  await assert.rejects(resolveInternalReferencePath(project, path.join(project, 'good.txt'), 'escape/secret.txt'), PathSecurityError);
});

test('symbolic-link escapes or controlled realpath substitution are rejected', async (t) => {
  const { project, outside } = await fixture(t);
  const link = path.join(project, 'linked.txt');
  try {
    await symlink(path.join(outside, 'secret.txt'), link, 'file');
    await assert.rejects(resolveToolInputPath(project, 'linked.txt'), PathSecurityError);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('Windows file symlink skipped: EPERM (unprivileged symlink creation unavailable); realpath escape checked with controlled fileOps');
  }
  const stub = {
    lstat: async (input) => (input === link ? await lstat(path.join(project, 'good.txt')) : await lstat(input)),
    realpath: async (input) => (input === link ? path.join(outside, 'secret.txt') : await realpath(input)),
    stat,
  };
  await assert.rejects(resolveToolInputPath(project, 'linked.txt', { fileOps: stub }), PathSecurityError);
});

test('write paths reject root directory and interior junction or symlink targets', async (t) => {
  const { base, project } = await fixture(t);
  const realSub = path.join(project, 'real-sub');
  const interiorJunction = path.join(project, 'link-sub');
  const exportDir = path.join(base, 'exports');
  await Promise.all([mkdir(realSub), mkdir(exportDir)]);
  await symlink(realSub, interiorJunction, 'junction');

  const auth = createPathAuthorizer({
    status: 'configured',
    config: {
      projectRoots: [{ id: 'p', path: project, kind: 'project' }],
      sharedAssetRoots: [],
      exportRoots: [{ id: 'e', path: exportDir }],
    },
  });

  await assert.rejects(auth.projectWrite('p', '.'), PathSecurityError);
  await assert.rejects(auth.exportWrite('e', '.'), PathSecurityError);
  // Writing through an interior junction (even pointing within the same root) must be rejected.
  await assert.rejects(auth.projectWrite('p', 'link-sub/new.txt'), PathSecurityError);
  // Controlled stub verifies existing file symlink inside the same root is also rejected on write.
  const target = path.join(project, 'good.txt');
  const symlinkStub = {
    lstat: async (input) => {
      const info = await lstat(input);
      if (input === target) return { ...info, isSymbolicLink: () => true };
      return info;
    },
    realpath,
    stat,
  };
  await assert.rejects(auth.projectWrite('p', 'good.txt', { fileOps: symlinkStub }), PathSecurityError);
});

test('internal references accept valid MyGO relative paths within the whole project and across boundary junction', async (t) => {
  const { base, project } = await fixture(t);
  await mkdir(path.join(project, 'models', 'characters'), { recursive: true });
  await mkdir(path.join(project, '.compat'));
  await mkdir(path.join(project, 'models', '.mtn_exp'));
  const model = path.join(project, 'models', 'characters', 'model.json');
  await writeFile(model, '{}');
  await writeFile(path.join(project, '.compat', 'old.json'), '{}');
  await writeFile(path.join(project, 'models', '.mtn_exp', 'new.json'), '{}');

  assert.equal(await resolveInternalReferencePath(project, model, '../../.compat/old.json'), await realpath(path.join(project, '.compat', 'old.json')));
  assert.equal(
    await resolveInternalReferencePath(project, model, '../.mtn_exp/new.json'),
    await realpath(path.join(project, 'models', '.mtn_exp', 'new.json')),
  );
  await assert.rejects(resolveInternalReferencePath(project, model, '../../../proj-secret/secret.txt'), PathSecurityError);

  // Boundary accessed through a junction still accepts a realpath referencingFilePath.
  const projectAlias = path.join(base, 'proj-alias');
  await symlink(project, projectAlias, 'junction');
  assert.equal(
    await resolveInternalReferencePath(projectAlias, model, '../../.compat/old.json'),
    await realpath(path.join(project, '.compat', 'old.json')),
  );

  const auth = createPathAuthorizer({
    status: 'configured',
    config: {
      projectRoots: [{ id: 'games', path: base, kind: 'collection' }],
      sharedAssetRoots: [],
      exportRoots: [],
    },
  });
  assert.equal(await auth.projectReference('games/proj', model, '../../.compat/old.json'), await realpath(path.join(project, '.compat', 'old.json')));
  await assert.rejects(auth.projectReference('games/proj', model, '../../../proj-secret/secret.txt'), PathSecurityError);
});

test('internal reference may resolve to an explicitly authorized shared library', async (t) => {
  const { base, project } = await fixture(t);
  const shared = path.join(base, 'shared');
  await mkdir(shared);
  await writeFile(path.join(shared, 'asset.json'), '{}');
  const link = path.join(project, 'shared');
  await symlink(shared, link, 'junction');
  await assert.rejects(resolveInternalReferencePath(project, path.join(project, 'good.txt'), 'shared/asset.json'), PathSecurityError);
  assert.equal(
    await resolveInternalReferencePath(project, path.join(project, 'good.txt'), 'shared/asset.json', { sharedRoots: [shared] }),
    await realpath(path.join(shared, 'asset.json')),
  );
  const auth = createPathAuthorizer({
    status: 'configured',
    config: {
      projectRoots: [{ id: 'p', path: project, kind: 'project' }],
      sharedAssetRoots: [{ id: 's', path: shared, libraryId: 'lib' }],
      exportRoots: [],
    },
  });
  assert.equal(
    await auth.projectReference('p', path.join(project, 'good.txt'), 'shared/asset.json', { libraryId: 'lib' }),
    await realpath(path.join(shared, 'asset.json')),
  );
  await assert.rejects(
    auth.projectReference('p', path.join(project, 'good.txt'), 'shared/asset.json', { libraryId: 'unregistered' }),
    PathSecurityError,
  );
});

test('recursive references preserve path casing and reject cycles, excessive depth and excessive nodes', async (t) => {
  const { project } = await fixture(t);
  const entry = path.join(project, 'CamelEntry.json');
  const leaf = path.join(project, 'LeafTarget.json');
  await writeFile(entry, 'entry');
  await writeFile(leaf, 'leaf');
  const walked = await walkInternalReferences(project, entry, async (file) =>
    path.basename(file) === 'CamelEntry.json' ? ['LeafTarget.json'] : [],
  );
  assert.deepEqual(walked, [await realpath(entry), await realpath(leaf)]);

  await writeFile(path.join(project, 'a.json'), 'a');
  await writeFile(path.join(project, 'b.json'), 'b');
  const refs = async (file) => (path.basename(file) === 'a.json' ? ['b.json'] : ['a.json']);
  await assert.rejects(walkInternalReferences(project, path.join(project, 'a.json'), refs), /Circular/);
  await assert.rejects(walkInternalReferences(project, path.join(project, 'a.json'), refs, { maxDepth: 0 }), /depth/);
  await assert.rejects(walkInternalReferences(project, path.join(project, 'a.json'), refs, { maxNodes: 1 }), /node/);
});

test('purpose domains deny unconfigured and unauthorized operations and enforce install allowlist', async (t) => {
  const { base, project } = await fixture(t);
  const noConfig = createPathAuthorizer({ status: 'unconfigured' });
  await assert.rejects(noConfig.projectRead('p', 'good.txt'), PathSecurityError);
  const config = { projectRoots: [{ id: 'p', path: project, kind: 'project' }], sharedAssetRoots: [], exportRoots: [] };
  const onlyProject = createPathAuthorizer({ status: 'configured', config });
  assert.equal(await onlyProject.projectRead('p', 'good.txt', { expectedType: 'file' }), await realpath(path.join(project, 'good.txt')));
  await assert.rejects(onlyProject.projectRead('p', 'missing.txt', { allowMissing: true }), PathSecurityError);
  await assert.rejects(onlyProject.projectRead('missing', 'good.txt'), PathSecurityError);
  await assert.rejects(onlyProject.installRead('R2程序版本.json'), PathSecurityError);
  await assert.rejects(onlyProject.sharedRead('none', 'file.txt'), PathSecurityError);
  await assert.rejects(onlyProject.exportWrite('none', 'file.txt'), PathSecurityError);

  await mkdir(path.join(base, 'install', 'video-export'), { recursive: true });
  await mkdir(path.join(base, 'shared'));
  await mkdir(path.join(base, 'export'));
  await writeFile(path.join(base, 'install', 'R2程序版本.json'), '{}');
  await writeFile(path.join(base, 'install', 'video-export', 'product.json'), '{}');
  await writeFile(path.join(base, 'install', 'private.txt'), 'private');
  await writeFile(path.join(base, 'shared', 'asset.txt'), 'asset');

  const full = createPathAuthorizer({
    status: 'configured',
    config: {
      ...config,
      installRoot: path.join(base, 'install'),
      sharedAssetRoots: [{ id: 's', path: path.join(base, 'shared'), libraryId: 'lib' }],
      exportRoots: [{ id: 'e', path: path.join(base, 'export') }],
    },
  });
  assert.equal(await full.installRead('R2程序版本.json'), await realpath(path.join(base, 'install', 'R2程序版本.json')));
  assert.equal(await full.installRead('./R2程序版本.json'), await realpath(path.join(base, 'install', 'R2程序版本.json')));
  assert.equal(
    await full.installRead('video-export/product.json'),
    await realpath(path.join(base, 'install', 'video-export', 'product.json')),
  );
  await assert.rejects(full.installRead('private.txt'), PathSecurityError);
  assert.equal(await full.sharedReadByLibraryId('lib', 'asset.txt'), await realpath(path.join(base, 'shared', 'asset.txt')));
  await assert.rejects(full.sharedReadByLibraryId('lib', 'missing.txt', { allowMissing: true }), PathSecurityError);
  await assert.rejects(full.sharedReadByLibraryId('unknown', 'asset.txt'), PathSecurityError);
  assert.equal(await full.exportWrite('e', 'new.mp4'), path.join(base, 'export', 'new.mp4'));
  await assert.rejects(full.exportVerify('e', 'new.mp4'), PathSecurityError);
  await assert.rejects(full.exportVerify('e', 'new.mp4', { allowMissing: true }), PathSecurityError);
});

test('nested project under installation permits project reads and guards program writes case-insensitively', async (t) => {
  const { base } = await fixture(t);
  const install = path.join(base, 'installation');
  const games = path.join(install, 'data', 'games');
  await mkdir(games, { recursive: true });
  await mkdir(path.join(install, 'public'));
  await mkdir(path.join(install, 'video-export'));
  await writeFile(path.join(games, 'game.txt'), 'game');
  await writeFile(path.join(install, 'public', 'program.txt'), 'program');

  const auth = createPathAuthorizer({
    status: 'configured',
    config: {
      projectRoots: [{ id: 'games', path: games, kind: 'collection' }],
      installRoot: install,
      sharedAssetRoots: [],
      exportRoots: [],
    },
  });
  assert.equal(await auth.projectRead('games', 'game.txt'), await realpath(path.join(games, 'game.txt')));
  await assert.rejects(auth.projectWrite('games', '../../../public/program.txt'), PathSecurityError);
  await assert.rejects(auth.installRead('public/program.txt'), PathSecurityError);

  const programAuth = createPathAuthorizer({
    status: 'configured',
    config: {
      projectRoots: [{ id: 'program', path: path.join(install, 'public'), kind: 'project' }],
      installRoot: install,
      sharedAssetRoots: [],
      exportRoots: [],
    },
  });
  await assert.rejects(programAuth.projectWrite('program', 'new.txt'), PathSecurityError);

  // Defense-in-depth: uppercase/mixed-case protected paths must also be blocked on Windows.
  if (process.platform === 'win32') {
    const upperPublicAuth = createPathAuthorizer({
      status: 'configured',
      config: {
        projectRoots: [{ id: 'upper', path: path.join(install, 'PUBLIC'), kind: 'project' }],
        installRoot: install,
        sharedAssetRoots: [],
        exportRoots: [],
      },
    });
    await assert.rejects(upperPublicAuth.projectWrite('upper', 'bypass.js'), PathSecurityError);

    const mixedVideoExportAuth = createPathAuthorizer({
      status: 'configured',
      config: {
        projectRoots: [{ id: 've', path: path.join(install, 'Video-Export'), kind: 'project' }],
        installRoot: install,
        sharedAssetRoots: [],
        exportRoots: [],
      },
    });
    await assert.rejects(mixedVideoExportAuth.projectWrite('ve', 'bypass.json'), PathSecurityError);
  }
});

test('stage 2.5 installation read allowlist permits only fixed metadata and templates directory', async (t) => {
  const { base, project } = await fixture(t);
  const install = path.join(base, 'install');
  const allowed = ['WebVideoData/user-data/character-map/characters.json', 'WebVideoData/user-data/anogo-actions/actions.json',
    'WebVideoData/user-data/shared-assets.json', 'video-export/browser/navigation-metadata.js'];
  const denied = ['WebVideoData/config.json', 'WebVideoData/service.log', 'public/index.html', 'public/templates/MyGO/index.js'];
  for (const relative of [...allowed, ...denied]) {
    const file = path.join(install, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, '{}');
  }
  await mkdir(path.join(install, 'public', 'templates', 'MyGO'), { recursive: true });
  const auth = createPathAuthorizer({ status: 'configured', config: { projectRoots: [{ id: 'p', path: project, kind: 'project' }], installRoot: install, sharedAssetRoots: [], exportRoots: [] } });
  for (const relative of allowed) assert.equal(await auth.installRead(relative), await realpath(path.join(install, ...relative.split('/'))));
  for (const relative of denied) await assert.rejects(auth.installRead(relative), PathSecurityError);
  assert.equal(await auth.installTemplatesDir(), await realpath(path.join(install, 'public', 'templates')));
});
