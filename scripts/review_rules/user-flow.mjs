// Find statically resolved execution/report mutations reachable from public status readers.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const PACKAGE = 'skills/autoskill/app/autoskill';

export const READERS = new Set([
  'autoskill.plan.show',
  'autoskill.plan-execution.describe',
  'autoskill.plan-execution.previousDeliveries',
  'autoskill.case-plans.get',
  'autoskill.case-plans.previousDeliveries',
  'autoskill.task-reports.get',
  'autoskill.task-reports.peek',
  'autoskill.task-state.report',
]);

export const MUTATIONS = new Set([
  'autoskill.runner.prepare',
  'autoskill.runner.enqueue',
  'autoskill.runner.create',
  'autoskill.runner.execute',
  'autoskill.runner.spawn',
  'autoskill.task-reports.renderReport',
  'autoskill.task-reports.forDesign',
  'autoskill.task-reports.forRun',
  'autoskill.task-reports.forRecording',
  'autoskill.task-reports.retry',
  'autoskill.candidate-publication.publish',
  'autoskill.candidate-publication.completeRun',
]);

function walkMjs(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__pycache__') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkMjs(full));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      files.push(full);
    }
  }
  return files.sort();
}

function moduleIdFromFile(pkgRoot, file) {
  const rel = relative(pkgRoot, file).replaceAll('\\', '/').replace(/\.mjs$/, '');
  return 'autoskill.' + rel.replaceAll('/', '.');
}

function resolveImportModule(pkgRoot, fromFile, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const target = resolve(dirname(fromFile), spec.replace(/\.mjs$/, '') + '.mjs');
  const rel = relative(pkgRoot, target).replaceAll('\\', '/');
  if (rel.startsWith('..')) return null;
  return 'autoskill.' + rel.replace(/\.mjs$/, '').replaceAll('/', '.');
}

function parseModuleImports(pkgRoot, file, source) {
  const nsAliases = {};
  const fnAliases = {};
  for (const m of source.matchAll(/import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/g)) {
    const mod = resolveImportModule(pkgRoot, file, m[2]);
    if (mod) nsAliases[m[1]] = mod;
  }
  for (const m of source.matchAll(/import\s*\{([^}]+)\}\s*from\s+['"]([^'"]+)['"]/g)) {
    const mod = resolveImportModule(pkgRoot, file, m[2]);
    if (!mod) continue;
    for (const part of m[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      if (asMatch) {
        fnAliases[asMatch[2]] = `${mod}.${asMatch[1]}`;
      } else {
        fnAliases[cleaned] = `${mod}.${cleaned}`;
      }
    }
  }
  return { nsAliases, fnAliases };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function extractTopLevelFunctions(source) {
  const functions = [];
  const fnRe = /(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g;
  for (const match of source.matchAll(fnRe)) {
    const name = match[1];
    const startOffset = match.index + match[0].length;
    const startLine = source.slice(0, match.index + (match[0].startsWith('\n') ? 1 : 0)).split('\n').length;
    let depth = 1;
    let i = startOffset;
    const topBodyChunks = [];
    let chunkStart = startOffset;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '\'' || ch === '"' || ch === '`') {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          if (source[i] === '\\') i += 2;
          else if (source[i] === quote) { i += 1; break; }
          else i += 1;
        }
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        const nl = source.indexOf('\n', i);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === '{') {
        if (depth === 1) topBodyChunks.push(source.slice(chunkStart, i));
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 1) chunkStart = i + 1;
      }
      i += 1;
    }
    if (depth === 0) {
      functions.push({
        name,
        line: startLine,
        body: source.slice(startOffset, i - 1),
        startOffset,
      });
    }
  }
  return functions;
}

function stripNestedFunctions(body) {
  // Replace inner function/arrow bodies while preserving newline line offsets.
  let out = body;
  const innerRe = /\b(?:async\s+)?function\s*[A-Za-z_$]*\s*\([^)]*\)\s*\{/g;
  for (const m of body.matchAll(innerRe)) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < body.length && depth > 0) {
      if (body[i] === '{') depth += 1;
      else if (body[i] === '}') depth -= 1;
      i += 1;
    }
    const snippet = body.slice(m.index, i);
    const blanked = snippet.replace(/[^\n]/g, ' ');
    out = out.slice(0, m.index) + blanked + out.slice(i);
  }
  return out.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, (m) => m.replace(/[^\n]/g, ' '));
}

function extractCalls(fnBody, startLine, moduleId, localNames, nsAliases, fnAliases) {
  const cleaned = stripNestedFunctions(fnBody);
  const calls = [];
  const callRe = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g;
  for (const m of cleaned.matchAll(callRe)) {
    const expr = m[1];
    const line = startLine + cleaned.slice(0, m.index).split('\n').length - 1;
    if (expr.includes('.')) {
      const parts = expr.split('.');
      if (parts.length === 2 && nsAliases[parts[0]]) {
        calls.push([`${nsAliases[parts[0]]}.${parts[1]}`, line]);
      }
    } else if (fnAliases[expr]) {
      calls.push([fnAliases[expr], line]);
    } else if (localNames.has(expr)) {
      calls.push([`${moduleId}.${expr}`, line]);
    }
  }
  return calls;
}

function buildGraph(root) {
  const pkgRoot = join(root, PACKAGE);
  const graph = new Map();
  for (const file of walkMjs(pkgRoot)) {
    const source = readFileSync(file, 'utf8');
    const moduleId = moduleIdFromFile(pkgRoot, file);
    const { nsAliases, fnAliases } = parseModuleImports(pkgRoot, file, source);
    const fns = extractTopLevelFunctions(source);
    const localNames = new Set(fns.map((f) => f.name));
    for (const fn of fns) {
      const calls = extractCalls(fn.body, fn.line, moduleId, localNames, nsAliases, fnAliases);
      graph.set(`${moduleId}.${fn.name}`, { file, calls });
    }
  }
  return graph;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function run(root) {
  const resolvedRoot = resolve(root);
  const graph = buildGraph(resolvedRoot);
  const findings = [];
  const reported = new Set();
  for (const entry of [...READERS].sort()) {
    if (!graph.has(entry)) continue;
    const queue = [[entry, [entry]]];
    const visited = new Set();
    while (queue.length) {
      const [name, chain] = queue.shift();
      if (visited.has(name) || !graph.has(name)) continue;
      visited.add(name);
      const { file, calls } = graph.get(name);
      for (const [target, line] of calls) {
        if (MUTATIONS.has(target)) {
          const key = `${file}\0${line}\0${target}`;
          if (!reported.has(key)) {
            reported.add(key);
            findings.push({
              rule: 'user_flow.read_only_status',
              severity: 'error',
              path: relative(resolvedRoot, file).replaceAll('\\', '/'),
              line,
              message: '只读状态入口可到达执行或报告写操作：' + [...chain, target].join(' → '),
            });
          }
        } else if (graph.has(target) && !visited.has(target)) {
          queue.push([target, [...chain, target]]);
        }
      }
    }
  }
  return findings;
}
