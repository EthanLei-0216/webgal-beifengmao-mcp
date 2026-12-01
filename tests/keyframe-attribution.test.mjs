import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseWebgalScript } from '../dist/webgal/script-parser.js';
import { collectTimelinesForTarget, attributeTimelinesAtOffset } from '../dist/webgal/keyframe-attribution.js';

// Bytes mirror the bundled WebGAL Template game/animation assets.
const SHAKE = [
  { position: { x: 0, y: 0 }, duration: 0 },
  { position: { x: -100, y: 0 }, duration: 250 },
  { position: { x: 100, y: 0 }, duration: 500 },
  { position: { x: 0, y: 0 }, duration: 250 },
];
const MOVE_FRONT_AND_BACK = [
  { scale: { x: 1, y: 1 }, duration: 0 },
  { scale: { x: 1.15, y: 1.15 }, duration: 500 },
  { scale: { x: 1, y: 1 }, duration: 500 },
];

async function project(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'webgal-keyframe-'));
  await mkdir(path.join(dir, 'game', 'animation'), { recursive: true });
  await writeFile(path.join(dir, 'game', 'animation', 'shake.json'), JSON.stringify(SHAKE));
  await writeFile(path.join(dir, 'game', 'animation', 'move-front-and-back.json'), JSON.stringify(MOVE_FRONT_AND_BACK));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function collect(source, dir, rowIndex = -1) {
  const statements = parseWebgalScript(source).statements;
  return collectTimelinesForTarget(statements, statements.at(rowIndex), dir, 'start.txt');
}
const at = (timeline, ms, active = []) => attributeTimelinesAtOffset([timeline], ms, active)[0];

test('bundled shake and move-front-and-back use cumulative frame durations and endpoint easing', async (t) => {
  const dir = await project(t);
  const [shake, move] = await collect('setAnimation:shake -target=fig-center -next\nsetAnimation:move-front-and-back -target=bg-main -next\nsay:Look;', dir);
  assert.equal(shake.animationFile, 'game/animation/shake.json');
  assert.equal(shake.totalDurationMs, 1000);
  assert.equal(move.totalDurationMs, 1000);
  assert.equal(shake.triggerScope, 'current_beat');
  assert.equal(at(shake, -1).phase, 'before_start');
  assert.equal(at(shake, 0).phase, 'at_keyframe');
  assert.equal(at(shake, 0).interpolationModel, 'exact_endpoint');
  assert.deepEqual(at(shake, 500, [{ key: 'shake', targetKey: 'fig-center' }]).fromKeyframe.properties.position, { x: -100, y: 0 });
  const middle = at(shake, 500, [{ key: 'shake', targetKey: 'fig-center' }]);
  assert.equal(middle.phase, 'interpolating');
  assert.equal(middle.interpolationModel, 'nominal_linear_interval_only');
  assert.equal(middle.nominalLinearProgress, 0.5);
  assert.equal(middle.runtimeAnimationActive, true);
  assert.equal(middle.toKeyframe.atMs, 750);
  assert.equal(middle.editTarget.keyframeRange, 'keyframes[1..2] (250ms-750ms)');
  assert.equal(at(shake, 1000).phase, 'at_keyframe');
  assert.equal(at(shake, 1001).phase, 'after_end');
  const moveMiddle = at(move, 750);
  assert.equal(moveMiddle.phase, 'interpolating');
  assert.equal(moveMiddle.nominalLinearProgress, 0.5);
  assert.deepEqual(moveMiddle.toKeyframe.properties.scale, { x: 1, y: 1 });
});

test('inline animation, transform, and MyGO multi-point camera report nominal intervals', async (t) => {
  const dir = await project(t);
  const inline = JSON.stringify([{ alpha: 0, duration: 0 }, { alpha: 1, duration: 400, ease: 'easeInOut' }]);
  const camera = JSON.stringify({ scope: 'stage', action: 'move', objects: { hero: {} },
    points: [{ zoom: 1.2, x: 0.4, y: 0.5, duration: 800, ease: 'easeIn', focus: 'figure', target: 'hero', height: 0.6 },
      { zoom: 1, x: 0.5, y: 0.5, duration: 200, ease: 'easeOut' }] });
  const source = `setTempAnimation:${inline} -target=fig-center -next\nsetTransform:{"alpha":0.5} -target=bg-main -duration=200 -ease=easeOut -next\nsetCamera:${camera} -next\nsay:Look;`;
  const [temp, transform, track] = await collect(source, dir);
  assert.equal(at(temp, 200).toKeyframe.ease, 'easeInOut');
  assert.equal(at(temp, 200).nominalLinearProgress, 0.5);
  assert.equal(at(transform, 100).phase, 'interpolating');
  assert.equal(at(transform, 100).toKeyframe.ease, 'easeOut');
  assert.equal(at(transform, 200).phase, 'at_keyframe');
  assert.equal(track.targetKey, 'camera:hero');
  assert.equal(track.totalDurationMs, 1000);
  const cameraFirst = at(track, 400, [{ key: 'camera:hero', targetKey: 'hero' }]);
  assert.equal(cameraFirst.phase, 'interpolating');
  assert.equal(cameraFirst.toKeyframe.ease, 'easeIn');
  assert.equal(cameraFirst.toKeyframe.properties.height, 0.6);
  assert.equal(cameraFirst.editTarget.keyframeRange, 'points[0] (0ms-800ms)');
  assert.equal(cameraFirst.runtimeAnimationActive, true);
  const cameraSecond = at(track, 900);
  assert.equal(cameraSecond.nominalLinearProgress, 0.5);
  assert.equal(cameraSecond.editTarget.keyframeRange, 'points[1] (800ms-1000ms)');
});

test('prior statement scope, 16-declaration cap, missing and malformed assets', async (t) => {
  const dir = await project(t);
  const prior = await collect('setAnimation:shake -target=fig-center\nsay:Later;', dir);
  assert.equal(prior.length, 1);
  assert.equal(prior[0].triggerScope, 'prior_statement');
  const lines = Array.from({ length: 20 }, (_, index) => `setTransform:{"x":${index}} -target=obj-${index} -duration=100 -next`);
  const capped = await collect([...lines, 'say:Now;'].join('\n'), dir);
  assert.equal(capped.length, 16);
  assert.equal(capped[0].sourceLine, 5);
  const missing = await collect('setAnimation:missing -target=fig-center -next\nsay:Later;', dir);
  assert.equal(at(missing[0], 250).phase, 'unbounded_or_unknown');
  assert.match(missing[0].note, /missing/i);
  await writeFile(path.join(dir, 'game', 'animation', 'broken.json'), '{oops');
  const broken = await collect('setAnimation:broken -target=fig-center -next\nsay:Later;', dir);
  assert.equal(at(broken[0], 250).phase, 'unbounded_or_unknown');
  assert.match(broken[0].note, /parsed/i);
});

test('current beat includes explicit next and auto-continuation but leaves blocking animations prior', async (t) => {
  const dir = await project(t);
  const withNext = await collect('setAnimation:shake -target=fig-center -next\nbgm:theme.ogg\nsay:Now;', dir);
  assert.equal(withNext[0].triggerScope, 'current_beat');
  const blocking = await collect('setTransform:{"alpha":0.5} -target=fig-center -duration=500\nsay:Later;', dir);
  assert.equal(blocking[0].triggerScope, 'prior_statement');
  const camera = await collect('setCamera:{"scope":"stage","action":"move","points":[{"duration":500,"zoom":1.2}]}\nsay:Later;', dir);
  assert.equal(camera[0].triggerScope, 'prior_statement');
  const itself = await collect('setAnimation:shake -target=fig-center', dir);
  assert.equal(itself[0].triggerScope, 'current_beat');
});

test('unsafe named animation path is rejected, never read outside the project animation boundary', async (t) => {
  const dir = await project(t);
  await assert.rejects(collect('setAnimation:../secret -target=fig-center -next\nsay:Later;', dir));
  await assert.rejects(collect('setAnimation:C:/host/file -target=fig-center -next\nsay:Later;', dir));
});

test('enter/exit fade keys (-softin/-softoff) do not satisfy setAnimation runtimeAnimationActive', async (t) => {
  const dir = await project(t);
  const [shake] = await collect('setAnimation:shake -target=fig-center -next\nsay:Look;', dir);
  assert.equal(at(shake, 350, [{ key: 'fig-center-softin', targetKey: 'fig-center' }]).runtimeAnimationActive, false);
  assert.equal(at(shake, 350, [{ key: 'fig-center-softoff', targetKey: 'fig-center' }]).runtimeAnimationActive, false);
  assert.equal(at(shake, 350, [{ key: 'fig-center-shake-1000', targetKey: 'fig-center' }]).runtimeAnimationActive, true);
});
