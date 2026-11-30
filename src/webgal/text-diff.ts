export type TextHunk = {
  hunkIndex: number; startLineBefore: number; endLineBefore: number;
  startLineAfter: number; endLineAfter: number; beforeText: string; afterText: string;
};

function lines(text: string): string[] {
  if (!text) return [];
  const parts = text.match(/[^\n]*(?:\n|$)/g) ?? [];
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

function utf8Prefix(value: string, budget: number): string {
  let result = '', bytes = 0;
  for (const char of value) {
    const cost = Buffer.byteLength(char, 'utf8');
    if (bytes + cost > budget) break;
    result += char; bytes += cost;
  }
  return result;
}

export function diffTextLines(
  beforeLf: string,
  afterLf: string,
  fileLabel: string,
  options: { offset?: number; limit?: number; maxDiffBytes?: number } = {},
) {
  const before = lines(beforeLf), after = lines(afterLf);
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix++;
  while (suffix < Math.min(before.length - prefix, after.length - prefix)
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const old = before.slice(prefix, before.length - suffix), next = after.slice(prefix, after.length - suffix);
  const warnings: string[] = [];
  const operations: Array<'equal' | 'remove' | 'add'> = [];
  if (old.length * next.length > 2_000_000) {
    warnings.push('Line diff was simplified because the changed region is too large');
    for (let i = 0; i < old.length; i++) operations.push('remove');
    for (let i = 0; i < next.length; i++) operations.push('add');
  } else {
    const width = next.length + 1;
    const dp = new Uint32Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i--) for (let j = next.length - 1; j >= 0; j--) {
      dp[i * width + j] = old[i] === next[j] ? dp[(i + 1) * width + j + 1]! + 1
        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
    let i = 0, j = 0;
    while (i < old.length || j < next.length) {
      if (i < old.length && j < next.length && old[i] === next[j]) { operations.push('equal'); i++; j++; }
      else if (i < old.length && (j === next.length || dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!)) { operations.push('remove'); i++; }
      else { operations.push('add'); j++; }
    }
  }
  const hunks: TextHunk[] = [];
  let beforeIndex = prefix, afterIndex = prefix;
  let active: { startBefore: number; startAfter: number; removed: string[]; added: string[] } | undefined;
  const flush = () => {
    if (!active) return;
    hunks.push({ hunkIndex: hunks.length, startLineBefore: active.startBefore + 1,
      endLineBefore: active.startBefore + active.removed.length,
      startLineAfter: active.startAfter + 1, endLineAfter: active.startAfter + active.added.length,
      beforeText: active.removed.join(''), afterText: active.added.join('') });
    active = undefined;
  };
  for (const op of operations) {
    if (op === 'equal') { flush(); beforeIndex++; afterIndex++; continue; }
    active ??= { startBefore: beforeIndex, startAfter: afterIndex, removed: [], added: [] };
    if (op === 'remove') active.removed.push(before[beforeIndex++]!);
    else active.added.push(after[afterIndex++]!);
  }
  flush();
  const display = (text: string, prefix: string) => lines(text).map((line) => `${prefix}${line.replace(/\n$/, '')}`);
  const unified = hunks.length ? [`--- a/${fileLabel}`, `+++ b/${fileLabel}`,
    ...hunks.flatMap((hunk) => {
      const oldCount = hunk.endLineBefore - hunk.startLineBefore + 1;
      const newCount = hunk.endLineAfter - hunk.startLineAfter + 1;
      return [`@@ -${oldCount ? hunk.startLineBefore : hunk.startLineBefore - 1},${oldCount} +${newCount ? hunk.startLineAfter : hunk.startLineAfter - 1},${newCount} @@`,
        ...display(hunk.beforeText, '-'), ...display(hunk.afterText, '+')];
    })].join('\n') + '\n' : '';
  const maxDiffBytes = Math.min(65_536, options.maxDiffBytes ?? 65_536);
  const diffTruncated = Buffer.byteLength(unified, 'utf8') > maxDiffBytes;
  const offset = options.offset ?? 0, limit = options.limit ?? 50;
  const selected = hunks.slice(offset, offset + limit), nextOffset = offset + selected.length;
  return { hunksTotal: hunks.length, offset, limit, truncated: nextOffset < hunks.length,
    ...(nextOffset < hunks.length ? { nextOffset } : {}), hunks: selected,
    unifiedDiff: diffTruncated ? utf8Prefix(unified, maxDiffBytes) : unified, diffTruncated, warnings };
}
