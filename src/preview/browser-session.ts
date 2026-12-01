import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { sanitizeLocalHttpText, sanitizeServicePayload } from '../security/local-http.js';
import { EDITOR_PREVIEW_SUBPROTOCOL } from './protocol.js';

export const PREVIEW_BROWSER_ARGS = [
  '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1',
] as const;

export type EffectiveStageProbe = {
  webgl: { available: boolean; contextLost?: boolean; renderer?: string };
  stageSize?: { width: number; height: number };
  objects: Array<Record<string, unknown>>;
  activeAnimations: Array<{ key: string; targetKey?: string }>;
  lockedTargets: string[];
  multiTrackTargets: string[];
  camera?: { ready?: boolean; preview?: boolean; scope?: string; activeCameraAnimationCount: number };
  lighting?: { ready?: boolean; lastError?: string; previewPerformanceActive?: boolean };
};

export type BrowserDiagnostics = {
  consoleErrors: string[];
  pageExceptions: string[];
  failedAssetRequests: Array<{ urlPath: string; status: number }>;
  blockedExternalRequests: string[];
  consoleErrorCount?: number;
  pageExceptionCount?: number;
  failedAssetRequestCount?: number;
};

export type BrowserSessionOptions = {
  previewPort: number;
  viewport: { width: number; height: number };
  previewBrowserPath?: string;
};
export type AutoControlState = {
  controlButtonVisible: boolean;
  controlButtonActive: boolean;
  textboxAutoAttr: boolean;
  bftShortcutAuto?: boolean;
  isAuto: boolean;
};
export type AudioChannelTelemetry = {
  channel: 'bgm' | 'vocal' | 'se';
  srcPath: string;
  playAttempted: boolean;
  playResolved?: boolean;
  playError?: string;
  readyState: number;
  networkState: number;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  volume: number;
  durationSec?: number;
  currentTimeSec?: number;
  mediaErrorCode?: number;
};
export type BrowserSession = {
  browserFamily: string;
  browserVersion: string;
  diagnostics: BrowserDiagnostics;
  navigate(url: string, timeoutMs: number): Promise<void>;
  click(selector: string, timeoutMs: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  autoState(): Promise<AutoControlState>;
  audioTelemetry(): Promise<AudioChannelTelemetry[]>;
  waitForVisible(selector: string, timeoutMs: number): Promise<void>;
  waitForHidden(selector: string, timeoutMs: number): Promise<void>;
  settle(ms: number): Promise<void>;
  probe(): Promise<EffectiveStageProbe>;
  screenshot(format: 'jpeg' | 'png', jpegQuality: number): Promise<Buffer>;
  close(): Promise<void>;
};
export type BrowserLaunchResult = { ok: true; session: BrowserSession } |
  { ok: false; reasonCode: 'BROWSER_NOT_FOUND' | 'BROWSER_LAUNCH_FAILED'; message: string };

const safe = (value: string): string => sanitizeLocalHttpText(value).slice(0, 400);
export function isAllowedBrowserRequest(raw: string, previewPort: number): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'data:' || url.protocol === 'blob:'
      || (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(previewPort)
        && !url.username && !url.password);
  } catch { return false; }
}
export function isAllowedBrowserWebSocket(raw: string, previewPort: number, protocols: readonly string[]): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'ws:' && url.hostname === '127.0.0.1' && url.port === String(previewPort)
      && url.pathname === '/api/webgalsync' && !url.search && !url.hash && !url.username && !url.password
      && protocols.includes(EDITOR_PREVIEW_SUBPROTOCOL);
  } catch { return false; }
}
const boundedClose = async (action: () => Promise<unknown>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  try { await Promise.race([action(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('close timeout')), 5000); })]); }
  catch { /* Cleanup continues to the next resource. */ }
  finally { if (timer) clearTimeout(timer); }
};

/** One page.evaluate call reads the current PIXI scene; each field is isolated from runtime getter errors. */
export async function collectEffectiveStageProbe(page: Page): Promise<EffectiveStageProbe> {
  const raw = await page.evaluate(() => {
    const root = window as unknown as Record<string, any>;
    const app = root.PIXIapp ?? {};
    const finite = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const string = (value: unknown): string | undefined => typeof value === 'string' && value ? value.slice(0, 200) : undefined;
    const vector = (value: any): { x: number; y: number } | undefined => {
      try { const x = finite(value?.x), y = finite(value?.y); return x !== undefined && y !== undefined ? { x, y } : undefined; }
      catch { return undefined; }
    };
    const entries = (value: any): Array<[string, any]> => {
      try {
        if (value instanceof Map) return [...value.entries()].map(([key, item]) => [String(key), item]);
        if (Array.isArray(value)) return value.map((item, index) => [String(index), item]);
        if (value && typeof value === 'object') return Object.entries(value);
      } catch { /* Optional runtime field. */ }
      return [];
    };
    const result: EffectiveStageProbe = { webgl: { available: false }, objects: [], activeAnimations: [], lockedTargets: [], multiTrackTargets: [] };
    try {
      const gl = root.__PIXI_APP__?.renderer?.gl;
      result.webgl.available = !!gl;
      if (gl) {
        result.webgl.contextLost = !!gl.isContextLost?.();
        const renderer = gl.getParameter?.(gl.RENDERER);
        if (renderer !== undefined) result.webgl.renderer = string(String(renderer));
      }
    } catch { /* No WebGL diagnostic. */ }
    try {
      const width = finite(app.stageWidth), height = finite(app.stageHeight);
      if (width !== undefined && height !== undefined) result.stageSize = { width, height };
    } catch { /* No stage size. */ }
    for (const [kind, source] of [['background', app.backgroundObjects], ['figure', app.figureObjects], ['stage', app.mainStageObject]] as const) {
      const items = kind === 'stage' && source ? [['mainStage', source] as [string, any]] : entries(source);
      for (const [rawKey, item] of items) {
        try {
          const container = item?.pixiContainer ?? item?.container ?? item;
          if (!container || typeof container !== 'object') continue;
          const key = string(item?.key) ?? rawKey;
          const alpha = finite(container.alpha);
          const alphaFilterVal = finite(container.alphaFilterVal);
          const visible = container.visible !== false;
          const object: Record<string, unknown> = {
            key, kind, visible, renderable: container.renderable !== false,
            effectiveAlpha: visible ? (alpha ?? 1) * (alphaFilterVal ?? 1) : 0,
          };
          const sourceType = string(item?.sourceType ?? item?.type);
          if (sourceType) object.sourceType = sourceType;
          const zIndex = finite(container.zIndex ?? item?.zIndex); if (zIndex !== undefined) object.zIndex = zIndex;
          const position = vector(container.position ?? item?.position); if (position) object.position = position;
          const basePosition = vector(item?.basePosition)
            ?? (finite(container.baseX) !== undefined && finite(container.baseY) !== undefined
              ? { x: container.baseX, y: container.baseY } : undefined);
          if (basePosition) object.basePosition = basePosition;
          const scale = vector(container.scale ?? item?.scale); if (scale) object.scale = scale;
          const rotation = finite(container.rotation); if (rotation !== undefined) object.rotation = rotation;
          if (alpha !== undefined) object.alpha = alpha;
          if (alphaFilterVal !== undefined) object.alphaFilterVal = alphaFilterVal;
          try {
            const bounds = container.getBounds?.();
            const x = finite(bounds?.x), y = finite(bounds?.y), width = finite(bounds?.width), height = finite(bounds?.height);
            if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
              const stageWidth = result.stageSize?.width, stageHeight = result.stageSize?.height;
              object.bounds = { x, y, width, height,
                outOfFrame: stageWidth !== undefined && stageHeight !== undefined ? x + width <= 0 || y + height <= 0 || x >= stageWidth || y >= stageHeight : false,
                coversStage: stageWidth !== undefined && stageHeight !== undefined ? x <= 0 && y <= 0 && x + width >= stageWidth && y + height >= stageHeight : false };
            }
          } catch { /* Bounds may be unavailable during a renderer transition. */ }
          try { object.filterCount = Array.isArray(container.filters) ? container.filters.length : 0; } catch { /* Optional. */ }
          if (kind === 'figure') {
            try {
              const explicitModels = entries(item?.models ?? item?.live2dModels ?? item?.model).map(([, model]) => model).filter(Boolean);
              const childModels = Array.isArray(container.children)
                ? container.children.filter((child: any) => child && (child.internalModel || child.live2dModel || child.__bftSelectionError || /live2d/i.test(sourceType ?? '')))
                : [];
              const models = explicitModels.length > 0 ? explicitModels : childModels;
              const isLive2d = /live2d/i.test(sourceType ?? '') || explicitModels.length > 0
                || childModels.some((child: any) => !!(child.internalModel || child.live2dModel || child.__bftSelectionError));
              if (isLive2d) {
                let readyCount = 0;
                let motionPlaying = !!(item?.motionPlaying ?? item?.isMotionPlaying);
                let currentMotionGroup = string(item?.currentMotionGroup);
                let reservedMotionGroup = string(item?.reservedMotionGroup);
                let currentExpressionIndex = finite(item?.currentExpressionIndex);
                let selectionError = string(item?.selectionError);
                for (const model of models) {
                  const inner = model?.internalModel;
                  if (model?.ready === true || model?.isReady === true || model?.state === 'ready' || !!inner) readyCount++;
                  const mm = inner?.motionManager;
                  if (mm) {
                    if (mm.playing === true) motionPlaying = true;
                    if (!currentMotionGroup) currentMotionGroup = string(mm.state?.currentGroup);
                    if (!reservedMotionGroup) reservedMotionGroup = string(mm.state?.reservedGroup);
                  }
                  const em = inner?.expressionManager;
                  if (em && currentExpressionIndex === undefined) {
                    currentExpressionIndex = finite(em.currentExpressionIndex ?? em.currentExpression);
                  }
                  if (!selectionError) {
                    const err = model?.__bftSelectionError;
                    if (typeof err === 'string') selectionError = string(err);
                    else if (err && typeof err === 'object') {
                      const parts = [string(err.kind), string(err.value), string(err.message)].filter(Boolean);
                      if (parts.length) selectionError = parts.join(': ').slice(0, 200);
                    }
                  }
                }
                object.live2d = { modelCount: models.length, readyCount, motionPlaying,
                  ...(currentMotionGroup ? { currentMotionGroup } : {}),
                  ...(reservedMotionGroup ? { reservedMotionGroup } : {}),
                  ...(currentExpressionIndex !== undefined ? { currentExpressionIndex } : {}),
                  ...(selectionError ? { selectionError } : {}) };
              }
            } catch { /* Optional Live2D state. */ }
          }
          result.objects.push(object);
        } catch { /* One display object must not abort the whole probe. */ }
      }
    }
    try {
      const counts = new Map<string, number>();
      for (const [entryKey, item] of entries(app.stageAnimations)) {
        try {
          const animKey = string(item?.key) ?? entryKey;
          const targetKey = string(item?.targetKey ?? item?.target);
          result.activeAnimations.push({ key: animKey, ...(targetKey ? { targetKey } : {}) });
          if (targetKey) counts.set(targetKey, (counts.get(targetKey) ?? 0) + 1);
        } catch { /* Optional animation entry. */ }
      }
      result.multiTrackTargets = [...counts].filter(([, count]) => count > 1).map(([target]) => target);
    } catch { /* No animation state. */ }
    try {
      const locks = app.lockTransformTarget;
      if (Array.isArray(locks)) {
        result.lockedTargets = locks.map((value: unknown) => string(value)).filter((value): value is string => !!value);
      } else if (locks instanceof Set) {
        result.lockedTargets = [...locks].map((value: unknown) => string(String(value))).filter((value): value is string => !!value);
      } else {
        result.lockedTargets = entries(locks).filter(([, value]) => !!value).map(([key]) => key);
      }
    } catch { /* No transform lock state. */ }
    try {
      const rawStatus = root.WebGALCamera?.status;
      const status = typeof rawStatus === 'function' ? rawStatus() : rawStatus;
      if (status && typeof status === 'object') {
        const explicitCameraAnims = entries(status.activeCameraAnimations ?? status.animations).length;
        const stageCameraAnims = result.activeAnimations.filter((anim) => anim.key.startsWith('camera:')).length;
        result.camera = { ...(typeof status.ready === 'boolean' ? { ready: status.ready } : {}),
          ...(typeof status.preview === 'boolean' ? { preview: status.preview } : {}),
          ...(string(status.scope) ? { scope: string(status.scope) } : {}),
          activeCameraAnimationCount: explicitCameraAnims > 0 ? explicitCameraAnims : stageCameraAnims };
      }
    } catch { /* Camera extension unavailable. */ }
    try {
      const rawStatus = root.HermesLighting?.status;
      const status = typeof rawStatus === 'function' ? rawStatus() : rawStatus;
      if (status && typeof status === 'object') {
        result.lighting = { ...(typeof status.ready === 'boolean' ? { ready: status.ready } : {}),
          ...(string(status.lastError) ? { lastError: string(status.lastError) } : {}),
          ...(typeof status.previewPerformanceActive === 'boolean' ? { previewPerformanceActive: status.previewPerformanceActive } : {}) };
      }
    } catch { /* Lighting extension unavailable. */ }
    return result;
  });
  return sanitizeServicePayload(raw) as EffectiveStageProbe;
}

async function launchBrowser(previewBrowserPath?: string): Promise<BrowserLaunchResult | Browser> {
  if (previewBrowserPath) {
    try { return await chromium.launch({ executablePath: previewBrowserPath, headless: true, args: [...PREVIEW_BROWSER_ARGS] }); }
    catch { return { ok: false, reasonCode: 'BROWSER_LAUNCH_FAILED', message: 'Configured preview browser could not be launched' }; }
  }
  try { return await chromium.launch({ channel: 'msedge', headless: true, args: [...PREVIEW_BROWSER_ARGS] }); }
  catch (error) {
    if (!/executable doesn't exist|browser.*not found|msedge.*not found|install.*browser/i.test(String(error))) {
      return { ok: false, reasonCode: 'BROWSER_LAUNCH_FAILED', message: 'Microsoft Edge could not be launched' };
    }
  }
  const candidates = process.platform === 'win32' ? [
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ] : [];
  for (const candidate of candidates) {
    try { await access(candidate); } catch { continue; }
    try { return await chromium.launch({ executablePath: candidate, headless: true, args: [...PREVIEW_BROWSER_ARGS] }); }
    catch { return { ok: false, reasonCode: 'BROWSER_LAUNCH_FAILED', message: 'Installed preview browser could not be launched' }; }
  }
  return { ok: false, reasonCode: 'BROWSER_NOT_FOUND', message: 'Microsoft Edge or a supported Chromium browser is not installed' };
}

export async function collectAutoControlState(page: Pick<Page, 'evaluate'>): Promise<AutoControlState> {
  const raw = await page.evaluate(() => {
    const button = document.querySelector<HTMLElement>('#Button_ControlPanel_auto');
    const bounds = button?.getBoundingClientRect();
    const style = button ? getComputedStyle(button) : undefined;
    const controlButtonVisible = !!(bounds && bounds.width > 0 && bounds.height > 0
      && style?.display !== 'none' && style?.visibility !== 'hidden');
    const controlButtonActive = !!button?.className.includes('button_on');
    const textboxAutoAttr = document.querySelector('[data-auto="true"]') !== null;
    let bftShortcutAuto: boolean | undefined;
    try {
      const shortcuts = (window as unknown as { BeifengShortcuts?: { status?: () => { auto?: unknown } } }).BeifengShortcuts;
      const liveStatus = typeof shortcuts?.status === 'function' ? shortcuts.status() : undefined;
      if (liveStatus && typeof liveStatus === 'object' && typeof liveStatus.auto === 'boolean') {
        bftShortcutAuto = liveStatus.auto;
      } else {
        const shortcut = JSON.parse(document.documentElement.dataset.bftShortcut ?? 'null') as unknown;
        if (shortcut && typeof shortcut === 'object' && 'auto' in shortcut
          && typeof shortcut.auto === 'boolean') bftShortcutAuto = shortcut.auto;
      }
    } catch { /* The optional MyGO shortcut marker may be absent or malformed. */ }
    return { controlButtonVisible, controlButtonActive, textboxAutoAttr,
      ...(typeof bftShortcutAuto === 'boolean' ? { bftShortcutAuto } : {}),
      isAuto: controlButtonActive || textboxAutoAttr || bftShortcutAuto === true };
  });
  return raw as AutoControlState;
}

export async function collectAudioTelemetry(page: Pick<Page, 'evaluate'>): Promise<AudioChannelTelemetry[]> {
  const raw = await page.evaluate(() => {
    type AudioPlayEntry = { element: HTMLAudioElement; channel: AudioChannelTelemetry['channel'];
      srcPath?: string; playResolved?: boolean; playError?: string };
    const root = window as typeof window & { __webgalMcpAudioLog?: AudioPlayEntry[] };
    const log = Array.isArray(root.__webgalMcpAudioLog) ? root.__webgalMcpAudioLog.slice(-40) : [];
    const bgm = document.querySelector<HTMLAudioElement>('#currentBgm');
    const vocal = document.querySelector<HTMLAudioElement>('#currentVocal');
    const finite = (value: number): number | undefined => Number.isFinite(value) && value >= 0 ? value : undefined;
    const rawSource = (element: HTMLAudioElement): string =>
      (element.getAttribute('src') ?? element.querySelector('source[src]')?.getAttribute('src') ?? '').trim();
    const sourcePath = (element: HTMLAudioElement): string => {
      try {
        const attr = rawSource(element);
        if (!attr || attr.startsWith('data:')) return '';
        const source = element.currentSrc || attr;
        const url = new URL(source, document.baseURI);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.pathname.slice(0, 300) : '';
      } catch { return ''; }
    };
    const read = (element: HTMLAudioElement, channel: AudioChannelTelemetry['channel'],
      entry?: AudioPlayEntry): AudioChannelTelemetry => {
      const activeSrc = sourcePath(element);
      const durationSec = finite(element.duration);
      const currentTimeSec = finite(element.currentTime);
      const mediaErrorCode = activeSrc ? element.error?.code : undefined;
      return { channel, srcPath: activeSrc || entry?.srcPath || '', playAttempted: !!entry,
        ...(typeof entry?.playResolved === 'boolean' ? { playResolved: entry.playResolved } : {}),
        ...(entry?.playError ? { playError: entry.playError.slice(0, 80) } : {}),
        readyState: element.readyState, networkState: element.networkState,
        paused: element.paused, ended: element.ended, muted: element.muted, volume: element.volume,
        ...(durationSec !== undefined ? { durationSec } : {}),
        ...(currentTimeSec !== undefined ? { currentTimeSec } : {}),
        ...(mediaErrorCode !== null && mediaErrorCode !== undefined ? { mediaErrorCode } : {}) };
    };
    const channels: AudioChannelTelemetry[] = [];
    for (const [channel, element] of [['bgm', bgm], ['vocal', vocal]] as const) {
      if (!element || typeof element !== 'object') continue;
      let latest: AudioPlayEntry | undefined;
      for (let index = log.length - 1; index >= 0; index--) {
        if (log[index]?.element === element) { latest = log[index]; break; }
      }
      if (sourcePath(element) || latest?.srcPath) channels.push(read(element, channel, latest));
    }
    for (const entry of log) {
      if (!entry?.element || entry.element === bgm || entry.element === vocal) continue;
      if (!sourcePath(entry.element) && !entry.srcPath) continue;
      const channel = entry.channel === 'bgm' || entry.channel === 'vocal' ? entry.channel : 'se';
      channels.push(read(entry.element, channel, entry));
    }
    return channels;
  });
  return sanitizeServicePayload(raw) as AudioChannelTelemetry[];
}

export async function createBrowserSession(options: BrowserSessionOptions): Promise<BrowserLaunchResult> {
  const launched = await launchBrowser(options.previewBrowserPath);
  if ('ok' in launched) return launched;
  const browser = launched;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    context = await browser.newContext({ viewport: options.viewport, deviceScaleFactor: 1, serviceWorkers: 'block' });
    await context.addInitScript(() => {
      try {
        if (!window.localStorage.getItem('lang')) window.localStorage.setItem('lang', '0');
      } catch { /* Ignore restricted storage contexts. */ }
      // Observe real scene audio calls without replacing native results or logging empty/data UI sounds.
      type AudioPlayEntry = { element: HTMLAudioElement; channel: 'bgm' | 'vocal' | 'se';
        srcPath: string; playResolved?: boolean; playError?: string };
      const root = window as typeof window & { __webgalMcpAudioLog?: AudioPlayEntry[] };
      const originalPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
        let entry: AudioPlayEntry | undefined;
        try {
          if (this instanceof HTMLAudioElement) {
            const rawAttr = (this.getAttribute('src') ?? this.querySelector('source[src]')?.getAttribute('src') ?? '').trim();
            if (rawAttr && !rawAttr.startsWith('data:')) {
              let srcPath = '';
              try {
                const url = new URL(this.currentSrc || rawAttr, document.baseURI);
                if (url.protocol === 'http:' || url.protocol === 'https:') srcPath = url.pathname.slice(0, 300);
              } catch { /* Keep empty when URL parsing fails. */ }
              if (srcPath) {
                const log = Array.isArray(root.__webgalMcpAudioLog) ? root.__webgalMcpAudioLog : [];
                root.__webgalMcpAudioLog = log;
                entry = { element: this, srcPath,
                  channel: this.id === 'currentBgm' ? 'bgm' : this.id === 'currentVocal' ? 'vocal' : 'se' };
                log.push(entry);
                if (log.length > 40) log.splice(0, log.length - 40);
              }
            }
          }
        } catch { /* Instrumentation never interrupts playback. */ }
        let result: Promise<void>;
        try { result = originalPlay.call(this); }
        catch (error) {
          if (entry) entry.playError = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,50}Error$/.test(error.name)
            ? error.name : 'Media play threw';
          throw error;
        }
        if (entry) {
          const observed = entry;
          try {
            void result.then(
              () => { observed.playResolved = true; },
              (error: unknown) => {
                observed.playResolved = false;
                observed.playError = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,50}Error$/.test(error.name)
                  ? error.name : 'Media play rejected';
              },
            );
          } catch { /* A custom thenable must not change the native result. */ }
        }
        return result;
      };
    });
    page = await context.newPage();
    const currentPage = page;
    const diagnostics: BrowserDiagnostics = { consoleErrors: [], pageExceptions: [], failedAssetRequests: [], blockedExternalRequests: [],
      consoleErrorCount: 0, pageExceptionCount: 0, failedAssetRequestCount: 0 };
    const origin = `http://127.0.0.1:${options.previewPort}`;
    await page.route('**/*', async (route) => {
      const raw = route.request().url();
      const allowed = isAllowedBrowserRequest(raw, options.previewPort);
      if (allowed) await route.continue();
      else {
        if (diagnostics.blockedExternalRequests.length < 30) diagnostics.blockedExternalRequests.push('External browser request blocked');
        await route.abort();
      }
    });
    await page.routeWebSocket('**/*', async (route) => {
      const allowed = isAllowedBrowserWebSocket(route.url(), options.previewPort, route.protocols());
      if (allowed) route.connectToServer();
      else {
        if (diagnostics.blockedExternalRequests.length < 30) diagnostics.blockedExternalRequests.push('External browser WebSocket blocked');
        await route.close({ code: 1008, reason: 'Blocked' });
      }
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      diagnostics.consoleErrorCount!++;
      if (diagnostics.consoleErrors.length < 20) diagnostics.consoleErrors.push(safe(message.text()));
    });
    page.on('pageerror', (error) => {
      diagnostics.pageExceptionCount!++;
      if (diagnostics.pageExceptions.length < 20) diagnostics.pageExceptions.push(safe(error.message));
    });
    page.on('response', (response) => {
      if (response.status() < 400) return;
      try { const url = new URL(response.url()); if (url.origin === origin) {
        diagnostics.failedAssetRequestCount!++;
        if (diagnostics.failedAssetRequests.length < 30) diagnostics.failedAssetRequests.push({ urlPath: url.pathname.slice(0, 300), status: response.status() });
      } }
      catch { /* Ignore invalid response URL. */ }
    });
    const session: BrowserSession = {
      browserFamily: browser.browserType().name(), browserVersion: browser.version(), diagnostics,
      async navigate(url, timeoutMs) { await currentPage.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }); },
      async click(selector, timeoutMs) { await currentPage.locator(selector).first().click({ timeout: timeoutMs }); },
      async pressKey(key) { await currentPage.keyboard.press(key); },
      autoState() { return collectAutoControlState(currentPage); },
      audioTelemetry() { return collectAudioTelemetry(currentPage); },
      async waitForVisible(selector, timeoutMs) { await currentPage.locator(selector).first().waitFor({ state: 'visible', timeout: timeoutMs }); },
      async waitForHidden(selector, timeoutMs) { await currentPage.locator(selector).first().waitFor({ state: 'hidden', timeout: timeoutMs }); },
      async settle(ms) {
        await currentPage.waitForTimeout(ms);
        await currentPage.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      },
      probe() { return collectEffectiveStageProbe(currentPage); },
      screenshot(format, jpegQuality) { return currentPage.screenshot({ type: format, ...(format === 'jpeg' ? { quality: jpegQuality } : {}) }); },
      async close() {
        try { await boundedClose(() => currentPage.close()); }
        finally { try { await boundedClose(() => context!.close()); } finally { await boundedClose(() => browser.close()); } }
      },
    };
    return { ok: true, session };
  } catch {
    if (page) await boundedClose(() => page!.close());
    if (context) await boundedClose(() => context!.close());
    await boundedClose(() => browser.close());
    return { ok: false, reasonCode: 'BROWSER_LAUNCH_FAILED', message: 'Preview browser session could not be initialized' };
  }
}
