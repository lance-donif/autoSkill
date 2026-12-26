// Bind the dashboard's request types, multipart uploads, and responses to node:http.
import { createReadStream, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeader, ServerResponse } from 'node:http';
import { basename, extname } from 'node:path';
import { gzipSync } from 'node:zlib';

const INTEGER = /^[+-]?[0-9]+(?:\.0+)?$/;
const TRUE_VALUES = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

export type HeadersInput = Record<string, OutgoingHttpHeader | readonly string[] | undefined | null>;
export type OutHeaders = Record<string, OutgoingHttpHeader | undefined>;
export type HeaderOverride = Array<[string, string | number]> | null | undefined;

export interface ResponseOptions {
  status_code?: number;
  statusCode?: number | null;
  media_type?: string | null;
  mediaType?: string | null;
  headers?: HeadersInput;
}

export interface FileResponseOptions {
  status_code?: number;
  filename?: string | null;
  media_type?: string | null;
  mediaType?: string | null;
  headers?: HeadersInput;
}

export interface StreamingResponseOptions {
  status_code?: number;
  media_type?: string | null;
  headers?: HeadersInput;
}

export type StreamChunk = string | Buffer | Uint8Array;
export type StreamIterable = AsyncIterable<StreamChunk> | Iterable<StreamChunk>;
export type StreamSource = StreamIterable | ((req: Request) => StreamIterable);

export interface UploadedFile {
  isUpload: true;
  filename: string;
  contentType: string;
  size: number;
  data: Buffer;
  read: () => Buffer;
  close: () => Promise<void>;
}

export type FormFieldValue = string | UploadedFile;

export interface FormDataBag {
  get(key: string): FormFieldValue | null;
  get<T>(key: string, fallback: T): FormFieldValue | T;
  entries(): IterableIterator<[string, FormFieldValue]>;
}

export interface ValidationFault {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
}

export interface ParamSpec {
  type?: string;
  default?: unknown;
}

export interface RouteSchema {
  path?: Record<string, ParamSpec>;
  query?: Record<string, ParamSpec>;
  body?: ParamSpec;
}

export type BoundValues = {
  request: Request;
  body?: unknown;
  [key: string]: unknown;
};

export type RequestEndpoint = (request: Request) => unknown;
export type SchemaEndpoint = (values: BoundValues) => unknown;
export type MountHandler = (subPath: string, request: Request) => unknown;
export type Middleware = (request: Request, next: () => Promise<Response>) => Response | Promise<Response>;
export type ErrorConstructor = abstract new (...args: never[]) => Error;
export type ExceptionHandler = (request: Request, error: Error) => Response | Promise<Response>;

export interface ApiRouteOptions {
  methods?: string[];
  includeInSchema?: boolean;
  name?: string | null;
  schema?: RouteSchema | null;
}

interface CompiledPath {
  regex: RegExp;
  names: string[];
}

export interface RouteEntry extends CompiledPath {
  path: string;
  methods: Set<string>;
  includeInSchema: boolean;
  name: string;
  schema: RouteSchema | null;
  endpoint: RequestEndpoint | SchemaEndpoint;
}

interface MountEntry {
  prefix: string;
  handler: MountHandler;
  name: string | null;
}

export interface RequestIdentity {
  hostSessionId: string;
  taskSessionId: string;
  agentId: string;
  bindingId: string;
  projectId: string;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  has_more: boolean;
  next_offset: number | null;
}

export const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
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
  status_code: number;
  statusCode: number;
  detail: unknown;
  headers: HeadersInput;

  constructor(statusCode: number, detail: unknown = null, headers: HeadersInput | null = null) {
    super(typeof detail === 'string' ? detail : `HTTP ${statusCode}`);
    this.name = 'HttpException';
    this.status_code = statusCode;
    this.statusCode = statusCode;
    this.detail = detail ?? '';
    this.headers = headers || {};
  }
}

export class Response {
  status_code: number;
  media_type: string | null;
  headers: HeadersInput;
  content: Buffer;

  constructor(
    content: string | Buffer | Uint8Array | null | undefined = '',
    { status_code = 200, statusCode = null, media_type = null, mediaType = null, headers = {} }: ResponseOptions = {},
  ) {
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

  send(req: Request, res: ServerResponse, headerOverride: HeaderOverride = null): void | Promise<void> {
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
  constructor(data: unknown, options: ResponseOptions = {}) {
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    super(body, { ...options, media_type: options.media_type ?? options.mediaType ?? 'application/json; charset=utf-8' });
  }
}

export class HTMLResponse extends Response {
  constructor(html: string | Buffer | Uint8Array, options: ResponseOptions = {}) {
    super(html, { ...options, media_type: options.media_type ?? options.mediaType ?? 'text/html; charset=utf-8' });
  }
}

export class FileResponse extends Response {
  path: string;
  filename: string | null;

  constructor(
    filePath: string,
    { status_code = 200, filename = null, media_type = null, mediaType = null, headers = {} }: FileResponseOptions = {},
  ) {
    super(Buffer.alloc(0), { status_code, media_type: mediaType ?? media_type, headers });
    this.path = String(filePath);
    this.filename = filename;
    if (!this.media_type) {
      this.media_type = MIME_TYPES[extname(this.path).toLowerCase()] || 'application/octet-stream';
    }
  }

  override async send(req: Request, res: ServerResponse, headerOverride: HeaderOverride = null): Promise<void> {
    let st: Stats;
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
      const firstRange = rangeHeader.slice('bytes='.length).split(',')[0] ?? '';
      const spec = firstRange.trim();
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

function pipeFile(filePath: string, res: ServerResponse, opts?: { start: number; end: number }): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath, opts);
    let settled = false;
    const finishWith = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      res.removeListener('close', onClose);
      res.removeListener('finish', onFinish);
      fn();
    };
    const onClose = (): void => {
      stream.destroy();
      finishWith(() => resolvePromise());
    };
    const onFinish = (): void => finishWith(() => resolvePromise());
    stream.on('error', (error: Error) => finishWith(() => rejectPromise(error)));
    res.once('close', onClose);
    res.once('finish', onFinish);
    stream.pipe(res);
  });
}

export class StreamingResponse extends Response {
  streamSource: StreamSource;

  constructor(
    streamFactoryOrIterable: StreamSource,
    { status_code = 200, media_type = 'text/event-stream', headers = {} }: StreamingResponseOptions = {},
  ) {
    super(Buffer.alloc(0), { status_code, media_type, headers });
    this.streamSource = streamFactoryOrIterable;
  }

  override async send(req: Request, res: ServerResponse, headerOverride: HeaderOverride = null): Promise<void> {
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
        if (!ok) {
          if (req.isDisconnected() || res.destroyed || res.writableEnded) break;
          const canContinue = await new Promise<boolean>((resolve) => {
            const cleanup = (): void => {
              res.off('drain', onDrain);
              res.off('close', onClose);
              res.off('error', onError);
            };
            const onDrain = (): void => { cleanup(); resolve(true); };
            const onClose = (): void => { cleanup(); resolve(false); };
            const onError = (): void => { cleanup(); resolve(false); };
            res.once('drain', onDrain);
            res.once('close', onClose);
            res.once('error', onError);
          });
          if (!canContinue) break;
        }
      }
    } catch {
      // Client disconnects abort streams cleanly.
    } finally {
      try {
        const closable = iterator as { return?: () => unknown } | null | undefined;
        await closable?.return?.();
      } catch {
        // Ignore iterator cleanup errors.
      }
      if (!res.writableEnded) res.end();
    }
  }
}

export class HeaderBag {
  _map: Map<string, string>;

  constructor(rawHeaders?: IncomingHttpHeaders | HeadersInput) {
    this._map = new Map();
    for (const [k, v] of Object.entries(rawHeaders || {})) {
      if (v === undefined || v === null) continue;
      this._map.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
    }
  }

  get(name: string): string | null;
  get(name: string, fallback: string): string;
  get<T>(name: string, fallback: T): string | T;
  get(name: string, fallback: unknown = null): unknown {
    const val = this._map.get(String(name).toLowerCase());
    return val === undefined ? fallback : val;
  }

  has(name: string): boolean {
    return this._map.has(String(name).toLowerCase());
  }
}

export class QueryParams {
  _params: URLSearchParams;

  constructor(searchParams: URLSearchParams) {
    this._params = searchParams;
  }

  get(name: string): string | null;
  get(name: string, fallback: string): string;
  get<T>(name: string, fallback: T): string | T;
  get(name: string, fallback: unknown = null): unknown {
    const val = this._params.get(name);
    return val === null ? fallback : val;
  }

  getlist(name: string): string[] {
    return this._params.getAll(name);
  }

  has(name: string): boolean {
    return this._params.has(name);
  }

  entries(): IterableIterator<[string, string]> {
    return this._params.entries();
  }
}

export interface RequestUrl {
  scheme: string;
  path: string;
  query: string;
  href: string;
}

export class Request {
  _req: IncomingMessage;
  _res: ServerResponse;
  method: string;
  url: RequestUrl;
  headers: HeaderBag;
  path_params: Record<string, string>;
  pathParams: Record<string, string>;
  query_params: QueryParams;
  queryParams: QueryParams;
  client: { host: string } | null;
  state: Record<string, unknown>;
  _body: Buffer | null;
  _bodyConsumed: boolean;
  _disconnected: boolean;

  constructor(
    rawReq: IncomingMessage,
    rawRes: ServerResponse,
    parsedUrl: URL,
    pathParams: Record<string, string> = {},
  ) {
    this._req = rawReq;
    this._res = rawRes;
    this.method = (rawReq.method || 'GET').toUpperCase();
    const remote = String(rawReq.socket?.remoteAddress || '');
    const normalizedIp = remote.startsWith('::ffff:') ? remote.slice(7) : remote;
    const isTls = Boolean((rawReq.socket as { encrypted?: boolean } | undefined)?.encrypted);
    const trustProxy = process.env.AUTOSKILL_TRUST_PROXY === '1'
      || normalizedIp === '127.0.0.1'
      || normalizedIp === '::1';
    const rawFwdProto = String(rawReq.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase() ?? '';
    const scheme = isTls
      ? 'https'
      : (trustProxy && (rawFwdProto === 'http' || rawFwdProto === 'https') ? rawFwdProto : 'http');
    const rawHost = rawReq.headers.host || '127.0.0.1';
    this.url = {
      scheme,
      path: parsedUrl.pathname,
      query: parsedUrl.search.replace(/^\?/, ''),
      href: `${scheme}://${rawHost}${rawReq.url || '/'}`,
    };
    this.headers = new HeaderBag(rawReq.headers);
    this.path_params = { ...pathParams };
    this.pathParams = this.path_params;
    this.query_params = new QueryParams(parsedUrl.searchParams);
    this.queryParams = this.query_params;
    this.client = normalizedIp ? { host: normalizedIp } : null;
    this.state = {};
    this._body = null;
    this._bodyConsumed = false;
    this._disconnected = false;
    const markClosed = (): void => {
      this._disconnected = true;
    };
    rawReq.on('aborted', markClosed);
    rawReq.on('close', markClosed);
    rawRes.on('close', markClosed);
  }

  get request(): this {
    return this;
  }

  isDisconnected(): boolean {
    return this._disconnected || this._req.destroyed || this._res.destroyed || this._res.writableEnded;
  }

  async body(maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    if (this._body !== null) {
      if (this._body.length > maxBytes) {
        throw new HttpException(413, `请求体超过大小上限（最大 ${maxBytes} 字节）`);
      }
      return this._body;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of this._req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        this._bodyConsumed = true;
        this._res.setHeader('Connection', 'close');
        throw new HttpException(413, `请求体超过大小上限（最大 ${maxBytes} 字节）`);
      }
      chunks.push(buf);
    }
    this._body = Buffer.concat(chunks, total);
    this._bodyConsumed = true;
    return this._body;
  }

  async json(maxBytes = 16 * 1024 * 1024): Promise<unknown> {
    const buf = await this.body(maxBytes);
    if (!buf.length) throw new HttpException(400, '请求体不能为空');
    try {
      return JSON.parse(buf.toString('utf8')) as unknown;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ValueError(`JSON 解析失败：${message}`);
    }
  }

  async *stream(): AsyncGenerator<Buffer> {
    this._bodyConsumed = true;
    for await (const chunk of this._req) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  }

  async drainUnread(): Promise<void> {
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

  async form(
    {
      maxFiles = Infinity,
      maxFields = Infinity,
      maxFileSize = 32 * 1024 * 1024,
      maxBodyBytes = 64 * 1024 * 1024,
    }: { maxFiles?: number; maxFields?: number; maxFileSize?: number; maxBodyBytes?: number } = {},
  ): Promise<FormDataBag> {
    const contentType = this.headers.get('content-type', '');
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!match) throw new ValueError('multipart 请求缺少 boundary');
    const boundary = match[1] || match[2] || '';
    const buf = await this.body(maxBodyBytes);
    return parseMultipart(buf, boundary, { maxFiles, maxFields, maxFileSize });
  }
}

class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Error';
  }
}

function parseMultipart(
  body: Buffer,
  boundary: string,
  { maxFiles, maxFields, maxFileSize }: { maxFiles: number; maxFields: number; maxFileSize: number },
): FormDataBag {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const fields = new Map<string, FormFieldValue>();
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
    const name = nameMatch?.[1] ?? '';

    if (filenameMatch) {
      fileCount += 1;
      if (fileCount > maxFiles) {
        throw new ValueError(`最多只能上传 ${maxFiles} 个文件`);
      }
      if (payload.length > maxFileSize) {
        throw new ValueError(`上传文件超过大小上限（最大 ${Math.round(maxFileSize / (1024 * 1024))} MiB）`);
      }
      const data = Buffer.from(payload);
      fields.set(name, {
        isUpload: true,
        filename: filenameMatch[1] ?? '',
        contentType: ctMatch?.[1]?.trim() || 'application/octet-stream',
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
    get(key: string, fallback: unknown = null): unknown {
      return fields.has(key) ? (fields.get(key) ?? fallback) : fallback;
    },
    entries(): IterableIterator<[string, FormFieldValue]> {
      return fields.entries();
    },
  } as FormDataBag;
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

export function isCompressibleType(contentType: unknown): boolean {
  if (!contentType) return false;
  const base = (String(contentType).split(';', 1)[0] ?? '').trim().toLowerCase();
  return COMPRESSIBLE_TYPES.has(base);
}

export function acceptsGzip(acceptEncoding: unknown): boolean {
  if (!acceptEncoding) return false;
  for (const part of String(acceptEncoding).split(',')) {
    const [token = '', ...params] = part.trim().toLowerCase().split(';');
    if (token.trim() !== 'gzip') continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    if (qParam && Number.parseFloat(qParam.slice(2)) === 0) return false;
    return true;
  }
  return false;
}

function hasHeader(headers: OutHeaders, targetLower: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === targetLower);
}

function getHeader(headers: OutHeaders, targetLower: string): OutgoingHttpHeader | null {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === targetLower);
  return key ? (headers[key] ?? null) : null;
}

function setHeader(headers: OutHeaders, name: string, value: string | number): void {
  const targetLower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === targetLower && existing !== name) delete headers[existing];
  }
  headers[name] = String(value);
}

function appendVary(headers: OutHeaders, field: string): void {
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

function buildOutHeaders(baseHeaders: HeadersInput | null | undefined, overrideList: HeaderOverride): OutHeaders {
  const out: OutHeaders = {};
  for (const [k, v] of Object.entries(baseHeaders || {})) {
    if (v !== undefined && v !== null) {
      out[k] = Array.isArray(v) ? [...v] : (v as OutgoingHttpHeader);
    }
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

function fault(
  kind: string,
  location: Array<string | number>,
  message: string,
  value: unknown,
  ctx: Record<string, unknown> | null = null,
): ValidationFault {
  const item: ValidationFault = { type: kind, loc: location, msg: message, input: value };
  if (ctx) item.ctx = ctx;
  return item;
}

function parseScalar(
  name: string,
  source: string,
  spec: ParamSpec,
  rawValue: string | null | undefined,
): [unknown, ValidationFault | null] {
  const loc = [source, name];
  if (rawValue === undefined || rawValue === null) {
    if (Object.hasOwn(spec, 'default')) return [spec.default, null];
    return [null, fault('missing', loc, 'Field required', null)];
  }
  if (spec.type === 'int') {
    const text = String(rawValue).trim();
    if (INTEGER.test(text)) {
      const parsed = Number.parseInt(text.split('.', 1)[0] ?? '', 10);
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

async function parseBodyObject(request: Request, spec: ParamSpec): Promise<[unknown, ValidationFault | null]> {
  const raw = await request.body();
  if (!raw.length) {
    if (Object.hasOwn(spec, 'default')) return [spec.default, null];
    return [null, fault('missing', ['body'], 'Field required', null)];
  }
  const media = (request.headers.get('content-type', '').split(';', 1)[0] ?? '').trim().toLowerCase();
  let value: unknown;
  if (!media || media === 'application/json' || (media.startsWith('application/') && media.endsWith('+json'))) {
    try {
      value = JSON.parse(raw.toString('utf8')) as unknown;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return [null, fault('json_invalid', ['body', 0], 'JSON decode error', {}, { error: message })];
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

function compilePath(path: string): CompiledPath {
  const names: string[] = [];
  let regex = '^';
  let idx = 0;
  const paramRe = /\{(\w+)(?::(\w+))?\}/g;
  for (const match of path.matchAll(paramRe)) {
    const matchIndex = match.index ?? 0;
    regex += escapeRegex(path.slice(idx, matchIndex));
    names.push(match[1] ?? '');
    regex += match[2] === 'path' ? '(.*)' : '([^/]+)';
    idx = matchIndex + match[0].length;
  }
  regex += escapeRegex(path.slice(idx)) + '$';
  return { regex: new RegExp(regex), names };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class DashboardApp {
  lifespan: unknown;
  state: Record<string, unknown>;
  routes: RouteEntry[];
  staticRoutes: Map<string, RouteEntry[]>;
  paramRoutes: RouteEntry[];
  mounts: MountEntry[];
  middlewares: Middleware[];
  exceptionHandlers: Map<ErrorConstructor, ExceptionHandler>;

  constructor({ lifespan = null }: { lifespan?: unknown } = {}) {
    this.lifespan = lifespan;
    this.state = {};
    this.routes = [];
    this.staticRoutes = new Map();
    this.paramRoutes = [];
    this.mounts = [];
    this.middlewares = [];
    this.exceptionHandlers = new Map();
    this.exceptionHandlers.set(HttpException, (_req, error) => {
      const httpError = error as HttpException;
      if (httpError.status_code < 200 || httpError.status_code === 204 || httpError.status_code === 304) {
        return new Response(Buffer.alloc(0), { status_code: httpError.status_code, headers: httpError.headers });
      }
      return new JSONResponse({ detail: httpError.detail }, { status_code: httpError.status_code, headers: httpError.headers });
    });
  }

  addExceptionHandler(errorType: ErrorConstructor, handler: ExceptionHandler): void {
    this.exceptionHandlers.set(errorType, handler);
  }

  addMiddleware(middleware: Middleware): void {
    this.middlewares.push(middleware);
  }

  mount(prefix: string, handler: MountHandler, { name = null }: { name?: string | null } = {}): void {
    const clean = prefix === '/' ? '/' : prefix.replace(/\/+$/, '');
    this.mounts.push({ prefix: clean, handler, name });
  }

  apiRoute(path: string, options: ApiRouteOptions | null | undefined, endpoint: RequestEndpoint | SchemaEndpoint): RequestEndpoint | SchemaEndpoint {
    const { methods = ['GET'], includeInSchema = true, name = null, schema = null } = options ?? {};
    const compiled = compilePath(path);
    const methodSet = new Set(methods.map((m) => m.toUpperCase()));
    const route: RouteEntry = {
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

  get(path: string, endpoint: RequestEndpoint): RequestEndpoint;
  get(path: string, schema: RouteSchema, endpoint: SchemaEndpoint): SchemaEndpoint;
  get(path: string, schemaOrEndpoint: RouteSchema | RequestEndpoint, maybeEndpoint: SchemaEndpoint | null = null): RequestEndpoint | SchemaEndpoint {
    return this._register(['GET', 'HEAD'], path, schemaOrEndpoint, maybeEndpoint);
  }

  post(path: string, endpoint: RequestEndpoint): RequestEndpoint;
  post(path: string, schema: RouteSchema, endpoint: SchemaEndpoint): SchemaEndpoint;
  post(path: string, schemaOrEndpoint: RouteSchema | RequestEndpoint, maybeEndpoint: SchemaEndpoint | null = null): RequestEndpoint | SchemaEndpoint {
    return this._register('POST', path, schemaOrEndpoint, maybeEndpoint);
  }

  put(path: string, endpoint: RequestEndpoint): RequestEndpoint;
  put(path: string, schema: RouteSchema, endpoint: SchemaEndpoint): SchemaEndpoint;
  put(path: string, schemaOrEndpoint: RouteSchema | RequestEndpoint, maybeEndpoint: SchemaEndpoint | null = null): RequestEndpoint | SchemaEndpoint {
    return this._register('PUT', path, schemaOrEndpoint, maybeEndpoint);
  }

  patch(path: string, endpoint: RequestEndpoint): RequestEndpoint;
  patch(path: string, schema: RouteSchema, endpoint: SchemaEndpoint): SchemaEndpoint;
  patch(path: string, schemaOrEndpoint: RouteSchema | RequestEndpoint, maybeEndpoint: SchemaEndpoint | null = null): RequestEndpoint | SchemaEndpoint {
    return this._register('PATCH', path, schemaOrEndpoint, maybeEndpoint);
  }

  delete(path: string, endpoint: RequestEndpoint): RequestEndpoint;
  delete(path: string, schema: RouteSchema, endpoint: SchemaEndpoint): SchemaEndpoint;
  delete(path: string, schemaOrEndpoint: RouteSchema | RequestEndpoint, maybeEndpoint: SchemaEndpoint | null = null): RequestEndpoint | SchemaEndpoint {
    return this._register('DELETE', path, schemaOrEndpoint, maybeEndpoint);
  }

  _register(
    method: string | string[],
    path: string,
    schemaOrEndpoint: RouteSchema | RequestEndpoint,
    maybeEndpoint: SchemaEndpoint | null,
  ): RequestEndpoint | SchemaEndpoint {
    const hasSchema = typeof schemaOrEndpoint !== 'function';
    const schema = hasSchema ? schemaOrEndpoint : null;
    const endpoint = hasSchema ? maybeEndpoint : schemaOrEndpoint;
    if (!endpoint) throw new TypeError(`Route ${path} is missing an endpoint handler`);
    const methods = Array.isArray(method) ? method : [method];
    return this.apiRoute(path, { methods, schema }, endpoint);
  }

  _findExceptionHandler(error: unknown): ExceptionHandler | null {
    if (!error || typeof error !== 'object') return null;
    let proto: object | null = Object.getPrototypeOf(error) as object | null;
    while (proto && proto !== Object.prototype) {
      const ctor = (proto as { constructor?: ErrorConstructor }).constructor;
      if (ctor && this.exceptionHandlers.has(ctor)) {
        return this.exceptionHandlers.get(ctor) ?? null;
      }
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    return null;
  }

  async _bindAndInvoke(route: RouteEntry, request: Request): Promise<Response> {
    const schema = route.schema;
    if (!schema) {
      const result = await (route.endpoint as RequestEndpoint)(request);
      return result instanceof Response ? result : new JSONResponse(result);
    }
    const values: BoundValues = { request };
    const errors: ValidationFault[] = [];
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
    const result = await (route.endpoint as SchemaEndpoint)(values);
    return result instanceof Response ? result : new JSONResponse(result);
  }

  async _dispatchCore(request: Request): Promise<Response> {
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
      const params: Record<string, string> = {};
      route.names.forEach((name, idx) => {
        const raw = match[idx + 1] ?? '';
        try {
          params[name] = decodeURIComponent(raw);
        } catch {
          params[name] = raw;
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
        return (await mount.handler(reqPath, request)) as Response;
      }
      if (reqPath === mount.prefix || reqPath.startsWith(`${mount.prefix}/`)) {
        const subPath = reqPath.slice(mount.prefix.length) || '/';
        return (await mount.handler(subPath, request)) as Response;
      }
    }

    return new JSONResponse({ detail: 'Not Found' }, { status_code: 404 });
  }

  async dispatch(request: Request): Promise<Response> {
    const invoke = async (): Promise<Response> => {
      try {
        return await this._dispatchCore(request);
      } catch (error) {
        const handler = this._findExceptionHandler(error);
        if (handler) {
          return await handler(request, error instanceof Error ? error : new Error(String(error)));
        }
        throw error;
      }
    };

    let chain: () => Promise<Response> = invoke;
    for (let i = this.middlewares.length - 1; i >= 0; i -= 1) {
      const mw = this.middlewares[i];
      if (!mw) continue;
      const next = chain;
      chain = async () => await mw(request, next);
    }
    return await chain();
  }

  async handle(rawReq: IncomingMessage, rawRes: ServerResponse): Promise<void> {
    let parsedUrl: URL;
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
        const hasStack = error instanceof Error && Boolean(error.stack);
        const text = Buffer.from(hasStack ? 'Internal Server Error' : 'Internal Server Error', 'utf8');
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

export function identityHeader(request: Request, name: string): string | null {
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

export function decodeIdentityHeader(request: Request | null | undefined, name: string): string {
  if (!request?.headers || typeof request.headers.get !== 'function') return '';
  try {
    return String(identityHeader(request, name) || '').trim();
  } catch {
    return String(request.headers.get(name) || '').trim();
  }
}

export function extractRequestIdentity(request: Request | null | undefined): RequestIdentity {
  return {
    hostSessionId: decodeIdentityHeader(request, 'x-autoskill-host-session'),
    taskSessionId: decodeIdentityHeader(request, 'x-autoskill-session'),
    agentId: decodeIdentityHeader(request, 'x-autoskill-agent-id'),
    bindingId: String(request?.headers?.get?.('x-autoskill-workflow-binding') || '').trim(),
    projectId: decodeIdentityHeader(request, 'x-autoskill-project-id'),
  };
}

export function pageResult<T>(items: T[], total: number, offset: number): PageResult<T> {
  const hasMore = offset + items.length < total;
  return {
    items,
    total,
    has_more: hasMore,
    next_offset: hasMore ? offset + items.length : null,
  };
}
