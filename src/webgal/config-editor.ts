export class ConfigEditError extends Error {
  constructor(readonly code: 'INVALID_CONFIG_UPDATE', message: string) { super(message); }
}

type ConfigEntry = { line: number; key: string; value: string };
type UnparsedLine = { line: number; text: string };

function splitLines(text: string): Array<{ body: string; ending: string }> {
  const rows: Array<{ body: string; ending: string }> = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  for (const match of text.matchAll(re)) {
    if (match[0] === '') break;
    rows.push({ body: match[1]!, ending: match[2]! });
  }
  return rows;
}

export function parseConfigText(parsedText: string) {
  const entries: ConfigEntry[] = [], unparsedLines: UnparsedLine[] = [], warnings: string[] = [];
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  let commentLineCount = 0;
  const rows = splitLines(parsedText);
  for (const [index, row] of rows.entries()) {
    const text = row.body, trimmed = text.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(';')) { commentLineCount++; continue; }
    const match = text.match(/^\s*([^:;]+?)\s*:\s*(.*?)\s*;.*$/);
    const key = match?.[1]?.trim();
    if (!match || !key) {
      unparsedLines.push({ line: index + 1, text });
      warnings.push(`Line ${index + 1} could not be parsed`);
      continue;
    }
    const value = match[2]!.trim();
    if (Object.hasOwn(values, key)) warnings.push(`Duplicate key at line ${index + 1}; later value used`);
    entries.push({ line: index + 1, key, value });
    values[key] = value;
  }
  return { totalLines: rows.length, commentLineCount, entries, values, unparsedLines, warnings };
}

function validKey(key: string): boolean {
  return !!key.trim() && !/[:;\r\n\0]/.test(key)
    && !key.trim().startsWith(';') && !['__proto__', 'constructor', 'prototype'].includes(key.trim())
    && !/^(?:\\\\|\/\/)/.test(key.trim());
}

export function applyConfigUpdates(
  originalText: string,
  detectedLineEnding: 'crlf' | 'lf' | 'mixed' | 'none',
  updates: Record<string, string | number | boolean | null>,
) {
  const normalizedUpdates = new Map<string, string | number | boolean | null>();
  for (const [key, value] of Object.entries(updates)) {
    if (!validKey(key) || value !== null && (typeof value === 'number' && !Number.isFinite(value)
      || typeof value === 'string' && /[;\r\n\0]/.test(value)
      || !['number', 'string', 'boolean'].includes(typeof value))) {
      throw new ConfigEditError('INVALID_CONFIG_UPDATE', 'Config update contains an invalid key or value');
    }
    const trimmedKey = key.trim();
    if (normalizedUpdates.has(trimmedKey)) {
      throw new ConfigEditError('INVALID_CONFIG_UPDATE', 'Duplicate config key in updates');
    }
    normalizedUpdates.set(trimmedKey, value);
  }
  const rows = splitLines(originalText);
  const occurrences = new Map<string, number[]>();
  let spaced = 0, compact = 0;
  for (const [index, row] of rows.entries()) {
    const match = row.body.match(/^\s*([^:;]+?)\s*:\s*(.*?)\s*;.*$/);
    const key = match?.[1]?.trim();
    if (!key) continue;
    const current = occurrences.get(key) ?? [];
    current.push(index);
    occurrences.set(key, current);
    const val = match?.[2]?.trim() ?? '';
    if (val !== '') {
      if (/^\s*[^:;]+?\s*:\s+\S/.test(row.body)) spaced++; else compact++;
    }
  }
  const updatedKeys: string[] = [], addedKeys: string[] = [], removedKeys: string[] = [], warnings: string[] = [];
  const drop = new Set<number>();
  const additions: string[] = [];
  for (const [key, value] of normalizedUpdates) {
    const indices = occurrences.get(key) ?? [];
    if (value === null) {
      if (indices.length) { indices.forEach((index) => drop.add(index)); removedKeys.push(key); }
      continue;
    }
    const desired = String(value).trim();
    if (!indices.length) {
      additions.push(`${key}:${desired ? spaced > compact ? ' ' : '' : ''}${desired};`);
      addedKeys.push(key);
      continue;
    }
    const last = indices.at(-1)!;
    for (const index of indices.slice(0, -1)) drop.add(index);
    if (indices.length > 1) warnings.push(`Duplicate config key at line ${last + 1}; shadowed lines removed`);
    const original = rows[last]!.body;
    const currentValue = original.match(/^\s*([^:;]+?)\s*:\s*(.*?)\s*;.*$/)?.[2]?.trim();
    if (currentValue !== desired) {
      const match = original.match(/^(\s*)([^:;]+?)(\s*:\s*)(.*?)(\s*;.*)$/)!;
      rows[last]!.body = desired
        ? `${match[1]}${match[2]}${match[3]}${desired}${match[5]}`
        : `${match[1]}${match[2]}${match[3]!.trimEnd()}${match[5]!.trimStart()}`;
      updatedKeys.push(key);
    } else if (indices.length > 1) updatedKeys.push(key);
  }
  const kept = rows.filter((_, index) => !drop.has(index));
  const newline = detectedLineEnding === 'crlf' ? '\r\n' : '\n';
  if (additions.length) {
    const hadTrailingNewline = rows.at(-1)?.ending !== '' && rows.length > 0;
    if (kept.length && !kept.at(-1)!.ending) kept.at(-1)!.ending = newline;
    for (const [index, body] of additions.entries()) kept.push({ body, ending: index < additions.length - 1 || hadTrailingNewline ? newline : '' });
  }
  return { afterText: kept.map((row) => row.body + row.ending).join(''), updatedKeys, addedKeys, removedKeys, warnings };
}

export function diffConfigValues(currentValues: Record<string, string>, restoredValues: Record<string, string>) {
  const addedKeys = Object.keys(restoredValues).filter((key) => !Object.hasOwn(currentValues, key)).sort();
  const modifiedKeys = Object.keys(restoredValues).filter((key) => Object.hasOwn(currentValues, key) && currentValues[key] !== restoredValues[key]).sort();
  const removedKeys = Object.keys(currentValues).filter((key) => !Object.hasOwn(restoredValues, key)).sort();
  return { addedKeys, modifiedKeys, removedKeys };
}
