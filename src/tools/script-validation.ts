import { readFile, stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import { resolveToolInputPath } from '../security/index.js';
import { analyzeChooseStatement, BEIFENG_COMMANDS, CONTROL_FLOW_COMMANDS, getStaticLinearSceneChange, hasRuntimeVariable, KNOWN_COMMANDS, parseWebgalScript, POSITIONS, type ParsedScript, type Statement } from '../webgal/script-parser.js';
import { analyzeStageState, invalidSpeakerSource, matchAuthoringMarkers, type StateIssue } from '../webgal/stage-state.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { readSavedSceneFile } from './scene-reading.js';
import { businessError, structuredResult } from './results.js';

const engineFamily = z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']);
const scope = z.object({ sourceMode: z.enum(['saved_scene', 'inline_text']), runtimeVerified: z.literal(false), engineFamily, parserProfile: z.literal('webgal_4.6.4_beifeng_1.1'), limitations: z.array(z.string()) });
const page = { offset: z.number().int().min(0).default(0).describe('Zero-based result offset'), limit: z.number().int().min(1).max(200).default(100).describe('Maximum results per page') };
const diagnostic = z.object({ severity: z.enum(['error', 'warning', 'info']), code: z.string(), startLine: z.number().int(), endLine: z.number().int(), command: z.string().optional(), message: z.string(), detail: z.string().optional() });
type Diagnostic = z.output<typeof diagnostic>;
export const validateScriptInputSchema = z.strictObject({
  projectId: z.string().min(1).optional().describe('Saved-scene project ID; optional for inline text'),
  scenePath: z.string().min(1).optional().describe('Saved .txt path relative to game/scene; exclusive with scriptText'),
  scriptText: z.string().optional().describe('Inline UTF-8 script up to 1 MiB; exclusive with scenePath'),
  engineFamily: engineFamily.optional().describe('Engine hint only for inline text without projectId'),
  severity: z.enum(['all', 'error', 'warning', 'info']).default('all').describe('Diagnostic severity filter'),
  ...page,
});
export const validateScriptOutputSchema = z.object({
  sourceMode: z.enum(['saved_scene', 'inline_text']), projectId: z.string().optional(), scenePath: z.string().optional(), projectRelativePath: z.string().optional(), sha256: z.string().optional(),
  valid: z.boolean(), totalLines: z.number().int(), statementCount: z.number().int(), errorCount: z.number().int(), warningCount: z.number().int(), infoCount: z.number().int(),
  exportCompatibility: z.object({ linearStaticCompatible: z.boolean(), blockerCount: z.number().int(), firstBlockerLine: z.number().int().optional() }),
  total: z.number().int(), offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(), nextOffset: z.number().int().optional(), diagnostics: z.array(diagnostic), analysisScope: scope,
});
export const inspectScriptStateInputSchema = z.strictObject({
  projectId: z.string().min(1).describe('Stable project ID'), scenePath: z.string().min(1).describe('Saved .txt path relative to game/scene'),
  atLine: z.number().int().min(1).optional().describe('One-based last starting line to simulate'),
  includeStatements: z.boolean().default(true).describe('Include paged statement summaries'),
  startLine: z.number().int().min(1).optional().describe('First line of statement window'), endLine: z.number().int().min(1).optional().describe('Last line of statement window'),
  query: z.string().min(1).optional().describe('Case-insensitive substring in speaker, command, or content'),
  includeAuthoringMarkers: z.boolean().default(true).describe('Read bounded saved authoring markers'), ...page,
});
const issue = z.object({ code: z.enum(['figure_not_seen', 'repeated_performance', 'invalid_speaker_source']), startLine: z.number().int(), endLine: z.number().int(), figureId: z.string().optional(), message: z.string() });
export const inspectScriptStateOutputSchema = z.object({
  projectId: z.string(), scenePath: z.string(), projectRelativePath: z.string(), sha256: z.string(), totalLines: z.number().int(), statementCount: z.number().int(),
  evaluatedAtLine: z.number().int(), stateConfidence: z.enum(['deterministic', 'uncertain_after_control_flow']), firstBarrierLine: z.number().int().optional(), firstBarrierReason: z.string().optional(),
  stageState: z.object({ speaker: z.string(), background: z.string().optional(), bgm: z.string().optional(), miniAvatar: z.string().optional(), textboxHidden: z.boolean(), filmMode: z.boolean(),
    activeFigures: z.array(z.object({ id: z.string(), file: z.string(), position: z.string(), motion: z.string().optional(), expression: z.string().optional(), zIndex: z.number().optional(), enteredAtLine: z.number().int(), updatedAtLine: z.number().int() })), activePixiEffects: z.array(z.string()),
    lastCameraLine: z.number().int().optional(), lastLightingLine: z.number().int().optional(), lastHandheldLine: z.number().int().optional(), lastWindLine: z.number().int().optional() }),
  stateIssuesTotal: z.number().int(), stateIssuesTruncated: z.boolean(), stateIssues: z.array(issue),
  authoringMarkers: z.object({ available: z.boolean(), matchedCount: z.number().int(), unmatchedCount: z.number().int(), truncated: z.boolean(), warnings: z.array(z.string()),
    items: z.array(z.object({ id: z.string().optional(), status: z.string(), kind: z.string().optional(), matchedLine: z.number().int().optional(), savedLine: z.number().int().optional(), textPreview: z.string() })) }),
  statementsTotal: z.number().int(), offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(), nextOffset: z.number().int().optional(),
  statements: z.array(z.object({ statementId: z.string(), startLine: z.number().int(), endLine: z.number().int(), command: z.string(), commandRaw: z.string(),
    kind: z.enum(['dialogue', 'narration', 'stage', 'audio', 'effect', 'control', 'comment', 'other']), speaker: z.string().optional(), target: z.string().optional(), contentPreview: z.string(),
    flags: z.object({ next: z.boolean(), keep: z.boolean(), when: z.boolean(), userForward: z.boolean() }) })), analysisScope: scope,
});
const safeText = (s: string) => s.replace(/[A-Za-z]:[\\/][^\s"'<>]*|\\\\[^\s"'<>]*/g, '[absolute path omitted]');
const makeScope = (sourceMode: 'saved_scene' | 'inline_text', family: z.output<typeof engineFamily>, limitations: string[]) => ({ sourceMode, runtimeVerified: false as const, engineFamily: family, parserProfile: 'webgal_4.6.4_beifeng_1.1' as const, limitations });
const add = (all: Diagnostic[], severity: Diagnostic['severity'], code: string, item: { startLine: number; endLine: number; command?: string }, message: string, detail?: string) => all.push({ severity, code, startLine: item.startLine, endLine: item.endLine, ...(item.command ? { command: item.command } : {}), message, ...(detail ? { detail: detail.slice(0, 200) } : {}) });
function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { let prev = row[0]!; row[0] = i; for (let j = 1; j <= b.length; j++) { const old = row[j]!; row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = old; } }
  return row[b.length]!;
}
function jsonType(value: string, type: 'array' | 'object'): boolean {
  try { const parsed: unknown = JSON.parse(value); return type === 'array' ? Array.isArray(parsed) : !!parsed && typeof parsed === 'object' && !Array.isArray(parsed); } catch { return false; }
}
function exportBlocker(item: Statement): boolean {
  return CONTROL_FLOW_COMMANDS.has(item.command) && !(item.command === 'choose' && analyzeChooseStatement(item).isSingleLineHint)
    || item.command === 'changeScene' && item.rawArgs.length > 0 || item.args.when !== undefined || item.args.userForward === true;
}
const COMMON_COMMAND_ALIASES: Record<string, string> = {
  playbgm: 'bgm',
  stopbgm: 'bgm:none',
  playse: 'playEffect',
  playsound: 'playEffect',
  playvocal: 'say (or -<vocalFile>)',
  playvoice: 'say (or -<vocalFile>)',
  setbg: 'changeBg',
  showbg: 'changeBg',
  setfigure: 'changeFigure',
  showfigure: 'changeFigure',
  hidefigure: 'changeFigure:none',
};
function validate(statements: Statement[], parseIssues: { startLine: number; endLine: number; code: string; message: string }[], family: z.output<typeof engineFamily>) {
  const all: Diagnostic[] = [];
  for (const issue of parseIssues) add(all, 'error', issue.code, issue, issue.message);
  const labels = new Set<string>();
  for (const item of statements) if (item.command === 'label' && item.content) { if (labels.has(item.content)) add(all, 'warning', 'duplicate_label', item, 'Label is defined more than once'); else labels.add(item.content); }
  let unreachable = false, blockerCount = 0, firstBlockerLine: number | undefined;
  for (const item of statements) {
    if (item.command === 'comment') continue;
    if (unreachable) add(all, 'warning', 'unreachable_after_change_scene', item, 'Statement follows an unconditional scene change');
    if (item.command === 'changeScene' && getStaticLinearSceneChange(item)) unreachable = true;
    if (exportBlocker(item)) { blockerCount++; firstBlockerLine ??= item.startLine; add(all, 'info', 'control_flow_export_blocker', item, 'Runtime control flow prevents a static linear export'); }
    if (item.command === 'setFilter') add(all, 'warning', 'noop_command_set_filter', item, 'setFilter parses but has no effect in the reference installation');
    if (item.fellBackToSay) {
      const raw = item.commandRaw;
      const lower = raw.toLowerCase();
      const exact = [...KNOWN_COMMANDS].find((known) => known.toLowerCase() === lower);
      const alias = COMMON_COMMAND_ALIASES[lower];
      const typo = /^[A-Za-z_][A-Za-z0-9_]{3,}$/.test(raw) && [...KNOWN_COMMANDS].some((known) => levenshtein(lower, known.toLowerCase()) <= 2);
      if (exact || raw === 'changeFigureDiff' || alias || typo) {
        add(all, 'warning',
          exact ? 'command_case_mismatch_fallback_to_say' : raw === 'changeFigureDiff' ? 'unsupported_command_fallback_to_say' : 'suspected_command_typo_fallback_to_say',
          item, 'Unknown command prefix falls back to dialogue',
          alias ? `Did you mean '${alias}'?` : exact ? `Did you mean '${exact}'?` : undefined);
      }
    }
    if (BEIFENG_COMMANDS.includes(item.command as typeof BEIFENG_COMMANDS[number])) {
      if (family === 'webgal') add(all, 'warning', 'beifeng_extension_on_official_engine', item, 'Beifeng extension is unavailable in bundled official WebGAL 4.6.4');
      if (family === 'unknown') add(all, 'info', 'beifeng_extension_engine_unverified', item, 'Engine family is unknown for this Beifeng extension');
    }
    if (item.command === 'changeFigure') {
      if (family === 'webgal' && (/\.(?:jsonl|wmdl|mp4|webm|mov)$/i.test(item.content) || item.args.type === 'video')) add(all, 'warning', 'mygo_only_figure_format', item, 'Figure format requires MyGO extension');
      if (/\.(?:skel|mkv)$/i.test(item.content) || item.args.type === 'spine') add(all, 'warning', 'unsupported_figure_format_for_export', item, 'Figure format is unsupported for static export');
    }
    const bodyType = item.command === 'setTempAnimation' ? 'array' : ['setTransform', 'setLighting', 'setCamera', 'setHandheld', 'setWind'].includes(item.command) ? 'object' : undefined;
    if (bodyType && !jsonType(item.content, bodyType as 'array' | 'object') && !parseIssues.some((p) => p.startLine === item.startLine)) add(all, 'error', 'invalid_json_body', item, `Command body must be a JSON ${bodyType}`);
    for (const key of ['transform', 'blink', 'focus']) if (item.args[key] !== undefined && !jsonType(String(item.args[key]), 'object')) add(all, 'error', 'invalid_json_arg', item, `-${key} must be a JSON object`);
    if (item.command === 'wait' && (item.content === '' || !Number.isFinite(Number(item.content)) || Number(item.content) < 0)) add(all, 'error', 'invalid_wait_duration', item, 'wait requires a nonnegative finite duration');
    if (item.command === 'choose') {
      const choice = analyzeChooseStatement(item);
      if (!choice.valid) add(all, 'error', 'invalid_choose_syntax', item, 'Each choice requires text and a target');
      if (choice.convertibleSingleChoose) add(all, 'info', 'convertible_single_choose', item, 'Single choice can be converted to a linear transition');
      if (choice.isSingleLineHint && !labels.has(choice.options[0]!.target)) add(all, 'warning', 'missing_single_line_hint_label', item, 'Single-line hint target label is missing');
      for (const option of choice.options) if (option.target && !option.target.includes('.') && !labels.has(option.target) && !choice.isSingleLineHint) add(all, 'warning', 'missing_local_label', item, 'Choice target label is not defined');
    }
    if (item.command === 'jumpLabel' && item.content && !labels.has(item.content)) add(all, 'warning', 'missing_local_label', item, 'Jump target label is not defined');
    if (['changeScene', 'callScene', 'jumpLabel', 'label', 'setAnimation'].includes(item.command) && !item.content) add(all, 'error', 'missing_required_content', item, 'Command requires nonempty content');
    const speakerError = invalidSpeakerSource(item); if (speakerError) add(all, 'error', 'invalid_speaker_source', item, speakerError);
    const seen = new Set<string>(); for (const arg of item.rawArgs) { if (seen.has(arg.key)) add(all, 'warning', 'duplicate_arg_key', item, 'Argument key is repeated; last value wins'); seen.add(arg.key); }
    if (hasRuntimeVariable(item.rawContent) || item.rawArgs.some((arg) => typeof arg.value === 'string' && hasRuntimeVariable(arg.value))) add(all, 'info', 'runtime_variable_interpolation', item, 'Runtime variable cannot be resolved statically');
    if (['unlockCg', 'unlockBgm', 'callSteam'].includes(item.command)) add(all, 'info', 'nonvisual_side_effect_command', item, 'Command has a nonvisual runtime side effect');
  }
  all.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.code.localeCompare(b.code));
  return { diagnostics: all, blockerCount, firstBlockerLine };
}
export function validateParsedScript(parsed: ParsedScript, family: z.output<typeof engineFamily>) {
  return validate(parsed.statements, parsed.issues, family);
}
function sceneError(error: unknown) {
  const code = (error as Error).message;
  return businessError(['INVALID_SCENE_PATH', 'SCENE_NOT_FOUND', 'FILE_TOO_LARGE', 'SCENE_UNREADABLE'].includes(code) ? code : 'SCENE_UNREADABLE', 'Saved scene cannot be read safely');
}
export async function validateScript(input: z.output<typeof validateScriptInputSchema>, options: DiscoveryOptions = {}) {
  if ((input.scenePath === undefined) === (input.scriptText === undefined) || input.scenePath && !input.projectId || input.projectId && input.engineFamily) return businessError('INVALID_ARGUMENTS', 'Specify exactly one of scenePath or scriptText; saved scenes require projectId and engineFamily is only for inline text without projectId');
  let text: string, sha256: string | undefined, scenePath: string | undefined, projectRelativePath: string | undefined;
  let family: z.output<typeof engineFamily> = input.engineFamily ?? 'unknown';
  const sourceMode = input.scenePath ? 'saved_scene' as const : 'inline_text' as const;
  if (input.projectId) {
    const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
    family = (await detectProjectEngine(context.projectDir)).family;
    if (input.scenePath) {
      if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory is missing');
      try { const saved = await readSavedSceneFile(context.sceneDir, input.scenePath); text = saved.fullText; sha256 = saved.sha256; scenePath = saved.scenePath; projectRelativePath = saved.projectRelativePath; }
      catch (error) { return sceneError(error); }
    } else text = input.scriptText!;
  } else text = input.scriptText!;
  if (sourceMode === 'inline_text' && Buffer.byteLength(text, 'utf8') > 1_048_576) return businessError('FILE_TOO_LARGE', 'Inline script exceeds the 1 MiB limit');
  const parsed = parseWebgalScript(text);
  const checked = validate(parsed.statements, parsed.issues, family);
  const errorCount = checked.diagnostics.filter((d) => d.severity === 'error').length, warningCount = checked.diagnostics.filter((d) => d.severity === 'warning').length, infoCount = checked.diagnostics.filter((d) => d.severity === 'info').length;
  const filtered = checked.diagnostics.filter((d) => input.severity === 'all' || d.severity === input.severity);
  const selected = filtered.slice(input.offset, input.offset + input.limit), nextOffset = input.offset + selected.length;
  return structuredResult(validateScriptOutputSchema, { sourceMode, ...(input.projectId ? { projectId: input.projectId } : {}), ...(scenePath ? { scenePath, projectRelativePath, sha256 } : {}),
    valid: errorCount === 0, totalLines: parsed.totalLines, statementCount: parsed.statements.length, errorCount, warningCount, infoCount,
    exportCompatibility: { linearStaticCompatible: checked.blockerCount === 0, blockerCount: checked.blockerCount, ...(checked.firstBlockerLine ? { firstBlockerLine: checked.firstBlockerLine } : {}) },
    total: filtered.length, offset: input.offset, limit: input.limit, truncated: nextOffset < filtered.length, ...(nextOffset < filtered.length ? { nextOffset } : {}), diagnostics: selected,
    analysisScope: makeScope(sourceMode, family, ['Static parser only; runtime rendering and editor buffers are unverified', 'Asset existence is not checked']) });
}
function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' ? String(value) : undefined;
}
function statementKind(item: Statement, effectiveSpeaker?: string): 'dialogue'|'narration'|'stage'|'audio'|'effect'|'control'|'comment'|'other' {
  if (item.command === 'comment') return 'comment';
  if (item.command === 'say') return effectiveSpeaker ? 'dialogue' : 'narration';
  if (['bgm', 'playEffect'].includes(item.command)) return 'audio';
  if (['changeBg', 'changeFigure', 'miniAvatar', 'setTextbox', 'filmMode', 'playVideo'].includes(item.command)) return 'stage';
  if (['pixiPerform', 'pixiInit', 'setTransform', 'setTempAnimation', 'setAnimation', 'setComplexAnimation', 'setTransition', 'setFilter', 'setCamera', 'setLighting', 'setWind', 'setHandheld'].includes(item.command)) return 'effect';
  if (CONTROL_FLOW_COMMANDS.has(item.command) || ['changeScene', 'label', 'end'].includes(item.command)) return 'control';
  return 'other';
}
function statementTarget(item: Statement): string | undefined {
  if (['changeScene', 'callScene', 'jumpLabel'].includes(item.command)) return item.content || undefined;
  if (item.command === 'changeBg') return 'bg-main';
  if (item.command === 'changeFigure') {
    const pos = POSITIONS.find((p) => item.args[p] === true) ?? stringArg(item.args.position) ?? 'center';
    return stringArg(item.args.id) || `fig-${pos}`;
  }
  if (item.command === 'say') {
    const pos = POSITIONS.find((p) => item.args[p] === true);
    return stringArg(item.args.figureId) || (pos ? `fig-${pos}` : undefined);
  }
  return stringArg(item.args.target);
}
export async function inspectScriptState(input: z.output<typeof inspectScriptStateInputSchema>, options: DiscoveryOptions = {}) {
  if (input.startLine && input.endLine && input.endLine < input.startLine) return businessError('INVALID_ARGUMENTS', 'endLine must be at least startLine');
  const context = await sceneProjectContext(input.projectId, options); if (context.error) return context.error;
  if (!context.sceneDir) return businessError('SCENE_NOT_FOUND', 'Scene directory is missing');
  let saved: Awaited<ReturnType<typeof readSavedSceneFile>>;
  try { saved = await readSavedSceneFile(context.sceneDir, input.scenePath); } catch (error) { return sceneError(error); }
  const parsed = parseWebgalScript(saved.fullText);
  const evaluatedAtLine = Math.min(input.atLine ?? parsed.totalLines, parsed.totalLines);
  const fullState = analyzeStageState(parsed.statements);
  const state = input.atLine === undefined ? fullState : analyzeStageState(parsed.statements, evaluatedAtLine);
  const fullIssues = fullState.issues;
  let markerResult = { available: false, matchedCount: 0, unmatchedCount: 0, truncated: false, warnings: [] as string[], items: [] as ReturnType<typeof matchAuthoringMarkers>['items'] };
  if (input.includeAuthoringMarkers) {
    try {
      const markerFile = await resolveToolInputPath(context.projectDir, '.webvideo-plus/authoring.json', { expectedType: 'file' });
      if ((await stat(markerFile)).size > 4 * 1024 * 1024) throw new Error('too large');
      const raw = await readFile(markerFile); if (raw.length > 4 * 1024 * 1024) throw new Error('too large');
      const matched = matchAuthoringMarkers(JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')) as unknown, saved.scenePath, parsed.statements);
      markerResult = { available: true, matchedCount: matched.matchedCount, unmatchedCount: matched.unmatchedCount, truncated: matched.items.length > 200, warnings: [], items: matched.items.slice(0, 200) };
    } catch (error) { if (!/does not exist/.test(String(error))) markerResult.warnings.push('Authoring markers are invalid or unreadable'); }
  }
  const indexed = parsed.statements.map((item, index) => ({ item, effectiveSpeaker: fullState.effectiveSpeakers.get(index) }));
  const filtered = input.includeStatements ? indexed.filter(({ item, effectiveSpeaker }) => (!input.startLine || item.endLine >= input.startLine) && (!input.endLine || item.startLine <= input.endLine) && (!input.query || [effectiveSpeaker, item.speaker, item.command, item.commandRaw, item.content].some((v) => v?.toLowerCase().includes(input.query!.toLowerCase())))) : [];
  const selected = filtered.slice(input.offset, input.offset + input.limit), nextOffset = input.offset + selected.length;
  return structuredResult(inspectScriptStateOutputSchema, { projectId: input.projectId, scenePath: saved.scenePath, projectRelativePath: saved.projectRelativePath, sha256: saved.sha256,
    totalLines: parsed.totalLines, statementCount: parsed.statements.length, evaluatedAtLine, stateConfidence: state.stateConfidence,
    ...(state.firstBarrierLine !== undefined ? { firstBarrierLine: state.firstBarrierLine, firstBarrierReason: state.firstBarrierReason } : {}),
    stageState: { ...state.stageState, speaker: safeText(state.stageState.speaker), background: state.stageState.background ? safeText(state.stageState.background) : undefined,
      bgm: state.stageState.bgm ? safeText(state.stageState.bgm) : undefined, miniAvatar: state.stageState.miniAvatar ? safeText(state.stageState.miniAvatar) : undefined,
      activeFigures: state.stageState.activeFigures.map((f) => ({ ...f, id: safeText(f.id), file: safeText(f.file), position: safeText(f.position),
        ...(f.motion ? { motion: safeText(f.motion) } : {}), ...(f.expression ? { expression: safeText(f.expression) } : {}) })), activePixiEffects: state.stageState.activePixiEffects.map(safeText) },
    stateIssuesTotal: fullIssues.length, stateIssuesTruncated: fullIssues.length > 200, stateIssues: fullIssues.slice(0, 200).map((i: StateIssue) => ({ ...i, ...(i.figureId ? { figureId: safeText(i.figureId) } : {}) })),
    authoringMarkers: { ...markerResult, items: markerResult.items.map((i) => ({ ...i, ...(i.id ? { id: safeText(i.id) } : {}), status: safeText(i.status),
      ...(i.kind ? { kind: safeText(i.kind) } : {}), textPreview: safeText(i.textPreview) })) },
    statementsTotal: filtered.length, offset: input.offset, limit: input.limit, truncated: input.includeStatements && nextOffset < filtered.length,
    ...(input.includeStatements && nextOffset < filtered.length ? { nextOffset } : {}),
    statements: selected.map(({ item, effectiveSpeaker }) => {
      const target = statementTarget(item);
      return { statementId: `${item.startLine}:${item.endLine}`, startLine: item.startLine, endLine: item.endLine,
        command: item.command, commandRaw: safeText(item.commandRaw), kind: statementKind(item, effectiveSpeaker),
        ...(effectiveSpeaker ? { speaker: safeText(effectiveSpeaker) } : {}),
        ...(target ? { target: safeText(target) } : {}), contentPreview: safeText(item.content.slice(0, 200)),
        flags: { next: item.args.next === true, keep: item.args.keep === true, when: item.args.when !== undefined, userForward: item.args.userForward === true } };
    }),
    analysisScope: makeScope('saved_scene', (await detectProjectEngine(context.projectDir)).family, ['Static state after control flow may differ at runtime', 'Runtime rendering and editor buffers are unverified']) });
}
