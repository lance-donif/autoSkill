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

function getChangedFiles(): Set<string> | null {
  try {
    const output = execSync('git status --porcelain', { cwd: ROOT, encoding: 'utf8' });
    const set = new Set<string>();
    for (const line of output.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const raw = line.slice(3).trim();
      const target = raw.includes(' -> ') ? raw.split(' -> ').pop() ?? raw : raw;
      if (/\.(?:mts|ts)$/.test(target)) {
        set.add(resolve(ROOT, target));
      }
    }
    return set;
  } catch {
    return null;
  }
}

// Strip string literals and comments while preserving exact newlines and character offsets.
function maskCode(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && source[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    // Quoted string literal
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out[i] = ' ';
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          if (source[i] !== '\n') out[i] = ' ';
          if (i + 1 < n && source[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        const cur = source[i];
        if (cur !== '\n') out[i] = ' ';
        i++;
        if (cur === quote) break;
      }
      continue;
    }
    i++;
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

process.exit(findings.length === 0 ? 0 : 1);
