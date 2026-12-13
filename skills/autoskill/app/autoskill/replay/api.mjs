// HTTP replay of API cases, in order, with variables passed between requests.
import { randomBytes } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import net, { isIP } from 'node:net';
import tls from 'node:tls';
import { MIMEType } from 'node:util';
import { Cookie, CookieJar } from 'tough-cookie';
import { Agent, interceptors, ProxyAgent, request as undiciRequest } from 'undici';
import * as store from '../core/store.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import { configureHttpEnvironment } from '../paths.mjs';
import * as secrets from '../secrets.mjs';
import * as ir from './ir.mjs';

export const VAR = /\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}/;
const VAR_GLOBAL = /\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}/g;
export const SENSITIVE = /(authorization|cookie|token|secret|password|passwd|api[-_]?key|credential|session)/i;
export const MAX_BODY = 64 * 1024;

class MissingVariableKeyError extends Error {
  constructor(name) {
    super(name);
    this.name = 'KeyError';
    this.varName = name;
  }
}

function fillInner(value, variables) {
  if (typeof value === 'string') {
    const whole = /^\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}$/.exec(value);
    if (whole) {
      if (Object.hasOwn(variables, whole[1])) return variables[whole[1]];
      const expanded = ir.expand(value);
      if (expanded !== value) return expanded;
      throw new MissingVariableKeyError(whole[1]);
    }
    return value.replace(VAR_GLOBAL, (m, name) => {
      if (Object.hasOwn(variables, name)) return String(variables[name]);
      const expanded = ir.expand(m);
      if (expanded !== m) return String(expanded);
      throw new MissingVariableKeyError(name);
    });
  }
  if (Array.isArray(value)) return value.map((item) => fillInner(item, variables));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = fillInner(v, variables);
    }
    return out;
  }
  return value;
}

function hasActiveExpansionScope() {
  const firstProbe = ir.expand('{{uuid}}');
  const secondProbe = ir.expand('{{uuid}}');
  return firstProbe === secondProbe;
}

export function fill(value, variables) {
  return hasActiveExpansionScope() ? fillInner(value, variables) : ir.with_expansion_scope(() => fillInner(value, variables));
}

export function redact(value, key = '') {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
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

function normalizeIpv6(addr) {
  try {
    const u = new URL(`http://[${addr}]`);
    return u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return addr.toLowerCase();
  }
}

function parseNoProxyEntry(rawEntry) {
  let text = String(rawEntry ?? '').trim();
  if (!text) return null;
  if (text === '*') return { wildcard: true };

  let scheme = null;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (schemeMatch) {
    const s = schemeMatch[1].toLowerCase();
    scheme = s === 'all' ? null : s;
    text = text.slice(schemeMatch[0].length);
  }
  const slashIdx = text.indexOf('/');
  if (slashIdx !== -1) text = text.slice(0, slashIdx);
  if (!text) return null;

  let host = text;
  let port = null;
  if (text.startsWith('[')) {
    const closeIdx = text.indexOf(']');
    if (closeIdx === -1) return null;
    host = text.slice(1, closeIdx);
    const rest = text.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      const p = rest.slice(1);
      if (/^\d+$/.test(p)) port = p;
      else return null;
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

export function shouldBypassProxy(targetUrl, env = process.env) {
  const noProxyRaw = Object.hasOwn(env, 'no_proxy') ? env.no_proxy : (env.NO_PROXY ?? '');
  if (!noProxyRaw) return false;
  let parsed;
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
    if (entry.host.startsWith('.')) {
      if (targetHost.endsWith(entry.host)) return true;
    } else if (entry.isIp) {
      if (targetHost === entry.host) return true;
    } else if (targetHost === entry.host || targetHost.endsWith(`.${entry.host}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrl(targetUrl, env = process.env) {
  let parsed;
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

function readExact(socket, length) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    function cleanup() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }
    function onData(chunk) {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= length) {
        cleanup();
        const full = Buffer.concat(chunks);
        if (full.length > length) {
          socket.unshift(full.subarray(length));
        }
        resolve(full.subarray(0, length));
      }
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function onClose() {
      cleanup();
      reject(new Error('SOCKS5 连接意外关闭'));
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function encodeSocksAddress(host) {
  const ipVer = isIP(host);
  if (ipVer === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map((n) => Number(n)))]);
  }
  if (ipVer === 6) {
    const normalized = normalizeIpv6(host);
    const [headStr, tailStr] = normalized.split('::');
    const head = headStr ? headStr.split(':').map((w) => Number.parseInt(w, 16)) : [];
    const tail = tailStr ? tailStr.split(':').map((w) => Number.parseInt(w, 16)) : [];
    const words = [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    for (let i = 0; i < 8; i += 1) {
      buf.writeUInt16BE(words[i], 1 + i * 2);
    }
    return buf;
  }
  const hostBuf = Buffer.from(host, 'utf-8');
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

function socks5Connect(proxyUrl, { rejectUnauthorized }) {
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxy.port || 1080);
  const username = proxy.username ? decodeURIComponent(proxy.username) : '';
  const password = proxy.password ? decodeURIComponent(proxy.password) : '';

  return (options, callback) => {
    const targetHost = String(options.hostname || '').replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port || (options.protocol === 'https:' ? 443 : 80));
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      callback(err, null);
    };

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
          const len = (await readExact(socket, 1))[0];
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
              callback(null, tlsSocket);
            }
          });
        } else if (!settled) {
          settled = true;
          callback(null, socket);
        }
      } catch (err) {
        fail(err);
      }
    });
  };
}

export function createDispatcher(targetUrl, config = {}, env = process.env) {
  const rejectUnauthorized = !ir.ignore_https_errors(config, String(targetUrl));
  const proxyUrl = resolveProxyUrl(targetUrl, env);
  if (!proxyUrl) {
    return new Agent({ connect: { rejectUnauthorized } });
  }
  const scheme = new URL(proxyUrl).protocol.toLowerCase();
  if (scheme.startsWith('socks')) {
    return new Agent({ connect: socks5Connect(proxyUrl, { rejectUnauthorized }) });
  }
  const normalizedProxy = scheme === 'all:' ? proxyUrl.replace(/^all:(?:\/\/)?/i, 'http://') : proxyUrl;
  return new ProxyAgent({
    uri: normalizedProxy,
    requestTls: { rejectUnauthorized },
    proxyTls: { rejectUnauthorized },
  });
}

function bodyPreview(response) {
  const text = response.bodyBuffer.length <= MAX_BODY
    ? response.text
    : response.text.slice(0, MAX_BODY);
  try {
    const parsed = JSON.parse(response.text);
    return [parsed, JSON.stringify(redact(parsed), null, 2).slice(0, MAX_BODY)];
  } catch {
    return [null, text];
  }
}

function decodeResponseText(bytes, contentType) {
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

function headerLookup(headers, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return '';
}

function checks(caseObj, response, parsed, elapsedMs) {
  const rules = caseObj.assertions;
  const rows = [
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
  if (Object.hasOwn(rules, 'max_ms')) {
    rows.push({
      name: '响应时间不超过(ms)',
      passed: elapsedMs <= rules.max_ms,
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
      let actual;
      let passed;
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
      const errors = store.validateWithSchema(rules.schema, parsed);
      const detail = !errors.length ? '符合' : `${errors[0].json_path}: ${errors[0].message}`.slice(0, 200);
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

function comparisonText(value) {
  return value !== null && typeof value === 'object' ? JSON.stringify(redact(value)) : String(value);
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortDeep(value[k])]));
  }
  return value;
}

export function newClient(config, state = null) {
  configureHttpEnvironment();
  const jar = new CookieJar();
  const timeoutMs = Math.round(Number(config.get?.('timeout_seconds') ?? config.timeout_seconds ?? 20) * 1000);
  const dispatchers = new Map();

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

  function getDispatcher(url) {
    const proxyUrl = resolveProxyUrl(url) ?? '';
    const ignoreTls = ir.ignore_https_errors(config, String(url));
    const key = `${proxyUrl}|${ignoreTls}`;
    if (!dispatchers.has(key)) {
      const dispatcher = createDispatcher(url, config).compose(interceptors.decompress({
        preserveHeaders: true, skipErrorResponses: false, maxSize: 64 * 1024 * 1024,
      }));
      dispatchers.set(key, dispatcher);
    }
    return dispatchers.get(key);
  }

  async function request(method, url, options = {}) {
    const targetUrl = new URL(String(url));
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (Array.isArray(v)) {
          for (const item of v) targetUrl.searchParams.append(k, String(item));
        } else {
          targetUrl.searchParams.append(k, String(v));
        }
      }
    }
    const headers = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      headers[k] = String(v);
    }
    const jarCookies = jar.getCookieStringSync(targetUrl.href);
    const hasCookieHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
    if (jarCookies && !hasCookieHeader) {
      headers.cookie = jarCookies;
    }

    let body;
    if (Object.hasOwn(options, 'json') && options.json !== undefined) {
      body = JSON.stringify(options.json);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    } else if (Object.hasOwn(options, 'data') && options.data !== undefined) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(options.data)) {
        if (Array.isArray(v)) {
          for (const item of v) form.append(k, String(item));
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
      method,
      headers,
      body,
      maxRedirections: 0,
      headersTimeout: reqTimeoutMs,
      bodyTimeout: reqTimeoutMs,
    });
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
    const flatHeaders = {};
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

  async function close() {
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

function mergeCookies(client, url, sent) {
  const headers = sent.headers;
  if (!headers) return;
  const name = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
  if (!name) return;
  const jar = client.jar.getCookieStringSync(url);
  if (!jar) return;
  const values = new Map();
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

function fillAssertions(caseObj, variables) {
  const assertions = { ...caseObj.assertions };
  let changed = false;
  for (const key of ['json_equals', 'header_contains', 'body_contains']) {
    if (assertions[key]) {
      assertions[key] = fill(assertions[key], variables);
      changed = true;
    }
  }
  return changed ? { ...caseObj, assertions } : caseObj;
}

function normalizeHeaderEntries(headers) {
  const out = {};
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

export function runCase(client, caseObj, config, variables, options = {}) {
  if (!hasActiveExpansionScope()) {
    return ir.with_expansion_scope(() => _runCaseScoped(client, caseObj, config, variables, options));
  }
  return _runCaseScoped(client, caseObj, config, variables, options);
}

async function _runCaseScoped(client, caseObj, config, variables, { sendPrepared = null, admit = null } = {}) {
  const outcome = {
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

  let filled;
  let url;
  let sent;
  let effectiveCase = caseObj;
  try {
    const rawPart = {};
    for (const k of ['path', 'headers', 'params', 'json', 'form']) {
      if (Object.hasOwn(caseObj, k) && caseObj[k] !== undefined && (k === 'json' || caseObj[k] !== null)) {
        rawPart[k] = caseObj[k];
      }
    }
    filled = fill(rawPart, variables);
    url = store.requestUrl(config, { path: filled.path });
    ir.check_origin(url, [...(config.allowed_origins ?? [])]);
    const toResolve = {};
    for (const k of ['headers', 'params', 'json', 'form']) {
      if (Object.hasOwn(filled, k)) toResolve[k] = filled[k];
    }
    sent = secrets.resolve(toResolve);
    if (Object.hasOwn(sent, 'form')) {
      sent.data = sent.form;
      Reflect.deleteProperty(sent, 'form');
    }
    if (caseObj.extensions?.execution?.merge_cookies) {
      mergeCookies(client, url, sent);
    }
    effectiveCase = fillAssertions(caseObj, variables);
  } catch (error) {
    if (error.name === 'KeyError') {
      outcome.reason = `缺少变量 {{${error.varName ?? error.message}}}：请核对本次运行的 --inputs 参数及前置用例的提取结果`;
      outcome.category = 'missing_variable';
      return outcome;
    }
    if (error.name === 'PermissionError') {
      outcome.reason = error.message;
      outcome.category = error.message.includes('授权范围') ? 'unauthorized_origin' : 'not_permitted';
      return outcome;
    }
    outcome.reason = error.message;
    outcome.category = error.message.includes('缺少凭据') ? 'missing_secret' : 'environment';
    return outcome;
  }

  if (caseObj.extensions?.traffic === 'resource') {
    sent.timeout = Number(config.page_load_seconds ?? 90);
  }

  try {
    if (sent.headers) normalizeHeaderEntries(sent.headers);
    new URL(url);
  } catch (error) {
    outcome.category = 'environment';
    outcome.reason = error.message.startsWith('HTTP 请求构建失败') ? error.message : `HTTP 请求构建失败：${error.name || 'Error'}`;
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
  let response;
  try {
    if (sendPrepared) {
      response = await sendPrepared({ method: caseObj.method, url, ...sent });
    } else {
      response = await client.request(caseObj.method, url, sent);
    }
  } catch (error) {
    const durationMs = Math.round(performance.now() - clock);
    const code = error?.code || error?.name || 'Error';
    if (String(code).includes('TIMEOUT') || String(error?.name).includes('Timeout')) {
      outcome.reason = '请求超时，目标服务没有在限定时间内响应';
      outcome.category = 'timeout';
      outcome.duration_ms = durationMs;
      return outcome;
    }
    outcome.reason = `无法连接目标服务：${error?.name || 'Error'}`;
    outcome.category = 'environment';
    outcome.duration_ms = durationMs;
    return outcome;
  }

  const normalizedResponse = {
    statusCode: response.statusCode ?? response.status_code,
    headers: response.headers ?? {},
    bodyBuffer: response.bodyBuffer ?? response.content ?? Buffer.from(response.text ?? '', 'utf-8'),
    text: response.text ?? (response.content ? Buffer.from(response.content).toString('utf-8') : ''),
  };
  normalizedResponse.isNullJson = normalizedResponse.text.trim() === 'null';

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

export const new_client = newClient;
export const run_case = runCase;
