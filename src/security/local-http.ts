import { readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { ConfigError, parseProjectId, type ConfigState } from '../config/index.js';
import { createPathAuthorizer, PathSecurityError, resolveToolInputPath, type ResolveOptions } from './index.js';

export type LocalHttpErrorCode =
  | 'INSTALL_ROOT_UNCONFIGURED'
  | 'SERVICE_NOT_RUNNING'
  | 'TERRE_NOT_RUNNING'
  | 'DISCOVERY_INVALID'
  | 'TARGET_URL_REJECTED'
  | 'ROUTE_NOT_ALLOWED'
  | 'REDIRECT_REJECTED'
  | 'REQUEST_TIMEOUT'
  | 'SERVICE_UNREACHABLE'
  | 'SERVICE_IDENTITY_MISMATCH'
  | 'SERVICE_AUTH_FAILED'
  | 'SERVICE_ORIGIN_REJECTED'
  | 'SERVICE_HTTP_ERROR'
  | 'RESPONSE_INVALID'
  | 'RESPONSE_TOO_LARGE'
  | 'GAMES_ROOT_UNVERIFIABLE'
  | 'GAMES_ROOT_SPLIT_BRAIN'
  | 'GAMES_ROOT_MISMATCH';

export class LocalHttpError extends Error {
  constructor(
    readonly code: LocalHttpErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'LocalHttpError';
  }
}

export type ServiceHttpMethod = 'GET' | 'POST';

export type WebVideoDiscovery = {
  readonly baseUrl: string;
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly serviceId: string;
  readonly version: string;
  toJSON(): Record<string, unknown>;
};

export type ServiceHealth = {
  readonly ok: true;
  readonly app: 'webgal-video-exporter';
  readonly version: string;
  readonly pid: number;
  readonly serviceId: string;
  readonly port: number;
};

export type ServiceRootBinding = {
  readonly bound: true;
  readonly rootId: string;
  readonly serviceId: string;
  readonly serviceVersion: string;
};

export type ServiceGamesRootBinding = {
  readonly bound: true;
  readonly projectId: string;
  readonly gameDir: string;
  readonly serviceId: string;
  readonly serviceVersion: string;
  readonly liveCrossChecked: boolean;
};

export type TerrePreviewTarget = ServiceGamesRootBinding & {
  readonly wsUrl: string;
  readonly port: number;
};

export type LocalHttpClientOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fileOps?: ResolveOptions['fileOps'];
  defaultGamesRoot?: string;
};

const MAX_DISCOVERY_BYTES = 64 * 1024;
const MAX_SESSION_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const STRICT_LOOPBACK_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/;
const TOKEN_RE = /^[a-fA-F0-9]{16,256}$/;
const SERVICE_ID_RE = /^[a-fA-F0-9-]{8,64}$/;
const UUID_SEGMENT = '[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}';

const ALLOWED_GET_EXACT = new Set([
  '/health',
  '/api/config',
  '/api/jobs',
  '/api/jobs/summary',
  '/api/filters',
  '/api/character-map',
  '/api/preset-effects',
  '/api/anogo-actions',
  '/api/shared/libraries',
  '/api/graphics',
  '/api/update-preferences',
  '/api/ai/config',
]);

const ALLOWED_GET_PATTERNS = [
  new RegExp(`^/api/jobs/${UUID_SEGMENT}/status$`),
  new RegExp(`^/api/jobs/by-request/${UUID_SEGMENT}$`),
  /^\/api\/timing\/[a-fA-F0-9-]+$/,
  /^\/api\/project-create\/[a-fA-F0-9]{32}$/,
];
const ALLOWED_POST_PATTERNS = [new RegExp(`^/api/jobs/${UUID_SEGMENT}/(?:cancel|retry|continue)$`)];

const ALLOWED_POST_EXACT = new Set([
  '/api/config',
  '/api/authoring/read',
  '/api/backups/status',
  '/api/backups/watch',
  '/api/backups/unwatch',
  '/api/backups/restore-stories',
  '/api/project/commit',
  '/api/project-create',
  '/api/project-resources/source',
  '/api/project-resources/create',
  '/api/timing',
  '/api/jobs',
  '/api/music/project',
  '/api/music/duration',
  '/api/shared/list',
  '/api/shared/resolve',
]);

const SENSITIVE_PAYLOAD_PATH_KEYS = new Set([
  'folder',
  'workDir',
  'outputDir',
  'terreDir',
  'stateDir',
  'gamesRoot',
  'logPath',
  'errorLog',
  'backendExe',
  'sourcePackageRoot',
  'userDataRoot',
  'installCacheDir',
  'runtimePath',
  'ffmpegSourceDir',
  'token',
  'authorization',
]);

const SESSION_LOCATIONS = [
  { stateFile: 'WebVideoData/service-state.json', sessionFile: 'WebVideoData/runtime-session.json' },
  { stateFile: 'video-export-data/instance/service-state.json', sessionFile: 'video-export-data/instance/runtime-session.json' },
] as const;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function normalizePathKey(value: string): string {
  const normalized = path.normalize(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

/** Scrub bearer tokens, auth headers, explicit secrets, and host paths from diagnostic text. */
export function sanitizeLocalHttpText(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) clean = clean.replaceAll(secret, '[REDACTED]');
  }
  clean = clean
    .replace(/\bBearer\s+[^\s"',;}\]]+/gi, 'Bearer [REDACTED]')
    .replace(/Authorization\s*:\s*[^\r\n]+/gi, 'Authorization: [REDACTED]')
    .replace(/\b[a-fA-F0-9]{40,256}\b/g, '[REDACTED]')
    .replace(/\\\\[^\s"'`<>|;]+/g, '[local-path]')
    .replace(/[A-Za-z]:[\\/][^\s"'`<>|;]+/g, '[local-path]')
    .replace(/(?<![A-Za-z0-9_.:/])\/(?:Users|home|tmp|var|etc|opt|private|mnt|srv|root|proc|sys|dev|Volumes|Applications|Library|System)\/[^\s"'`<>|;]+/g, '[local-path]');
  return clean;
}

/** Recursively scrub secret tokens and host-path fields from untrusted service JSON payloads. */
export function sanitizeServicePayload(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === 'string') return sanitizeLocalHttpText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeServicePayload(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_PAYLOAD_PATH_KEYS.has(key)) continue;
      out[key] = sanitizeServicePayload(entry, secrets);
    }
    return out;
  }
  return value;
}

/**
 * Strictly validate WebVideo+ baseUrl:
 * - http: scheme only
 * - literal IPv4 loopback 127.0.0.1 only (rejects localhost, ::1, external hosts, short/decimal IP encodings)
 * - dynamic port 1..65535
 * - no userinfo, query, fragment, or path prefix
 */
export function validateLocalServiceBaseUrl(rawUrl: unknown): { origin: string; port: number } {
  if (typeof rawUrl !== 'string') throw new LocalHttpError('TARGET_URL_REJECTED', 'Service baseUrl must be a string');
  const trimmed = rawUrl.trim();
  const match = STRICT_LOOPBACK_ORIGIN_RE.exec(trimmed);
  if (!match) throw new LocalHttpError('TARGET_URL_REJECTED', 'Service baseUrl must target http://127.0.0.1:<port> with no path or userinfo');
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LocalHttpError('TARGET_URL_REJECTED', 'Service port must be between 1 and 65535');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LocalHttpError('TARGET_URL_REJECTED', 'Service baseUrl is not a valid URL');
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.hostname !== '127.0.0.1'
    || (parsed.port || '80') !== String(port)
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.pathname !== '/'
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new LocalHttpError('TARGET_URL_REJECTED', 'Service baseUrl failed normalized loopback validation');
  }
  return { origin: `http://127.0.0.1:${port}`, port };
}

/** Terre may advertise localhost, but the connection always uses literal IPv4 loopback. */
export function validateTerrePreviewUrl(rawUrl: unknown): { port: number; origin: string } {
  if (typeof rawUrl !== 'string') throw new LocalHttpError('TARGET_URL_REJECTED', 'Terre URL must be a string');
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(rawUrl);
  if (!match) throw new LocalHttpError('TARGET_URL_REJECTED', 'Terre URL must be a plain loopback HTTP origin');
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new LocalHttpError('TARGET_URL_REJECTED', 'Terre port is invalid');
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new LocalHttpError('TARGET_URL_REJECTED', 'Terre URL failed loopback validation');
  }
  return { port, origin: `http://127.0.0.1:${port}` };
}

/** Enforce strict route allowlist so tool callers cannot inject arbitrary paths, queries, or host-management routes. */
export function validateServiceRoute(method: ServiceHttpMethod, routePath: string): string {
  if (
    typeof routePath !== 'string'
    || !routePath.startsWith('/')
    || /[\s\x00-\x1f\\?#]/.test(routePath)
    || routePath.includes('..')
    || routePath.includes('//')
    || routePath.includes('://')
  ) {
    throw new LocalHttpError('ROUTE_NOT_ALLOWED', 'Service route syntax is not allowed');
  }
  const allowed = method === 'GET'
    ? ALLOWED_GET_EXACT.has(routePath) || ALLOWED_GET_PATTERNS.some((pattern) => pattern.test(routePath))
    : ALLOWED_POST_EXACT.has(routePath) || ALLOWED_POST_PATTERNS.some((pattern) => pattern.test(routePath));
  if (!allowed) throw new LocalHttpError('ROUTE_NOT_ALLOWED', `Service route ${method} ${routePath} is not on the allowlist`);
  return routePath;
}

async function readSmallJsonFile(filePath: string, maxBytes: number, errorCode: LocalHttpErrorCode): Promise<Record<string, unknown>> {
  let raw: Buffer;
  try {
    const info = await stat(filePath);
    if (info.size > maxBytes) throw new LocalHttpError(errorCode, 'Service metadata file exceeds size limit');
    raw = await readFile(filePath);
    if (raw.length > maxBytes) throw new LocalHttpError(errorCode, 'Service metadata file exceeds size limit');
  } catch (error) {
    if (error instanceof LocalHttpError) throw error;
    throw new LocalHttpError(errorCode, 'Service metadata file could not be read');
  }
  try {
    const parsed = asObject(JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')));
    if (!parsed) throw new Error('Expected JSON object');
    return parsed;
  } catch {
    throw new LocalHttpError(errorCode, 'Service metadata file is not a valid JSON object');
  }
}

/** Read and validate public/assets/video-export-service.json exclusively from the authorized installRoot. */
export async function readWebVideoDiscovery(
  configState: ConfigState,
  options: { fileOps?: ResolveOptions['fileOps'] } = {},
): Promise<WebVideoDiscovery> {
  if (configState.status !== 'configured' || !configState.config.installRoot) {
    throw new LocalHttpError('INSTALL_ROOT_UNCONFIGURED', 'installRoot must be configured before connecting to the local WebVideo+ service');
  }
  let discoveryFile: string;
  try {
    discoveryFile = await createPathAuthorizer(configState).installRead('public/assets/video-export-service.json', {
      fileOps: options.fileOps,
    });
  } catch (error) {
    if (error instanceof PathSecurityError && /does not exist/i.test(error.message)) {
      throw new LocalHttpError('SERVICE_NOT_RUNNING', 'WebVideo+ service discovery file is absent; start WebGAL Terre / WebVideo+ first');
    }
    throw new LocalHttpError('DISCOVERY_INVALID', 'WebVideo+ service discovery file is outside the authorized installation boundary or unreadable');
  }

  const data = await readSmallJsonFile(discoveryFile, MAX_DISCOVERY_BYTES, 'DISCOVERY_INVALID');
  const { origin, port } = validateLocalServiceBaseUrl(data.baseUrl);
  const token = typeof data.token === 'string' ? data.token : '';
  if (!TOKEN_RE.test(token)) throw new LocalHttpError('DISCOVERY_INVALID', 'Service discovery token is missing or malformed');
  const pid = typeof data.pid === 'number' && Number.isSafeInteger(data.pid) && data.pid > 0 ? data.pid : 0;
  if (!pid) throw new LocalHttpError('DISCOVERY_INVALID', 'Service discovery pid is missing or invalid');
  const serviceId = typeof data.serviceId === 'string' && SERVICE_ID_RE.test(data.serviceId) ? data.serviceId : '';
  if (!serviceId) throw new LocalHttpError('DISCOVERY_INVALID', 'Service discovery serviceId is missing or invalid');
  const version = typeof data.version === 'string' && data.version.trim() && !/[A-Za-z]:[\\/]|\\\\/.test(data.version)
    ? data.version.trim()
    : '';
  if (!version) throw new LocalHttpError('DISCOVERY_INVALID', 'Service discovery version is missing or invalid');

  const discovery: WebVideoDiscovery = {
    baseUrl: origin,
    port,
    token,
    pid,
    serviceId,
    version,
    toJSON() {
      return { baseUrl: origin, port, token: '[REDACTED]', pid, serviceId, version };
    },
  };
  Object.defineProperty(discovery, inspect.custom, {
    value: () => ({ baseUrl: origin, port, token: '[REDACTED]', pid, serviceId, version }),
  });
  return discovery;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new LocalHttpError('RESPONSE_TOO_LARGE', 'Service response exceeds maximum allowed size', response.status);
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new LocalHttpError('RESPONSE_TOO_LARGE', 'Service response exceeds maximum allowed size', response.status);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new LocalHttpError('RESPONSE_TOO_LARGE', 'Service response exceeds maximum allowed size', response.status);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function classifyFetchFailure(error: unknown, secrets: readonly string[]): LocalHttpError {
  if (error instanceof LocalHttpError) return error;
  const err = error as Error & { cause?: Error & { code?: string }; code?: string };
  const name = err?.name ?? '';
  const code = err?.cause?.code ?? err?.code ?? '';
  const rawMessage = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(rawMessage)) {
    return new LocalHttpError('REQUEST_TIMEOUT', 'Local WebVideo+ service request timed out');
  }
  if (/redirect/i.test(rawMessage)) {
    return new LocalHttpError('REDIRECT_REJECTED', 'Unexpected HTTP redirect rejected for security');
  }
  const safeReason = code ? sanitizeLocalHttpText(code, secrets) : 'connection failed';
  return new LocalHttpError('SERVICE_UNREACHABLE', `Local WebVideo+ service could not be reached (${safeReason})`);
}

async function resolveExistingRealDir(candidate: string): Promise<string | undefined> {
  try {
    const actual = await realpath(candidate);
    if ((await stat(actual)).isDirectory()) return path.normalize(actual);
    return undefined;
  } catch {
    return undefined;
  }
}

async function detectTerreGamesRoot(terreDir: string, defaultGamesRoot: string): Promise<string> {
  const portableData = path.join(terreDir, 'data');
  if (await resolveExistingRealDir(portableData)) return path.join(portableData, 'games');
  const terreConfigDir = path.dirname(defaultGamesRoot);
  try {
    const raw = await readFile(path.join(terreConfigDir, 'config.json'), 'utf8');
    const parsed = asObject(JSON.parse(raw.replace(/^\uFEFF/, '')));
    const userDataPath = typeof parsed?.userDataPath === 'string' ? parsed.userDataPath.trim() : '';
    if (userDataPath) {
      const resolved = path.isAbsolute(userDataPath) ? path.resolve(userDataPath) : path.resolve(terreDir, userDataPath);
      return path.join(resolved, 'games');
    }
  } catch {
    // No external ~/.webgal_terre/config.json override.
  }
  return defaultGamesRoot;
}

export function createWebVideoHttpClient(configState: ConfigState, options: LocalHttpClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.min(60_000, Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxResponseBytes = Math.min(16 * 1024 * 1024, Math.max(1024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES));
  const defaultGamesRoot = options.defaultGamesRoot ?? path.join(os.homedir(), '.webgal_terre', 'games');

  async function sendRaw(
    discovery: WebVideoDiscovery,
    method: ServiceHttpMethod,
    routePath: string,
    body?: Record<string, unknown>,
    opts: { attachAuth: boolean; origin?: string; timeoutMs?: number } = { attachAuth: true },
  ): Promise<unknown> {
    const validatedRoute = validateServiceRoute(method, routePath);
    const { origin } = validateLocalServiceBaseUrl(discovery.baseUrl);
    const targetUrl = `${origin}${validatedRoute}`;
    const secrets = [discovery.token];
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.attachAuth) headers.Authorization = `Bearer ${discovery.token}`;
    if (opts.origin !== undefined) {
      if (/[\r\n\0]/.test(opts.origin)) throw new LocalHttpError('SERVICE_ORIGIN_REJECTED', 'Request origin header is invalid');
      headers.Origin = opts.origin;
    }
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetchImpl(targetUrl, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(60_000, Math.max(100, opts.timeoutMs ?? timeoutMs))),
      });
    } catch (error) {
      throw classifyFetchFailure(error, secrets);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new LocalHttpError('REDIRECT_REJECTED', `Service returned HTTP ${response.status} redirect; redirects are forbidden`, response.status);
    }

    const text = await readBoundedText(response, maxResponseBytes);
    let parsed: unknown;
    let hasJson = false;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
        hasJson = true;
      } catch {
        hasJson = false;
      }
    }

    if (response.status === 401) {
      throw new LocalHttpError('SERVICE_AUTH_FAILED', 'WebVideo+ service rejected Bearer authorization', 401);
    }
    if (response.status === 403) {
      throw new LocalHttpError('SERVICE_ORIGIN_REJECTED', 'WebVideo+ service rejected request origin (403)', 403);
    }
    if (response.status < 200 || response.status >= 300) {
      const parsedObj = asObject(parsed);
      const detail = typeof parsedObj?.error === 'string' ? sanitizeLocalHttpText(parsedObj.error, secrets) : `HTTP ${response.status}`;
      throw new LocalHttpError('SERVICE_HTTP_ERROR', `WebVideo+ service error (${response.status}): ${detail}`, response.status);
    }
    if (!hasJson || parsed === null || typeof parsed !== 'object') {
      throw new LocalHttpError('RESPONSE_INVALID', 'WebVideo+ service returned a non-JSON or primitive response', response.status);
    }
    return parsed;
  }

  async function verifyHealthWithDiscovery(discovery: WebVideoDiscovery): Promise<ServiceHealth> {
    const data = asObject(await sendRaw(discovery, 'GET', '/health', undefined, { attachAuth: false }));
    if (
      !data
      || data.ok !== true
      || data.app !== 'webgal-video-exporter'
      || data.serviceId !== discovery.serviceId
      || data.pid !== discovery.pid
    ) {
      throw new LocalHttpError(
        'SERVICE_IDENTITY_MISMATCH',
        'Local endpoint failed WebVideo+ health identity check (serviceId/pid/app mismatch)',
      );
    }
    const version = typeof data.version === 'string' && data.version.trim() ? data.version.trim() : discovery.version;
    return {
      ok: true,
      app: 'webgal-video-exporter',
      version: sanitizeLocalHttpText(version, [discovery.token]),
      pid: discovery.pid,
      serviceId: discovery.serviceId,
      port: discovery.port,
    };
  }

  async function checkHealth(): Promise<ServiceHealth> {
    const discovery = await readWebVideoDiscovery(configState, { fileOps: options.fileOps });
    return verifyHealthWithDiscovery(discovery);
  }

  async function requestJson(
    method: ServiceHttpMethod,
    routePath: string,
    body?: Record<string, unknown>,
    opts: { origin?: string; timeoutMs?: number } = {},
  ): Promise<{ health: ServiceHealth; data: unknown }> {
    validateServiceRoute(method, routePath);
    const discovery = await readWebVideoDiscovery(configState, { fileOps: options.fileOps });
    const health = await verifyHealthWithDiscovery(discovery);
    const attachAuth = routePath !== '/health';
    const data = await sendRaw(discovery, method, routePath, body, { attachAuth, origin: opts.origin, timeoutMs: opts.timeoutMs });
    return { health, data };
  }

  async function resolveVerifiedServiceGamesRoot(): Promise<{
    discovery: WebVideoDiscovery;
    health: ServiceHealth;
    effectiveReal: string;
    matchedSession: Record<string, unknown>;
  }> {
    if (configState.status !== 'configured' || !configState.config.installRoot) {
      throw new LocalHttpError('INSTALL_ROOT_UNCONFIGURED', 'installRoot and projectRoots must be configured before binding checks');
    }
    const authorizer = createPathAuthorizer(configState);
    const discovery = await readWebVideoDiscovery(configState, { fileOps: options.fileOps });
    const health = await verifyHealthWithDiscovery(discovery);
    const installRealDir = await resolveExistingRealDir(configState.config.installRoot);
    if (!installRealDir) {
      throw new LocalHttpError('GAMES_ROOT_UNVERIFIABLE', 'Authorized installRoot is unavailable');
    }

    let matchedSession: Record<string, unknown> | undefined;
    for (const candidate of SESSION_LOCATIONS) {
      let statePath: string;
      let sessionPath: string;
      try {
        statePath = await authorizer.installRead(candidate.stateFile, { fileOps: options.fileOps });
        sessionPath = await authorizer.installRead(candidate.sessionFile, { fileOps: options.fileOps });
      } catch {
        continue;
      }
      const stateData = await readSmallJsonFile(statePath, MAX_SESSION_BYTES, 'GAMES_ROOT_UNVERIFIABLE');
      if (stateData.serviceId !== health.serviceId) continue;
      if (typeof stateData.pid === 'number' && stateData.pid !== health.pid) continue;
      matchedSession = await readSmallJsonFile(sessionPath, MAX_SESSION_BYTES, 'GAMES_ROOT_UNVERIFIABLE');
      break;
    }

    if (!matchedSession) {
      throw new LocalHttpError(
        'GAMES_ROOT_UNVERIFIABLE',
        'Cannot match running WebVideo+ serviceId to a verified runtime-session.json under installRoot',
      );
    }

    const portable = matchedSession.portable === true;
    const rawTerreDir = typeof matchedSession.terreDir === 'string' ? matchedSession.terreDir.trim() : '';
    const resolvedTerreCandidate = rawTerreDir
      ? (portable && !path.isAbsolute(rawTerreDir) ? path.resolve(installRealDir, rawTerreDir) : path.resolve(rawTerreDir))
      : installRealDir;
    const sessionTerreReal = await resolveExistingRealDir(resolvedTerreCandidate);
    if (!sessionTerreReal || !samePath(sessionTerreReal, installRealDir)) {
      throw new LocalHttpError(
        'GAMES_ROOT_UNVERIFIABLE',
        'Running service runtime-session terreDir does not match the authorized installRoot',
      );
    }

    const rawGamesRoot = typeof matchedSession.gamesRoot === 'string' ? matchedSession.gamesRoot.trim() : '';
    if (!rawGamesRoot) {
      throw new LocalHttpError('GAMES_ROOT_UNVERIFIABLE', 'Running service runtime-session does not declare gamesRoot');
    }
    const configuredGamesRoot = portable && !path.isAbsolute(rawGamesRoot)
      ? path.resolve(sessionTerreReal, rawGamesRoot)
      : path.resolve(rawGamesRoot);
    const detectedGamesRoot = await detectTerreGamesRoot(sessionTerreReal, defaultGamesRoot);

    const detectedReal = await resolveExistingRealDir(detectedGamesRoot);
    // Replicate QueueService.cs lines 9-13: only auto-corrects when configured gamesRoot === DefaultGamesRoot.
    const autoCorrectedGamesRoot =
      samePath(configuredGamesRoot, defaultGamesRoot)
      && !samePath(configuredGamesRoot, detectedGamesRoot)
      && detectedReal
        ? detectedGamesRoot
        : configuredGamesRoot;

    const effectiveReal = await resolveExistingRealDir(autoCorrectedGamesRoot);
    if (!effectiveReal) {
      throw new LocalHttpError('GAMES_ROOT_UNVERIFIABLE', 'Running service effective gamesRoot directory does not exist');
    }
    const detectedCanonical = detectedReal ?? path.resolve(detectedGamesRoot);
    if (!samePath(effectiveReal, detectedCanonical)) {
      throw new LocalHttpError(
        'GAMES_ROOT_SPLIT_BRAIN',
        'Running WebVideo+ service gamesRoot diverges from Terre detected games directory; refusing HTTP service operation',
      );
    }
    return { discovery, health, effectiveReal, matchedSession };
  }

  /** Verify that a configured collection projectRoot physically matches the running service's effective gamesRoot (for project creation). */
  async function verifyRootGamesRootBinding(rootId: string): Promise<ServiceRootBinding> {
    if (configState.status !== 'configured') {
      throw new LocalHttpError('INSTALL_ROOT_UNCONFIGURED', 'Local configuration is required');
    }
    const root = configState.config.projectRoots.find((item) => item.id === rootId && item.kind === 'collection');
    if (!root) throw new LocalHttpError('GAMES_ROOT_MISMATCH', 'Authorized collection project root was not found');
    const rootReal = await resolveExistingRealDir(root.path);
    if (!rootReal) throw new LocalHttpError('GAMES_ROOT_MISMATCH', 'Authorized collection project root is unavailable');
    const { health, effectiveReal } = await resolveVerifiedServiceGamesRoot();
    if (!samePath(rootReal, effectiveReal)) {
      throw new LocalHttpError('GAMES_ROOT_MISMATCH', 'Configured collection root does not match the running service gamesRoot');
    }
    return { bound: true, rootId, serviceId: health.serviceId, serviceVersion: health.version };
  }

  /**
   * Prove that the running WebVideo+ service's effective gamesRoot:
   * 1. Matches a verified runtime-session.json linked by live serviceId,
   * 2. Does NOT suffer split-brain against TerreUserData.GamesRoot(terreDir),
   * 3. Physically equals dirname(projectDir) for the authorized MCP projectId,
   * 4. Optionally cross-checks live /api/authoring/read against local disk bytes.
   */
  async function verifyProjectGamesRootBindingWithSession(
    projectId: string,
    opts: { liveCrossCheck?: boolean } = {},
  ): Promise<{ binding: ServiceGamesRootBinding; matchedSession: Awaited<ReturnType<typeof resolveVerifiedServiceGamesRoot>>['matchedSession'] }> {
    if (configState.status !== 'configured' || !configState.config.installRoot) {
      throw new LocalHttpError('INSTALL_ROOT_UNCONFIGURED', 'installRoot and projectRoots must be configured before binding checks');
    }
    const authorizer = createPathAuthorizer(configState);
    let identity: ReturnType<typeof parseProjectId>;
    try {
      identity = parseProjectId(configState.config, projectId);
    } catch (error) {
      throw new LocalHttpError('GAMES_ROOT_MISMATCH', error instanceof ConfigError ? error.message : 'Project ID is invalid');
    }
    let projectDir: string;
    try {
      projectDir = await authorizer.projectRead(identity.rootId, identity.relativeDir || '.', {
        expectedType: 'directory',
        fileOps: options.fileOps,
      });
    } catch {
      throw new LocalHttpError('GAMES_ROOT_MISMATCH', 'Project directory does not exist or is not authorized');
    }

    const { discovery, health, effectiveReal, matchedSession } = await resolveVerifiedServiceGamesRoot();
    const projectParent = path.dirname(projectDir);
    if (!samePath(projectParent, effectiveReal)) {
      throw new LocalHttpError(
        'GAMES_ROOT_MISMATCH',
        'Target project physical directory does not reside directly inside the running service gamesRoot',
      );
    }

    const gameDir = path.basename(projectDir);
    let liveCrossChecked = false;
    if (opts.liveCrossCheck !== false) {
      let localAuthoringText: string | undefined;
      try {
        const localAuthoringPath = await resolveToolInputPath(projectDir, '.webvideo-plus/authoring.json', {
          expectedType: 'file',
          fileOps: options.fileOps,
        });
        const info = await stat(localAuthoringPath);
        if (info.size <= 4 * 1024 * 1024) {
          localAuthoringText = (await readFile(localAuthoringPath, 'utf8')).replace(/^\uFEFF/, '');
        }
      } catch {
        localAuthoringText = undefined;
      }

      const authoringResp = asObject(await sendRaw(
        discovery,
        'POST',
        '/api/authoring/read',
        { project: gameDir, path: '.webvideo-plus/authoring.json' },
        { attachAuth: true },
      ));
      if (!authoringResp) {
        throw new LocalHttpError('RESPONSE_INVALID', 'Running service returned invalid authoring response');
      }
      if (localAuthoringText !== undefined) {
        if (authoringResp.exists !== true || typeof authoringResp.text !== 'string' || authoringResp.text.replace(/^\uFEFF/, '') !== localAuthoringText) {
          throw new LocalHttpError(
            'GAMES_ROOT_MISMATCH',
            'Running service returned authoring.json content inconsistent with the authorized project directory',
          );
        }
      } else if (authoringResp.exists === true) {
        throw new LocalHttpError(
          'GAMES_ROOT_MISMATCH',
          'Running service returned an authoring.json file absent from the authorized project directory',
        );
      }
      liveCrossChecked = true;
    }

    return {
      binding: {
        bound: true,
        projectId,
        gameDir,
        serviceId: health.serviceId,
        serviceVersion: health.version,
        liveCrossChecked,
      },
      matchedSession,
    };
  }

  async function verifyProjectGamesRootBinding(
    projectId: string,
    opts: { liveCrossCheck?: boolean } = {},
  ): Promise<ServiceGamesRootBinding> {
    return (await verifyProjectGamesRootBindingWithSession(projectId, opts)).binding;
  }

  async function resolveVerifiedTerrePreviewTarget(projectId: string): Promise<TerrePreviewTarget> {
    const { binding, matchedSession } = await verifyProjectGamesRootBindingWithSession(projectId);
    if (matchedSession.terreUrl === undefined || matchedSession.terreUrl === null || matchedSession.terreUrl === '') {
      throw new LocalHttpError('TERRE_NOT_RUNNING', 'Verified runtime session does not advertise a running Terre preview');
    }
    const { port, origin } = validateTerrePreviewUrl(matchedSession.terreUrl);
    if (matchedSession.instanceId !== undefined) {
      const instanceId = matchedSession.instanceId;
      if (typeof instanceId !== 'string' || !instanceId || instanceId.length > 256) {
        throw new LocalHttpError('SERVICE_IDENTITY_MISMATCH', 'Terre instance identity is invalid');
      }
      let response: Response;
      try {
        response = await fetchImpl(`${origin}/assets/video-export-instance.json`, {
          method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'application/json' },
        });
      } catch {
        throw new LocalHttpError('SERVICE_UNREACHABLE', 'Terre instance identity endpoint could not be reached');
      }
      if (response.status >= 300 && response.status < 400) {
        throw new LocalHttpError('REDIRECT_REJECTED', 'Terre instance identity endpoint redirected');
      }
      if (response.status < 200 || response.status >= 300) {
        throw new LocalHttpError('SERVICE_UNREACHABLE', 'Terre instance identity endpoint is unavailable');
      }
      let identity: Record<string, unknown> | undefined;
      try { identity = asObject(JSON.parse(await readBoundedText(response, MAX_DISCOVERY_BYTES))); }
      catch { /* Mismatch below. */ }
      if (identity?.id !== instanceId) {
        throw new LocalHttpError('SERVICE_IDENTITY_MISMATCH', 'Terre instance identity does not match the verified runtime session');
      }
    }
    return { ...binding, wsUrl: `ws://127.0.0.1:${port}/api/webgalsync`, port };
  }

  return {
    checkHealth,
    requestJson,
    verifyRootGamesRootBinding,
    verifyProjectGamesRootBinding,
    resolveVerifiedTerrePreviewTarget,
  };
}
