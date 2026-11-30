import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { resolveInternalReferencePath, resolveToolInputPath } from '../security/index.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';
import { isSharedError, referenceError, resolveSharedReference } from './shared-assets.js';

const MAX_BYTES = 8 * 1024 * 1024;
export const inspectModelInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID'),
  modelPath: z.string().min(1).describe('Relative to game/figure, or __shared/<libraryId>/<relativePath>'),
  includeBorrowed: z.boolean().default(false).describe('Include 借用/ motion and expression keys in returned pages'),
  motionQuery: z.string().min(1).optional().describe('Case-insensitive motion key substring'),
  expressionQuery: z.string().min(1).optional().describe('Case-insensitive expression name substring'),
  motionOffset: z.number().int().min(0).default(0).describe('Zero-based motion page offset'),
  expressionOffset: z.number().int().min(0).default(0).describe('Zero-based expression page offset'),
  limit: z.number().int().min(1).max(200).default(100).describe('Maximum motions and expressions per page'),
});
const pageSchema = z.object({ total: z.number(), nativeCount: z.number(), borrowedCount: z.number(), matched: z.number(), offset: z.number(), limit: z.number(), truncated: z.boolean(), nextOffset: z.number().optional() });
export const inspectModelOutputSchema = z.object({
  projectId: z.string(), modelPath: z.string(), source: z.enum(['project', 'project_materialized_shared', 'shared_library']), libraryId: z.string().optional(),
  format: z.enum(['live2d_cubism3', 'live2d_cubism2', 'mygo_aggregate']), sizeBytes: z.number(), modelName: z.string().optional(), version: z.union([z.string(), z.number()]).optional(), groups: z.array(z.string()),
  beifengMetadata: z.object({ version: z.unknown().optional(), character: z.unknown().optional(), originalFolder: z.unknown().optional(), borrowedMotionCount: z.unknown().optional(), borrowedExpressionCount: z.unknown().optional() }).optional(),
  subModels: z.array(z.string()).optional(),
  coreFiles: z.object({ moc: z.string().optional(), textures: z.array(z.string()), physics: z.string().optional(), pose: z.string().optional(), displayInfo: z.string().optional() }),
  motionSummary: pageSchema, motions: z.array(z.object({ key: z.string(), borrowed: z.boolean(), fileCount: z.number(), files: z.array(z.string()) })),
  expressionSummary: pageSchema, expressions: z.array(z.object({ name: z.string(), borrowed: z.boolean(), file: z.string().optional() })),
  dependencySummary: z.object({ checkScope: z.literal('core_and_returned_page'), totalUniqueReferences: z.number().int(), checkedCount: z.number().int(), uncheckedCount: z.number().int(), existingCount: z.number().int(), missingCount: z.number().int(), externalCount: z.number().int(), checkTruncated: z.boolean(), missingSample: z.array(z.string()), externalSample: z.array(z.string()) }),
  warnings: z.array(z.string()),
});
type ModelOptions = DiscoveryOptions & { maxDepth?: number; maxNodes?: number; maxCheckedFiles?: number };
type Motion = { key: string; borrowed: boolean; fileCount: number; files: string[]; allFiles: string[] };
type Expression = { name: string; borrowed: boolean; file?: string };
type ModelData = { format: 'live2d_cubism3' | 'live2d_cubism2' | 'mygo_aggregate'; modelName?: string; version?: string | number; groups: string[]; metadata?: Record<string, unknown>; core: { moc?: string; textures: string[]; physics?: string; pose?: string; displayInfo?: string }; motions: Motion[]; expressions: Expression[]; aggregate: string[]; allRefs: string[]; coreRefs: string[] };
const safeLabel = (value: string): string => /^[/\\]/.test(value) ? '[absolute path omitted]'
  : value.replace(/[A-Za-z]:[\\/][^\s"'<>]*|\\\\[^\s"'<>]*/g, '[absolute path omitted]');
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const str = (v: unknown): string | undefined => typeof v === 'string' && v.length > 0 ? v : undefined;
const refs = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function parseModel(text: string, extension: string): ModelData {
  const cleanText = text.replace(/^\uFEFF/, '');
  let raw: unknown;
  if (extension === '.jsonl') {
    raw = cleanText.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown);
  } else raw = JSON.parse(cleanText) as unknown;
  const data = object(raw);
  let format: ModelData['format'];
  let core: ModelData['core'] = { textures: [] };
  let motionData: Record<string, unknown> = {};
  let expressionData: unknown[] = [];
  let aggregate: string[] = [];
  let groups: string[] = [];
  if (extension === '.jsonl' || extension === '.wmdl') {
    format = 'mygo_aggregate';
    aggregate = extension === '.jsonl'
      ? (raw as unknown[])
        .map((row) => object(row))
        .filter((row) => row.motions === undefined && row.expressions === undefined)
        .map((row) => str(row.path))
        .filter((v): v is string => !!v)
      : [str(data.modelRelativePath), ...(Array.isArray(data.subModels) ? data.subModels.map((row) => str(object(row).modelRelativePath)) : [])].filter((v): v is string => !!v);
    if (!aggregate.length) throw new Error('No aggregate model paths');
  } else if (extension === '.json' && data.FileReferences && typeof data.FileReferences === 'object') {
    format = 'live2d_cubism3';
    const files = object(data.FileReferences);
    core = { ...(str(files.Moc) ? { moc: str(files.Moc) } : {}), textures: refs(files.Textures), ...(str(files.Physics) ? { physics: str(files.Physics) } : {}), ...(str(files.Pose) ? { pose: str(files.Pose) } : {}), ...(str(files.DisplayInfo) ? { displayInfo: str(files.DisplayInfo) } : {}) };
    motionData = object(files.Motions);
    expressionData = Array.isArray(files.Expressions) ? files.Expressions : [];
    groups = Array.isArray(data.Groups) ? data.Groups.map((g) => str(object(g).Name)).filter((v): v is string => !!v) : [];
  } else if (extension === '.json' && str(data.model)) {
    format = 'live2d_cubism2';
    core = { moc: str(data.model), textures: refs(data.textures), ...(str(data.physics) ? { physics: str(data.physics) } : {}), ...(str(data.pose) ? { pose: str(data.pose) } : {}) };
    motionData = object(data.motions);
    expressionData = Array.isArray(data.expressions) ? data.expressions : [];
  } else throw new Error('Unsupported model structure');
  const motions = Object.entries(motionData).map(([key, entries]) => {
    const allFiles = Array.isArray(entries) ? entries.map((row) => str(object(row).File ?? object(row).file)).filter((v): v is string => !!v) : [];
    return { key, borrowed: key.startsWith('借用/'), fileCount: allFiles.length, files: allFiles.slice(0, 5), allFiles };
  }).sort((a, b) => compare(a.key, b.key));
  const expressions = expressionData.map((row) => {
    const entry = object(row);
    const name = str(entry.Name ?? entry.name);
    if (!name) return undefined;
    return { name, borrowed: name.startsWith('借用/'), ...(str(entry.File ?? entry.file) ? { file: str(entry.File ?? entry.file) } : {}) };
  }).filter((v): v is Expression => !!v).sort((a, b) => compare(a.name, b.name));
  const coreRefs = [core.moc, ...core.textures, core.physics, core.pose, core.displayInfo].filter((v): v is string => !!v);
  const version = data.Version ?? data.version;
  return { format, ...(str(data.Name) ? { modelName: str(data.Name) } : {}),
    ...(typeof version === 'string' || typeof version === 'number' ? { version } : {}),
    groups, ...(data.BeifengFigureLibrary ? { metadata: object(data.BeifengFigureLibrary) } : {}), core, motions, expressions, aggregate,
    coreRefs, allRefs: [...coreRefs, ...motions.flatMap((entry) => entry.allFiles), ...expressions.map((entry) => entry.file).filter((v): v is string => !!v)] };
}
function cleanReference(raw: string): { value?: string; external?: boolean } {
  if (/^data:/i.test(raw)) return {};
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) return { external: true };
  const bare = raw.replace(/[?#].*$/, '');
  let value: string;
  try { value = decodeURIComponent(bare); } catch { throw new Error('Unsafe dependency'); }
  if (!value || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value) || /[<>:"|?*\x00-\x1f]/.test(value)) throw new Error('Unsafe dependency');
  if (value.replace(/\\/g, '/').split('/').some((part) => !part || (part !== '..' && part !== '.' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) throw new Error('Unsafe dependency');
  return { value };
}
const pathKey = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
function inside(root: string, target: string): boolean {
  const relative = path.relative(pathKey(path.resolve(root)), pathKey(path.resolve(target)));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function page<T extends { borrowed: boolean }>(all: T[], includeBorrowed: boolean, query: string | undefined, offset: number, limit: number, label: (entry: T) => string) {
  const eligible = all.filter((entry) => (includeBorrowed || !entry.borrowed) && (!query || label(entry).toLowerCase().includes(query.toLowerCase())));
  const selected = eligible.slice(offset, offset + limit);
  const next = offset + selected.length;
  return { selected, summary: { total: all.length, nativeCount: all.filter((entry) => !entry.borrowed).length, borrowedCount: all.filter((entry) => entry.borrowed).length,
    matched: eligible.length, offset, limit, truncated: next < eligible.length, ...(next < eligible.length ? { nextOffset: next } : {}) } };
}

// A06/A07 model definitions are saved local files; running Terre/WebVideo+ APIs are deferred to stage 3.
export async function inspectModel(input: z.output<typeof inspectModelInputSchema>, options: ModelOptions = {}) {
  const urlError = referenceError(input.modelPath);
  if (urlError) return urlError;
  const project = await sceneProjectContext(input.projectId, options);
  if (project.error) return project.error;
  let entry: string;
  let boundaryRoot = project.projectDir;
  let source: 'project' | 'project_materialized_shared' | 'shared_library' = 'project';
  let libraryId: string | undefined;
  if (input.modelPath.startsWith('__shared/')) {
    const shared = await resolveSharedReference(input.modelPath, input.projectId, 'figure', options);
    if (isSharedError(shared)) {
      if (JSON.parse(shared.content[0]!.text).errorCode === 'ASSET_PATH_UNSAFE') return businessError('MODEL_PATH_UNSAFE', 'Shared model path is unsafe');
      return shared;
    }
    if (!shared.file) return businessError('MODEL_NOT_FOUND', 'Model definition is missing');
    entry = shared.file; boundaryRoot = shared.boundaryRoot; source = shared.source; libraryId = shared.libraryId;
  } else {
    try { entry = await resolveToolInputPath(project.projectDir, `game/figure/${input.modelPath}`, { expectedType: 'file' }); }
    catch (error) {
      if (/does not exist|Expected a regular file/.test(String(error))) return businessError('MODEL_NOT_FOUND', 'Model definition is missing');
      return businessError('MODEL_PATH_UNSAFE', 'Model path is unsafe');
    }
  }
  const warnings: string[] = [];
  const seenRefs = new Map<string, { file: string; ref: string }>();
  const coreRefs = new Set<string>();
  const external = new Set<string>();
  let checkedCount = 0, existingCount = 0, missingCount = 0, checkTruncated = false;
  const missingSample: string[] = [];
  const maxChecked = options.maxCheckedFiles ?? 500;
  const active = new Set<string>(), visited = new Set<string>(), checkedAggregateKeys = new Set<string>(), subModels: string[] = [];
  let rootData: ModelData | undefined, rootSize = 0;
  const check = async (file: string, raw: string, aggregate = false): Promise<string | undefined> => {
    const decoded = cleanReference(raw);
    if (decoded.external) { external.add(raw); return undefined; }
    if (!decoded.value) return undefined;
    const logical = aggregate && decoded.value.startsWith('game/') ? path.resolve(boundaryRoot, decoded.value) : path.resolve(path.dirname(file), decoded.value);
    if (!inside(boundaryRoot, logical)) throw new Error('Unsafe dependency');
    const key = `${file}\0${decoded.value}`;
    if (!seenRefs.has(key)) seenRefs.set(key, { file, ref: decoded.value });
    return logical;
  };
  const inspect = async (file: string, depth: number): Promise<void> => {
    const fileKey = pathKey(file);
    if (depth > (options.maxDepth ?? 16) || visited.size >= (options.maxNodes ?? 200)) throw new Error('Reference limit');
    if (active.has(fileKey)) throw new Error('Reference cycle');
    if (visited.has(fileKey)) return;
    active.add(fileKey); visited.add(fileKey);
    try {
      const info = await stat(file);
      if (info.size > MAX_BYTES) throw new Error('File too large');
      const raw = await readFile(file);
      if (raw.length > MAX_BYTES) throw new Error('File too large');
      const ext = path.extname(file).toLowerCase();
      if (!['.json', '.jsonl', '.wmdl'].includes(ext)) throw new Error('Invalid model');
      let data: ModelData;
      try { data = parseModel(raw.toString('utf8'), ext); } catch { throw new Error('Invalid model'); }
      if (!rootData) { rootData = data; rootSize = raw.length; }
      for (const ref of data.allRefs) await check(file, ref);
      for (const ref of data.coreRefs) coreRefs.add(`${file}\0${cleanReference(ref).value ?? ''}`);
      for (const ref of data.aggregate) {
        const logical = await check(file, ref, true);
        if (!logical) continue;
        const aggKey = `${fileKey}\0${ref}`;
        let child: string;
        try {
          child = await resolveInternalReferencePath(boundaryRoot, file, path.relative(path.dirname(file), logical), { expectedType: 'file' });
        } catch (error) {
          if (/does not exist|Expected a regular file/.test(String(error))) {
            if (!checkedAggregateKeys.has(aggKey)) {
              checkedAggregateKeys.add(aggKey);
              checkedCount++; missingCount++;
              if (missingSample.length < 50) missingSample.push(ref);
            }
            continue;
          }
          throw new Error('Unsafe dependency');
        }
        if (!checkedAggregateKeys.has(aggKey)) {
          checkedAggregateKeys.add(aggKey);
          checkedCount++; existingCount++;
        }
        subModels.push(path.relative(boundaryRoot, child).replace(/\\/g, '/'));
        await inspect(child, depth + 1);
      }
    } finally { active.delete(fileKey); }
  };
  try {
    await inspect(entry, 0);
    const data = rootData!;
    const motionPage = page(data.motions, input.includeBorrowed, input.motionQuery, input.motionOffset, input.limit, (v) => v.key);
    const expressionPage = page(data.expressions, input.includeBorrowed, input.expressionQuery, input.expressionOffset, input.limit, (v) => v.name);
    const mandatory = new Set(coreRefs);
    for (const item of motionPage.selected) for (const ref of item.allFiles) mandatory.add(`${entry}\0${cleanReference(ref).value ?? ''}`);
    for (const item of expressionPage.selected) if (item.file) mandatory.add(`${entry}\0${cleanReference(item.file).value ?? ''}`);
    const toCheck = [...seenRefs.entries()].filter(([key]) => mandatory.has(key)).map(([, value]) => value);
    for (const { file, ref } of toCheck) {
      if (checkedCount >= maxChecked) { checkTruncated = true; break; }
      checkedCount++;
      try { await resolveInternalReferencePath(boundaryRoot, file, ref, { expectedType: 'file' }); existingCount++; }
      catch (error) {
        if (/does not exist|Expected a regular file/.test(String(error))) { missingCount++; if (missingSample.length < 50) missingSample.push(ref); }
        else throw new Error('Unsafe dependency');
      }
    }
    if (missingCount) warnings.push(`${missingCount} checked dependencies are missing`);
    if (external.size) warnings.push(`${external.size} external dependencies were not fetched`);
    if (checkTruncated) warnings.push('Dependency disk check limit reached');
    const metadata = data.metadata;
    const beifengMetadata = metadata ? Object.fromEntries(['version', 'character', 'originalFolder', 'borrowedMotionCount', 'borrowedExpressionCount']
      .filter((key) => typeof metadata[key] === 'string' || typeof metadata[key] === 'number')
      .map((key) => [key, typeof metadata[key] === 'string' ? safeLabel(metadata[key]) : metadata[key]])) : undefined;
    return structuredResult(inspectModelOutputSchema, { projectId: input.projectId, modelPath: input.modelPath.replace(/\\/g, '/'), source,
      ...(libraryId ? { libraryId } : {}), format: data.format, sizeBytes: rootSize, ...(data.modelName ? { modelName: safeLabel(data.modelName) } : {}), ...(data.version !== undefined ? { version: typeof data.version === 'string' ? safeLabel(data.version) : data.version } : {}),
      groups: data.groups.map(safeLabel), ...(beifengMetadata ? { beifengMetadata } : {}), ...(data.format === 'mygo_aggregate' ? { subModels } : {}), coreFiles: data.core,
      motionSummary: motionPage.summary, motions: motionPage.selected.map(({ key, borrowed, fileCount, files }) => ({ key: safeLabel(key), borrowed, fileCount, files })),
      expressionSummary: expressionPage.summary, expressions: expressionPage.selected.map((item) => ({ ...item, name: safeLabel(item.name) })), dependencySummary: { checkScope: 'core_and_returned_page', totalUniqueReferences: seenRefs.size,
        checkedCount, uncheckedCount: Math.max(0, seenRefs.size - checkedCount), existingCount, missingCount, externalCount: external.size, checkTruncated, missingSample, externalSample: [...external].slice(0, 50).map(safeLabel) }, warnings });
  } catch (error) {
    const message = String(error);
    if (message.includes('Reference cycle')) return businessError('MODEL_REFERENCE_CYCLE', 'Aggregate model reference cycle detected');
    if (message.includes('Reference limit')) return businessError('MODEL_REFERENCE_LIMIT_EXCEEDED', 'Aggregate model traversal limit exceeded');
    if (message.includes('File too large')) return businessError('FILE_TOO_LARGE', 'Model definition exceeds the 8 MiB limit');
    if (message.includes('Unsafe dependency')) return businessError('MODEL_DEPENDENCY_UNSAFE', 'Model dependency is unsafe');
    return businessError('INVALID_MODEL_FILE', 'Model definition is invalid or unreadable');
  }
}

export type DependencyModelResult =
  | { ok: true; format: ModelData['format']; motionKeys: Set<string>; expressionNames: Set<string>; motionsEnumerated: boolean; expressionsEnumerated: boolean; missingCoreFiles: string[]; checkTruncated: boolean }
  | { ok: false; kind: 'missing' | 'invalid_model' | 'unsafe_model_dependency' | 'unauthorized_shared_library' | 'offline_http_reference' | 'external_url'; message: string };

/** Shared bounded checker for script asset inspection. Does not expose disk paths. */
export async function inspectModelForDependencyCheck(projectDir: string, projectId: string, modelPath: string,
  remainingFileChecks: { value: number }, options: DiscoveryOptions = {}): Promise<DependencyModelResult> {
  const urlError = referenceError(modelPath);
  if (urlError) return { ok: false, kind: /^https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(modelPath) ? 'offline_http_reference' : 'external_url', message: 'Model URL is unavailable offline' };
  let entry: string, boundary = projectDir;
  if (modelPath.startsWith('__shared/')) {
    const result = await resolveSharedReference(modelPath, projectId, 'figure', options);
    if (isSharedError(result)) return { ok: false, kind: JSON.parse(result.content[0]!.text).errorCode === 'SHARED_LIBRARY_UNAUTHORIZED' ? 'unauthorized_shared_library' : 'unsafe_model_dependency', message: 'Shared model cannot be resolved safely' };
    if (!result.file) return { ok: false, kind: 'missing', message: 'Model definition is missing' };
    entry = result.file; boundary = result.boundaryRoot;
  } else {
    try { entry = await resolveToolInputPath(projectDir, `game/figure/${modelPath}`, { expectedType: 'file' }); }
    catch (error) { return { ok: false, kind: /does not exist|Expected a regular file/.test(String(error)) ? 'missing' : 'unsafe_model_dependency', message: 'Model definition cannot be resolved safely' }; }
  }
  const motionKeys = new Set<string>(), expressionNames = new Set<string>(), missingCoreFiles: string[] = [];
  const visited = new Set<string>();
  let format: ModelData['format'] = 'mygo_aggregate', checkTruncated = false, aggregate = false;
  const visit = async (file: string, depth: number): Promise<void> => {
    if (depth > 16 || visited.size >= 200) { checkTruncated = true; return; }
    const key = pathKey(file);
    if (visited.has(key)) return;
    visited.add(key);
    const info = await stat(file);
    if (info.size > MAX_BYTES) throw new Error('invalid_model');
    const raw = await readFile(file);
    if (raw.length > MAX_BYTES) throw new Error('invalid_model');
    let data: ModelData;
    try { data = parseModel(raw.toString('utf8'), path.extname(file).toLowerCase()); } catch { throw new Error('invalid_model'); }
    if (depth === 0) format = data.format;
    if (data.format === 'mygo_aggregate') aggregate = true;
    for (const item of data.motions) motionKeys.add(item.key);
    for (const item of data.expressions) expressionNames.add(item.name);
    for (const rawRef of data.coreRefs) {
      if (remainingFileChecks.value <= 0) { checkTruncated = true; continue; }
      const cleaned = cleanReference(rawRef);
      if (cleaned.external) throw new Error('unsafe_model_dependency');
      if (!cleaned.value) continue;
      remainingFileChecks.value--;
      try { await resolveInternalReferencePath(boundary, file, cleaned.value, { expectedType: 'file' }); }
      catch (error) {
        if (/does not exist|Expected a regular file/.test(String(error))) missingCoreFiles.push(rawRef);
        else throw new Error('unsafe_model_dependency');
      }
    }
    for (const rawRef of data.aggregate) {
      if (remainingFileChecks.value <= 0) { checkTruncated = true; continue; }
      const cleaned = cleanReference(rawRef);
      if (cleaned.external) throw new Error('unsafe_model_dependency');
      if (!cleaned.value) continue;
      remainingFileChecks.value--;
      const relative = cleaned.value.startsWith('game/') ? path.relative(path.dirname(file), path.resolve(boundary, cleaned.value)) : cleaned.value;
      try { await visit(await resolveInternalReferencePath(boundary, file, relative, { expectedType: 'file' }), depth + 1); }
      catch (error) {
        if (/does not exist|Expected a regular file/.test(String(error))) missingCoreFiles.push(rawRef);
        else throw error;
      }
    }
  };
  try { await visit(entry, 0); }
  catch (error) {
    const kind = String(error).includes('unsafe_model_dependency') || String(error).includes('Unsafe dependency') ? 'unsafe_model_dependency' : 'invalid_model';
    return { ok: false, kind, message: kind === 'invalid_model' ? 'Model definition is invalid' : 'Model dependency is unsafe' };
  }
  return { ok: true, format, motionKeys, expressionNames, motionsEnumerated: !aggregate && !checkTruncated,
    expressionsEnumerated: !aggregate && !checkTruncated, missingCoreFiles, checkTruncated };
}
