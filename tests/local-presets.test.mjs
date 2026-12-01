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
test('local sources filter and page while keeping project presets independent of installRoot', async (t) => {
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

test('installed engines merge official and derivative roots with safe metadata and paging', async (t) => {
  const f = await fixture(t), options = { configState: f.state };
  const official = path.join(f.install, 'assets', 'templates', 'WebGAL_Template');
  const data = path.join(f.install, 'data', 'derivative-engines');
  const fallback = path.join(f.install, 'assets', 'templates', 'Derivative_Engine');
  await Promise.all([official, path.join(data, 'MyGO_v3.2.1'), path.join(data, 'Bad'), path.join(data, 'EmptyMeta'), path.join(data, 'ArrayMeta'),
    path.join(fallback, 'MyGO_v3.2.1'), path.join(fallback, 'Other')].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(path.join(official, 'webgal-engine.json'), JSON.stringify({ id: 'open-webgal.webgal', name: 'Official', version: '1', webgalVersion: '4.6.4', type: 'webgal' }));
  await writeFile(path.join(data, 'MyGO_v3.2.1', 'webgal-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo', name: 'Data', version: '3.2.1' }));
  await writeFile(path.join(fallback, 'MyGO_v3.2.1', 'webgal-engine.json'), JSON.stringify({ id: 'wrong', name: 'Fallback' }));
  await writeFile(path.join(fallback, 'Other', 'webgal-engine.json'), JSON.stringify({ id: 'custom', name: 'C:\\Users\\private', version: '2' }));
  await writeFile(path.join(data, 'Bad', 'webgal-engine.json'), '{');
  await writeFile(path.join(data, 'EmptyMeta', 'webgal-engine.json'), '{}');
  await writeFile(path.join(data, 'ArrayMeta', 'webgal-engine.json'), '[]');
  const outside = path.join(f.base, 'outside-engine'); await mkdir(outside);
  await writeFile(path.join(outside, 'webgal-engine.json'), '{}');
  let junctionCreated = false;
  try { await symlink(outside, path.join(data, 'Escape'), 'junction'); junctionCreated = true; }
  catch (error) { if (error.code !== 'EPERM') throw error; t.diagnostic('Junction creation needs Windows privilege in this environment'); }
  const all = await call('install_engines', options);
  assert.equal(all.sourceAvailable, true); assert.equal(all.total, 3);
  assert.equal(all.items.find((item) => item.engineKey === 'official').sourceKind, 'official_template');
  assert.equal(all.items.find((item) => item.engineKey === 'MyGO_v3.2.1').name, 'Data');
  assert.equal(all.items.find((item) => item.engineKey === 'Other').name, undefined);
  assert.ok(all.warnings.some((warning) => warning.includes('Bad')));
  assert.ok(all.warnings.some((warning) => warning.includes('EmptyMeta')));
  assert.ok(all.warnings.some((warning) => warning.includes('ArrayMeta')));
  if (junctionCreated) assert.ok(all.warnings.some((warning) => warning.includes('Escape')));
  assert.equal((await call('install_engines', options, { query: 'Data' })).total, 1);
  const page = await call('install_engines', options, { limit: 1, offset: 1 });
  assert.equal(page.items.length, 1); assert.equal(page.total, 3); assert.equal(page.nextOffset, 2);
  assert.ok(!JSON.stringify(all).includes(f.base));
  assert.equal((await call('install_engines', options, { projectId: 'p' })).errorCode, 'INVALID_ARGUMENTS');
  assert.equal((await call('install_engines', options, { category: 'x' })).errorCode, 'INVALID_ARGUMENTS');
  const missingInstall = { configState: { ...f.state, config: { ...f.state.config, installRoot: undefined } } };
  assert.equal((await call('install_engines', missingInstall)).errorCode, 'INSTALL_ROOT_NOT_CONFIGURED');
  const emptyInstall = path.join(f.base, 'empty-install'); await mkdir(emptyInstall);
  const empty = await call('install_engines', { configState: { ...f.state, config: { ...f.state.config, installRoot: emptyInstall } } });
  assert.equal(empty.sourceAvailable, false); assert.ok(empty.warnings.length);
  await rm(path.join(official, 'webgal-engine.json'));
  const withoutDescriptor = await call('install_engines', options);
  assert.ok(withoutDescriptor.warnings.some((warning) => warning.includes('Official')));
  await mkdir(path.join(f.install, 'data', 'templates'), { recursive: true });
  const templates = await call('install_templates', options);
  assert.equal(templates.total, 1); assert.deepEqual(templates.warnings, []);
});
