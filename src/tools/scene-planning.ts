import * as z from 'zod/v4';
import { loadLocalConfig } from '../config/index.js';
import { parseWebgalScript } from '../webgal/script-parser.js';
import { applyPatches, planBatch, planEdits, PlannerError, type BatchOperation, type EditOp } from '../webgal/scene-planner.js';
import { detectProjectEngine, type DiscoveryOptions } from './project-discovery.js';
import { loadStaticCharacterMap, loadStaticFilterPresets } from './local-presets.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';
import { readSavedSceneFile } from './scene-reading.js';
import { validateParsedScript } from './script-validation.js';

const engineFamily = z.enum(['mygo', 'webgal', 'lovelive', 'custom', 'unknown']);
const targetRef = z.union([
  z.strictObject({ statementId: z.string().regex(/^\d+:\d+$/).describe('One-based startLine:endLine statement ID from inspect_script_state') }),
  z.strictObject({ anchor: z.strictObject({
    text: z.string().min(1).describe('Normalized statement source text'),
    previous: z.string().optional().describe('Optional normalized preceding statement text for disambiguation'),
    next: z.string().optional().describe('Optional normalized following statement text for disambiguation'),
    startLine: z.number().int().min(1).optional().describe('Optional 1-based startLine tie-breaker'),
  }).describe('Stable statement anchor') }),
]);
const argValue = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
export const sceneEditSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('insert'), target: targetRef.optional().describe('Target statement for before/after; omit for start/end'), position: z.enum(['before', 'after', 'start', 'end']).describe('Insertion position relative to target or scene bounds'), text: z.string().min(1).describe('Nonempty WebGAL statement text to insert') }),
  z.strictObject({ op: z.literal('replace_statement'), target: targetRef.describe('Statement to replace'), text: z.string().min(1).describe('Nonempty replacement WebGAL script text') }),
  z.strictObject({ op: z.literal('delete_statement'), target: targetRef.describe('Statement to delete') }),
  z.strictObject({ op: z.literal('set_args'), target: targetRef.describe('Statement whose arguments to rewrite'), updates: z.record(z.string(), argValue).describe('Argument updates; false, empty string, or null removes the argument') }),
  z.strictObject({ op: z.literal('replace_content'), target: targetRef.describe('Statement whose content to replace'), content: z.string().describe('New statement content; semicolons and newlines are safely escaped') }),
  z.strictObject({ op: z.literal('find_replace_text'), find: z.string().min(1).describe('Substring to find in statement content'), replace: z.string().describe('Replacement substring'), all: z.boolean().default(false).describe('Replace all matching occurrences instead of the first'), target: targetRef.optional().describe('Optional single statement to restrict replacement to') }),
]);
const common = {
  projectId: z.string().min(1).describe('Stable project ID returned by list_projects'),
  scenePath: z.string().min(1).describe('Saved .txt path relative to game/scene'),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe('Optional original-byte SHA-256 precondition from read_scene'),
  includeProposedText: z.boolean().default(false).describe('Include bounded BOM-free proposed scene text; defaults to false to save context'),
  offset: z.number().int().min(0).default(0).describe('Zero-based hunk offset'),
  limit: z.number().int().min(1).max(200).default(50).describe('Maximum hunks to return, from 1 to 200'),
};
export const planScenePatchInputSchema = z.strictObject({ ...common, edits: z.array(sceneEditSchema).min(1).max(50).describe('Ordered list of 1 to 50 non-overlapping local edit operations') });
const selection = {
  statementIds: z.array(z.string().regex(/^\d+:\d+$/)).optional().describe('Optional statement IDs to limit this batch rule to'),
  startLine: z.number().int().min(1).optional().describe('Optional 1-based first line of selection window'),
  endLine: z.number().int().min(1).optional().describe('Optional 1-based last line of selection window'),
};
const effect = z.record(z.string(), z.unknown());
const commands = z.enum(['say', 'changeBg', 'changeFigure', 'playVideo', 'playEffect', 'setAnimation', 'setComplexAnimation', 'setTransform', 'setTempAnimation', 'setTransition', 'pixiPerform', 'pixiInit', 'miniAvatar', 'setTextbox', 'filmMode', 'setLighting', 'setCamera', 'setHandheld', 'setWind']);
const operation = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('id_completion'), overwrite: z.boolean().default(true).describe('Overwrite existing explicit figure IDs and dialogue figureId arguments'), ignorePresence: z.boolean().default(false).describe('Assign dialogue figureId even if the character is not currently tracked on stage'), characterMap: z.array(z.strictObject({ id: z.string().min(1).describe('Canonical figure ID'), names: z.array(z.string().min(1)).describe('Character display names or path aliases') })).optional().describe('Optional explicit character map; falls back to static installRoot characters.json') }),
  z.strictObject({ type: z.literal('auto_exit'), ...selection }),
  z.strictObject({ type: z.literal('expression_prep'), ...selection, ignoreExisting: z.boolean().default(false).describe('Insert changeFigure even if the immediately preceding line already prepared the same figure'), allowNonRecommended: z.boolean().default(false).describe('Allow preparing narration or offscreen dialogue when a single figure is on stage') }),
  z.strictObject({ type: z.literal('batch_next'), ...selection, commands: z.array(commands).optional().describe('Commands to append -next to; defaults to all supported commands except say') }),
  z.strictObject({ type: z.literal('filter_change'), ...selection, mode: z.enum(['add', 'replace', 'delete']).describe('Whether to add new setTransform filters, replace existing filter fields, or delete matched filters'), allowAnimations: z.boolean().default(false).describe('In add mode, also append filters after standalone animation statements'), deleteWholeStatement: z.boolean().default(false).describe('In delete mode, delete the entire setTransform statement even if unrelated fields remain'),
    backgroundEffects: z.array(effect).optional().describe('Explicit numeric filter objects for bg-main in add mode'),
    figureEffects: z.array(effect).optional().describe('Explicit numeric filter objects for figures in add mode'),
    backgroundPreset: z.string().min(1).optional().describe('Static filter preset ID or name for bg-main in add mode'),
    figurePreset: z.string().min(1).optional().describe('Static filter preset ID or name for figures in add mode'),
    matchEffects: z.array(effect).optional().describe('Explicit numeric filter objects to match in replace/delete mode'),
    matchPreset: z.string().min(1).optional().describe('Static filter preset ID or name to match in replace/delete mode'),
    replacementEffects: z.array(effect).optional().describe('Explicit numeric replacement filter objects in replace mode'),
    replacementPreset: z.string().min(1).optional().describe('Static replacement filter preset ID or name in replace mode') }),
]);
export const planBatchEditInputSchema = z.strictObject({ ...common, operation: operation.describe('Strongly typed WebVideo+ batch planning rule') });
const anchor = z.object({ startLine: z.number().int(), endLine: z.number().int(), text: z.string(), previous: z.string(), next: z.string() });
const hunk = z.object({ hunkIndex: z.number().int(), startLineBefore: z.number().int(), endLineBefore: z.number().int(), startLineAfter: z.number().int(), endLineAfter: z.number().int(), beforeText: z.string(), afterText: z.string(), anchor, summary: z.string() });
const diagnostic = z.object({ severity: z.enum(['error', 'warning', 'info']), code: z.string(), startLine: z.number().int(), endLine: z.number().int(), command: z.string().optional(), message: z.string(), detail: z.string().optional() });
export const postValidationSchema = z.object({ valid: z.boolean(), errorCount: z.number().int(), warningCount: z.number().int(), newErrorCount: z.number().int(), newWarningCount: z.number().int(), diagnosticsTruncated: z.boolean(), diagnostics: z.array(diagnostic) });
export const planScenePatchOutputSchema = z.object({
  projectId: z.string(), scenePath: z.string(), projectRelativePath: z.string(), baseSha256: z.string(), hasBom: z.boolean(), lineEnding: z.enum(['crlf', 'lf', 'mixed', 'none']),
  changed: z.boolean(), changeCount: z.number().int(), totalLinesBefore: z.number().int(), totalLinesAfter: z.number().int(), affectedScenes: z.array(z.string()),
  hunksTotal: z.number().int(), offset: z.number().int(), limit: z.number().int(), truncated: z.boolean(), nextOffset: z.number().int().optional(), hunks: z.array(hunk),
  unifiedDiff: z.string(), diffTruncated: z.boolean(), proposedText: z.string().optional(), proposedTextTruncated: z.boolean().optional(), postValidation: postValidationSchema,
  warnings: z.array(z.string()), analysisScope: z.object({ sourceMode: z.literal('saved_scene'), runtimeVerified: z.literal(false), engineFamily, parserProfile: z.literal('webgal_4.6.4_beifeng_1.1'), limitations: z.array(z.string()) }),
});
export const planBatchEditOutputSchema = planScenePatchOutputSchema.extend({ operationType: z.enum(['id_completion', 'auto_exit', 'expression_prep', 'batch_next', 'filter_change']),
  batchStats: z.object({ matchedCount: z.number().int(), modifiedCount: z.number().int(), insertedCount: z.number().int(), skippedCount: z.number().int() }) });

type CommonInput = Pick<z.output<typeof planScenePatchInputSchema>, 'projectId' | 'scenePath' | 'expectedSha256' | 'includeProposedText' | 'offset' | 'limit'>;
function utf8Prefix(value: string, budget: number): string {
  let result = '', bytes = 0;
  for (const char of value) { const cost = Buffer.byteLength(char, 'utf8'); if (bytes + cost > budget) break; result += char; bytes += cost; }
  return result;
}
async function sourceFor(input: CommonInput, options: DiscoveryOptions) {
  const context = await sceneProjectContext(input.projectId, options);
  if (context.error) return { error: context.error } as const;
  if (!context.sceneDir) return { error: businessError('SCENE_NOT_FOUND', 'Scene directory is missing') } as const;
  try {
    const saved = await readSavedSceneFile(context.sceneDir, input.scenePath);
    if (input.expectedSha256 && saved.sha256.toLowerCase() !== input.expectedSha256.toLowerCase()) return { error: businessError('SHA256_MISMATCH', 'Saved scene has changed') } as const;
    const family = (await detectProjectEngine(context.projectDir)).family;
    return { saved, family } as const;
  } catch (error) {
    const code = (error as Error).message;
    return { error: businessError(['INVALID_SCENE_PATH', 'SCENE_NOT_FOUND', 'FILE_TOO_LARGE'].includes(code) ? code : 'SCENE_UNREADABLE', 'Saved scene cannot be read safely') } as const;
  }
}
export function diffDiagnostics(beforeList: z.output<typeof diagnostic>[], afterList: z.output<typeof diagnostic>[]) {
  const counts = new Map<string, number>();
  const keyOf = (d: z.output<typeof diagnostic>) => `${d.severity}\0${d.code}\0${d.command ?? ''}\0${d.message}`;
  for (const d of beforeList) counts.set(keyOf(d), (counts.get(keyOf(d)) ?? 0) + 1);
  const newlyAdded: z.output<typeof diagnostic>[] = [];
  for (const d of afterList) {
    const key = keyOf(d);
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) counts.set(key, remaining - 1);
    else newlyAdded.push(d);
  }
  const newErrorCount = newlyAdded.filter((d) => d.severity === 'error').length;
  const newWarningCount = newlyAdded.filter((d) => d.severity === 'warning').length;
  const priority = [...newlyAdded.filter((d) => d.severity === 'error'), ...afterList.filter((d) => d.severity === 'error' && !newlyAdded.includes(d)),
    ...newlyAdded.filter((d) => d.severity !== 'error'), ...afterList.filter((d) => d.severity !== 'error' && !newlyAdded.includes(d))];
  return { newErrorCount, newWarningCount, diagnostics: priority.slice(0, 20), diagnosticsTruncated: priority.length > 20 };
}
function planResult(input: CommonInput, source: Awaited<ReturnType<typeof sourceFor>> & { saved: NonNullable<Awaited<ReturnType<typeof sourceFor>>['saved']> }, patches: ReturnType<typeof planEdits>, warnings: string[]) {
  const { saved, family } = source;
  const normalized = saved.fullText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const before = parseWebgalScript(normalized);
  const beforeChecked = validateParsedScript(before, family!);
  const applied = applyPatches(normalized, patches);
  const after = parseWebgalScript(applied.after);
  const checked = validateParsedScript(after, family!);
  const errorCount = checked.diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = checked.diagnostics.filter((d) => d.severity === 'warning').length;
  const postDiff = diffDiagnostics(beforeChecked.diagnostics, checked.diagnostics);
  const selected = applied.hunks.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + selected.length;
  const proposed = saved.lineEnding === 'crlf' ? applied.after.replace(/\n/g, '\r\n') : applied.after;
  const proposedTextTruncated = Buffer.byteLength(proposed, 'utf8') > 262144;
  return { projectId: input.projectId, scenePath: saved.scenePath, projectRelativePath: saved.projectRelativePath, baseSha256: saved.sha256,
    hasBom: saved.hasBom, lineEnding: saved.lineEnding, changed: applied.after !== normalized, changeCount: applied.hunks.length,
    totalLinesBefore: before.totalLines, totalLinesAfter: after.totalLines, affectedScenes: applied.hunks.length ? [saved.scenePath] : [],
    hunksTotal: applied.hunks.length, offset: input.offset, limit: input.limit, truncated: nextOffset < applied.hunks.length,
    ...(nextOffset < applied.hunks.length ? { nextOffset } : {}), hunks: selected, unifiedDiff: applied.unifiedDiff, diffTruncated: applied.diffTruncated,
    ...(input.includeProposedText ? { proposedText: proposedTextTruncated ? utf8Prefix(proposed, 262144) : proposed, proposedTextTruncated } : {}),
    postValidation: { valid: errorCount === 0, errorCount, warningCount, newErrorCount: postDiff.newErrorCount, newWarningCount: postDiff.newWarningCount,
      diagnosticsTruncated: postDiff.diagnosticsTruncated, diagnostics: postDiff.diagnostics }, warnings,
    analysisScope: { sourceMode: 'saved_scene' as const, runtimeVerified: false as const, engineFamily: family!, parserProfile: 'webgal_4.6.4_beifeng_1.1' as const,
      limitations: ['Saved scene and static parser only; editor buffer, backups and runtime rendering are unverified'] } };
}
function errorResult(error: unknown) { return error instanceof PlannerError ? businessError(error.code, error.message) : businessError('PLANNING_FAILED', 'Scene could not be planned safely'); }
export async function planScenePatch(input: z.output<typeof planScenePatchInputSchema>, options: DiscoveryOptions = {}) {
  const source = await sourceFor(input, options); if (source.error) return source.error;
  try {
    const normalized = source.saved.fullText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parsed = parseWebgalScript(normalized);
    return structuredResult(planScenePatchOutputSchema, planResult(input, source, planEdits(normalized, parsed, input.edits as EditOp[]), []));
  } catch (error) { return errorResult(error); }
}
export async function planBatchEdit(input: z.output<typeof planBatchEditInputSchema>, options: DiscoveryOptions = {}) {
  const source = await sourceFor(input, options); if (source.error) return source.error;
  try {
    const op = { ...input.operation } as z.output<typeof operation>;
    if ('startLine' in op && op.startLine !== undefined && op.endLine !== undefined && op.endLine < op.startLine) return businessError('INVALID_ARGUMENTS', 'endLine must be at least startLine');
    const warnings: string[] = [];
    if (op.type === 'id_completion' && !op.characterMap) {
      const state = options.configState ?? await loadLocalConfig(options);
      const loaded = await loadStaticCharacterMap(state); op.characterMap = loaded.entries; warnings.push(...loaded.warnings);
    }
    if (op.type === 'filter_change') {
      const fields = [['backgroundPreset', 'backgroundEffects'], ['figurePreset', 'figureEffects'], ['matchPreset', 'matchEffects'], ['replacementPreset', 'replacementEffects']] as const;
      if (fields.some(([preset, effects]) => op[preset] && op[effects])) return businessError('INVALID_ARGUMENTS', 'Preset and explicit effects are mutually exclusive');
      if (fields.some(([preset]) => op[preset])) {
        const state = options.configState ?? await loadLocalConfig(options);
        const loaded = await loadStaticFilterPresets(state);
        warnings.push(...loaded.warnings, 'Static bundled filter presets only; custom filters saved in the running WebVideo+ service are not included');
        for (const [preset, effects] of fields) if (op[preset]) {
          const needle = op[preset]!;
          const found = loaded.presets.find((entry) => entry.id === needle || entry.name === needle || entry.name.toLowerCase() === needle.toLowerCase());
          if (!found) return businessError('FILTER_PRESET_UNAVAILABLE', 'Static filter preset was not found');
          op[effects] = found.effects;
        }
      }
      if (op.mode === 'add' && (op.matchEffects || op.matchPreset || op.replacementEffects || op.replacementPreset || op.deleteWholeStatement)) return businessError('INVALID_ARGUMENTS', 'Add mode has incompatible options');
      if (op.mode !== 'add' && (op.backgroundEffects || op.backgroundPreset || op.figureEffects || op.figurePreset || op.allowAnimations)) return businessError('INVALID_ARGUMENTS', 'Replace or delete has incompatible options');
      if (op.mode === 'delete' && (op.replacementEffects || op.replacementPreset)) return businessError('INVALID_ARGUMENTS', 'Delete mode cannot have replacement effects');
      if (op.mode === 'replace' && op.deleteWholeStatement) return businessError('INVALID_ARGUMENTS', 'Replace mode cannot delete the whole statement');
    }
    const normalized = source.saved.fullText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const batch = planBatch(normalized, parseWebgalScript(normalized), op as BatchOperation);
    return structuredResult(planBatchEditOutputSchema, { ...planResult(input, source, batch.patches, [...warnings, ...batch.warnings]), operationType: op.type, batchStats: batch.stats });
  } catch (error) { return errorResult(error); }
}
