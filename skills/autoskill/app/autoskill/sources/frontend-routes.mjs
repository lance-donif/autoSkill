import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.nuxt']);
const SCAN_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.vue', '.html', '.htm']);
const NEXT_PAGE_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs']);

export function normalizeRoutePath(routePath) {
  const raw = String(routePath ?? '').trim();
  if (!raw) return '/';
  const withoutQuery = raw.split(/[?#]/)[0];
  const segments = withoutQuery.split('/').filter(Boolean).map((segment) => {
    const catchAll = /^\[\[\.\.\.([^\]]+)\]\]$|^\[\.\.\.([^\]]+)\]$/.exec(segment);
    if (catchAll) return `*${catchAll[1] || catchAll[2]}`;
    const dynamic = /^\[([^\]]+)\]$/.exec(segment);
    if (dynamic) return `:${dynamic[1]}`;
    return segment;
  });
  return `/${segments.join('/')}`;
}

function extractComponentFromObject(block) {
  const importMatch = /component\s*:\s*\(\)\s*=>\s*import\(\s*['"`]([^'"`]+)['"`]\s*\)/.exec(block);
  if (importMatch) return basename(importMatch[1], extname(importMatch[1]));
  const directMatch = /component\s*:\s*([A-Za-z_$][\w$]*)/.exec(block);
  if (directMatch) return directMatch[1];
  const jsxMatch = /element\s*:\s*<\s*([A-Z][\w$]*)/.exec(block);
  if (jsxMatch) return jsxMatch[1];
  const reactCompMatch = /Component\s*:\s*([A-Za-z_$][\w$]*)/.exec(block);
  if (reactCompMatch) return reactCompMatch[1];
  return '';
}

function extractTitleFromObject(block) {
  const metaTitle = /meta\s*:\s*\{[^}]*title\s*:\s*['"`]([^'"`]+)['"`]/s.exec(block);
  if (metaTitle) return metaTitle[1].trim();
  const directTitle = /\btitle\s*:\s*['"`]([^'"`]+)['"`]/.exec(block);
  return directTitle ? directTitle[1].trim() : '';
}

function extractNameFromObject(block) {
  const nameMatch = /\bname\s*:\s*['"`]([^'"`]+)['"`]/.exec(block);
  return nameMatch ? nameMatch[1].trim() : '';
}

function scanObjectRoutes(code, filePath, framework) {
  const results = [];
  const objectRe = /\{[^{}]*\bpath\s*:\s*['"`]([^'"`]+)['"`][^{}]*(?:\{[^{}]*\}[^{}]*)?\}/gs;
  for (const match of code.matchAll(objectRe)) {
    const block = match[0];
    const rawPath = match[1].trim();
    if (!rawPath) continue;
    const component = extractComponentFromObject(block);
    const title = extractTitleFromObject(block);
    const name = extractNameFromObject(block);
    const detected = framework === 'auto'
      ? (block.includes('element:') || block.includes('Component:') ? 'react-router' : 'vue-router')
      : framework;
    results.push({
      route: normalizeRoutePath(rawPath),
      raw_path: rawPath,
      component,
      title,
      name,
      framework: detected,
      file: filePath,
      source: 'source',
    });
  }
  return results;
}

function scanReactJsxRoutes(code, filePath) {
  const results = [];
  const jsxRe = /<Route\b([^>]*?)\/?>/gs;
  for (const match of code.matchAll(jsxRe)) {
    const attrs = match[1];
    const pathMatch = /\bpath\s*=\s*['"`]([^'"`]+)['"`]/.exec(attrs);
    if (!pathMatch) continue;
    const rawPath = pathMatch[1].trim();
    const elemMatch = /\belement\s*=\s*\{\s*<\s*([A-Z][\w$]*)/.exec(attrs);
    const compMatch = /\b(?:component|Component)\s*=\s*\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(attrs);
    const titleMatch = /\btitle\s*=\s*['"`]([^'"`]+)['"`]/.exec(attrs);
    results.push({
      route: normalizeRoutePath(rawPath),
      raw_path: rawPath,
      component: elemMatch?.[1] || compMatch?.[1] || '',
      title: titleMatch?.[1]?.trim() || '',
      name: '',
      framework: 'react-router',
      file: filePath,
      source: 'source',
    });
  }
  return results;
}

function scanHtmlRoutes(code, filePath) {
  const results = [];
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(code);
  const pageTitle = titleMatch ? titleMatch[1].trim() : '';
  const dataRouteRe = /data-route\s*=\s*['"]([^'"]+)['"]/gi;
  for (const match of code.matchAll(dataRouteRe)) {
    results.push({
      route: normalizeRoutePath(match[1]),
      raw_path: match[1],
      component: filePath ? basename(filePath) : '',
      title: pageTitle,
      name: '',
      framework: 'html',
      file: filePath,
      source: 'source',
    });
  }
  if (results.length === 0 && (filePath || pageTitle)) {
    const stem = filePath ? basename(filePath, extname(filePath)) : 'index';
    const rawPath = stem === 'index' ? '/' : `/${stem}`;
    results.push({
      route: normalizeRoutePath(rawPath),
      raw_path: rawPath,
      component: filePath ? basename(filePath) : '',
      title: pageTitle,
      name: '',
      framework: 'html',
      file: filePath,
      source: 'source',
    });
  }
  return results;
}

export function extractRoutesFromText(code, options = {}) {
  const text = String(code ?? '');
  const filePath = options.filePath ?? '';
  const framework = options.framework ?? 'auto';
  const ext = extname(filePath).toLowerCase();

  if (framework === 'html' || ext === '.html' || ext === '.htm' || /<!doctype html|<html\b/i.test(text)) {
    return scanHtmlRoutes(text, filePath);
  }
  const objectRoutes = scanObjectRoutes(text, filePath, framework);
  const jsxRoutes = scanReactJsxRoutes(text, filePath);
  return mergeRoutes([...objectRoutes, ...jsxRoutes]);
}

function extractNextMetadata(code, fallbackName) {
  const exportMatch = /export\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(code);
  const titleMatch = /(?:metadata\s*=\s*\{[^}]*title\s*:\s*['"`]([^'"`]+)['"`]|<title[^>]*>([^<]+)<\/title>)/s.exec(code);
  return {
    component: exportMatch ? exportMatch[1] : fallbackName,
    title: (titleMatch?.[1] || titleMatch?.[2] || '').trim(),
  };
}

function walkFiles(dirPath, collected = []) {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return collected;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) walkFiles(full, collected);
    else if (entry.isFile()) collected.push(full);
  }
  return collected;
}

function nextRouteFromPagesFile(relPath) {
  const withoutExt = relPath.replace(/\.[^.]+$/, '');
  const segments = withoutExt.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments[0] === 'api') return null;
  if (segments[segments.length - 1].startsWith('_')) return null;
  if (segments[segments.length - 1] === 'index') segments.pop();
  return normalizeRoutePath(`/${segments.join('/')}`);
}

function nextRouteFromAppFile(relPath) {
  const file = basename(relPath, extname(relPath));
  if (file !== 'page') return null;
  const dir = relPath.split('/').slice(0, -1).filter((seg) => !/^\([^)]+\)$/.test(seg));
  return normalizeRoutePath(`/${dir.join('/')}`);
}

export function scanNextJsRoutes(rootDir) {
  const results = [];
  const candidates = [
    { dir: join(rootDir, 'pages'), mode: 'pages' },
    { dir: join(rootDir, 'src', 'pages'), mode: 'pages' },
    { dir: join(rootDir, 'app'), mode: 'app' },
    { dir: join(rootDir, 'src', 'app'), mode: 'app' },
  ];

  for (const { dir, mode } of candidates) {
    const files = walkFiles(dir);
    for (const full of files) {
      const ext = extname(full).toLowerCase();
      if (!NEXT_PAGE_EXTS.has(ext)) continue;
      const rel = relative(dir, full).replaceAll('\\', '/');
      const route = mode === 'pages' ? nextRouteFromPagesFile(rel) : nextRouteFromAppFile(rel);
      if (!route) continue;
      const content = readFileSync(full, 'utf8');
      const meta = extractNextMetadata(content, basename(full, ext));
      results.push({
        route,
        raw_path: route,
        component: meta.component,
        title: meta.title,
        name: '',
        framework: 'nextjs',
        file: relative(rootDir, full).replaceAll('\\', '/'),
        source: 'source',
      });
    }
  }
  return mergeRoutes(results);
}

function mergeRoutes(list) {
  const byRoute = new Map();
  for (const item of list) {
    const key = item.route;
    const existing = byRoute.get(key);
    if (!existing) {
      byRoute.set(key, { ...item });
      continue;
    }
    if (!existing.component && item.component) existing.component = item.component;
    if (!existing.title && item.title) existing.title = item.title;
    if (!existing.name && item.name) existing.name = item.name;
  }
  return [...byRoute.values()].sort((a, b) => a.route.localeCompare(b.route));
}

function safeStat(target) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

export function scanFrontendRoutes(target, options = {}) {
  if (target && typeof target === 'object' && typeof target.text === 'string') {
    const routes = extractRoutesFromText(target.text, { ...options, filePath: target.filePath ?? '', framework: target.framework ?? 'auto' });
    return { source: 'source', routes, count: routes.length };
  }
  const str = String(target ?? '');
  const info = options.raw ? null : safeStat(str);
  if (info?.isFile()) {
    const routes = extractRoutesFromText(readFileSync(str, 'utf8'), { ...options, filePath: str });
    return { source: 'source', routes, count: routes.length };
  }
  if (info?.isDirectory()) {
    const collected = [...scanNextJsRoutes(str)];
    for (const file of walkFiles(str)) {
      if (!SCAN_EXTS.has(extname(file).toLowerCase())) continue;
      const rel = relative(str, file).replaceAll('\\', '/');
      const extracted = extractRoutesFromText(readFileSync(file, 'utf8'), { ...options, filePath: rel });
      collected.push(...extracted);
    }
    const routes = mergeRoutes(collected);
    return { source: 'source', routes, count: routes.length };
  }
  const routes = extractRoutesFromText(str, options);
  return { source: 'source', routes, count: routes.length };
}
