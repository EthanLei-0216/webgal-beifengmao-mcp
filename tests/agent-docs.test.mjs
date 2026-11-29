import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const checkScript = join(root, 'scripts', 'check-agent-docs.mjs');

test('repository AGENTS.md and GEMINI.md stay synchronized', async () => {
  const { stdout } = await execFileAsync(process.execPath, [checkScript, root]);
  assert.match(stdout, /synchronized/i);
});

test('check-agent-docs accepts identical content across LF and CRLF line endings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'webgal-mcp-docs-sync-'));
  try {
    await writeFile(join(dir, 'AGENTS.md'), '# Rules\nline 1\nline 2\n', 'utf8');
    await writeFile(join(dir, 'GEMINI.md'), '# Rules\r\nline 1\r\nline 2\r\n', 'utf8');
    const { stdout } = await execFileAsync(process.execPath, [checkScript, dir]);
    assert.match(stdout, /synchronized/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check-agent-docs fails with non-zero exit code when AGENTS.md and GEMINI.md diverge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'webgal-mcp-docs-drift-'));
  try {
    await writeFile(join(dir, 'AGENTS.md'), '# Rules\nsame\nchanged in agents\n', 'utf8');
    await writeFile(join(dir, 'GEMINI.md'), '# Rules\nsame\noriginal in gemini\n', 'utf8');
    await assert.rejects(
      execFileAsync(process.execPath, [checkScript, dir]),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /out of sync.*line 3/i);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
