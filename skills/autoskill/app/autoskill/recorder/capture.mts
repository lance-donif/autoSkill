// Observe the recorder's existing CDP connection without issuing application requests.
import { textOrEmpty } from '../core/text.mts';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { restoreLoopbackAliasText } from '../browser-config.mts';
import { sleepMs } from '../core/async.mts';
import * as dataRefs from '../data-refs.mts';
import { childEnv } from '../paths.mts';
import * as runtimeIdentity from '../runtime-identity.mts';
import * as agent from './agent.mts';
import * as traffic from './traffic.mts';

type JsonRecord = Record<string, unknown>;

interface HeaderItem {
  name: string;
  value: string;
}

interface CaptureHandle {
  folder: string;
  pid: number;
  token: string;
  source: string;
  owner: unknown;
}

interface ChildEntry {
  child: ChildProcess;
  token: string;
}

interface ResponseContent {
  mimeType?: string;
  text?: string;
  size?: number;
  truncated?: boolean;
  original_size?: number;
  omitted_binary?: boolean;
  sha256?: string;
}

interface WebSocketDetails {
  frames: JsonRecord[];
  frames_truncated?: boolean;
  handshake_request?: unknown;
  handshake_response?: unknown;
  closed?: unknown;
  errors?: unknown[];
}

interface CapturedEntry {
  _capture_source: string;
  _resourceType: string;
  _initiator?: unknown;
  _cdp: {
    session_id: string;
    request_id: string;
    hop: number;
    target_id?: string;
  };
  startedDateTime: string;
  request: {
    method: string;
    url: string;
    headers: HeaderItem[];
    cookies?: unknown[];
    postData?: { mimeType: string; text: string };
    postDataEntries?: unknown;
  };
  response: {
    status?: number;
    statusText?: string;
    content?: ResponseContent;
    headers?: HeaderItem[];
  };
  _loading_state: string;
  _loading_error?: string;
  _body_complete: boolean;
  _body_source?: string;
  _has_post_data?: boolean;
  _request_body_complete?: boolean | null;
  _request_body_note?: string;
  _request_headers_source?: string;
  _capture_reply_ids?: number[];
  _capture_errors?: Array<{ method: string; error: string }>;
  _websocket?: WebSocketDetails;
  [key: string]: unknown;
}

interface BodyRecord {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
  originalSize?: number;
}

interface CdpTargetInfo {
  targetId?: string;
  type?: string;
  [key: string]: unknown;
}

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: JsonRecord;
  result?: JsonRecord;
  error?: { message?: string };
}

interface WebSocketLike {
  readyState: number;
  send: (data: string) => void;
  close: () => void;
  addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void;
}

interface WebSocketCtor {
  new (url: string): WebSocketLike;
  OPEN: number;
}

function getWebSocketCtor(): WebSocketCtor {
  return (globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket;
}

const THIS_FILE = fileURLToPath(import.meta.url);
const children = new Map<number, ChildEntry>();
const MAX_TOTAL_BUFFER_SIZE = 16 * 1024 * 1024;
const MAX_RESOURCE_BUFFER_SIZE = 2 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const MAX_WEBSOCKET_FRAMES = 200;

export function reapChildren(): void {
  for (const [pid, entry] of children.entries()) {
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      children.delete(pid);
    }
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  const temp = `${file}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), 'utf-8');
    renameSync(temp, file);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

function unavailable(folder: string, error: string): JsonRecord {
  const events = join(folder, 'events.jsonl');
  return {
    source: 'cdp_network',
    available: false,
    entries: [],
    error,
    evidence_folder: dataRefs.store(folder),
    ...(existsSync(events) ? { original_events_path: events } : {}),
  };
}

export async function start(session: string, folder: string): Promise<CaptureHandle> {
  reapChildren();
  const cdpReply = (agent.call(session, ['get', 'cdp-url']) ?? {}) as { cdpUrl?: string };
  const endpoint = cdpReply.cdpUrl;
  if (!endpoint) {
    throw new Error('浏览器未提供 CDP 地址，无法保存真实网络证据');
  }
  const dir = join(String(folder), `network-${randomUUID().replaceAll('-', '')}`);
  mkdirSync(dir, { recursive: true });
  const token = randomUUID().replaceAll('-', '');
  const logFd = openSync(join(dir, 'observer.log'), 'w');
  let child: ChildProcess;
  const spawnState: { error: Error | null } = { error: null };
  try {
    child = spawn(
      process.execPath,
      [THIS_FILE, '--endpoint', endpoint, '--folder', dir, '--token', token],
      {
        env: childEnv(),
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      },
    );
    child.on('error', (err) => { spawnState.error = err; });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  if (child.pid === undefined) {
    const detail = spawnState.error ? spawnState.error.message : '未获取 PID';
    throw new Error(`网络证据观察器未能启动（${detail}）；诊断保存在 ${join(dir, 'observer.log')}`);
  }
  const pid = child.pid;
  const handle: CaptureHandle = {
    folder: dataRefs.store(dir),
    pid,
    token,
    source: 'cdp_network',
    owner: runtimeIdentity.current(pid),
  };
  children.set(pid, { child, token });

  const deadline = performance.now() + 12000;
  while (performance.now() < deadline) {
    const readyFile = join(dir, 'ready.json');
    if (existsSync(readyFile)) {
      try {
        const ready = JSON.parse(readFileSync(readyFile, 'utf-8')) as { token?: string; ready?: boolean };
        if (ready?.token === token && ready?.ready === true) {
          return handle;
        }
      } catch {
        // Wait for complete ready write.
      }
    }
    if (spawnState.error) {
      children.delete(pid);
      throw new Error(`网络证据观察器未能启动（${spawnState.error.message}）；诊断保存在 ${join(dir, 'observer.log')}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      children.delete(pid);
      throw new Error(`网络证据观察器未能启动；诊断保存在 ${join(dir, 'observer.log')}`);
    }
    await sleepMs(50);
  }

  writeJsonAtomic(join(dir, 'control.json'), { token, stop: true });
  await stop(handle);
  throw new Error('网络证据观察器启动超时；未开始操作目标页面');
}

async function terminateObserver(handle: CaptureHandle, folder: string): Promise<void> {
  if (!runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1])) return;
  const childEntry = children.get(handle.pid);
  const localChild = Boolean(childEntry && childEntry.token === handle.token);
  let ready: JsonRecord = {};
  try {
    ready = JSON.parse(readFileSync(join(folder, 'ready.json'), 'utf-8')) as JsonRecord;
  } catch {
    ready = {};
  }
  if ((ready && Object.keys(ready).length && ready.token !== handle.token) || (!localChild && !Object.keys(ready).length)) {
    throw new Error('网络观察器身份不匹配；未发送进程信号，原始证据保留');
  }
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    if (!runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1])) break;
    try {
      process.kill(handle.pid, sig);
    } catch {
      // Process may already have exited.
    }
    const deadline = performance.now() + 2000;
    while (runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1]) && performance.now() < deadline) {
      await sleepMs(50);
    }
  }
  if (runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1])) {
    throw new Error('本次网络观察器尚未退出，原始证据已保留；可重试结束录制');
  }
  if (localChild) {
    children.delete(handle.pid);
  }
}

export async function stop(handle: CaptureHandle | null | undefined): Promise<JsonRecord> {
  if (!handle) {
    return { source: 'cdp_network', entries: [], available: false };
  }
  const folder = dataRefs.resolve(handle.folder);
  let active = runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1]);
  if (active) {
    writeJsonAtomic(join(folder, 'control.json'), { token: handle.token, stop: true });
  }
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    const file = join(folder, 'capture.json');
    if (existsSync(file)) {
      let result: JsonRecord;
      try {
        result = JSON.parse(readFileSync(file, 'utf-8')) as JsonRecord;
      } catch {
        return unavailable(folder, '网络证据收据无法读取，原始事件保留；未将缺失证据作为成功');
      }
      const token = result.token;
      Reflect.deleteProperty(result, 'token');
      if (token !== handle.token) {
        throw new Error('网络证据不属于当前录制会话');
      }
      const childEntry = children.get(handle.pid);
      if (childEntry && childEntry.token === handle.token && runtimeIdentity.isLocal(handle.owner as Parameters<typeof runtimeIdentity.isLocal>[0])) {
        children.delete(handle.pid);
      }
      if (!active) result.runtime_state = 'detached';
      return result;
    }
    active = runtimeIdentity.owns(handle.pid, handle.owner as Parameters<typeof runtimeIdentity.owns>[1]);
    if (!active) {
      return unavailable(folder, '原网络观察器不属于当前运行位置或已经退出；未控制任何进程，原始证据保留');
    }
    await sleepMs(50);
  }
  await terminateObserver(handle, folder);
  return unavailable(folder, '网络证据尚未写完，已停止本次观察器；未使用未完成的网络收据，原始事件保留');
}

export function discard(handle: CaptureHandle | null | undefined, owner: string): void {
  if (!handle) return;
  if (!runtimeIdentity.isLocal(handle.owner as Parameters<typeof runtimeIdentity.isLocal>[0])) return;
  const folder = resolve(dataRefs.resolve(handle.folder));
  const leaf = folder.split(/[\\/]/).pop() ?? '';
  if (dirname(folder) !== resolve(String(owner)) || !leaf.startsWith('network-')) {
    throw new Error('网络证据目录不属于当前录制');
  }
  const file = join(folder, 'capture.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf-8')) as { token?: string; available?: boolean; error?: string };
    if (saved.token === handle.token && saved.available && !saved.error) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

function formatHeaders(values: unknown): HeaderItem[] {
  return Object.entries((values as JsonRecord | null | undefined) ?? {}).map(([name, value]) => ({ name, value: String(value) }));
}

function findHeader(hdrs: HeaderItem[] | undefined, name: string): string {
  const lower = name.toLowerCase();
  const match = (hdrs ?? []).find((item) => String(item.name ?? '').toLowerCase() === lower);
  return match ? match.value : '';
}

export class Observer {
  endpoint: string;
  folder: string;
  token: string;
  sequence: number;
  pending: Map<number, [string, string | null, CapturedEntry | null]>;
  targets: Map<string, CdpTargetInfo>;
  requests: Map<string, CapturedEntry[]>;
  extras: Map<string, JsonRecord[]>;
  responseExtras: Map<string, JsonRecord[]>;
  entries: CapturedEntry[];
  bodies: Map<CapturedEntry, BodyRecord>;
  totalBodyBytes: number;
  eventsPath: string;
  ready: boolean;
  ws: WebSocketLike | null;

  constructor(endpoint: string, folder: string, token: string, { connect = true } = {}) {
    this.endpoint = endpoint;
    this.folder = String(folder);
    this.token = token;
    this.sequence = 0;
    this.pending = new Map();
    this.targets = new Map();
    this.requests = new Map();
    this.extras = new Map();
    this.responseExtras = new Map();
    this.entries = [];
    this.bodies = new Map();
    this.totalBodyBytes = 0;
    this.eventsPath = join(this.folder, 'events.jsonl');
    this.ready = false;
    this.ws = null;
    if (connect && endpoint) {
      const Ws = getWebSocketCtor();
      this.ws = new Ws(endpoint);
    }
  }

  send(method: string, params: JsonRecord, session: string | null = null, entry: CapturedEntry | null = null): void {
    this.sequence += 1;
    const message: JsonRecord = { id: this.sequence, method, params };
    if (session) message.sessionId = session;
    this.pending.set(this.sequence, [method, session, entry]);
    if (entry !== null) {
      if (!entry._capture_reply_ids) entry._capture_reply_ids = [];
      entry._capture_reply_ids.push(this.sequence);
    }
    const Ws = getWebSocketCtor();
    if (this.ws && this.ws.readyState === Ws.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  log(message: unknown): void {
    appendFileSync(this.eventsPath, `${JSON.stringify(message)}\n`, 'utf-8');
  }

  _autoAttach(session: string | null = null): void {
    this.send(
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [
          ...['browser', 'tab', 'browser_ui'].map((type) => ({ type, exclude: true })),
          {},
        ],
      },
      session,
    );
  }

  _attached(params: JsonRecord): void {
    const session = textOrEmpty(params.sessionId);
    const target = (params.targetInfo ?? {}) as CdpTargetInfo;
    this.targets.set(session, target);
    this.send(
      'Network.enable',
      { maxTotalBufferSize: MAX_TOTAL_BUFFER_SIZE, maxResourceBufferSize: MAX_RESOURCE_BUFFER_SIZE },
      session,
    );
    this._autoAttach(session);
    this.send('Runtime.runIfWaitingForDebugger', {}, session);
  }

  _request(session: string, params: JsonRecord): void {
    const requestId = textOrEmpty(params.requestId);
    const key = `${session}\0${requestId}`;
    let hops = this.requests.get(key);
    if (!hops) {
      hops = [];
      this.requests.set(key, hops);
    }
    const lastHop = hops.at(-1);
    if (lastHop && params.redirectResponse) {
      this._setResponse(lastHop, params.redirectResponse as JsonRecord);
      lastHop._loading_state = 'redirected';
    }
    const request = (params.request ?? {}) as JsonRecord;
    const hdrs = formatHeaders(request.headers ?? {});
    const wallTime = typeof params.wallTime === 'number' ? params.wallTime : 0;
    const wallMs = wallTime ? wallTime * 1000 : Date.now();
    const entry: CapturedEntry = {
      _capture_source: 'cdp_network',
      _resourceType: textOrEmpty(params.type).toLowerCase(),
      _initiator: structuredClone(params.initiator ?? {}),
      _cdp: {
        session_id: session,
        request_id: requestId,
        hop: hops.length,
        target_id: this.targets.get(session)?.targetId,
      },
      startedDateTime: new Date(wallMs).toISOString(),
      request: { method: textOrEmpty(request.method), url: textOrEmpty(request.url), headers: hdrs },
      response: {},
      _loading_state: 'pending',
      _body_complete: false,
    };
    if (Object.hasOwn(request, 'postData')) {
      entry.request.postData = { mimeType: findHeader(hdrs, 'content-type'), text: textOrEmpty(request.postData) };
    }
    if (Object.hasOwn(request, 'postDataEntries')) {
      entry.request.postDataEntries = structuredClone(request.postDataEntries);
    }
    if (request.hasPostData) {
      entry._has_post_data = true;
      entry._request_body_complete = null;
    }
    hops.push(entry);
    this.entries.push(entry);
    this._assignExtras(key);
    if (request.hasPostData) {
      this.send('Network.getRequestPostData', { requestId }, session, entry);
    }
  }

  _assignExtras(key: string): void {
    const hops = this.requests.get(key) ?? [];
    const extrasList = this.extras.get(key) ?? [];
    for (let i = 0; i < Math.min(hops.length, extrasList.length); i += 1) {
      const entry = hops[i];
      const extra = extrasList[i];
      if (!entry || !extra) continue;
      entry.request.headers = formatHeaders(extra.headers ?? {});
      const cookies = Array.isArray(extra.associatedCookies) ? extra.associatedCookies : [];
      entry.request.cookies = cookies
        .filter((item) => {
          const rec = item as { blockedReasons?: unknown[] } | null;
          return !(rec?.blockedReasons?.length);
        })
        .map((item) => (item as { cookie?: unknown }).cookie);
      entry._request_headers_source = 'requestWillBeSentExtraInfo';
    }
    const respExtrasList = this.responseExtras.get(key) ?? [];
    for (let i = 0; i < Math.min(hops.length, respExtrasList.length); i += 1) {
      const entry = hops[i];
      const respExtra = respExtrasList[i];
      if (!entry || !respExtra) continue;
      entry.response.headers = formatHeaders(respExtra.headers ?? {});
    }
  }

  _setResponse(entry: CapturedEntry, response: JsonRecord): void {
    entry.response.status = typeof response.status === 'number' ? response.status : undefined;
    entry.response.statusText = textOrEmpty(response.statusText);
    entry.response.content = { mimeType: textOrEmpty(response.mimeType) };
    if (!entry.response.headers) {
      entry.response.headers = formatHeaders(response.headers ?? {});
    }
  }

  _response(session: string, params: JsonRecord): void {
    const requestId = textOrEmpty(params.requestId);
    const key = `${session}\0${requestId}`;
    const hops = this.requests.get(key);
    const entry = hops?.at(-1);
    if (!entry) return;
    const response = (params.response ?? {}) as JsonRecord;
    this._setResponse(entry, response);
    if (textOrEmpty(response.mimeType).includes('text/event-stream')) {
      this.send('Network.streamResourceContent', { requestId }, session, entry);
    }
  }

  _data(entry: CapturedEntry | undefined, encoded: string, { buffered = false } = {}): void {
    if (entry && encoded && entry._body_source !== 'getResponseBody') {
      const decoded = Buffer.from(encoded, 'base64');
      let record = this.bodies.get(entry);
      if (!record) {
        record = { chunks: [], bytes: 0, truncated: false };
        this.bodies.set(entry, record);
      }
      const remainingResource = MAX_RESOURCE_BUFFER_SIZE - record.bytes;
      const remainingTotal = MAX_TOTAL_BUFFER_SIZE - this.totalBodyBytes;
      const allowed = Math.max(0, Math.min(remainingResource, remainingTotal));
      if (allowed > 0) {
        const slice = decoded.length > allowed ? decoded.subarray(0, allowed) : decoded;
        if (buffered) {
          record.chunks.unshift(slice);
        } else {
          record.chunks.push(slice);
        }
        record.bytes += slice.length;
        this.totalBodyBytes += slice.length;
        if (decoded.length > allowed) record.truncated = true;
      } else {
        record.truncated = true;
      }
      entry._body_source = 'streamResourceContent';
    }
  }

  _finished(session: string, params: JsonRecord, failed: boolean): void {
    const requestId = textOrEmpty(params.requestId);
    const hops = this.requests.get(`${session}\0${requestId}`);
    const entry = hops?.at(-1);
    if (!entry) return;
    entry._loading_state = failed ? 'failed' : 'finished';
    if (failed) entry._loading_error = String(params.errorText ?? 'loadingFailed');
    if (['business', 'authentication'].includes(traffic.category(entry as unknown as traffic.TrafficEntry)) && entry._resourceType !== 'websocket') {
      this.send('Network.getResponseBody', { requestId }, session, entry);
    }
  }

  _websocket(session: string, method: string, params: JsonRecord): void {
    const requestId = textOrEmpty(params.requestId);
    const key = `${session}\0${requestId}`;
    let hops = this.requests.get(key);
    if (!hops) {
      hops = [];
      this.requests.set(key, hops);
    }
    if (!hops.length) {
      const entry: CapturedEntry = {
        _capture_source: 'cdp_network',
        _resourceType: 'websocket',
        _cdp: {
          session_id: session,
          request_id: requestId,
          hop: 0,
          target_id: this.targets.get(session)?.targetId,
        },
        startedDateTime: new Date().toISOString(),
        request: { method: 'GET', url: textOrEmpty(params.url), headers: [] },
        response: {},
        _loading_state: 'pending',
        _body_complete: false,
        _websocket: { frames: [] },
      };
      hops.push(entry);
      this.entries.push(entry);
    }
    const entry = hops.at(-1);
    if (!entry) return;
    if (!entry._websocket) entry._websocket = { frames: [] };
    const details = entry._websocket;
    if (method === 'Network.webSocketCreated') {
      entry.request.url = textOrEmpty(params.url);
      entry._initiator = structuredClone(params.initiator ?? {});
    } else if (method === 'Network.webSocketWillSendHandshakeRequest') {
      const req = params.request as JsonRecord | undefined;
      entry.request.headers = formatHeaders(req?.headers ?? {});
      details.handshake_request = structuredClone(params);
      if (typeof params.wallTime === 'number' && params.wallTime) {
        entry.startedDateTime = new Date(params.wallTime * 1000).toISOString();
      }
    } else if (method === 'Network.webSocketHandshakeResponseReceived') {
      this._setResponse(entry, (params.response ?? {}) as JsonRecord);
      details.handshake_response = structuredClone(params);
      entry._loading_state = 'open';
    } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      details.frames.push({
        direction: method.endsWith('Sent') ? 'sent' : 'received',
        ...(structuredClone(params) as JsonRecord),
      });
      if (details.frames.length > MAX_WEBSOCKET_FRAMES) {
        details.frames.splice(0, details.frames.length - MAX_WEBSOCKET_FRAMES);
        details.frames_truncated = true;
        entry._body_complete = false;
      }
    } else if (method === 'Network.webSocketClosed') {
      details.closed = structuredClone(params);
      entry._loading_state = 'closed';
      entry._body_complete = !details.frames_truncated;
    } else if (method === 'Network.webSocketFrameError') {
      if (!details.errors) details.errors = [];
      details.errors.push(structuredClone(params));
    }
  }

  _reply(message: CdpMessage): void {
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const [method, session, entry] = pending;
    const result = message.result ?? {};
    if (method === 'Network.enable'
      && !Object.hasOwn(message, 'error')
      && session !== null
      && this.targets.get(session)?.type === 'page'
      && !this.ready) {
      this.ready = true;
      writeJsonAtomic(join(this.folder, 'ready.json'), { token: this.token, ready: true });
    }
    if (entry === null) return;
    if (Object.hasOwn(message, 'error')) {
      if (!entry._capture_errors) entry._capture_errors = [];
      entry._capture_errors.push({ method, error: message.error?.message ?? '' });
    } else if (method === 'Network.getRequestPostData') {
      const observed = textOrEmpty(result.postData);
      const existing = entry.request.postData?.text ?? '';
      const contentType = findHeader(entry.request.headers, 'content-type');
      entry.request.postData = {
        mimeType: contentType,
        text: observed.length >= existing.length ? observed : existing,
      };
      const multipart = contentType.toLowerCase().includes('multipart/form-data');
      entry._request_body_complete = multipart || existing.length > observed.length ? null : true;
      if (multipart) {
        entry._request_body_note = 'CDP 请求正文可能省略文件字节；保留实际可用内容，不推断为完整上传文件';
      }
    } else if (method === 'Network.streamResourceContent') {
      this._data(entry, textOrEmpty(result.bufferedData), { buffered: true });
    } else if (method === 'Network.getResponseBody') {
      const rawBody = textOrEmpty(result.body);
      const body = result.base64Encoded
        ? Buffer.from(rawBody, 'base64')
        : Buffer.from(rawBody, 'utf-8');
      const prev = this.bodies.get(entry);
      if (prev) this.totalBodyBytes = Math.max(0, this.totalBodyBytes - prev.bytes);
      const remainingTotal = Math.max(0, MAX_TOTAL_BUFFER_SIZE - this.totalBodyBytes);
      const allowed = Math.min(MAX_RESOURCE_BUFFER_SIZE, remainingTotal);
      const truncated = body.length > allowed;
      const stored = truncated ? body.subarray(0, allowed) : body;
      this.bodies.set(entry, { chunks: [stored], bytes: stored.length, truncated, originalSize: body.length });
      this.totalBodyBytes += stored.length;
      entry._body_source = 'getResponseBody';
    }
  }

  receive(message: CdpMessage): void {
    this.log(message);
    if (Object.hasOwn(message, 'id')) {
      this._reply(message);
      return;
    }
    const method = message.method;
    const params = message.params ?? {};
    const session = message.sessionId ?? '';
    const key = `${session}\0${textOrEmpty(params.requestId)}`;
    if (method === 'Target.attachedToTarget') {
      this._attached(params);
    } else if (method === 'Network.requestWillBeSent') {
      this._request(session, params);
    } else if (method?.startsWith('Network.webSocket') && params.requestId) {
      this._websocket(session, method, params);
    } else if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
      const table = method === 'Network.requestWillBeSentExtraInfo' ? this.extras : this.responseExtras;
      let list = table.get(key);
      if (!list) {
        list = [];
        table.set(key, list);
      }
      list.push(params);
      this._assignExtras(key);
    } else if (method === 'Network.responseReceived') {
      this._response(session, params);
    } else if (method === 'Network.dataReceived' && this.requests.has(key)) {
      this._data(this.requests.get(key)?.at(-1), textOrEmpty(params.data));
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this._finished(session, params, method === 'Network.loadingFailed');
    }
  }

  finish(error = ''): JsonRecord {
    for (const entry of this.entries) {
      const record = this.bodies.get(entry);
      if (record !== undefined) {
        const body = record.chunks.length === 1 ? (record.chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(record.chunks);
        if (!entry.response.content) entry.response.content = {};
        const content = entry.response.content;
        const mime = (content.mimeType ?? '').toLowerCase();
        const textual = !mime || mime.startsWith('text/') || ['json', 'xml', 'javascript'].some((p) => mime.includes(p));
        let truncated = Boolean(record.truncated);
        const totalSize = record.originalSize ?? body.length;
        const omitBinary = (): void => {
          content.omitted_binary = true;
          content.size = totalSize;
          content.mimeType = content.mimeType ?? '';
          content.sha256 = createHash('sha256').update(body).digest('hex');
        };
        if (textual) {
          let decoded: string | null = null;
          try {
            const decoder = new TextDecoder('utf-8', { fatal: true });
            decoded = decoder.decode(body);
          } catch {
            decoded = null;
          }
          if (decoded !== null) {
            if (body.length > MAX_RESPONSE_BODY_BYTES || truncated) {
              content.text = new TextDecoder('utf-8', { fatal: false }).decode(body.subarray(0, MAX_RESPONSE_BODY_BYTES));
              content.truncated = true;
              content.original_size = totalSize;
              truncated = true;
            } else {
              content.text = decoded;
            }
          } else {
            omitBinary();
          }
        } else {
          omitBinary();
        }
        content.size = totalSize;
        if (truncated) {
          content.truncated = true;
          content.original_size = totalSize;
        }
        entry._body_complete = entry._loading_state === 'finished' && !truncated;
      }
    }
    const [selectedEntries, scope] = traffic.selected(this.entries as unknown as traffic.TrafficEntry[]);
    const filtered = join(this.folder, 'events.business.jsonl');
    let malformedLines = 0;
    if (existsSync(this.eventsPath)) {
      const [keys, replies] = traffic.eventKeys(selectedEntries);
      const lines = readFileSync(this.eventsPath, 'utf-8').split('\n').filter(Boolean);
      const kept: string[] = [];
      for (const line of lines) {
        let parsed: JsonRecord;
        try {
          parsed = JSON.parse(line) as JsonRecord;
        } catch {
          malformedLines += 1;
          continue;
        }
        if (traffic.selectedEvent(parsed, keys, replies)) {
          kept.push(`${line}\n`);
        }
      }
      const temp = `${filtered}.tmp`;
      writeFileSync(temp, kept.join(''), 'utf-8');
      renameSync(temp, filtered);
    }
    const parseWarnings = malformedLines > 0
      ? [`跳过 ${malformedLines} 行损坏的网络事件日志`]
      : [];
    if (malformedLines > 0) {
      process.stderr.write(`[autoskill capture] ${parseWarnings[0]}\n`);
    }
    return {
      token: this.token,
      source: 'cdp_network',
      available: this.ready,
      entries: selectedEntries,
      capture_scope: scope,
      error,
      ...(parseWarnings.length ? { parse_warnings: parseWarnings, malformed_event_lines: malformedLines } : {}),
      events_path: filtered,
      original_entries: this.entries,
      original_events_path: this.eventsPath,
    };
  }

  async run(): Promise<void> {
    let error = '';
    try {
      await new Promise<void>((resolveRun) => {
        let stopAt: number | null = null;
        let timer: ReturnType<typeof setInterval> | null = null;
        let finished = false;

        const done = (): void => {
          if (finished) return;
          finished = true;
          if (timer) clearInterval(timer);
          resolveRun();
        };

        this.ws?.addEventListener('open', () => {
          this._autoAttach();
        });
        this.ws?.addEventListener('message', (event) => {
          try {
            const payload = JSON.parse(restoreLoopbackAliasText(typeof event.data === 'string' ? event.data : String(event.data))) as CdpMessage;
            this.receive(payload);
          } catch {
            // Ignore malformed event payloads.
          }
        });
        this.ws?.addEventListener('close', () => {
          done();
        });
        this.ws?.addEventListener('error', () => {
          error = 'WebSocketError';
          done();
        });

        timer = setInterval(() => {
          const controlFile = join(this.folder, 'control.json');
          if (stopAt === null && existsSync(controlFile)) {
            try {
              const ctrl = JSON.parse(readFileSync(controlFile, 'utf-8')) as { token?: string };
              if (ctrl?.token === this.token) stopAt = performance.now() + 1000;
            } catch {
              // Ignore partial control file.
            }
          }
          if (stopAt !== null && performance.now() >= stopAt) {
            done();
          }
        }, 50);
      });
    } catch (problem: unknown) {
      error = (problem instanceof Error ? problem.name : 'Error') || 'Error';
    } finally {
      try {
        this.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      } catch {
        // Ignore detach errors.
      }
      try {
        const Ws = getWebSocketCtor();
        if (this.ws && this.ws.readyState === Ws.OPEN) {
          this.ws.close();
        }
      } catch {
        // Ignore close errors.
      }
      let result: JsonRecord;
      try {
        result = this.finish(error);
      } catch (problem: unknown) {
        const name = (problem instanceof Error ? problem.name : 'Error') || 'Error';
        result = { token: this.token, ...unavailable(this.folder, `网络证据整理未完成：${name}`) };
      }
      writeJsonAtomic(join(this.folder, 'capture.json'), result);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let endpoint = '';
  let folder = '';
  let token = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--endpoint') endpoint = args[++i] ?? '';
    else if (args[i] === '--folder') folder = args[++i] ?? '';
    else if (args[i] === '--token') token = args[++i] ?? '';
  }
  await new Observer(endpoint, folder, token).run();
}
