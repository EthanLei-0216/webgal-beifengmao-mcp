import { analyzeChooseStatement, buildStatementAnchor, POSITIONS, type Statement } from './script-parser.js';

export type Figure = { id: string; file: string; position: string; motion?: string; expression?: string; zIndex?: number; enteredAtLine: number; updatedAtLine: number };
export type StateIssue = { code: 'figure_not_seen' | 'repeated_performance' | 'invalid_speaker_source'; startLine: number; endLine: number; figureId?: string; message: string };
export type StageState = { speaker: string; background?: string; bgm?: string; miniAvatar?: string; textboxHidden: boolean; filmMode: boolean;
  activeFigures: Figure[]; activePixiEffects: string[]; lastCameraLine?: number; lastLightingLine?: number; lastHandheldLine?: number; lastWindLine?: number };
const stringArg = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' ? String(value) : undefined;
export function invalidSpeakerSource(statement: Statement): string | undefined {
  if (statement.command !== 'say') return undefined;
  const posKeys = POSITIONS.filter((p) => Object.hasOwn(statement.args, p) && statement.args[p] !== false);
  const hasFigureIdKey = Object.hasOwn(statement.args, 'figureId');
  const figureId = stringArg(statement.args.figureId);
  if (posKeys.some((p) => statement.args[p] !== true)) return 'Figure position flag must be boolean';
  if (posKeys.length > 1) return 'Multiple figure positions are selected';
  if (hasFigureIdKey && !figureId) return 'figureId is empty';
  if (Object.hasOwn(statement.args, 'id') && statement.args.id !== true && statement.args.id !== false) return 'id must be boolean';
  if ((figureId || statement.args.id === true) && posKeys.length) return 'Position and figureId cannot be combined';
  if (statement.args.id === true && !figureId) return 'id requires a valid figureId';
  return undefined;
}
export function stateBarrier(statement: Statement): string | undefined {
  if (statement.args.when !== undefined) return 'when';
  if (statement.args.userForward === true) return 'userForward';
  if (statement.command === 'choose' && analyzeChooseStatement(statement).isSingleLineHint) return undefined;
  return ['changeScene', 'callScene', 'return', 'choose', 'chooseLabel', 'jumpLabel', 'getUserInput', 'if'].includes(statement.command) ? statement.command : undefined;
}
export function analyzeStageState(statements: Statement[], atLine = Number.MAX_SAFE_INTEGER) {
  const activeFigures = new Map<string, Figure>(), effects = new Set<string>(), declared = new Set<string>();
  const runs = new Map<string, { motion: string; expression: string; count: number }>();
  const effectiveSpeakers = new Map<number, string>();
  const state: StageState = { speaker: '', textboxHidden: false, filmMode: false, activeFigures: [], activePixiEffects: [] };
  const issues: StateIssue[] = [];
  let firstBarrierLine: number | undefined, firstBarrierReason: string | undefined;
  for (let index = 0; index < statements.length; index++) {
    const item = statements[index]!;
    if (item.startLine > atLine) break;
    const barrier = stateBarrier(item);
    if (barrier && firstBarrierLine === undefined) { firstBarrierLine = item.startLine; firstBarrierReason = barrier; }
    if (item.command === 'say') {
      if (item.args.clear === true || (item.commandRaw === '' && item.source.trimStart().startsWith(':'))) state.speaker = '';
      else if (item.speaker !== undefined) state.speaker = item.speaker;
      effectiveSpeakers.set(index, state.speaker);
      const invalid = invalidSpeakerSource(item);
      if (invalid) issues.push({ code: 'invalid_speaker_source', startLine: item.startLine, endLine: item.endLine, message: invalid });
      const explicitId = stringArg(item.args.figureId);
      if (explicitId && !declared.has(explicitId)) issues.push({ code: 'figure_not_seen', startLine: item.startLine, endLine: item.endLine, figureId: explicitId, message: 'Dialogue refers to a figure ID not previously seen in this scene' });
      const posFlag = POSITIONS.find((p) => item.args[p] === true);
      const boundId = explicitId || (posFlag ? `fig-${posFlag}` : '');
      const active = boundId ? activeFigures.get(boundId) : undefined;
      if (active) {
        if (active.motion && active.expression) {
          const prior = runs.get(boundId);
          const count = prior && prior.motion === active.motion && prior.expression === active.expression ? prior.count + 1 : 1;
          runs.set(boundId, { motion: active.motion, expression: active.expression, count });
          if (count === 3) issues.push({ code: 'repeated_performance', startLine: item.startLine, endLine: item.endLine, figureId: boundId, message: 'The same nonempty motion and expression repeat for three dialogue statements' });
        } else runs.delete(boundId);
      }
    }
    if (item.command === 'changeBg') state.background = item.content || undefined;
    if (item.command === 'bgm') state.bgm = item.content || undefined;
    if (item.command === 'miniAvatar') state.miniAvatar = item.content || undefined;
    if (item.command === 'setTextbox') state.textboxHidden = item.content === 'hide';
    if (item.command === 'filmMode') state.filmMode = item.content === 'enable';
    if (item.command === 'changeFigure') {
      if (item.args.clear === true) { activeFigures.clear(); declared.clear(); runs.clear(); }
      const position = POSITIONS.find((p) => item.args[p] === true) ?? stringArg(item.args.position) ?? 'center';
      const id = stringArg(item.args.id) || `fig-${position}`;
      if (item.isNone) { activeFigures.delete(id); declared.delete(id); runs.delete(id); }
      else {
        const prior = activeFigures.get(id);
        const same = prior?.file === item.content;
        if (!same) runs.delete(id);
        const figure: Figure = { id, file: item.content, position, enteredAtLine: same ? prior.enteredAtLine : item.startLine, updatedAtLine: item.startLine,
          ...(stringArg(item.args.motion) ? { motion: stringArg(item.args.motion) } : same && prior.motion ? { motion: prior.motion } : {}),
          ...(stringArg(item.args.expression) ? { expression: stringArg(item.args.expression) } : same && prior.expression ? { expression: prior.expression } : {}),
          ...(typeof item.args.zIndex === 'number' ? { zIndex: item.args.zIndex } : same && prior.zIndex !== undefined ? { zIndex: prior.zIndex } : {}) };
        activeFigures.set(id, figure); declared.add(id);
      }
    }
    if (item.command === 'pixiInit') effects.clear();
    if (item.command === 'pixiPerform' && item.content) effects.add(item.content);
    if (item.command === 'setCamera') state.lastCameraLine = item.startLine;
    if (item.command === 'setLighting') state.lastLightingLine = item.startLine;
    if (item.command === 'setHandheld') state.lastHandheldLine = item.startLine;
    if (item.command === 'setWind') state.lastWindLine = item.startLine;
  }
  state.activeFigures = [...activeFigures.values()]; state.activePixiEffects = [...effects];
  return { stageState: state, issues, effectiveSpeakers, stateConfidence: firstBarrierLine === undefined ? 'deterministic' as const : 'uncertain_after_control_flow' as const,
    ...(firstBarrierLine !== undefined ? { firstBarrierLine, firstBarrierReason } : {}) };
}

export type AuthoringMarker = { id?: string; status: string; kind?: string; matchedLine?: number; savedLine?: number; textPreview: string };
function norm(value: string): string { return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(); }
export function matchAuthoringMarkers(raw: unknown, scenePath: string, statements: Statement[]): { items: AuthoringMarker[]; matchedCount: number; unmatchedCount: number } {
  const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const rows = Array.isArray(source.markers) ? source.markers : [];
  const items: AuthoringMarker[] = [];
  const normalizedScene = scenePath.replace(/\\/g, '/').toLowerCase();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const marker = row as Record<string, unknown>;
    const markerPath = String(marker.scenePath ?? marker.path ?? '').replace(/\\/g, '/').toLowerCase();
    if (!(markerPath === normalizedScene || markerPath.endsWith(`/game/scene/${normalizedScene}`) || markerPath === `game/scene/${normalizedScene}`)) continue;
    const anchor = marker.anchor && typeof marker.anchor === 'object' ? marker.anchor as Record<string, unknown> : marker;
    const text = String(anchor.text ?? marker.text ?? '');
    const candidates = statements.map((_, i) => i).filter((i) => buildStatementAnchor(statements, i).text === norm(text));
    const neighborMatches = candidates.length > 1 ? candidates.filter((i) => {
      const current = buildStatementAnchor(statements, i);
      return current.previous === norm(String(anchor.previous ?? '')) && current.next === norm(String(anchor.next ?? ''));
    }) : [];
    const matched = candidates.length === 1 ? candidates[0] : neighborMatches.length === 1 ? neighborMatches[0] : undefined;
    const savedLine = typeof marker.startLine === 'number' ? marker.startLine : typeof marker.line === 'number' ? marker.line : undefined;
    items.push({ ...(typeof marker.id === 'string' ? { id: marker.id } : {}), status: typeof marker.status === 'string' ? marker.status : 'unknown',
      ...(typeof marker.kind === 'string' ? { kind: marker.kind } : {}), ...(matched !== undefined ? { matchedLine: statements[matched]!.startLine } : {}),
      ...(savedLine !== undefined ? { savedLine } : {}), textPreview: text.slice(0, 200) });
  }
  return { items, matchedCount: items.filter((i) => i.matchedLine !== undefined).length, unmatchedCount: items.filter((i) => i.matchedLine === undefined).length };
}
