import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkAssetDependencies, checkAssetDependenciesInputSchema } from '../dist/tools/asset-dependencies.js';

const value = (r) => JSON.parse(r.content[0].text);
async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-deps-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), scene = path.join(project, 'game', 'scene'), shared = path.join(base, 'shared');
  await Promise.all(['background', 'figure', 'bgm', 'vocal', 'video', 'animation', 'scene'].map((cat) => mkdir(path.join(project, 'game', cat), { recursive: true })));
  await mkdir(shared);
  await writeFile(path.join(project, 'game', 'config.txt'), '\uFEFFTitle_img:title.png|logo.png;\nGame_Logo:logo.png;\nTitle_bgm:title.ogg -volume=80;');
  const state = { status: 'configured', config: { projectRoots: [{ id: 'project', kind: 'project', path: project }], sharedAssetRoots: [{ id: 'shared', libraryId: 'lib', path: shared }], exportRoots: [] } };
  const options = { configState: state };
  const check = (extra = {}) => checkAssetDependencies(checkAssetDependenciesInputSchema.parse({ projectId: 'project', scenePath: 'start.txt', ...extra }), options);
  return { base, project, scene, shared, check };
}
async function asset(project, category, name, data = 'asset') {
  const target = path.join(project, 'game', category, ...name.split('/'));
  await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, data); return target;
}

test('extracts command and argument assets, config assets, animation registration and problems pages', async (t) => {
  const f = await fixture(t);
  for (const [cat, name] of [['background', 'bg.png'], ['background', 'cg.png'], ['background', 'title.png'], ['background', 'logo.png'],
    ['figure', 'hero.png'], ['figure', 'mouth.png'], ['bgm', 'music.ogg'], ['bgm', 'title.ogg'], ['vocal', 'voice.ogg'], ['vocal', 'fx.wav'], ['video', 'intro.mp4'], ['animation', 'enter.json']]) await asset(f.project, cat, name);
  await asset(f.project, 'animation', 'animationTable.json', JSON.stringify({ enter: 'enter.json' }));
  await writeFile(path.join(f.scene, 'start.txt'), ['changeBg:bg.png -backgroundImage=cg.png -enter=enter', 'changeFigure:hero.png -mouthOpen=mouth.png -exit=missing',
    'bgm:music.ogg', 'Alice:hello -voice.ogg', 'playEffect:fx.wav', 'playVideo:intro.mp4', 'unlockCg:cg.png', 'unlockBgm:music.ogg', 'setAnimation:enter'].join('\n'));
  const all = value(await f.check({ includeConfigAssets: true, checkModelDetails: false }));
  assert.equal(all.summary.missingCount, 1); assert.equal(all.summary.animationTableUnregisteredCount, 1);
  assert.ok(all.dependencies.some((d) => d.category === 'vocal' && d.reference === 'voice.ogg' && d.status === 'ok_project'));
  assert.ok(all.dependencies.some((d) => d.category === 'vocal' && d.reference === 'fx.wav'));
  assert.ok(all.dependencies.some((d) => d.category === 'animation' && d.reference === 'enter.json' && d.animationRegistered === true));
  const titleDep = all.dependencies.find((d) => d.reference === 'title.png');
  assert.ok(titleDep); assert.equal(titleDep.occurrences[0].scenePath, 'game/config.txt');
  assert.ok(all.dependencies.some((d) => d.category === 'bgm' && d.reference === 'title.ogg' && d.status === 'ok_project'));
  const badEntry = value(await f.check({ scenePath: 'game/scene/start.txt' }));
  assert.equal(badEntry.errorCode, 'SCENE_NOT_FOUND');
  const page = value(await f.check({ statusFilter: 'problems', limit: 1 }));
  assert.equal(page.total, 1); assert.equal(page.dependencies[0].reference, 'missing.json');
  assert.ok(!JSON.stringify(all).includes(f.base));
});

test('static scene chains stop at end, cycle, missing target, branch and scene limit', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.scene, 'start.txt'), 'changeScene:two.txt');
  await writeFile(path.join(f.scene, 'two.txt'), 'changeScene:three.txt');
  await writeFile(path.join(f.scene, 'three.txt'), 'Alice:end');
  const linear = value(await f.check({ followSceneChain: true })); assert.deepEqual(linear.scannedScenes.map((x) => x.scenePath), ['start.txt', 'two.txt', 'three.txt']);
  assert.equal(linear.sceneChain.stoppedReason, 'end_of_chain');
  const limited = value(await f.check({ followSceneChain: true, maxScenes: 2 })); assert.equal(limited.sceneChain.stoppedReason, 'scene_limit_reached');
  await writeFile(path.join(f.scene, 'three.txt'), 'changeScene:start.txt');
  const cycle = value(await f.check({ followSceneChain: true })); assert.equal(cycle.sceneChain.stoppedReason, 'cycle_detected');
  await writeFile(path.join(f.scene, 'two.txt'), 'end\nchangeScene:three.txt');
  const stoppedAtEnd = value(await f.check({ followSceneChain: true }));
  assert.deepEqual(stoppedAtEnd.scannedScenes.map((x) => x.scenePath), ['start.txt', 'two.txt']);
  assert.equal(stoppedAtEnd.sceneChain.stoppedReason, 'end_of_chain');
  await writeFile(path.join(f.scene, 'two.txt'), 'setVar:flag=1\nchangeScene:three.txt');
  const setVarBlocked = value(await f.check({ followSceneChain: true }));
  assert.equal(setVarBlocked.sceneChain.stoppedReason, 'control_flow_blocker');
  await writeFile(path.join(f.scene, 'two.txt'), 'choose:Go:three.txt');
  const branch = value(await f.check({ followSceneChain: true })); assert.equal(branch.sceneChain.stoppedReason, 'control_flow_blocker');
  await writeFile(path.join(f.scene, 'two.txt'), 'changeScene:missing.txt');
  const missing = value(await f.check({ followSceneChain: true })); assert.equal(missing.sceneChain.stoppedReason, 'missing_target');
});

test('classifies project, materialized and shared assets without network or path disclosure', async (t) => {
  const f = await fixture(t);
  await asset(f.project, 'background', 'local.png'); await writeFile(path.join(f.shared, 'shared.png'), 'shared');
  await asset(f.project, 'background', '__shared/lib/copy.png');
  const outside = path.join(f.base, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'secret.png'), 'secret');
  let junctionCreated = false;
  try { await symlink(outside, path.join(f.project, 'game', 'background', 'escape'), 'junction'); junctionCreated = true; } catch (error) { if (error.code !== 'EPERM') throw error; }
  await writeFile(path.join(f.scene, 'start.txt'), [
    'changeBg:local.png', 'changeBg:__shared/lib/copy.png', 'changeBg:__shared/lib/shared.png', 'changeBg:__shared/other/no.png',
    'changeBg:http://127.0.0.1:8080/webvideo-shared/x.png', 'changeBg:https://example.com/x.png', 'changeBg:{name}.png',
    'changeBg:../outside.png', 'changeBg:bad%GG.png', 'changeBg:folder /x.png', 'changeBg:escape/secret.png',
  ].join('\n'));
  const result = value(await f.check({ checkModelDetails: false }));
  const statuses = new Set(result.dependencies.map((d) => d.status));
  for (const expected of ['ok_project', 'ok_materialized_shared', 'ok_shared_library', 'unauthorized_shared_library', 'offline_http_reference',
    'external_url', 'dynamic_variable', 'unsafe_path', 'ambiguous_windows_path']) assert.ok(statuses.has(expected), expected);
  if (junctionCreated) assert.equal(result.dependencies.find((d) => d.reference === 'escape/secret.png')?.status, 'unsafe_path');
  assert.ok(!JSON.stringify(result).includes(f.base));
});

test('checks Cubism 3/2 core files and real motion and expression keys; aggregate keys remain conservative', async (t) => {
  const f = await fixture(t);
  await asset(f.project, 'figure', 'modern/model.json', JSON.stringify({ FileReferences: { Moc: 'model.moc3', Textures: ['missing.png', 'data:image/png;base64,AA=='], Motions: { Run: [{ File: 'run.motion3.json' }] }, Expressions: [{ Name: 'Smile', File: 'smile.exp3.json' }] } }));
  await asset(f.project, 'figure', 'modern/model.moc3');
  await asset(f.project, 'figure', 'old/model.json', JSON.stringify({ model: 'missing.moc', textures: [], motions: { Idle: [{ file: 'idle.mtn' }] }, expressions: [{ name: 'Happy', file: 'happy.exp.json' }] }));
  await asset(f.project, 'figure', 'aggregate.wmdl', JSON.stringify({ modelRelativePath: 'game/figure/modern/model.json' }));
  await writeFile(path.join(f.scene, 'start.txt'), ['changeFigure:game/figure/modern/model.json -motion=Run -expression=Smile',
    'changeFigure:modern/model.json?type=live2d -motion=Bad -expression=Missing', 'changeFigure:old/model.json -motion=Idle -expression=Bad',
    'changeFigure:aggregate.wmdl -motion=Unknown -expression=Unknown'].join('\n'));
  const result = value(await f.check());
  assert.equal(result.modelCheck.inspectedModelCount, 3);
  assert.equal(result.modelCheck.missingMotionCount, 1); assert.equal(result.modelCheck.missingExpressionCount, 2);
  assert.equal(result.modelCheck.issues.filter((i) => i.kind === 'missing_core_file' && i.modelPath === 'modern/model.json').length, 1);
  assert.equal(result.modelCheck.issues.some((i) => i.kind === 'unsafe_model_dependency'), false);
  assert.ok(result.modelCheck.issues.some((i) => i.kind === 'unchecked_aggregate_model'));
  assert.ok(!JSON.stringify(result).includes(f.base));
});

test('dynamic model keys and LoveLive 3D keys remain explicitly unchecked', async (t) => {
  const f = await fixture(t);
  await asset(f.project, 'figure', 'model.json', JSON.stringify({ FileReferences: { Moc: 'model.moc3', Textures: [], Motions: { Run: [] }, Expressions: [] } }));
  await asset(f.project, 'figure', 'model.moc3');
  await writeFile(path.join(f.scene, 'start.txt'), 'changeFigure:model.json -motion={move} -expression={face}');
  const dynamic = value(await f.check()); assert.equal(dynamic.modelCheck.uncheckedCount, 2);
  assert.equal(dynamic.modelCheck.issues.every((i) => i.kind === 'unchecked_dynamic_key'), true);
  await writeFile(path.join(f.project, 'webgal-engine.json'), JSON.stringify({ id: 'webgal-lovelive.lovelive' }));
  await writeFile(path.join(f.scene, 'start.txt'), 'changeFigure:3d:hero -motion=Run -expression=Smile\nchangeFigure:head/config.json+body/config.json -motion=Wave -expression=3d:happy');
  const love = value(await f.check()); assert.equal(love.analysisScope.engineFamily, 'lovelive');
  assert.equal(love.modelCheck.uncheckedCount, 4); assert.equal(love.modelCheck.issues.every((i) => i.kind === 'unchecked_lovelive_3d'), true);
});

test('model issues report truncation and continue independently of dependency pagination', async (t) => {
  const f = await fixture(t);
  await asset(f.project, 'figure', 'model.json', JSON.stringify({ FileReferences: { Moc: 'model.moc3', Textures: [], Motions: { Run: [] }, Expressions: [] } }));
  await asset(f.project, 'figure', 'model.moc3');
  await writeFile(path.join(f.scene, 'start.txt'), Array.from({ length: 205 }, (_, i) => `changeFigure:model.json -motion=Missing${i}`).join('\n'));

  const first = value(await f.check({ limit: 1 }));
  assert.equal(first.dependencies.length, 1);
  assert.equal(first.modelCheck.modelIssuesTotal, 205);
  assert.equal(first.modelCheck.issues.length, 200);
  assert.equal(first.modelCheck.modelIssuesTruncated, true);
  assert.equal(first.modelCheck.nextModelIssuesOffset, 200);
  assert.equal(first.modelCheck.checkTruncated, false);

  const second = value(await f.check({ offset: 1, limit: 1, modelIssuesOffset: first.modelCheck.nextModelIssuesOffset }));
  assert.equal(second.dependencies.length, 0);
  assert.equal(second.modelCheck.modelIssuesTotal, 205);
  assert.equal(second.modelCheck.issues.length, 5);
  assert.equal(second.modelCheck.issues[0].key, 'Missing200');
  assert.equal(second.modelCheck.modelIssuesTruncated, false);
  assert.equal(second.modelCheck.nextModelIssuesOffset, undefined);
  assert.equal(second.modelCheck.checkTruncated, false);
});
