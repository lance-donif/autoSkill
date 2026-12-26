// HTTP replay of API cases, in order, with variables passed between requests.
import { randomBytes } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import net, { isIP } from 'node:net';
import tls from 'node:tls';
import { MIMEType } from 'node:util';
import { Cookie, CookieJar } from 'tough-cookie';
import { Agent, interceptors, ProxyAgent, request as undiciRequest } from 'undici';
import * as store from '../core/store.mts';
import * as executionInputs from '../execution-inputs.mts';
import { configureHttpEnvironment } from '../paths.mts';
import * as secrets from '../secrets.mts';
import * as ir from './ir.mts';

const VAR_GLOBAL = /\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}/g;
export const SENSITIVE = /(authorization|cookie|token|secret|password|passwd|api[-_]?key|credential|session)/i;
export const MAX_BODY = 64 * 1024;

type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE' | 'CONNECT' | 'OPTIONS' | 'TRACE' | 'PATCH';

type UnknownRecord = Record<string, unknown>;

interface ProxyEntry {
  wildcard: boolean;
  scheme?: string | null;
  host?: string;
  isIp?: boolean;
  port?: string | null;
}

interface HttpRequestOptions {
  params?: UnknownRecord;
  headers?: UnknownRecord;
  json?: unknown;
  data?: UnknownRecord;
  timeout?: number;
  [key: string]: unknown;
}

interface RawResponse {
  statusCode?: number;
  status_code?: number;
  headers?: Record<string, string | string[] | undefined>;
  bodyBuffer?: Buffer;
  content?: Buffer | Uint8Array;
  text?: string;
  isNullJson?: boolean;
}

interface NormalizedResponse {
  statusCode: number | undefined;
  headers: Record<string, string>;
  bodyBuffer: Buffer;
  text: string;
  isNullJson: boolean;
}

interface CheckRow {
  name: string;
  passed: boolean;
  expected: unknown;
  actual: unknown;
  scope?: string;
}

interface ApiCaseAssertions {
  status?: number;
  header_contains?: UnknownRecord;
  body_contains?: string[] | string;
  body_not_contains?: string[] | string;
  max_ms?: number;
  json_equals?: UnknownRecord;
  schema?: unknown;
  [key: string]: unknown;
}

interface ApiCaseDef {
  method?: string;
  path?: string;
  headers?: UnknownRecord;
  params?: UnknownRecord;
  json?: unknown;
  form?: UnknownRecord | null;
  assertions: ApiCaseAssertions;
  extensions?: {
    extract?: Record<string, string>;
    execution?: { merge_cookies?: boolean };
    traffic?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface CookieSeed {
  domain?: string;
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
}

interface ApiClientConfig {
  get?: (key: string) => unknown;
  timeout_seconds?: number;
  page_load_seconds?: number;
  allowed_origins?: string[];
  [key: string]: unknown;
}

interface ApiClient {
  config: ApiClientConfig;
  jar: CookieJar;
  timeoutMs: number;
  getDispatcher: (url: URL | string) => Agent | ProxyAgent;
  request: (method: string, url: URL | string, options?: HttpRequestOptions) => Promise<NormalizedResponse & { status_code: number | undefined; content: Buffer }>;
  close: () => Promise<void>;
}

interface RunCaseOutcome {
  status: string;
  actual: string;
  reason: string;
  category: string;
  assertions: CheckRow[];
  request: {
    method: string | undefined;
    url: string;
    headers: unknown;
    params: unknown;
    json: unknown;
    form?: unknown;
  } | null;
  response: {
    status: number | undefined;
    headers: unknown;
    body: string;
    bytes: number;
  } | null;
  duration_ms: number;
  extracted: string[];
  target_started: boolean;
}

interface RunCaseOptions {
  sendPrepared?: ((req: UnknownRecord) => Promise<RawResponse>) | null;
  admit?: (() => Promise<void>) | null;
}

class MissingVariableKeyError extends Error {
  varName: string;
  constructor(name: string) {
    super(name);
    this.name = 'KeyError';
    this.varName = name;
  }
}

function fillInner(value: unknown, variables: UnknownRecord): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}$/.exec(value);
    if (whole) {
      const key = whole[1] ?? '';
      if (Object.hasOwn(variables, key)) return variables[key];
      const expanded = ir.expand(value);
      if (expanded !== value) return expanded;
      throw new MissingVariableKeyError(key);
    }
    return value.replace(VAR_GLOBAL, (m, name: string) => {
      if (Object.hasOwn(variables, name)) return String(variables[name]);
      const expanded = ir.expand(m);
      if (expanded !== m) return String(expanded);
      throw new MissingVariableKeyError(name);
    });
  }
  if (Array.isArray(value)) return value.map((item) => fillInner(item, variables));
  if (value !== null && typeof value === 'object') {
    const out: UnknownRecord = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = fillInner(v, variables);
    }
    return out;
  }
  return value;
}

function hasActiveExpansionScope(): boolean {
  const firstProbe = ir.expand('{{uuid}}');
  const secondProbe = ir.expand('{{uuid}}');
  return firstProbe === secondProbe;
}

export function fill(value: unknown, variables: UnknownRecord): unknown {
  return hasActiveExpansionScope() ? fillInner(value, variables) : ir.with_expansion_scope(() => fillInner(value, variables));
}

export function redact(value: unknown, key = ''): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const out: UnknownRecord = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redact(v, k);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, key));
  if (key && SENSITIVE.test(key) && value !== '' && value !== null && value !== undefined) {
    return '<已隐藏>';
  }
  return value;
}

function normalizeIpv6(addr: string): string {
  try {
    const u = new URL(`http://[${addr}]`);
    return u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return addr.toLowerCase();
  }
}

function parseNoProxyEntry(rawEntry: unknown): ProxyEntry | null {
  let text = String(rawEntry ?? '').trim();
  if (!text) return null;
  if (text === '*') return { wildcard: true };

  let scheme: string | null = null;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (schemeMatch && schemeMatch[1]) {
    const s = schemeMatch[1].toLowerCase();
    scheme = s === 'all' ? null : s;
    text = text.slice(schemeMatch[0].length);
  }
  const slashIdx = text.indexOf('/');
  if (slashIdx !== -1) text = text.slice(0, slashIdx);
  if (!text) return null;

  let host = text;
  let port: string | null = null;
  if (text.startsWith('[')) {
    const closeIdx = text.indexOf(']');
    if (closeIdx === -1) return null;
    host = text.slice(1, closeIdx);
    const rest = text.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      const p = rest.slice(1);
      if (/^\d+$/.test(p)) port = p;
      else {
        return null;
      }
    } else if (rest) {
      return null;
    }
  } else {
    const firstColon = text.indexOf(':');
    const lastColon = text.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      const candidatePort = text.slice(firstColon + 1);
      if (/^\d+$/.test(candidatePort)) {
        host = text.slice(0, firstColon);
        port = candidatePort;
      }
    }
  }
  if (!host) return null;
  const cleanHost = host.toLowerCase().replace(/\.+$/, '');
  const ipVer = isIP(cleanHost);
  return {
    wildcard: false,
    scheme,
    host: ipVer === 6 ? normalizeIpv6(cleanHost) : cleanHost,
    isIp: ipVer !== 0,
    port,
  };
}

export function shouldBypassProxy(targetUrl: URL | string, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  const noProxyRaw = Object.hasOwn(env, 'no_proxy') ? env.no_proxy : (env.NO_PROXY ?? '');
  if (!noProxyRaw) return false;
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return false;
  }
  const targetScheme = parsed.protocol.replace(':', '').toLowerCase();
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  const targetIpVer = isIP(rawHost);
  const targetHost = targetIpVer === 6 ? normalizeIpv6(rawHost) : rawHost;
  const targetPort = parsed.port || (targetScheme === 'https' ? '443' : targetScheme === 'http' ? '80' : '');

  for (const part of String(noProxyRaw).split(',')) {
    const entry = parseNoProxyEntry(part);
    if (!entry) continue;
    if (entry.wildcard) return true;
    if (entry.scheme && entry.scheme !== targetScheme) continue;
    if (entry.port && entry.port !== targetPort) continue;
    const entryHost = entry.host ?? '';
    if (entryHost.startsWith('.')) {
      if (targetHost.endsWith(entryHost)) return true;
    } else if (entry.isIp) {
      if (targetHost === entryHost) return true;
    } else if (targetHost === entryHost || targetHost.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrl(targetUrl: URL | string, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | null {
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return null;
  }
  if (shouldBypassProxy(parsed, env)) return null;
  const isHttps = parsed.protocol === 'https:';
  const specific = isHttps
    ? (Object.hasOwn(env, 'https_proxy') ? env.https_proxy : env.HTTPS_PROXY)
    : (Object.hasOwn(env, 'http_proxy') ? env.http_proxy : env.HTTP_PROXY);
  if (specific) return specific;
  if (specific === '') return null;
  const fallback = Object.hasOwn(env, 'all_proxy') ? env.all_proxy : env.ALL_PROXY;
  return fallback || null;
}

function readExact(socket: net.Socket, length: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    function cleanup(): void {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }
    function onData(chunk: Buffer | string): void {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      chunks.push(buf);
      total += buf.length;
      if (total >= length) {
        cleanup();
        const full = Buffer.concat(chunks);
        if (full.length > length) {
          socket.unshift(full.subarray(length));
        }
        resolve(full.subarray(0, length));
      }
    }
    function onError(err: Error): void {
      cleanup();
      reject(err);
    }
    function onClose(): void {
      cleanup();
      reject(new Error('SOCKS5 连接意外关闭'));
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function encodeSocksAddress(host: string): Buffer {
  const ipVer = isIP(host);
  if (ipVer === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map((n) => Number(n)))]);
  }
  if (ipVer === 6) {
    const normalized = normalizeIpv6(host);
    const [headStr, tailStr] = normalized.split('::');
    const head = headStr ? headStr.split(':').map((w) => Number.parseInt(w, 16)) : [];
    const tail = tailStr ? tailStr.split(':').map((w) => Number.parseInt(w, 16)) : [];
    const words = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    for (let i = 0; i < 8; i += 1) {
      buf.writeUInt16BE(words[i] ?? 0, 1 + i * 2);
    }
    return buf;
  }
  const hostBuf = Buffer.from(host, 'utf-8');
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

function socks5Connect(proxyUrl: string, { rejectUnauthorized, timeoutMs = 20000 }: { rejectUnauthorized: boolean; timeoutMs?: number }) {
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxy.port || 1080);
  const username = proxy.username ? decodeURIComponent(proxy.username) : '';
  const password = proxy.password ? decodeURIComponent(proxy.password) : '';

  return (options: { hostname?: string; port?: string | number; protocol?: string }, callback: (err: Error | null, socket: net.Socket | tls.TLSSocket | null) => void): void => {
    const targetHost = String(options.hostname || '').replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port || (options.protocol === 'https:' ? 443 : 80));
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;

    const onTimeout = (): void => {
      fail(new Error('SOCKS5 代理握手超时'));
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      socket.off('timeout', onTimeout);
      socket.setTimeout(0);
      socket.destroy();
      callback(err instanceof Error ? err : new Error(String(err)), null);
    };

    const clearHandshakeTimeout = (): void => {
      socket.off('timeout', onTimeout);
      socket.setTimeout(0);
    };

    socket.setTimeout(timeoutMs, onTimeout);
    socket.once('error', fail);
    socket.once('connect', async () => {
      try {
        const methods = username || password ? [0x00, 0x02] : [0x00];
        socket.write(Buffer.from([0x05, methods.length, ...methods]));
        const greeting = await readExact(socket, 2);
        if (greeting[0] !== 0x05 || greeting[1] === 0xff) {
          throw new Error('SOCKS5 代理不支持可用的认证方式');
        }
        if (greeting[1] === 0x02) {
          const uBuf = Buffer.from(username, 'utf-8');
          const pBuf = Buffer.from(password, 'utf-8');
          socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
          const authReply = await readExact(socket, 2);
          if (authReply[1] !== 0x00) throw new Error('SOCKS5 代理认证失败');
        }
        const addrBuf = encodeSocksAddress(targetHost);
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));
        const head = await readExact(socket, 4);
        if (head[1] !== 0x00) throw new Error(`SOCKS5 连接目标失败 (${head[1]})`);
        if (head[3] === 0x01) await readExact(socket, 6);
        else if (head[3] === 0x04) await readExact(socket, 18);
        else if (head[3] === 0x03) {
          const len = (await readExact(socket, 1))[0] ?? 0;
          await readExact(socket, len + 2);
        }

        if (options.protocol === 'https:') {
          const tlsSocket = tls.connect({
            socket,
            servername: isIP(targetHost) ? undefined : targetHost,
            rejectUnauthorized,
          });
          tlsSocket.once('error', fail);
          tlsSocket.once('secureConnect', () => {
            if (!settled) {
              settled = true;
              clearHandshakeTimeout();
              callback(null, tlsSocket);
            }
          });
        } else if (!settled) {
          settled = true;
          clearHandshakeTimeout();
          callback(null, socket);
        }
      } catch (err) {
        fail(err);
      }
    });
  };
}

export function createDispatcher(targetUrl: URL | string, config: ApiClientConfig = {}, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): Agent | ProxyAgent {
  const rejectUnauthorized = !ir.ignore_https_errors(config, String(targetUrl));
  const proxyUrl = resolveProxyUrl(targetUrl, env);
  if (!proxyUrl) {
    return new Agent({ connect: { rejectUnauthorized } });
  }
  const scheme = new URL(proxyUrl).protocol.toLowerCase();
  if (scheme.startsWith('socks')) {
    const rawTimeout = Number(config.get?.('timeout_seconds') ?? config.timeout_seconds ?? 20);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.round(rawTimeout * 1000) : 20000;
    return new Agent({ connect: socks5Connect(proxyUrl, { rejectUnauthorized, timeoutMs }) as NonNullable<ConstructorParameters<typeof Agent>[0]>['connect'] });
  }
  const normalizedProxy = scheme === 'all:' ? proxyUrl.replace(/^all:(?:\/\/)?/i, 'http://') : proxyUrl;
  return new ProxyAgent({
    uri: normalizedProxy,
    requestTls: { rejectUnauthorized },
    proxyTls: { rejectUnauthorized },
  });
}

function bodyPreview(response: NormalizedResponse): [unknown, string] {
  const text = response.bodyBuffer.length <= MAX_BODY
    ? response.text
    : response.text.slice(0, MAX_BODY);
  try {
    const parsed: unknown = JSON.parse(response.text);
    return [parsed, JSON.stringify(redact(parsed), null, 2).slice(0, MAX_BODY)];
  } catch {
    return [null, text];
  }
}

function decodeResponseText(bytes: Buffer, contentType: string | undefined): string {
  if (contentType) {
    try {
      const charset = new MIMEType(contentType).params.get('charset');
      if (charset) return new TextDecoder(charset).decode(bytes);
    } catch {
      // Unknown or malformed charset: retain the UTF-8 fallback.
    }
  }
  return bytes.toString('utf8');
}

function headerLookup(headers: Record<string, string | string[] | undefined> | undefined, name: string): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return '';
}

function checks(caseObj: ApiCaseDef, response: NormalizedResponse, parsed: unknown, elapsedMs: number): CheckRow[] {
  const rules = caseObj.assertions;
  const rows: CheckRow[] = [
    {
      name: '状态码',
      passed: response.statusCode === rules.status,
      expected: rules.status,
      actual: response.statusCode,
    },
  ];
  for (const [name, wanted] of Object.entries(rules.header_contains ?? {})) {
    const actual = headerLookup(response.headers, name);
    rows.push({
      name: `响应头 ${name} 包含`,
      passed: actual.toLowerCase().includes(String(wanted).toLowerCase()),
      expected: wanted,
      actual,
    });
  }
  const bodyContains = Array.isArray(rules.body_contains)
    ? rules.body_contains
    : (typeof rules.body_contains === 'string' && rules.body_contains ? [rules.body_contains] : []);
  for (const wanted of bodyContains) {
    rows.push({
      name: '响应内容包含',
      passed: response.text.includes(wanted),
      expected: wanted,
      actual: response.text.includes(wanted) ? '已包含' : '未包含',
    });
  }
  const bodyNotContains = Array.isArray(rules.body_not_contains)
    ? rules.body_not_contains
    : (typeof rules.body_not_contains === 'string' && rules.body_not_contains ? [rules.body_not_contains] : []);
  for (const unwanted of bodyNotContains) {
    const absent = !response.text.includes(unwanted);
    rows.push({
      name: '响应内容不包含',
      passed: absent,
      expected: `不包含 ${unwanted}`,
      actual: absent ? '未包含' : '意外包含',
    });
  }
  if (Object.hasOwn(rules, 'max_ms') && rules.max_ms != null) {
    rows.push({
      name: '响应时间不超过(ms)',
      passed: elapsedMs <= Number(rules.max_ms),
      expected: rules.max_ms,
      actual: elapsedMs,
      scope: 'performance',
    });
  }
  if (Object.keys(rules.json_equals ?? {}).length || Object.hasOwn(rules, 'schema') || Object.keys(caseObj.extensions?.extract ?? {}).length) {
    if (parsed === null && !response.isNullJson) {
      rows.push({
        name: '响应是 JSON',
        passed: false,
        expected: 'JSON',
        actual: headerLookup(response.headers, 'content-type'),
      });
      return rows;
    }
    for (const [ptr, wanted] of Object.entries(rules.json_equals ?? {})) {
      let actual: unknown;
      let passed: boolean;
      try {
        actual = store.pointer(parsed, ptr);
        passed = JSON.stringify(actual) === JSON.stringify(wanted);
        if (!passed && actual !== null && typeof actual === 'object') {
          passed = JSON.stringify(sortDeep(actual)) === JSON.stringify(sortDeep(wanted));
        }
      } catch {
        actual = '字段不存在';
        passed = false;
      }
      rows.push({
        name: `字段 ${ptr || '/'}`,
        passed,
        expected: wanted,
        actual: redact(actual, ptr),
      });
    }
    if (Object.hasOwn(rules, 'schema')) {
      const errors = store.validateWithSchema(rules.schema as Parameters<typeof store.validateWithSchema>[0], parsed);
      const firstError = errors[0];
      const detail = !firstError ? '符合' : `${firstError.json_path}: ${firstError.message}`.slice(0, 200);
      rows.push({
        name: '响应结构',
        passed: !errors.length,
        expected: '符合录制时的结构',
        actual: detail,
      });
    }
  }
  return rows;
}

function comparisonText(value: unknown): string {
  return value !== null && typeof value === 'object' ? JSON.stringify(redact(value)) : String(value);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const rec = value as UnknownRecord;
    return Object.fromEntries(Object.keys(rec).sort().map((k) => [k, sortDeep(rec[k])]));
  }
  return value;
}

export function newClient(config: ApiClientConfig, state: { cookies?: CookieSeed[] } | null = null): ApiClient {
  configureHttpEnvironment();
  const jar = new CookieJar();
  const timeoutMs = Math.round(Number(config.get?.('timeout_seconds') ?? config.timeout_seconds ?? 20) * 1000);
  const dispatchers = new Map<string, Agent | ProxyAgent>();

  for (const c of state?.cookies ?? []) {
    const domain = String(c.domain ?? '').replace(/^\.+/, '');
    if (!domain) continue;
    const cookie = new Cookie({
      key: c.name,
      value: c.value,
      domain,
      path: c.path ?? '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
    });
    const scheme = c.secure ? 'https' : 'http';
    try {
      jar.setCookieSync(cookie, `${scheme}://${domain}${c.path ?? '/'}`);
    } catch {
      // Skip unparseable cookie domains.
    }
  }

  function getDispatcher(url: URL | string): Agent | ProxyAgent {
    const proxyUrl = resolveProxyUrl(url) ?? '';
    const ignoreTls = ir.ignore_https_errors(config, String(url));
    const key = `${proxyUrl}|${ignoreTls}`;
    const existing = dispatchers.get(key);
    if (existing) return existing;
    const dispatcher = createDispatcher(url, config).compose(interceptors.decompress({
      preserveHeaders: true, skipErrorResponses: false, maxSize: 64 * 1024 * 1024,
    })) as unknown as Agent | ProxyAgent;
    dispatchers.set(key, dispatcher);
    return dispatcher;
  }

  async function request(method: string, url: URL | string, options: HttpRequestOptions = {}): Promise<NormalizedResponse & { status_code: number | undefined; content: Buffer }> {
    const targetUrl = new URL(String(url));
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            targetUrl.searchParams.append(k, String(item));
          }
        } else {
          targetUrl.searchParams.append(k, String(v));
        }
      }
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      headers[k] = String(v);
    }
    const jarCookies = jar.getCookieStringSync(targetUrl.href);
    const hasCookieHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
    if (jarCookies && !hasCookieHeader) {
      headers.cookie = jarCookies;
    }

    let body: string | undefined;
    if (Object.hasOwn(options, 'json') && options.json !== undefined) {
      body = JSON.stringify(options.json);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    } else if (Object.hasOwn(options, 'data') && options.data !== undefined) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(options.data)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            form.append(k, String(item));
          }
        } else {
          form.append(k, v === null || v === undefined ? '' : String(v));
        }
      }
      body = form.toString();
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
    }

    const reqTimeoutMs = options.timeout ? Math.round(Number(options.timeout) * 1000) : timeoutMs;
    const dispatcher = getDispatcher(targetUrl);
    const res = await undiciRequest(targetUrl, {
      dispatcher,
      method: method as HttpMethod,
      headers,
      body,
      maxRedirections: 0,
      headersTimeout: reqTimeoutMs,
      bodyTimeout: reqTimeoutMs,
    } as Parameters<typeof undiciRequest>[1]);
    const bodyBuffer = Buffer.from(await res.body.arrayBuffer());
    const setCookies = res.headers['set-cookie'];
    if (setCookies) {
      const list = Array.isArray(setCookies) ? setCookies : [setCookies];
      for (const rawCookie of list) {
        try {
          jar.setCookieSync(rawCookie, targetUrl.href);
        } catch {
          // Ignore invalid Set-Cookie headers.
        }
      }
    }
    const flatHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      flatHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    const text = decodeResponseText(bodyBuffer, flatHeaders['content-type']);
    return {
      statusCode: res.statusCode,
      status_code: res.statusCode,
      headers: flatHeaders,
      bodyBuffer,
      content: bodyBuffer,
      text,
      isNullJson: text.trim() === 'null',
    };
  }

  async function close(): Promise<void> {
    for (const dispatcher of dispatchers.values()) {
      try {
        await dispatcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    dispatchers.clear();
  }

  return {
    config,
    jar,
    timeoutMs,
    getDispatcher,
    request,
    close,
  };
}

function mergeCookies(client: ApiClient, url: string, sent: HttpRequestOptions): void {
  const headers = sent.headers;
  if (!headers) return;
  const name = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
  if (!name) return;
  const jar = client.jar.getCookieStringSync(url);
  if (!jar) return;
  const values = new Map<string, string>();
  for (const text of [headers[name], jar]) {
    for (const pair of String(text).split(';')) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k) values.set(k, v);
    }
  }
  headers[name] = Array.from(values.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function fillAssertions(caseObj: ApiCaseDef, variables: UnknownRecord): ApiCaseDef {
  const assertions: ApiCaseAssertions = { ...caseObj.assertions };
  let changed = false;
  for (const key of ['json_equals', 'header_contains', 'body_contains', 'body_not_contains']) {
    if (assertions[key]) {
      assertions[key] = fill(assertions[key], variables);
      changed = true;
    }
  }
  return changed ? { ...caseObj, assertions } : caseObj;
}

function normalizeHeaderEntries(headers: UnknownRecord | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    try {
      validateHeaderName(k);
      validateHeaderValue(k, String(v));
    } catch {
      throw new Error('HTTP 请求构建失败：LocalProtocolError');
    }
    out[k] = String(v);
  }
  return out;
}

export function runCase(client: ApiClient, caseObj: ApiCaseDef, config: ApiClientConfig, variables: UnknownRecord, options: RunCaseOptions = {}): Promise<RunCaseOutcome> {
  if (!hasActiveExpansionScope()) {
    return ir.with_expansion_scope(() => _runCaseScoped(client, caseObj, config, variables, options)) as Promise<RunCaseOutcome>;
  }
  return _runCaseScoped(client, caseObj, config, variables, options);
}

async function _runCaseScoped(client: ApiClient, caseObj: ApiCaseDef, config: ApiClientConfig, variables: UnknownRecord, { sendPrepared = null, admit = null }: RunCaseOptions = {}): Promise<RunCaseOutcome> {
  const outcome: RunCaseOutcome = {
    status: 'Blocked',
    actual: '',
    reason: '',
    category: '',
    assertions: [],
    request: null,
    response: null,
    duration_ms: 0,
    extracted: [],
    target_started: false,
  };
  if (!Object.hasOwn(variables, 'RAND')) {
    variables.RAND = randomBytes(3).toString('hex');
  }

  let filled: UnknownRecord;
  let url: string;
  let sent: HttpRequestOptions;
  let effectiveCase = caseObj;
  try {
    const rawPart: UnknownRecord = {};
    for (const k of ['path', 'headers', 'params', 'json', 'form']) {
      if (Object.hasOwn(caseObj, k) && caseObj[k] !== undefined && (k === 'json' || caseObj[k] !== null)) {
        rawPart[k] = caseObj[k];
      }
    }
    filled = fill(rawPart, variables) as UnknownRecord;
    url = store.requestUrl(config as Parameters<typeof store.requestUrl>[0], { path: filled.path as string });
    ir.check_origin(url, [...(config.allowed_origins ?? [])]);
    const toResolve: UnknownRecord = {};
    for (const k of ['headers', 'params', 'json', 'form']) {
      if (Object.hasOwn(filled, k)) toResolve[k] = filled[k];
    }
    sent = secrets.resolve(toResolve) as HttpRequestOptions;
    if (Object.hasOwn(sent, 'form')) {
      sent.data = sent.form as UnknownRecord | undefined;
      Reflect.deleteProperty(sent, 'form');
    }
    if (caseObj.extensions?.execution?.merge_cookies) {
      mergeCookies(client, url, sent);
    }
    effectiveCase = fillAssertions(caseObj, variables);
  } catch (error) {
    const err = error as { name?: string; message?: string; varName?: string };
    const message = err?.message ?? String(error);
    if (err?.name === 'KeyError') {
      outcome.reason = `缺少变量 {{${err.varName ?? message}}}：请核对本次运行的 --inputs 参数及前置用例的提取结果`;
      outcome.category = 'missing_variable';
      return outcome;
    }
    if (err?.name === 'PermissionError') {
      outcome.reason = message;
      outcome.category = message.includes('授权范围') ? 'unauthorized_origin' : 'not_permitted';
      return outcome;
    }
    outcome.reason = message;
    outcome.category = message.includes('缺少凭据') ? 'missing_secret' : 'environment';
    return outcome;
  }

  if (caseObj.extensions?.traffic === 'resource') {
    sent.timeout = Number(config.page_load_seconds ?? 90);
  }

  try {
    if (sent.headers) normalizeHeaderEntries(sent.headers);
    new URL(url);
  } catch (error) {
    const err = error as { name?: string; message?: string };
    const message = err?.message ?? '';
    outcome.category = 'environment';
    outcome.reason = message.startsWith('HTTP 请求构建失败') ? message : `HTTP 请求构建失败：${err?.name || 'Error'}`;
    return outcome;
  }

  outcome.request = {
    method: caseObj.method,
    url,
    headers: redact(filled.headers ?? {}),
    params: redact(filled.params ?? {}),
    json: filled.json === undefined ? null : redact(filled.json),
    ...(Object.hasOwn(filled, 'form') ? { form: filled.form === undefined ? null : redact(filled.form) } : {}),
  };
  if (admit) {
    await admit();
  }
  executionInputs.markTargetStarted();
  outcome.target_started = true;

  const clock = performance.now();
  let response: RawResponse;
  try {
    if (sendPrepared) {
      response = await sendPrepared({ method: caseObj.method, url, ...sent });
    } else {
      response = await client.request(caseObj.method ?? 'GET', url, sent);
    }
  } catch (error) {
    const err = error as { code?: unknown; name?: string };
    const durationMs = Math.round(performance.now() - clock);
    const code = err?.code || err?.name || 'Error';
    if (String(code).includes('TIMEOUT') || String(err?.name).includes('Timeout')) {
      outcome.reason = '请求超时，目标服务没有在限定时间内响应';
      outcome.category = 'timeout';
      outcome.duration_ms = durationMs;
      return outcome;
    }
    outcome.reason = `无法连接目标服务：${err?.name || 'Error'}`;
    outcome.category = 'environment';
    outcome.duration_ms = durationMs;
    return outcome;
  }

  const rawHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(response.headers ?? {})) {
    rawHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  const text = response.text ?? (response.content ? Buffer.from(response.content).toString('utf-8') : '');
  const normalizedResponse: NormalizedResponse = {
    statusCode: response.statusCode ?? response.status_code,
    headers: rawHeaders,
    bodyBuffer: response.bodyBuffer ?? (response.content ? Buffer.from(response.content) : Buffer.from(text, 'utf-8')),
    text,
    isNullJson: text.trim() === 'null',
  };

  const elapsed = Math.round(performance.now() - clock);
  const [parsed, preview] = bodyPreview(normalizedResponse);
  outcome.response = {
    status: normalizedResponse.statusCode,
    headers: redact({ ...normalizedResponse.headers }),
    body: preview,
    bytes: normalizedResponse.bodyBuffer.length,
  };
  outcome.duration_ms = elapsed;
  const rows = checks(effectiveCase, normalizedResponse, parsed, elapsed);
  for (const row of rows) {
    if (!Object.hasOwn(row, 'scope')) row.scope = 'business';
  }
  outcome.assertions = rows;

  const failed = rows.filter((row) => !row.passed);
  if (failed.length) {
    outcome.status = 'Fail';
    outcome.category = 'assertion_failed';
    outcome.actual = `HTTP ${normalizedResponse.statusCode}，${elapsed} ms`;
    outcome.reason = failed.map((r) => `${r.name}：期望 ${comparisonText(r.expected)}，实际 ${comparisonText(r.actual)}`).join('；').slice(0, 500);
    return outcome;
  }

  outcome.status = 'Pass';
  outcome.actual = `HTTP ${normalizedResponse.statusCode}，${elapsed} ms，${rows.length} 条断言通过`;
  for (const [name, ptr] of Object.entries(caseObj.extensions?.extract ?? {})) {
    try {
      variables[name] = store.pointer(parsed, ptr);
      outcome.extracted.push(name);
    } catch {
      outcome.status = 'Fail';
      outcome.category = 'assertion_failed';
      outcome.reason = `响应里没有后续用例需要的字段 ${ptr}（变量 ${name}）`;
      outcome.assertions.push({
        name: `提取变量 ${name}`,
        passed: false,
        expected: ptr,
        actual: '字段不存在',
      });
      break;
    }
  }
  return outcome;
}

