import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { copyFile, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPathAuthorizer, PathSecurityError } from '../dist/security/index.js';
import { extractAudioReferences, probeReferencedAudioFiles } from '../dist/preview/audio-probe.js';
import { parseWebgalScript } from '../dist/webgal/script-parser.js';

async function fixture(t, bundledProbe = true) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-audio-probe-'));
  const root = await realpath(raw);
  t.after(() => rm(raw, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const install = path.join(root, 'install');
  const shared = path.join(root, 'shared');
  await Promise.all([
    mkdir(path.join(project, 'game', 'bgm'), { recursive: true }),
    mkdir(path.join(project, 'game', 'vocal'), { recursive: true }),
    mkdir(path.join(install, 'video-export', 'bin'), { recursive: true }),
    mkdir(shared),
  ]);
  await Promise.all([
    writeFile(path.join(project, 'game', 'bgm', 'theme.ogg'), 'audio'),
    writeFile(path.join(project, 'game', 'vocal', 'voice.ogg'), 'audio'),
    writeFile(path.join(project, 'game', 'vocal', 'hit.ogg'), 'audio'),
    writeFile(path.join(shared, 'shared.ogg'), 'audio'),
  ]);
  const executable = path.join(install, 'video-export', 'bin', 'ffprobe.exe');
  if (bundledProbe) await writeFile(executable, 'test executable placeholder');
  const config = { projectRoots: [{ id: 'project', kind: 'project', path: project }],
    installRoot: install, sharedAssetRoots: [{ id: 'shared', libraryId: 'lib', path: shared }], exportRoots: [] };
  return { root, project, install, shared, executable, configState: { status: 'configured', config } };
}

const scene = (text) => parseWebgalScript(text).statements;
const goodMedia = JSON.stringify({
  streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'opus',
    sample_rate: '48000', channels: 2, channel_layout: 'stereo' }],
  format: { filename: 'C:\\Users\\private\\secret.ogg', duration: '2.500', bit_rate: '128000', size: '4096' },
});

test('audio references follow reached statements, voice shorthand, categories, order, and eight-file cap', () => {
  const statements = scene([
    'bgm:theme.ogg;', 'Alice:Hi -voice.ogg;', 'playEffect:hit.ogg;',
    'bgm:theme.ogg;', 'bgm:none;', 'playEffect:none;', 'Alice:No audio;',
    'bgm:2.ogg;', 'bgm:3.ogg;', 'bgm:4.ogg;', 'bgm:5.ogg;', 'bgm:6.ogg;', 'bgm:7.ogg;', 'bgm:8.ogg;',
  ].join('\n'));
  assert.deepEqual(extractAudioReferences(statements, 3), [
    { channel: 'bgm', category: 'bgm', ref: 'theme.ogg' },
    { channel: 'vocal', category: 'vocal', ref: 'voice.ogg' },
    { channel: 'se', category: 'vocal', ref: 'hit.ogg' },
  ]);
  assert.equal(extractAudioReferences(statements, 99).length, 8);
  assert.deepEqual(extractAudioReferences(statements, 0), []);
});

test('install ffprobe is a fixed authorized file with no system PATH fallback or symlink target', async (t) => {
  const f = await fixture(t);
  const authorizer = createPathAuthorizer(f.configState);
  assert.equal(await authorizer.installFfprobePath(), await realpath(f.executable));
  await assert.rejects(createPathAuthorizer({ status: 'configured', config: { ...f.configState.config, installRoot: undefined } }).installFfprobePath(), PathSecurityError);
  await assert.rejects(createPathAuthorizer({ status: 'unconfigured' }).installFfprobePath(), PathSecurityError);
  const absent = await fixture(t, false);
  await assert.rejects(createPathAuthorizer(absent.configState).installFfprobePath(), PathSecurityError);
  await rm(f.executable);
  try {
    await symlink(process.execPath, f.executable, 'file');
    await assert.rejects(authorizer.installFfprobePath(), PathSecurityError);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('Windows file symlink skipped: EPERM; path resolver symlink checks are covered in path-security tests');
  }
});

test('probe extracts only safe audio metadata and never returns ffprobe filename, executable path, or host path', async (t) => {
  const f = await fixture(t);
  const calls = [];
  const result = await probeReferencedAudioFiles(scene('bgm:theme.ogg;\nAlice:Hi -voice.ogg;\nplayEffect:hit.ogg;'),
    3, f.project, f.configState, { audioProbeRunner: async (...args) => { calls.push(args); return goodMedia; } });
  assert.equal(result.ffprobeAvailable, true);
  assert.deepEqual(result.files.map((file) => [file.channel, file.category, file.probeStatus]), [
    ['bgm', 'bgm', 'ok'], ['vocal', 'vocal', 'ok'], ['se', 'vocal', 'ok'],
  ]);
  assert.equal(result.files[0].codecName, 'opus');
  assert.equal(result.files[0].sampleRateHz, 48000);
  assert.equal(result.files[0].durationSec, 2.5);
  assert.equal(result.files[0].bitRateBps, 128000);
  assert.equal(result.files[0].sizeBytes, 4096);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([probe, file, timeout]) => probe === f.executable && path.isAbsolute(file) && timeout === 5000));
  assert.doesNotMatch(JSON.stringify(result), /secret\.ogg|ffprobe\.exe|webgal-audio-probe-|[A-Za-z]:\\\\Users/);
  const streamDuration = await probeReferencedAudioFiles(scene('bgm:theme.ogg;'), 1, f.project, f.configState,
    { audioProbeRunner: async () => JSON.stringify({ streams: [{ codec_type: 'audio', duration: '3.25' }], format: { duration: 'N/A' } }) });
  assert.equal(streamDuration.files[0].durationSec, 3.25);
});

test('missing bundled ffprobe still checks local existence and never calls a PATH executable', async (t) => {
  const f = await fixture(t, false);
  const statements = scene('bgm:theme.ogg;\nbgm:absent.ogg;');
  let calls = 0;
  const options = { audioProbeRunner: async () => { calls++; return goodMedia; } };
  const absent = await probeReferencedAudioFiles(statements, 2, f.project, f.configState, options);
  assert.equal(absent.ffprobeAvailable, false);
  assert.deepEqual(absent.files.map((file) => file.probeStatus), ['probe_unavailable', 'missing']);
  const noRoot = await probeReferencedAudioFiles(statements, 2, f.project,
    { status: 'configured', config: { ...f.configState.config, installRoot: undefined } }, options);
  assert.equal(noRoot.ffprobeAvailable, false);
  assert.deepEqual(noRoot.files.map((file) => file.probeStatus), ['probe_unavailable', 'missing']);
  assert.equal(calls, 0);
});

test('shared materialized copy wins; authorized library resolves; unknown library is missing and unauthorized', async (t) => {
  const f = await fixture(t);
  const materialized = path.join(f.project, 'game', 'vocal', '__shared', 'lib');
  await mkdir(materialized, { recursive: true });
  await writeFile(path.join(materialized, 'copy.ogg'), 'copy');
  const statements = scene('playEffect:__shared/lib/copy.ogg;\nplayEffect:__shared/lib/shared.ogg;\nplayEffect:__shared/other/no.ogg;');
  const result = await probeReferencedAudioFiles(statements, 3, f.project, f.configState,
    { audioProbeRunner: async () => goodMedia });
  assert.deepEqual(result.files.map((file) => [file.resolvedVia, file.probeStatus]), [
    ['project', 'ok'], ['shared', 'ok'], ['unauthorized', 'missing'],
  ]);
});

test('dynamic and external references skip disk and network; bad files and probe failures report invalid media', async (t) => {
  const f = await fixture(t);
  const skipped = await probeReferencedAudioFiles(scene('bgm:{song}.ogg;\nplayEffect:https://example.invalid/a.ogg;'),
    2, f.project, f.configState, { audioProbeRunner: async () => { throw Error('should not run'); } });
  assert.deepEqual(skipped.files.map((file) => [file.resolvedVia, file.probeStatus]), [
    ['skipped', 'skipped_dynamic'], ['skipped', 'skipped_dynamic'],
  ]);
  assert.equal(skipped.files[1].ref, '[external-reference]');

  const statements = scene('bgm:theme.ogg;\nAlice:Hi -voice.ogg;\nplayEffect:hit.ogg;\nbgm:missing.ogg;');
  const outputs = new Map([
    ['theme.ogg', 'not JSON'],
    ['voice.ogg', JSON.stringify({ streams: [{ codec_type: 'video' }], format: { duration: '4' } })],
    ['hit.ogg', JSON.stringify({ streams: [{ codec_type: 'audio' }], format: { duration: '0' } })],
  ]);
  const result = await probeReferencedAudioFiles(statements, 4, f.project, f.configState,
    { audioProbeRunner: async (_exe, file) => outputs.get(path.basename(file)) });
  assert.deepEqual(result.files.map((file) => file.probeStatus), ['invalid_media', 'invalid_media', 'invalid_media', 'missing']);
  assert.equal(result.files[1].hasAudioStream, false);
  assert.doesNotMatch(JSON.stringify(result), /webgal-audio-probe-|ffprobe\.exe/);
  const processFailure = await probeReferencedAudioFiles(scene('bgm:theme.ogg;'), 1, f.project, f.configState,
    { audioProbeRunner: async () => { throw Error(`cannot open ${f.project}`); } });
  assert.equal(processFailure.files[0].probeStatus, 'invalid_media');
  assert.doesNotMatch(JSON.stringify(processFailure), /webgal-audio-probe-|cannot open/);
});

test('default probe uses execFile arguments without invoking shell metacharacters', async (t) => {
  const f = await fixture(t);
  const sentinelName = `webgal-audio-injection-${randomUUID()}`;
  const sentinel = path.join(process.cwd(), sentinelName);
  t.after(() => rm(sentinel, { recursive: true, force: true }));
  const name = `bad & mkdir ${sentinelName} &.ogg`;
  await writeFile(path.join(f.project, 'game', 'bgm', name), 'audio');
  await copyFile(process.execPath, f.executable);
  const result = await probeReferencedAudioFiles(scene(`bgm:${name};`), 1, f.project, f.configState);
  assert.equal(result.files[0].probeStatus, 'invalid_media');
  await assert.rejects(realpath(sentinel));
  assert.doesNotMatch(JSON.stringify(result), /webgal-audio-probe-|ffprobe\.exe/);
});
