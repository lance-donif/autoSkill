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
import { createRequire, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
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
    for (const item of s) {
      out.add(item);
    }
  }
  return out;
}

function walkFiles(dir: string, predicate?: (file: string) => boolean): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const runtimeWorkspaceDir = path.resolve(REPO_ROOT, 'skills', 'autoskill', 'workspace');
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path.resolve(full) === runtimeWorkspaceDir) continue;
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
      for (const f of opts) {
        globalFlags.add(f);
      }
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
    /^(?:\$\s*)?(?:\.\/autoskill|autoskill\.cmd|autoskill|node\s+\S*(?:cli|qa-cli)\.(?:mts|mjs))\s+(.*)$/,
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
            for (const fl of use.flags) {
              docFlags.add(fl);
            }
          }
        }
      } else {
        for (const bt of line.matchAll(/`([^`]+)`/g)) {
          const snippet = bt[1];
          if (!snippet) continue;
          for (const use of extractCommandFlagUses(snippet, topCmds)) {
            uses.push({ file: rel, line: i + 1, ...use });
            for (const fl of use.flags) {
              docFlags.add(fl);
            }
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
          for (const f of v) {
            allowed.add(f);
          }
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
  const READ_ONLY_POST_ALLOWLIST = new Set(['coverage.gaps']);
  const coveragePostSet = new Set(Object.keys(hostOps.COVERAGE_POST_ROUTES));
  const mutatingPostSet = difference(coveragePostSet, READ_ONLY_POST_ALLOWLIST);
  const t2OverlapPartition = intersection(readonlyOpsSet, mutatingOpsSet);
  const t2OverlapPost = intersection(readonlyOpsSet, mutatingPostSet);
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
  // 5. Stage 0 Security, Limit, Rules & Normalization Theorems
  // =========================================================================

  // T_center_isolation: S_sensitive_routes ⊆ S_center_local_only
  const serverDir = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'server');
  const serverFiles = walkFiles(serverDir, (f) => f.endsWith('.mts'));
  const registeredRoutes = new Set<string>();
  const routeRe = /app\.(?:get|post|put|patch|delete|apiRoute)\s*\(\s*['"]([^'"]+)['"]/g;
  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(routeRe)) {
      const routePath = m[1]?.trim();
      if (routePath?.startsWith('/api/')) {
        registeredRoutes.add(routePath);
      }
    }
  }
  const sensitivePrefixes = ['/api/system', '/api/data', '/api/sync', '/api/host', '/api/secrets', '/api/diagnostics', '/api/bridge', '/api/browser/raw', '/api/shares/import', '/api/shares/upload', '/api/settings'];
  const sensitiveRoutes = new Set<string>();
  for (const r of registeredRoutes) {
    const normalized = r.replace(/\/+$/, '');
    if (sensitivePrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
      sensitiveRoutes.add(normalized);
    }
  }
  const appMtsPath = path.join(serverDir, 'app.mts');
  const appMtsSrc = fs.readFileSync(appMtsPath, 'utf8');
  const guardMatch = appMtsSrc.match(/export\s+function\s+isCenterLocalOnlyPath\s*\([^)]*\)\s*(?::\s*boolean)?\s*\{\s*return\s*\(([\s\S]*?)\);\s*\}/);
  const guardExact = new Set<string>();
  const guardPrefixes = new Set<string>();
  if (guardMatch?.[1]) {
    const body = guardMatch[1];
    for (const m of body.matchAll(/trimmedPath\s*===\s*['"]([^'"]+)['"]/g)) {
      if (m[1]) guardExact.add(m[1]);
    }
    for (const m of body.matchAll(/trimmedPath\.startsWith\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (m[1]) guardPrefixes.add(m[1]);
    }
  }
  const isGuarded = (routePath: string): boolean => {
    const sample = routePath.replace(/\{[^}]+\}/g, 'sample-id').replace(/\/+$/, '');
    if (guardExact.has(routePath) || guardExact.has(sample)) return true;
    for (const p of guardPrefixes) {
      if (routePath.startsWith(p) || sample.startsWith(p)) return true;
    }
    return false;
  };
  const centerUncovered = [...sensitiveRoutes].filter((r) => !isGuarded(r)).sort();
  addTheorem(
    'T_center_isolation',
    'Center local-only guard covers sensitive routes',
    'S_sensitive_routes ⊆ S_center_local_only',
    Boolean(guardMatch) && sensitiveRoutes.size > 0 && centerUncovered.length === 0,
    sensitiveRoutes.size,
    !guardMatch
      ? 'Could not extract isCenterLocalOnly from server/app.mts'
      : centerUncovered[0] ?? null,
    {
      serverFilesScanned: serverFiles.length,
      totalApiRoutes: registeredRoutes.size,
      sensitiveRouteCount: sensitiveRoutes.size,
      guardExact: [...guardExact],
      guardPrefixes: [...guardPrefixes],
      uncoveredCount: centerUncovered.length,
      uncoveredRoutes: centerUncovered,
    },
  );

  // T_secret_scrub_parity: S_stored_plaintext_secrets ⊆ S_log_scrub_literals
  const appRoot = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill');
  const reqFromApp = createRequire(path.join(appRoot, 'package.json'));
  let hasKoffi = false;
  try {
    reqFromApp.resolve('koffi');
    hasKoffi = true;
  } catch {
    hasKoffi = false;
  }
  if (!hasKoffi) {
    const koffiShimUrl = 'data:text/javascript,' + encodeURIComponent(
      'export default { load() { return { func() { return () => 0; } }; }, sizeof() { return 8; }, errno() { return 0; }, address() { return 0n; } };',
    );
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'koffi') return { url: koffiShimUrl, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
  }
  const secretsMod = (await import(pathToFileURL(path.join(appRoot, 'secrets.mts')).href)) as {
    setSecret: (name: string, value: string, root?: string) => void;
  };
  const platformAccountsMod = (await import(pathToFileURL(path.join(appRoot, 'platform-accounts.mts')).href)) as {
    upsertPlatform: (id: unknown, payload: unknown, root?: string) => Record<string, unknown>;
    upsertAccount: (id: unknown, payload: unknown, root?: string) => Record<string, unknown>;
  };
  const runtimeLogMod = (await import(pathToFileURL(path.join(appRoot, 'runtime-log.mts')).href)) as {
    scrubText: (value: unknown, limit?: number | null, root?: string) => string;
  };
  const pluginRuntimeLogMod = (await import(pathToFileURL(path.join(REPO_ROOT, 'plugin', 'runtime-log.mts')).href)) as {
    scrubText: (value: unknown, limit?: number, root?: string) => string;
  };
  const tmpRootScrub = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-prove-scrub-'));
  try {
    fs.mkdirSync(path.join(tmpRootScrub, '.local'), { recursive: true });
    fs.writeFileSync(path.join(tmpRootScrub, '.local', 'credentials.json'), '{}', 'utf8');
    const secretVal = 'plain-secret-12345';
    const acctPass = 'acct-pass-67890';
    const acctPassAfterWarmup = 'acct-wal-pass-99999';
    secretsMod.setSecret('K1', secretVal, tmpRootScrub);
    platformAccountsMod.upsertAccount(
      'acc_prove_1',
      { platform_id: 'plat_prove_1', username: 'alice', password: acctPass },
      tmpRootScrub,
    );
    // Warm up both app and plugin caches before WAL write.
    runtimeLogMod.scrubText('warmup', null, tmpRootScrub);
    pluginRuntimeLogMod.scrubText('warmup', undefined, tmpRootScrub);
    platformAccountsMod.upsertAccount(
      'acc_prove_wal',
      { platform_id: 'plat_prove_1', username: 'bob', password: acctPassAfterWarmup },
      tmpRootScrub,
    );
    const leaked: string[] = [];
    const checks: readonly [string, string, string][] = [
      ['app:kv:secret', runtimeLogMod.scrubText(`leaked=${secretVal}`, null, tmpRootScrub), secretVal],
      ['app:kv:pass', runtimeLogMod.scrubText(`leaked=${acctPass}`, null, tmpRootScrub), acctPass],
      ['app:raw:secret', runtimeLogMod.scrubText(`msg ${secretVal} end`, null, tmpRootScrub), secretVal],
      ['app:raw:pass', runtimeLogMod.scrubText(`msg ${acctPass} end`, null, tmpRootScrub), acctPass],
      ['app:raw:wal_pass', runtimeLogMod.scrubText(`raw ${acctPassAfterWarmup}`, null, tmpRootScrub), acctPassAfterWarmup],
      ['plugin:raw:secret', pluginRuntimeLogMod.scrubText(`msg ${secretVal} end`, undefined, tmpRootScrub), secretVal],
      ['plugin:raw:pass', pluginRuntimeLogMod.scrubText(`msg ${acctPass} end`, undefined, tmpRootScrub), acctPass],
      ['plugin:raw:wal_pass', pluginRuntimeLogMod.scrubText(`raw ${acctPassAfterWarmup}`, undefined, tmpRootScrub), acctPassAfterWarmup],
      ['app:cookie_multi', runtimeLogMod.scrubText('Cookie: a=1; custom_tok=UNSAVED_TOK_99', null, tmpRootScrub), 'UNSAVED_TOK_99'],
      ['app:json_spaced', runtimeLogMod.scrubText('{"password":"my spaced secret 88"}', null, tmpRootScrub), 'spaced secret 88'],
    ];
    for (const [label, output, needle] of checks) {
      if (output.includes(needle)) leaked.push(label);
    }
    addTheorem(
      'T_secret_scrub_parity',
      'Stored plaintext secrets scrubbed from runtime logs',
      'S_stored_plaintext_secrets ⊆ S_log_scrub_literals',
      leaked.length === 0,
      checks.length,
      leaked.length > 0 ? leaked[0] : null,
      {
        leakedCount: leaked.length,
        leaked,
      },
    );
  } finally {
    fs.rmSync(tmpRootScrub, { recursive: true, force: true });
  }

  // T_upload_limit_order: patchLimit ≤ multipartDefaultOrExplicitLimit ≤ httpBodyMaxBytes
  const dataMtsSrc = fs.readFileSync(path.join(serverDir, 'data.mts'), 'utf8');
  const httpMtsSrc = fs.readFileSync(path.join(serverDir, 'http.mts'), 'utf8');
  const evalBytesExpr = (expr: string): number | null => {
    const cleaned = expr.trim().replace(/\s+/g, '');
    if (!/^[0-9]+(?:\*[0-9]+)*$/.test(cleaned)) return null;
    return cleaned.split('*').reduce((acc, part) => acc * Number(part), 1);
  };
  const patchLimitMatch = dataMtsSrc.match(/data\.length\s*>\s*([0-9\s*]+)/);
  const patchLimit = patchLimitMatch?.[1] ? evalBytesExpr(patchLimitMatch[1]) : null;
  const applyPatchSection = dataMtsSrc.slice(Math.max(0, dataMtsSrc.indexOf("'/api/system/apply-patch'")));
  const explicitFormMatch = applyPatchSection.match(/request\.form\(\s*\{[\s\S]*?maxFileSize\s*:\s*([0-9\s*]+)/);
  const defaultFormMatch = httpMtsSrc.match(/async\s+form\s*\(\s*\{[\s\S]*?maxFileSize\s*=\s*([0-9\s*]+)/);
  const explicitFormLimit = explicitFormMatch?.[1] ? evalBytesExpr(explicitFormMatch[1]) : null;
  const defaultFormLimit = defaultFormMatch?.[1] ? evalBytesExpr(defaultFormMatch[1]) : null;
  const effectiveFormLimit = explicitFormLimit ?? defaultFormLimit;
  const bodyMaxMatch = httpMtsSrc.match(/async\s+body\s*\([^)]*\)\s*:\s*Promise<Buffer>\s*\{([\s\S]*?)\n  \}/);
  const bodyEnforcesLimit = Boolean(bodyMaxMatch?.[1] && /maxBodyBytes|max_body_bytes|maxBytes|413/.test(bodyMaxMatch[1]));
  const httpBodyMaxMatch = httpMtsSrc.match(/(?:maxBodyBytes|max_body_bytes)\s*[:=]\s*([0-9\s*]+)/);
  const httpBodyMaxBytes = httpBodyMaxMatch?.[1] ? evalBytesExpr(httpBodyMaxMatch[1]) : null;

  let tUploadCounter: string | null = null;
  if (patchLimit === null) {
    tUploadCounter = 'Could not extract patchLimit from server/data.mts';
  } else if (effectiveFormLimit === null) {
    tUploadCounter = 'Could not extract multipart maxFileSize from server/data.mts or server/http.mts';
  } else if (patchLimit > effectiveFormLimit) {
    tUploadCounter = `patchLimit (${patchLimit} / ${(patchLimit / (1024 * 1024)).toFixed(0)}MB) > multipartLimit (${effectiveFormLimit} / ${(effectiveFormLimit / (1024 * 1024)).toFixed(0)}MB)`;
  } else if (httpBodyMaxBytes !== null && effectiveFormLimit > httpBodyMaxBytes) {
    tUploadCounter = `multipartLimit (${effectiveFormLimit}) > httpBodyMaxBytes (${httpBodyMaxBytes})`;
  } else if (!bodyEnforcesLimit && httpBodyMaxBytes === null) {
    tUploadCounter = `http.mts Request.body() has no maxBodyBytes limit`;
  }
  addTheorem(
    'T_upload_limit_order',
    'Upload size limit monotonic order',
    'patchLimit ≤ multipartDefaultOrExplicitLimit ≤ httpBodyMaxBytes',
    tUploadCounter === null,
    3,
    tUploadCounter,
    {
      patchLimitBytes: patchLimit,
      explicitFormLimitBytes: explicitFormLimit,
      defaultFormLimitBytes: defaultFormLimit,
      effectiveFormLimitBytes: effectiveFormLimit,
      httpBodyMaxBytes,
      bodyEnforcesLimit,
    },
  );

  // T_agents_rules_coverage: check-rules.mts covers `pnpm run` and `.mts`
  const checkRulesSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check-rules.mts'), 'utf8');
  const matchAllRegexes = [...checkRulesSrc.matchAll(/agents\.matchAll\(\s*(\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\])+\/[gimsuy]*)\s*\)/g)].map((m) => m[1] ?? '');
  const scriptRegexLit = matchAllRegexes[0] ?? null;
  const targetRegexLit = matchAllRegexes[1] ?? null;
  const parseRegexLiteral = (lit: string | null): RegExp | null => {
    if (!lit) return null;
    const m = lit.match(/^\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\])+)\/([gimsuy]*)$/);
    if (!m?.[1]) return null;
    return new RegExp(m[1], m[2] ?? '');
  };
  const npmScriptRe = parseRegexLiteral(scriptRegexLit);
  const nodeTargetRe = parseRegexLiteral(targetRegexLit);
  const catchesPnpmRun = npmScriptRe ? [...'pnpm run nonexistent'.matchAll(npmScriptRe)].length > 0 : false;
  const catchesMtsTarget = nodeTargetRe ? [...'node scripts/nonexistent.mts'.matchAll(nodeTargetRe)].length > 0 : false;
  const tRulesMissing: string[] = [];
  if (!catchesPnpmRun) tRulesMissing.push(`npmScriptRe=${scriptRegexLit ?? 'missing'} misses "pnpm run nonexistent"`);
  if (!catchesMtsTarget) tRulesMissing.push(`nodeTargetRe=${targetRegexLit ?? 'missing'} misses "node scripts/nonexistent.mts"`);
  addTheorem(
    'T_agents_rules_coverage',
    'check-rules AGENTS command regex covers pnpm run and .mts',
    'matches(pnpm run x) ∧ matches(node scripts/x.mts)',
    tRulesMissing.length === 0,
    2,
    tRulesMissing.length > 0 ? tRulesMissing.join('; ') : null,
    {
      npmScriptRegex: scriptRegexLit,
      nodeTargetRegex: targetRegexLit,
      catchesPnpmRun,
      catchesMtsTarget,
    },
  );

  // T_no_null_to_none_artifact: null / undefined / "" never normalize to "None"
  const tmpRootNorm = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-prove-norm-'));
  try {
    const testValues: Array<null | undefined | string> = [null, undefined, ''];
    const platformFields = ['login_url'] as const;
    const accountFields = ['platform_id', 'environment_key', 'username', 'label'] as const;
    const noneViolations: string[] = [];
    let tNormSamples = 0;

    for (const field of platformFields) {
      for (const val of testValues) {
        tNormSamples += 1;
        const payload: Record<string, unknown> = { name: 'ProvePlat', [field]: val };
        try {
          const rec = platformAccountsMod.upsertPlatform(`plat_${field}_${String(val)}`, payload, tmpRootNorm);
          if (rec[field] === 'None') {
            noneViolations.push(`platform.${field}(${JSON.stringify(val)}) === "None"`);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          noneViolations.push(`platform.${field}(${JSON.stringify(val)}) threw: ${msg}`);
        }
      }
    }

    for (const field of accountFields) {
      for (const val of testValues) {
        tNormSamples += 1;
        const payload: Record<string, unknown> = { [field]: val };
        try {
          const rec = platformAccountsMod.upsertAccount(`acc_${field}_${String(val)}`, payload, tmpRootNorm);
          if (rec[field] === 'None') {
            noneViolations.push(`account.${field}(${JSON.stringify(val)}) === "None"`);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (field === 'platform_id' && msg.includes('标识')) {
            // Validation rejection is distinct from producing "None"
          } else {
            noneViolations.push(`account.${field}(${JSON.stringify(val)}) threw: ${msg}`);
          }
        }
      }
    }

    addTheorem(
      'T_no_null_to_none_artifact',
      'Null/undefined/empty inputs never normalize to "None"',
      '∀f ∈ {platform_id,login_url,environment_key,username,label}, ∀v ∈ {null,undefined,""}: norm(f,v) ≠ "None"',
      noneViolations.length === 0,
      tNormSamples,
      noneViolations[0] ?? null,
      {
        violationCount: noneViolations.length,
        violations: noneViolations,
      },
    );
  } finally {
    fs.rmSync(tmpRootNorm, { recursive: true, force: true });
  }

  // =========================================================================
  // Output summary
  // =========================================================================
  // T_biome_plugin_override: plugin/** in files.includes implies plugin/** in overrides[0].includes
  const biomeJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'biome.json'), 'utf8')) as {
    files?: { includes?: string[] };
    overrides?: Array<{ includes?: string[] }>;
  };
  const filesHasPlugin = Boolean(biomeJson.files?.includes?.includes('plugin/**'));
  const overrideHasPlugin = Boolean(biomeJson.overrides?.[0]?.includes?.includes('plugin/**'));
  addTheorem(
    'T_biome_plugin_override',
    'biome.json preserves plugin/** override parity',
    '("plugin/**" ∈ files.includes) ⇒ ("plugin/**" ∈ overrides[0].includes)',
    !filesHasPlugin || overrideHasPlugin,
    2,
    filesHasPlugin && !overrideHasPlugin ? 'overrides[0].includes missing plugin/**' : null,
    { filesHasPlugin, overrideHasPlugin },
  );

  // T_png_bounded_decode: source guards + live imported decodePngToRgba / validateJpegBounds checks
  const captchaModPath = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'captcha.mts');
  const captchaSrc = fs.readFileSync(captchaModPath, 'utf8');
  const pngGuards = [
    ['full_sig', captchaSrc.includes('0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a')],
    ['max_dim', captchaSrc.includes('MAX_PNG_DIM = 4096')],
    ['max_pixels', captchaSrc.includes('MAX_PNG_PIXELS = 4_194_304')],
    ['ihdr_len_13', captchaSrc.includes('chunk.length !== 13')],
    ['exact_inflate_len', captchaSrc.includes('inflated.length !== expectedLen')],
    ['filter_range', captchaSrc.includes('filter < 0 || filter > 4')],
    ['plte_bounds', captchaSrc.includes('pOff + 2 >= palette.length')],
  ] as const;
  const missingPngGuard = pngGuards.find(([, ok]) => !ok)?.[0] ?? null;

  const captchaMod = (await import(pathToFileURL(captchaModPath).href)) as {
    decodePngToRgba: (buf: Buffer) => { width: number; height: number; data: Uint8Array };
    validateJpegBounds: (buf: Buffer) => { width: number; height: number };
    MAX_PNG_DIM: number;
  };
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string | Buffer, data: Buffer, badCrc = false): Buffer => {
    const typeBuf = typeof type === 'string' ? Buffer.from(type, 'ascii') : type;
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBuf, data]);
    const crcVal = ((crc32(body) >>> 0) ^ (badCrc ? 0xdeadbeef : 0)) >>> 0;
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crcVal, 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
  };
  const makeIhdr = (w: number, h: number, colorType = 6): Buffer => {
    const d = Buffer.alloc(13);
    d.writeUInt32BE(w, 0);
    d.writeUInt32BE(h, 4);
    d[8] = 8; // bitDepth
    d[9] = colorType;
    return d;
  };
  const pixel1x1 = Buffer.from([0, 12, 34, 56, 255]); // filter=0, RGBA=(12,34,56,255)
  const idat1x1 = deflateSync(pixel1x1);
  const validPng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(1, 1, 6)),
    makeChunk('IDAT', idat1x1),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const badChunkTypePng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(1, 1, 6)),
    makeChunk(Buffer.from([0xc0, 0x42, 0x43, 0x44]), Buffer.alloc(0)),
    makeChunk('IDAT', idat1x1),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const badCrcPng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(1, 1, 6)),
    makeChunk('IDAT', idat1x1, true),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const plteAfterIdatPng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(1, 1, 2)),
    makeChunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3]))),
    makeChunk('PLTE', Buffer.from([255, 0, 0])),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const missingIendPng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(1, 1, 6)),
    makeChunk('IDAT', idat1x1),
  ]);
  const truncatedIendPng = validPng.subarray(0, validPng.length - 2);
  const oversizedJpeg = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    0x00, 0x10, // height = 16
    0x13, 0x88, // width = 5000 (> MAX_PNG_DIM=4096)
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
  const expectThrows = (label: string, fn: () => unknown): string | null => {
    try {
      fn();
      return `expected reject: ${label}`;
    } catch {
      return null;
    }
  };
  const pngRuntimeFailures: string[] = [];
  if (missingPngGuard) pngRuntimeFailures.push(`missing guard: ${missingPngGuard}`);
  try {
    const decoded = captchaMod.decodePngToRgba(validPng);
    if (
      decoded.width !== 1
      || decoded.height !== 1
      || decoded.data.length !== 4
      || decoded.data[0] !== 12
      || decoded.data[1] !== 34
      || decoded.data[2] !== 56
      || decoded.data[3] !== 255
    ) {
      pngRuntimeFailures.push('valid 1x1 CRC PNG pixel mismatch');
    }
  } catch (err: unknown) {
    pngRuntimeFailures.push(`valid PNG rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const [label, fn] of [
    ['8-bit_chunk_type', () => captchaMod.decodePngToRgba(badChunkTypePng)],
    ['bad_crc32', () => captchaMod.decodePngToRgba(badCrcPng)],
    ['plte_after_idat', () => captchaMod.decodePngToRgba(plteAfterIdatPng)],
    ['missing_iend', () => captchaMod.decodePngToRgba(missingIendPng)],
    ['truncated_iend', () => captchaMod.decodePngToRgba(truncatedIendPng)],
    ['oversized_jpeg_sof', () => captchaMod.validateJpegBounds(oversizedJpeg)],
  ] as const) {
    const fail = expectThrows(label, fn);
    if (fail) pngRuntimeFailures.push(fail);
  }
  addTheorem(
    'T_png_bounded_decode',
    'PNG/JPEG decoder enforces bounded dims, CRC-32, chunk order & IEND integrity',
    'validPng(h) ⇒ (W·H·4 ≤ 16MiB) ∧ (CRC32) ∧ (PLTE<IDAT) ∧ (IEND) ∧ (JPEG≤4096)',
    pngRuntimeFailures.length === 0,
    pngGuards.length + 7,
    pngRuntimeFailures[0] ?? null,
    { runtimeChecks: 7, sourceGuards: pngGuards.length, failures: pngRuntimeFailures },
  );

  // T_boundary_slot_completeness: source contract (15+1 suffixes incl. RULE) + live runtime verification
  const matrixPath = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'coverage', 'matrix.mts');
  const boundaryPath = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'design', 'boundary.mts');
  const coverageIdxPath = path.join(REPO_ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'coverage', 'index.mts');
  const matrixSrc = fs.readFileSync(matrixPath, 'utf8');
  const requiredSuffixes = [
    'MIN', 'MAX', 'BELOW_MIN', 'ABOVE_MAX',
    'BELOW_MIN_LEN', 'MIN_LEN', 'MAX_LEN', 'ABOVE_MAX_LEN',
    'DATE_MIN', 'DATE_BEFORE_MIN', 'DATE_MAX', 'DATE_AFTER_MAX',
    'FILE_OVERSIZE', 'PATTERN_INVALID', 'INVALID_ACCEPT',
    'RULE',
  ];
  const missingSuffix = requiredSuffixes.find((s) => !matrixSrc.includes(`${s}: [`)) ?? null;

  const matrixMod = (await import(pathToFileURL(matrixPath).href)) as {
    buildCoverageMatrix: (input: { obligations: unknown; evidence: unknown }) => {
      metrics: Record<string, number>;
      metric_details: Record<string, { numerator: number; denominator: number; rate: number }>;
    };
  };
  const boundaryMod = (await import(pathToFileURL(boundaryPath).href)) as {
    normalizeFeatureId: (raw: unknown) => string;
    generateNumericBoundaries: (spec: unknown) => { scenarios: Array<{ scenario_id: string; partition_key?: string; title?: string; input?: unknown; expected?: string; outcome?: string }> };
  };
  const covIdxMod = (await import(pathToFileURL(coverageIdxPath).href)) as {
    deriveObligations: (input: { inventory?: unknown; design?: unknown }) => unknown;
    collectEvidence: (input: { cases?: unknown; executions?: unknown; obligations?: unknown }) => unknown;
  };
  const evalCoverage = (inventory: unknown, scenarios: unknown[], cases: Array<{ id: string; actual?: string }>) => {
    const obligations = covIdxMod.deriveObligations({ inventory, design: { scenarios } });
    const executions = cases.map((c) => ({
      case_id: c.id,
      status: 'Pass',
      assertion_verified: true,
      assertions_total: 1,
      assertions_passed: 1,
      actions_total: 1,
      actions_verified: 1,
      actual: c.actual ?? 'ok',
    }));
    const evidence = covIdxMod.collectEvidence({ cases, executions, obligations });
    return matrixMod.buildCoverageMatrix({ obligations, evidence });
  };

  const bndRuntimeFailures: string[] = [];
  if (missingSuffix) bndRuntimeFailures.push(`missing alias: ${missingSuffix}`);

  // 1) Degenerate single-point numeric interval (min === max === 5) achieves boundary_coverage = 1.0
  const degenGen = boundaryMod.generateNumericBoundaries({
    feature_id: 'feat_degen',
    field: 'qty',
    type: 'number',
    min: 5,
    max: 5,
    step: 1,
  });
  const degenDesignScenarios = degenGen.scenarios.map((s) => ({
    scenario_id: s.scenario_id,
    feature_id: 'feat_degen',
    name: s.title ?? s.scenario_id,
    scenario_type: '边界',
    method: 'BVA',
    input: s.input,
    expected: s.expected ?? 'ok',
    outcome: s.outcome,
  }));
  const degenInv = {
    features: [{
      feature_id: 'feat_degen',
      name: 'Qty',
      kind: 'input',
      constraints: [{ field: 'qty', type: 'number', min: 5, max: 5, step: 1 }],
    }],
  };
  const degenCases = degenDesignScenarios.map((sc, idx) => ({
    id: `TC-DEGEN-${idx + 1}`,
    title: sc.name,
    lifecycle: 'active',
    assertions: [{ expected: sc.expected, actual: sc.outcome === 'reject' ? '校验失败已拦截' : '提交成功' }],
    extensions: {
      design_binding: { feature_id: 'feat_degen', scenario_id: sc.scenario_id },
    },
  }));
  const degenMatrix = evalCoverage(degenInv, degenDesignScenarios, degenCases);
  const degenRate = degenMatrix.metrics.boundary_coverage ?? 0;
  if (degenRate !== 1) {
    bndRuntimeFailures.push(`degenerate min===max boundary_coverage=${degenRate} (expected 1)`);
  }

  // 2) Chinese feature_id preserved (not collapsed to 'CONTROL')
  const zhA = boundaryMod.normalizeFeatureId('订单金额输入框');
  const zhB = boundaryMod.normalizeFeatureId('用户手机号输入框');
  if (zhA === 'CONTROL' || zhB === 'CONTROL' || zhA === zhB) {
    bndRuntimeFailures.push(`Chinese feature_id collapsed: "${zhA}" vs "${zhB}"`);
  }

  // 3) Same feature_id with two fields (fld_1 / fld_2) disambiguates boundary ownership
  const multiInv = {
    features: [{
      feature_id: 'feat_multi',
      name: 'MultiField',
      kind: 'input',
      constraints: [
        { field: 'fld_1', min: 1, max: 10 },
        { field: 'fld_2', min: 1, max: 10 },
      ],
    }],
  };
  const fld2OnlyScenarios = [
    { scenario_id: 'FEAT_MULTI.BOUNDARY.MIN', feature_id: 'feat_multi', name: 'fld_2 min', scenario_type: '边界', method: 'BVA', input: { fld_2: 1 }, expected: 'ok' },
    { scenario_id: 'FEAT_MULTI.BOUNDARY.MAX', feature_id: 'feat_multi', name: 'fld_2 max', scenario_type: '边界', method: 'BVA', input: { fld_2: 10 }, expected: 'ok' },
  ];
  const fld2OnlyCases = fld2OnlyScenarios.map((sc, idx) => ({
    id: `TC-MULTI-${idx + 1}`,
    title: sc.name,
    lifecycle: 'active',
    assertions: [{ expected: 'ok', actual: 'ok' }],
    extensions: {
      design_binding: { feature_id: 'feat_multi', scenario_id: sc.scenario_id },
    },
  }));
  const multiMatrix = evalCoverage(multiInv, fld2OnlyScenarios, fld2OnlyCases);
  const multiRate = multiMatrix.metrics.boundary_coverage ?? 0;
  if (multiRate >= 1 || multiMatrix.metric_details.boundary_coverage!.numerator === multiMatrix.metric_details.boundary_coverage!.denominator) {
    bndRuntimeFailures.push(`multi-field disambiguation failed: fld_2 covered fld_1 (${multiMatrix.metric_details.boundary_coverage!.numerator}/${multiMatrix.metric_details.boundary_coverage!.denominator})`);
  }

  // 4) :rule slot (16th suffix) maps to .BOUNDARY.RULE
  const ruleInv = {
    features: [{
      feature_id: 'feat_rule',
      name: 'RuleFeat',
      kind: 'input',
      constraints: [{ field: 'code', rule: 'must_start_with_A' }],
    }],
  };
  const ruleScenarios = [
    { scenario_id: 'FEAT_RULE.BOUNDARY.RULE', feature_id: 'feat_rule', name: 'code custom rule', scenario_type: '边界', method: 'BVA', input: { code: 'A1' }, expected: 'ok' },
  ];
  const ruleCases = [{
    id: 'TC-RULE-1',
    title: 'code custom rule',
    lifecycle: 'active',
    assertions: [{ expected: 'ok', actual: 'ok' }],
    extensions: {
      design_binding: { feature_id: 'feat_rule', scenario_id: 'FEAT_RULE.BOUNDARY.RULE' },
    },
  }];
  const ruleMatrix = evalCoverage(ruleInv, ruleScenarios, ruleCases);
  const ruleDetail = ruleMatrix.metric_details.boundary_coverage;
  if (!ruleDetail || ruleDetail.denominator === 0 || ruleDetail.numerator < 1) {
    bndRuntimeFailures.push(`:rule slot not covered: ${JSON.stringify(ruleDetail)}`);
  }

  // 5) Negation phrases ("无报错", "无异常报错弹窗", "without error") must NOT count as negative verification evidence
  const negInv = {
    features: [{ feature_id: 'feat_neg', name: 'SubmitForm', kind: 'action' }],
  };
  const negScenarios = [
    { scenario_id: 'FEAT_NEG.INVALID', feature_id: 'feat_neg', name: 'invalid submit', scenario_type: '无效', method: 'EP', expected: '提交失败' },
  ];
  const negCases = [{
    id: 'TC-NEG-1',
    title: '提交成功且无报错',
    lifecycle: 'active',
    actual: '页面正常提交成功，无报错、无异常报错弹窗，without error',
    assertions: [{ expected: '提交失败', actual: '提交成功且无报错' }],
    extensions: {
      design_binding: { feature_id: 'feat_neg', scenario_id: 'FEAT_NEG.INVALID' },
    },
  }];
  const negMatrix = evalCoverage(negInv, negScenarios, negCases);
  const negRate = negMatrix.metrics.negative_path_coverage ?? 0;
  if (negRate > 0) {
    bndRuntimeFailures.push(`negation phrase falsely counted as negative evidence: negative_path_coverage=${negRate}`);
  }

  addTheorem(
    'T_boundary_slot_completeness',
    'matrix.mts maps all 15+1 boundary slots, degenerate intervals, zh IDs, multi-field & negation safety',
    '∀s ∈ (15+RULE): s ∈ dom(slotAliases) ∧ degen=1 ∧ zh≠CONTROL ∧ disambig ∧ ¬neg("无报错")',
    bndRuntimeFailures.length === 0,
    requiredSuffixes.length + 5,
    bndRuntimeFailures[0] ?? null,
    {
      sourceSuffixes: requiredSuffixes.length,
      degenRate,
      zhIds: [zhA, zhB],
      multiFieldDetail: multiMatrix.metric_details.boundary_coverage,
      ruleDetail,
      negRate,
      failures: bndRuntimeFailures,
    },
  );

  const provedCount = theorems.filter((t) => t.verdict === 'PROVED').length;
  const disprovedCount = theorems.length - provedCount;
  const allProved = disprovedCount === 0;

  if (JSON_MODE) {
    process.stdout.write(
      `${JSON.stringify(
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
      )}\n`,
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

    process.stdout.write(`${fmtRow(headers)}\n`);
    process.stdout.write(`${sep}\n`);
    for (const row of rows) {
      process.stdout.write(`${fmtRow(row)}\n`);
    }
    process.stdout.write('\n');
    process.stdout.write(`Result: ${provedCount}/${theorems.length} PROVED, ${disprovedCount} DISPROVED (Node ${process.version})\n`);
  }

  process.exitCode = allProved ? 0 : 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
