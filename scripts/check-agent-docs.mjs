import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n');
}

function findFirstDiffLine(leftText, rightText) {
  const leftLines = leftText.split('\n');
  const rightLines = rightText.split('\n');
  const maxLines = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < maxLines; i += 1) {
    if (leftLines[i] !== rightLines[i]) {
      return i + 1;
    }
  }
  return -1;
}

export async function checkAgentDocsSync(rootDir = defaultRoot) {
  const targetRoot = resolve(rootDir);
  const agentsPath = join(targetRoot, 'AGENTS.md');
  const geminiPath = join(targetRoot, 'GEMINI.md');

  const [agentsRaw, geminiRaw] = await Promise.all([
    readFile(agentsPath, 'utf8'),
    readFile(geminiPath, 'utf8'),
  ]);

  const agentsNormalized = normalizeNewlines(agentsRaw);
  const geminiNormalized = normalizeNewlines(geminiRaw);

  if (agentsNormalized !== geminiNormalized) {
    const diffLine = findFirstDiffLine(agentsNormalized, geminiNormalized);
    return {
      ok: false,
      diffLine,
      agentsPath,
      geminiPath,
    };
  }

  return { ok: true, agentsPath, geminiPath };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const targetDir = process.argv[2] ?? defaultRoot;
  try {
    const result = await checkAgentDocsSync(targetDir);
    if (!result.ok) {
      console.error(
        `ERROR: AGENTS.md and GEMINI.md are out of sync (first difference at line ${result.diffLine}).`,
      );
      process.exitCode = 1;
    } else {
      console.log('OK: AGENTS.md and GEMINI.md are synchronized.');
    }
  } catch (error) {
    console.error(
      `ERROR: Failed to verify AGENTS.md and GEMINI.md sync: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
