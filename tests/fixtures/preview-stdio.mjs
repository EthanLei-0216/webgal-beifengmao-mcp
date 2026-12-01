import { writeFile } from 'node:fs/promises';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import WebSocket from 'ws';
import { createServer } from '../../dist/server.js';
import { EDITOR_PREVIEW_SUBPROTOCOL } from '../../dist/preview/protocol.js';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9K2xkAAAAASUVORK5CYII=', 'base64');
const mode = process.env.WEBGAL_TEST_PREVIEW_MODE ?? 'success';

function mockBrowser({ previewPort }) {
  if (mode === 'not_found') return Promise.resolve({ ok: false, reasonCode: 'BROWSER_NOT_FOUND', message: 'No supported browser installed' });
  let ws;
  let sentenceId = 0;
  const diagnostics = { consoleErrors: [], pageExceptions: mode === 'page_error' ? ['Simulated player exception'] : [],
    failedAssetRequests: mode === 'asset_error'
      ? [{ urlPath: '/game/background/missing.png', status: 404 }]
      : mode === 'optional_sdk_404'
        ? [{ urlPath: '/lib/live2d.min.js', status: 404 }, { urlPath: '/lib/live2dcubismcore.min.js', status: 404 }]
        : [],
    blockedExternalRequests: [] };
  const snapshot = () => ({ sceneName: 'start.txt', sentenceId, stageState: {
    bgName: mode === 'optional_sdk_404' ? './game/background/bg.png' : 'bg.png',
    figName: mode === 'optional_sdk_404' ? './game/figure/alice.png' : 'alice.png',
    showName: 'Alice', showText: 'hello', effects: [], PerformList: [],
  } });
  const sendSnapshot = () => ws.send(JSON.stringify({ kind: 'event', type: 'stage.snapshot.updated', payload: snapshot() }));
  const session = {
    browserFamily: 'chromium', browserVersion: 'mock-1', diagnostics,
    async navigate() {
      ws = new WebSocket(`ws://127.0.0.1:${previewPort}/api/webgalsync`, EDITOR_PREVIEW_SUBPROTOCOL,
        { origin: `http://127.0.0.1:${previewPort}` });
      ws.on('error', () => {});
      ws.on('message', (data) => {
        const envelope = JSON.parse(data.toString());
        if (envelope.type === 'session.register-preview' && envelope.kind === 'response') {
          if (mode !== 'timeout') {
            ws.send(JSON.stringify({ kind: 'event', type: 'preview.ready.updated', payload: { ready: true } }));
            sendSnapshot();
          }
        }
        if (envelope.type === 'preview.command.sync-scene' && envelope.kind === 'request') {
          sentenceId = envelope.payload.sentenceId;
          ws.send(JSON.stringify({ kind: 'response', type: envelope.type, requestId: envelope.requestId, payload: {} }));
          sendSnapshot();
        }
      });
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ kind: 'request', type: 'session.register-preview', requestId: 'register-1', payload: {} }));
    },
    async click(selector) { if (selector === '#FullScreenClick') sentenceId++; else sentenceId = 0; sendSnapshot(); },
    async waitForVisible() {}, async waitForHidden() {}, async settle() {},
    async probe() {
      return { webgl: { available: true, contextLost: false, renderer: 'Mock GPU' }, stageSize: { width: 1280, height: 720 },
        objects: [
          { key: 'bg-main', kind: 'background', visible: true, alpha: 1, alphaFilterVal: 0.5, effectiveAlpha: 0.5,
            bounds: { x: 10, y: 0, width: 1270, height: 720, outOfFrame: false, coversStage: false } },
          { key: 'fig-center', kind: 'figure', visible: true, alpha: 1, effectiveAlpha: 1,
            bounds: { x: 1400, y: 0, width: 200, height: 500, outOfFrame: true, coversStage: false },
            live2d: { modelCount: 1, readyCount: 0, motionPlaying: false, selectionError: 'motion missing' } },
        ], activeAnimations: [{ key: 'a', targetKey: 'fig-center' }, { key: 'b', targetKey: 'fig-center' }],
        lockedTargets: ['fig-center'], multiTrackTargets: ['fig-center'] };
    },
    async screenshot() { return pixel; },
    async close() {
      ws?.terminate();
      if (process.env.WEBGAL_TEST_CLOSE_MARKER) await writeFile(process.env.WEBGAL_TEST_CLOSE_MARKER, 'closed');
    },
  };
  return Promise.resolve({ ok: true, session });
}

void serveStdio(() => createServer({ previewBrowserFactory: mockBrowser }));
