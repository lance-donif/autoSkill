// Serve a fresh dashboard entry and a content-versioned module graph after upgrades.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { isDirectory, isFile, isInside } from '../files.mjs';
import { acceptsGzip, HTMLResponse, isCompressibleType, MIME_TYPES, MIN_GZIP_BYTES, Response } from './http.mjs';
import { etagMatches } from './http-cache.mjs';

const STATIC_CACHE = new Map();

function walkFiles(dir) {
  const results = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) results.push(full);
    }
  };
  walk(dir);
  return results;
}

export function _inventory(directory) {
  const root = resolve(directory);
  const digest = createHash('sha256');
  const hashes = {};
  const files = walkFiles(root).sort((a, b) => relative(root, a).replaceAll('\\', '/').localeCompare(relative(root, b).replaceAll('\\', '/')));
  for (const file of files) {
    const name = relative(root, file).replaceAll('\\', '/');
    const checksum = createHash('sha256').update(readFileSync(file));
    hashes[name] = checksum.digest('hex');
    digest.update(Buffer.from(name, 'utf8'));
    digest.update(Buffer.from([0]));
    digest.update(Buffer.from(hashes[name], 'hex'));
  }
  return [digest.digest('hex'), hashes];
}

export function uiRevision(directory) {
  return _inventory(directory)[0];
}

function resolveStaticFile(root, subPath, htmlFallback = false) {
  const clean = String(subPath || '/').replace(/^\/+/, '');
  const candidate = resolve(root, clean || (htmlFallback ? 'index.html' : ''));
  if (!isInside(root, candidate)) return null;
  if (isFile(candidate)) return candidate;
  if (htmlFallback && isDirectory(candidate)) {
    const idx = join(candidate, 'index.html');
    if (isFile(idx)) return idx;
  }
  return null;
}

function getCachedStaticAsset(file, expected) {
  let cached = STATIC_CACHE.get(expected);
  if (!cached) {
    const raw = readFileSync(file);
    if (createHash('sha256').update(raw).digest('hex') !== expected) return null;
    const mediaType = MIME_TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
    const gzip = raw.length >= MIN_GZIP_BYTES && isCompressibleType(mediaType) ? gzipSync(raw) : null;
    cached = { raw, gzip, mediaType };
    STATIC_CACHE.set(expected, cached);
  }
  return cached;
}

function makeFreshStaticHandler(directory) {
  const root = resolve(directory);
  return (subPath, request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(Buffer.alloc(0), { status_code: 405, headers: { 'Cache-Control': 'no-store' } });
    }
    const file = resolveStaticFile(root, subPath, true);
    if (!file) {
      return new Response('Not Found', { status_code: 404, media_type: 'text/plain; charset=utf-8', headers: { 'Cache-Control': 'no-store' } });
    }
    const content = readFileSync(file);
    const mediaType = MIME_TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
    return new Response(content, {
      status_code: 200,
      media_type: mediaType,
      headers: { 'Cache-Control': 'no-store' },
    });
  };
}

function makeVersionedStaticHandler(directory, hashes) {
  const root = resolve(directory);
  const prewarmed = new Map();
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
      return new Response(Buffer.alloc(0), { status_code: 405, headers: { 'Cache-Control': 'no-store' } });
    }
    const clean = String(subPath || '').replace(/^\/+/, '');
    const file = resolveStaticFile(root, clean, false);
    if (!file) {
      return new Response(Buffer.alloc(0), { status_code: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const rel = relative(root, file).replaceAll('\\', '/');
    const expected = hashes[rel];
    const entry = expected ? prewarmed.get(rel) : null;
    if (!entry) {
      return new Response(Buffer.alloc(0), { status_code: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const tag = `"${expected}"`;
    const headers = { 'Cache-Control': 'public, max-age=31536000, immutable', ETag: tag };
    if (entry.gzip) headers.Vary = 'Accept-Encoding';
    if (etagMatches(request.headers.get('if-none-match', ''), tag)) {
      return new Response(Buffer.alloc(0), { status_code: 304, headers });
    }
    const useGzip = Boolean(entry.gzip) && acceptsGzip(request.headers.get('accept-encoding', ''));
    const payload = useGzip ? entry.gzip : entry.raw;
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(payload.length);
    return new Response(request.method === 'HEAD' ? Buffer.alloc(0) : payload, {
      status_code: 200,
      media_type: entry.mediaType,
      headers,
    });
  };
}

function buildHtmlBuffers(text) {
  const raw = Buffer.from(text, 'utf8');
  const gzip = raw.length >= MIN_GZIP_BYTES ? gzipSync(raw) : null;
  return { raw, gzip };
}

function inlineIndexStyles(dir, html, prefix) {
  const cssLinkRe = /^[ \t]*<link\s+rel="stylesheet"\s+href="\/css\/([^"]+)"\s*>\n?/gm;
  const chunks = [];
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

export function mountUi(app, directory) {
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

  const serveIndex = (request) => {
    const embedded = request.query_params.getlist('embed').slice(0, 1)[0] === '1';
    const entry = embedded ? embeddedEntry : normalEntry;
    const headers = { 'Cache-Control': 'no-store' };
    if (entry.gzip) headers.Vary = 'Accept-Encoding';
    const useGzip = Boolean(entry.gzip) && acceptsGzip(request.headers.get('accept-encoding', ''));
    const payload = useGzip ? entry.gzip : entry.raw;
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(payload.length);
    return new HTMLResponse(request.method === 'HEAD' ? Buffer.alloc(0) : payload, { headers });
  };
  app.apiRoute('/', { methods: ['GET', 'HEAD'], includeInSchema: false }, serveIndex);
  app.apiRoute('/index.html', { methods: ['GET', 'HEAD'], includeInSchema: false }, serveIndex);

  app.mount(prefix, makeVersionedStaticHandler(dir, hashes), { name: 'ui-version' });
  app.mount('/', makeFreshStaticHandler(dir), { name: 'ui' });
  return revision;
}

export const ui_revision = uiRevision;
export const mount_ui = mountUi;
