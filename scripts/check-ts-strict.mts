#!/usr/bin/env node
// Zero-dependency TypeScript static checker for autoSkill (Node 24 + TypeScript 7.1.2).
// Enforces rules that cannot rely on typescript-eslint while TS 7.x peer support catches up:
//   1. NO_EXPLICIT_ANY        - Forbids explicit `any` type annotations / casts / generics.
//   2. NO_TS_SUPPRESSION      - Forbids TS ignore/nocheck directives.
//   3. NO_NON_ERASABLE_SYNTAX - Forbids `enum` / `namespace` (breaks Node 24 native .mts).
//   4. BROKEN_RELATIVE_IMPORT - Ensures local relative imports resolve to an existing file.
//
// Usage:
//   node scripts/check-ts-strict.mts
//   node scripts/check-ts-strict.mts --json
//   node scripts/check-ts-strict.mts --changed

import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const TARGET_DIRS = [
  'plugin',
  'scripts',
  'skills/autoskill/app/autoskill',
  'tests',
];
const IGNORE_SEGMENTS = new Set(['node_modules', '.git', 'vendor']);

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const CHANGED_ONLY = args.has('--changed');

interface Finding {
  rule: string;
  file: string;
  line: number;
  column: number;
  message: string;
}

function collectFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (IGNORE_SEGMENTS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(full, out);
    } else if (/\.(?:mts|ts)$/.test(entry)) {
      out.push(full);
    }
  }
}

export function unquoteGitPath(token: string): string {
  const trimmed = token.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  const escapes: Record<string, number> = {
    n: 0x0a,
    r: 0x0d,
    t: 0x09,
    b: 0x08,
    f: 0x0c,
    a: 0x07,
    v: 0x0b,
    '\\': 0x5c,
    '"': 0x22,
  };
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? '';
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
        continue;
      }
      const nxt = inner[i + 1] ?? '';
      if (Object.hasOwn(escapes, nxt)) {
        bytes.push(escapes[nxt] ?? 0);
        i += 1;
        continue;
      }
    }
    for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parsePorcelainTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === '\\') {
        i += 2;
        continue;
      }
      if (trimmed[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const rest = trimmed.slice(i);
    if (rest.startsWith(' -> ')) return unquoteGitPath(rest.slice(4));
    return unquoteGitPath(trimmed.slice(0, i));
  }
  const arrow = trimmed.indexOf(' -> ');
  return arrow >= 0 ? unquoteGitPath(trimmed.slice(arrow + 4)) : trimmed;
}

function getChangedFiles(): Set<string> | null {
  try {
    const output = execSync('git status --porcelain', { cwd: ROOT, encoding: 'utf8' });
    const set = new Set<string>();
    for (const line of output.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const target = parsePorcelainTarget(line.slice(3));
      if (/\.(?:mts|ts)$/.test(target)) {
        set.add(resolve(ROOT, target));
      }
    }
    return set;
  } catch {
    return null;
  }
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'of', 'else', 'do',
]);

// Strip string/regex literals, template literal text, and comments while preserving
// exact newlines, character offsets, and `${...}` template interpolation expressions.
export function maskCode(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  let canStartRegex = true;
  // Stack of brace depths for active `${...}` interpolations inside template literals.
  const templateBraceStack: number[] = [];

  const blank = (idx: number): void => {
    if (idx < n && source[idx] !== '\n') out[idx] = ' ';
  };

  const scanTemplateText = (): void => {
    while (i < n) {
      const c = source[i];
      if (c === '\\') {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (c === '`') {
        blank(i);
        i += 1;
        canStartRegex = false;
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        blank(i);
        blank(i + 1);
        i += 2;
        templateBraceStack.push(0);
        canStartRegex = true;
        return;
      }
      blank(i);
      i += 1;
    }
  };

  while (i < n) {
    const ch = source[i] ?? '';
    const next = source[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && source[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        blank(i);
        i += 1;
      }
      if (i < n) {
        blank(i);
        blank(i + 1);
        i += 2;
      }
      continue;
    }
    // Regex literal
    if (ch === '/' && canStartRegex) {
      blank(i);
      i += 1;
      let inCharClass = false;
      while (i < n) {
        const cur = source[i];
        if (cur === '\\') {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        if (cur === '\n') break;
        if (cur === '[') inCharClass = true;
        else if (cur === ']') inCharClass = false;
        else if (cur === '/' && !inCharClass) {
          blank(i);
          i += 1;
          while (i < n && /[a-zA-Z]/.test(source[i] ?? '')) {
            blank(i);
            i += 1;
          }
          break;
        }
        blank(i);
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    // Single/double quoted string literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      blank(i);
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        const cur = source[i];
        blank(i);
        i += 1;
        if (cur === quote) break;
      }
      canStartRegex = false;
      continue;
    }
    // Template literal
    if (ch === '`') {
      blank(i);
      i += 1;
      scanTemplateText();
      continue;
    }
    // Track braces for template interpolations
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] = (templateBraceStack[templateBraceStack.length - 1] ?? 0) + 1;
      }
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1] ?? 0;
        if (top === 0) {
          templateBraceStack.pop();
          blank(i);
          i += 1;
          scanTemplateText();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
      }
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[\w$]/.test(source[i] ?? '')) i += 1;
      const word = source.slice(start, i);
      let prev = start - 1;
      while (prev >= 0 && /\s/.test(source[prev] ?? '')) prev -= 1;
      canStartRegex = source[prev] !== '.' && REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }
    if (/\d/.test(ch)) {
      i += 1;
      while (i < n && /[\w.]/.test(source[i] ?? '')) i += 1;
      canStartRegex = false;
      continue;
    }
    if (ch === ')' || ch === ']') {
      canStartRegex = false;
      i += 1;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      canStartRegex = false;
      i += 2;
      continue;
    }
    canStartRegex = true;
    i += 1;
  }
  return out.join('');
}

function posToLineCol(source: string, index: number): { line: number; column: number } {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < index; i++) {
    if (source[i] === '\n') {
      line++;
      lastNl = i;
    }
  }
  return { line, column: index - lastNl };
}

const ANY_PATTERNS: ReadonlyArray<{ re: RegExp; message: string }> = [
  { re: /:\s*any\b/g, message: 'Forbidden explicit `: any` type annotation; use `unknown` or a concrete type.' },
  { re: /\bas\s+any\b/g, message: 'Forbidden `as any` type assertion; narrow `unknown` or define a type guard.' },
  { re: /<\s*any\s*>/g, message: 'Forbidden `<any>` generic or angle-bracket cast.' },
  { re: /\bany\s*\[\s*\]/g, message: 'Forbidden `any[]` array type; use `unknown[]` or a concrete element type.' },
  { re: /\b(?:Array|Promise|Set|ReadonlyArray)\s*<\s*any\b/g, message: 'Forbidden generic container parameterized with `any`.' },
  { re: /\b(?:Record|Map)\s*<[^,>]+,\s*any\b/g, message: 'Forbidden Record/Map value typed as `any`.' },
];

const NON_ERASABLE_PATTERNS: ReadonlyArray<{ re: RegExp; message: string }> = [
  { re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+[A-Za-z_]/gm, message: 'Forbidden `enum` (non-erasable syntax breaks Node 24 native .mts); use `as const` object + union type.' },
  { re: /^\s*(?:export\s+)?namespace\s+[A-Za-z_]/gm, message: 'Forbidden `namespace` (non-erasable syntax breaks Node 24 native .mts); use ES modules.' },
];

const IMPORT_RE = /(?:from\s+|import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\1/g;

function checkFile(file: string): Finding[] {
  const findings: Finding[] = [];
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const source = readFileSync(file, 'utf8');
  const masked = maskCode(source);

  // 1. Forbidden TS ignore / nocheck directives in comments
  const lines = source.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const text = lines[idx] ?? '';
    const suppressRe = new RegExp('@ts' + '-(ignore|nocheck)\\b');
    const m = text.match(suppressRe);
    if (m) {
      findings.push({
        rule: 'NO_TS_SUPPRESSION',
        file: rel,
        line: idx + 1,
        column: (m.index ?? 0) + 1,
        message: `Forbidden \`@ts-${m[1]}\` directive.`,
      });
    }
  }

  // 2. Forbidden explicit `any`
  for (const { re, message } of ANY_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      const { line, column } = posToLineCol(source, m.index);
      findings.push({ rule: 'NO_EXPLICIT_ANY', file: rel, line, column, message });
    }
  }

  // 3. Non-erasable syntax (Node 24 native TS stripping compatibility)
  for (const { re, message } of NON_ERASABLE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      const { line, column } = posToLineCol(source, m.index);
      findings.push({ rule: 'NO_NON_ERASABLE_SYNTAX', file: rel, line, column, message });
    }
  }

  // 4. Relative import resolution (only check static/literal specifiers in actual code)
  const dir = dirname(file);
  IMPORT_RE.lastIndex = 0;
  let im: RegExpExecArray | null;
  while ((im = IMPORT_RE.exec(source)) !== null) {
    const spec = im[2] ?? '';
    const pos = im.index;
    // Skip matches that occurred inside comments
    if (masked.slice(pos, pos + 4).trim() === '') continue;
    const baseSpec = spec.split(/[?#]/)[0] ?? spec;
    if (!/\.(?:mts|mjs|ts|js|json|cjs)$/.test(baseSpec)) continue;
    const resolved = resolve(dir, baseSpec);
    if (!existsSync(resolved)) {
      const { line, column } = posToLineCol(source, pos);
      findings.push({
        rule: 'BROKEN_RELATIVE_IMPORT',
        file: rel,
        line,
        column,
        message: `Relative import \`${spec}\` does not exist on disk.`,
      });
    }
  }

  return findings;
}

function main(): number {
  const files: string[] = [];
  for (const d of TARGET_DIRS) {
    collectFiles(join(ROOT, d), files);
  }
  files.sort();

  const changedSet = CHANGED_ONLY ? getChangedFiles() : null;
  const scoped = changedSet ? files.filter((f) => changedSet.has(f)) : files;

  const findings: Finding[] = [];
  for (const f of scoped) {
    findings.push(...checkFile(f));
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ checkedFiles: scoped.length, errorCount: findings.length, findings }, null, 2));
  } else if (findings.length === 0) {
    console.log(`check-ts-strict: PASS (${scoped.length} TypeScript files checked, 0 violations)`);
  } else {
    for (const f of findings) {
      console.error(`${f.file}:${f.line}:${f.column} [${f.rule}] ${f.message}`);
    }
    console.error(`check-ts-strict: FAIL (${findings.length} violation(s) across ${scoped.length} files)`);
  }

  return findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(main());
}
