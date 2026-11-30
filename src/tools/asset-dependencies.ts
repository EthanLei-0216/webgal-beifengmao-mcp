import { readFile, stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import { resolveToolInputPath } from '../security/index.js';
import { analyzeChooseStatement, CONTROL_FLOW_COMMANDS, getStaticLinearSceneChange, hasRuntimeVariable, normalizeSceneTarget, parseWebgalScript, type Statement } from '../webgal/script-parser.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { readSavedSceneFile } from './scene-reading.js';
import { isSharedError, resolveSharedReference } from './shared-assets.js';
import { inspectModelForDependencyCheck } from './model-inspection.js';
import { businessError, structuredResult } from './results.js';

const category = z.enum(['background', 'figure', 'bgm', 'vocal', 'video', 'animation', 'scene']);
type Category = z.output<typeof category>;
const status = z.enum(['ok_project', 'ok_materialized_shared', 'ok_shared_library', 'missing', 'unauthorized_shared_library', 'offline_http_reference', 'external_url', 'dynamic_variable', 'unsafe_path', 'ambiguous_windows_path']);
type Status = z.output<typeof status>;
const page = { offset: z.number().int().min(0).default(0).describe('Zero-based dependency offset'), limit: z.number().int().min(1).max(200).default(100).describe('Maximum dependencies per page') };
export const checkAssetDependenciesInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID'), scenePath: z.string().min(1).describe('Saved .txt scene relative to game/scene'),
  followSceneChain: z.boolean().default(false).describe('Follow unconditional static changeScene targets'),
  maxScenes: z.number().int().min(1).max(64).default(32).describe('Maximum scenes in static chain'),
  includeConfigAssets: z.boolean().default(false).describe('Include saved title image, logo, and title BGM'),
  checkModelDetails: z.boolean().default(true).describe('Check bounded local model core files and motion or expression keys'),
  modelIssuesOffset: z.number().int().min(0).default(0).describe('Zero-based offset for modelCheck.issues; each call returns up to 200 issues'),
  statusFilter: z.enum(['all', 'problems']).default('all').describe('Return all dependencies or only problematic statuses'), ...page,
});
const occurrence = z.object({ scenePath: z.string(), line: z.number().int(), command: z.string(), argKey: z.string().optional() });
const dependency = z.object({ category, reference: z.string(), normalizedPath: z.string().optional(), status, libraryId: z.string().optional(), animationRegistered: z.boolean().optional(), occurrenceCount: z.number().int(), occurrences: z.array(occurrence), message: z.string().optional() });
type Dependency = z.output<typeof dependency>;
const modelIssue = z.object({ scenePath: z.string(), line: z.number().int(), modelPath: z.string(), kind: z.enum(['invalid_model', 'missing_core_file', 'unsafe_model_dependency', 'missing_motion', 'missing_expression', 'unchecked_aggregate_model', 'unchecked_dynamic_key', 'unchecked_lovelive_3d']), key: z.string().optional(), message: z.string() });
type ModelIssue = z.output<typeof modelIssue>;
export const checkAssetDependenciesOutputSchema = z.object({
  projectId: z.string(), entryScene: z.string(), followSceneChain: z.boolean(), scannedScenes: z.array(z.object({ scenePath: z.string(), lineCount: z.number().int(), statementCount: z.number().int() })),
  sceneChain: z.object({ completed: z.boolean(), stoppedReason: z.enum(['end_of_chain', 'control_flow_blocker', 'dynamic_target', 'missing_target', 'cycle_detected', 'scene_limit_reached']).optional(), stoppedAtScene: z.string().optional(), stoppedAtLine: z.number().int().optional(), cyclePath: z.array(z.string()).optional(),
    edges: z.array(z.object({ fromScene: z.string(), line: z.number().int(), command: z.enum(['changeScene', 'callScene', 'choose']), target: z.string(), kind: z.enum(['static_linear', 'conditional', 'subscene', 'choice_scene', 'dynamic_variable']) })) }),
  summary: z.object({ totalUniqueDependencies: z.number().int(), okCount: z.number().int(), missingCount: z.number().int(), unauthorizedSharedCount: z.number().int(), offlineHttpCount: z.number().int(), externalUrlCount: z.number().int(), dynamicVariableCount: z.number().int(), unsafePathCount: z.number().int(), animationTableUnregisteredCount: z.number().int() }),
  total: z.number().int(), offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(), nextOffset: z.number().int().optional(), dependencies: z.array(dependency),
  modelCheck: z.object({ enabled: z.boolean(), inspectedModelCount: z.number().int(), checkTruncated: z.boolean(), coreMissingModelCount: z.number().int(), invalidModelCount: z.number().int(), motionExpressionChecksTotal: z.number().int(), missingMotionCount: z.number().int(), missingExpressionCount: z.number().int(), uncheckedCount: z.number().int(), modelIssuesTotal: z.number().int(), modelIssuesTruncated: z.boolean(), nextModelIssuesOffset: z.number().int().optional(), issues: z.array(modelIssue) }),
  warnings: z.array(z.string()), analysisScope: z.object({ sourceMode: z.literal('saved_scene'), runtimeVerified: z.literal(false), engineFamily: z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']), parserProfile: z.literal('webgal_4.6.4_beifeng_1.1'), limitations: z.array(z.string()) }),
});
const safe = (value: string): string => value.replace(/[A-Za-z]:[\\/][^\s"'<>]*|\\\\[^\s"'<>]*/g, '[absolute path omitted]');
const categoryForCommand: Record<string, Category> = { changeBg: 'background', unlockCg: 'background', changeFigure: 'figure', miniAvatar: 'figure', bgm: 'bgm', unlockBgm: 'bgm', playEffect: 'vocal', playVideo: 'video', setAnimation: 'animation' };
const paramCategory: Record<string, Category> = { vocal: 'vocal', backgroundImage: 'background', mouthOpen: 'figure', mouthHalfOpen: 'figure', mouthClose: 'figure', eyesOpen: 'figure', eyesClose: 'figure' };
type Ref = { category: Category; reference: string; scenePath: string; line: number; command: string; argKey?: string; motion?: string; expression?: string };
function refsFor(statement: Statement, scenePath: string): Ref[] {
  const refs: Ref[] = [];
  const put = (category: Category, reference: string, argKey?: string) => { if (reference && reference !== 'none') refs.push({ category, reference, scenePath, line: statement.startLine, command: statement.command, ...(argKey ? { argKey } : {}),
    ...(category === 'figure' && statement.command === 'changeFigure' && !argKey && typeof statement.args.motion === 'string' ? { motion: statement.args.motion } : {}),
    ...(category === 'figure' && statement.command === 'changeFigure' && !argKey && typeof statement.args.expression === 'string' ? { expression: statement.args.expression } : {}) }); };
  const bodyCategory = categoryForCommand[statement.command];
  if (bodyCategory && statement.content) put(bodyCategory, bodyCategory === 'animation' && !statement.content.toLowerCase().endsWith('.json') ? `${statement.content}.json` : statement.content);
  if (['changeScene', 'callScene'].includes(statement.command)) put('scene', statement.content);
  if (statement.command === 'choose') for (const choice of analyzeChooseStatement(statement).options) if (choice.target.includes('.')) put('scene', choice.target);
  for (const [key, value] of Object.entries(statement.args)) {
    if (typeof value !== 'string') continue;
    const mapped = paramCategory[key];
    if (mapped) put(mapped, value, key);
    if (value && ['enter', 'exit'].includes(key) && ['setTransition', 'changeBg', 'changeFigure'].includes(statement.command)) put('animation', value.toLowerCase().endsWith('.json') ? value : `${value}.json`, key);
  }
  return refs;
}
function lexical(reference: string, category: Category): { status?: Status; normalizedPath?: string; libraryId?: string; message?: string } {
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/webvideo-shared\//i.test(reference)) return { status: 'offline_http_reference', message: 'Local shared HTTP reference is unavailable offline' };
  if (/^https?:\/\//i.test(reference) || reference.startsWith('//')) return { status: 'external_url', message: 'External URL is not fetched' };
  if (hasRuntimeVariable(reference)) return { status: 'dynamic_variable', message: 'Runtime variable cannot be resolved statically' };
  let value: string;
  try { value = decodeURIComponent(reference.replace(/[?#].*$/, '')); } catch { return { status: 'unsafe_path', message: 'Reference has invalid percent encoding' }; }
  value = value.replace(/\\/g, '/').replace(new RegExp(`^\\.?/?game/${category}/`, 'i'), '');
  if (category === 'scene') value = normalizeSceneTarget(value) ?? value;
  if (!value || /^(?:\/|[A-Za-z]:)/.test(value) || /[<>:"|?*\x00-\x1f]/.test(value) || value.split('/').some((p) => !p || p === '.' || p === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) return { status: 'unsafe_path', message: 'Reference path is unsafe' };
  if (value.split('/').some((p) => / $/.test(p))) return { status: 'ambiguous_windows_path', message: 'A path component ends with an ASCII space' };
  if (value.split('/').some((p) => /\.$/.test(p))) return { status: 'unsafe_path', message: 'Reference path is unsafe' };
  const shared = /^__shared\/([A-Za-z0-9][A-Za-z0-9_-]*)\//.exec(value);
  return { normalizedPath: value, ...(shared ? { libraryId: shared[1] } : {}) };
}
async function resolveDependency(ref: Ref, projectDir: string, projectId: string, options: DiscoveryOptions): Promise<Dependency> {
  const clean = lexical(ref.reference, ref.category);
  let foundStatus: Status = clean.status ?? 'missing';
  if (!clean.status && clean.normalizedPath) {
    if (clean.libraryId) {
      const shared = await resolveSharedReference(clean.normalizedPath, projectId, ref.category, options);
      if (isSharedError(shared)) {
        const code = JSON.parse(shared.content[0]!.text).errorCode;
        foundStatus = code === 'SHARED_LIBRARY_UNAUTHORIZED' ? 'unauthorized_shared_library' : 'unsafe_path';
      } else foundStatus = shared.file ? shared.source === 'project_materialized_shared' ? 'ok_materialized_shared' : 'ok_shared_library' : 'missing';
    } else {
      try { await resolveToolInputPath(projectDir, `game/${ref.category}/${clean.normalizedPath}`, { expectedType: 'file' }); foundStatus = 'ok_project'; }
      catch (error) { foundStatus = /does not exist|Expected a regular file/.test(String(error)) ? 'missing' : 'unsafe_path'; }
    }
  }
  return { category: ref.category, reference: safe(ref.reference), ...(clean.normalizedPath ? { normalizedPath: safe(clean.normalizedPath) } : {}), status: foundStatus,
    ...(clean.libraryId ? { libraryId: clean.libraryId } : {}), occurrenceCount: 1,
    occurrences: [{ scenePath: ref.scenePath, line: ref.line, command: ref.command, ...(ref.argKey ? { argKey: ref.argKey } : {}) }],
    ...(clean.message ? { message: clean.message } : {}) };
}
async function animationNames(projectDir: string): Promise<Set<string> | undefined> {
  try {
    const file = await resolveToolInputPath(projectDir, 'game/animation/animationTable.json', { expectedType: 'file' });
    if ((await stat(file)).size > 1_048_576) return undefined;
    const data: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (Array.isArray(data)) return new Set(data.filter((x): x is string => typeof x === 'string'));
    if (data && typeof data === 'object') return new Set(Object.keys(data));
  } catch { /* Optional table. */ }
  return undefined;
}
async function configRefs(projectDir: string): Promise<Ref[]> {
  try {
    const file = await resolveToolInputPath(projectDir, 'game/config.txt', { expectedType: 'file' });
    if ((await stat(file)).size > 1_048_576) return [];
    const lines = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/);
    const result: Ref[] = [];
    lines.forEach((line, index) => {
      const match = /^\s*(Title_img|Game_Logo|Title_bgm)\s*:\s*([^;]*)/.exec(line);
      if (!match) return;
      const category: Category = match[1] === 'Title_bgm' ? 'bgm' : 'background';
      const body = match[2]!.split(/\s+-/)[0]!;
      for (const value of body.split('|').map((v) => v.trim()).filter(Boolean)) result.push({ category, reference: value, scenePath: 'game/config.txt', line: index + 1, command: 'config', argKey: match[1] });
    });
    return result;
  } catch { return []; }
}
export async function checkAssetDependencies(input: z.output<typeof checkAssetDependenciesInputSchema>, options: DiscoveryOptions = {}) {
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory is missing');
  const projectDir = context.projectDir, sceneDir = context.sceneDir;
  let entrySaved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { entrySaved = await readSavedSceneFile(sceneDir, input.scenePath); }
  catch (error) {
    const code = (error as Error).message;
    return businessError(['INVALID_SCENE_PATH', 'SCENE_NOT_FOUND', 'FILE_TOO_LARGE', 'SCENE_UNREADABLE'].includes(code) ? code : 'SCENE_NOT_FOUND', 'Entry scene cannot be read safely');
  }
  const entry = entrySaved.scenePath;
  const scannedScenes: { scenePath: string; lineCount: number; statementCount: number }[] = [];
  const edges: { fromScene: string; line: number; command: 'changeScene'|'callScene'|'choose'; target: string; kind: 'static_linear'|'conditional'|'subscene'|'choice_scene'|'dynamic_variable' }[] = [];
  const refs: Ref[] = [], seenScenes: string[] = [], warnings: string[] = [];
  let current = entry, stoppedReason: 'end_of_chain'|'control_flow_blocker'|'dynamic_target'|'missing_target'|'cycle_detected'|'scene_limit_reached' = 'end_of_chain';
  let stoppedAtScene: string | undefined, stoppedAtLine: number | undefined, cyclePath: string[] | undefined;
  for (;;) {
    const seenIndex = seenScenes.findIndex((s) => s.toLowerCase() === current.toLowerCase());
    if (seenIndex >= 0) { stoppedReason = 'cycle_detected'; cyclePath = [...seenScenes.slice(seenIndex), current]; stoppedAtScene = current; break; }
    if (scannedScenes.length >= input.maxScenes) { stoppedReason = 'scene_limit_reached'; stoppedAtScene = current; break; }
    let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
    if (!scannedScenes.length) saved = entrySaved;
    else {
      try { saved = await readSavedSceneFile(sceneDir, current); }
      catch { stoppedReason = 'missing_target'; stoppedAtScene = current; break; }
    }
    seenScenes.push(current);
    const parsed = parseWebgalScript(saved.fullText);
    scannedScenes.push({ scenePath: current, lineCount: parsed.totalLines, statementCount: parsed.statements.length });
    for (const statement of parsed.statements) {
      refs.push(...refsFor(statement, current));
      if (statement.command === 'changeScene' || statement.command === 'callScene') edges.push({ fromScene: current, line: statement.startLine, command: statement.command,
        target: safe(statement.content), kind: hasRuntimeVariable(statement.content) ? 'dynamic_variable' : statement.command === 'callScene' ? 'subscene' : getStaticLinearSceneChange(statement) ? 'static_linear' : 'conditional' });
      if (statement.command === 'choose') for (const option of analyzeChooseStatement(statement).options) if (option.target.includes('.')) edges.push({ fromScene: current, line: statement.startLine, command: 'choose', target: safe(option.target), kind: hasRuntimeVariable(option.target) ? 'dynamic_variable' : 'choice_scene' });
    }
    if (!input.followSceneChain) break;
    let target: string | undefined, blocked = false;
    for (const statement of parsed.statements) {
      if (statement.command === 'comment') continue;
      if (statement.command === 'end') break;
      if (statement.command === 'changeScene') {
        if (hasRuntimeVariable(statement.content)) { stoppedReason = 'dynamic_target'; stoppedAtLine = statement.startLine; blocked = true; break; }
        target = getStaticLinearSceneChange(statement);
        if (!target) { stoppedReason = 'control_flow_blocker'; stoppedAtLine = statement.startLine; blocked = true; }
        break;
      }
      const isJumpBlocker = (CONTROL_FLOW_COMMANDS.has(statement.command) && !(statement.command === 'choose' && analyzeChooseStatement(statement).isSingleLineHint))
        || statement.args.when !== undefined || statement.args.userForward === true;
      if (isJumpBlocker) { stoppedReason = 'control_flow_blocker'; stoppedAtLine = statement.startLine; blocked = true; break; }
    }
    if (blocked) { stoppedAtScene = current; break; }
    if (!target) { stoppedReason = 'end_of_chain'; stoppedAtScene = current; break; }
    current = target;
  }
  if (input.includeConfigAssets) refs.push(...await configRefs(projectDir));
  const table = await animationNames(projectDir);
  const dependencies = new Map<string, Dependency>();
  const resolvedRefs: Array<{ ref: Ref; dep: Dependency }> = [];
  for (const ref of refs) {
    const found = await resolveDependency(ref, projectDir, input.projectId, options);
    resolvedRefs.push({ ref, dep: found });
    const key = `${found.category}\0${found.normalizedPath ?? found.reference}\0${found.status}`;
    const prior = dependencies.get(key);
    if (prior) { prior.occurrenceCount++; if (prior.occurrences.length < 20) prior.occurrences.push(found.occurrences[0]!); }
    else dependencies.set(key, found);
  }
  for (const dep of dependencies.values()) if (dep.category === 'animation' && table) dep.animationRegistered = table.has((dep.normalizedPath ?? dep.reference).replace(/\.json$/i, '')) || table.has(dep.normalizedPath ?? dep.reference);
  const all = [...dependencies.values()].sort((a, b) => a.category.localeCompare(b.category) || a.reference.localeCompare(b.reference));
  const summary = { totalUniqueDependencies: all.length, okCount: all.filter((d) => d.status.startsWith('ok_')).length, missingCount: all.filter((d) => d.status === 'missing').length,
    unauthorizedSharedCount: all.filter((d) => d.status === 'unauthorized_shared_library').length, offlineHttpCount: all.filter((d) => d.status === 'offline_http_reference').length,
    externalUrlCount: all.filter((d) => d.status === 'external_url').length, dynamicVariableCount: all.filter((d) => d.status === 'dynamic_variable').length,
    unsafePathCount: all.filter((d) => d.status === 'unsafe_path' || d.status === 'ambiguous_windows_path').length,
    animationTableUnregisteredCount: all.filter((d) => d.animationRegistered === false).length };
  const family = (await detectProjectEngine(projectDir)).family;
  const modelIssues: ModelIssue[] = []; const modelCache = new Map<string, Awaited<ReturnType<typeof inspectModelForDependencyCheck>>>();
  const budget = { value: 500 }; let checkTruncated = false, coreMissingModelCount = 0, invalidModelCount = 0, motionExpressionChecksTotal = 0, missingMotionCount = 0, missingExpressionCount = 0, uncheckedCount = 0;
  const coreMissingSeen = new Set<string>(), invalidSeen = new Set<string>();
  if (input.checkModelDetails) for (const { ref, dep } of resolvedRefs) {
    if (ref.category !== 'figure' || ref.command !== 'changeFigure' || ref.argKey) continue;
    const bareRef = ref.reference.replace(/[?#].*$/, '');
    if (family === 'lovelive' && (/^3d:/i.test(bareRef) || /(?:^|\/)config\.json(?:\+|$)/i.test(bareRef) || (ref.expression && /^3d:/i.test(ref.expression)))) {
      for (const key of [ref.motion, ref.expression]) if (key) { motionExpressionChecksTotal++; uncheckedCount++;
        modelIssues.push({ scenePath: ref.scenePath, line: ref.line, modelPath: safe(ref.reference), kind: 'unchecked_lovelive_3d', key: safe(key), message: 'LoveLive 3D keys are not enumerable offline' }); }
      continue;
    }
    const modelPath = dep.normalizedPath;
    if (!modelPath || !dep.status.startsWith('ok_') || !/\.(?:json|jsonl|wmdl)$/i.test(modelPath)) continue;
    let result = modelCache.get(modelPath);
    if (!result) {
      if (modelCache.size >= 50) { checkTruncated = true; continue; }
      result = await inspectModelForDependencyCheck(projectDir, input.projectId, modelPath, budget, options); modelCache.set(modelPath, result);
    }
    if (!result.ok) {
      if (!invalidSeen.has(modelPath)) {
        invalidModelCount++; invalidSeen.add(modelPath);
        modelIssues.push({ scenePath: ref.scenePath, line: ref.line, modelPath, kind: result.kind === 'unsafe_model_dependency' ? 'unsafe_model_dependency' : 'invalid_model', message: result.message });
      }
      continue;
    }
    if (result.checkTruncated) checkTruncated = true;
    if (result.missingCoreFiles.length && !coreMissingSeen.has(modelPath)) {
      coreMissingModelCount++; coreMissingSeen.add(modelPath);
      for (const file of result.missingCoreFiles) modelIssues.push({ scenePath: ref.scenePath, line: ref.line, modelPath, kind: 'missing_core_file', key: safe(file), message: 'Model core file is missing' });
    }
    for (const [key, type] of [[ref.motion, 'motion'], [ref.expression, 'expression']] as const) {
      if (!key) continue;
      motionExpressionChecksTotal++;
      let kind: ModelIssue['kind'] | undefined;
      if (hasRuntimeVariable(key)) kind = 'unchecked_dynamic_key';
      else if (result.format === 'mygo_aggregate' || !result.motionsEnumerated || !result.expressionsEnumerated) kind = 'unchecked_aggregate_model';
      else if (type === 'motion' && !result.motionKeys.has(key)) kind = 'missing_motion';
      else if (type === 'expression' && !result.expressionNames.has(key)) kind = 'missing_expression';
      if (kind) {
        if (kind.startsWith('unchecked_')) uncheckedCount++;
        if (kind === 'missing_motion') missingMotionCount++;
        if (kind === 'missing_expression') missingExpressionCount++;
        modelIssues.push({ scenePath: ref.scenePath, line: ref.line, modelPath, kind, key: safe(key), message: kind.replace(/_/g, ' ') });
      }
    }
  }
  const filtered = input.statusFilter === 'problems' ? all.filter((d) => !d.status.startsWith('ok_') || d.animationRegistered === false) : all;
  const selected = filtered.slice(input.offset, input.offset + input.limit), nextOffset = input.offset + selected.length;
  const selectedModelIssues = modelIssues.slice(input.modelIssuesOffset, input.modelIssuesOffset + 200);
  const nextModelIssuesOffset = input.modelIssuesOffset + selectedModelIssues.length;
  const modelIssuesTruncated = nextModelIssuesOffset < modelIssues.length;
  return structuredResult(checkAssetDependenciesOutputSchema, { projectId: input.projectId, entryScene: entry, followSceneChain: input.followSceneChain,
    scannedScenes, sceneChain: { completed: stoppedReason === 'end_of_chain', stoppedReason, ...(stoppedAtScene ? { stoppedAtScene } : {}), ...(stoppedAtLine ? { stoppedAtLine } : {}), ...(cyclePath ? { cyclePath } : {}), edges },
    summary, total: filtered.length, offset: input.offset, limit: input.limit, truncated: nextOffset < filtered.length, ...(nextOffset < filtered.length ? { nextOffset } : {}), dependencies: selected,
    modelCheck: { enabled: input.checkModelDetails, inspectedModelCount: modelCache.size, checkTruncated, coreMissingModelCount, invalidModelCount,
      motionExpressionChecksTotal, missingMotionCount, missingExpressionCount, uncheckedCount, modelIssuesTotal: modelIssues.length,
      modelIssuesTruncated, ...(modelIssuesTruncated ? { nextModelIssuesOffset } : {}), issues: selectedModelIssues }, warnings,
    analysisScope: { sourceMode: 'saved_scene', runtimeVerified: false, engineFamily: family, parserProfile: 'webgal_4.6.4_beifeng_1.1',
      limitations: ['Offline saved files only; runtime rendering and editor buffers are unverified', 'Dynamic and conditional scene paths are not expanded'] } });
}
