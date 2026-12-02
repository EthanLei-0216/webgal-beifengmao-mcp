import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parseWebgalScript, analyzeChooseStatement, normalizeSceneTarget } from '../dist/webgal/script-parser.js';
import { analyzeStageState } from '../dist/webgal/stage-state.js';
import { validateScript, validateScriptInputSchema, inspectScriptState, inspectScriptStateInputSchema } from '../dist/tools/script-validation.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const value = (result) => JSON.parse(result.content[0].text);
async function fixture(t) {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'webgal-script-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const base = await realpath(raw), project = path.join(base, 'project'), scene = path.join(project, 'game', 'scene');
  await mkdir(scene, { recursive: true });
  await writeFile(path.join(project, 'game', 'config.txt'), 'Game_name:Test;');
  await writeFile(path.join(project, 'webgal-engine.json'), JSON.stringify({ id: 'open-webgal.webgal', version: '4.6.4' }));
  const state = { status: 'configured', config: { projectRoots: [{ id: 'project', kind: 'project', path: project }], sharedAssetRoots: [], exportRoots: [] } };
  const configPath = path.join(base, 'local.json'); await writeFile(configPath, JSON.stringify(state.config));
  return { base, project, scene, options: { configState: state }, configPath };
}
const validate = (scriptText, extra = {}) => validateScript(validateScriptInputSchema.parse({ scriptText, ...extra }));
const inspect = (options, extra = {}) => inspectScriptState(inspectScriptStateInputSchema.parse({ projectId: 'project', scenePath: 'start.txt', ...extra }), options);

test('real stdio lists 33 tools and returns paired structured JSON', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.scene, 'start.txt'), 'Alice:你好\n');
  const client = new Client({ name: 'script-test', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'dist', 'index.js')], cwd: repo, env: { ...process.env, WEBGAL_MCP_CONFIG: f.configPath } }));
  try {
    const listed = await client.listTools(); assert.equal(listed.tools.length, 33);
    for (const name of ['validate_script', 'inspect_script_state', 'check_asset_dependencies']) {
      const tool = listed.tools.find((x) => x.name === name);
      assert.ok(tool); assert.equal(tool.outputSchema.type, 'object'); assert.equal(tool.inputSchema.additionalProperties, false);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
    }
    for (const [name, args] of [['validate_script', { projectId: 'project', scenePath: 'start.txt' }], ['inspect_script_state', { projectId: 'project', scenePath: 'start.txt' }], ['check_asset_dependencies', { projectId: 'project', scenePath: 'start.txt' }]]) {
      const result = await client.callTool({ name, arguments: args }); assert.deepEqual(value(result), result.structuredContent);
      assert.ok(!JSON.stringify(result).includes(f.base));
    }
    const error = await client.callTool({ name: 'validate_script', arguments: { scenePath: 'start.txt', scriptText: '' } });
    assert.equal(error.isError, true); assert.equal(value(error).errorCode, 'INVALID_ARGUMENTS');
  } finally { await client.close(); }
});

test('parser preserves BOM, CRLF, physical spans, escaped semicolons, continuations and JSON semicolons', () => {
  const text = '\uFEFFsay:Hello\\; there; note\r\nchoose:A:one.txt\r\n |B:two.txt\r\n  -concat\r\nsay:one\\\r\n-next\r\nsetLighting:{\r\n"note":"a; b \\\"x\\\"",\r\n"array":[1,{"x":2}]\r\n} -next; tail\r\n';
  const parsed = parseWebgalScript(text);
  assert.equal(parsed.totalLines, 10);
  assert.equal(parsed.statements[0].content, 'Hello; there'); assert.equal(parsed.statements[0].inlineComment, 'note');
  assert.deepEqual([parsed.statements[1].startLine, parsed.statements[1].endLine], [2, 3]);
  assert.equal(parsed.statements[2].startLine, 4);
  assert.deepEqual([parsed.statements[3].startLine, parsed.statements[3].endLine], [5, 6]);
  assert.deepEqual([parsed.statements[4].startLine, parsed.statements[4].endLine], [7, 10]);
  assert.equal(parsed.statements[4].args.next, true); assert.equal(parsed.statements[4].inlineComment, 'tail');
  assert.equal(parsed.issues.length, 0);
  for (const command of ['setCamera', 'setHandheld', 'setWind']) {
    const result = parseWebgalScript(`${command}:{\n"text":"x; y"\n}\n`);
    assert.equal(result.statements[0].endLine, 3); assert.equal(result.issues.length, 0);
  }
  const unclosed = parseWebgalScript('setWind:{\n"a": [1]\nsay:next');
  assert.equal(unclosed.issues[0].code, 'unclosed_multiline_json'); assert.equal(unclosed.statements.at(-1).command, 'say');
  const quotedArg = parseWebgalScript('setLighting:{"text":"value -flag; value"} -next; note').statements[0];
  assert.equal(quotedArg.content, '{"text":"value -flag; value"}'); assert.deepEqual(Object.keys(quotedArg.args), ['next']);
  const explicitSay = parseWebgalScript('say:plain\nsay:named -speaker=爱音\nAlice:第一行\n |第二行\n -next;').statements;
  assert.equal(explicitSay[0].speaker, undefined); assert.equal(explicitSay[1].speaker, '爱音');
  assert.equal(explicitSay[2].content, '第一行|第二行'); assert.equal(explicitSay[2].args.next, true);
  assert.deepEqual([explicitSay[2].startLine, explicitSay[2].endLine], [3, 5]);
  assert.equal(analyzeChooseStatement(parseWebgalScript('choose:A:one.txt|B:__wvp_hint_1 -defaultChoose=1').statements[0]).isSingleLineHint, false);
  const escapedChoice = analyzeChooseStatement(parseWebgalScript('choose:A\\:B\\|C:next.txt').statements[0]);
  assert.equal(escapedChoice.valid, true); assert.equal(escapedChoice.options[0].text, 'A:B|C');
  assert.equal(analyzeChooseStatement(parseWebgalScript('choose:flag>0->Go:next.txt').statements[0]).convertibleSingleChoose, false);
  assert.equal(normalizeSceneTarget('./game/scene/chapter/start.txt'), 'chapter/start.txt');
  assert.equal(normalizeSceneTarget('../escape.txt'), undefined);
});

test('validate_script covers diagnostics, fallback, engine warnings, labels, blockers and paging', async (t) => {
  const f = await fixture(t);
  const text = ['setFilter:x', 'SetCamera:{}', 'changeFigureDiff:hero.png', 'changeFigure:hero.wmdl', 'setCamera:{}',
    'wait:bad', 'setTransform:[]', 'changeBg:a.png -transform=[] -transform=[]', 'choose:Go',
    'choose:Hint:__wvp_hint_1 -defaultChoose=1', 'label:dup', 'label:dup', 'jumpLabel:absent',
    'changeScene:next.txt', 'Alice:after', '中文角色:你好', 'Li:短名'].join('\n');
  const result = value(await validateScript(validateScriptInputSchema.parse({ scriptText: text, projectId: 'project', limit: 200 }), f.options));
  const codes = result.diagnostics.map((d) => d.code);
  for (const code of ['noop_command_set_filter', 'command_case_mismatch_fallback_to_say', 'unsupported_command_fallback_to_say',
    'beifeng_extension_on_official_engine', 'mygo_only_figure_format', 'invalid_wait_duration', 'invalid_json_body',
    'invalid_json_arg', 'duplicate_arg_key', 'invalid_choose_syntax', 'duplicate_label', 'missing_local_label', 'unreachable_after_change_scene']) assert.ok(codes.includes(code), code);
  assert.ok(!result.diagnostics.some((d) => d.code === 'suspected_command_typo_fallback_to_say' && d.startLine >= 16));
  assert.equal(result.valid, false); assert.equal(result.exportCompatibility.linearStaticCompatible, false);
  const page = value(await validateScript(validateScriptInputSchema.parse({ scriptText: text, severity: 'warning', offset: 1, limit: 2 })));
  assert.equal(page.diagnostics.length, 2); assert.equal(page.diagnostics.every((d) => d.severity === 'warning'), true); assert.equal(page.truncated, true);
  const hint = parseWebgalScript('choose:Hint:__wvp_hint_1 -defaultChoose=1').statements[0];
  assert.equal(analyzeChooseStatement(hint).isSingleLineHint, true);
  const hintResult = value(await validate('choose:Hint:__wvp_hint_1 -defaultChoose=1\nlabel:__wvp_hint_1'));
  assert.equal(hintResult.exportCompatibility.blockerCount, 0);
  const extras = value(await validate('setTempAnimation:{}\nsetWind:{\nsetCamera:{}\ncallScene:\nlabel:\nlabel:\nchangeFigure:hero.skel\nsetVar:x\nchangeBg:{name}.png'));
  assert.ok(extras.diagnostics.some((d) => d.code === 'unclosed_multiline_json'));
  assert.ok(extras.diagnostics.some((d) => d.code === 'invalid_json_body'));
  assert.ok(extras.diagnostics.some((d) => d.code === 'missing_required_content'));
  assert.equal(extras.diagnostics.some((d) => d.code === 'duplicate_label'), false);
  assert.ok(extras.diagnostics.some((d) => d.code === 'unsupported_figure_format_for_export'));
  assert.ok(extras.diagnostics.some((d) => d.code === 'runtime_variable_interpolation'));
  const bad = value(await validateScript(validateScriptInputSchema.parse({ scenePath: 'start.txt', scriptText: 'x', projectId: 'project' }), f.options));
  assert.equal(bad.errorCode, 'INVALID_ARGUMENTS');
  const aliasCheck = value(await validate('playBgm:theme.mp3;\nsetBg:room.png;\nAlice:正常台词;\n中文角色:正常台词;\n'));
  const aliasDiags = aliasCheck.diagnostics.filter((d) => d.code === 'suspected_command_typo_fallback_to_say');
  assert.equal(aliasDiags.length, 2);
  assert.match(aliasDiags[0].detail, /'bgm'/);
  assert.match(aliasDiags[1].detail, /'changeBg'/);
});

test('saved scene exposes only original-byte hash and external engine fallback', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'webgal-engine.json'), '{}');
  await writeFile(path.join(f.project, '.webvideo-engine.json'), JSON.stringify({ id: 'webgal-mygo.mygo', version: '3.2.1' }));
  const raw = Buffer.from('\uFEFFsetCamera:{}\r\n', 'utf8'); await writeFile(path.join(f.scene, 'start.txt'), raw);
  const result = value(await validateScript(validateScriptInputSchema.parse({ projectId: 'project', scenePath: 'start.txt' }), f.options));
  assert.equal(result.sha256, createHash('sha256').update(raw).digest('hex'));
  assert.equal(result.analysisScope.engineFamily, 'mygo'); assert.equal(result.totalLines, 1);
  assert.equal(result.diagnostics.some((d) => d.code === 'beifeng_extension_on_official_engine'), false);
  assert.equal(Object.keys(result).some((k) => /fingerprint|normalizedHash|dependencyHash/i.test(k)), false);
});

test('stage core keeps seven position IDs, clears figures, and resets motion on file change', () => {
  for (const position of ['left', 'center', 'right', 'left13', 'right13', 'left14', 'right14']) {
    const parsed = parseWebgalScript(`changeFigure:a.json -${position} -motion=Run -expression=Smile\nchangeFigure:a.json -${position}\nchangeFigure:b.json -${position}`);
    const first = analyzeStageState(parsed.statements, 2).stageState.activeFigures[0];
    assert.equal(first.id, `fig-${position}`); assert.equal(first.motion, 'Run'); assert.equal(first.expression, 'Smile');
    const changed = analyzeStageState(parsed.statements).stageState.activeFigures[0];
    assert.equal(changed.file, 'b.json'); assert.equal(changed.motion, undefined); assert.equal(changed.expression, undefined);
  }
  const leaving = analyzeStageState(parseWebgalScript('changeFigure:a.json -id=hero\nchangeFigure:none -id=hero').statements);
  assert.equal(leaving.stageState.activeFigures.length, 0);
  const cleared = analyzeStageState(parseWebgalScript('Alice:hello\nsay:next -clear').statements);
  assert.equal(cleared.stageState.speaker, '');
  const posRepeat = analyzeStageState(parseWebgalScript('changeFigure:a.json -left -motion=Wave -expression=Happy\nBob:1 -left\nchangeBg:sky.png\nBob:2 -left\nBob:3 -left').statements);
  assert.equal(posRepeat.issues.some((i) => i.code === 'repeated_performance' && i.figureId === 'fig-left' && i.startLine === 5), true);
});

test('inspect_script_state reports sticky speaker, figure changes, state barriers, issues and query without altering state', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.scene, 'start.txt'), ['changeFigure:a.json -left -motion=Wave -expression=Happy', 'Alice:first -left', 'say:second -figureId=missing', ':narrator',
    'changeFigure:b.json -id=hero -motion=Run -expression=Smile', 'Alice:1 -figureId=hero',
    'bgm:theme.ogg', 'Alice:2 -figureId=hero', 'Alice:3 -figureId=hero -id=false',
    'say:bad -left -right', 'choose:Hint:__wvp_hint_1 -defaultChoose=1', 'setAnimation:fadeIn -target=fig-center', 'setCamera:{}', 'changeScene:other.txt', 'end'].join('\n'));
  const atSay = value(await inspect(f.options, { atLine: 3, includeAuthoringMarkers: false }));
  assert.equal(atSay.stageState.speaker, 'Alice');
  const middle = value(await inspect(f.options, { atLine: 4, includeAuthoringMarkers: false }));
  assert.equal(middle.stageState.speaker, ''); assert.equal(middle.stageState.activeFigures[0].id, 'fig-left');
  assert.equal(middle.stateConfidence, 'deterministic');
  const queried = value(await inspect(f.options, { query: 'camera', limit: 1 }));
  assert.equal(queried.statementsTotal, 1); assert.equal(queried.statements[0].statementId, '13:13');
  assert.equal(queried.stageState.activeFigures.length, 2); assert.equal(queried.stateConfidence, 'uncertain_after_control_flow');
  assert.equal(queried.firstBarrierLine, 14);
  const issueCodes = queried.stateIssues.map((i) => i.code);
  for (const code of ['figure_not_seen', 'repeated_performance', 'invalid_speaker_source']) assert.ok(issueCodes.includes(code), code);
  assert.equal(queried.stateIssues.filter((i) => i.code === 'invalid_speaker_source').length, 1);
  assert.equal(queried.stateIssues.find((i) => i.code === 'repeated_performance').startLine, 9);
  const full = value(await inspect(f.options, { includeAuthoringMarkers: false }));
  assert.equal(full.statements.find((s) => s.startLine === 12).kind, 'effect');
  assert.equal(full.statements.find((s) => s.startLine === 12).target, 'fig-center');
  assert.equal(full.statements.find((s) => s.startLine === 15).kind, 'control');
  const noStatements = value(await inspect(f.options, { includeStatements: false }));
  assert.deepEqual(noStatements.statements, []); assert.equal(noStatements.truncated, false);
  const invalid = value(await inspect(f.options, { startLine: 3, endLine: 2 })); assert.equal(invalid.errorCode, 'INVALID_ARGUMENTS');
});

test('authoring markers match unique anchors, tolerate invalid data and missing file', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.scene, 'start.txt'), 'A B:one\nBob:two\n');
  const first = value(await inspect(f.options)); assert.equal(first.authoringMarkers.available, false);
  const dir = path.join(f.project, '.webvideo-plus'); await mkdir(dir);
  await writeFile(path.join(dir, 'authoring.json'), JSON.stringify({ markers: [
    { id: 'a', path: 'games/demo/game/scene/start.txt', status: '待核对', text: 'Bob:two', startLine: 99 },
    { id: 'b', path: 'game/scene/start.txt', status: '待调整', text: 'AB:one', startLine: 1 },
  ] }));
  const matched = value(await inspect(f.options));
  assert.equal(matched.authoringMarkers.matchedCount, 1); assert.equal(matched.authoringMarkers.unmatchedCount, 1);
  assert.equal(matched.authoringMarkers.items[0].matchedLine, 2); assert.equal(matched.authoringMarkers.items[0].savedLine, 99);
  assert.equal(matched.authoringMarkers.items[1].matchedLine, undefined);
  await writeFile(path.join(dir, 'authoring.json'), '{');
  const invalid = value(await inspect(f.options)); assert.equal(invalid.authoringMarkers.available, false); assert.equal(invalid.authoringMarkers.warnings.length, 1);
});
