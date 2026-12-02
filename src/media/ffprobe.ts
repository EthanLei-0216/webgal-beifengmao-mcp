import { execFile } from 'node:child_process';
import path from 'node:path';
import type { ConfigState } from '../config/index.js';
import { createPathAuthorizer, sanitizeLocalHttpText } from '../security/index.js';

export type FfprobeRunner = (ffprobePath: string, filePath: string, timeoutMs: number) => Promise<string>;
export type MediaProbe = {
  ffprobeAvailable: boolean;
  probeStatus: 'ok' | 'probe_unavailable' | 'invalid_media';
  format?: { formatName?: string; durationSec?: number; sizeBytes?: number; bitRateBps?: number };
  videoStreams: Array<{ codecName?: string; profile?: string; width?: number; height?: number; pixFmt?: string;
    fps?: number; nbFrames?: number; durationSec?: number; colorRange?: string; colorSpace?: string;
    colorTransfer?: string; colorPrimaries?: string; hasAlpha: boolean }>;
  audioStreams: Array<{ codecName?: string; sampleRateHz?: number; channels?: number; channelLayout?: string;
    durationSec?: number; bitRateBps?: number }>;
  subtitleStreams: Array<{ codecName?: string; language?: string; title?: string }>;
  notices: string[];
  error?: string;
};

export function defaultFfprobeRunner(ffprobePath: string, filePath: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', filePath],
      { shell: false, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function number(value: unknown, integer = false): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && (!integer || Number.isSafeInteger(n)) ? n : undefined;
}
function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.+()\-]{1,100}$/.test(value) ? value : undefined;
}
function formatName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.+(),\-]{1,100}$/.test(value) ? value : undefined;
}
function profileName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9 ._+():\-]{1,100}$/.test(value) ? value : undefined;
}
function safeTitle(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) return undefined;
  if (path.isAbsolute(value) || path.win32.isAbsolute(value) || /[A-Za-z]:[\\/]|\\\\/.test(value)) return undefined;
  return sanitizeLocalHttpText(value).slice(0, 200);
}
function rate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,10})\/(\d{1,10})$/.exec(value);
  if (!match) return undefined;
  const n = Number(match[1]); const d = Number(match[2]);
  return d > 0 && n > 0 && Number.isFinite(n / d) ? n / d : undefined;
}

export function parseExportProbeOutput(stdout: string): MediaProbe {
  let payload: Record<string, unknown> | undefined;
  try { payload = object(JSON.parse(stdout)); } catch { /* Invalid ffprobe output. */ }
  if (!payload || !Array.isArray(payload.streams)) return {
    ffprobeAvailable: true, probeStatus: 'invalid_media', videoStreams: [], audioStreams: [], subtitleStreams: [],
    notices: [], error: 'ffprobe returned invalid media metadata',
  };
  const format = object(payload.format);
  const videoStreams: MediaProbe['videoStreams'] = [];
  const audioStreams: MediaProbe['audioStreams'] = [];
  const subtitleStreams: MediaProbe['subtitleStreams'] = [];
  const notices: string[] = [];
  for (const raw of payload.streams) {
    const stream = object(raw);
    if (!stream) continue;
    if (stream.codec_type === 'video') {
      const codecName = identifier(stream.codec_name);
      const pixFmt = identifier(stream.pix_fmt);
      const tags = object(stream.tags);
      const hasAlpha = tags?.ALPHA_MODE === '1' || tags?.alpha_mode === '1'
        || /^(?:yuva|rgba|argb|bgra|abgr|gbrap)/i.test(pixFmt ?? '');
      videoStreams.push({ ...(codecName ? { codecName } : {}),
        ...(profileName(stream.profile) ? { profile: profileName(stream.profile) } : {}),
        ...(number(stream.width, true) !== undefined ? { width: number(stream.width, true) } : {}),
        ...(number(stream.height, true) !== undefined ? { height: number(stream.height, true) } : {}),
        ...(pixFmt ? { pixFmt } : {}),
        ...(rate(stream.avg_frame_rate) ?? rate(stream.r_frame_rate) ? { fps: rate(stream.avg_frame_rate) ?? rate(stream.r_frame_rate) } : {}),
        ...(number(stream.nb_frames, true) !== undefined ? { nbFrames: number(stream.nb_frames, true) } : {}),
        ...(number(stream.duration) !== undefined ? { durationSec: number(stream.duration) } : {}),
        ...(identifier(stream.color_range) ? { colorRange: identifier(stream.color_range) } : {}),
        ...(identifier(stream.color_space) ? { colorSpace: identifier(stream.color_space) } : {}),
        ...(identifier(stream.color_transfer) ? { colorTransfer: identifier(stream.color_transfer) } : {}),
        ...(identifier(stream.color_primaries) ? { colorPrimaries: identifier(stream.color_primaries) } : {}),
        hasAlpha });
      if (codecName === 'h264' && pixFmt === 'rgb24') {
        notices.push('Lossless x264rgb may not play in the built-in Windows player; FFmpeg, Bilibili, and Premiere can read it');
      }
    } else if (stream.codec_type === 'audio') {
      audioStreams.push({ ...(identifier(stream.codec_name) ? { codecName: identifier(stream.codec_name) } : {}),
        ...(number(stream.sample_rate, true) !== undefined ? { sampleRateHz: number(stream.sample_rate, true) } : {}),
        ...(number(stream.channels, true) !== undefined ? { channels: number(stream.channels, true) } : {}),
        ...(identifier(stream.channel_layout) ? { channelLayout: identifier(stream.channel_layout) } : {}),
        ...(number(stream.duration) !== undefined ? { durationSec: number(stream.duration) } : {}),
        ...(number(stream.bit_rate, true) !== undefined ? { bitRateBps: number(stream.bit_rate, true) } : {}) });
    } else if (stream.codec_type === 'subtitle') {
      const tags = object(stream.tags);
      subtitleStreams.push({ ...(identifier(stream.codec_name) ? { codecName: identifier(stream.codec_name) } : {}),
        ...(identifier(tags?.language) ? { language: identifier(tags?.language) } : {}),
        ...(safeTitle(tags?.title) ? { title: safeTitle(tags?.title) } : {}) });
    }
  }
  return { ffprobeAvailable: true, probeStatus: 'ok',
    format: { ...(formatName(format?.format_name) ? { formatName: formatName(format?.format_name) } : {}),
      ...(number(format?.duration) !== undefined ? { durationSec: number(format?.duration) } : {}),
      ...(number(format?.size, true) !== undefined ? { sizeBytes: number(format?.size, true) } : {}),
      ...(number(format?.bit_rate, true) !== undefined ? { bitRateBps: number(format?.bit_rate, true) } : {}) },
    videoStreams, audioStreams, subtitleStreams, notices };
}

/** Probe only with the authorized executable bundled beneath installRoot. */
export async function probeExportMediaFile(filePath: string, state: ConfigState,
  options: { audioProbeRunner?: FfprobeRunner; timeoutMs?: number } = {}): Promise<MediaProbe> {
  let ffprobePath: string;
  try { ffprobePath = await createPathAuthorizer(state).installFfprobePath(); }
  catch { return { ffprobeAvailable: false, probeStatus: 'probe_unavailable', videoStreams: [], audioStreams: [], subtitleStreams: [], notices: [] }; }
  try { return parseExportProbeOutput(await (options.audioProbeRunner ?? defaultFfprobeRunner)(ffprobePath, filePath, options.timeoutMs ?? 10_000)); }
  catch { return { ffprobeAvailable: true, probeStatus: 'invalid_media', videoStreams: [], audioStreams: [], subtitleStreams: [], notices: [], error: 'ffprobe could not inspect this media file' }; }
}
