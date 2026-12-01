import { writeFile } from 'node:fs/promises';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import WebSocket from 'ws';
import { createServer } from '../../dist/server.js';
import { EDITOR_PREVIEW_SUBPROTOCOL } from '../../dist/preview/protocol.js';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9K2xkAAAAASUVORK5CYII=', 'base64');
const mode = process.env.WEBGAL_TEST_PREVIEW_MODE ?? 'success';
const modes = new Set(mode.split(/[,+]/).map((value) => value.trim()));
const hasMode = (value) => modes.has(value);

function mockBrowser({ previewPort }) {
  if (hasMode('not_found')) return Promise.resolve({ ok: false, reasonCode: 'BROWSER_NOT_FOUND', message: 'No supported browser installed' });
  let ws;
  let sentenceId = 0;
  let autoEnabled = false;
  let autoTimer;
  let driftTimer;
  let syncSettled = !hasMode('boot_race');
  let activeAnimations = [{ key: 'a', targetKey: 'fig-center' }, { key: 'b', targetKey: 'fig-center' }];
  const timers = new Set();
  const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); };
  const diagnostics = { consoleErrors: [], pageExceptions: hasMode('page_error') ? ['Simulated player exception'] : [],
    failedAssetRequests: hasMode('asset_error')
      ? [{ urlPath: '/game/background/missing.png', status: 404 }]
      : hasMode('audio_404')
        ? [{ urlPath: '/game/bgm/music.ogg', status: 404 }]
      : hasMode('optional_sdk_404')
        ? [{ urlPath: '/lib/live2d.min.js', status: 404 }, { urlPath: '/lib/live2dcubismcore.min.js', status: 404 }]
        : [],
    blockedExternalRequests: [] };
  const snapshot = () => ({ sceneName: 'start.txt', sentenceId, stageState: {
    bgName: hasMode('optional_sdk_404') ? './game/background/bg.png' : 'bg.png',
    figName: hasMode('optional_sdk_404') ? './game/figure/alice.png' : 'alice.png',
    showName: 'Alice', showText: 'hello', effects: [], PerformList: [],
  } });
  const sendSnapshot = (sceneName = 'start.txt', id = sentenceId) => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ kind: 'event', type: 'stage.snapshot.updated', payload: { ...snapshot(), sceneName, sentenceId: id } }));
    }
  };
  const toggleAuto = () => {
    autoEnabled = !autoEnabled;
    clearTimeout(autoTimer);
    clearTimeout(driftTimer);
    if (autoEnabled) {
      autoTimer = setTimeout(() => { if (autoEnabled) { sentenceId++; sendSnapshot(); } }, 25);
    } else if (hasMode('auto_drift')) {
      driftTimer = setTimeout(() => { sentenceId++; sendSnapshot(); }, 25);
    }
  };
  const audio = (channel, srcPath) => ({ channel, srcPath, playAttempted: true, playResolved: true,
    readyState: 4, networkState: 1, paused: false, ended: false, muted: false, volume: 1,
    durationSec: 2, currentTimeSec: 0.25 });
  const session = {
    browserFamily: 'chromium', browserVersion: 'mock-1', diagnostics,
    async navigate() {
      ws = new WebSocket(`ws://127.0.0.1:${previewPort}/api/webgalsync`, EDITOR_PREVIEW_SUBPROTOCOL,
        { origin: `http://127.0.0.1:${previewPort}` });
      ws.on('error', () => {});
      ws.on('message', (data) => {
        const envelope = JSON.parse(data.toString());
        if (envelope.type === 'session.register-preview' && envelope.kind === 'response') {
          if (!hasMode('timeout')) {
            ws.send(JSON.stringify({ kind: 'event', type: 'preview.ready.updated', payload: { ready: true } }));
            if (hasMode('boot_race')) later(() => sendSnapshot('start.txt', 0), 25);
            else sendSnapshot();
          }
        }
        if (envelope.type === 'preview.command.sync-scene' && envelope.kind === 'request') {
          sentenceId = envelope.payload.sentenceId;
          ws.send(JSON.stringify({ kind: 'response', type: envelope.type, requestId: envelope.requestId, payload: {} }));
          if (hasMode('boot_race')) {
            syncSettled = false;
            later(() => { syncSettled = true; sendSnapshot('start.txt', sentenceId); }, 60);
          } else sendSnapshot();
        }
      });
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ kind: 'request', type: 'session.register-preview', requestId: 'register-1', payload: {} }));
    },
    async click(selector) {
      if (selector === '#Button_ControlPanel_auto') {
        if (hasMode('auto_key_a') || hasMode('auto_unavailable')) throw new Error('AUTO button is not visible');
        toggleAuto();
      } else if (selector === '#FullScreenClick') {
        if (autoEnabled) toggleAuto();
        else if (hasMode('boot_race')) {
          if (!syncSettled) { activeAnimations = []; sendSnapshot('start.txt', 0); return; }
          if (sentenceId >= 2) { activeAnimations = []; sendSnapshot(); return; }
          sentenceId = 2;
          activeAnimations = [{ key: 'fig-center-shake-1000', targetKey: 'fig-center' }];
        } else if (!hasMode('manual_stalled')) sentenceId++;
        sendSnapshot();
      } else if (hasMode('boot_race') && selector !== '.html-body__title-enter') {
        sendSnapshot('start.txt', 0);
        later(() => sendSnapshot('', 0), 15);
        later(() => {
          sentenceId = 2;
          activeAnimations = [{ key: 'fig-center-shake-1000', targetKey: 'fig-center' }];
          sendSnapshot('start.txt', 2);
        }, 40);
      } else { sentenceId = 0; sendSnapshot(); }
    },
    async pressKey(key) { if (key === 'KeyA' && hasMode('auto_key_a')) toggleAuto(); },
    async autoState() {
      const controlButtonVisible = !hasMode('auto_key_a') && !hasMode('auto_unavailable');
      return { controlButtonVisible, controlButtonActive: controlButtonVisible && autoEnabled,
        textboxAutoAttr: autoEnabled,
        ...(hasMode('auto_key_a') ? { bftShortcutAuto: autoEnabled } : {}), isAuto: autoEnabled };
    },
    async audioTelemetry() {
      if (!hasMode('audio_ok') && !hasMode('audio_error') && !hasMode('audio_404')) return [];
      const channels = [audio('bgm', '/game/bgm/music.ogg'), audio('vocal', '/game/vocal/voice.ogg'),
        audio('se', '/game/vocal/fx.wav')];
      if (hasMode('audio_error')) { channels[1].playResolved = false; channels[1].playError = 'NotSupportedError'; }
      if (hasMode('audio_404')) channels[0].mediaErrorCode = 4;
      return channels;
    },
    async waitForVisible() {}, async waitForHidden() {},
    async settle(ms) { await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 60))); },
    async probe() {
      return { webgl: { available: true, contextLost: false, renderer: 'Mock GPU' }, stageSize: { width: 1280, height: 720 },
        objects: [
          { key: 'bg-main', kind: 'background', visible: true, alpha: 1, alphaFilterVal: 0.5, effectiveAlpha: 0.5,
            bounds: { x: 10, y: 0, width: 1270, height: 720, outOfFrame: false, coversStage: false } },
          { key: 'fig-center', kind: 'figure', visible: true, alpha: 1, effectiveAlpha: 1,
            bounds: { x: 1400, y: 0, width: 200, height: 500, outOfFrame: true, coversStage: false },
            live2d: { modelCount: 1, readyCount: 0, motionPlaying: false, selectionError: 'motion missing' } },
        ], activeAnimations,
        lockedTargets: ['fig-center'], multiTrackTargets: ['fig-center'] };
    },
    async screenshot() { return pixel; },
    async close() {
      clearTimeout(autoTimer);
      clearTimeout(driftTimer);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      ws?.terminate();
      if (process.env.WEBGAL_TEST_CLOSE_MARKER) await writeFile(process.env.WEBGAL_TEST_CLOSE_MARKER, 'closed');
    },
  };
  return Promise.resolve({ ok: true, session });
}

const mockAudioProbeRunner = async (_ffprobePath, filePath) => JSON.stringify(hasMode('audio_invalid_media')
  ? { streams: [{ codec_type: 'video', codec_name: 'h264' }], format: { duration: '2', filename: filePath } }
  : { streams: [{ codec_type: 'audio', codec_name: 'vorbis', sample_rate: '44100', channels: 2,
    channel_layout: 'stereo' }], format: { duration: '2', bit_rate: '128000', size: '32000', filename: filePath } });

void serveStdio(() => createServer({ previewBrowserFactory: mockBrowser, audioProbeRunner: mockAudioProbeRunner }));
