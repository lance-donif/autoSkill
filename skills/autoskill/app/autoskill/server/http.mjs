// Bind the dashboard's request types, multipart uploads, and responses to node:http.
import { createReadStream, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { gzipSync } from 'node:zlib';

const INTEGER = /^[+-]?[0-9]+(?:\.0+)?$/;
const TRUE_VALUES = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
});

export class HttpException extends Error {
  constructor(statusCode, detail = null, headers = null) {
    super(typeof detail === 'string' ? detail : `HTTP ${statusCode}`);
    this.name = 'HttpException';
    this.status_code = statusCode;
    this.statusCode = statusCode;
    this.detail = detail ?? '';
    this.headers = headers || {};
  }
}

export class Response {
  constructor(content = '', { status_code = 200, statusCode = null, media_type = null, mediaType = null, headers = {} } = {}) {
    this.status_code = statusCode ?? status_code;
    this.media_type = mediaType ?? media_type;
    this.headers = { ...headers };
    if (content === null || content === undefined) {
      this.content = Buffer.alloc(0);
    } else if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      this.content = Buffer.from(content);
    } else {
      this.content = Buffer.from(String(content), 'utf8');
    }
  }

  send(req, res, headerOverride = null) {
    const outHeaders = buildOutHeaders(this.headers, headerOverride);
    if (this.media_type && !hasHeader(outHeaders, 'content-type')) {
      outHeaders['Content-Type'] = this.media_type;
    }
    let body = this.content;
    const canCarryBody = this.status_code >= 200 && this.status_code !== 204 && this.status_code !== 304;
    const contentType = getHeader(outHeaders, 'content-type');
    if (
      canCarryBody
      && body.length >= MIN_GZIP_BYTES
      && !hasHeader(outHeaders, 'content-encoding')
      && !hasHeader(outHeaders, 'content-range')
      && isCompressibleType(contentType)
    ) {
      appendVary(outHeaders, 'Accept-Encoding');
      if (acceptsGzip(req?.headers?.get?.('accept-encoding', ''))) {
        body = gzipSync(body);
        setHeader(outHeaders, 'Content-Encoding', 'gzip');
        setHeader(outHeaders, 'Content-Length', String(body.length));
      }
    }
    if (!hasHeader(outHeaders, 'content-length') && canCarryBody) {
      outHeaders['Content-Length'] = String(body.length);
    }
    res.writeHead(this.status_code, outHeaders);
    if (req.method === 'HEAD' || !canCarryBody) {
      res.end();
    } else {
      res.end(body);
    }
  }
}

export class JSONResponse extends Response {
  constructor(data, options = {}) {
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    super(body, { ...options, media_type: options.media_type ?? options.mediaType ?? 'application/json; charset=utf-8' });
  }
}

export class HTMLResponse extends Response {
  constructor(html, options = {}) {
    super(html, { ...options, media_type: options.media_type ?? options.mediaType ?? 'text/html; charset=utf-8' });
  }
}

export class FileResponse extends Response {
  constructor(filePath, { status_code = 200, filename = null, media_type = null, mediaType = null, headers = {} } = {}) {
    super(Buffer.alloc(0), { status_code, media_type: mediaType ?? media_type, headers });
    this.path = String(filePath);
    this.filename = filename;
    if (!this.media_type) {
      this.media_type = MIME_TYPES[extname(this.path).toLowerCase()] || 'application/octet-stream';
    }
  }

  async send(req, res, headerOverride = null) {
    let st;
    try {
      st = statSync(this.path);
    } catch {
      await new JSONResponse({ detail: '文件不存在' }, { status_code: 404 }).send(req, res, headerOverride);
      return;
    }
    if (!st.isFile()) {
      await new JSONResponse({ detail: '文件不存在' }, { status_code: 404 }).send(req, res, headerOverride);
      return;
    }
    const outHeaders = buildOutHeaders(this.headers, headerOverride);
    if (this.media_type && !hasHeader(outHeaders, 'content-type')) {
      outHeaders['Content-Type'] = this.media_type;
    }
    if (this.filename && !hasHeader(outHeaders, 'content-disposition')) {
      const name = basename(this.filename);
      const asciiSafe = name.replace(/["\\]/g, '_').replace(/[^\x20-\x7e]/g, '_');
      outHeaders['Content-Disposition'] = asciiSafe === name
        ? `attachment; filename="${asciiSafe}"`
        : `attachment; filename="${asciiSafe}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    if (!hasHeader(outHeaders, 'last-modified')) {
      outHeaders['Last-Modified'] = st.mtime.toUTCString();
    }
    if (!hasHeader(outHeaders, 'accept-ranges')) {
      outHeaders['Accept-Ranges'] = 'bytes';
    }

    const size = st.size;
    const rangeHeader = req.headers.get('range');
    if (rangeHeader?.startsWith('bytes=') && size > 0) {
      const spec = rangeHeader.slice('bytes='.length).split(',')[0].trim();
      const dash = spec.indexOf('-');
      if (dash >= 0) {
        const startRaw = spec.slice(0, dash).trim();
        const endRaw = spec.slice(dash + 1).trim();
        let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
        let end = endRaw ? Number.parseInt(endRaw, 10) : size - 1;
        if (!startRaw && endRaw) {
          const suffix = Number.parseInt(endRaw, 10);
          start = Math.max(0, size - suffix);
          end = size - 1;
        }
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < size) {
          outHeaders['Content-Range'] = `bytes ${start}-${end}/${size}`;
          outHeaders['Content-Length'] = String(end - start + 1);
          res.writeHead(206, outHeaders);
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          await pipeFile(this.path, res, { start, end });
          return;
        }
        outHeaders['Content-Range'] = `bytes */${size}`;
        res.writeHead(416, outHeaders);
        res.end();
        return;
      }
    }

    outHeaders['Content-Length'] = String(size);
    res.writeHead(this.status_code, outHeaders);
    if (req.method === 'HEAD' || size === 0) {
      res.end();
      return;
    }
    await pipeFile(this.path, res);
  }
}

function pipeFile(filePath, res, opts = undefined) {
  return new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath, opts);
    let settled = false;
    const finishWith = (fn, arg) => {
      if (settled) return;
      settled = true;
      res.removeListener('close', onClose);
      res.removeListener('finish', onFinish);
      fn(arg);
    };
    const onClose = () => {
      stream.destroy();
      finishWith(resolvePromise);
    };
    const onFinish = () => finishWith(resolvePromise);
    stream.on('error', (error) => finishWith(rejectPromise, error));
    res.once('close', onClose);
    res.once('finish', onFinish);
    stream.pipe(res);
  });
}

export class StreamingResponse extends Response {
  constructor(streamFactoryOrIterable, { status_code = 200, media_type = 'text/event-stream', headers = {} } = {}) {
    super(Buffer.alloc(0), { status_code, media_type, headers });
    this.streamSource = streamFactoryOrIterable;
  }

  async send(req, res, headerOverride = null) {
    const outHeaders = buildOutHeaders(this.headers, headerOverride);
    if (this.media_type && !hasHeader(outHeaders, 'content-type')) {
      outHeaders['Content-Type'] = this.media_type;
    }
    res.writeHead(this.status_code, outHeaders);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const iterator = typeof this.streamSource === 'function'
      ? this.streamSource(req)
      : this.streamSource;
    try {
      for await (const chunk of iterator) {
        if (req.isDisconnected()) break;
        const ok = res.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
        if (!ok && !req.isDisconnected()) {
          await new Promise((done) => res.once('drain', done));
        }
      }
    } catch {
      // Client disconnects abort streams cleanly.
    } finally {
      try {
        await iterator?.return?.();
      } catch {
        // Ignore iterator cleanup errors.
      }
      if (!res.writableEnded) res.end();
    }
  }
}

class HeaderBag {
  constructor(rawHeaders) {
    this._map = new Map();
    for (const [k, v] of Object.entries(rawHeaders || {})) {
      if (v === undefined) continue;
      this._map.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
    }
  }

  get(name, fallback = null) {
    const val = this._map.get(String(name).toLowerCase());
    return val === undefined ? fallback : val;
  }

  has(name) {
    return this._map.has(String(name).toLowerCase());
  }
}

class QueryParams {
  constructor(searchParams) {
    this._params = searchParams;
  }

  get(name, fallback = null) {
    const val = this._params.get(name);
    return val === null ? fallback : val;
  }

  getlist(name) {
    return this._params.getAll(name);
  }

  has(name) {
    return this._params.has(name);
  }

  entries() {
    return this._params.entries();
  }
}

export class Request {
  constructor(rawReq, rawRes, parsedUrl, pathParams = {}) {
    this._req = rawReq;
    this._res = rawRes;
    this.method = (rawReq.method || 'GET').toUpperCase();
    const rawHost = rawReq.headers.host || '127.0.0.1';
    this.url = {
      scheme: 'http',
      path: parsedUrl.pathname,
      query: parsedUrl.search.replace(/^\?/, ''),
      href: `http://${rawHost}${rawReq.url || '/'}`,
    };
    this.headers = new HeaderBag(rawReq.headers);
    this.path_params = { ...pathParams };
    this.pathParams = this.path_params;
    this.query_params = new QueryParams(parsedUrl.searchParams);
    this.queryParams = this.query_params;
    const remote = String(rawReq.socket?.remoteAddress || '');
    const normalizedIp = remote.startsWith('::ffff:') ? remote.slice(7) : remote;
    this.client = normalizedIp ? { host: normalizedIp } : null;
    this.state = {};
    this._body = null;
    this._bodyConsumed = false;
    this._disconnected = false;
    const markClosed = () => {
      this._disconnected = true;
    };
    rawReq.on('aborted', markClosed);
    rawReq.on('close', markClosed);
    rawRes.on('close', markClosed);
  }

  get request() {
    return this;
  }

  isDisconnected() {
    return this._disconnected || this._req.destroyed || this._res.destroyed || this._res.writableEnded;
  }

  is_disconnected() {
    return this.isDisconnected();
  }

  async body() {
    if (this._body !== null) return this._body;
    const chunks = [];
    for await (const chunk of this._req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    this._body = Buffer.concat(chunks);
    this._bodyConsumed = true;
    return this._body;
  }

  async json() {
    const buf = await this.body();
    if (!buf.length) throw new HttpException(400, '请求体不能为空');
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch (error) {
      throw new ValueError(`JSON 解析失败：${error.message}`);
    }
  }

  async *stream() {
    this._bodyConsumed = true;
    for await (const chunk of this._req) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  }

  async drainUnread() {
    if (this._bodyConsumed || this._req.complete || this._req.readableEnded) return;
    try {
      for await (const _chunk of this._req) {
        // Drain body so Windows TCP connections are not reset on early error responses.
      }
      this._bodyConsumed = true;
    } catch {
      // Ignore socket close during drain.
    }
  }

  async form({ maxFiles = Infinity, maxFields = Infinity, maxFileSize = 32 * 1024 * 1024 } = {}) {
    const contentType = this.headers.get('content-type', '');
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!match) throw new ValueError('multipart 请求缺少 boundary');
    const boundary = match[1] || match[2];
    const buf = await this.body();
    return parseMultipart(buf, boundary, { maxFiles, maxFields, maxFileSize });
  }
}

class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'Error';
  }
}

function parseMultipart(body, boundary, { maxFiles, maxFields, maxFileSize }) {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const fields = new Map();
  let fileCount = 0;
  let fieldCount = 0;
  let pos = body.indexOf(delimiter);
  if (pos === -1) throw new ValueError('multipart 边界无效');

  while (pos !== -1) {
    let start = pos + delimiter.length;
    if (body.subarray(start, start + 2).equals(Buffer.from('--'))) break;
    if (body[start] === 13 && body[start + 1] === 10) start += 2;
    else if (body[start] === 10) start += 1;

    const next = body.indexOf(delimiter, start);
    if (next === -1) break;

    let partEnd = next;
    if (partEnd >= 2 && body[partEnd - 2] === 13 && body[partEnd - 1] === 10) partEnd -= 2;
    else if (partEnd >= 1 && body[partEnd - 1] === 10) partEnd -= 1;

    const part = body.subarray(start, partEnd);
    let headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = part.indexOf(Buffer.from('\n\n'));
      sepLen = 2;
    }
    if (headerEnd === -1) {
      pos = next;
      continue;
    }

    const headerText = part.subarray(0, headerEnd).toString('utf8');
    const payload = part.subarray(headerEnd + sepLen);
    const dispMatch = headerText.match(/content-disposition:\s*[^\r\n]+/i);
    const nameMatch = dispMatch?.[0].match(/\bname="([^"]*)"/i);
    const filenameMatch = dispMatch?.[0].match(/\bfilename="([^"]*)"/i);
    const ctMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
    const name = nameMatch ? nameMatch[1] : '';

    if (filenameMatch) {
      fileCount += 1;
      if (fileCount > maxFiles) {
        throw new ValueError(`最多只能上传 ${maxFiles} 个文件`);
      }
      if (payload.length > maxFileSize) {
        throw new ValueError('资料文件最大为 32 MiB');
      }
      const data = Buffer.from(payload);
      fields.set(name, {
        isUpload: true,
        filename: filenameMatch[1],
        contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
        size: data.length,
        data,
        read() { return data; },
        close() { return Promise.resolve(); },
      });
    } else {
      fieldCount += 1;
      if (fieldCount > maxFields) {
        throw new ValueError(`最多允许 ${maxFields} 个表单字段`);
      }
      fields.set(name, payload.toString('utf8'));
    }
    pos = next;
  }

  return {
    get(key, fallback = null) { return fields.has(key) ? fields.get(key) : fallback; },
    entries() { return fields.entries(); },
  };
}

export const MIN_GZIP_BYTES = 512;
const COMPRESSIBLE_TYPES = new Set([
  'text/html',
  'text/css',
  'application/javascript',
  'text/javascript',
  'application/json',
  'image/svg+xml',
]);

export function isCompressibleType(contentType) {
  if (!contentType) return false;
  const base = String(contentType).split(';', 1)[0].trim().toLowerCase();
  return COMPRESSIBLE_TYPES.has(base);
}

export function acceptsGzip(acceptEncoding) {
  if (!acceptEncoding) return false;
  for (const part of String(acceptEncoding).split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    if (token.trim() !== 'gzip') continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    if (qParam && Number.parseFloat(qParam.slice(2)) === 0) return false;
    return true;
  }
  return false;
}

function hasHeader(headers, targetLower) {
  return Object.keys(headers).some((k) => k.toLowerCase() === targetLower);
}

function getHeader(headers, targetLower) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === targetLower);
  return key ? headers[key] : null;
}

function setHeader(headers, name, value) {
  const targetLower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === targetLower && existing !== name) delete headers[existing];
  }
  headers[name] = String(value);
}

function appendVary(headers, field) {
  const existing = getHeader(headers, 'vary');
  if (!existing) {
    setHeader(headers, 'Vary', field);
    return;
  }
  const items = String(existing).split(',').map((s) => s.trim().toLowerCase());
  if (!items.includes('*') && !items.includes(field.toLowerCase())) {
    setHeader(headers, 'Vary', `${existing}, ${field}`);
  }
}

function buildOutHeaders(baseHeaders, overrideList) {
  const out = {};
  for (const [k, v] of Object.entries(baseHeaders || {})) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  if (Array.isArray(overrideList)) {
    for (const [k, v] of overrideList) {
      const key = String(k);
      const lower = key.toLowerCase();
      for (const existing of Object.keys(out)) {
        if (existing.toLowerCase() === lower) delete out[existing];
      }
      out[key] = String(v);
    }
  }
  return out;
}

function fault(kind, location, message, value, ctx = null) {
  const item = { type: kind, loc: location, msg: message, input: value };
  if (ctx) item.ctx = ctx;
  return item;
}

function parseScalar(name, source, spec, rawValue) {
  const loc = [source, name];
  if (rawValue === undefined || rawValue === null) {
    if (Object.hasOwn(spec, 'default')) return [spec.default, null];
    return [null, fault('missing', loc, 'Field required', null)];
  }
  if (spec.type === 'int') {
    const text = String(rawValue).trim();
    if (INTEGER.test(text)) {
      const parsed = Number.parseInt(text.split('.', 1)[0], 10);
      if (Number.isSafeInteger(parsed)) return [parsed, null];
    }
    return [null, fault('int_parsing', loc, 'Input should be a valid integer, unable to parse string as an integer', rawValue)];
  }
  if (spec.type === 'bool') {
    const text = String(rawValue).toLowerCase();
    if (TRUE_VALUES.has(text)) return [true, null];
    if (FALSE_VALUES.has(text)) return [false, null];
    return [null, fault('bool_parsing', loc, 'Input should be a valid boolean, unable to interpret input', rawValue)];
  }
  return [String(rawValue), null];
}

async function parseBodyObject(request, spec) {
  const raw = await request.body();
  if (!raw.length) {
    if (Object.hasOwn(spec, 'default')) return [spec.default, null];
    return [null, fault('missing', ['body'], 'Field required', null)];
  }
  const media = request.headers.get('content-type', '').split(';', 1)[0].trim().toLowerCase();
  let value;
  if (!media || media === 'application/json' || (media.startsWith('application/') && media.endsWith('+json'))) {
    try {
      value = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      return [null, fault('json_invalid', ['body', 0], 'JSON decode error', {}, { error: error.message })];
    }
  } else {
    value = raw.toString('utf8');
  }
  if (value === null) {
    if (Object.hasOwn(spec, 'default')) return [spec.default, null];
    return [null, fault('missing', ['body'], 'Field required', null)];
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return [null, fault('dict_type', ['body'], 'Input should be a valid dictionary', value)];
  }
  return [value, null];
}

function compilePath(path) {
  const names = [];
  let regex = '^';
  let idx = 0;
  const paramRe = /\{(\w+)(?::(\w+))?\}/g;
  for (const match of path.matchAll(paramRe)) {
    regex += escapeRegex(path.slice(idx, match.index));
    names.push(match[1]);
    regex += match[2] === 'path' ? '(.*)' : '([^/]+)';
    idx = match.index + match[0].length;
  }
  regex += escapeRegex(path.slice(idx)) + '$';
  return { regex: new RegExp(regex), names };
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class DashboardApp {
  constructor({ lifespan = null } = {}) {
    this.lifespan = lifespan;
    this.state = {};
    this.routes = [];
    this.staticRoutes = new Map();
    this.paramRoutes = [];
    this.mounts = [];
    this.middlewares = [];
    this.exceptionHandlers = new Map();
    this.exceptionHandlers.set(HttpException, (_req, error) => {
      if (error.status_code < 200 || error.status_code === 204 || error.status_code === 304) {
        return new Response(Buffer.alloc(0), { status_code: error.status_code, headers: error.headers });
      }
      return new JSONResponse({ detail: error.detail }, { status_code: error.status_code, headers: error.headers });
    });
  }

  addExceptionHandler(errorType, handler) {
    this.exceptionHandlers.set(errorType, handler);
  }

  addMiddleware(middleware) {
    this.middlewares.push(middleware);
  }

  mount(prefix, handler, { name = null } = {}) {
    const clean = prefix === '/' ? '/' : prefix.replace(/\/+$/, '');
    this.mounts.push({ prefix: clean, handler, name });
  }

  apiRoute(path, options, endpoint) {
    const { methods = ['GET'], includeInSchema = true, name = null, schema = null } = options ?? {};
    const compiled = compilePath(path);
    const methodSet = new Set(methods.map((m) => m.toUpperCase()));
    const route = {
      path,
      ...compiled,
      methods: methodSet,
      includeInSchema,
      name: name || endpoint.name || path,
      schema,
      endpoint,
    };
    this.routes.push(route);
    if (compiled.names.length === 0) {
      let bucket = this.staticRoutes.get(path);
      if (!bucket) {
        bucket = [];
        this.staticRoutes.set(path, bucket);
      }
      bucket.push(route);
    } else {
      this.paramRoutes.push(route);
    }
    return endpoint;
  }

  get(path, schemaOrEndpoint, maybeEndpoint = null) {
    return this._register(['GET', 'HEAD'], path, schemaOrEndpoint, maybeEndpoint);
  }

  post(path, schemaOrEndpoint, maybeEndpoint = null) {
    return this._register('POST', path, schemaOrEndpoint, maybeEndpoint);
  }

  put(path, schemaOrEndpoint, maybeEndpoint = null) {
    return this._register('PUT', path, schemaOrEndpoint, maybeEndpoint);
  }

  patch(path, schemaOrEndpoint, maybeEndpoint = null) {
    return this._register('PATCH', path, schemaOrEndpoint, maybeEndpoint);
  }

  delete(path, schemaOrEndpoint, maybeEndpoint = null) {
    return this._register('DELETE', path, schemaOrEndpoint, maybeEndpoint);
  }

  _register(method, path, schemaOrEndpoint, maybeEndpoint) {
    const hasSchema = typeof schemaOrEndpoint !== 'function';
    const schema = hasSchema ? schemaOrEndpoint : null;
    const endpoint = hasSchema ? maybeEndpoint : schemaOrEndpoint;
    const methods = Array.isArray(method) ? method : [method];
    return this.apiRoute(path, { methods, schema }, endpoint);
  }

  _findExceptionHandler(error) {
    if (!error) return null;
    let proto = Object.getPrototypeOf(error);
    while (proto && proto !== Object.prototype) {
      if (this.exceptionHandlers.has(proto.constructor)) {
        return this.exceptionHandlers.get(proto.constructor);
      }
      proto = Object.getPrototypeOf(proto);
    }
    return null;
  }

  async _bindAndInvoke(route, request) {
    const schema = route.schema;
    if (!schema) {
      const result = await route.endpoint(request);
      return result instanceof Response ? result : new JSONResponse(result);
    }
    const values = { request };
    const errors = [];
    for (const [name, spec] of Object.entries(schema.path || {})) {
      const [val, err] = parseScalar(name, 'path', spec, request.path_params[name]);
      values[name] = val;
      if (err) errors.push(err);
    }
    for (const [name, spec] of Object.entries(schema.query || {})) {
      const [val, err] = parseScalar(name, 'query', spec, request.query_params.get(name));
      values[name] = val;
      if (err) errors.push(err);
    }
    if (schema.body) {
      const [val, err] = await parseBodyObject(request, schema.body);
      values.body = val;
      if (err) errors.push(err);
    }
    if (errors.length) {
      return new JSONResponse({ detail: errors }, { status_code: 422 });
    }
    const result = await route.endpoint(values);
    return result instanceof Response ? result : new JSONResponse(result);
  }

  async _dispatchCore(request) {
    const reqPath = request.url.path;
    const method = request.method;
    let pathMatched = false;

    const exact = this.staticRoutes.get(reqPath);
    if (exact) {
      pathMatched = true;
      for (const route of exact) {
        if (!route.methods.has(method)) continue;
        request.path_params = {};
        request.pathParams = {};
        return await this._bindAndInvoke(route, request);
      }
    }

    for (const route of this.paramRoutes) {
      const match = route.regex.exec(reqPath);
      if (!match) continue;
      pathMatched = true;
      if (!route.methods.has(method)) continue;
      const params = {};
      route.names.forEach((name, idx) => {
        try {
          params[name] = decodeURIComponent(match[idx + 1]);
        } catch {
          params[name] = match[idx + 1];
        }
      });
      request.path_params = params;
      request.pathParams = params;
      return await this._bindAndInvoke(route, request);
    }

    if (pathMatched) {
      return new JSONResponse({ detail: 'Method Not Allowed' }, { status_code: 405 });
    }

    for (const mount of this.mounts) {
      if (mount.prefix === '/') {
        return await mount.handler(reqPath, request);
      }
      if (reqPath === mount.prefix || reqPath.startsWith(`${mount.prefix}/`)) {
        const subPath = reqPath.slice(mount.prefix.length) || '/';
        return await mount.handler(subPath, request);
      }
    }

    return new JSONResponse({ detail: 'Not Found' }, { status_code: 404 });
  }

  async dispatch(request) {
    const invoke = async () => {
      try {
        return await this._dispatchCore(request);
      } catch (error) {
        const handler = this._findExceptionHandler(error);
        if (handler) {
          return await handler(request, error);
        }
        throw error;
      }
    };

    let chain = invoke;
    for (let i = this.middlewares.length - 1; i >= 0; i -= 1) {
      const mw = this.middlewares[i];
      const next = chain;
      chain = () => mw(request, next);
    }
    return await chain();
  }

  async handle(rawReq, rawRes) {
    let parsedUrl;
    try {
      parsedUrl = new URL(rawReq.url || '/', 'http://127.0.0.1');
    } catch {
      const text = Buffer.from(JSON.stringify({ detail: '请求地址无效' }), 'utf8');
      rawRes.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(text.length) });
      rawRes.end(text);
      return;
    }
    const request = new Request(rawReq, rawRes, parsedUrl);
    try {
      const response = await this.dispatch(request);
      await request.drainUnread();
      if (response && typeof response.send === 'function') {
        await response.send(request, rawRes);
      } else {
        await new JSONResponse(response).send(request, rawRes);
      }
    } catch (error) {
      await request.drainUnread();
      if (!rawRes.headersSent) {
        const text = Buffer.from(error?.stack ? 'Internal Server Error' : 'Internal Server Error', 'utf8');
        rawRes.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(text.length) });
        rawRes.end(text);
      } else if (!rawRes.writableEnded) {
        rawRes.end();
      }
    }
  }
}

const BASE64_URL = /^[+/_a-zA-Z0-9-]*={0,2}$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function identityHeader(request, name) {
  const encoded = request.headers.get(`${name}-b64`);
  if (encoded === null || encoded === undefined) return request.headers.get(name);
  if (!BASE64_URL.test(encoded) || encoded.replace(/=+$/, '').length % 4 === 1) {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
  const buf = Buffer.from(encoded, 'base64');
  if (buf.toString('base64url') !== encoded.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')) {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
  try {
    return UTF8_DECODER.decode(buf);
  } catch {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
}

export function decodeIdentityHeader(request, name) {
  if (!request?.headers || typeof request.headers.get !== 'function') return '';
  try {
    return String(identityHeader(request, name) || '').trim();
  } catch {
    return String(request.headers.get(name) || '').trim();
  }
}

export function extractRequestIdentity(request) {
  return {
    hostSessionId: decodeIdentityHeader(request, 'x-autoskill-host-session'),
    taskSessionId: decodeIdentityHeader(request, 'x-autoskill-session'),
    agentId: decodeIdentityHeader(request, 'x-autoskill-agent-id'),
    bindingId: String(request?.headers?.get?.('x-autoskill-workflow-binding') || '').trim(),
    projectId: decodeIdentityHeader(request, 'x-autoskill-project-id'),
  };
}

export function pageResult(items, total, offset) {
  const hasMore = offset + items.length < total;
  return {
    items,
    total,
    has_more: hasMore,
    next_offset: hasMore ? offset + items.length : null,
  };
}
