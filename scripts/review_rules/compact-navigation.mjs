// Find the compact dashboard's empty navigation slot paired with an automatic first grid row.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseDashboardEntry } from './browser-dashboard.mjs';

export const UI = 'skills/autoskill/app/ui';
const SHELL = '(?:div)?(?:#app(?:\\.shell)?|\\.shell(?:#app)?)';
const SIDE = '(?:aside)?(?:#side(?:\\.side)?|\\.side(?:#side)?)(?::empty)?';
const EMBED = '(?:(?:html)?(?::root)?\\[data-embed\\s*=\\s*["\']?true["\']?\\]\\s+)?';
const SELECTOR = new RegExp(`^${EMBED}(?:(?<shell>${SHELL})|(?:${SHELL}(?:\\s*>\\s*|\\s+))?${SIDE})$`);
const BRACE_OR_STRING = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[{}]/g;
const SLOTS = {
  'grid-template': 'row',
  'grid-template-rows': 'row',
  height: 'size',
  'block-size': 'size',
  'min-height': 'minimum',
  'min-block-size': 'minimum',
};

function countNewlines(text, start, end) {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function* iterBlocks(rawCss) {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, (m) => ' ' + '\n'.repeat(countNewlines(m, 0, m.length)));
  const parents = [];
  let start = 0;
  for (const match of css.matchAll(BRACE_OR_STRING)) {
    if (match[0] === '{') {
      let heading = css.slice(start, match.index).trim();
      if (heading.toLowerCase().startsWith('@media')) {
        heading = heading.toLowerCase().replace(/\s+/g, '').replace('@mediascreenand(', '@media(');
      }
      parents.push(heading);
    } else if (match[0] === '}') {
      const selectors = parents.pop() ?? '';
      yield {
        scope: [...parents],
        selectors,
        body: css.slice(start, match.index),
        firstLine: countNewlines(css, 0, start) + 1,
      };
    } else {
      continue;
    }
    start = match.index + match[0].length;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function* iterDeclarations(path, css, { inline = false } = {}) {
  for (const { scope, selectors, body, firstLine } of iterBlocks(css)) {
    if (scope.some((group) => group.startsWith('@mediaprint') && !group.includes(','))) {
      continue;
    }
    for (const rawSelector of selectors.split(',')) {
      const selector = rawSelector.trim();
      const match = SELECTOR.exec(selector);
      if (!match) continue;
      const embedded = selector.includes('data-embed');
      const slots = match.groups?.shell ? new Set(['row']) : new Set(['size', 'minimum']);
      const specificity = [
        (selector.match(/#/g) || []).length,
        (selector.match(/\./g) || []).length + (selector.match(/\[/g) || []).length + (selector.match(/:/g) || []).length,
        (selector.match(/\b(?:html|div|aside)\b/g) || []).length,
      ];
      for (const prop of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) {
        const slot = SLOTS[prop[1].toLowerCase()];
        if (!slot || !slots.has(slot)) continue;
        const propNameOffset = prop.index + prop[0].indexOf(prop[1]);
        const line = firstLine + countNewlines(body, 0, propNameOffset);
        const rawValue = prop[2].trim().toLowerCase();
        const important = /\s*!\s*important$/.exec(rawValue);
        const priority = [important ? 1 : 0, inline ? 1 : 0, ...specificity];
        yield {
          scope,
          embedded,
          priority,
          slot,
          value: important ? rawValue.slice(0, important.index) : rawValue,
          location: [path, line],
        };
      }
    }
  }
}

function comparePriority(a, b) {
  for (let i = 0; i < a.priority.length; i += 1) {
    if (a.priority[i] !== b.priority[i]) return a.priority[i] - b.priority[i];
  }
  return 0;
}

function hasLength(value) {
  const num = /^(\d*\.?\d+)(?:[a-z]+|%)$/.exec(value);
  return Boolean(num && Number.parseFloat(num[1]) > 0) || /^(?:calc|clamp|max|min|var)\(/.test(value);
}

function scopeMatches(prefix, full) {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function unreservedRows(sheets, inlineStyles = []) {
  const declarations = [];
  for (const [path, css] of sheets) {
    declarations.push(...iterDeclarations(path, css));
  }
  for (const [path, css] of inlineStyles) {
    declarations.push(...iterDeclarations(path, css, { inline: true }));
  }
  declarations.sort(comparePriority);

  const modeMap = new Map();
  for (const d of declarations) {
    if (d.slot !== 'row') continue;
    const isCompact = d.embedded || d.scope.some((g) => g.includes('max-width') || /\bwidth\s*</.test(g));
    if (!isCompact) continue;
    const key = JSON.stringify([d.scope, d.embedded]);
    if (!modeMap.has(key)) modeMap.set(key, { scope: d.scope, embedded: d.embedded });
  }

  const locations = new Map();
  for (const { scope, embedded } of modeMap.values()) {
    const active = {};
    for (const d of declarations) {
      if (scopeMatches(d.scope, scope) && (!d.embedded || embedded)) {
        active[d.slot] = d;
      }
    }
    const row = active.row;
    const reserved = ['size', 'minimum'].some((slot) => active[slot] && hasLength(active[slot].value));
    if (row && /^auto(?:\s|\/|$)/.test(row.value) && !reserved) {
      locations.set(`${row.location[0]}\0${row.location[1]}`, row.location);
    }
  }
  return [...locations.values()].sort((a, b) => (a[0] !== b[0] ? a[0].localeCompare(b[0]) : a[1] - b[1]));
}

function safeInside(rootDir, target) {
  const base = resolve(rootDir);
  const full = resolve(target);
  return full === base || full.startsWith(base + (process.platform === 'win32' ? '\\' : '/')) || full.startsWith(base + '/');
}

function entryStyles(root, entry) {
  const parsed = parseDashboardEntry(readFileSync(entry, 'utf8'));
  if (!parsed.emptyNavigation) return { sheets: [], inline: [] };
  const name = relative(root, entry).replaceAll('\\', '/');
  const sheets = [];
  for (const sheet of parsed.stylesheets) {
    let origin;
    let css;
    if (sheet.href) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(sheet.href) || sheet.href.startsWith('//')) continue;
      const pathname = sheet.href.split('?')[0].split('#')[0];
      const path = pathname.startsWith('/')
        ? resolve(root, UI, pathname.replace(/^\/+/, ''))
        : resolve(dirname(entry), pathname);
      if (!safeInside(root, path) || !existsSync(path) || !statSync(path).isFile()) continue;
      origin = relative(root, path).replaceAll('\\', '/');
      css = readFileSync(path, 'utf8');
    } else {
      origin = name;
      css = '\n'.repeat(sheet.line - 1) + sheet.css;
    }
    const media = sheet.media.trim().toLowerCase();
    if (media && media !== 'screen' && media !== 'all') {
      css = `@media ${sheet.media} {${css}}`;
    }
    sheets.push([origin, css]);
  }
  const inline = parsed.inlineStyles.map(([element, style, line]) => [
    name,
    '\n'.repeat(line - 1) + `#${element} {${style}}`,
  ]);
  return { sheets, inline };
}

export function run(root) {
  const resolvedRoot = resolve(root);
  const entries = [join(resolvedRoot, UI, 'index.html')];
  const previewDir = join(resolvedRoot, 'preview');
  if (existsSync(previewDir)) {
    for (const file of readdirSync(previewDir).sort()) {
      if (file.endsWith('.html')) entries.push(join(previewDir, file));
    }
  }
  const seen = new Set();
  const locations = new Map();
  for (const entry of entries) {
    if (!existsSync(entry)) continue;
    const layout = entryStyles(resolvedRoot, entry);
    const key = JSON.stringify(layout);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const loc of unreservedRows(layout.sheets, layout.inline)) {
      locations.set(`${loc[0]}\0${loc[1]}`, loc);
    }
  }
  return [...locations.values()]
    .sort((a, b) => (a[0] !== b[0] ? a[0].localeCompare(b[0]) : a[1] - b[1]))
    .map(([path, line]) => ({
      rule: 'compact-navigation',
      severity: 'error',
      path,
      line,
      message: '紧凑布局的首行随空导航展开。请在首屏为导航或网格首行预留高度。',
    }));
}
