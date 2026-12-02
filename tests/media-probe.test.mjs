import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseExportProbeOutput, probeExportMediaFile } from '../dist/media/ffprobe.js';
import { verifySrtFile } from '../dist/export/service.js';

async function fixture(t, withProbe = true) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-media-probe-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), install = path.join(base, 'install'), exported = path.join(base, 'exports');
  await mkdir(path.join(install, 'video-export', 'bin'), { recursive: true });
  await mkdir(exported);
  const executable = path.join(install, 'video-export', 'bin', 'ffprobe.exe');
  if (withProbe) await writeFile(executable, 'placeholder');
  const file = path.join(exported, 'movie.mp4');
  await writeFile(file, 'media');
  const state = { status: 'configured', config: { projectRoots: [{ id: 'p', kind: 'project', path: exported }],
    installRoot: install, sharedAssetRoots: [], exportRoots: [{ id: 'out', path: exported }] } };
  return { base, install, exported, executable, file, state };
}

test('media probe uses only bundled ffprobe, rejects missing or linked executable, and never returns host paths', async (t) => {
  const f = await fixture(t);
  const metadata = JSON.stringify({ format: { filename: f.file, duration: '2.5', size: '100', bit_rate: '128000' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' },
      { codec_type: 'subtitle', codec_name: 'mov_text', tags: { language: 'eng', title: `at ${f.file}` } }] });
  const calls = [];
  const result = await probeExportMediaFile(f.file, f.state, { audioProbeRunner: async (...args) => { calls.push(args); return metadata; } });
  assert.equal(result.probeStatus, 'ok');
  assert.equal(result.videoStreams[0].fps, 30);
  assert.equal(result.audioStreams[0].sampleRateHz, 48000);
  assert.equal(result.subtitleStreams[0].codecName, 'mov_text');
  assert.equal(result.subtitleStreams[0].title, undefined);
  assert.deepEqual(calls[0], [f.executable, f.file, 10000]);
  assert.doesNotMatch(JSON.stringify(result), /webgal-media-probe-|ffprobe\.exe|filename/);
  const absent = await fixture(t, false);
  let ran = false;
  const noProbe = await probeExportMediaFile(absent.file, absent.state, { audioProbeRunner: async () => { ran = true; return metadata; } });
  assert.equal(noProbe.probeStatus, 'probe_unavailable'); assert.equal(ran, false);
  await rm(f.executable);
  try {
    await symlink(process.execPath, f.executable, 'file');
    assert.equal((await probeExportMediaFile(f.file, f.state)).probeStatus, 'probe_unavailable');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('File symlink creation needs host privilege; resolver symlink behavior is covered by path-security tests');
  }
});

test('all streams parse with alpha tags, alpha pixel formats, FPS fallback, and x264rgb notice', () => {
  const parsed = parseExportProbeOutput(JSON.stringify({ format: { format_name: 'mov,mp4', duration: '3.2', size: '4096', bit_rate: '1000', filename: 'C:\\private\\leak.mov' },
    streams: [
      { codec_type: 'video', codec_name: 'prores', profile: '4444', width: 1920, height: 1080, pix_fmt: 'yuva444p10le', avg_frame_rate: '0/0', r_frame_rate: '60/1', nb_frames: '192', duration: '3.2', color_range: 'tv', color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709' },
      { codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p', tags: { alpha_mode: '1' } },
      { codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p' },
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'rgb24' },
      { codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '44100', channels: 2, channel_layout: 'stereo', duration: '3.2', bit_rate: '1411200' },
      { codec_type: 'subtitle', codec_name: 'mov_text', tags: { language: 'eng', title: 'English' } },
    ] }));
  assert.equal(parsed.format.durationSec, 3.2);
  assert.equal(parsed.format.formatName, 'mov,mp4');
  assert.equal(parsed.videoStreams[0].fps, 60);
  assert.equal(parsed.videoStreams[0].hasAlpha, true);
  assert.equal(parsed.videoStreams[1].hasAlpha, true);
  assert.equal(parsed.videoStreams[2].hasAlpha, false);
  assert.equal(parsed.videoStreams[3].hasAlpha, false);
  assert.equal(parsed.audioStreams[0].bitRateBps, 1411200);
  assert.equal(parsed.subtitleStreams[0].title, 'English');
  assert.ok(parsed.notices.some((n) => n.includes('x264rgb')));
  assert.doesNotMatch(JSON.stringify(parsed), /private|filename/);
  assert.equal(parseExportProbeOutput('bad').probeStatus, 'invalid_media');
});

test('SRT parser verifies UTF-8, cue count, blocks, and monotonically ordered times', async (t) => {
  const f = await fixture(t, false), file = path.join(f.exported, 'dialogue.srt');
  await writeFile(file, '1\n00:00:00,000 --> 00:00:01,000\nHello\n\n2\n00:00:01,100 --> 00:00:02,000\nWorld\n');
  assert.deepEqual(await verifySrtFile(file, 2), { status: 'passed', cueCount: 2, firstCueStartSec: 0,
    lastCueEndSec: 2, malformedBlocks: 0, nonMonotonicCount: 0 });
  assert.equal((await verifySrtFile(file, 3)).status, 'failed');
  await writeFile(file, '1\n00:00:02,000 --> 00:00:01,000\nBad\n');
  assert.equal((await verifySrtFile(file)).malformedBlocks, 1);
  await writeFile(file, '1\n00:00:02,000 --> 00:00:03,000\nLate\n\n2\n00:00:01,000 --> 00:00:02,000\nEarly\n');
  assert.equal((await verifySrtFile(file)).nonMonotonicCount, 1);
  await writeFile(file, Buffer.from([0xff, 0xfe]));
  assert.match((await verifySrtFile(file)).error, /UTF-8/);
  await writeFile(file, '');
  assert.equal((await verifySrtFile(file)).status, 'failed');
});
