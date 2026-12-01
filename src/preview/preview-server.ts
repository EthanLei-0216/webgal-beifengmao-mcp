import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { ConfigState } from '../config/index.js';
import { createPathAuthorizer, resolveToolInputPath } from '../security/index.js';
import { ASSET_CATEGORIES } from '../tools/config-assets.js';
import { EDITOR_PREVIEW_SUBPROTOCOL, parsePreviewEnvelope, requestEnvelope, responseEnvelope } from './protocol.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.jsonl': 'application/x-ndjson',
  '.wmdl': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.opus': 'audio/opus', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wasm': 'application/wasm',
  '.moc': 'application/octet-stream', '.moc3': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8',
};

export type PreviewServer = {
  readonly port: number;
  readonly url: string;
  readonly readyPromise: Promise<void>;
  readonly latestSnapshot: unknown;
  readonly snapshots: readonly unknown[];
  readonly snapshotCount: number;
  readonly fastPreviewTimedOut: boolean;
  waitForReady(timeoutMs: number): Promise<void>;
  waitForSnapshot(predicate: (snapshot: unknown) => boolean, timeoutMs: number, afterIndex?: number): Promise<unknown>;
  sendCommand(type: string, payload: unknown, timeoutMs: number): Promise<unknown>;
  sendQuery(type: string, payload: unknown, timeoutMs: number): Promise<unknown>;
  close(): Promise<void>;
};

export class PreviewProtocolError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewProtocolError'; }
}

function pathFromRequest(rawUrl: string | undefined): string | undefined {
  if (!rawUrl || rawUrl.length > 4096 || !rawUrl.startsWith('/')) return undefined;
  const rawPath = rawUrl.split('?', 1)[0]!;
  if (/[\\\0]/.test(rawPath)) return undefined;
  const rawSegments = rawPath.slice(1).split('/');
  if (rawPath !== '/' && rawSegments.some((segment) => !segment)) return undefined;
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (!raw && rawPath === '/') continue;
    let segment: string;
    try { segment = decodeURIComponent(raw); } catch { return undefined; }
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || /[\0-\x1f]/.test(segment)) {
      return undefined;
    }
    if (segment.startsWith('.')) {
      const allowedLive2dSegment = (segment === '.compat' || segment === '.mtn_exp')
        && segments.length >= 2 && segments[0] === 'game' && segments[1] === 'figure';
      if (!allowedLive2dSegment) return undefined;
    }
    segments.push(segment);
  }
  return segments.length ? segments.join('/') : 'index.html';
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && /does not exist/i.test(error.message);
}

function shellOverlayAllowed(relative: string): boolean {
  return relative === 'index.html' || relative === 'manifest.json'
    || ['assets/', 'lib/', 'icons/'].some((prefix) => relative.startsWith(prefix));
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function startPreviewServer(options: { projectDir: string; configState: ConfigState; overlayDir?: string }): Promise<PreviewServer> {
  const authorizer = createPathAuthorizer(options.configState);
  let port = 0;
  let currentSocket: WebSocket | undefined;
  let latestSnapshot: unknown;
  const snapshots: unknown[] = [];
  let snapshotCount = 0;
  let fastPreviewTimedOut = false;
  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((resolve) => { readyResolve = resolve; });
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const waiters = new Set<{ predicate(snapshot: unknown): boolean; afterIndex: number; resolve(snapshot: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();

  async function locate(relative: string): Promise<string> {
    const shared = /^game\/([^/]+)\/__shared\/([^/]+)\/(.+)$/.exec(relative);
    if (shared && (ASSET_CATEGORIES as readonly string[]).includes(shared[1]!)) {
      try { return await resolveToolInputPath(options.projectDir, relative, { expectedType: 'file' }); }
      catch (error) { if (!isMissing(error)) throw error; }
      return authorizer.sharedReadByLibraryId(shared[2]!, shared[3]!, { expectedType: 'file' });
    }
    try { return await resolveToolInputPath(options.projectDir, relative, { expectedType: 'file' }); }
    catch (error) {
      if (!isMissing(error)) throw error;
      if (options.overlayDir && shellOverlayAllowed(relative)) {
        return resolveToolInputPath(options.overlayDir, relative, { expectedType: 'file' });
      }
      throw error;
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    const relative = pathFromRequest(req.url);
    if (!relative || relative === 'api/webgalsync') { res.writeHead(relative ? 404 : 403).end(); return; }
    let file: string;
    try { file = await locate(relative); }
    catch (error) { res.writeHead(isMissing(error) ? 404 : 403).end(); return; }
    let info;
    try { info = await stat(file); if (!info.isFile()) throw new Error('invalid'); }
    catch { res.writeHead(404).end(); return; }
    const headers: Record<string, string> = {
      'Content-Type': MIME[path.extname(relative).toLowerCase()] ?? 'application/octet-stream',
      'Accept-Ranges': 'bytes',
    };
    let start = 0, end = Math.max(0, info.size - 1), status = 200;
    if (req.headers.range) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if (!range) { res.writeHead(416).end(); return; }
      start = Number(range[1]);
      end = range[2] ? Number(range[2]) : end;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= info.size) {
        res.writeHead(416).end(); return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
    }
    headers['Content-Length'] = String(info.size ? end - start + 1 : 0);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || info.size === 0) { res.end(); return; }
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  const server = http.createServer((req, res) => { void serve(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, handleProtocols: (protocols) =>
    protocols.has(EDITOR_PREVIEW_SUBPROTOCOL) ? EDITOR_PREVIEW_SUBPROTOCOL : false });
  server.on('upgrade', (req, socket, head) => {
    const accepted = req.headers.host === `127.0.0.1:${port}`
      && req.url === '/api/webgalsync'
      && (!req.headers.origin || req.headers.origin === `http://127.0.0.1:${port}`)
      && req.headers['sec-websocket-protocol']?.split(',').map((part) => part.trim()).includes(EDITOR_PREVIEW_SUBPROTOCOL);
    if (!accepted) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    currentSocket = ws;
    ws.on('message', (raw) => {
      const envelope = parsePreviewEnvelope(raw.toString());
      if (!envelope) return;
      if (envelope.kind === 'request' && envelope.type === 'session.register-preview') {
        ws.send(JSON.stringify(responseEnvelope(envelope.type, envelope.requestId, {})));
        return;
      }
      if (envelope.kind === 'event') {
        if (envelope.type === 'preview.ready.updated' && object(envelope.payload)?.ready === true) readyResolve();
        if (envelope.type === 'preview.event.fast-preview-timeout') fastPreviewTimedOut = true;
        if (envelope.type === 'stage.snapshot.updated') {
          latestSnapshot = object(envelope.payload)?.snapshot ?? envelope.payload;
          snapshotCount++;
          snapshots.push(latestSnapshot);
          if (snapshots.length > 200) snapshots.shift();
          for (const waiter of waiters) {
            if (snapshotCount > waiter.afterIndex && waiter.predicate(latestSnapshot)) {
              clearTimeout(waiter.timer); waiters.delete(waiter); waiter.resolve(latestSnapshot);
            }
          }
        }
        return;
      }
      if (envelope.kind === 'response' || envelope.kind === 'error') {
        const request = pending.get(envelope.requestId);
        if (!request) return;
        pending.delete(envelope.requestId); clearTimeout(request.timer);
        if (envelope.kind === 'error') request.reject(new PreviewProtocolError(envelope.error.code, envelope.error.message ?? 'Preview command failed'));
        else request.resolve(envelope.payload);
      }
    });
    ws.on('close', () => {
      if (currentSocket === ws) currentSocket = undefined;
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new PreviewProtocolError('PREVIEW_DISCONNECTED', 'Preview WebSocket disconnected')); }
      pending.clear();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Preview loopback server did not bind');
  port = address.port;

  async function send(type: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    const ws = currentSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new PreviewProtocolError('PREVIEW_DISCONNECTED', 'Preview page is not connected');
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(new PreviewProtocolError('PREVIEW_TIMEOUT', 'Preview command timed out')); }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      ws.send(JSON.stringify(requestEnvelope(type, requestId, payload)), (error) => {
        if (error) { clearTimeout(timer); pending.delete(requestId); reject(new PreviewProtocolError('PREVIEW_DISCONNECTED', 'Preview command could not be sent')); }
      });
    });
  }
  function waitForSnapshot(predicate: (snapshot: unknown) => boolean, timeoutMs: number, afterIndex = 0): Promise<unknown> {
    const firstStoredSequence = snapshotCount - snapshots.length + 1;
    for (let index = Math.max(0, afterIndex - firstStoredSequence + 1); index < snapshots.length; index++) {
      if (predicate(snapshots[index])) return Promise.resolve(snapshots[index]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, afterIndex, resolve, reject,
        timer: setTimeout(() => { waiters.delete(waiter); reject(new PreviewProtocolError('SNAPSHOT_TIMEOUT', 'Stage snapshot did not reach the target')); }, timeoutMs) };
      waiters.add(waiter);
    });
  }
  async function close(): Promise<void> {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new PreviewProtocolError('PREVIEW_DISCONNECTED', 'Preview server closed')); }
    pending.clear();
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(new PreviewProtocolError('PREVIEW_DISCONNECTED', 'Preview server closed')); }
    waiters.clear();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return { port, url: `http://127.0.0.1:${port}`,
    readyPromise, get latestSnapshot() { return latestSnapshot; }, get snapshots() { return snapshots; }, get snapshotCount() { return snapshotCount; },
    get fastPreviewTimedOut() { return fastPreviewTimedOut; },
    waitForReady(timeoutMs) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new PreviewProtocolError('READY_TIMEOUT', 'Preview page was not ready')), timeoutMs);
        readyPromise.then(() => { clearTimeout(timer); resolve(); });
      });
    },
    waitForSnapshot, sendCommand: send, sendQuery: send, close };
}
