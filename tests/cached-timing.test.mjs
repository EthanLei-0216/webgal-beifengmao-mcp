import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCachedTiming, readCachedTimingInputSchema } from '../dist/tools/cached-timing.js';

const value = (r) => JSON.parse(r.content[0].text);
const hash = (v) => createHash('sha256').update(v).digest('hex');

// Exact WebVideo+ FNV-1a 32-bit fingerprint ("<unpadded_hex>:<length>")
function webVideoFingerprint(lfText) {
  let n = 2166136261;
  for (let i = 0; i < lfText.length; i++) n = Math.imul(n ^ lfText.charCodeAt(i), 16777619);
  return `${(n >>> 0).toString(16)}:${lfText.length}`;
}

async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-timing-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), scene = path.join(project, 'game', 'scene');
  await mkdir(scene, { recursive: true });
  await mkdir(path.join(project, '.webvideo-plus'));
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Test;');
  const startText = '; intro comment\r\nAlice:abcd;\r\nwait:1000;\r\nwait:-500;\r\nchoose:Hint:__wvp_hint_one -defaultChoose=1;\r\nchoose:Hint2:__wvp_hint_two -defaultChoose=1 -wvpHint=2500;\r\nchangeScene:ch2.txt;\r\n';
  const ch2Text = 'Bob:hello;\n; gap comment\nBob:bye;\n';
  const startFile = path.join(scene, 'start.txt');
  const ch2File = path.join(scene, 'ch2.txt');
  await writeFile(startFile, startText);
  await writeFile(ch2File, ch2Text);
  const cacheFile = path.join(project, '.webvideo-plus', 'authoring.json');
  const options = { configState: { status: 'configured', config: { projectRoots: [{ id: 'project', kind: 'project', path: project }], sharedAssetRoots: [], exportRoots: [] } } };
  const read = (scenePath = 'start.txt', extra = {}) => readCachedTiming(readCachedTimingInputSchema.parse({ projectId: 'project', scenePath, ...extra }), options);
  return { base, project, startFile, ch2File, cacheFile, startText, ch2Text, read };
}

test('real WebVideo+ storyTiming & timings caches, lineTimes mapping, staticEstimate and raw sha256 work read-only', async (t) => {
  const f = await fixture(t);
  const startBytes = await readFile(f.startFile);
  const startSha = hash(startBytes);

  // 1. Missing authoring.json -> missing_cache + accurate staticEstimate (chars + non-negative wait + wvpHint default/custom)
  let result = value(await f.read('start.txt'));
  assert.equal(result.cacheStatus, 'missing_cache');
  assert.equal(result.sha256, startSha);
  assert.equal(result.analysisScope.sourceMode, 'saved_scene');
  assert.equal(result.analysisScope.runtimeVerified, false);
  assert.equal(result.analysisScope.parserProfile, 'webgal_4.6.4_beifeng_1.1');
  assert.equal(result.staticEstimate.dialogueCount, 1);
  assert.equal(result.staticEstimate.waitCount, 1); // negative wait:-500 ignored
  assert.equal(result.staticEstimate.singleLineHintCount, 2);
  // 4 chars / 8 cps (0.5) + 1.0s wait + 1.8s default hint + 2.5s custom hint = 5.8s
  assert.equal(result.staticEstimate.estimatedDurationSeconds, 5.8);

  // 2. authoring.json without timing entries -> missing_cache
  await writeFile(f.cacheFile, JSON.stringify({ markers: [{ line: 2, status: 'todo' }] }));
  assert.equal(value(await f.read('start.txt')).cacheStatus, 'missing_cache');

  // 3. Malformed JSON -> invalid_cache
  await writeFile(f.cacheFile, '{');
  assert.equal(value(await f.read('start.txt')).cacheStatus, 'invalid_cache');

  // 4. Real multi-scene WebVideo+ storyTiming format
  const startLf = f.startText.replace(/\r\n/g, '\n');
  const ch2Lf = f.ch2Text.replace(/\r\n/g, '\n');
  const storyCache = {
    storyTiming: {
      analysisVersion: 3,
      fingerprint: webVideoFingerprint(startLf + ch2Lf),
      sourceHash: hash(startLf + ch2Lf),
      createdAt: '2026-11-30T10:00:00.000Z',
      settings: { textSpeed: 50, autoSpeed: 50, mode: 'auto' },
      timing: {
        durationSeconds: 15,
        storyTimeline: {
          schemaVersion: 1,
          rootScene: 'start.txt',
          currentScene: 'start.txt',
          global: true,
          durationSeconds: 15,
          scenes: [
            {
              scene: 'start.txt',
              hash: hash(startLf),
              fingerprint: webVideoFingerprint(startLf),
              startSeconds: 0,
              endSeconds: 10,
              durationSeconds: 10,
              // 0-based physical lines: line 1 comment=null, line 2=0, line 3=1200, line 4=null, line 5=2200, line 6=4000, line 7=6500
              lineTimes: [null, 0, 1200, null, 2200, 4000, 6500],
            },
            {
              scene: 'ch2.txt',
              hash: hash(ch2Lf),
              fingerprint: webVideoFingerprint(ch2Lf),
              startSeconds: 10,
              endSeconds: 15,
              durationSeconds: 5,
              // Story-global ms values for scene 2: line 1=10000, line 2 comment=null, line 3=12500
              lineTimes: [10000, null, 12500],
            },
          ],
        },
      },
    },
  };
  await writeFile(f.cacheFile, JSON.stringify(storyCache));

  // Verify scene 1: comment line skipped, durations computed from nextFinite & scene endSeconds
  result = value(await f.read('start.txt', { startLine: 1, endLine: 5, limit: 2, includeStaticEstimate: false }));
  assert.equal(result.cacheStatus, 'fresh_match');
  assert.equal(result.cachedTiming.analysisVersion, 3);
  assert.equal(result.cachedTiming.settingsVerified, false);
  assert.deepEqual(result.cachedTiming.cachedSettings, { textSpeed: 50, autoSpeed: 50, mode: 'auto' });
  assert.equal(result.cachedTiming.storyDurationSeconds, 15);
  assert.equal(result.cachedTiming.storyGlobal, true);
  assert.equal(result.cachedTiming.sceneStartSeconds, 0);
  assert.equal(result.cachedTiming.sceneEndSeconds, 10);
  assert.equal(result.cachedTiming.sceneDurationSeconds, 10);
  assert.equal(result.lineTimingsTotal, 3); // lines 2, 3, 5 (lines 1 and 4 are null)
  assert.equal(result.lineTimings.length, 2);
  assert.equal(result.nextOffset, 2);
  assert.deepEqual(result.lineTimings[0], { statementId: '2:2', startLine: 2, endLine: 2, startMs: 0, durationMs: 1200 });
  assert.deepEqual(result.lineTimings[1], { statementId: '3:3', startLine: 3, endLine: 3, startMs: 1200, durationMs: 1000 });
  assert.equal(result.staticEstimate, undefined);
  assert.doesNotMatch(JSON.stringify(result), /fingerprint|normalizedSha256|sourceHash|scriptHash|beforeHash|afterHash/);

  // Verify scene 2 in multi-scene story: fresh_match despite different story sourceHash, last line uses story-global endSeconds (15000ms)
  const ch2Result = value(await f.read('ch2.txt', { includeStaticEstimate: false }));
  assert.equal(ch2Result.cacheStatus, 'fresh_match');
  assert.equal(ch2Result.cachedTiming.sceneStartSeconds, 10);
  assert.equal(ch2Result.cachedTiming.sceneEndSeconds, 15);
  assert.equal(ch2Result.cachedTiming.sceneDurationSeconds, 5);
  assert.deepEqual(ch2Result.lineTimings, [
    { statementId: '1:1', startLine: 1, endLine: 1, startMs: 10000, durationMs: 2500 },
    { statementId: '3:3', startLine: 3, endLine: 3, startMs: 12500, durationMs: 2500 },
  ]);

  // 5. Stale storyTiming + fresh timings[scene] -> prefers fresh timings[scene] and warns on old analysisVersion
  storyCache.storyTiming.timing.storyTimeline.scenes[1].hash = '0'.repeat(64);
  storyCache.timings = {
    'ch2.txt': {
      analysisVersion: 2,
      fingerprint: webVideoFingerprint(ch2Lf),
      sourceHash: hash(ch2Lf),
      createdAt: '2026-11-30T11:00:00.000Z',
      timing: {
        durationSeconds: 4,
        lineTimes: [0, null, 1500],
      },
    },
  };
  await writeFile(f.cacheFile, JSON.stringify(storyCache));
  const fallback = value(await f.read('ch2.txt', { includeStaticEstimate: false }));
  assert.equal(fallback.cacheStatus, 'fresh_match');
  assert.equal(fallback.cachedTiming.analysisVersion, 2);
  assert.ok(fallback.warnings.some((w) => w.includes('analysisVersion 2')));
  assert.deepEqual(fallback.lineTimings, [
    { statementId: '1:1', startLine: 1, endLine: 1, startMs: 0, durationMs: 1500 },
    { statementId: '3:3', startLine: 3, endLine: 3, startMs: 1500, durationMs: 2500 },
  ]);

  // 6. Stale hash/fingerprint -> stale_script_changed
  delete storyCache.timings;
  await writeFile(f.cacheFile, JSON.stringify(storyCache));
  const stale = value(await f.read('ch2.txt', { includeStaticEstimate: false }));
  assert.equal(stale.cacheStatus, 'stale_script_changed');
  assert.ok(stale.warnings.some((w) => w.includes('different saved script')));

  // Verify zero mutation of saved scene
  assert.equal(hash(await readFile(f.startFile)), startSha);
});

test('timing refuses unconfigured and unauthorized paths', async (t) => {
  const f = await fixture(t);
  const input = readCachedTimingInputSchema.parse({ projectId: 'project', scenePath: 'start.txt' });
  assert.equal(value(await readCachedTiming(input, { configState: { status: 'unconfigured' } })).errorCode, 'UNCONFIGURED');
  assert.equal(value(await f.read('../outside.txt')).errorCode, 'SCENE_NOT_FOUND');
});
