#!/usr/bin/env node
/**
 * Dynamic, self-adapting architecture consistency checker for AutoSkill.
 *
 * Pure Node.js ESM (stdlib only, zero third-party dependencies).
 * Discovers modules, regexes/constants, CLI schemas, plugin contracts,
 * server routes, skill docs, and security patterns dynamically from disk.
 *
 * Usage:
 *   node scripts/check-architecture-consistency.mts [options]
 *
 * Options:
 *   --json                  Output machine-readable JSON report
 *   --strict                Exit with code 1 on any warning or error
 *   --max-module-lines=<N>  Line threshold for god-module warnings (default: 2000)
 *   --max-cycles=<N>        Max allowed circular dependency cycles (default: 0)
 *   --help                  Show this help message
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface CliOptions {
  json: boolean;
  strict: boolean;
  maxModuleLines: number;
  maxCycles: number;
  help: boolean;
}

interface Finding {
  dimension: string;
  severity: 'error' | 'warning';
  code: string;
  file: string | null;
  line: number;
  message: string;
  detail?: unknown;
}

interface DimensionSummary {
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  checked: number;
  errors: number;
  warnings: number;
  findings: Finding[];
}

interface StaticImport {
  specifier: string;
  line: number;
}

interface ExportSymbol {
  name: string;
  line: number;
}

interface ModuleCache {
  moduleFiles: string[];
  sourceCache: Map<string, string>;
  strippedCache: Map<string, string>;
  coreFiles: string[];
  cyclesCount: number;
}

interface RegexHit {
  name: string;
  literal: string;
}

interface RegexDef {
  name: string;
  file: string;
  line: number;
}

interface SymbolDef {
  file: string;
  line: number;
  rawValue: string | null;
}

interface OptionMeta {
  help?: string;
  action?: string;
  [key: string]: unknown;
}

interface CliCommandInfo {
  flags: Set<string>;
  optionMeta: Map<string, OptionMeta>;
  help: string;
}

interface CliSchema {
  schemaPath: string;
  globalFlags: Set<string>;
  commands: Map<string, CliCommandInfo>;
  sortedCommandNames: string[];
}

interface CliSchemaEntry {
  name?: string;
  help?: string;
  options?: Array<[string[], OptionMeta?]>;
}

interface ServerRoute {
  method: string;
  pattern: string;
  file: string;
  line: number;
}

interface HostOpsModule {
  READ_RESOURCES?: string[];
  TASK_OPERATIONS?: string[];
  MODEL_TASK_OPERATIONS?: string[];
  READ_ONLY_TASK_OPERATIONS?: string[];
  COVERAGE_GET_ROUTES?: Record<string, string>;
  COVERAGE_POST_ROUTES?: Record<string, string>;
  ALLOWED_BROWSER_COMMANDS?: string[];
}

interface ArchitectureReport {
  generatedAt: string;
  repoRoot: string;
  nodeVersion: string;
  config: {
    strict: boolean;
    maxModuleLines: number;
    maxCycles: number;
  };
  summary: {
    status: 'PASS' | 'WARN' | 'FAIL';
    checked: number;
    errors: number;
    warnings: number;
    cyclesFound: number;
  };
  dimensions: DimensionSummary[];
  exitCode: number;
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    json: false,
    strict: false,
    maxModuleLines: 2000,
    maxCycles: 0,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('--max-module-lines=')) {
      const value = Number.parseInt(arg.slice('--max-module-lines='.length), 10);
      if (!Number.isFinite(value) || value < 1) {
        throw new Error(`Invalid --max-module-lines value: ${arg}`);
      }
      opts.maxModuleLines = value;
    } else if (arg.startsWith('--max-cycles=')) {
      const value = Number.parseInt(arg.slice('--max-cycles='.length), 10);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`Invalid --max-cycles value: ${arg}`);
      }
      opts.maxCycles = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Filesystem & Source Utilities
// ---------------------------------------------------------------------------

function relPath(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function walkFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean = () => true,
  skipDirs: Set<string> = new Set(['node_modules', '.git']),
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;

  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          stack.push(full);
        }
      } else if (entry.isFile() && predicate(full, entry.name)) {
        results.push(full);
      }
    }
  }
  results.sort();
  return results;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  if (text.endsWith('\n')) count--;
  return count;
}

/**
 * Replaces JS single-line and multi-line comments with spaces while preserving
 * line breaks and character offsets. Leaves strings and regexes intact.
 */
function stripCommentsPreservingOffsets(code: string): string {
  const out: string[] = [];
  const len = code.length;
  let i = 0;
  let state: 'code' | 'single' | 'double' | 'template' | 'linecomment' | 'blockcomment' = 'code';

  while (i < len) {
    const ch = code[i] ?? '';
    const next = code[i + 1] ?? '';

    if (state === 'linecomment') {
      if (ch === '\n') {
        out.push('\n');
        state = 'code';
      } else {
        out.push(' ');
      }
      i++;
      continue;
    }

    if (state === 'blockcomment') {
      if (ch === '*' && next === '/') {
        out.push('  ');
        i += 2;
        state = 'code';
      } else {
        out.push(ch === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    if (state === 'single' || state === 'double' || state === 'template') {
      out.push(ch);
      if (ch === '\\' && i + 1 < len) {
        out.push(next);
        i += 2;
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      i++;
      continue;
    }

    // code state
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      state = 'linecomment';
    } else if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      state = 'blockcomment';
    } else if (ch === "'") {
      out.push(ch);
      state = 'single';
      i++;
    } else if (ch === '"') {
      out.push(ch);
      state = 'double';
      i++;
    } else if (ch === '`') {
      out.push(ch);
      state = 'template';
      i++;
    } else {
      out.push(ch);
      i++;
    }
  }

  return out.join('');
}

function makeFinding({
  dimension,
  severity,
  code,
  file,
  line = 1,
  message,
  detail = null,
}: {
  dimension: string;
  severity: 'error' | 'warning';
  code: string;
  file: string | null | undefined;
  line?: number;
  message: string;
  detail?: unknown;
}): Finding {
  return {
    dimension,
    severity,
    code,
    file: file ? (path.isAbsolute(file) ? relPath(file) : file) : null,
    line,
    message,
    ...(detail ? { detail } : {}),
  };
}

function summarizeDimension(name: string, checked: number, findings: Finding[]): DimensionSummary {
  let errors = 0;
  let warnings = 0;
  for (const f of findings) {
    if (f.severity === 'error') errors++;
    else if (f.severity === 'warning') warnings++;
  }
  const status = errors > 0 ? 'FAIL' : warnings > 0 ? 'WARN' : 'PASS';
  return { name, status, checked, errors, warnings, findings };
}

// ---------------------------------------------------------------------------
// Dimension 1: Dynamic Module & Dependency Graph Analyzer
// ---------------------------------------------------------------------------

function extractStaticImports(strippedCode: string): StaticImport[] {
  const imports: StaticImport[] = [];
  // Matches static import/export-from declarations (multiline-safe)
  const re =
    /(?:^|[\n;{}])\s*(?:import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+)(['"])([^'"]+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(strippedCode)) !== null) {
    const specifier = m[2];
    if (!specifier) continue;
    const specOffset = m.index + m[0].lastIndexOf(specifier);
    imports.push({
      specifier,
      line: lineNumberAt(strippedCode, specOffset),
    });
  }
  return imports;
}

function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  const baseDir = path.dirname(fromFile);
  const cleanSpec = (specifier.split('?')[0] ?? '').split('#')[0] ?? '';
  const rawTarget = path.resolve(baseDir, cleanSpec);
  const candidates = [
    rawTarget,
    `${rawTarget}.mts`,
    `${rawTarget}.mjs`,
    `${rawTarget}.js`,
    `${rawTarget}.json`,
    path.join(rawTarget, 'index.mts'),
    path.join(rawTarget, 'index.mjs'),
    path.join(rawTarget, 'index.js'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function extractExportsFromModule(strippedCode: string): ExportSymbol[] {
  const exports: ExportSymbol[] = [];
  const seen = new Set<string>();

  const add = (name: string | undefined, index: number): void => {
    if (!name || name === '*' || seen.has(name)) return;
    seen.add(name);
    exports.push({ name, line: lineNumberAt(strippedCode, index) });
  };

  // export [async] function NAME
  for (const m of strippedCode.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/g)) {
    add(m[1], m.index);
  }
  // export class NAME
  for (const m of strippedCode.matchAll(/\bexport\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/g)) {
    add(m[1], m.index);
  }
  // export const|let|var NAME
  for (const m of strippedCode.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    add(m[1], m.index);
  }
  // export { a, b as c } [from '...']
  for (const m of strippedCode.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    const body = m[1] ?? '';
    for (const part of body.split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = cleaned.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const exportedName = asMatch ? asMatch[2] : cleaned.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
      if (exportedName && exportedName !== 'default') {
        add(exportedName, m.index);
      }
    }
  }
  return exports;
}

function findCircularDependencies(graph: Map<string, string[]>): string[][] {
  // Tarjan's SCC algorithm to find all strongly connected components
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const nodes = [...graph.keys()].sort();

  function strongConnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = graph.get(v) || [];
    for (const w of neighbors) {
      if (!graph.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) {
        sccs.push(scc);
      } else if ((graph.get(v) || []).includes(v)) {
        sccs.push(scc);
      }
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) strongConnect(v);
  }

  // Extract one representative elementary cycle per SCC (and direct self/2-cycles)
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  function canonicalCycleKey(cycleNodes: string[]): string {
    let best: string | null = null;
    for (let i = 0; i < cycleNodes.length; i++) {
      const rot = cycleNodes.slice(i).concat(cycleNodes.slice(0, i)).join(' -> ');
      if (best === null || rot < best) best = rot;
    }
    return best ?? '';
  }

  for (const scc of sccs) {
    const sccSet = new Set(scc);
    if (scc.length === 1) {
      const node = scc[0];
      if (node) cycles.push([node, node]);
      continue;
    }
    const sorted = [...scc].sort();
    let foundInScc = 0;
    for (const start of sorted) {
      if (foundInScc >= 5) break;
      const visited = new Set<string>([start]);
      const parent = new Map<string, string>();
      const queue: string[] = [start];
      let shortest: string[] | null = null;
      while (queue.length > 0 && !shortest) {
        const cur = queue.shift();
        if (cur === undefined) break;
        for (const next of graph.get(cur) || []) {
          if (!sccSet.has(next)) continue;
          if (next === start) {
            const pathNodes: string[] = [cur];
            let p = cur;
            while (p !== start) {
              const prev = parent.get(p);
              if (prev === undefined) break;
              p = prev;
              pathNodes.push(p);
            }
            pathNodes.reverse();
            shortest = pathNodes;
            break;
          }
          if (!visited.has(next)) {
            visited.add(next);
            parent.set(next, cur);
            queue.push(next);
          }
        }
      }
      if (shortest && shortest[0]) {
        const key = canonicalCycleKey(shortest);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push([...shortest, shortest[0]]);
          foundInScc++;
        }
      }
    }
  }

  return cycles;
}

function checkModulesAndGraph(opts: CliOptions): { summary: DimensionSummary; cache: ModuleCache } {
  const dimension = 'Module & Dependency Graph';
  const findings: Finding[] = [];

  const appDir = path.join(REPO_ROOT, 'skills/autoskill/app/autoskill');
  const pluginDir = path.join(REPO_ROOT, 'plugin');
  const coreDir = path.join(appDir, 'core');

  const appFiles = walkFiles(appDir, (f) => (f.endsWith('.mts') || f.endsWith('.mjs')));
  const pluginFiles = walkFiles(pluginDir, (f) => (f.endsWith('.mts') || f.endsWith('.mjs')));
  const moduleFiles = [...appFiles, ...pluginFiles];

  const sourceCache = new Map<string, string>();
  const strippedCache = new Map<string, string>();
  const graph = new Map<string, string[]>();

  for (const file of moduleFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const stripped = stripCommentsPreservingOffsets(src);
    sourceCache.set(file, src);
    strippedCache.set(file, stripped);
    const deps: string[] = [];
    graph.set(file, deps);

    const lineCount = countLines(src);
    if (lineCount > opts.maxModuleLines) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'GOD_MODULE',
          file,
          line: 1,
          message: `Module has ${lineCount} lines (exceeds --max-module-lines=${opts.maxModuleLines})`,
        }),
      );
    }

    const imports = extractStaticImports(stripped);
    for (const imp of imports) {
      if (imp.specifier.startsWith('./') || imp.specifier.startsWith('../')) {
        const resolved = resolveRelativeImport(file, imp.specifier);
        if (!resolved) {
          findings.push(
            makeFinding({
              dimension,
              severity: 'error',
              code: 'BROKEN_IMPORT',
              file,
              line: imp.line,
              message: `Broken relative import '${imp.specifier}'`,
            }),
          );
        } else if ((resolved.endsWith('.mts') || resolved.endsWith('.mjs'))) {
          deps.push(resolved);
        }
      }
    }
  }

  // Circular dependencies
  const cycles = findCircularDependencies(graph);
  const exceedsMaxCycles = cycles.length > opts.maxCycles;
  for (const cycle of cycles) {
    const chain = cycle.map((f) => relPath(f)).join(' -> ');
    findings.push(
      makeFinding({
        dimension,
        severity: exceedsMaxCycles ? 'error' : 'warning',
        code: 'CIRCULAR_IMPORT',
        file: cycle[0],
        line: 1,
        message: `Circular import chain (${cycle.length - 1} steps): ${chain}`,
      }),
    );
  }

  // Unused exported symbols in core/*.mjs
  const coreFiles = walkFiles(coreDir, (f) => (f.endsWith('.mts') || f.endsWith('.mjs')));
  const consumerFiles = new Set<string>([
    ...moduleFiles,
    ...walkFiles(path.join(REPO_ROOT, 'skills/autoskill/scripts'), (f) => (f.endsWith('.mts') || f.endsWith('.mjs'))),
    ...walkFiles(path.join(REPO_ROOT, 'tests'), (f) => (f.endsWith('.mts') || f.endsWith('.mjs'))),
    ...walkFiles(path.join(REPO_ROOT, 'scripts'), (f) => (f.endsWith('.mts') || f.endsWith('.mjs')) && f !== __filename),
  ]);

  const consumerStripped = new Map<string, string>();
  for (const f of consumerFiles) {
    const cached = strippedCache.get(f);
    if (cached !== undefined) {
      consumerStripped.set(f, cached);
    } else {
      try {
        consumerStripped.set(f, stripCommentsPreservingOffsets(fs.readFileSync(f, 'utf8')));
      } catch {
        // ignore
      }
    }
  }

  for (const coreFile of coreFiles) {
    const coreCode = strippedCache.get(coreFile) || stripCommentsPreservingOffsets(fs.readFileSync(coreFile, 'utf8'));
    const exportsList = extractExportsFromModule(coreCode);
    for (const exp of exportsList) {
      const tokenRe = new RegExp(`\\b${exp.name.replace(/\$/g, '\\$')}\\b`);
      let usedInProd = false;
      let usedAnywhere = false;
      const coreBase = path.basename(coreFile).replace(/\.(?:mts|mjs)$/, '');

      for (const [consumer, text] of consumerStripped.entries()) {
        if (consumer === coreFile) continue;
        if (!tokenRe.test(text)) continue;
        const importsThisCore = text.includes(coreBase) || text.includes(`core/${path.basename(coreFile)}`);
        if (importsThisCore || text.includes(`import(`)) {
          usedAnywhere = true;
          if (!relPath(consumer).startsWith('tests/') && !relPath(consumer).startsWith('scripts/')) {
            usedInProd = true;
            break;
          }
        } else {
          usedAnywhere = true;
          if (!relPath(consumer).startsWith('tests/') && !relPath(consumer).startsWith('scripts/')) {
            usedInProd = true;
            break;
          }
        }
      }

      if (!usedAnywhere) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'warning',
            code: 'UNUSED_CORE_EXPORT',
            file: coreFile,
            line: exp.line,
            message: `Exported symbol '${exp.name}' in core/${path.basename(coreFile)} is never referenced outside its module`,
          }),
        );
      } else if (!usedInProd) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'warning',
            code: 'TEST_ONLY_CORE_EXPORT',
            file: coreFile,
            line: exp.line,
            message: `Exported symbol '${exp.name}' in core/${path.basename(coreFile)} is only referenced in tests/scripts (no production consumer)`,
          }),
        );
      }
    }
  }

  return {
    summary: summarizeDimension(dimension, moduleFiles.length, findings),
    cache: { moduleFiles, sourceCache, strippedCache, coreFiles, cyclesCount: cycles.length },
  };
}

// ---------------------------------------------------------------------------
// Dimension 2: Dynamic Semantic Drift Detector
// ---------------------------------------------------------------------------

function extractRegexLiteralsFromLine(lineText: string): RegexHit[] {
  const results: RegexHit[] = [];
  const re = /(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*(\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\r\n])+\/[dgimsuvy]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(lineText)) !== null) {
    if (m[1] && m[2]) {
      results.push({ name: m[1], literal: m[2] });
    }
  }
  return results;
}

function checkSemanticDrift(cache: ModuleCache): DimensionSummary {
  const dimension = 'Semantic Drift';
  const findings: Finding[] = [];
  let checked = 0;

  const coreRegexMap = new Map<string, RegexDef>();
  for (const coreFile of cache.coreFiles) {
    const src = cache.sourceCache.get(coreFile) || fs.readFileSync(coreFile, 'utf8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      for (const hit of extractRegexLiteralsFromLine(line)) {
        if (hit.literal.length < 10) continue;
        checked++;
        if (!coreRegexMap.has(hit.literal)) {
          coreRegexMap.set(hit.literal, { name: hit.name, file: coreFile, line: i + 1 });
        }
      }
    }
  }

  const coreSet = new Set(cache.coreFiles);
  for (const file of cache.moduleFiles) {
    if (coreSet.has(file)) continue;
    const stripped = cache.strippedCache.get(file);
    if (!stripped) continue;
    for (const [literal, def] of coreRegexMap.entries()) {
      let idx = stripped.indexOf(literal);
      while (idx !== -1) {
        const line = lineNumberAt(stripped, idx);
        findings.push(
          makeFinding({
            dimension,
            severity: 'warning',
            code: 'DUPLICATED_CORE_REGEX',
            file,
            line,
            message: `Duplicates core regex ${def.name} (${literal}) instead of importing from ${relPath(def.file)}:${def.line}`,
          }),
        );
        idx = stripped.indexOf(literal, idx + literal.length);
      }
    }
  }

  const targetSymbols = [
    'READ_FORM_CONTROL_VALUE_FN',
    'MAX_AGGREGATED_TEXT_CHARS',
    'lastReadTruncated',
  ];

  const appDir = path.join(REPO_ROOT, 'skills/autoskill/app/autoskill');
  const recorderFiles = cache.moduleFiles.filter((f) => relPath(f).startsWith('skills/autoskill/app/autoskill/recorder/'));
  const replayFiles = cache.moduleFiles.filter((f) => relPath(f).startsWith('skills/autoskill/app/autoskill/replay/'));
  const scopeFiles = [...new Set([...recorderFiles, ...replayFiles])];

  const symbolDefs = new Map<string, SymbolDef>();
  for (const sym of targetSymbols) {
    checked++;
    const defRe = new RegExp(`(?:export\\s+)?(?:const|let|var|function)\\s+${sym}\\b(?:\\s*=\\s*([^;\\n]+))?`);
    for (const file of cache.moduleFiles) {
      const stripped = cache.strippedCache.get(file) || '';
      const m = defRe.exec(stripped);
      if (m) {
        symbolDefs.set(sym, {
          file,
          line: lineNumberAt(stripped, m.index),
          rawValue: m[1] ? m[1].trim() : null,
        });
        break;
      }
    }
  }

  const maxCharsDef = symbolDefs.get('MAX_AGGREGATED_TEXT_CHARS');
  if (maxCharsDef && maxCharsDef.rawValue && /^\d[\d_]*$/.test(maxCharsDef.rawValue)) {
    const normalized = maxCharsDef.rawValue.replace(/_/g, '');
    const literalNumRe = new RegExp(`(?<![\\w.])${normalized}(?![\\w.])`, 'g');
    for (const file of scopeFiles) {
      if (file === maxCharsDef.file) continue;
      const stripped = cache.strippedCache.get(file) || '';
      let m: RegExpExecArray | null;
      while ((m = literalNumRe.exec(stripped)) !== null) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'warning',
            code: 'HARDCODED_MAX_AGGREGATED_TEXT_CHARS',
            file,
            line: lineNumberAt(stripped, m.index),
            message: `Hardcoded literal ${normalized} matches MAX_AGGREGATED_TEXT_CHARS defined in ${relPath(maxCharsDef.file)}:${maxCharsDef.line}`,
          }),
        );
      }
    }
  }

  for (const sym of targetSymbols) {
    const inRecorder = recorderFiles.filter((f) => new RegExp(`\\b${sym}\\b`).test(cache.strippedCache.get(f) || ''));
    const inReplay = replayFiles.filter((f) => {
      const r = relPath(f);
      return !r.includes('codegen') && new RegExp(`\\b${sym}\\b`).test(cache.strippedCache.get(f) || '');
    });
    const codegenFiles = replayFiles.filter((f) => relPath(f).includes('codegen'));
    const inCodegen = codegenFiles.filter((f) => new RegExp(`\\b${sym}\\b`).test(cache.strippedCache.get(f) || ''));

    const missingAreas: string[] = [];
    if (inRecorder.length === 0) missingAreas.push('recorder/');
    if (inReplay.length === 0) missingAreas.push('replay/');
    if (codegenFiles.length > 0 && inCodegen.length === 0) missingAreas.push('codegen');

    const def = symbolDefs.get(sym);
    if (!def && missingAreas.length === 3) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'MISSING_SEMANTIC_SYMBOL',
          file: path.join(appDir, 'core'),
          line: 1,
          message: `Semantic symbol '${sym}' not found in recorder/, replay/, or codegen`,
        }),
      );
    } else if (missingAreas.length > 0) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'PARTIAL_SEMANTIC_PROPAGATION',
          file: def ? def.file : appDir,
          line: def ? def.line : 1,
          message: `Symbol '${sym}' referenced in ${[
            inRecorder.length ? `recorder/(${inRecorder.length})` : null,
            inReplay.length ? `replay/(${inReplay.length})` : null,
            inCodegen.length ? `codegen(${inCodegen.length})` : null,
          ]
            .filter(Boolean)
            .join(', ')} but missing in: ${missingAreas.join(', ')}`,
        }),
      );
    }
  }

  return summarizeDimension(dimension, checked + scopeFiles.length, findings);
}

// ---------------------------------------------------------------------------
// Dimension 3: Dynamic Contract Parity (CLI ↔ Plugin ↔ Server ↔ Skills)
// ---------------------------------------------------------------------------

function loadCliSchema(): CliSchema {
  const schemaPath = path.join(REPO_ROOT, 'skills/autoskill/app/autoskill/cli-options.json');
  const raw = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as CliSchemaEntry[];
  const globalFlags = new Set<string>();
  const commands = new Map<string, CliCommandInfo>();

  for (const entry of raw) {
    const name = String(entry.name || '').trim();
    const flags = new Set<string>();
    const optionMeta = new Map<string, OptionMeta>();
    for (const optTuple of entry.options || []) {
      if (!Array.isArray(optTuple)) continue;
      const [optNames, meta] = optTuple;
      if (!Array.isArray(optNames)) continue;
      for (const flag of optNames) {
        if (typeof flag === 'string' && flag.startsWith('-')) {
          flags.add(flag);
          optionMeta.set(flag, meta || {});
        }
      }
    }
    if (name === '') {
      for (const f of flags) {
        globalFlags.add(f);
      }
    } else {
      commands.set(name, { flags, optionMeta, help: entry.help || '' });
    }
  }

  const sortedCommandNames = [...commands.keys()].sort((a, b) => b.length - a.length);
  return { schemaPath, globalFlags, commands, sortedCommandNames };
}

function claimsDefault(text: string): boolean {
  if (!text) return false;
  return /默认(?:就是|为|开启|显示|运行|后台|使用)?|by default|is default|\(default\)|默认为/i.test(text);
}

function checkHelpContradictions(schema: CliSchema, dimension: string, findings: Finding[]): void {
  const pairs: Array<readonly [string, string]> = [
    ['--headed', '--headless'],
  ];

  for (const [cmdName, info] of schema.commands.entries()) {
    const cmdPairs: Array<readonly [string, string]> = [...pairs];
    for (const flag of info.flags) {
      if (flag.startsWith('--no-')) {
        const pos = `--${flag.slice('--no-'.length)}`;
        if (info.flags.has(pos)) cmdPairs.push([pos, flag]);
      }
    }

    for (const [flagA, flagB] of cmdPairs) {
      if (!info.flags.has(flagA) || !info.flags.has(flagB)) continue;
      const metaA = info.optionMeta.get(flagA) || {};
      const metaB = info.optionMeta.get(flagB) || {};
      const helpA = String(metaA.help || '');
      const helpB = String(metaB.help || '');

      const aSaysDefault =
        (claimsDefault(helpA) && !/默认[^，。；)]*?(?:后台|不显示)/.test(helpA)) ||
        (flagA === '--headed' && /默认就是显示|默认显示/.test(helpA));
      const bSaysDefault =
        (claimsDefault(helpB) && !/默认[^，。；)]*?(?:显示窗口|最大化)/.test(helpB)) ||
        (flagB === '--headless' && /默认后台|默认不显示/.test(helpB));

      if (aSaysDefault && bSaysDefault) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'error',
            code: 'CLI_HELP_CONTRADICTION',
            file: schema.schemaPath,
            line: 1,
            message: `Subcommand '${cmdName}' has conflicting default claims between ${flagA} ("${helpA}") and ${flagB} ("${helpB}")`,
          }),
        );
      }
    }
  }
}

function discoverSkillDocs(): string[] {
  const skillsRoot = path.join(REPO_ROOT, 'skills');
  return walkFiles(
    skillsRoot,
    (full, name) => {
      const rel = relPath(full);
      if (rel.includes('/examples/')) return false;
      if (name === 'SKILL.md') return true;
      if (rel.includes('/references/') && name.endsWith('.md')) return true;
      return false;
    },
    new Set(['node_modules', '.git', 'examples']),
  );
}

function checkSkillDocsAgainstCli(
  skillDocs: string[],
  schema: CliSchema,
  dimension: string,
  findings: Finding[],
): number {
  let checked = 0;

  const cmdRe = /(?:^|[\s`("'])(?:\.\/|\$AUTOSKILL\s+|skills\/autoskill\/)?(?:autoskill|qa\.mjs)\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)(?:\s+([^\n`|;&)>]+))?/g;
  const flagRe = /--[a-z][a-z0-9-]*/g;

  for (const docFile of skillDocs) {
    const content = fs.readFileSync(docFile, 'utf8');
    const lines = content.split('\n');
    checked++;

    const headedDefaultLines: number[] = [];
    const headlessDefaultLines: number[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const lineNo = i + 1;

      if (/--headed\b/.test(line) && /默认|default/i.test(line) && !/后台|headless|不是默认|非默认/i.test(line)) {
        headedDefaultLines.push(lineNo);
      }
      if (/--headless\b/.test(line) && /默认|default/i.test(line) && !/显示窗口|headed|不是默认|非默认/i.test(line)) {
        headlessDefaultLines.push(lineNo);
      }

      cmdRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = cmdRe.exec(line)) !== null) {
        const candidate = (m[1] ?? '').trim();
        const rest = (m[2] ?? '').trim();
        if (!candidate) continue;

        let matchedCmd: string | null = null;
        for (const cmdName of schema.sortedCommandNames) {
          if (candidate === cmdName || candidate.startsWith(`${cmdName} `)) {
            matchedCmd = cmdName;
            break;
          }
        }
        if (!matchedCmd) {
          const firstWord = candidate.split(/\s+/)[0] ?? '';
          if (firstWord && schema.commands.has(firstWord)) {
            matchedCmd = firstWord;
          }
        }
        if (!matchedCmd) continue;

        const cmdInfo = schema.commands.get(matchedCmd);
        if (!cmdInfo) continue;
        const tailText = `${candidate.slice(matchedCmd.length)} ${rest}`;
        flagRe.lastIndex = 0;
        let fm: RegExpExecArray | null;
        while ((fm = flagRe.exec(tailText)) !== null) {
          const flag = fm[0];
          if (flag === '--help' || flag === '--version' || flag === '--') continue;
          if (!cmdInfo.flags.has(flag) && !schema.globalFlags.has(flag)) {
            findings.push(
              makeFinding({
                dimension,
                severity: 'error',
                code: 'UNKNOWN_CLI_FLAG_IN_DOC',
                file: docFile,
                line: lineNo,
                message: `Unknown flag '${flag}' on subcommand '${matchedCmd}' (not in cli-options.json)`,
              }),
            );
          }
        }
      }

      const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
      let lm: RegExpExecArray | null;
      while ((lm = linkRe.exec(line)) !== null) {
        const rawTarget = (lm[1] ?? '').trim();
        if (
          !rawTarget ||
          rawTarget.startsWith('#') ||
          /^[a-z]+:/i.test(rawTarget) ||
          rawTarget.includes('<') ||
          rawTarget.includes('{') ||
          rawTarget.includes('*')
        ) {
          continue;
        }
        const targetNoFrag = (rawTarget.split('#')[0] ?? '').split('?')[0] ?? '';
        if (!targetNoFrag) continue;
        const resolved = path.resolve(path.dirname(docFile), targetNoFrag);
        if (!fs.existsSync(resolved)) {
          findings.push(
            makeFinding({
              dimension,
              severity: 'error',
              code: 'BROKEN_DOC_LINK',
              file: docFile,
              line: lineNo,
              message: `Broken relative markdown link '${rawTarget}'`,
            }),
          );
        }
      }

      const scriptRefRe = /`((?:\.\.?\/)?(?:scripts|references|app)\/[A-Za-z0-9_./-]+\.(?:mjs|js|sh|cmd|py|json|md))`/g;
      let sm: RegExpExecArray | null;
      while ((sm = scriptRefRe.exec(line)) !== null) {
        const ref = sm[1] ?? '';
        if (!ref || ref.includes('*') || ref.includes('<') || ref.includes('{')) continue;
        const docDirCandidate = path.resolve(path.dirname(docFile), ref);
        const skillRootCandidate = path.resolve(REPO_ROOT, 'skills/autoskill', ref);
        const repoRootCandidate = path.resolve(REPO_ROOT, ref);
        if (
          !fs.existsSync(docDirCandidate) &&
          !fs.existsSync(skillRootCandidate) &&
          !fs.existsSync(repoRootCandidate)
        ) {
          findings.push(
            makeFinding({
              dimension,
              severity: 'warning',
              code: 'BROKEN_SCRIPT_REF',
              file: docFile,
              line: lineNo,
              message: `Referenced path '${ref}' does not exist`,
            }),
          );
        }
      }
    }

    if (headedDefaultLines.length > 0 && headlessDefaultLines.length > 0) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'DOC_DEFAULT_CONTRADICTION',
          file: docFile,
          line: headedDefaultLines[0] ?? 1,
          message: `Doc claims both --headed (line ${headedDefaultLines.join(',')}) and --headless (line ${headlessDefaultLines.join(',')}) as default`,
        }),
      );
    }
  }

  return checked;
}

function extractServerRoutes(serverFiles: string[]): ServerRoute[] {
  const routes: ServerRoute[] = [];
  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const stripped = stripCommentsPreservingOffsets(src);
    const lines = stripped.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const m1 = line.match(
        /(?:method|req\.method)\s*===\s*['"]([A-Z]+)['"][^;\n]{0,120}(?:pathname|url\.pathname|path)\s*(?:===|\.startsWith\()\s*['"]([^'"]+)['"]/,
      );
      if (m1 && m1[1] && m1[2]) {
        routes.push({ method: m1[1], pattern: m1[2], file, line: i + 1 });
        continue;
      }
      const m2 = line.match(
        /(?:pathname|url\.pathname)\s*(?:===|\.startsWith\()\s*['"]([^'"]+)['"][^;\n]{0,120}(?:method|req\.method)\s*===\s*['"]([A-Z]+)['"]/,
      );
      if (m2 && m2[1] && m2[2]) {
        routes.push({ method: m2[2], pattern: m2[1], file, line: i + 1 });
        continue;
      }
      const m3 = line.match(/['"](\/(?:api\/)?[a-z][a-z0-9_/-]+)['"]/);
      if (m3 && m3[1] && /pathname|route|method|match|startsWith|===/.test(line)) {
        const windowText = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join(' ');
        const methMatch = windowText.match(/\b(GET|POST|PUT|PATCH|DELETE)\b/);
        routes.push({
          method: methMatch && methMatch[1] ? methMatch[1] : 'UNKNOWN',
          pattern: m3[1],
          file,
          line: i + 1,
        });
      }
    }
  }
  return routes;
}

async function checkPluginServerParity(dimension: string, findings: Finding[]): Promise<number> {
  const hostOpsPath = path.join(REPO_ROOT, 'plugin/host-operations.mts');
  const hostOps = (await import(pathToFileURL(hostOpsPath).href)) as HostOpsModule;

  const READ_RESOURCES = hostOps.READ_RESOURCES || [];
  const TASK_OPERATIONS = hostOps.TASK_OPERATIONS || [];
  const MODEL_TASK_OPERATIONS = hostOps.MODEL_TASK_OPERATIONS || [];
  const READ_ONLY_TASK_OPERATIONS = hostOps.READ_ONLY_TASK_OPERATIONS || [];
  const COVERAGE_GET_ROUTES = hostOps.COVERAGE_GET_ROUTES || {};
  const COVERAGE_POST_ROUTES = hostOps.COVERAGE_POST_ROUTES || {};
  const ALLOWED_BROWSER_COMMANDS = hostOps.ALLOWED_BROWSER_COMMANDS || [];

  const serverDir = path.join(REPO_ROOT, 'skills/autoskill/app/autoskill/server');
  const serverFiles = walkFiles(serverDir, (f) => (f.endsWith('.mts') || f.endsWith('.mjs')));
  const serverRoutes = extractServerRoutes(serverFiles);

  const serverTexts = serverFiles.map((f) => ({
    file: f,
    text: stripCommentsPreservingOffsets(fs.readFileSync(f, 'utf8')),
  }));

  const checked =
    READ_RESOURCES.length +
    TASK_OPERATIONS.length +
    Object.keys(COVERAGE_GET_ROUTES).length +
    Object.keys(COVERAGE_POST_ROUTES).length +
    ALLOWED_BROWSER_COMMANDS.length;

  const taskOpSet = new Set(TASK_OPERATIONS);
  const readOnlySet = new Set(READ_ONLY_TASK_OPERATIONS);

  for (const op of MODEL_TASK_OPERATIONS) {
    if (!taskOpSet.has(op)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'ORPHAN_MODEL_OP',
          file: hostOpsPath,
          line: 1,
          message: `MODEL_TASK_OPERATIONS entry '${op}' is not in TASK_OPERATIONS`,
        }),
      );
    }
  }
  for (const op of READ_ONLY_TASK_OPERATIONS) {
    if (!taskOpSet.has(op)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'ORPHAN_READ_ONLY_OP',
          file: hostOpsPath,
          line: 1,
          message: `READ_ONLY_TASK_OPERATIONS entry '${op}' is not in TASK_OPERATIONS`,
        }),
      );
    }
  }

  for (const [op, route] of Object.entries(COVERAGE_GET_ROUTES)) {
    if (!readOnlySet.has(op)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'GET_ROUTE_NOT_READ_ONLY',
          file: hostOpsPath,
          line: 1,
          message: `Operation '${op}' is in COVERAGE_GET_ROUTES (${route}) but missing from READ_ONLY_TASK_OPERATIONS`,
        }),
      );
    }
    const matching = serverRoutes.filter((r) => r.pattern === route || r.pattern.endsWith(route));
    const foundText = serverTexts.some((s) => s.text.includes(route));
    if (!foundText && matching.length === 0) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'MISSING_SERVER_GET_ROUTE',
          file: hostOpsPath,
          line: 1,
          message: `COVERAGE_GET_ROUTES['${op}'] -> '${route}' not found in server/*.mjs`,
        }),
      );
    } else if (matching.length > 0 && !matching.some((r) => r.method === 'GET' || r.method === 'UNKNOWN')) {
      const m = matching[0];
      if (m) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'error',
            code: 'ROUTE_METHOD_MISMATCH',
            file: m.file,
            line: m.line,
            message: `Read-only op '${op}' expects GET '${route}', but server route uses ${m.method}`,
          }),
        );
      }
    }
  }

  for (const [op, route] of Object.entries(COVERAGE_POST_ROUTES)) {
    if (readOnlySet.has(op)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'READ_ONLY_OP_USES_POST',
          file: hostOpsPath,
          line: 1,
          message: `Operation '${op}' is classified in READ_ONLY_TASK_OPERATIONS but mapped to POST route '${route}'`,
        }),
      );
    }
    const matching = serverRoutes.filter((r) => r.pattern === route || r.pattern.endsWith(route));
    const foundText = serverTexts.some((s) => s.text.includes(route));
    if (!foundText && matching.length === 0) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'MISSING_SERVER_POST_ROUTE',
          file: hostOpsPath,
          line: 1,
          message: `COVERAGE_POST_ROUTES['${op}'] -> '${route}' not found in server/*.mjs`,
        }),
      );
    } else if (matching.length > 0 && !matching.some((r) => r.method === 'POST' || r.method === 'UNKNOWN')) {
      const m = matching[0];
      if (m) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'error',
            code: 'ROUTE_METHOD_MISMATCH',
            file: m.file,
            line: m.line,
            message: `Mutating op '${op}' expects POST '${route}', but server route uses ${m.method}`,
          }),
        );
      }
    }
  }

  for (const resource of READ_RESOURCES) {
    const referenced = serverTexts.some((s) => s.text.includes(`/${resource}`) || s.text.includes(`'${resource}'`));
    if (!referenced) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'UNBACKED_READ_RESOURCE',
          file: hostOpsPath,
          line: 1,
          message: `READ_RESOURCES entry '${resource}' has no matching route reference in server/*.mjs`,
        }),
      );
    }
  }

  const browserSourceFiles = walkFiles(
    path.join(REPO_ROOT, 'skills/autoskill/app/autoskill'),
    (f) => (f.endsWith('.mts') || f.endsWith('.mjs')) && (relPath(f).includes('/recorder/') || relPath(f).includes('/replay/')),
  );
  const browserSourceBlob = browserSourceFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  for (const cmd of ALLOWED_BROWSER_COMMANDS) {
    if (!browserSourceBlob.includes(`'${cmd}'`) && !browserSourceBlob.includes(`"${cmd}"`)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'UNREFERENCED_BROWSER_COMMAND',
          file: hostOpsPath,
          line: 1,
          message: `ALLOWED_BROWSER_COMMANDS entry '${cmd}' not found as a quoted command in recorder/ or replay/`,
        }),
      );
    }
  }

  return checked;
}

async function checkContractParity(): Promise<DimensionSummary> {
  const dimension = 'Contract Parity';
  const findings: Finding[] = [];
  const schema = loadCliSchema();
  checkHelpContradictions(schema, dimension, findings);

  const skillDocs = discoverSkillDocs();
  const docsChecked = checkSkillDocsAgainstCli(skillDocs, schema, dimension, findings);
  const opsChecked = await checkPluginServerParity(dimension, findings);

  return summarizeDimension(dimension, docsChecked + opsChecked + schema.commands.size, findings);
}

// ---------------------------------------------------------------------------
// Dimension 4: Dynamic Security & AuthZ Hygiene
// ---------------------------------------------------------------------------

function checkSecurityHygiene(): DimensionSummary {
  const dimension = 'Security & AuthZ Hygiene';
  const findings: Finding[] = [];
  let checked = 0;

  const serverFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'skills/autoskill/app/autoskill/server'), (f) => (f.endsWith('.mts') || f.endsWith('.mjs'))),
    ...walkFiles(path.join(REPO_ROOT, 'skills/autoskill/examples'), (_f, name) => name === 'server.mjs'),
  ];

  const authzHintRe =
    /\b(?:isAdmin|requireAdmin|checkAdmin|role|roles|adminOnly|forbidden|unauthorized|hasRole|assertAdmin)\b|['"]admin['"]|status\s*[:=]\s*403|writeHead\(\s*403|sendJson\([^)]*403/i;

  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const stripped = stripCommentsPreservingOffsets(src);
    const lines = stripped.split('\n');
    let fileHasAdminRoute = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (!line.includes('/api/admin/')) continue;
      fileHasAdminRoute = true;
      checked++;

      const start = Math.max(0, i - 15);
      const end = Math.min(lines.length, i + 25);
      const windowText = lines.slice(start, end).join('\n');

      if (!authzHintRe.test(windowText)) {
        findings.push(
          makeFinding({
            dimension,
            severity: 'error',
            code: 'ADMIN_ROUTE_MISSING_AUTHZ',
            file,
            line: i + 1,
            message: `Admin route '/api/admin/' appears to lack an admin role/authorization check in its handler window`,
          }),
        );
      }
    }

    if (!fileHasAdminRoute) checked++;
  }

  const recorderFiles = walkFiles(
    path.join(REPO_ROOT, 'skills/autoskill/app/autoskill/recorder'),
    (f) => (f.endsWith('.mts') || f.endsWith('.mjs')),
  );

  for (const file of recorderFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const stripped = stripCommentsPreservingOffsets(src);
    const lines = stripped.split('\n');
    const listenerLines: number[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (/\b(?:net\.)?createServer\s*\(/.test(line)) {
        if (/const net=require\('node:net'\)|autoskill-probe-/.test(line)) continue;
        listenerLines.push(i + 1);
      }
    }

    if (listenerLines.length === 0) continue;
    checked += listenerLines.length;

    const hasTimingSafeEqual = /\btimingSafeEqual\b/.test(stripped);
    const hasOwnerOnlyMode = /\b0o600\b|\b0600\b/.test(stripped);

    if (!hasTimingSafeEqual) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'error',
          code: 'IPC_MISSING_TIMING_SAFE_EQUAL',
          file,
          line: listenerLines[0] ?? 1,
          message: `TCP IPC listener created without timingSafeEqual token verification`,
        }),
      );
    }

    if (!hasOwnerOnlyMode && /\bwriteFile(?:Sync)?\s*\(|\bchmod(?:Sync)?\s*\(/.test(stripped)) {
      findings.push(
        makeFinding({
          dimension,
          severity: 'warning',
          code: 'IPC_MISSING_0600_MODE',
          file,
          line: listenerLines[0] ?? 1,
          message: `TCP IPC listener writes/chmods files without explicit 0o600 owner-only permissions`,
        }),
      );
    }
  }

  return summarizeDimension(dimension, checked, findings);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function pad(str: unknown, width: number): string {
  const s = String(str);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function printHumanReport(report: ArchitectureReport): void {
  const cols = [
    { key: 'name', label: 'Dimension', width: 28 },
    { key: 'status', label: 'Status', width: 8 },
    { key: 'checked', label: 'Checked', width: 9 },
    { key: 'errors', label: 'Errors', width: 8 },
    { key: 'warnings', label: 'Warnings', width: 9 },
  ] as const;

  const sep = cols.map((c) => '-'.repeat(c.width)).join('-+-');
  const header = cols.map((c) => pad(c.label, c.width)).join(' | ');

  console.log('');
  console.log('Architecture Consistency Report');
  console.log(`Repo: ${report.repoRoot} | Node: ${report.nodeVersion} | MaxModuleLines: ${report.config.maxModuleLines} | MaxCycles: ${report.config.maxCycles}`);
  console.log('');
  console.log(header);
  console.log(sep);

  for (const dim of report.dimensions) {
    console.log(
      [
        pad(dim.name, cols[0].width),
        pad(dim.status, cols[1].width),
        pad(dim.checked, cols[2].width),
        pad(dim.errors, cols[3].width),
        pad(dim.warnings, cols[4].width),
      ].join(' | '),
    );
  }
  console.log(sep);
  console.log(
    [
      pad('TOTAL', cols[0].width),
      pad(report.summary.status, cols[1].width),
      pad(report.summary.checked, cols[2].width),
      pad(report.summary.errors, cols[3].width),
      pad(report.summary.warnings, cols[4].width),
    ].join(' | '),
  );
  console.log('');

  for (const dim of report.dimensions) {
    if (dim.findings.length === 0) continue;
    console.log(`[${dim.name}] (${dim.findings.length} finding${dim.findings.length === 1 ? '' : 's'})`);
    for (const f of dim.findings) {
      const loc = f.file ? `${f.file}:${f.line}` : '<repo>';
      const tag = f.severity === 'error' ? 'ERROR' : 'WARN ';
      console.log(`  ${tag} [${f.code}] ${loc} — ${f.message}`);
    }
    console.log('');
  }
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  if (opts.help) {
    console.log(`Usage: node scripts/check-architecture-consistency.mts [options]
  --json                  Output machine-readable JSON report
  --strict                Exit with code 1 on any warning or error
  --max-module-lines=<N>  Line threshold for god-module warnings (default: 2000)
  --max-cycles=<N>        Max allowed circular dependency cycles (default: 0)
  --help                  Show this help message`);
    return;
  }

  const d1 = checkModulesAndGraph(opts);
  const d2 = checkSemanticDrift(d1.cache);
  const d3 = await checkContractParity();
  const d4 = checkSecurityHygiene();

  const dimensions = [d1.summary, d2, d3, d4];
  const totals = dimensions.reduce(
    (acc, d) => {
      acc.checked += d.checked;
      acc.errors += d.errors;
      acc.warnings += d.warnings;
      return acc;
    },
    { checked: 0, errors: 0, warnings: 0 },
  );

  const exitCode = totals.errors > 0 || (opts.strict && totals.warnings > 0) ? 1 : 0;
  const overallStatus = totals.errors > 0 ? 'FAIL' : totals.warnings > 0 ? 'WARN' : 'PASS';

  const report: ArchitectureReport = {
    generatedAt: new Date().toISOString(),
    repoRoot: REPO_ROOT,
    nodeVersion: process.version,
    config: {
      strict: opts.strict,
      maxModuleLines: opts.maxModuleLines,
      maxCycles: opts.maxCycles,
    },
    summary: {
      status: overallStatus,
      checked: totals.checked,
      errors: totals.errors,
      warnings: totals.warnings,
      cyclesFound: d1.cache.cyclesCount,
    },
    dimensions,
    exitCode,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }

  process.exit(exitCode);
}

main().catch((err: unknown) => {
  console.error('Fatal error in check-architecture-consistency.mjs:', err);
  process.exit(2);
});
