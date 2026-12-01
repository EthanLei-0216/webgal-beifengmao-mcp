import { execFile } from 'node:child_process';
import type { ConfigState } from '../config/index.js';
import { createPathAuthorizer, PathSecurityError, resolveToolInputPath, sanitizeLocalHttpText } from '../security/index.js';
import type { DiscoveryOptions } from '../tools/project-discovery.js';
import { hasRuntimeVariable, type Statement } from '../webgal/script-parser.js';

export type AudioReference = {
  channel: 'bgm' | 'vocal' | 'se';
  category: 'bgm' | 'vocal';
  ref: string;
};

export type ProbedAudioFile = AudioReference & {
  resolvedVia: 'project' | 'shared' | 'missing' | 'unauthorized' | 'skipped';
  probeStatus: 'ok' | 'missing' | 'invalid_media' | 'probe_unavailable' | 'skipped_dynamic';
  hasAudioStream?: boolean;
  codecName?: string;
  sampleRateHz?: number;
  channels?: number;
  channelLayout?: string;
  durationSec?: number;
  bitRateBps?: number;
  sizeBytes?: number;
  error?: string;
};

export type AudioProbeResult = { ffprobeAvailable: boolean; files: ProbedAudioFile[] };

function referenceOf(statement: Statement): AudioReference | undefined {
  let ref: string | undefined;
  let channel: AudioReference['channel'];
  let category: AudioReference['category'];
  if (statement.command === 'bgm') {
    ref = statement.content;
    channel = 'bgm';
    category = 'bgm';
  } else if (statement.command === 'say') {
    ref = typeof statement.args.vocal === 'string' ? statement.args.vocal : undefined;
    channel = 'vocal';
    category = 'vocal';
  } else if (statement.command === 'playEffect') {
    ref = statement.content;
    channel = 'se';
    category = 'vocal';
  } else return undefined;
  ref = ref?.trim();
  if (!ref || ref.toLowerCase() === 'none') return undefined;
  return { channel, category, ref };
}

/** First occurrence order is stable; a category and reference identify one audio file. */
export function extractAudioReferences(statements: readonly Statement[], upToLine: number): AudioReference[] {
  const found: AudioReference[] = [];
  const seen = new Set<string>();
  for (const statement of statements) {
    if (statement.startLine > upToLine) continue;
    const reference = referenceOf(statement);
    if (!reference) continue;
    const key = `${reference.category}\0${reference.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(reference);
    if (found.length === 8) break;
  }
  return found;
}

function safeRef(ref: string): string {
  if (/^https?:\/\//i.test(ref)) return '[external-reference]';
  if (/^(?:[A-Za-z]:|\/|\\|file:)/i.test(ref) || /[\x00-\x1f]/.test(ref)) return '[unsafe-reference]';
  return sanitizeLocalHttpText(ref).slice(0, 400);
}

function isMissing(error: unknown): boolean {
  return error instanceof PathSecurityError && /does not exist/i.test(error.message);
}

function localRelativePath(reference: AudioReference): string {
  const slash = reference.ref.replace(/\\/g, '/').replace(/^\.\//, '');
  return slash.replace(new RegExp(`^game/${reference.category}/`, 'i'), '');
}

async function resolveAudioFile(
  reference: AudioReference, projectDir: string, authorizer: ReturnType<typeof createPathAuthorizer>,
): Promise<{ file?: string; resolvedVia: ProbedAudioFile['resolvedVia'] }> {
  const relative = localRelativePath(reference);
  const shared = /^__shared\/([A-Za-z0-9][A-Za-z0-9_-]*)\/(.+)$/.exec(relative);
  const projectRelative = `game/${reference.category}/${relative}`;
  try {
    return { file: await resolveToolInputPath(projectDir, projectRelative, { expectedType: 'file' }), resolvedVia: 'project' };
  } catch (error) {
    if (!shared || !isMissing(error)) return { resolvedVia: 'missing' };
  }
  try {
    return { file: await authorizer.sharedReadByLibraryId(shared[1]!, shared[2]!, { expectedType: 'file' }), resolvedVia: 'shared' };
  } catch (error) {
    return { resolvedVia: error instanceof PathSecurityError && /not authorized/i.test(error.message) ? 'unauthorized' : 'missing' };
  }
}

function defaultAudioProbeRunner(ffprobePath: string, filePath: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', filePath],
      { shell: false, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function number(value: unknown, integer = false): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isSafeInteger(parsed))) return undefined;
  return parsed;
}

function mediaName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.+()\-]{1,100}$/.test(value) ? value : undefined;
}

function parsedProbe(reference: AudioReference, resolvedVia: 'project' | 'shared', stdout: string): ProbedAudioFile {
  let payload: Record<string, unknown> | undefined;
  try { payload = record(JSON.parse(stdout)); } catch { /* Invalid ffprobe output. */ }
  if (!payload || !Array.isArray(payload.streams)) {
    return { ...reference, resolvedVia, probeStatus: 'invalid_media', error: sanitizeLocalHttpText('ffprobe returned invalid media metadata') };
  }
  const audio = payload.streams.map(record).find((stream) => stream?.codec_type === 'audio');
  if (!audio) {
    return { ...reference, resolvedVia, probeStatus: 'invalid_media', hasAudioStream: false,
      error: sanitizeLocalHttpText('No audio stream was reported') };
  }
  const format = record(payload.format);
  const durationSec = number(format?.duration) ?? number(audio.duration);
  const metadata = {
    ...(mediaName(audio.codec_name) ? { codecName: mediaName(audio.codec_name) } : {}),
    ...(number(audio.sample_rate, true) !== undefined ? { sampleRateHz: number(audio.sample_rate, true) } : {}),
    ...(number(audio.channels, true) !== undefined ? { channels: number(audio.channels, true) } : {}),
    ...(mediaName(audio.channel_layout) ? { channelLayout: mediaName(audio.channel_layout) } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(number(format?.bit_rate ?? audio.bit_rate, true) !== undefined ? { bitRateBps: number(format?.bit_rate ?? audio.bit_rate, true) } : {}),
    ...(number(format?.size, true) !== undefined ? { sizeBytes: number(format?.size, true) } : {}),
  };
  if (durationSec !== undefined && durationSec <= 0) {
    return { ...reference, resolvedVia, probeStatus: 'invalid_media', hasAudioStream: true, ...metadata,
      error: sanitizeLocalHttpText('Audio duration is zero') };
  }
  return { ...reference, resolvedVia, probeStatus: 'ok', hasAudioStream: true, ...metadata };
}

/** Read-only checks of reached audio references. No system PATH probe fallback is allowed. */
export async function probeReferencedAudioFiles(
  statements: readonly Statement[], upToLine: number, projectDir: string, configState: ConfigState,
  options: Pick<DiscoveryOptions, 'audioProbeRunner'> = {},
): Promise<AudioProbeResult> {
  const authorizer = createPathAuthorizer(configState);
  let ffprobePath: string | undefined;
  try { ffprobePath = await authorizer.installFfprobePath(); } catch { /* Missing bundled probe is a reported limit. */ }
  const runner = options.audioProbeRunner ?? defaultAudioProbeRunner;
  const references = extractAudioReferences(statements, upToLine);
  const files = await Promise.all(references.map(async (reference): Promise<ProbedAudioFile> => {
    const visible = { ...reference, ref: safeRef(reference.ref) };
    if (hasRuntimeVariable(reference.ref) || /^https?:\/\//i.test(reference.ref)) {
      return { ...visible, resolvedVia: 'skipped', probeStatus: 'skipped_dynamic' };
    }
    const resolved = await resolveAudioFile(reference, projectDir, authorizer);
    if (!resolved.file) return { ...visible, resolvedVia: resolved.resolvedVia, probeStatus: 'missing' };
    if (!ffprobePath) return { ...visible, resolvedVia: resolved.resolvedVia, probeStatus: 'probe_unavailable' };
    try {
      return parsedProbe(visible, resolved.resolvedVia as 'project' | 'shared', await runner(ffprobePath, resolved.file, 5000));
    } catch {
      return { ...visible, resolvedVia: resolved.resolvedVia, probeStatus: 'invalid_media',
        error: sanitizeLocalHttpText('ffprobe could not inspect this media file') };
    }
  }));
  return { ffprobeAvailable: ffprobePath !== undefined, files };
}
