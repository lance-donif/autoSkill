// Check the dashboard's local module and entry-asset graph without running the app.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isInside } from '../lib/path-utils.mts';

const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<string>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?<word>[\w$]+)|(?<other>\S)/g;
const ATTR_RE = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface Token {
  group: 'string' | 'word' | 'other';
  text: string;
  start: number;
}

interface StylesheetEntry {
  href: string;
  css: string;
  media: string;
  line: number;
}

export interface DashboardEntry {
  assets: Array<[string, number]>;
  stylesheets: StylesheetEntry[];
  inlineStyles: Array<[string, string, number]>;
  emptyNavigation: boolean;
}

interface BrowserDashboardFinding {
  rule: string;
  severity: string;
  path: string;
  line: number;
  message: string;
}

function unquoteJsString(literal: string): string {
  const quote = literal[0];
  const inner = literal.slice(1, -1);
  if (quote === '"') {
    return JSON.parse(literal) as string;
  }
  return inner.replace(/\\(.)/g, (_, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

function lineOfOffset(source: string, offset: number): number {
  let count = 1;
  for (let i = 0; i < offset; i += 1) {
    if (source.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function parseImports(source: string): Array<[string, number]> {
  const tokens: Token[] = [];
  for (const match of source.matchAll(TOKEN)) {
    const raw = match[0];
    if (!raw || raw.startsWith('//') || raw.startsWith('/*')) continue;
    tokens.push({
      group: match.groups?.string ? 'string' : match.groups?.word ? 'word' : 'other',
      text: raw,
      start: match.index ?? 0,
    });
  }
  const results: Array<[string, number]> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.group !== 'word' || (token.text !== 'import' && token.text !== 'export')) continue;
    const following = tokens.slice(index + 1);
    const first = following[0];
    if (!first || first.text === '.') continue;
    let specifier: Token | null = null;
    if (token.text === 'import' && first.group === 'string') {
      specifier = first;
    } else if (first.text === '(') {
      const second = following[1];
      if (second && second.group === 'string') {
        specifier = second;
      }
    } else {
      for (let offset = 0; offset < following.length - 1; offset += 1) {
        const part = following[offset];
        const nextPart = following[offset + 1];
        if (!part || part.text === ';') break;
        if (part.group === 'word' && part.text === 'from' && nextPart && nextPart.group === 'string') {
          specifier = nextPart;
          break;
        }
      }
    }
    if (specifier) {
      results.push([unquoteJsString(specifier.text), lineOfOffset(source, specifier.start)]);
    }
  }
  return results;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function parseDashboardEntry(html: string): DashboardEntry {
  const entry: DashboardEntry = {
    assets: [],
    stylesheets: [],
    inlineStyles: [],
    emptyNavigation: false,
  };
  let insideNavigation = false;
  let styleStart = -1;
  let styleMedia: string | null = null;
  let lastIndex = 0;
  const tagRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;

  for (const match of html.matchAll(tagRe)) {
    const matchIndex = match.index ?? 0;
    const textBetween = html.slice(lastIndex, matchIndex);
    if (insideNavigation && textBetween.trim()) {
      entry.emptyNavigation = false;
    }
    const rawTag = match[2] ?? '';
    if (styleMedia !== null && match[1] === '/' && rawTag.toLowerCase() === 'style') {
      entry.stylesheets.push({
        href: '',
        css: html.slice(styleStart, matchIndex),
        media: styleMedia,
        line: lineOfOffset(html, styleStart),
      });
      styleMedia = null;
      styleStart = -1;
    }
    lastIndex = matchIndex + match[0].length;
    if (match[0].startsWith('<!--')) continue;

    const closing = match[1] === '/';
    const tag = rawTag.toLowerCase();
    const line = lineOfOffset(html, matchIndex);
    if (closing) {
      if (tag === 'aside') insideNavigation = false;
      continue;
    }

    const attrs: Record<string, string> = {};
    const rawAttrs = match[3] ?? '';
    for (const attr of rawAttrs.matchAll(ATTR_RE)) {
      const attrName = attr[1];
      if (!attrName) continue;
      attrs[attrName.toLowerCase()] = attr[2] ?? attr[3] ?? attr[4] ?? '';
    }
    if (insideNavigation) entry.emptyNavigation = false;
    if (tag === 'aside' && attrs.id === 'side') {
      insideNavigation = true;
      entry.emptyNavigation = true;
    }
    if ((attrs.id === 'app' || attrs.id === 'side') && attrs.style) {
      entry.inlineStyles.push([attrs.id, attrs.style, line]);
    }
    if (tag === 'style' && !rawAttrs.trim().endsWith('/')) {
      styleMedia = attrs.media || '';
      styleStart = lastIndex;
    }
    if (tag === 'script' && attrs.src) {
      entry.assets.push([attrs.src, line]);
    }
    if (tag === 'link' && attrs.rel === 'stylesheet' && attrs.href) {
      entry.assets.push([attrs.href, line]);
      entry.stylesheets.push({ href: attrs.href, css: '', media: attrs.media || '', line });
    }
  }
  return entry;
}

function walkJs(dir: string): string[] {
  const files: string[] = [];
  if (!existsSync(dir)) return files;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      files.push(...walkJs(full));
    } else if (item.isFile() && item.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files.sort();
}

function isRelativeInside(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

export function run(root: string): BrowserDashboardFinding[] {
  const resolvedRoot = resolve(root);
  const ui = join(resolvedRoot, 'skills/autoskill/app/ui');
  const findings: BrowserDashboardFinding[] = [];
  const report = (file: string, line: number, message: string): void => {
    findings.push({
      rule: 'browser-dashboard-assets',
      severity: 'error',
      path: relative(resolvedRoot, file).replaceAll('\\', '/'),
      line,
      message,
    });
  };

  const entry = join(ui, 'index.html');
  if (!existsSync(entry) || !statSync(entry).isFile()) {
    report(entry, 1, '仪表盘入口不存在，无法打开页面');
    return findings;
  }

  const parsedEntry = parseDashboardEntry(readFileSync(entry, 'utf8'));
  for (const [value, line] of parsedEntry.assets) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(value, 'http://local.invalid');
    } catch {
      report(entry, line, `仪表盘入口资源不是可读取的本地文件：${value}`);
      continue;
    }
    const isRemote = /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//');
    const target = join(ui, parsedUrl.pathname.replace(/^\/+/, ''));
    if (isRemote || !isInside(ui, target) || !existsSync(target) || !statSync(target).isFile()) {
      report(entry, line, `仪表盘入口资源不是可读取的本地文件：${value}`);
    }
  }

  for (const file of walkJs(join(ui, 'js'))) {
    const source = readFileSync(file, 'utf8');
    for (const [value, line] of parseImports(source)) {
      if (!value.startsWith('./') && !value.startsWith('../')) {
        report(file, line, `浏览器模块需使用相对导入，保留整组界面资源版本：${value}`);
        continue;
      }
      const pathname = (value.split('?')[0] ?? '').split('#')[0] ?? '';
      const target = resolve(dirname(file), pathname);
      if (!isInside(ui, target) || !existsSync(target) || !statSync(target).isFile() || !isRelativeInside(ui, target)) {
        report(file, line, `浏览器导入目标不存在或不属于仪表盘：${value}`);
      }
    }
  }

  return findings;
}
