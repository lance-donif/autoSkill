// Serve a fresh dashboard entry and a content-versioned module graph after upgrades.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { canonicalPath, isDirectory, isFile, isInside } from '../files.mts';
import { acceptsGzip, HTMLResponse, isCompressibleType, MIME_TYPES, MIN_GZIP_BYTES, Response } from './http.mts';
import { etagMatches } from './http-cache.mts';

interface StaticAssetEntry {
  raw: Buffer;
  gzip: Buffer | null;
  mediaType: string;
}

interface HtmlBufferEntry {
  raw: Buffer;
  gzip: Buffer | null;
}

interface UiRequest {
  method: string;
  headers: { get(name: string, fallback?: string): string | undefined };
  query_params: { getlist(name: string): string[] };
}

interface UiApp {
  state: { role?: string };
  apiRoute(path: string, options: { methods: string[]; includeInSchema: boolean }, handler: (request: UiRequest) => unknown): unknown;
  mount(prefix: string, handler: (subPath: string, request: UiRequest) => unknown, options: { name: string }): unknown;
}

const TypedResponse = Response as unknown as new (
  content: Buffer | string | Uint8Array,
  options?: { status_code?: number; media_type?: string | null; headers?: Record<string, string> },
) => unknown;

const TypedHTMLResponse = HTMLResponse as unknown as new (
  html: Buffer | string,
  options?: { status_code?: number; headers?: Record<string, string> },
) => unknown;

const TypedMimeTypes = MIME_TYPES as Record<string, string>;

const STATIC_CACHE = new Map<string, StaticAssetEntry>();

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) results.push(full);
    }
  };
  walk(dir);
  return results;
}

export function _inventory(directory: string): [string, Record<string, string>] {
  const root = resolve(directory);
  const digest = createHash('sha256');
  const hashes: Record<string, string> = {};
  const files = walkFiles(root).sort((a, b) => relative(root, a).replaceAll('\\', '/').localeCompare(relative(root, b).replaceAll('\\', '/')));
  for (const file of files) {
    const name = relative(root, file).replaceAll('\\', '/');
    const checksum = createHash('sha256').update(readFileSync(file));
    const hex = checksum.digest('hex');
    hashes[name] = hex;
    digest.update(Buffer.from(name, 'utf8'));
    digest.update(Buffer.from([0]));
    digest.update(Buffer.from(hex, 'hex'));
  }
  return [digest.digest('hex'), hashes];
}

export function uiRevision(directory: string): string {
  return _inventory(directory)[0];
}

function resolveStaticFile(root: string, subPath: string, htmlFallback = false): string | null {
  const clean = String(subPath || '/').replace(/^\/+/, '');
  let realRoot: string;
  try {
    realRoot = canonicalPath(root);
  } catch {
    return null;
  }
  const candidate = resolve(realRoot, clean || (htmlFallback ? 'index.html' : ''));
  if (!isInside(realRoot, candidate)) return null;
  const resolveInside = (path: string): string | null => {
    try {
      const real = canonicalPath(path);
      return isInside(realRoot, real) ? real : null;
    } catch {
      return null;
    }
  };
  if (isFile(candidate)) return resolveInside(candidate);
  if (htmlFallback && isDirectory(candidate)) {
    const realDir = resolveInside(candidate);
    if (!realDir) return null;
    const idx = join(realDir, 'index.html');
    if (isFile(idx)) return resolveInside(idx);
  }
  return null;
}

function getCachedStaticAsset(file: string, expected: string): StaticAssetEntry | null {
  let cached = STATIC_CACHE.get(expected);
  if (!cached) {
    const raw = readFileSync(file);
    if (createHash('sha256').update(raw).digest('hex') !== expected) return null;
    const mediaType = TypedMimeTypes[extname(file).toLowerCase()] || 'application/octet-stream';
    const gzip = raw.length >= MIN_GZIP_BYTES && isCompressibleType(mediaType) ? gzipSync(raw) : null;
    cached = { raw, gzip, mediaType };
    STATIC_CACHE.set(expected, cached);
  }
  return cached;
}

function makeFreshStaticHandler(directory: string): (subPath: string, request: UiRequest) => unknown {
  const root = resolve(directory);
  return (subPath, request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new TypedResponse(Buffer.alloc(0), { status_code: 405, headers: { 'Cache-Control': 'no-store' } });
    }
    const file = resolveStaticFile(root, subPath, true);
    if (!file) {
      return new TypedResponse('Not Found', { status_code: 404, media_type: 'text/plain; charset=utf-8', headers: { 'Cache-Control': 'no-store' } });
    }
    const content = readFileSync(file);
    const mediaType = TypedMimeTypes[extname(file).toLowerCase()] || 'application/octet-stream';
    return new TypedResponse(content, {
      status_code: 200,
      media_type: mediaType,
      headers: { 'Cache-Control': 'no-store' },
    });
  };
}

function makeVersionedStaticHandler(directory: string, hashes: Record<string, string>): (subPath: string, request: UiRequest) => unknown {
  const root = canonicalPath(directory);
  const prewarmed = new Map<string, StaticAssetEntry>();
  for (const [rel, expected] of Object.entries(hashes)) {
    const file = resolveStaticFile(root, rel, false);
    if (!file) continue;
    try {
      const entry = getCachedStaticAsset(file, expected);
      if (entry) prewarmed.set(rel, entry);
    } catch {
      // Ignore unreadable asset during prewarm; request path returns 404.
    }
  }
  return (subPath, request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new TypedResponse(Buffer.alloc(0), { status_code: 405, headers: { 'Cache-Control': 'no-store' } });
    }
    const clean = String(subPath || '').replace(/^\/+/, '');
    const file = resolveStaticFile(root, clean, false);
    if (!file) {
      return new TypedResponse(Buffer.alloc(0), { status_code: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const rel = relative(root, file).replaceAll('\\', '/');
    const expected = hashes[rel];
    const entry = expected ? prewarmed.get(rel) : null;
    if (!entry) {
      return new TypedResponse(Buffer.alloc(0), { status_code: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const tag = `"${expected}"`;
    const headers: Record<string, string> = { 'Cache-Control': 'public, max-age=31536000, immutable', ETag: tag };
    if (entry.gzip) headers.Vary = 'Accept-Encoding';
    if (etagMatches(request.headers.get('if-none-match', ''), tag)) {
      return new TypedResponse(Buffer.alloc(0), { status_code: 304, headers });
    }
    const useGzip = Boolean(entry.gzip) && acceptsGzip(request.headers.get('accept-encoding', ''));
    const payload = (useGzip && entry.gzip) ? entry.gzip : entry.raw;
    if (useGzip && entry.gzip) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(payload.length);
    return new TypedResponse(request.method === 'HEAD' ? Buffer.alloc(0) : payload, {
      status_code: 200,
      media_type: entry.mediaType,
      headers,
    });
  };
}

function buildHtmlBuffers(text: string): HtmlBufferEntry {
  const raw = Buffer.from(text, 'utf8');
  const gzip = raw.length >= MIN_GZIP_BYTES ? gzipSync(raw) : null;
  return { raw, gzip };
}

function inlineIndexStyles(dir: string, html: string, prefix: string): string {
  const cssLinkRe = /^[ \t]*<link\s+rel="stylesheet"\s+href="\/css\/([^"]+)"\s*>\n?/gm;
  const chunks: string[] = [];
  for (const match of html.matchAll(cssLinkRe)) {
    const cssFile = resolveStaticFile(dir, `css/${match[1]}`, false);
    if (!cssFile) return html.replaceAll('href="/css/', `href="${prefix}/css/`);
    chunks.push(readFileSync(cssFile, 'utf8').trimEnd());
  }
  if (!chunks.length) return html.replaceAll('href="/css/', `href="${prefix}/css/`);
  let replaced = false;
  return html.replace(cssLinkRe, () => {
    if (replaced) return '';
    replaced = true;
    return `  <style data-autoskill-css>\n${chunks.join('\n')}\n  </style>\n`;
  });
}

export function mountUi(app: UiApp, directory: string): string | null {
  const dir = String(directory);
  if (!isDirectory(dir)) return null;
  const [revision, hashes] = _inventory(dir);
  const prefix = `/_ui/${revision}`;
  let html = readFileSync(join(dir, 'index.html'), 'utf8');
  html = inlineIndexStyles(resolve(dir), html, prefix)
    .replaceAll('href="/js/', `href="${prefix}/js/`)
    .replaceAll('href="/vendor/', `href="${prefix}/vendor/`)
    .replaceAll('src="/js/', `src="${prefix}/js/`);
  const extraShellPreloads = ['workspace-events.js', 'run-launcher.js', 'start-operation.js']
    .filter((name) => hashes[`js/${name}`] && !html.includes(`/${name}"`))
    .map((name) => `  <link rel="modulepreload" href="${prefix}/js/${name}">`)
    .join('\n');
  if (extraShellPreloads) {
    html = html.replace('</head>', `${extraShellPreloads}\n</head>`);
  }
  if (app.state.role === 'center') {
    html = html.replace('<html ', '<html data-role="center" ');
  }
  const embeddedHtml = html.replace('<html ', '<html data-embed="true" ');
  const normalEntry = buildHtmlBuffers(html);
  const embeddedEntry = buildHtmlBuffers(embeddedHtml);

  const serveIndex = (request: UiRequest) => {
    const embedded = request.query_params.getlist('embed').slice(0, 1)[0] === '1';
    const entry = embedded ? embeddedEntry : normalEntry;
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (entry.gzip) headers.Vary = 'Accept-Encoding';
    const useGzip = Boolean(entry.gzip) && acceptsGzip(request.headers.get('accept-encoding', ''));
    const payload = (useGzip && entry.gzip) ? entry.gzip : entry.raw;
    if (useGzip && entry.gzip) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(payload.length);
    return new TypedHTMLResponse(request.method === 'HEAD' ? Buffer.alloc(0) : payload, { headers });
  };
  app.apiRoute('/', { methods: ['GET', 'HEAD'], includeInSchema: false }, serveIndex);
  app.apiRoute('/index.html', { methods: ['GET', 'HEAD'], includeInSchema: false }, serveIndex);

  app.mount(prefix, makeVersionedStaticHandler(dir, hashes), { name: 'ui-version' });
  app.mount('/', makeFreshStaticHandler(dir), { name: 'ui' });
  return revision;
}
