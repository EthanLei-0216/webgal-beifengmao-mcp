import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readLocalPresets, readLocalPresetsInputSchema } from '../dist/tools/local-presets.js';

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-presets-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), install = path.join(base, 'install');
  await Promise.all([path.join(project, 'game', 'animation'), path.join(project, 'game', 'template'), path.join(install, 'WebVideoData', 'user-data', 'character-map'),
    path.join(install, 'WebVideoData', 'user-data', 'anogo-actions'), path.join(install, 'video-export', 'browser'), path.join(install, 'public', 'templates', 'Good')].map((p) => mkdir(p, { recursive: true })));
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Test;');
  const config = { projectRoots: [{ id: 'p', path: project, kind: 'project' }], sharedAssetRoots: [], exportRoots: [], installRoot: install };
  const state = { status: 'configured', config };
  await writeFile(path.join(install, 'WebVideoData', 'user-data', 'character-map', 'characters.json'), JSON.stringify({ schemaVersion: 1, rows: [{ names: 'Alice; 阿丽丝', id: 'alice' }, { names: 'Bob', id: 'bob' }] }));
  await writeFile(path.join(install, 'WebVideoData', 'user-data', 'anogo-actions', 'actions.json'), JSON.stringify({ schemaVersion: 1, rows: [{ names: 'wave; 挥手', motion: 'wave', expression: 'smile' }] }));
  await writeFile(path.join(install, 'video-export', 'browser', 'navigation-metadata.js'), 'globalThis.WebVideoNavigationMetadata = '+JSON.stringify({ effectPresets: [{ id: 'rain', name: 'Rain', category: 'weather', code: 'rain()' }], filterPresets: [{ id: 'cool', name: 'Cool', category: 'color', appliesTo: 'scene', effects: [{ id: 'x' }] }] })+';');
  await writeFile(path.join(install, 'public', 'templates', 'Good', 'template.json'), JSON.stringify({ name: 'Good Template', id: 'good', 'webgal-version': '4.6.4', 'webgal-mygo-version': '3.2.1', fonts: ['a'] }));
  await writeFile(path.join(project, 'game', 'animation', 'animationTable.json'), JSON.stringify(['idle', '../evil']));
  await writeFile(path.join(project, 'game', 'animation', 'idle.json'), '{}');
  await writeFile(path.join(project, 'game', 'template', 'template.json'), JSON.stringify({ name: 'Project', id: 'project', 'webgal-version': '4.5.12' }));
  return { base, project, install, state };
}
const call = (source, options, extra = {}) => readLocalPresets(readLocalPresetsInputSchema.parse({ source, ...extra }), options).then((r) => JSON.parse(r.content[0].text));
test('six local sources filter and page while keeping project presets independent of installRoot', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  assert.equal((await call('character_map', options, { query: '阿丽丝' })).items[0].id, 'alice');
  assert.equal((await call('anogo_actions', options, { query: 'smile' })).items[0].motion, 'wave');
  assert.equal((await call('effect_presets', options, { category: 'weather' })).items[0].code, 'rain()');
  assert.equal((await call('filter_presets', options)).items[0].effectCount, 1);
  const installTemplates = await call('install_templates', options);
  assert.equal(installTemplates.items[0].fontCount, 1);
  assert.equal(installTemplates.items[0].webgalVersion, '4.6.4');
  assert.equal(installTemplates.items[0].mygoVersion, '3.2.1');
  const projectOnly = { configState: { ...f.state, config: { ...f.state.config, installRoot: undefined } } };
  const project = await call('project_presets', projectOnly, { projectId: 'p' });
  assert.equal(project.projectTemplate.id, 'project');
  assert.equal(project.projectTemplate.webgalVersion, '4.5.12');
  assert.equal(project.items.find((x) => x.name === '../evil').fileExists, false);
  assert.equal((await call('character_map', projectOnly)).errorCode, 'INSTALL_ROOT_NOT_CONFIGURED');
  assert.equal((await call('project_presets', options)).errorCode, 'INVALID_ARGUMENTS');
  assert.equal((await call('character_map', options, { projectId: 'p' })).errorCode, 'INVALID_ARGUMENTS');
  const page = await call('character_map', options, { limit: 1 });
  assert.equal(page.total, 2); assert.equal(page.nextOffset, 1);
  assert.ok(!JSON.stringify(page).includes(f.base));
});
test('missing optional source, invalid JavaScript and unsafe templates are handled', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  const outside = path.join(f.base, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'template.json'), '{}');
  let junctionCreated = false;
  try { await symlink(outside, path.join(f.install, 'public', 'templates', 'Escape'), 'junction'); junctionCreated = true; }
  catch (error) { if (error.code !== 'EPERM') throw error; }
  await mkdir(path.join(f.install, 'public', 'templates', 'Broken'));
  await writeFile(path.join(f.install, 'public', 'templates', 'Broken', 'template.json'), '{');
  const templates = await call('install_templates', options);
  assert.equal(templates.items.length, 1); assert.ok(templates.warnings.length >= 1);
  if (junctionCreated) assert.ok(templates.warnings.some((w) => w.includes('Escape')));
  await writeFile(path.join(f.install, 'video-export', 'browser', 'navigation-metadata.js'), 'globalThis.WebVideoNavigationMetadata = (() => { throw Error("executed") })();');
  assert.equal((await call('effect_presets', options)).errorCode, 'PRESET_PARSE_ERROR');
  const missingInstall = path.join(f.base, 'empty-install'); await mkdir(missingInstall);
  assert.equal((await call('character_map', { configState: { ...f.state, config: { ...f.state.config, installRoot: missingInstall } } })).sourceAvailable, false);
});
