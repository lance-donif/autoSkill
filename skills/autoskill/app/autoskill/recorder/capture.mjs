// Observe the recorder's existing CDP connection without issuing application requests.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { restoreLoopbackAliasText } from '../browser-config.mjs';
import { sleepMs } from '../core/async.mjs';
import * as dataRefs from '../data-refs.mjs';
import { childEnv } from '../paths.mjs';
import * as runtimeIdentity from '../runtime-identity.mjs';
import * as agent from './agent.mjs';
import * as traffic from './traffic.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const children = new Map();
const MAX_TOTAL_BUFFER_SIZE = 16 * 1024 * 1024;
const MAX_RESOURCE_BUFFER_SIZE = 2 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const MAX_WEBSOCKET_FRAMES = 200;

export function reapChildren() {
  for (const [pid, entry] of children.entries()) {
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      children.delete(pid);
    }
  }
}

function writeJsonAtomic(file, value) {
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

function unavailable(folder, error) {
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

export async function start(session, folder) {
  reapChildren();
  const cdpReply = agent.call(session, ['get', 'cdp-url']) ?? {};
  const endpoint = cdpReply.cdpUrl;
  if (!endpoint) {
    throw new Error('浏览器未提供 CDP 地址，无法保存真实网络证据');
  }
  const dir = join(String(folder), `network-${randomUUID().replaceAll('-', '')}`);
  mkdirSync(dir, { recursive: true });
  const token = randomUUID().replaceAll('-', '');
  const logFd = openSync(join(dir, 'observer.log'), 'w');
  let child;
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
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const handle = {
    folder: dataRefs.store(dir),
    pid: child.pid,
    token,
    source: 'cdp_network',
    owner: runtimeIdentity.current(child.pid),
  };
  children.set(child.pid, { child, token });

  const deadline = performance.now() + 12000;
  while (performance.now() < deadline) {
    const readyFile = join(dir, 'ready.json');
    if (existsSync(readyFile)) {
      try {
        const ready = JSON.parse(readFileSync(readyFile, 'utf-8'));
        if (ready?.token === token && ready?.ready === true) {
          return handle;
        }
      } catch {
        // Wait for complete ready write.
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      children.delete(child.pid);
      throw new Error(`网络证据观察器未能启动；诊断保存在 ${join(dir, 'observer.log')}`);
    }
    await sleepMs(50);
  }

  writeJsonAtomic(join(dir, 'control.json'), { token, stop: true });
  await stop(handle);
  throw new Error('网络证据观察器启动超时；未开始操作目标页面');
}

async function terminateObserver(handle, folder) {
  if (!runtimeIdentity.owns(handle.pid, handle.owner)) return;
  const childEntry = children.get(handle.pid);
  const localChild = Boolean(childEntry && childEntry.token === handle.token);
  let ready = {};
  try {
    ready = JSON.parse(readFileSync(join(folder, 'ready.json'), 'utf-8'));
  } catch {
    ready = {};
  }
  if ((ready && Object.keys(ready).length && ready.token !== handle.token) || (!localChild && !Object.keys(ready).length)) {
    throw new Error('网络观察器身份不匹配；未发送进程信号，原始证据保留');
  }
  for (const sig of ['SIGTERM', 'SIGKILL']) {
    if (!runtimeIdentity.owns(handle.pid, handle.owner)) break;
    try {
      process.kill(handle.pid, sig);
    } catch {
      // Process may already have exited.
    }
    const deadline = performance.now() + 2000;
    while (runtimeIdentity.owns(handle.pid, handle.owner) && performance.now() < deadline) {
      await sleepMs(50);
    }
  }
  if (runtimeIdentity.owns(handle.pid, handle.owner)) {
    throw new Error('本次网络观察器尚未退出，原始证据已保留；可重试结束录制');
  }
  if (localChild) {
    children.delete(handle.pid);
  }
}

export async function stop(handle) {
  if (!handle) {
    return { source: 'cdp_network', entries: [], available: false };
  }
  const folder = dataRefs.resolve(handle.folder);
  let active = runtimeIdentity.owns(handle.pid, handle.owner);
  if (active) {
    writeJsonAtomic(join(folder, 'control.json'), { token: handle.token, stop: true });
  }
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    const file = join(folder, 'capture.json');
    if (existsSync(file)) {
      let result;
      try {
        result = JSON.parse(readFileSync(file, 'utf-8'));
      } catch {
        return unavailable(folder, '网络证据收据无法读取，原始事件保留；未将缺失证据作为成功');
      }
      const token = result.token;
      Reflect.deleteProperty(result, 'token');
      if (token !== handle.token) {
        throw new Error('网络证据不属于当前录制会话');
      }
      const childEntry = children.get(handle.pid);
      if (childEntry && childEntry.token === handle.token && runtimeIdentity.isLocal(handle.owner)) {
        children.delete(handle.pid);
      }
      if (!active) result.runtime_state = 'detached';
      return result;
    }
    active = runtimeIdentity.owns(handle.pid, handle.owner);
    if (!active) {
      return unavailable(folder, '原网络观察器不属于当前运行位置或已经退出；未控制任何进程，原始证据保留');
    }
    await sleepMs(50);
  }
  await terminateObserver(handle, folder);
  return unavailable(folder, '网络证据尚未写完，已停止本次观察器；未使用未完成的网络收据，原始事件已保留');
}

export function discard(handle, owner) {
  if (!handle) return;
  if (!runtimeIdentity.isLocal(handle.owner)) return;
  const folder = resolve(dataRefs.resolve(handle.folder));
  if (dirname(folder) !== resolve(String(owner)) || !folder.split(/[\\/]/).pop().startsWith('network-')) {
    throw new Error('网络证据目录不属于当前录制');
  }
  const file = join(folder, 'capture.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf-8'));
    if (saved.token === handle.token && saved.available && !saved.error) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

function formatHeaders(values) {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value: String(value) }));
}

function findHeader(hdrs, name) {
  const lower = name.toLowerCase();
  const match = (hdrs ?? []).find((item) => String(item.name ?? '').toLowerCase() === lower);
  return match ? match.value : '';
}

export class Observer {
  constructor(endpoint, folder, token, { connect = true } = {}) {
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
      this.ws = new globalThis.WebSocket(endpoint);
    }
  }

  send(method, params, session = null, entry = null) {
    this.sequence += 1;
    const message = { id: this.sequence, method, params };
    if (session) message.sessionId = session;
    this.pending.set(this.sequence, [method, session, entry]);
    if (entry !== null) {
      if (!entry._capture_reply_ids) entry._capture_reply_ids = [];
      entry._capture_reply_ids.push(this.sequence);
    }
    if (this.ws && this.ws.readyState === globalThis.WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  log(message) {
    appendFileSync(this.eventsPath, `${JSON.stringify(message)}\n`, 'utf-8');
  }

  _autoAttach(session = null) {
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

  _attached(params) {
    const session = params.sessionId;
    const target = params.targetInfo;
    this.targets.set(session, target);
    this.send(
      'Network.enable',
      { maxTotalBufferSize: MAX_TOTAL_BUFFER_SIZE, maxResourceBufferSize: MAX_RESOURCE_BUFFER_SIZE },
      session,
    );
    this._autoAttach(session);
    this.send('Runtime.runIfWaitingForDebugger', {}, session);
  }

  _request(session, params) {
    const key = `${session}\0${params.requestId}`;
    if (!this.requests.has(key)) this.requests.set(key, []);
    const hops = this.requests.get(key);
    if (hops.length && params.redirectResponse) {
      this._setResponse(hops.at(-1), params.redirectResponse);
      hops.at(-1)._loading_state = 'redirected';
    }
    const request = params.request;
    const hdrs = formatHeaders(request.headers ?? {});
    const wallMs = params.wallTime ? params.wallTime * 1000 : Date.now();
    const entry = {
      _capture_source: 'cdp_network',
      _resourceType: String(params.type ?? '').toLowerCase(),
      _initiator: structuredClone(params.initiator ?? {}),
      _cdp: {
        session_id: session,
        request_id: params.requestId,
        hop: hops.length,
        target_id: this.targets.get(session)?.targetId,
      },
      startedDateTime: new Date(wallMs).toISOString(),
      request: { method: request.method, url: request.url, headers: hdrs },
      response: {},
      _loading_state: 'pending',
      _body_complete: false,
    };
    if (Object.hasOwn(request, 'postData')) {
      entry.request.postData = { mimeType: findHeader(hdrs, 'content-type'), text: request.postData };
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
      this.send('Network.getRequestPostData', { requestId: params.requestId }, session, entry);
    }
  }

  _assignExtras(key) {
    const hops = this.requests.get(key) ?? [];
    const extrasList = this.extras.get(key) ?? [];
    for (let i = 0; i < Math.min(hops.length, extrasList.length); i += 1) {
      const entry = hops[i];
      const extra = extrasList[i];
      entry.request.headers = formatHeaders(extra.headers ?? {});
      entry.request.cookies = (extra.associatedCookies ?? [])
        .filter((item) => !(item.blockedReasons?.length))
        .map((item) => item.cookie);
      entry._request_headers_source = 'requestWillBeSentExtraInfo';
    }
    const respExtrasList = this.responseExtras.get(key) ?? [];
    for (let i = 0; i < Math.min(hops.length, respExtrasList.length); i += 1) {
      hops[i].response.headers = formatHeaders(respExtrasList[i].headers ?? {});
    }
  }

  _setResponse(entry, response) {
    entry.response.status = response.status;
    entry.response.statusText = response.statusText ?? '';
    entry.response.content = { mimeType: response.mimeType ?? '' };
    if (!entry.response.headers) {
      entry.response.headers = formatHeaders(response.headers ?? {});
    }
  }

  _response(session, params) {
    const key = `${session}\0${params.requestId}`;
    const hops = this.requests.get(key);
    if (!hops?.length) return;
    const entry = hops.at(-1);
    this._setResponse(entry, params.response);
    if ((params.response.mimeType ?? '').includes('text/event-stream')) {
      this.send('Network.streamResourceContent', { requestId: params.requestId }, session, entry);
    }
  }

  _data(entry, encoded, { buffered = false } = {}) {
    if (encoded && entry._body_source !== 'getResponseBody') {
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

  _finished(session, params, failed) {
    const hops = this.requests.get(`${session}\0${params.requestId}`);
    if (!hops?.length) return;
    const entry = hops.at(-1);
    entry._loading_state = failed ? 'failed' : 'finished';
    if (failed) entry._loading_error = params.errorText ?? 'loadingFailed';
    if (['business', 'authentication'].includes(traffic.category(entry)) && entry._resourceType !== 'websocket') {
      this.send('Network.getResponseBody', { requestId: params.requestId }, session, entry);
    }
  }

  _websocket(session, method, params) {
    const key = `${session}\0${params.requestId}`;
    if (!this.requests.has(key)) this.requests.set(key, []);
    const hops = this.requests.get(key);
    if (!hops.length) {
      const entry = {
        _capture_source: 'cdp_network',
        _resourceType: 'websocket',
        _cdp: {
          session_id: session,
          request_id: params.requestId,
          hop: 0,
          target_id: this.targets.get(session)?.targetId,
        },
        startedDateTime: new Date().toISOString(),
        request: { method: 'GET', url: params.url ?? '', headers: [] },
        response: {},
        _loading_state: 'pending',
        _body_complete: false,
        _websocket: { frames: [] },
      };
      hops.push(entry);
      this.entries.push(entry);
    }
    const entry = hops.at(-1);
    if (!entry._websocket) entry._websocket = { frames: [] };
    const details = entry._websocket;
    if (method === 'Network.webSocketCreated') {
      entry.request.url = params.url;
      entry._initiator = structuredClone(params.initiator ?? {});
    } else if (method === 'Network.webSocketWillSendHandshakeRequest') {
      entry.request.headers = formatHeaders(params.request?.headers ?? {});
      details.handshake_request = structuredClone(params);
      if (params.wallTime) entry.startedDateTime = new Date(params.wallTime * 1000).toISOString();
    } else if (method === 'Network.webSocketHandshakeResponseReceived') {
      this._setResponse(entry, params.response);
      details.handshake_response = structuredClone(params);
      entry._loading_state = 'open';
    } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      details.frames.push({
        direction: method.endsWith('Sent') ? 'sent' : 'received',
        ...structuredClone(params),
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

  _reply(message) {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const [method, session, entry] = pending;
    const result = message.result ?? {};
    if (method === 'Network.enable'
      && !Object.hasOwn(message, 'error')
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
      const observed = result.postData ?? '';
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
      this._data(entry, result.bufferedData ?? '', { buffered: true });
    } else if (method === 'Network.getResponseBody') {
      const body = result.base64Encoded
        ? Buffer.from(result.body, 'base64')
        : Buffer.from(result.body ?? '', 'utf-8');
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

  receive(message) {
    this.log(message);
    if (Object.hasOwn(message, 'id')) {
      this._reply(message);
      return;
    }
    const method = message.method;
    const params = message.params ?? {};
    const session = message.sessionId ?? '';
    const key = `${session}\0${params.requestId}`;
    if (method === 'Target.attachedToTarget') {
      this._attached(params);
    } else if (method === 'Network.requestWillBeSent') {
      this._request(session, params);
    } else if (method?.startsWith('Network.webSocket') && params.requestId) {
      this._websocket(session, method, params);
    } else if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
      const table = method === 'Network.requestWillBeSentExtraInfo' ? this.extras : this.responseExtras;
      if (!table.has(key)) table.set(key, []);
      table.get(key).push(params);
      this._assignExtras(key);
    } else if (method === 'Network.responseReceived') {
      this._response(session, params);
    } else if (method === 'Network.dataReceived' && this.requests.has(key)) {
      this._data(this.requests.get(key).at(-1), params.data ?? '');
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this._finished(session, params, method === 'Network.loadingFailed');
    }
  }

  finish(error = '') {
    for (const entry of this.entries) {
      const record = this.bodies.get(entry);
      if (record !== undefined) {
        const body = record.chunks.length === 1 ? record.chunks[0] : Buffer.concat(record.chunks);
        if (!entry.response.content) entry.response.content = {};
        const content = entry.response.content;
        const mime = (content.mimeType ?? '').toLowerCase();
        const textual = !mime || mime.startsWith('text/') || ['json', 'xml', 'javascript'].some((p) => mime.includes(p));
        let truncated = Boolean(record.truncated);
        const totalSize = record.originalSize ?? body.length;
        const omitBinary = () => {
          content.omitted_binary = true;
          content.size = totalSize;
          content.mimeType = content.mimeType ?? '';
          content.sha256 = createHash('sha256').update(body).digest('hex');
        };
        if (textual) {
          let decoded = null;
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
    const [selectedEntries, scope] = traffic.selected(this.entries);
    const filtered = join(this.folder, 'events.business.jsonl');
    if (existsSync(this.eventsPath)) {
      const [keys, replies] = traffic.eventKeys(selectedEntries);
      const lines = readFileSync(this.eventsPath, 'utf-8').split('\n').filter(Boolean);
      const kept = [];
      for (const line of lines) {
        if (traffic.selectedEvent(JSON.parse(line), keys, replies)) {
          kept.push(`${line}\n`);
        }
      }
      const temp = `${filtered}.tmp`;
      writeFileSync(temp, kept.join(''), 'utf-8');
      renameSync(temp, filtered);
    }
    return {
      token: this.token,
      source: 'cdp_network',
      available: this.ready,
      entries: selectedEntries,
      capture_scope: scope,
      error,
      events_path: filtered,
      original_entries: this.entries,
      original_events_path: this.eventsPath,
    };
  }

  async run() {
    let error = '';
    try {
      await new Promise((resolveRun) => {
        let stopAt = null;
        let timer = null;
        let finished = false;

        const done = () => {
          if (finished) return;
          finished = true;
          if (timer) clearInterval(timer);
          resolveRun();
        };

        this.ws.addEventListener('open', () => {
          this._autoAttach();
        });
        this.ws.addEventListener('message', (event) => {
          try {
            const payload = JSON.parse(restoreLoopbackAliasText(typeof event.data === 'string' ? event.data : String(event.data)));
            this.receive(payload);
          } catch {
            // Ignore malformed event payloads.
          }
        });
        this.ws.addEventListener('close', () => {
          done();
        });
        this.ws.addEventListener('error', () => {
          error = 'WebSocketError';
          done();
        });

        timer = setInterval(() => {
          const controlFile = join(this.folder, 'control.json');
          if (stopAt === null && existsSync(controlFile)) {
            try {
              const ctrl = JSON.parse(readFileSync(controlFile, 'utf-8'));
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
    } catch (problem) {
      error = problem?.name || 'Error';
    } finally {
      try {
        this.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      } catch {
        // Ignore detach errors.
      }
      try {
        if (this.ws && this.ws.readyState === globalThis.WebSocket.OPEN) {
          this.ws.close();
        }
      } catch {
        // Ignore close errors.
      }
      let result;
      try {
        result = this.finish(error);
      } catch (problem) {
        result = { token: this.token, ...unavailable(this.folder, `网络证据整理未完成：${problem?.name || 'Error'}`) };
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

