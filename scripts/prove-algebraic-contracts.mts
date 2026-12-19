#!/usr/bin/env node
/**
 * Dynamic, algebraic & set-theoretic contract proof script.
 * Pure Node 24 ESM, stdlib only, zero hardcoded file lists.
 *
 * Usage:
 *   node scripts/prove-algebraic-contracts.mts
 *   node scripts/prove-algebraic-contracts.mts --json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const JSON_MODE = process.argv.includes('--json');

// ---------------------------------------------------------------------------
// Set-theory helpers
// ---------------------------------------------------------------------------
function intersection<T>(a: Set<T>, b: Set<T>): Set<T> {
  const out = new Set<T>();
  for (const item of a) {
    if (b.has(item)) out.add(item);
  }
  return out;
}

function difference<T>(a: Set<T>, b: Set<T>): Set<T> {
  const out = new Set<T>();
  for (const item of a) {
    if (!b.has(item)) out.add(item);
  }
  return out;
}

function union<T>(...sets: Set<T>[]): Set<T> {
  const out = new Set<T>();
  for (const s of sets) {
    for (const item of s) out.add(item);
  }
  return out;
}

function walkFiles(dir: string, predicate?: (file: string) => boolean): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && (!predicate || predicate(full))) {
      results.push(full);
    }
  }
  return results.sort();
}

function formatCounterexample(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value || '—';
  return JSON.stringify(value);
}

interface CliOptionEntry {
  name?: string;
  options?: Array<[string[], ...unknown[]]>;
}

interface CliSpec {
  globalFlags: Set<string>;
  cmdFlags: Map<string, Set<string>>;
  allValidFlags: Set<string>;
  topCmds: Set<string>;
  cliFlagLiterals: Set<string>;
}

interface CommandFlagUse {
  top: string;
  sub: string | null;
  flags: string[];
}

interface SkillFlagUse extends CommandFlagUse {
  file: string;
  line: number;
}

// ---------------------------------------------------------------------------
// Dynamic CLI spec & skills markdown flag extraction
// ---------------------------------------------------------------------------
function loadCliSpec(repoRoot: string): CliSpec {
  const appDir = path.join(repoRoot, 'skills', 'autoskill', 'app', 'autoskill');
  const cliOptionsPath = path.join(appDir, 'cli-options.json');
  const entries = JSON.parse(fs.readFileSync(cliOptionsPath, 'utf8')) as CliOptionEntry[];

  const globalFlags = new Set<string>(['--help']);
  const cmdFlags = new Map<string, Set<string>>();
  const allValidFlags = new Set<string>(['--help']);
  const topCmds = new Set<string>();

  for (const entry of entries) {
    const name = String(entry?.name ?? '').trim();
    const opts = new Set<string>();
    for (const optPair of Array.isArray(entry?.options) ? entry.options : []) {
      const names = Array.isArray(optPair) && Array.isArray(optPair[0]) ? optPair[0] : [];
      for (const flag of names) {
        if (typeof flag === 'string' && flag.startsWith('--')) {
          opts.add(flag);
          allValidFlags.add(flag);
        }
      }
    }
    if (!name) {
      for (const f of opts) globalFlags.add(f);
    } else {
      cmdFlags.set(name, opts);
      const topCmd = name.split(/\s+/)[0];
      if (topCmd) topCmds.add(topCmd);
    }
  }

  // Dynamically discover any extra `--flag` tokens explicitly referenced in cli.mjs / qa-cli.mjs
  const cliFlagLiterals = new Set<string>();
  for (const candidate of ['cli.mts', 'qa-cli.mts']) {
    const p = path.join(appDir, candidate);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');
    for (const m of src.matchAll(/['"](--[a-z][a-z0-9-]*)['"]/g)) {
      const flag = m[1];
      if (flag) {
        cliFlagLiterals.add(flag);
        allValidFlags.add(flag);
      }
    }
  }

  return { globalFlags, cmdFlags, allValidFlags, topCmds, cliFlagLiterals };
}

function tokenizeCliSnippet(snippet: string): string[] {
  const tokens: string[] = [];
  const re = /"[^"]*"|'[^']*'|[^\s]+/g;
  for (const m of snippet.matchAll(re)) {
    let tok = m[0];
    if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
      tok = tok.slice(1, -1);
    }
    tokens.push(tok);
  }
  return tokens;
}

function extractCommandFlagUses(snippet: string, topCmds: Set<string>): CommandFlagUse[] {
  const results: CommandFlagUse[] = [];
  const trimmed = snippet.trim();
  if (!trimmed || trimmed.startsWith('#')) return results;

  // Match lines invoking autoskill / ./autoskill / autoskill.cmd / node ... cli.mjs
  const invMatch = trimmed.match(
    /^(?:\$\s*)?(?:\.\/autoskill|autoskill\.cmd|autoskill|node\s+\S*(?:cli|qa-cli)\.mjs)\s+(.*)$/,
  );
  if (!invMatch || !invMatch[1]) return results;

  const tokens = tokenizeCliSnippet(invMatch[1]);
  if (!tokens.length) return results;

  // Skip leading global flags before the command name
  let idx = 0;
  const leadingFlags: string[] = [];
  while (idx < tokens.length && (tokens[idx]?.startsWith('--') ?? false)) {
    const flag = (tokens[idx] ?? '').split('=')[0] ?? '';
    if (/^--[a-z][a-z0-9-]*$/.test(flag)) leadingFlags.push(flag);
    idx += 1;
    // Skip flag value if next token looks like a value (not another flag and not a top cmd)
    const nextTok = tokens[idx];
    if (nextTok !== undefined && !nextTok.startsWith('-') && !topCmds.has(nextTok)) {
      idx += 1;
    }
  }

  const top = tokens[idx];
  if (top === undefined || !topCmds.has(top)) return results;

  let sub: string | null = null;
  let argStart = idx + 1;
  const maybeSub = tokens[argStart];
  if (maybeSub !== undefined && /^[a-z][a-z0-9-]*$/.test(maybeSub)) {
    sub = maybeSub;
    argStart += 1;
  }

  const flags = [...leadingFlags];
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok === '--') break;
    if (tok.startsWith('--')) {
      const flag = tok.split('=')[0] ?? '';
      if (/^--[a-z][a-z0-9-]*$/.test(flag)) flags.push(flag);
    }
  }

  results.push({ top, sub, flags });
  return results;
}

function collectSkillFlagUses(
  repoRoot: string,
  topCmds: Set<string>,
): { mdFiles: string[]; uses: SkillFlagUse[]; docFlags: Set<string> } {
  const skillsDir = path.join(repoRoot, 'skills');
  const mdFiles = walkFiles(skillsDir, (f) => f.endsWith('.md'));
  const uses: SkillFlagUse[] = [];
  const docFlags = new Set<string>();

  for (const file of mdFiles) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    let inFence = false;
    let fenceLang = '';

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const stripped = line.trim();
      if (stripped.startsWith('```')) {
        if (!inFence) {
          inFence = true;
          fenceLang = stripped.slice(3).trim().toLowerCase();
        } else {
          inFence = false;
          fenceLang = '';
        }
        continue;
      }

      if (inFence) {
        if (['sh', 'bash', 'shell', 'console', 'ps1', 'powershell', 'cmd', ''].includes(fenceLang)) {
          for (const use of extractCommandFlagUses(stripped, topCmds)) {
            uses.push({ file: rel, line: i + 1, ...use });
            for (const fl of use.flags) docFlags.add(fl);
          }
        }
      } else {
        for (const bt of line.matchAll(/`([^`]+)`/g)) {
          const snippet = bt[1];
          if (!snippet) continue;
          for (const use of extractCommandFlagUses(snippet, topCmds)) {
            uses.push({ file: rel, line: i + 1, ...use });
            for (const fl of use.flags) docFlags.add(fl);
          }
        }
      }
    }
  }

  return { mdFiles, uses, docFlags };
}

// ---------------------------------------------------------------------------
// Dynamic status-set extraction from completion-gate.mjs
// ---------------------------------------------------------------------------
function extractConstSet(source: string, name: string): Set<string> | null {
  const re = new RegExp(`const\\s+${name}\\s*=\\s*new\\s+Set\\(\\[([\\s\\S]*?)\\]\\)`);
  const match = source.match(re);
  if (!match || !match[1]) return null;
  const values: string[] = [];
  for (const m of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
    if (m[1]) values.push(m[1]);
  }
  return new Set(values);
}

interface HostOpsModule {
  TASK_OPERATIONS: readonly string[];
  READ_ONLY_TASK_OPERATIONS: readonly string[];
  COVERAGE_GET_ROUTES: Record<string, string>;
  COVERAGE_POST_ROUTES: Record<string, string>;
  COVERAGE_OPERATIONS: readonly string[];
  MODEL_TASK_OPERATIONS: readonly string[];
}

interface ContextBudgetModule {
  boundJson: (value: unknown, limit: number) => string;
}

interface TargetSemanticsModule {
  normalizeBareRefToken: (map: Record<string, unknown> | null, token: string | null | undefined) => string | null | undefined;
  isNestedRef: (refs: Record<string, unknown> | null | undefined, token: string) => boolean;
  isSensitiveInputSpec: (spec: { tagName: string; type: string; autocomplete: string }) => boolean;
  READ_FORM_CONTROL_VALUE_FN: (el: {
    tagName: string;
    type: string;
    autocomplete: string;
    value: string;
    checked: boolean;
    innerText: string;
    textContent: string;
    getAttribute: (attr: string) => string;
  }) => string;
}

interface TheoremRecord {
  id: string;
  name: string;
  formula: string;
  verdict: 'PROVED' | 'DISPROVED';
  samples: number;
  counterexample: unknown;
  details?: Record<string, unknown>;
}

interface FlagViolation {
  file: string;
  line: number;
  command: string;
  flag: string;
  knownElsewhere: boolean;
}

// ---------------------------------------------------------------------------
// Main proof runner
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const hostOps = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'plugin', 'host-operations.mts')).href
  )) as HostOpsModule;
  const contextBudget = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'plugin', 'context-budget.mts')).href
  )) as ContextBudgetModule;
  const targetSemantics = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'core', 'target-semantics.mts')).href
  )) as TargetSemanticsModule;
  const completionGatePath = path.join(
    REPO_ROOT,
    'skills',
    'autoskill',
    'app',
    'autoskill',
    'testing',
    'completion-gate.mts',
  );
  const completionGateSource = fs.readFileSync(completionGatePath, 'utf8');

  const theorems: TheoremRecord[] = [];
  const addTheorem = (
    id: string,
    name: string,
    formula: string,
    proved: boolean,
    samples: number,
    counterexample: unknown = null,
    details?: Record<string, unknown>,
  ): void => {
    theorems.push({
      id,
      name,
      formula,
      verdict: proved ? 'PROVED' : 'DISPROVED',
      samples,
      counterexample,
      ...(details ? { details } : {}),
    });
  };

  // =========================================================================
  // 1. Set Inclusion & Disjointness Theorems
  // =========================================================================

  // T1: S_skills_flags ⊆ S_cli_options
  const { globalFlags, cmdFlags, allValidFlags, topCmds } = loadCliSpec(REPO_ROOT);
  const { mdFiles, uses, docFlags } = collectSkillFlagUses(REPO_ROOT, topCmds);
  const t1Violations: FlagViolation[] = [];
  for (const use of uses) {
    const fullCmd = use.sub ? `${use.top} ${use.sub}` : use.top;
    let allowed: Set<string>;
    if (cmdFlags.has(fullCmd)) {
      allowed = union(cmdFlags.get(fullCmd) ?? new Set(), globalFlags, cmdFlags.get(use.top) ?? new Set());
    } else if (cmdFlags.has(use.top)) {
      allowed = union(cmdFlags.get(use.top) ?? new Set(), globalFlags);
      for (const [k, v] of cmdFlags.entries()) {
        if (k.startsWith(`${use.top} `)) {
          for (const f of v) allowed.add(f);
        }
      }
    } else {
      allowed = allValidFlags;
    }

    for (const fl of use.flags) {
      if (!globalFlags.has(fl) && !allowed.has(fl)) {
        t1Violations.push({
          file: use.file,
          line: use.line,
          command: fullCmd,
          flag: fl,
          knownElsewhere: allValidFlags.has(fl),
        });
      }
    }
  }
  const t1Samples = uses.reduce((acc, u) => acc + u.flags.length, 0);
  const firstViolation = t1Violations[0];
  addTheorem(
    'T1',
    'Skills flags subset of CLI options',
    'S_skills_flags ⊆ S_cli_options',
    t1Violations.length === 0,
    t1Samples,
    firstViolation
      ? `${firstViolation.file}:${firstViolation.line} (${firstViolation.command} ${firstViolation.flag})`
      : null,
    {
      markdownFilesScanned: mdFiles.length,
      commandInvocationsScanned: uses.length,
      distinctDocumentedFlags: docFlags.size,
      violationCount: t1Violations.length,
      violations: t1Violations.slice(0, 10),
    },
  );

  // T2: S_readonly_ops ∩ S_mutating_ops = ∅ (strict partition of plugin/host-operations.mts ops)
  const taskOpsSet = new Set(hostOps.TASK_OPERATIONS);
  const readonlyOpsSet = new Set(hostOps.READ_ONLY_TASK_OPERATIONS);
  const mutatingOpsSet = difference(taskOpsSet, readonlyOpsSet);
  const coveragePostSet = new Set(Object.keys(hostOps.COVERAGE_POST_ROUTES));
  const t2OverlapPartition = intersection(readonlyOpsSet, mutatingOpsSet);
  const t2OverlapPost = intersection(readonlyOpsSet, coveragePostSet);
  const t2MissingFromTaskOps = difference(readonlyOpsSet, taskOpsSet);
  const t2UnionEqualsAll =
    union(readonlyOpsSet, mutatingOpsSet).size === taskOpsSet.size
    && difference(taskOpsSet, union(readonlyOpsSet, mutatingOpsSet)).size === 0;
  const t2Proved =
    t2OverlapPartition.size === 0
    && t2OverlapPost.size === 0
    && t2MissingFromTaskOps.size === 0
    && t2UnionEqualsAll
    && readonlyOpsSet.size > 0
    && mutatingOpsSet.size > 0;
  const t2Counter =
    [...t2OverlapPartition][0]
    ?? [...t2OverlapPost][0]
    ?? [...t2MissingFromTaskOps][0]
    ?? (!t2UnionEqualsAll ? 'union(readonly, mutating) != TASK_OPERATIONS' : null);
  addTheorem(
    'T2',
    'Read-only / mutating ops partition',
    'S_readonly_ops ∩ S_mutating_ops = ∅',
    t2Proved,
    taskOpsSet.size,
    t2Counter,
    {
      totalTaskOps: taskOpsSet.size,
      readonlyCount: readonlyOpsSet.size,
      mutatingCount: mutatingOpsSet.size,
      readonlyOps: [...readonlyOpsSet],
      mutatingOps: [...mutatingOpsSet],
    },
  );

  // T3: S_coverage_get ∩ S_coverage_post = ∅
  const covGetOps = new Set(Object.keys(hostOps.COVERAGE_GET_ROUTES));
  const covPostOps = new Set(Object.keys(hostOps.COVERAGE_POST_ROUTES));
  const covGetPaths = new Set(Object.values(hostOps.COVERAGE_GET_ROUTES));
  const covPostPaths = new Set(Object.values(hostOps.COVERAGE_POST_ROUTES));
  const covAllOps = new Set(hostOps.COVERAGE_OPERATIONS);
  const t3OpOverlap = intersection(covGetOps, covPostOps);
  const t3PathOverlap = intersection(covGetPaths, covPostPaths);
  const t3UnionDiff = difference(covAllOps, union(covGetOps, covPostOps));
  const t3ExtraDiff = difference(union(covGetOps, covPostOps), covAllOps);
  const t3Proved =
    t3OpOverlap.size === 0
    && t3PathOverlap.size === 0
    && t3UnionDiff.size === 0
    && t3ExtraDiff.size === 0;
  const t3Counter =
    [...t3OpOverlap][0]
    ?? [...t3PathOverlap][0]
    ?? [...t3UnionDiff][0]
    ?? [...t3ExtraDiff][0]
    ?? null;
  addTheorem(
    'T3',
    'Coverage GET/POST disjointness',
    'S_coverage_get ∩ S_coverage_post = ∅',
    t3Proved,
    covGetOps.size + covPostOps.size,
    t3Counter,
    {
      getOps: [...covGetOps],
      postOps: [...covPostOps],
      getPaths: [...covGetPaths],
      postPaths: [...covPostPaths],
    },
  );

  // T4: S_model_task_ops ⊆ S_task_ops
  const modelTaskOpsSet = new Set(hostOps.MODEL_TASK_OPERATIONS);
  const t4Diff = difference(modelTaskOpsSet, taskOpsSet);
  const t4Excluded = difference(taskOpsSet, modelTaskOpsSet);
  addTheorem(
    'T4',
    'Model task ops subset of task ops',
    'S_model_task_ops ⊆ S_task_ops',
    t4Diff.size === 0 && modelTaskOpsSet.size > 0,
    modelTaskOpsSet.size,
    t4Diff.size > 0 ? [...t4Diff][0] : null,
    {
      modelTaskOpsCount: modelTaskOpsSet.size,
      taskOpsCount: taskOpsSet.size,
      excludedFromModel: [...t4Excluded],
    },
  );

  // =========================================================================
  // 2. Idempotence Proofs: f(f(x)) = f(x)
  // =========================================================================

  // T5: normalizeBareRefToken idempotence
  const { normalizeBareRefToken, isNestedRef, isSensitiveInputSpec, READ_FORM_CONTROL_VALUE_FN } = targetSemantics;
  const protoBase = { e9: { role: 'button' }, toString: { locators: ['proto'] }, constructor: { locators: ['proto'] } };
  const refMaps: Array<{ name: string; map: Record<string, unknown> | null }> = [
    { name: 'standard', map: { e1: {}, e2: { locators: ['x'] }, f1e2: { locators: ['frame'] }, f2e10: {} } },
    { name: 'inherited', map: Object.assign(Object.create(protoBase) as Record<string, unknown>, { e1: {} }) },
    { name: 'empty', map: {} },
    { name: 'null', map: null },
  ];
  const refTokens: Array<string | null | undefined> = [
    'e1',
    'e2',
    'f1e2',
    'f2e10',
    '@e1',
    '@f1e2',
    'e9',
    'e99',
    '  e1  ',
    'toString',
    'constructor',
    '__proto__',
    'hasOwnProperty',
    '',
    null,
    undefined,
  ];
  let t5Samples = 0;
  let t5Counter: string | null = null;
  for (const { name, map } of refMaps) {
    for (const token of refTokens) {
      t5Samples += 1;
      const once = normalizeBareRefToken(map, token);
      const twice = normalizeBareRefToken(map, once);
      if (!Object.is(once, twice)) {
        t5Counter = `${name}[${JSON.stringify(token)}]: f(x)=${JSON.stringify(once)} vs f(f(x))=${JSON.stringify(twice)}`;
        break;
      }
      // Prototype non-leakage check: inherited keys must not gain '@'
      if (
        name === 'inherited'
        && typeof token === 'string'
        && ['e9', 'toString', 'constructor', '__proto__', 'hasOwnProperty'].includes(token)
      ) {
        if (once !== token) {
          t5Counter = `prototype leak on ${name}[${JSON.stringify(token)}] -> ${JSON.stringify(once)}`;
          break;
        }
      }
    }
    if (t5Counter) break;
  }
  addTheorem(
    'T5',
    'normalizeBareRefToken idempotence',
    '∀(r,t): f(r, f(r, t)) = f(r, t)',
    t5Counter === null,
    t5Samples,
    t5Counter,
  );

  // T6: isNestedRef non-leakage invariant (own vs inherited prototype keys)
  const inheritedLocatorsEntry = Object.create({ locators: ['leaked'] }) as Record<string, unknown>;
  const nestedTestCases: Array<{
    refs: Record<string, unknown> | null | undefined;
    token: string;
    expected: boolean;
    label: string;
  }> = [
    { refs: { f1e2: { locators: ['frame'] } }, token: '@f1e2', expected: true, label: 'own-ref/own-locators' },
    { refs: { e1: {} }, token: '@e1', expected: false, label: 'own-ref/no-locators' },
    { refs: { f1e2: inheritedLocatorsEntry }, token: '@f1e2', expected: false, label: 'own-ref/inherited-locators' },
    { refs: Object.create({ f1e2: { locators: ['leaked'] } }) as Record<string, unknown>, token: '@f1e2', expected: false, label: 'inherited-ref/own-locators' },
    { refs: { f1e2: { locators: ['frame'] } }, token: 'f1e2', expected: false, label: 'bare-token' },
    { refs: { f1e2: { locators: ['frame'] } }, token: '@missing', expected: false, label: 'missing-ref' },
    { refs: Object.create(protoBase) as Record<string, unknown>, token: '@toString', expected: false, label: 'proto-toString' },
    { refs: Object.create(protoBase) as Record<string, unknown>, token: '@constructor', expected: false, label: 'proto-constructor' },
    { refs: Object.create(protoBase) as Record<string, unknown>, token: '@hasOwnProperty', expected: false, label: 'proto-hasOwnProperty' },
    { refs: Object.create(protoBase) as Record<string, unknown>, token: '@__proto__', expected: false, label: 'proto-__proto__' },
    { refs: null, token: '@f1e2', expected: false, label: 'null-refs' },
    { refs: undefined, token: '@f1e2', expected: false, label: 'undefined-refs' },
  ];
  let t6Samples = 0;
  let t6Counter: string | null = null;
  for (const tc of nestedTestCases) {
    t6Samples += 1;
    const actual = isNestedRef(tc.refs, tc.token);
    if (typeof actual !== 'boolean' || actual !== tc.expected) {
      t6Counter = `${tc.label}: expected ${tc.expected}, got ${JSON.stringify(actual)}`;
      break;
    }
  }
  addTheorem(
    'T6',
    'isNestedRef prototype non-leakage',
    'isNestedRef(r, @k) ⇔ hasOwn(r,k) ∧ hasOwn(r[k], locators)',
    t6Counter === null,
    t6Samples,
    t6Counter,
  );

  // T7: boundJson idempotence on plain and non-plain objects
  const { boundJson } = contextBudget;
  const boundSamples: Array<{ label: string; value: unknown; limit: number }> = [
    { label: 'plain-small', value: { a: 1, b: 'hello', nested: { arr: [1, 2, 3] } }, limit: 4000 },
    { label: 'plain-long-text', value: { status: 'ok', message: 'x'.repeat(2500), items: Array.from({ length: 40 }, (_, i) => ({ id: i, text: `item-${i}` })) }, limit: 1800 },
    { label: 'date-valid', value: { d: new Date('2026-01-15T12:34:56.000Z') }, limit: 4000 },
    { label: 'date-invalid', value: { d: new Date('invalid') }, limit: 4000 },
    { label: 'error', value: { err: Object.assign(new Error('boom'), { code: 'E_TEST' }) }, limit: 4000 },
    { label: 'map', value: { m: new Map<string, string | number>([['k1', 'v1'], ['k2', 42]]) }, limit: 4000 },
    { label: 'set', value: { s: new Set<string | number>(['alpha', 'beta', 3]) }, limit: 4000 },
    { label: 'url', value: { u: new URL('https://example.com/path?a=1#frag') }, limit: 4000 },
    { label: 'regexp', value: { r: /abc\d+/gi }, limit: 4000 },
    { label: 'combined-non-plain', value: { d: new Date('2026-06-01T00:00:00Z'), e: new Error('fail'), m: new Map([['a', 1]]), s: new Set([1, 2]), u: new URL('https://example.org/') }, limit: 4000 },
  ];
  let t7Samples = 0;
  let t7Counter: string | null = null;
  for (const sample of boundSamples) {
    t7Samples += 1;
    const once = boundJson(sample.value, sample.limit);
    let parsed: unknown;
    try {
      parsed = JSON.parse(once);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      t7Counter = `${sample.label}: boundJson output is not valid JSON (${msg})`;
      break;
    }
    const twiceParsed = boundJson(parsed, sample.limit);
    if (twiceParsed !== once) {
      t7Counter = `${sample.label}: boundJson(parse(y)) !== y (len ${twiceParsed.length} vs ${once.length})`;
      break;
    }
    const twiceString = boundJson(once, sample.limit);
    if (once.length <= sample.limit && twiceString !== once) {
      t7Counter = `${sample.label}: boundJson(y) !== y for string within limit`;
      break;
    }
  }
  addTheorem(
    'T7',
    'boundJson idempotence',
    '∀x ∈ D_obj: boundJson(parse(boundJson(x))) = boundJson(x)',
    t7Counter === null,
    t7Samples,
    t7Counter,
  );

  // =========================================================================
  // 3. Security Soundness Proof: ∀x ∈ D_sensitive, read(x) = ε
  // =========================================================================

  // T8: Exhaustive Cartesian product over types × autocomplete
  const types = ['password', 'text', 'tel', 'email'];
  const autocompletes = [
    'current-password',
    'new-password',
    'one-time-code',
    'cc-number',
    'cc-csc',
    'username',
    '',
  ];
  let t8Samples = 0;
  let t8SensitiveCount = 0;
  let t8Counter: string | null = null;
  for (const type of types) {
    for (const autocomplete of autocompletes) {
      t8Samples += 1;
      const spec = { tagName: 'INPUT', type, autocomplete };
      const el = {
        tagName: 'INPUT',
        type,
        autocomplete,
        value: 'SUPER_SECRET_VALUE_9999',
        checked: true,
        innerText: '',
        textContent: '',
        getAttribute: (attr: string) => (attr === 'autocomplete' ? autocomplete : ''),
      };
      const isSens = isSensitiveInputSpec(spec);
      const readVal = READ_FORM_CONTROL_VALUE_FN(el);
      if (isSens) {
        t8SensitiveCount += 1;
        if (readVal !== '') {
          t8Counter = `LEAK on (${type}, "${autocomplete}"): read=${JSON.stringify(readVal)}`;
          break;
        }
      } else if (readVal !== 'SUPER_SECRET_VALUE_9999') {
        t8Counter = `OVER-MASK on (${type}, "${autocomplete}"): read=${JSON.stringify(readVal)}`;
        break;
      }
    }
    if (t8Counter) break;
  }
  addTheorem(
    'T8',
    'Sensitive input read soundness',
    '∀x ∈ D_sensitive: read(x) = ε',
    t8Counter === null && t8SensitiveCount > 0,
    t8Samples,
    t8Counter,
    {
      cartesianSize: types.length * autocompletes.length,
      sensitiveCount: t8SensitiveCount,
      nonSensitiveCount: t8Samples - t8SensitiveCount,
    },
  );

  // =========================================================================
  // 4. Status Partition Proof (completion-gate.mjs)
  // =========================================================================

  // T9: Pairwise disjointness of PASS, FAIL, BLOCKED
  const passSet = extractConstSet(completionGateSource, 'PASS_STATUSES');
  const failSet = extractConstSet(completionGateSource, 'FAIL_STATUSES');
  const blockedSet = extractConstSet(completionGateSource, 'BLOCKED_STATUSES');
  let t9Counter: string | null = null;
  let t9Samples = 0;
  if (!passSet || !failSet || !blockedSet) {
    t9Counter = 'Could not extract PASS_STATUSES / FAIL_STATUSES / BLOCKED_STATUSES from completion-gate.mjs';
  } else {
    t9Samples = passSet.size + failSet.size + blockedSet.size;
    const pf = intersection(passSet, failSet);
    const pb = intersection(passSet, blockedSet);
    const fb = intersection(failSet, blockedSet);
    if (passSet.size === 0 || failSet.size === 0 || blockedSet.size === 0) {
      t9Counter = 'One or more status sets is empty';
    } else if (pf.size > 0) {
      t9Counter = `PASS ∩ FAIL = {${[...pf].join(', ')}}`;
    } else if (pb.size > 0) {
      t9Counter = `PASS ∩ BLOCKED = {${[...pb].join(', ')}}`;
    } else if (fb.size > 0) {
      t9Counter = `FAIL ∩ BLOCKED = {${[...fb].join(', ')}}`;
    }
  }
  addTheorem(
    'T9',
    'Completion-gate status partition',
    'PASS ∩ FAIL = ∅ ∧ PASS ∩ BLOCKED = ∅ ∧ FAIL ∩ BLOCKED = ∅',
    t9Counter === null,
    t9Samples,
    t9Counter,
    passSet && failSet && blockedSet
      ? {
          PASS: [...passSet],
          FAIL: [...failSet],
          BLOCKED: [...blockedSet],
        }
      : undefined,
  );

  // =========================================================================
  // Output summary
  // =========================================================================
  const provedCount = theorems.filter((t) => t.verdict === 'PROVED').length;
  const disprovedCount = theorems.length - provedCount;
  const allProved = disprovedCount === 0;

  if (JSON_MODE) {
    console.log(
      JSON.stringify(
        {
          nodeVersion: process.version,
          timestamp: new Date().toISOString(),
          allProved,
          provedCount,
          disprovedCount,
          totalTheorems: theorems.length,
          theorems,
        },
        null,
        2,
      ),
    );
  } else {
    const headers = ['Theorem', 'Formula', 'Verdict (PROVED/DISPROVED)', 'Samples', 'Counterexample'];
    const rows = theorems.map((t) => [
      `${t.id} ${t.name}`,
      t.formula,
      t.verdict,
      String(t.samples),
      formatCounterexample(t.counterexample),
    ]);
    const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
    const fmtRow = (r: string[]): string => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ');
    const sep = widths.map((w) => '-'.repeat(w)).join('-+-');

    console.log(fmtRow(headers));
    console.log(sep);
    for (const row of rows) {
      console.log(fmtRow(row));
    }
    console.log('');
    console.log(`Result: ${provedCount}/${theorems.length} PROVED, ${disprovedCount} DISPROVED (Node ${process.version})`);
  }

  process.exitCode = allProved ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
