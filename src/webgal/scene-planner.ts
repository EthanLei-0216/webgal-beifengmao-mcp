/** Pure in-memory scene planning. All offsets refer to BOM-free, LF-normalized text. */
import { buildStatementAnchor, jsonEnd, parseWebgalScript, POSITIONS, type ParsedScript, type Statement } from './script-parser.js';
import { stateBarrier } from './stage-state.js';

export type TargetRef = { statementId: string } | { anchor: { text: string; previous?: string; next?: string; startLine?: number } };
export type RawPatch = { startOffset: number; endOffset: number; afterLf: string; summary: string; anchor: ReturnType<typeof buildStatementAnchor> };
export type EditOp =
  | { op: 'insert'; target?: TargetRef; position: 'before' | 'after' | 'start' | 'end'; text: string }
  | { op: 'replace_statement'; target: TargetRef; text: string }
  | { op: 'delete_statement'; target: TargetRef }
  | { op: 'set_args'; target: TargetRef; updates: Record<string, string | number | boolean | null> }
  | { op: 'replace_content'; target: TargetRef; content: string }
  | { op: 'find_replace_text'; find: string; replace: string; all?: boolean; target?: TargetRef };
export type BatchOperation =
  | { type: 'id_completion'; overwrite: boolean; ignorePresence: boolean; characterMap?: Array<{ id: string; names: string[] }> }
  | { type: 'auto_exit'; statementIds?: string[]; startLine?: number; endLine?: number }
  | { type: 'expression_prep'; statementIds?: string[]; startLine?: number; endLine?: number; ignoreExisting: boolean; allowNonRecommended: boolean }
  | { type: 'batch_next'; commands?: string[]; statementIds?: string[]; startLine?: number; endLine?: number }
  | { type: 'filter_change'; mode: 'add' | 'replace' | 'delete'; statementIds?: string[]; startLine?: number; endLine?: number; allowAnimations: boolean; deleteWholeStatement: boolean;
    backgroundEffects?: Record<string, unknown>[]; figureEffects?: Record<string, unknown>[]; matchEffects?: Record<string, unknown>[]; replacementEffects?: Record<string, unknown>[] };
export class PlannerError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const fail = (code: string, message: string): never => { throw new PlannerError(code, message); };
const norm = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
const normEol = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const idOf = (s: Statement) => `${s.startLine}:${s.endLine}`;
const stringArg = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' ? String(value) : undefined;
const posOf = (s: Statement) => POSITIONS.find((p) => s.args[p] === true) ?? stringArg(s.args.position) ?? 'center';
const figureId = (s: Statement) => stringArg(s.args.id) ?? `fig-${posOf(s)}`;
const JSON_COMMANDS = new Set(['setCamera', 'setLighting', 'setHandheld', 'setWind']);
const SCALAR_FILTER_FIELDS = new Set([
  'rotation', 'alpha', 'blur', 'brightness', 'contrast', 'saturation', 'gamma',
  'colorRed', 'colorGreen', 'colorBlue',
  'bloom', 'bloomBrightness', 'bloomBlur', 'bloomThreshold',
  'bevel', 'bevelThickness', 'bevelRotation', 'bevelSoftness', 'bevelRed', 'bevelGreen', 'bevelBlue',
  'oldFilm', 'dotFilm', 'reflectionFilm', 'glitchFilm', 'rgbFilm', 'godrayFilm',
  'shockwaveFilter', 'radiusAlphaFilter',
]);

export function resolveTargetStatement(parsed: ParsedScript, target: TargetRef): { statement: Statement; index: number } {
  if ('statementId' in target) {
    const index = parsed.statements.findIndex((s) => idOf(s) === target.statementId);
    if (index < 0) return fail('ANCHOR_NOT_FOUND', 'Target statement was not found');
    return { statement: parsed.statements[index]!, index };
  }
  const a = target.anchor;
  let candidates = parsed.statements.map((_, index) => index).filter((index) => buildStatementAnchor(parsed.statements, index).text === norm(a.text));
  if (!candidates.length) return fail('ANCHOR_NOT_FOUND', 'Target anchor was not found');
  if (candidates.length > 1 && (a.previous !== undefined || a.next !== undefined)) {
    candidates = candidates.filter((index) => {
      const found = buildStatementAnchor(parsed.statements, index);
      return (a.previous === undefined || found.previous === norm(a.previous)) && (a.next === undefined || found.next === norm(a.next));
    });
  }
  if (candidates.length > 1 && a.startLine !== undefined) candidates = candidates.filter((index) => parsed.statements[index]!.startLine === a.startLine);
  if (!candidates.length) return fail('ANCHOR_NOT_FOUND', 'Target anchor was not found');
  if (candidates.length > 1) return fail('ANCHOR_AMBIGUOUS', 'Target anchor matches multiple statements');
  const index = candidates[0]!;
  return { statement: parsed.statements[index]!, index };
}

function splitSafeTail(statement: Statement): { head: string; args: string; comment: string } {
  const source = statement.source;
  let bodyEnd = source.length;
  if (JSON_COMMANDS.has(statement.command)) {
    const brace = source.indexOf('{', source.indexOf(':') + 1);
    if (brace >= 0) {
      const end = jsonEnd(source, brace);
      if (end < 0) return fail('INVALID_PATCH_VALUE', 'JSON body is incomplete');
      const match = /(?<!\\);/.exec(source.slice(end));
      if (match) bodyEnd = end + match.index;
    }
  } else { const match = /(?<!\\);/.exec(source); if (match) bodyEnd = match.index; }
  const beforeComment = source.slice(0, bodyEnd);
  const argsAt = JSON_COMMANDS.has(statement.command)
    ? (() => { const brace = beforeComment.indexOf('{', beforeComment.indexOf(':') + 1); const end = brace < 0 ? -1 : jsonEnd(beforeComment, brace); return end < 0 ? beforeComment.length : beforeComment.indexOf(' -', end); })()
    : beforeComment.indexOf(' -');
  const at = argsAt < 0 ? beforeComment.length : argsAt;
  return { head: beforeComment.slice(0, at), args: beforeComment.slice(at), comment: source.slice(bodyEnd) };
}

function tokenKey(token: string): string {
  const trimmed = token.trim();
  const eq = trimmed.indexOf('=');
  if (eq < 0 && /\.(?:ogg|mp3|wav|opus)$/i.test(trimmed)) return 'vocal';
  return eq < 0 ? trimmed : trimmed.slice(0, eq);
}

function verifiedRewrite(before: Statement, after: string, updates: Record<string, string | number | boolean | null>): string {
  const parsed = parseWebgalScript(after).statements.filter((s) => s.command !== 'comment');
  if (parsed.length !== 1 || parsed[0]!.command !== before.command) return fail('INVALID_PATCH_VALUE', 'Rewrite changed the statement command or count');
  const result = parsed[0]!;
  for (const [key, value] of Object.entries(before.args)) if (!(key in updates) && result.args[key] !== value) return fail('INVALID_PATCH_VALUE', 'Rewrite changed an unrelated argument');
  for (const [key, value] of Object.entries(updates)) {
    const expected = value === null || value === false || value === '' ? undefined : value === true ? true : typeof value === 'string' && value !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    if (result.args[key] !== expected) return fail('INVALID_PATCH_VALUE', 'Argument could not be rewritten safely');
  }
  return after;
}

export function rewriteStatementArgs(statement: Statement, updates: Record<string, string | number | boolean | null>): string {
  const keys = new Set(Object.keys(updates));
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Za-z_]\w*$/.test(key) || typeof value === 'string' && (/[\r\n;\0]/.test(value) || value.includes(' -')) || typeof value === 'number' && !Number.isFinite(value))
      return fail('INVALID_PATCH_VALUE', 'Argument name or value is unsafe');
  }
  const parts = splitSafeTail(statement);
  const kept = parts.args.split(' -').slice(1).map((token) => token.trim()).filter((token) => token && !keys.has(tokenKey(token)));
  const added = Object.entries(updates).flatMap(([key, value]) => value === null || value === false || value === '' ? [] : [`${key}${value === true ? '' : `=${value}`}`]);
  const rebuilt = `${parts.head.trimEnd()}${[...kept, ...added].map((token) => ` -${token}`).join('')}${parts.comment}`;
  return verifiedRewrite(statement, rebuilt, updates);
}

export function rewriteStatementContent(statement: Statement, newContent: string): string {
  if (newContent.includes('\0')) return fail('INVALID_PATCH_VALUE', 'Content contains a null byte');
  const parts = splitSafeTail(statement);
  const colon = parts.head.indexOf(':');
  if (colon < 0) return fail('INVALID_PATCH_VALUE', 'Statement has no content separator');
  const isJson = JSON_COMMANDS.has(statement.command) && newContent.trimStart().startsWith('{');
  const content = isJson ? newContent.replace(/;/g, '\\u003b') : newContent.replace(/\r\n|\r|\n/g, '|').replace(/(?<!\\);/g, '\\;');
  if (isJson) {
    try { const value: unknown = JSON.parse(content); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); }
    catch { return fail('INVALID_PATCH_VALUE', 'Content is not a JSON object'); }
  }
  const result = `${parts.head.slice(0, colon + 1)}${content}${parts.args}${parts.comment}`;
  const parsed = parseWebgalScript(result).statements.filter((s) => s.command !== 'comment');
  if (parsed.length !== 1 || parsed[0]!.command !== statement.command || JSON.stringify(parsed[0]!.args) !== JSON.stringify(statement.args)) return fail('INVALID_PATCH_VALUE', 'Content rewrite changed the command or arguments');
  return result;
}

function patchFor(source: string, statements: Statement[], index: number, after: string, summary: string): RawPatch {
  const s = statements[index]!;
  const original = source.slice(s.startOffset, s.endOffset);
  const suffix = original.endsWith('\n') ? '\n' : '';
  const afterLf = after ? normEol(after) + suffix : '';
  return { startOffset: s.startOffset, endOffset: s.endOffset, afterLf, summary, anchor: buildStatementAnchor(statements, index) };
}

function insertionAtOffset(source: string, at: number, text: string, summary: string, anchor: ReturnType<typeof buildStatementAnchor>): RawPatch {
  if (text.includes('\0') || !text.trim()) return fail('INVALID_PATCH_VALUE', 'Inserted text must be nonempty and safe');
  const prefix = at > 0 && !source.slice(0, at).endsWith('\n') ? '\n' : '';
  return { startOffset: at, endOffset: at, afterLf: `${prefix}${normEol(text).replace(/\n+$/, '')}\n`, summary, anchor };
}

function insertion(source: string, statements: Statement[], index: number, text: string, position: 'before' | 'after', summary: string): RawPatch {
  const s = statements[index]!;
  const at = position === 'before' ? s.startOffset : s.endOffset;
  return insertionAtOffset(source, at, text, summary, buildStatementAnchor(statements, index));
}

export function planEdits(source: string, parsed: ParsedScript, edits: EditOp[]): RawPatch[] {
  const patches: RawPatch[] = [];
  for (const edit of edits) {
    if (edit.op === 'insert') {
      if (edit.position === 'start' || edit.position === 'end') {
        if (edit.target) return fail('INVALID_ARGUMENTS', `position "${edit.position}" does not accept a target`);
        const at = edit.position === 'start' ? 0 : source.length;
        const anchor = edit.position === 'start'
          ? { startLine: 1, endLine: 1, text: '', previous: '', next: parsed.statements[0] ? norm(parsed.statements[0].source) : '' }
          : parsed.statements.length
            ? buildStatementAnchor(parsed.statements, parsed.statements.length - 1)
            : { startLine: 1, endLine: 1, text: '', previous: '', next: '' };
        patches.push(insertionAtOffset(source, at, edit.text, `Insert statement at ${edit.position}`, anchor));
        continue;
      }
      if (!edit.target) return fail('INVALID_ARGUMENTS', `position "${edit.position}" requires a target`);
      const { index } = resolveTargetStatement(parsed, edit.target);
      patches.push(insertion(source, parsed.statements, index, edit.text, edit.position, 'Insert statement'));
      continue;
    }
    if (edit.op === 'find_replace_text') {
      if (!edit.find || edit.find.includes('\0') || edit.replace.includes('\0')) return fail('INVALID_PATCH_VALUE', 'Find or replacement text is unsafe');
      const selected = edit.target ? [resolveTargetStatement(parsed, edit.target).index] : parsed.statements.map((_, index) => index);
      for (const index of selected) {
        const s = parsed.statements[index]!;
        if (!s.content.includes(edit.find)) continue;
        const content = edit.all ? s.content.replaceAll(edit.find, edit.replace) : s.content.replace(edit.find, edit.replace);
        const after = rewriteStatementContent(s, content);
        patches.push(patchFor(source, parsed.statements, index, after, 'Find and replace text'));
        if (!edit.all) break;
      }
      continue;
    }
    const { statement, index } = resolveTargetStatement(parsed, edit.target);
    if (edit.op === 'delete_statement') patches.push(patchFor(source, parsed.statements, index, '', 'Delete statement'));
    else if (edit.op === 'replace_statement') {
      if (edit.text.includes('\0') || !edit.text.trim()) return fail('INVALID_PATCH_VALUE', 'Replacement text must be nonempty and safe');
      patches.push(patchFor(source, parsed.statements, index, edit.text.replace(/\n+$/, ''), 'Replace statement'));
    } else if (edit.op === 'set_args') patches.push(patchFor(source, parsed.statements, index, rewriteStatementArgs(statement, edit.updates), 'Set arguments'));
    else patches.push(patchFor(source, parsed.statements, index, rewriteStatementContent(statement, edit.content), 'Replace content'));
  }
  return patches;
}

const NEXT_COMMANDS = new Set(['say', 'changeBg', 'changeFigure', 'playVideo', 'playEffect', 'setAnimation', 'setComplexAnimation', 'setTransform', 'setTempAnimation', 'setTransition', 'pixiPerform', 'pixiInit', 'miniAvatar', 'setTextbox', 'filmMode', 'setLighting', 'setCamera', 'setHandheld', 'setWind']);
type BatchStats = { matchedCount: number; modifiedCount: number; insertedCount: number; skippedCount: number };
type ActiveFigure = { id: string; actor?: string; file: string; position: string; source: string; explicit: boolean; order: number };

function selected(s: Statement, op: { statementIds?: string[]; startLine?: number; endLine?: number }): boolean {
  return (!op.statementIds || op.statementIds.includes(idOf(s))) && (op.startLine === undefined || s.startLine >= op.startLine) && (op.endLine === undefined || s.endLine <= op.endLine);
}

function matchCharacterPath(text: string, rows: Array<{ id: string; names: string[] }>): { id?: string; ambiguous: boolean } {
  const value = text.trim().toLowerCase().replace(/\\/g, '/').replace(/[\s\u3000]+/g, ' ');
  if (!value) return { ambiguous: false };
  const aliases = rows.flatMap((row) => row.names.map((name) => name.trim().toLowerCase().replace(/[\s\u3000]+/g, ' ')).filter(Boolean).map((name) => ({ id: row.id, name })));
  const knownIds = new Map(rows.map((row) => [row.id.toLowerCase(), row.id]));
  let bestScore = 0;
  let ids = new Set<string>();
  for (const { name, id } of aliases) {
    let at = -1;
    let matched = false;
    while ((at = value.indexOf(name, at + 1)) >= 0) {
      const latin = /^[a-z]/i.test(name) || /[a-z]$/i.test(name);
      if (!latin || (!/[a-z]/i.test(value[at - 1] ?? '') && !/[a-z]/i.test(value[at + name.length] ?? ''))) { matched = true; break; }
    }
    if (matched) {
      const score = name.replace(/\s/g, '').length;
      if (score > bestScore) { bestScore = score; ids = new Set([id]); }
      else if (score === bestScore) ids.add(id);
    }
  }
  if (!ids.size) {
    for (const token of value.split(/[/\_.\-\s]+/)) {
      const id = knownIds.get(token);
      if (id) ids.add(id);
    }
  }
  return { ...(ids.size === 1 ? { id: [...ids][0]! } : {}), ambiguous: ids.size > 1 };
}

function matchSpeakerId(speaker: string, rows: Array<{ id: string; names: string[] }>): string | undefined {
  const folded = speaker.trim().toLowerCase();
  if (!folded) return undefined;
  for (const row of rows) {
    if (row.id.toLowerCase() === folded) return row.id;
    if (row.names.some((name) => name.trim().toLowerCase() === folded)) return row.id;
  }
  return undefined;
}

function rewriteJsonTargets(value: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((entry) => rewriteJsonTargets(entry, ids));
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(object)) {
    if (key === 'figures' && Array.isArray(entry)) {
      out[key] = entry.map((id) => typeof id === 'string' ? ids.get(id) ?? id : id);
    } else if (key === 'target' && object.focus === 'figure' && typeof entry === 'string') {
      out[key] = ids.get(entry) ?? entry;
    } else if (key === 'objects' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const renamed: Record<string, unknown> = {};
      for (const [objId, objVal] of Object.entries(entry as Record<string, unknown>)) {
        const nextId = ids.get(objId) ?? objId;
        if (Object.hasOwn(renamed, nextId)) return fail('INVALID_PATCH_VALUE', `Duplicate camera object ID after rename: ${nextId}`);
        renamed[nextId] = rewriteJsonTargets(objVal, ids);
      }
      out[key] = renamed;
    } else if (key === 'objects' && Array.isArray(entry)) {
      out[key] = entry.map((id) => typeof id === 'string' ? ids.get(id) ?? id : id);
    } else {
      out[key] = rewriteJsonTargets(entry, ids);
    }
  }
  return out;
}

function asJson(s: Statement): Record<string, unknown> | undefined {
  try { const value: unknown = JSON.parse(s.content); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
  catch { return undefined; }
}

function effectObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('INVALID_FILTER_EFFECT', 'Filter effect must be an object');
  const effect = value as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(effect)) {
    if (key === 'position' || key === 'scale') {
      if (!field || typeof field !== 'object' || Array.isArray(field)) return fail('INVALID_FILTER_EFFECT', 'Position or scale must be an object');
      const vec: Record<string, number> = {};
      for (const [axis, n] of Object.entries(field as Record<string, unknown>)) {
        if (!['x', 'y'].includes(axis) || typeof n !== 'number' || !Number.isFinite(n)) return fail('INVALID_FILTER_EFFECT', 'Position or scale contains an invalid number');
        vec[axis] = n;
      }
      if (!Object.keys(vec).length) return fail('INVALID_FILTER_EFFECT', 'Position or scale must specify x or y');
      clean[key] = vec;
    } else if (!SCALAR_FILTER_FIELDS.has(key) || typeof field !== 'number' || !Number.isFinite(field)) {
      return fail('INVALID_FILTER_EFFECT', 'Filter contains an unknown or nonfinite field');
    } else clean[key] = field;
  }
  if (!Object.keys(clean).length) return fail('INVALID_FILTER_EFFECT', 'Filter effect must contain at least one supported field');
  return clean;
}

function flattenEffect(value: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(value)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenEffect(v as Record<string, unknown>, key, out);
    else out[key] = v;
  }
  return out;
}

function mergeEffect(base: Record<string, unknown>, added: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(added)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const existing = out[key] && typeof out[key] === 'object' && !Array.isArray(out[key]) ? out[key] as Record<string, unknown> : {};
      out[key] = mergeEffect(existing, value as Record<string, unknown>);
    } else out[key] = value;
  }
  return out;
}

function combinedEffect(effects: Record<string, unknown>[]): Record<string, unknown> {
  let merged: Record<string, unknown> = {};
  for (const effect of effects) merged = mergeEffect(merged, effectObject(effect));
  return merged;
}

function containsFields(value: Record<string, unknown>, match: Record<string, unknown>): boolean {
  const flatVal = flattenEffect(value);
  const flatMatch = flattenEffect(match);
  const keys = Object.keys(flatMatch);
  return keys.length > 0 && keys.every((key) => JSON.stringify(flatVal[key]) === JSON.stringify(flatMatch[key]));
}

function dropFields(value: Record<string, unknown>, match: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(value);
  for (const pathKey of Object.keys(flattenEffect(match))) {
    const parts = pathKey.split('.');
    let parent: Record<string, unknown> | undefined = out;
    for (const part of parts.slice(0, -1)) parent = parent?.[part] && typeof parent[part] === 'object' ? parent[part] as Record<string, unknown> : undefined;
    if (parent) delete parent[parts.at(-1)!];
  }
  for (const [key, entry] of Object.entries(out)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && !Object.keys(entry).length) delete out[key];
  }
  return out;
}

export function planBatch(source: string, parsed: ParsedScript, operation: BatchOperation): { patches: RawPatch[]; stats: BatchStats; warnings: string[] } {
  const statements = parsed.statements;
  const patches: RawPatch[] = [], warnings: string[] = [];
  const stats: BatchStats = { matchedCount: 0, modifiedCount: 0, insertedCount: 0, skippedCount: 0 };
  const put = (index: number, after: string, summary: string) => { if (after !== statements[index]!.source) { patches.push(patchFor(source, statements, index, after, summary)); stats.modifiedCount++; } else stats.skippedCount++; };
  const insertBefore = (index: number, text: string, summary: string) => { patches.push(insertion(source, statements, index, text, 'before', summary)); stats.insertedCount++; };
  const active = new Map<string, ActiveFigure>();
  const oldToNew = new Map<string, string>();
  let order = 0;
  let currentSpeaker = '';
  const liveAt = (pos: string) => [...active.values()].filter((v) => v.position === pos).sort((a, b) => a.order - b.order);
  const rows = operation.type === 'id_completion' ? operation.characterMap ?? [] : [];
  if (operation.type === 'id_completion' && !rows.length) return fail('CHARACTER_MAP_UNAVAILABLE', 'No character map is available');
  let cleanBgEffects: Record<string, unknown>[] | undefined;
  let cleanFigEffects: Record<string, unknown>[] | undefined;
  let matchCombined: Record<string, unknown> | undefined;
  let replaceCombined: Record<string, unknown> | undefined;
  if (operation.type === 'filter_change') {
    if (operation.backgroundEffects) { if (!operation.backgroundEffects.length) return fail('INVALID_FILTER_EFFECT', 'Filter effects must not be empty'); cleanBgEffects = operation.backgroundEffects.map(effectObject); }
    if (operation.figureEffects) { if (!operation.figureEffects.length) return fail('INVALID_FILTER_EFFECT', 'Filter effects must not be empty'); cleanFigEffects = operation.figureEffects.map(effectObject); }
    if (operation.matchEffects) { if (!operation.matchEffects.length) return fail('INVALID_FILTER_EFFECT', 'Match effects must not be empty'); matchCombined = combinedEffect(operation.matchEffects); }
    if (operation.replacementEffects) { if (!operation.replacementEffects.length) return fail('INVALID_FILTER_EFFECT', 'Replacement effects must not be empty'); replaceCombined = combinedEffect(operation.replacementEffects); }
    if (operation.mode === 'add' && !cleanBgEffects && !cleanFigEffects) return fail('INVALID_ARGUMENTS', 'Add requires backgroundEffects or figureEffects');
    if (operation.mode !== 'add' && !matchCombined) return fail('INVALID_ARGUMENTS', 'Replace or delete requires matchEffects');
    if (operation.mode === 'replace' && !replaceCombined) return fail('INVALID_ARGUMENTS', 'Replace requires replacementEffects');
  }

  for (let index = 0; index < statements.length; index++) {
    const s = statements[index]!;
    if (s.command === 'say') {
      if (s.args.clear === true || (s.commandRaw === '' && s.source.trimStart().startsWith(':'))) currentSpeaker = '';
      else if (s.speaker !== undefined) currentSpeaker = s.speaker;
    }
    const barrier = operation.type === 'auto_exit' && s.command === 'changeFigure' && s.args.when !== undefined ? undefined : stateBarrier(s);
    if (barrier && ['id_completion', 'auto_exit', 'expression_prep'].includes(operation.type)) { warnings.push(`Planning stopped at state barrier on line ${s.startLine}: ${barrier}`); break; }

    if (operation.type === 'batch_next') {
      if (s.command === 'intro') { warnings.push(`intro on line ${s.startLine} was skipped`); stats.skippedCount++; continue; }
      const commands = operation.commands ?? [...NEXT_COMMANDS].filter((command) => command !== 'say');
      if (!selected(s, operation) || !commands.includes(s.command)) continue;
      stats.matchedCount++;
      if (Object.hasOwn(s.args, 'next')) { stats.skippedCount++; continue; }
      put(index, rewriteStatementArgs(s, { next: true }), 'Add next flag');
      continue;
    }

    if (operation.type === 'auto_exit') {
      if (s.command !== 'changeFigure') continue;
      if (s.args.clear === true) active.clear();
      const pos = posOf(s), id = figureId(s), explicit = !!stringArg(s.args.id);
      if (s.isNone) {
        if (explicit) active.delete(id);
        else for (const v of liveAt(pos)) active.delete(v.id);
        if (s.args.when !== undefined) { warnings.push(`Planning stopped at state barrier on line ${s.startLine}: when`); break; }
        continue;
      }
      const prior = active.get(id);
      const entering = !prior || prior.position !== pos || prior.file.toLowerCase() !== s.content.toLowerCase();
      const victims = entering ? liveAt(pos).filter((old) => old.id !== id || old.file.toLowerCase() !== s.content.toLowerCase()) : [];
      if (victims.length && selected(s, operation)) {
        stats.matchedCount++;
        const when = stringArg(s.args.when);
        const lines = victims.map((old) => `changeFigure:none${old.explicit ? ` -id=${old.id}` : ''} -${old.position} -next${when ? ` -when=${when}` : ''};`);
        insertBefore(index, lines.join('\n'), 'Exit previous figure');
        for (const old of victims) active.delete(old.id);
      }
      active.set(id, { id, file: s.content, position: pos, source: s.source, explicit, order: ++order });
      if (s.args.when !== undefined) { warnings.push(`Planning stopped at state barrier on line ${s.startLine}: when`); break; }
      continue;
    }

    if (operation.type === 'expression_prep') {
      if (s.command === 'changeFigure') {
        if (s.args.clear === true) active.clear();
        const pos = posOf(s), id = figureId(s), explicit = !!stringArg(s.args.id);
        if (s.isNone) {
          if (explicit) active.delete(id);
          else for (const v of liveAt(pos)) active.delete(v.id);
        } else {
          active.set(id, { id, file: s.content, position: pos, source: s.source, explicit, order: ++order });
        }
        continue;
      }
      if (s.command !== 'say' || !selected(s, operation)) continue;
      stats.matchedCount++;
      const pos = POSITIONS.find((p) => s.args[p] === true);
      const explicitId = stringArg(s.args.figureId);
      let target: ActiveFigure | undefined;
      if (explicitId) target = active.get(explicitId);
      else if (pos) { const atPos = liveAt(pos); if (atPos.length === 1) target = atPos[0]; }
      else if (currentSpeaker) {
        const bySpeaker = [...active.values()].filter((f) => f.id === currentSpeaker || f.file.includes(currentSpeaker));
        if (bySpeaker.length === 1) target = bySpeaker[0];
      }
      if (!target && operation.allowNonRecommended && active.size === 1) target = [...active.values()][0];
      if (!target || (!currentSpeaker && !operation.allowNonRecommended)) { stats.skippedCount++; continue; }
      const prev = index > 0 ? statements[index - 1] : undefined;
      if (!operation.ignoreExisting && prev?.command === 'changeFigure' && figureId(prev) === target.id && prev.content === target.file) { stats.skippedCount++; continue; }
      const base = parseWebgalScript(target.source).statements[0]!;
      insertBefore(index, rewriteStatementArgs(base, { next: true }), 'Prepare figure expression');
      if (pos && target.explicit) {
        const updates: Record<string, string | number | boolean | null> = { figureId: target.id, id: true };
        for (const position of POSITIONS) updates[position] = null;
        put(index, rewriteStatementArgs(s, updates), 'Bind dialogue to figure ID');
      }
      continue;
    }

    if (operation.type === 'id_completion') {
      if (s.command === 'changeFigure') {
        if (s.args.clear === true) { active.clear(); continue; }
        const pos = posOf(s), explicitId = stringArg(s.args.id), oldId = explicitId ?? `fig-${pos}`;
        if (s.isNone) {
          const victims = explicitId
            ? [active.get(oldToNew.get(explicitId) ?? explicitId)].filter((v): v is ActiveFigure => !!v)
            : liveAt(pos);
          if (!victims.length) { warnings.push(`Line ${s.startLine}: no active figure matched departure; kept unchanged`); stats.skippedCount++; continue; }
          if (operation.overwrite || !explicitId) {
            const first = victims[0]!;
            if (victims.length === 1 && first.explicit && first.id !== explicitId) {
              stats.matchedCount++;
              put(index, rewriteStatementArgs(s, { id: first.id }), 'Update departure figure ID');
            }
          }
          for (const v of victims) active.delete(v.id);
          continue;
        }
        const matched = matchCharacterPath(s.content, rows);
        const existingMapped = explicitId ? matchSpeakerId(explicitId, rows) : undefined;
        if (matched.ambiguous) {
          warnings.push(`Line ${s.startLine}: figure path matches multiple characters; kept unchanged`);
          stats.skippedCount++;
          active.set(oldId, { id: oldId, actor: existingMapped, file: s.content, position: pos, source: s.source, explicit: !!explicitId, order: ++order });
          continue;
        }
        const actor = matched.id ?? existingMapped;
        const shouldRewrite = !!actor && (operation.overwrite || !explicitId);
        const desired = shouldRewrite ? actor : oldId;
        if (shouldRewrite) {
          stats.matchedCount++;
          if (oldId !== desired) {
            if (explicitId) insertBefore(index, `changeFigure:none -id=${oldId} -next;`, 'Exit renamed figure ID');
            oldToNew.set(oldId, desired);
            active.delete(oldId);
          }
          put(index, rewriteStatementArgs(s, { id: desired }), 'Complete figure ID');
        } else if (!actor && (!explicitId || operation.overwrite)) {
          warnings.push(`Line ${s.startLine}: figure path did not match any character; kept unchanged`);
          stats.skippedCount++;
        }
        active.set(desired, { id: desired, actor, file: s.content, position: pos, source: s.source, explicit: shouldRewrite || !!explicitId, order: ++order });
      } else if (s.command === 'say') {
        if (!currentSpeaker) continue;
        const mapped = matchSpeakerId(currentSpeaker, rows);
        if (!mapped) continue;
        if (!operation.overwrite && stringArg(s.args.figureId)) continue;
        const present = [...active.values()].some((f) => f.id === mapped || f.actor === mapped);
        if (!present && !operation.ignorePresence) { stats.skippedCount++; continue; }
        stats.matchedCount++;
        const updates: Record<string, string | number | boolean | null> = { figureId: mapped, id: true };
        for (const pos of POSITIONS) updates[pos] = null;
        put(index, rewriteStatementArgs(s, updates), 'Complete dialogue figure ID');
      } else if (['setAnimation', 'setComplexAnimation', 'setTransform', 'setTempAnimation', 'setTransition'].includes(s.command)) {
        const target = stringArg(s.args.target);
        if (target && oldToNew.has(target)) { stats.matchedCount++; put(index, rewriteStatementArgs(s, { target: oldToNew.get(target)! }), 'Update animation target'); }
      } else if (['setCamera', 'setLighting'].includes(s.command)) {
        const json = asJson(s);
        if (!json) continue;
        const changed = rewriteJsonTargets(json, oldToNew);
        if (JSON.stringify(changed) !== JSON.stringify(json)) { stats.matchedCount++; put(index, rewriteStatementContent(s, JSON.stringify(changed)), 'Update JSON figure targets'); }
      }
      continue;
    }

    if (operation.type === 'filter_change') {
      if (!selected(s, operation)) continue;
      if (operation.mode === 'add') {
        const bg = s.command === 'changeBg' && !s.isNone;
        const figure = s.command === 'changeFigure' && !s.isNone;
        const animation = operation.allowAnimations && ['setAnimation', 'setComplexAnimation', 'setTransform', 'setTempAnimation', 'setTransition'].includes(s.command);
        if (!bg && !figure && !animation) continue;
        const target = bg ? 'bg-main' : figure ? figureId(s) : stringArg(s.args.target);
        if (!target) { stats.skippedCount++; continue; }
        const effects = target === 'bg-main' ? cleanBgEffects : cleanFigEffects;
        if (!effects?.length) { stats.skippedCount++; continue; }
        stats.matchedCount++;
        const when = stringArg(s.args.when);
        const lines = effects.map((effect) => `setTransform:${JSON.stringify(effect).replace(/;/g, '\\u003b')} -target=${target} -duration=0 -next${when ? ` -when=${when}` : ''};`);
        patches.push(insertion(source, statements, index, lines.join('\n'), 'after', 'Add filter transform'));
        stats.insertedCount += lines.length;
      } else if (s.command === 'setTransform') {
        const json = asJson(s);
        if (!json || !containsFields(json, matchCombined!)) continue;
        stats.matchedCount++;
        const remaining = dropFields(json, matchCombined!);
        if (operation.mode === 'delete' && (operation.deleteWholeStatement || Object.keys(remaining).length === 0)) put(index, '', 'Delete filter transform');
        else put(index, rewriteStatementContent(s, JSON.stringify(operation.mode === 'replace' ? mergeEffect(remaining, replaceCombined!) : remaining)), 'Update filter fields');
      }
    }
  }
  if (operation.type === 'batch_next' && operation.commands?.includes('say')) warnings.push('Dialogue -next changes page advance behavior; review each affected line');
  return { patches, stats, warnings };
}

export function applyPatches(source: string, input: RawPatch[]) {
  const patches = [...input].sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  for (let i = 0; i < patches.length; i++) {
    const p = patches[i]!;
    if (p.startOffset < 0 || p.endOffset > source.length || p.endOffset < p.startOffset || i && (p.startOffset < patches[i - 1]!.endOffset || p.startOffset === p.endOffset && patches[i - 1]!.startOffset === p.startOffset && patches[i - 1]!.endOffset === p.startOffset))
      return fail('OVERLAPPING_EDITS', 'Edits overlap or insert at the same offset');
  }
  let after = source;
  for (let i = patches.length - 1; i >= 0; i--) { const p = patches[i]!; after = after.slice(0, p.startOffset) + p.afterLf + after.slice(p.endOffset); }
  let lineDelta = 0;
  const hunks = patches.map((p, hunkIndex) => {
    const beforeText = source.slice(p.startOffset, p.endOffset);
    const leadingBreak = beforeText === '' && p.afterLf.startsWith('\n');
    const displayAfter = leadingBreak ? p.afterLf.slice(1) : p.afterLf;
    const startLineBefore = 1 + source.slice(0, p.startOffset).split('\n').length - 1 + (leadingBreak ? 1 : 0);
    const beforeCount = beforeText ? beforeText.split('\n').length - (beforeText.endsWith('\n') ? 1 : 0) : 0;
    const afterCount = displayAfter ? displayAfter.split('\n').length - (displayAfter.endsWith('\n') ? 1 : 0) : 0;
    const startLineAfter = startLineBefore + lineDelta;
    lineDelta += afterCount - beforeCount;
    return { hunkIndex, startLineBefore, endLineBefore: beforeCount ? startLineBefore + beforeCount - 1 : startLineBefore - 1,
      startLineAfter, endLineAfter: afterCount ? startLineAfter + afterCount - 1 : startLineAfter - 1,
      beforeText, afterText: displayAfter, anchor: p.anchor, summary: p.summary };
  });
  const diff = hunks.length ? ['--- a/scene.txt', '+++ b/scene.txt', ...hunks.flatMap((h) => {
    const beforeCount = h.endLineBefore >= h.startLineBefore ? h.endLineBefore - h.startLineBefore + 1 : 0;
    const afterCount = h.endLineAfter >= h.startLineAfter ? h.endLineAfter - h.startLineAfter + 1 : 0;
    const lines = (value: string) => value ? value.replace(/\n$/, '').split('\n') : [];
    const before = lines(h.beforeText).map((line) => `-${line}`);
    const added = lines(h.afterText).map((line) => `+${line}`);
    return [`@@ -${beforeCount ? h.startLineBefore : h.startLineBefore - 1},${beforeCount} +${afterCount ? h.startLineAfter : h.startLineAfter - 1},${afterCount} @@`, ...before, ...added];
  })].join('\n') + '\n' : '';
  const diffTruncated = Buffer.byteLength(diff, 'utf8') > 65536;
  const prefix = (value: string, budget: number) => { let result = '', bytes = 0; for (const char of value) { const cost = Buffer.byteLength(char, 'utf8'); if (bytes + cost > budget) break; result += char; bytes += cost; } return result; };
  return { after, hunks, unifiedDiff: diffTruncated ? prefix(diff, 65536) : diff, diffTruncated };
}
