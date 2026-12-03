import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'dist', 'index.js');

test('a real stdio client discovers and calls baseline ping and echo tools', { timeout: 15_000 }, async () => {
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: root,
  });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const pingTool = listed.tools.find((tool) => tool.name === 'ping');
    const echoTool = listed.tools.find((tool) => tool.name === 'echo');
    assert.ok(pingTool, 'baseline ping tool should be listed');
    assert.ok(echoTool, 'baseline echo tool should be listed');
    assert.equal(pingTool.annotations?.readOnlyHint, true);
    assert.equal(echoTool.annotations?.readOnlyHint, true);
    assert.deepEqual(echoTool.inputSchema.required, ['text']);
    assert.equal(echoTool.inputSchema.additionalProperties, false);

    const ping = await client.callTool({ name: 'ping' });
    assert.equal(ping.isError, undefined);
    assert.deepEqual(ping.content, [{ type: 'text', text: 'pong' }]);

    const text = '你好，WebGAL MCP!';
    const echo = await client.callTool({ name: 'echo', arguments: { text } });
    assert.equal(echo.isError, undefined);
    assert.deepEqual(echo.content, [{ type: 'text', text }]);

    const invalid = await client.callTool({ name: 'echo', arguments: { text: 123 } });
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /text/);

    const missing = await client.callTool({ name: 'echo', arguments: {} });
    assert.equal(missing.isError, true);
  } finally {
    await client.close();
  }
});

test('closing stdin lets the server exit and stdout stays protocol-only', { timeout: 15_000 }, async () => {
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'eof-test', version: '1.0.0' },
      },
    }) + '\n');

    const deadline = Date.now() + 5_000;
    while (!stdout.includes('\n') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(stdout.includes('\n'), `no initialize response; stderr: ${stderr}`);
    const response = JSON.parse(stdout.trim().split(/\r?\n/)[0]);
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, 'webgal-beifengmao-mcp');
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(response.result.serverInfo.version, manifest.version);

    child.stdin.end();
    let timeout;
    const exitTimeout = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('server did not exit after stdin EOF')), 5_000);
    });
    const [code, signal] = await Promise.race([once(child, 'close'), exitTimeout])
      .finally(() => clearTimeout(timeout));
    assert.equal(code, 0);
    assert.equal(signal, null);
    assert.ok(stderr.includes('listening on stdio'));
    for (const line of stdout.trim().split(/\r?\n/)) {
      assert.equal(JSON.parse(line).jsonrpc, '2.0');
    }
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('tsx development entry reports the package version without stdout noise', { timeout: 15_000 }, async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dev-entry-test', version: '1.0.0' },
    } }) + '\n');
    const deadline = Date.now() + 5_000;
    while (!stdout.includes('\n') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(stdout.includes('\n'), `no initialize response; stderr: ${stderr}`);
    const response = JSON.parse(stdout.trim().split(/\r?\n/)[0]);
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(response.result.serverInfo.version, manifest.version);
    assert.equal(response.result.serverInfo.name, 'webgal-beifengmao-mcp');
    child.stdin.end();
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    for (const line of stdout.trim().split(/\r?\n/)) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
