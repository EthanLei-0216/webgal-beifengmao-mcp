import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { ConfigError, loadLocalConfig, makeProjectId, parseProjectId, type ConfigState, type LocalConfig, type ProjectRoot } from '../config/index.js';
import { createPathAuthorizer, PathSecurityError, resolveToolInputPath } from '../security/index.js';
import { businessError, structuredResult } from './results.js';

const MAX_METADATA_BYTES = 1_048_576;

const family = z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']);
const variant = z.enum(['external_engine', 'self_contained', 'template_dependent']);
const engineSchema = z.object({
  status: z.enum(['detected', 'unknown']), family,
  id: z.string().optional(), name: z.string().optional(), version: z.string().optional(),
  webgalVersion: z.string().optional(), type: z.string().optional(),
});
const markersSchema = z.object({
  hasConfigTxt: z.boolean(), hasSceneDir: z.boolean(), hasIndexHtml: z.boolean(),
  hasEngineDescriptor: z.boolean(), hasExternalEngineMarker: z.boolean(),
});
const summarySchema = z.object({
  projectId: z.string(), rootId: z.string(), relativeDir: z.string(), name: z.string(),
  variant, engine: engineSchema, markers: markersSchema,
});
export const listProjectsOutputSchema = z.object({
  total: z.number().int(), offset: z.number().int(), limit: z.number().int(),
  truncated: z.boolean(), nextOffset: z.number().int().optional(), warnings: z.array(z.string()),
  projects: z.array(summarySchema),
});
const externalEngineSchema = z.object({
  present: z.boolean(), schemaVersion: z.union([z.string(), z.number()]).optional(),
  id: z.string().optional(), name: z.string().optional(), version: z.string().optional(),
});
const entryHtmlSchema = z.object({ exists: z.boolean(), moduleScript: z.string().optional() });
const installationVersionSchema = z.object({
  name: z.string().optional(), version: z.string().optional(), kernelVersion: z.string().optional(),
  terreVersion: z.string().optional(), internalVersion: z.string().optional(),
  distributionRelease: z.union([z.string(), z.number()]).optional(), moduleCount: z.number().optional(),
});
const releaseSchema = z.object({
  release: z.union([z.string(), z.number()]).optional(), name: z.string().optional(),
  builtAt: z.string().optional(), editor: z.string().optional(), upstream: z.string().optional(),
  knownUnfixedBugsCount: z.number().int().optional(),
});
const installationSchema = z.object({
  configured: z.boolean(), missingFiles: z.array(z.string()).optional(),
  release: releaseSchema.optional(), webvideoPlus: installationVersionSchema.optional(),
  videoExport: installationVersionSchema.optional(),
});
export const getProjectVersionOutputSchema = z.object({
  projectId: z.string(), rootId: z.string(), relativeDir: z.string(), variant,
  engine: engineSchema, externalEngine: externalEngineSchema, entryHtml: entryHtmlSchema,
  installation: installationSchema, warnings: z.array(z.string()),
});

export const listProjectsInputSchema = z.strictObject({
  rootId: z.string().min(1).optional().describe('Only list projects under this configured root ID'),
  offset: z.number().int().min(0).default(0).describe('Zero-based result offset'),
  limit: z.number().int().min(1).max(200).default(50).describe('Maximum projects to return, from 1 to 200'),
});
export const getProjectVersionInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
});

export type DiscoveryOptions = { configPath?: string; repoRoot?: string; env?: NodeJS.ProcessEnv; configState?: ConfigState;
  localHttp?: Pick<import('../security/index.js').LocalHttpClientOptions, 'fetchImpl' | 'timeoutMs' | 'fileOps'>;
  audioProbeRunner?: (ffprobePath: string, filePath: string, timeoutMs: number) => Promise<string>;
  previewBrowserFactory?: (options: import('../preview/browser-session.js').BrowserSessionOptions) => Promise<import('../preview/browser-session.js').BrowserLaunchResult> };
type Engine = z.output<typeof engineSchema>;
type Markers = z.output<typeof markersSchema>;
type ProjectSummary = z.output<typeof summarySchema>;

function safeText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim();
  // Metadata is untrusted. Never reflect a local path from it.
  if (path.isAbsolute(text) || path.win32.isAbsolute(text) || /[A-Za-z]:[\\/]/.test(text) || /\\\\/.test(text)) return undefined;
  return text;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cleanString(source: Record<string, unknown>, key: string): string | undefined { return safeText(source[key]); }
function cleanStringOrNumber(source: Record<string, unknown>, key: string): string | number | undefined {
  return typeof source[key] === 'number' && Number.isFinite(source[key]) ? source[key] as number : cleanString(source, key);
}

async function marker(projectDir: string, relative: string, type: 'file' | 'directory'): Promise<boolean> {
  const candidate = path.join(projectDir, ...relative.split('/'));
  try { await lstat(candidate); } catch { return false; }
  try { await resolveToolInputPath(projectDir, relative, { expectedType: type }); return true; }
  catch { return false; }
}

async function markers(projectDir: string): Promise<Markers> {
  const [hasConfigTxt, hasSceneDir, hasIndexHtml, hasEngineDescriptor, hasExternalEngineMarker] = await Promise.all([
    marker(projectDir, 'game/config.txt', 'file'), marker(projectDir, 'game/scene', 'directory'),
    marker(projectDir, 'index.html', 'file'), marker(projectDir, 'webgal-engine.json', 'file'),
    marker(projectDir, '.webvideo-engine.json', 'file'),
  ]);
  return { hasConfigTxt, hasSceneDir, hasIndexHtml, hasEngineDescriptor, hasExternalEngineMarker };
}

async function readBoundedUtf8(filePath: string): Promise<string> {
  const info = await stat(filePath);
  if (info.size > MAX_METADATA_BYTES) throw new Error('File exceeds maximum metadata size');
  return readFile(filePath, 'utf8');
}

async function readProjectFile(projectDir: string, relative: string): Promise<string> {
  return readBoundedUtf8(await resolveToolInputPath(projectDir, relative, { expectedType: 'file' }));
}

async function readJson(
  projectDir: string,
  relative: string,
  warnings: string[],
  warningPrefix = '',
): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = object(JSON.parse((await readProjectFile(projectDir, relative)).replace(/^\uFEFF/, '')));
    if (!parsed) throw new Error('Expected JSON object');
    return parsed;
  } catch {
    warnings.push(`${warningPrefix}${relative} is invalid or unreadable`);
    return undefined;
  }
}

function engineFromDescriptor(descriptor?: Record<string, unknown>): Engine {
  const id = descriptor && cleanString(descriptor, 'id');
  if (!id) return { status: 'unknown', family: 'unknown' };
  const known: Record<string, Engine['family']> = {
    'webgal-mygo.mygo': 'mygo', 'open-webgal.webgal': 'webgal', 'webgal-lovelive.lovelive': 'lovelive',
  };
  return { status: 'detected', family: known[id] ?? 'custom', id,
    name: cleanString(descriptor!, 'name'), version: cleanString(descriptor!, 'version'),
    webgalVersion: cleanString(descriptor!, 'webgalVersion'), type: cleanString(descriptor!, 'type') };
}

export async function detectProjectEngine(projectDir: string): Promise<{ family: Engine['family']; id?: string; version?: string; webgalVersion?: string }> {
  let descriptor: Record<string, unknown> | undefined;
  try { descriptor = object(JSON.parse((await readProjectFile(projectDir, 'webgal-engine.json')).replace(/^\uFEFF/, ''))); } catch { /* Optional descriptor. */ }
  let detected = engineFromDescriptor(descriptor);
  if (detected.family === 'unknown') {
    try {
      const external = object(JSON.parse((await readProjectFile(projectDir, '.webvideo-engine.json')).replace(/^\uFEFF/, '')));
      detected = engineFromDescriptor(external);
    } catch { /* Optional external engine marker. */ }
  }
  return { family: detected.family, ...(detected.id ? { id: detected.id } : {}),
    ...(detected.version ? { version: detected.version } : {}), ...(detected.webgalVersion ? { webgalVersion: detected.webgalVersion } : {}) };
}

function variantFor(found: Markers): z.output<typeof variant> {
  if (found.hasExternalEngineMarker) return 'external_engine';
  return found.hasEngineDescriptor && found.hasIndexHtml ? 'self_contained' : 'template_dependent';
}

async function inspectProject(projectDir: string, root: ProjectRoot, relativeDir: string, warnings: string[]): Promise<ProjectSummary | undefined> {
  const found = await markers(projectDir);
  if (!found.hasConfigTxt && !found.hasSceneDir) return undefined;
  const projectId = makeProjectId(root, relativeDir);
  const descriptor = found.hasEngineDescriptor ? await readJson(projectDir, 'webgal-engine.json', warnings, `${projectId}: `) : undefined;
  let name: string | undefined;
  if (found.hasConfigTxt) {
    try { name = safeText((await readProjectFile(projectDir, 'game/config.txt')).match(/(?:^|\n)\s*Game_name\s*:\s*([^;\r\n]*);/i)?.[1]); }
    catch { warnings.push(`${projectId}: game/config.txt is unreadable`); }
  }
  return { projectId, rootId: root.id, relativeDir,
    name: name ?? (relativeDir || root.id), variant: variantFor(found), engine: engineFromDescriptor(descriptor), markers: found };
}

async function stateFor(options: DiscoveryOptions): Promise<ConfigState> {
  return options.configState ?? loadLocalConfig(options);
}

function configError(error: unknown) {
  if (error instanceof ConfigError) return businessError('CONFIG_INVALID', error.message);
  return businessError('CONFIG_INVALID', 'Local configuration could not be loaded');
}

export async function listProjects(input: z.output<typeof listProjectsInputSchema>, options: DiscoveryOptions = {}) {
  let state: ConfigState;
  try { state = await stateFor(options); } catch (error) { return configError(error); }
  if (state.status === 'unconfigured') return businessError('UNCONFIGURED', 'Configure projectRoots in a local configuration file');
  const config = state.config;
  if (input.rootId && !config.projectRoots.some((root) => root.id === input.rootId)) {
    return businessError('UNAUTHORIZED_PATH', 'Root ID is not configured');
  }
  const authorizer = createPathAuthorizer(state);
  const projects: ProjectSummary[] = [];
  const warnings: string[] = [];
  for (const root of config.projectRoots.filter((item) => !input.rootId || item.id === input.rootId)) {
    if (root.kind === 'project') {
      try {
        const dir = await authorizer.projectRead(root.id, '.', { expectedType: 'directory' });
        const result = await inspectProject(dir, root, '', warnings);
        if (result) projects.push(result);
      } catch { warnings.push(`${root.id}: project directory is unavailable`); }
      continue;
    }
    let children;
    try {
      const rootDir = await authorizer.projectRead(root.id, '.', { expectedType: 'directory' });
      children = await readdir(rootDir, { withFileTypes: true });
    } catch { warnings.push(`${root.id}: collection directory is unavailable`); continue; }
    for (const child of children) {
      if (child.name.startsWith('.')) continue;
      try {
        makeProjectId(root, child.name);
        const dir = await authorizer.projectRead(root.id, child.name, { expectedType: 'directory' });
        const result = await inspectProject(dir, root, child.name, warnings);
        if (result) projects.push(result);
      } catch (error) {
        if (!(error instanceof ConfigError) && !(error instanceof PathSecurityError)) warnings.push(`${root.id}: candidate is unreadable`);
      }
    }
  }
  projects.sort((a, b) => a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0);
  const total = projects.length;
  const selected = projects.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + selected.length;
  return structuredResult(listProjectsOutputSchema, { total, offset: input.offset, limit: input.limit,
    truncated: nextOffset < total, ...(nextOffset < total ? { nextOffset } : {}), warnings, projects: selected });
}

async function installationInfo(config: LocalConfig, state: ConfigState, warnings: string[]): Promise<z.output<typeof installationSchema>> {
  if (!config.installRoot) return { configured: false };
  const authorizer = createPathAuthorizer(state);
  const missingFiles: string[] = [];
  const data: Record<string, unknown> = {};
  for (const [relative, key] of [
    ['R2程序版本.json', 'release'], ['webvideo-plus.json', 'webvideoPlus'], ['video-export/product.json', 'videoExport'],
  ] as const) {
    try {
      const file = await authorizer.installRead(relative);
      const parsed = object(JSON.parse((await readBoundedUtf8(file)).replace(/^\uFEFF/, '')));
      if (!parsed) throw new Error('Expected JSON object');
      if (key === 'release') {
        data[key] = { release: cleanStringOrNumber(parsed, 'release'), name: cleanString(parsed, 'name'),
          builtAt: cleanString(parsed, 'builtAt'), editor: cleanString(parsed, 'editor'), upstream: cleanString(parsed, 'upstream'),
          knownUnfixedBugsCount: Array.isArray(parsed.knownUnfixedBugs) ? parsed.knownUnfixedBugs.length : undefined };
      } else {
        const moduleCount = Array.isArray(parsed.modules)
          ? parsed.modules.length
          : typeof parsed.moduleCount === 'number' && Number.isFinite(parsed.moduleCount)
            ? parsed.moduleCount
            : undefined;
        data[key] = { name: cleanString(parsed, 'name'), version: cleanString(parsed, 'version'),
          kernelVersion: cleanString(parsed, 'kernelVersion'), terreVersion: key === 'videoExport' ? cleanString(parsed, 'terreVersion') : undefined,
          internalVersion: cleanString(parsed, 'internalVersion'), distributionRelease: cleanStringOrNumber(parsed, 'distributionRelease'),
          moduleCount };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof PathSecurityError && /does not exist/.test(error.message))) {
        missingFiles.push(relative); warnings.push(`${relative} is missing`);
      } else { warnings.push(`${relative} is invalid or unreadable`); }
    }
  }
  return { configured: true, missingFiles, ...data };
}

export async function getProjectVersion(input: z.output<typeof getProjectVersionInputSchema>, options: DiscoveryOptions = {}) {
  let state: ConfigState;
  try { state = await stateFor(options); } catch (error) { return configError(error); }
  if (state.status === 'unconfigured') return businessError('UNCONFIGURED', 'Configure projectRoots in a local configuration file');
  let identity;
  try { identity = parseProjectId(state.config, input.projectId); }
  catch (error) { return businessError(error instanceof ConfigError && /Unknown project root/.test(error.message) ? 'PROJECT_NOT_FOUND' : 'INVALID_PROJECT_ID', 'Project ID is invalid or unknown'); }
  const root = state.config.projectRoots.find((item) => item.id === identity.rootId)!;
  const authorizer = createPathAuthorizer(state);
  let dir: string;
  try { dir = await authorizer.projectRead(root.id, identity.relativeDir || '.', { expectedType: 'directory' }); }
  catch { return businessError('PROJECT_NOT_FOUND', 'Project directory does not exist or is not authorized'); }
  const warnings: string[] = [];
  const found = await markers(dir);
  if (!found.hasConfigTxt && !found.hasSceneDir) return businessError('PROJECT_NOT_FOUND', 'Directory is not a WebGAL project');
  const descriptor = found.hasEngineDescriptor ? await readJson(dir, 'webgal-engine.json', warnings) : undefined;
  const external = found.hasExternalEngineMarker ? await readJson(dir, '.webvideo-engine.json', warnings) : undefined;
  const externalEngine = { present: found.hasExternalEngineMarker,
    schemaVersion: external ? cleanStringOrNumber(external, 'schemaVersion') : undefined,
    id: external && cleanString(external, 'id'), name: external && cleanString(external, 'name'),
    version: external && cleanString(external, 'version') };
  let moduleScript: string | undefined;
  if (found.hasIndexHtml) {
    try {
      const html = await readProjectFile(dir, 'index.html');
      for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
        if (!/\btype\s*=\s*(['"])module\1/i.test(tag)) continue;
        const src = tag.match(/\bsrc\s*=\s*(['"])(.*?)\1/i)?.[2];
        if (src && safeText(src) && !/^(?:[a-z][a-z0-9+.-]*:|\/|\\|[A-Za-z]:)/i.test(src)) { moduleScript = src; break; }
      }
    } catch { warnings.push('index.html is unreadable'); }
  }
  const installation = await installationInfo(state.config, state, warnings);
  return structuredResult(getProjectVersionOutputSchema, { projectId: input.projectId, rootId: root.id,
    relativeDir: identity.relativeDir, variant: variantFor(found), engine: engineFromDescriptor(descriptor),
    externalEngine, entryHtml: { exists: found.hasIndexHtml, ...(moduleScript ? { moduleScript } : {}) }, installation, warnings });
}
