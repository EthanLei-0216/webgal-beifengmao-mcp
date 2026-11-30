/** Pure, saved-text WebGAL parser. Physical line spans are retained for diagnostics. */
export const POSITIONS = ['left', 'center', 'right', 'left13', 'right13', 'left14', 'right14'] as const;
export const STANDARD_COMMANDS = [
  'say', 'changeBg', 'changeFigure', 'bgm', 'playVideo', 'pixiPerform', 'pixiInit', 'intro', 'miniAvatar',
  'changeScene', 'choose', 'end', 'setComplexAnimation', 'setFilter', 'label', 'jumpLabel', 'chooseLabel',
  'setVar', 'if', 'callScene', 'showVars', 'unlockCg', 'unlockBgm', 'filmMode', 'setTextbox',
  'setAnimation', 'playEffect', 'setTempAnimation', 'setTransform', 'setTransition', 'getUserInput',
  'applyStyle', 'wait', 'callSteam', 'return', '__commment',
] as const;
export const BEIFENG_COMMANDS = ['setLighting', 'setCamera', 'setHandheld', 'setWind', 'setTimelineMode'] as const;
export const KNOWN_COMMANDS = new Set<string>([...STANDARD_COMMANDS, ...BEIFENG_COMMANDS]);
export const ADD_NEXT_ARG_LIST = new Set(['bgm', 'pixiPerform', 'pixiInit', 'miniAvatar', 'label', 'setVar', 'unlockCg', 'unlockBgm', 'filmMode', 'playEffect', 'setTransition', 'applyStyle', 'callSteam', 'comment']);
export const CONTROL_FLOW_COMMANDS = new Set(['callScene', 'return', 'choose', 'chooseLabel', 'jumpLabel', 'getUserInput', 'if', 'setVar', 'showVars']);
const CLEARABLE = new Set(['changeBg', 'changeFigure', 'bgm', 'miniAvatar', 'playEffect', 'playVideo']);
const MULTILINE_JSON = new Set(['setCamera', 'setHandheld', 'setWind', 'setLighting']);
export type ArgValue = string | number | boolean;
export type ScriptArg = { key: string; value: ArgValue; rawValue?: string };
export type Statement = {
  startLine: number; endLine: number; startOffset: number; endOffset: number; source: string; command: string; commandRaw: string;
  rawContent: string; content: string; inlineComment?: string; speaker?: string;
  rawArgs: ScriptArg[]; args: Record<string, ArgValue>; isNone: boolean; fellBackToSay: boolean;
};
export type ParseIssue = { code: 'unclosed_multiline_json'; startLine: number; endLine: number; message: string };
export type ParsedScript = { totalLines: number; statements: Statement[]; issues: ParseIssue[] };
type Span = { source: string; parseText: string; startLine: number; endLine: number; startOffset: number; endOffset: number };

/** Index immediately after a complete JSON value, or -1 for an incomplete value. */
export function jsonEnd(text: string, from: number): number {
  const stack: string[] = [];
  let quoted = false, escaped = false;
  for (let i = from; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === '{' || char === '[') stack.push(char);
    else if (char === '}' || char === ']') {
      if (stack.pop() !== (char === '}' ? '{' : '[')) return -1;
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}
export function hasRuntimeVariable(value: string): boolean { return /(?<!\\)\{\s*(?!["']|\{)[^{}\r\n]+\s*\}/.test(value); }
export function normalizeSceneTarget(raw: string): string | undefined {
  let value = raw.trim().replace(/\\/g, '/');
  if (!value || /^(?:\/|[A-Za-z]:|\/\/)/.test(value) || /[:?#${}]/.test(value)) return undefined;
  value = value.replace(/^\.\/game\/scene\//, '').replace(/^game\/scene\//, '').replace(/^\.\//, '');
  if (!value.toLowerCase().endsWith('.txt') || value.split('/').some((p) => !p || p === '..' || p === '.')) return undefined;
  return value;
}
export function getStaticLinearSceneChange(statement: Statement): string | undefined {
  return statement.command === 'changeScene' && statement.rawArgs.length === 0 ? normalizeSceneTarget(statement.content) : undefined;
}
export function analyzeChooseStatement(statement: Statement) {
  const rawParts = statement.rawContent.split(/(?<!\\)\|/);
  const options = rawParts.map((part) => {
    const nodes = part.split(/(?<!\\):/);
    if (nodes.length !== 2) return { text: '', target: '' };
    return { text: nodes[0]!.replace(/\\([:|])/g, '$1').trim(), target: nodes[1]!.replace(/\\([:|])/g, '$1').trim() };
  });
  const valid = options.length > 0 && options.every((o) => o.text !== '' && o.target !== '');
  const isSingleLineHint = options.length === 1 && valid && /^__wvp_hint_[A-Za-z0-9_]+$/.test(options[0]!.target)
    && statement.args.defaultChoose === 1 && statement.args.next !== true;
  const onlyDefaultChoose = Object.keys(statement.args).every((k) => k === 'defaultChoose');
  const convertibleSingleChoose = !isSingleLineHint && options.length === 1 && valid
    && !rawParts[0]!.includes('->') && statement.args.wvpHint === undefined && statement.args.next !== true && onlyDefaultChoose;
  return { isSingleLineHint, options, valid, convertibleSingleChoose };
}
function normalizedText(value: string): string { return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(); }
export function buildStatementAnchor(statements: Statement[], index: number) {
  const item = statements[index]!;
  return { startLine: item.startLine, endLine: item.endLine, text: normalizedText(item.source),
    previous: index ? normalizedText(statements[index - 1]!.source) : '',
    next: index + 1 < statements.length ? normalizedText(statements[index + 1]!.source) : '' };
}
function splitInline(text: string): [string, string | undefined] {
  const found = /(?<!\\);/.exec(text);
  return found ? [text.slice(0, found.index).replace(/\\;/g, ';'), text.slice(found.index + 1).trim()] : [text.replace(/\\;/g, ';'), undefined];
}
function parseArgs(text: string): { content: string; rawArgs: ScriptArg[]; args: Record<string, ArgValue> } {
  const parts = text.split(' -');
  const rawArgs: ScriptArg[] = [];
  const args: Record<string, ArgValue> = {};
  for (const part of parts.slice(1)) {
    const token = part.trim(); if (!token) continue;
    const eq = token.indexOf('=');
    const key = eq < 0 && /\.(?:ogg|mp3|wav|opus)$/i.test(token) ? 'vocal' : eq < 0 ? token : token.slice(0, eq);
    const rawValue = eq < 0 ? undefined : token.slice(eq + 1);
    const value: ArgValue = eq < 0 ? (key === 'vocal' ? token : true)
      : rawValue === 'true' ? true : rawValue === 'false' ? false
        : rawValue !== '' && Number.isFinite(Number(rawValue)) ? Number(rawValue) : rawValue!;
    rawArgs.push({ key, value, ...(rawValue !== undefined ? { rawValue } : {}) });
    args[key] = value;
  }
  return { content: parts[0]!.trim(), rawArgs, args };
}
function parseSpan(span: Span): Statement | undefined {
  const source = span.source;
  const trimmed = span.parseText.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith(';')) return { startLine: span.startLine, endLine: span.endLine, startOffset: span.startOffset, endOffset: span.endOffset, source, command: 'comment', commandRaw: ';', rawContent: '', content: '', inlineComment: trimmed.slice(1).trim(), rawArgs: [], args: {}, isNone: true, fellBackToSay: false };
  const colon = trimmed.indexOf(':');
  const prefix = colon < 0 ? trimmed.split(' -')[0]!.trim() : trimmed.slice(0, colon).trim();
  const jsonCommand = colon >= 0 && MULTILINE_JSON.has(prefix) && trimmed.slice(colon + 1).trimStart().startsWith('{');
  let body: string, inlineComment: string | undefined;
  if (jsonCommand) {
    const after = trimmed.slice(colon + 1).trimStart();
    const end = jsonEnd(after, 0);
    const [tail, comment] = splitInline(end >= 0 ? after.slice(end) : '');
    body = `${trimmed.slice(0, colon + 1)}${end >= 0 ? after.slice(0, end) + tail : after}`;
    inlineComment = comment;
  } else [body, inlineComment] = splitInline(trimmed);
  const actualColon = body.indexOf(':');
  const commandRaw = actualColon < 0 ? body.split(' -')[0]!.trim() : body.slice(0, actualColon).trim();
  let parsed = parseArgs(actualColon < 0 ? body : body.slice(actualColon + 1));
  if (jsonCommand) {
    const after = body.slice(actualColon + 1).trimStart();
    const end = jsonEnd(after, 0);
    if (end >= 0) {
      const tail = after.slice(end);
      const tailArgs = parseArgs(` ${tail}`);
      parsed = { content: `${after.slice(0, end)}${tailArgs.content.trim() ? ` ${tailArgs.content.trim()}` : ''}`,
        rawArgs: tailArgs.rawArgs, args: tailArgs.args };
    }
  }
  const known = KNOWN_COMMANDS.has(commandRaw);
  const command = actualColon < 0 ? known ? commandRaw : 'say' : !commandRaw ? 'say' : known ? commandRaw : 'say';
  const rawContent = actualColon < 0 && known ? parsed.content.slice(commandRaw.length).trim() : parsed.content;
  const isNone = CLEARABLE.has(command) && (rawContent === '' || rawContent === 'none');
  const speakerArg = typeof parsed.args.speaker === 'string' ? parsed.args.speaker : typeof parsed.args.speaker === 'number' ? String(parsed.args.speaker) : undefined;
  const speaker = command === 'say'
    ? (actualColon >= 0 && commandRaw && commandRaw !== 'say' ? commandRaw : speakerArg)
    : undefined;
  return { startLine: span.startLine, endLine: span.endLine, startOffset: span.startOffset, endOffset: span.endOffset, source, command, commandRaw, rawContent,
    content: isNone ? '' : rawContent, ...(inlineComment !== undefined ? { inlineComment } : {}),
    ...(speaker !== undefined ? { speaker } : {}),
    rawArgs: parsed.rawArgs, args: parsed.args, isNone, fellBackToSay: actualColon >= 0 && !!commandRaw && !known };
}
function joinContinuation(base: string, addition: string): string {
  const part = addition.trim();
  return base + (part.startsWith('-') ? ' ' : '') + part;
}
export function parseWebgalScript(source: string): ParsedScript {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const physical = normalized ? normalized.split('\n') : [];
  if (normalized.endsWith('\n')) physical.pop();
  const starts: number[] = [];
  let offset = 0;
  for (const line of physical) { starts.push(offset); offset += line.length + (offset + line.length < normalized.length ? 1 : 0); }
  const totalLines = physical.length;
  const issues: ParseIssue[] = [];
  const first: Span[] = [];
  for (let i = 0; i < physical.length; i++) {
    let text = physical[i]!;
    const startLine = i + 1;
    const match = /^\s*(setCamera|setHandheld|setWind|setLighting)\s*:\s*(\{)/.exec(text);
    if (match && jsonEnd(text, text.indexOf('{', match.index)) < 0) {
      const maxLines = match[1] === 'setLighting' ? 4096 : 256;
      while (i + 1 < physical.length && i + 1 - (startLine - 1) < maxLines && Buffer.byteLength(text, 'utf8') < 1_048_576) {
        if (/^[A-Za-z_][\w]*\s*:/.test(physical[i + 1]!.trim())) break;
        text += `\n${physical[++i]!}`;
        if (jsonEnd(text, text.indexOf('{', match.index)) >= 0) break;
      }
      if (jsonEnd(text, text.indexOf('{', match.index)) < 0) issues.push({ code: 'unclosed_multiline_json', startLine, endLine: i + 1, message: 'Multiline JSON body is not closed' });
    }
    first.push({ source: text, parseText: text, startLine, endLine: i + 1, startOffset: starts[startLine - 1]!, endOffset: starts[i + 1] ?? normalized.length });
  }
  const second: Span[] = [];
  for (const span of first) {
    const previous = second.at(-1);
    if (previous && span.source.startsWith(' ') && /^[|-]/.test(span.source.trimStart()) && !span.source.includes('-concat') && previous.source.trim() !== '') {
      previous.source += `\n${span.source}`;
      previous.parseText = joinContinuation(previous.parseText, span.parseText);
      previous.endLine = span.endLine;
      previous.endOffset = span.endOffset;
    } else second.push({ ...span });
  }
  const third: Span[] = [];
  for (let i = 0; i < second.length; i++) {
    const span = { ...second[i]! };
    while (span.parseText.endsWith('\\') && i + 1 < second.length) {
      const next = second[++i]!;
      span.source += `\n${next.source}`;
      span.parseText = joinContinuation(span.parseText.slice(0, -1), next.parseText);
      span.endLine = next.endLine;
      span.endOffset = next.endOffset;
    }
    third.push(span);
  }
  return { totalLines, statements: third.map(parseSpan).filter((v): v is Statement => !!v), issues };
}
