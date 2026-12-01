import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parseWebgalScript } from '../dist/webgal/script-parser.js';
import { planScenePatch, planScenePatchInputSchema, planBatchEdit, planBatchEditInputSchema } from '../dist/tools/scene-planning.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const value = (result) => JSON.parse(result.content[0].text);
const hash = (data) => createHash('sha256').update(data).digest('hex');

async function fixture(t, text = 'Alice:hello\n') {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-plan-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), scene = path.join(project, 'game', 'scene');
  const install = path.join(base, 'install');
  await mkdir(scene, { recursive: true });
  await mkdir(path.join(install, 'WebVideoData', 'user-data', 'character-map'), { recursive: true });
  await mkdir(path.join(install, 'video-export', 'browser'), { recursive: true });
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Test;');
  const sceneFile = path.join(scene, 'start.txt');
  await writeFile(sceneFile, text);
  const config = { projectRoots: [{ id: 'project', kind: 'project', path: project }], installRoot: install, sharedAssetRoots: [], exportRoots: [] };
  const configPath = path.join(base, 'local.json');
  await writeFile(configPath, JSON.stringify(config));
  const options = { configState: { status: 'configured', config } };
  const patch = (edits, extra = {}) => planScenePatch(planScenePatchInputSchema.parse({ projectId: 'project', scenePath: 'start.txt', edits, ...extra }), options);
  const batch = (operation, extra = {}) => planBatchEdit(planBatchEditInputSchema.parse({ projectId: 'project', scenePath: 'start.txt', operation, ...extra }), options);
  return { base, project, install, sceneFile, configPath, patch, batch };
}
const target = (statementId) => ({ statementId });

test('stdio exposes 26 schemas with read-only planning descriptions, analysisScope, and no extra hash fields', async (t) => {
  const f = await fixture(t, 'changeBg:room.png;\nAlice:hello;\n');
  const client = new Client({ name: 'plan-test', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')], cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath } }));
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 26);
    for (const name of ['plan_scene_patch', 'plan_batch_edit', 'read_cached_timing']) {
      const tool = listed.tools.find((row) => row.name === name);
      assert.ok(tool);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.type, 'object');
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
      for (const [prop, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        assert.equal(typeof schema.description, 'string', `${name}.${prop} should have a description`);
        assert.ok(schema.description.length > 0, `${name}.${prop} description should be nonempty`);
      }
    }
    for (const [name, args] of [
      ['plan_scene_patch', { projectId: 'project', scenePath: 'start.txt', edits: [{ op: 'replace_content', target: target('2:2'), content: 'hi' }] }],
      ['plan_batch_edit', { projectId: 'project', scenePath: 'start.txt', operation: { type: 'batch_next' } }],
      ['read_cached_timing', { projectId: 'project', scenePath: 'start.txt' }],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      const parsed = value(result);
      assert.deepEqual(parsed, result.structuredContent);
      assert.equal(parsed.analysisScope.sourceMode, 'saved_scene');
      assert.equal(parsed.analysisScope.runtimeVerified, false);
      assert.equal(parsed.analysisScope.parserProfile, 'webgal_4.6.4_beifeng_1.1');
      assert.equal(typeof parsed.analysisScope.engineFamily, 'string');
      const body = JSON.stringify(result);
      assert.ok(!body.includes(f.base));
      assert.doesNotMatch(body, /beforeHash|afterHash|fingerprint|normalizedHash|sourceHash|scriptHash/);
    }
  } finally { await client.close(); }
});

test('patch edits, anchors, overlap, BOM-free proposedText, CRLF and post-validation preserve saved bytes', async (t) => {
  const text = '\uFEFFchangeBg:room.png;\r\nAlice:hello;\r\nAlice:hello;\r\nsetCamera:{"note":"a;b"} -next; tail\r\nwait:100;\r\n';
  const f = await fixture(t, text), before = await readFile(f.sceneFile), sha = hash(before);
  const parsed = parseWebgalScript(text.replace(/\r/g, ''));
  for (const s of parsed.statements) assert.equal(text.replace(/^\uFEFF/, '').replace(/\r/g, '').slice(s.startOffset, s.endOffset), s.source + '\n');
  const edits = [
    [{ op: 'insert', target: target('1:1'), position: 'before', text: 'bgm:music.ogg;' }],
    [{ op: 'replace_statement', target: target('5:5'), text: 'wait:200;' }],
    [{ op: 'delete_statement', target: target('5:5') }],
    [{ op: 'set_args', target: target('4:4'), updates: { duration: 2, next: null } }],
    [{ op: 'replace_content', target: target('2:2'), content: 'x;y' }],
    [{ op: 'find_replace_text', find: 'hello', replace: 'hi', all: true }],
  ];
  for (const ops of edits) {
    const result = value(await f.patch(ops, { includeProposedText: true }));
    assert.equal(result.changed, true);
    assert.equal(result.baseSha256, sha);
    assert.equal(result.lineEnding, 'crlf');
    assert.equal(result.hasBom, true);
    assert.ok(!result.proposedText.startsWith('\uFEFF'), 'proposedText should be BOM-free to match read_scene.text');
    assert.ok(result.proposedText.includes('\r\n'));
    assert.equal(result.hunks[0].hunkIndex, 0);
  }
  const camera = value(await f.patch(edits[3], { includeProposedText: true }));
  assert.match(camera.proposedText, /"note":"a;b"/);
  assert.match(camera.proposedText, /-duration=2; tail/);
  const anchor = { anchor: { text: 'Alice:hello;', previous: 'changeBg:room.png;', next: 'Alice:hello;' } };
  assert.equal(value(await f.patch([{ op: 'delete_statement', target: anchor }])).changeCount, 1);
  assert.equal(value(await f.patch([{ op: 'delete_statement', target: { anchor: { text: 'Alice:hello;' } } }])).errorCode, 'ANCHOR_AMBIGUOUS');
  assert.equal(value(await f.patch([{ op: 'delete_statement', target: { anchor: { text: 'missing' } } }])).errorCode, 'ANCHOR_NOT_FOUND');
  assert.equal(value(await f.patch([{ op: 'delete_statement', target: target('2:2') }, { op: 'replace_content', target: target('2:2'), content: 'x' }])).errorCode, 'OVERLAPPING_EDITS');
  assert.equal(value(await f.patch(edits[0], { expectedSha256: '0'.repeat(64) })).errorCode, 'SHA256_MISMATCH');
  assert.equal(value(await f.patch([{ op: 'set_args', target: target('2:2'), updates: { next: 'x -evil' } }])).errorCode, 'INVALID_PATCH_VALUE');
  const bad = value(await f.patch([{ op: 'replace_statement', target: target('5:5'), text: 'wait:bad;' }]));
  assert.equal(bad.postValidation.valid, false);
  assert.equal(bad.postValidation.newErrorCount, 1);
  assert.equal(bad.postValidation.diagnosticsTruncated, false);
  const paged = value(await f.patch([{ op: 'find_replace_text', find: 'hello', replace: 'hi', all: true }], { offset: 0, limit: 1 }));
  assert.equal(paged.hunksTotal, 2);
  assert.equal(paged.truncated, true);
  assert.equal(paged.nextOffset, 1);
  assert.equal(paged.proposedText, undefined);
  assert.equal(hash(await readFile(f.sceneFile)), sha);
});

test('insert start/end, escaped backslashes, vocal shorthand removal, and postValidation diff cap work cleanly', async (t) => {
  // Escaped backslashes in scene text and no trailing newline on final line
  const noEol = 'Alice:She said \\"hi\\" -voice.ogg ;\nsetCamera:{"note":"a\\\\b"};';
  const f = await fixture(t, noEol);
  const atEnd = value(await f.patch([{ op: 'insert', position: 'end', text: 'Bob:tail;' }], { includeProposedText: true }));
  assert.equal(atEnd.changed, true);
  assert.equal(atEnd.proposedText, `${noEol}\nBob:tail;\n`);
  assert.equal(atEnd.hunks[0].startLineAfter, 3);
  assert.equal(atEnd.hunks[0].afterText, 'Bob:tail;\n');
  assert.doesNotMatch(atEnd.unifiedDiff, /^\+\n/m);

  const atStart = value(await f.patch([{ op: 'insert', position: 'start', text: 'bgm:intro.ogg;' }], { includeProposedText: true }));
  assert.ok(atStart.proposedText.startsWith('bgm:intro.ogg;\nAlice:'));

  // Reject invalid insert target/position combinations and whitespace-only text
  assert.equal(value(await f.patch([{ op: 'insert', position: 'start', target: target('1:1'), text: 'wait:10;' }])).errorCode, 'INVALID_ARGUMENTS');
  assert.equal(value(await f.patch([{ op: 'insert', position: 'before', text: 'wait:10;' }])).errorCode, 'INVALID_ARGUMENTS');
  assert.equal(value(await f.patch([{ op: 'insert', position: 'end', text: '   ' }])).errorCode, 'INVALID_PATCH_VALUE');
  assert.equal(value(await f.patch([{ op: 'replace_statement', target: target('1:1'), text: '  ' }])).errorCode, 'INVALID_PATCH_VALUE');

  // Empty scene accepts position: 'start'
  const emptyFix = await fixture(t, '');
  const emptyInsert = value(await emptyFix.patch([{ op: 'insert', position: 'start', text: 'Alice:first;' }], { includeProposedText: true }));
  assert.equal(emptyInsert.proposedText, 'Alice:first;\n');

  // Vocal shorthand removal & replacement + head.trimEnd()
  const dropVocal = value(await f.patch([{ op: 'set_args', target: target('1:1'), updates: { vocal: null } }], { includeProposedText: true }));
  assert.ok(dropVocal.proposedText.startsWith('Alice:She said \\"hi\\";\n'));
  const swapVocal = value(await f.patch([{ op: 'set_args', target: target('1:1'), updates: { vocal: 'voice2.ogg' } }], { includeProposedText: true }));
  assert.ok(swapVocal.proposedText.startsWith('Alice:She said \\"hi\\" -vocal=voice2.ogg;\n'));

  // postValidation multiset diff + 20-item diagnostics cap
  const withPreExisting = await fixture(t, 'wait:bad;\nAlice:ok;\n');
  const unchangedError = value(await withPreExisting.patch([{ op: 'replace_content', target: target('2:2'), content: 'fine' }]));
  assert.equal(unchangedError.postValidation.errorCount, 1);
  assert.equal(unchangedError.postValidation.newErrorCount, 0);
  const manyBadLines = Array.from({ length: 24 }, (_, i) => `wait:bad${i};`).join('\n');
  const capped = value(await withPreExisting.patch([{ op: 'replace_statement', target: target('2:2'), text: manyBadLines }]));
  assert.equal(capped.postValidation.valid, false);
  assert.equal(capped.postValidation.newErrorCount, 24);
  assert.equal(capped.postValidation.diagnosticsTruncated, true);
  assert.equal(capped.postValidation.diagnostics.length, 20);
});

test('JSON argument edits, state barriers and unavailable static map fail or warn safely', async (t) => {
  const text = 'setLighting:{"note":"x;y","targets":{"figures":["old"]}} -next; comment\nchangeFigure:Alice.png -id=old -left -when=ready;\nchoose:Go:next.txt;\nAlice:later;\n';
  const f = await fixture(t, text), sha = hash(await readFile(f.sceneFile));
  const lighting = value(await f.patch([{ op: 'set_args', target: target('1:1'), updates: { next: null, duration: 2 } }], { includeProposedText: true }));
  assert.match(lighting.proposedText, /"note":"x;y"/);
  assert.match(lighting.proposedText, /-duration=2; comment/);
  assert.equal(value(await f.batch({ type: 'id_completion' })).errorCode, 'CHARACTER_MAP_UNAVAILABLE');
  const auto = value(await f.batch({ type: 'auto_exit' }));
  assert.ok(auto.warnings.some((warning) => warning.includes('barrier')));
  assert.equal(value(await f.batch({ type: 'filter_change', mode: 'add', backgroundEffects: [{ unknown: 1 }] })).errorCode, 'INVALID_FILTER_EFFECT');
  assert.equal(value(await f.batch({ type: 'filter_change', mode: 'add', backgroundEffects: [{ bloomFake: 1 }] })).errorCode, 'INVALID_FILTER_EFFECT');
  assert.equal(hash(await readFile(f.sceneFile)), sha);
});

test('five batch rules cover real WebVideo+ semantics including object camera maps, sticky speaker, nested filters and presets', async (t) => {
  const text = [
    'changeFigure:Alice.png -id=old -left;',
    'wait:100;',
    'Alice:hello -left;',
    'still Alice;',
    ':explicit narration;',
    'setTransition:fade -target=old;',
    'setCamera:{"targets":{"figures":["old"]},"points":[{"objects":{"old":{"x":0.2}}}],"note":"a;b"};',
    'changeFigure:none -id=old;',
    'changeFigure:Alice_Carol.png -right;',
    'changeFigure:Bob.png -id=bob -left;',
    'Bob:hi -left;',
    'changeBg:room.png;',
    'setAnimation:shake -target=bg-main;',
    'setAnimation:bounce -target=bob;',
    'setTransform:{"brightness":1,"alpha":0.5,"position":{"x":10,"y":20}} -target=bg-main;',
    'intro:text;',
    '',
  ].join('\n');
  const f = await fixture(t, text), sha = hash(await readFile(f.sceneFile));
  const map = [{ id: 'alice', names: ['Alice'] }, { id: 'bob', names: ['Bob'] }, { id: 'carol', names: ['Carol'] }];

  // 1. id_completion: object points[].objects, departure -id, setTransition, sticky speaker, narration reset, ambiguity warning
  const id = value(await f.batch({ type: 'id_completion', characterMap: map }, { includeProposedText: true }));
  assert.match(id.proposedText, /changeFigure:none -id=old -next;\nchangeFigure:Alice\.png -left -id=alice;/);
  assert.match(id.proposedText, /Alice:hello -figureId=alice -id;/);
  assert.match(id.proposedText, /still Alice -figureId=alice -id;/);
  assert.match(id.proposedText, /:explicit narration;\n/);
  assert.match(id.proposedText, /setTransition:fade -target=alice;/);
  assert.match(id.proposedText, /"figures":\["alice"\]/);
  assert.match(id.proposedText, /"objects":\{"alice":\{"x":0\.2\}\}/);
  assert.match(id.proposedText, /"note":"a\\u003bb"/);
  assert.match(id.proposedText, /changeFigure:none -id=alice;/);
  assert.match(id.proposedText, /changeFigure:Alice_Carol\.png -right;\n/);
  assert.ok(id.warnings.some((w) => w.includes('matches multiple characters')));

  // 2. auto_exit: respects explicit departure and multi-figure state
  const autoScene = await fixture(t, 'changeFigure:Alice.png -id=a -left;\nchangeFigure:Bob.png -id=b -left;\n');
  const auto = value(await autoScene.batch({ type: 'auto_exit' }, { includeProposedText: true }));
  assert.match(auto.proposedText, /changeFigure:none -id=a -left -next;\nchangeFigure:Bob\.png -id=b -left;/);

  // 3. expression_prep: sticky speaker + explicit narration skipped + explicit -id departure
  const prep = value(await f.batch({ type: 'expression_prep' }, { includeProposedText: true }));
  assert.match(prep.proposedText, /changeFigure:Alice\.png -id=old -left -next;\nAlice:hello -figureId=old -id;/);
  assert.match(prep.proposedText, /changeFigure:Alice\.png -id=old -left -next;\nstill Alice;/);
  assert.doesNotMatch(prep.proposedText, /changeFigure:Alice\.png[^\n]*\n:explicit narration;/);

  // 4. batch_next
  const next = value(await f.batch({ type: 'batch_next' }, { includeProposedText: true }));
  assert.match(next.proposedText, /changeBg:room\.png -next;/);
  assert.match(next.proposedText, /Alice:hello -left;/);
  assert.ok(next.warnings.some((w) => w.includes('intro')));
  const nextSay = value(await f.batch({ type: 'batch_next', commands: ['say'] }, { includeProposedText: true }));
  assert.match(nextSay.proposedText, /Alice:hello -left -next;/);
  assert.ok(nextSay.warnings.some((w) => w.includes('Dialogue')));

  // 5. filter_change: multi-effect emission, allowAnimations bg-main vs figure routing, nested position replace/delete, preset by id & name
  const add = value(await f.batch({
    type: 'filter_change',
    mode: 'add',
    allowAnimations: true,
    backgroundEffects: [{ brightness: 1.2 }, { contrast: 1.1 }],
    figureEffects: [{ alpha: 0.6 }],
  }, { includeProposedText: true }));
  assert.match(add.proposedText, /changeBg:room\.png;\nsetTransform:\{"brightness":1\.2\} -target=bg-main -duration=0 -next;\nsetTransform:\{"contrast":1\.1\} -target=bg-main -duration=0 -next;/);
  assert.match(add.proposedText, /setAnimation:shake -target=bg-main;\nsetTransform:\{"brightness":1\.2\} -target=bg-main -duration=0 -next;\nsetTransform:\{"contrast":1\.1\} -target=bg-main -duration=0 -next;/);
  assert.match(add.proposedText, /setAnimation:bounce -target=bob;\nsetTransform:\{"alpha":0\.6\} -target=bob -duration=0 -next;/);
  assert.doesNotMatch(add.proposedText, /setFilter:/);

  const nestedReplace = value(await f.batch({
    type: 'filter_change',
    mode: 'replace',
    matchEffects: [{ position: { x: 10 } }],
    replacementEffects: [{ position: { x: 30 } }],
  }, { includeProposedText: true }));
  assert.match(nestedReplace.proposedText, /"position":\{"y":20,"x":30\}|"position":\{"x":30,"y":20\}/);
  assert.match(nestedReplace.proposedText, /"brightness":1/);

  const nestedDelete = value(await f.batch({
    type: 'filter_change',
    mode: 'delete',
    matchEffects: [{ position: { x: 10 } }],
  }, { includeProposedText: true }));
  assert.match(nestedDelete.proposedText, /"position":\{"y":20\}/);

  const removeWhole = value(await f.batch({
    type: 'filter_change',
    mode: 'delete',
    matchEffects: [{ brightness: 1 }],
    deleteWholeStatement: true,
  }, { includeProposedText: true }));
  assert.doesNotMatch(removeWhole.proposedText, /setTransform:/);

  await writeFile(path.join(f.install, 'WebVideoData', 'user-data', 'character-map', 'characters.json'), JSON.stringify({ schemaVersion: 1, rows: [{ id: 'alice', names: 'Alice' }] }));
  assert.equal(value(await f.batch({ type: 'id_completion' })).operationType, 'id_completion');

  await writeFile(
    path.join(f.install, 'video-export', 'browser', 'navigation-metadata.js'),
    'globalThis.WebVideoNavigationMetadata = ' + JSON.stringify({
      filterPresets: [{ id: 'bright', name: 'Warm Bright', appliesTo: 'background', effects: [{ brightness: 1.1 }, { saturation: 1.05 }] }],
    }) + ';',
  );
  const byId = value(await f.batch({ type: 'filter_change', mode: 'add', backgroundPreset: 'bright' }));
  assert.equal(byId.batchStats.insertedCount, 2);
  const byName = value(await f.batch({ type: 'filter_change', mode: 'add', backgroundPreset: 'warm bright' }));
  assert.equal(byName.batchStats.insertedCount, 2);

  assert.equal(hash(await readFile(f.sceneFile)), sha);
});
