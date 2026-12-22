// Ultra-fast Orthogonal Array (Pairwise) static & contract audit for autoSkill settings.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, withTempDir } from './lib/fs-utils.mts';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mts';
import * as database from '../skills/autoskill/app/autoskill/database.mts';
import * as projects from '../skills/autoskill/app/autoskill/projects.mts';
import * as session from '../skills/autoskill/app/autoskill/recorder/session.mts';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

import type { DatabaseSync } from 'node:sqlite';

type FactorValue = string | number | boolean;
type FactorMap = Record<string, readonly FactorValue[]>;
type FactorRow = Record<string, FactorValue>;

function cartesian(arrays: readonly (readonly FactorValue[])[]): FactorValue[][] {
  let acc: FactorValue[][] = [[]];
  for (const arr of arrays) {
    const next: FactorValue[][] = [];
    for (const prefix of acc) {
      for (const val of arr) {
        next.push([...prefix, val]);
      }
    }
    acc = next;
  }
  return acc;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function generatePairwise(factors: FactorMap): FactorRow[] {
  const keys = Object.keys(factors);
  const uncovered = new Set<string>();
  const pairKey = (i: number, vi: FactorValue | undefined, j: number, vj: FactorValue | undefined): string =>
    `${i}:${JSON.stringify(vi)}|${j}:${JSON.stringify(vj)}`;
  for (let i = 0; i < keys.length; i += 1) {
    const ki = keys[i] ?? '';
    for (let j = i + 1; j < keys.length; j += 1) {
      const kj = keys[j] ?? '';
      for (const v1 of factors[ki] ?? []) {
        for (const v2 of factors[kj] ?? []) {
          uncovered.add(pairKey(i, v1, j, v2));
        }
      }
    }
  }
  const candidates: FactorRow[] = cartesian(keys.map((k) => factors[k] ?? [])).map((vals) => {
    const obj: FactorRow = {};
    for (const [idx, k] of keys.entries()) {
      const v = vals[idx];
      if (v !== undefined) obj[k] = v;
    }
    return obj;
  });
  const selected: FactorRow[] = [];
  while (uncovered.size > 0) {
    let bestRow: FactorRow | null = null;
    let bestGain = -1;
    for (const row of candidates) {
      let gain = 0;
      for (let i = 0; i < keys.length; i += 1) {
        const ki = keys[i] ?? '';
        for (let j = i + 1; j < keys.length; j += 1) {
          const kj = keys[j] ?? '';
          if (uncovered.has(pairKey(i, row[ki], j, row[kj]))) {
            gain += 1;
          }
        }
      }
      if (gain > bestGain) {
        bestRow = row;
        bestGain = gain;
      }
    }
    if (!bestRow || bestGain <= 0) {
      throw new Error('Pairwise covering array failed to advance');
    }
    selected.push(bestRow);
    for (let i = 0; i < keys.length; i += 1) {
      const ki = keys[i] ?? '';
      for (let j = i + 1; j < keys.length; j += 1) {
        const kj = keys[j] ?? '';
        uncovered.delete(pairKey(i, bestRow[ki], j, bestRow[kj]));
      }
    }
  }
  return selected;
}

interface CliOptionEntry {
  name?: string;
  options?: Array<[string[], unknown?]>;
}

export function auditStaticAst(): string[] {
  const issues: string[] = [];
  const qaSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/qa-cli.mts'), 'utf8');
  for (const req of ['start', 'find', 'probe', 'act', 'verify', 'finish']) {
    if (!new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${req}\\b`).test(qaSrc)) {
      issues.push(`qa-cli.mjs missing required command handler: ${req}`);
    }
  }
  if (!qaSrc.includes('projects.config(') || !qaSrc.includes('login_required')) {
    issues.push('qa-cli.start does not sync project config / login_required setting');
  }
  if (!qaSrc.includes('includeSnapshot: false')) {
    issues.push('qa-cli.mjs does not default to compact snapshot mode (performance regression)');
  }

  const dbSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/database.mts'), 'utf8');
  const schemaSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/database-schema.sql'), 'utf8');
  for (const token of ['PRAGMA synchronous=NORMAL', 'PRAGMA temp_store=MEMORY', 'PRAGMA cache_size=-65536']) {
    if (!dbSrc.includes(token)) {
      issues.push(`database.mjs missing performance optimization: ${token}`);
    }
  }
  for (const idx of ['results_latest_cover', 'results_by_run_cover']) {
    if (!schemaSrc.includes(idx)) {
      issues.push(`database-schema.sql missing covering index: ${idx}`);
    }
  }

  const cliOptions = readJson<CliOptionEntry[]>(join(ROOT, 'skills/autoskill/app/autoskill/cli-options.json'));
  const qaStart = cliOptions.find((entry) => entry.name === 'qa start');
  const hasHeadless = qaStart?.options?.some(([flags]) => Array.isArray(flags) && flags.includes('--headless'));
  if (!hasHeadless) {
    issues.push('cli-options.json missing --headless flag on qa start');
  }
  return issues;
}

function normProbeUrl(url: string): string {
  try {
    const parsed = new URL(url, 'http://localhost');
    return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return String(url || '').replace(/\/+$/, '') || '/';
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function auditOrthogonalMatrix(): { count: number; failures: string[] } {
  const factors: FactorMap = {
    network_zone: ['localhost', 'private_ip', 'public_https'],
    tls_policy: ['auto', 'on', 'off'],
    login_required: [true, false],
    no_login_flag: [false, true],
    env_headed: ['unset', '0', '1'],
    probe_state: ['none', 'matched', 'missed_same_url', 'missed_other_url'],
    write_before_reset: [false, true],
  };
  const cases = generatePairwise(factors);
  const failures: string[] = [];
  const urlMap: Record<string, string> = {
    localhost: 'https://localhost:8443/app',
    private_ip: 'https://[fd00::1]:8443/app',
    public_https: 'https://docs.example.test',
  };

  const sessionSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session-commands.mts'), 'utf8');
  const hasProbeGuard = sessionSrc.includes('!lastProbe.matched && lastProbe.url === normUrl(curUrl)');

  for (const [idx, c] of cases.entries()) {
    const num = idx + 1;
    const zone = String(c.network_zone);
    const baseUrl = urlMap[zone] ?? '';
    const cfg: { base_url: string; ignore_https_errors?: boolean } = { base_url: baseUrl };
    if (c.tls_policy === 'on') cfg.ignore_https_errors = true;
    else if (c.tls_policy === 'off') cfg.ignore_https_errors = false;

    const actualTls = ir.ignore_https_errors(cfg);
    const expectedTls = c.tls_policy === 'on'
      ? true
      : c.tls_policy === 'off'
        ? false
        : zone === 'localhost' || zone === 'private_ip';
    if (actualTls !== expectedTls) {
      failures.push(`Case #${num} TLS mismatch (${zone}, policy=${String(c.tls_policy)}): got ${actualTls}, expected ${expectedTls}`);
    }

    const activeEnv = projects.environment_of({ ...cfg, login_required: c.login_required }) as { login_required?: unknown } | null;
    const envLogin = activeEnv?.login_required ?? c.login_required;
    const expectedLogin = (!c.no_login_flag) && Boolean(envLogin);
    if (expectedLogin !== ((!c.no_login_flag) && Boolean(c.login_required))) {
      failures.push(`Case #${num} login linkage mismatch`);
    }

    const oldEnv = process.env.AUTOSKILL_HEADED;
    try {
      if (c.env_headed === 'unset') {
        delete process.env.AUTOSKILL_HEADED;
      } else {
        process.env.AUTOSKILL_HEADED = String(c.env_headed);
        if (browserConfig.headed() !== (c.env_headed === '1')) {
          failures.push(`Case #${num} AUTOSKILL_HEADED=${String(c.env_headed)} ignored by browserConfig.headed()`);
        }
      }
    } finally {
      if (oldEnv === undefined) delete process.env.AUTOSKILL_HEADED;
      else {
        process.env.AUTOSKILL_HEADED = oldEnv;
      }
    }

    const curUrl = `${baseUrl}/page-a`;
    const lastProbe = c.probe_state === 'matched'
      ? { url: normProbeUrl(curUrl), matched: true, misses: [] as string[] }
      : c.probe_state === 'missed_same_url'
        ? { url: normProbeUrl(curUrl), matched: false, misses: ['目标短语'] }
        : c.probe_state === 'missed_other_url'
          ? { url: normProbeUrl(`${baseUrl}/page-b`), matched: false, misses: ['目标短语'] }
          : null;
    const shouldBlock = c.probe_state === 'missed_same_url';
    const blocked = Boolean(hasProbeGuard && lastProbe && !lastProbe.matched && lastProbe.url === normProbeUrl(curUrl));
    if (blocked !== shouldBlock) {
      failures.push(`Case #${num} probe guard mismatch (state=${String(c.probe_state)}): blocked=${blocked}, expected=${shouldBlock}`);
    }

    const steps = [
      { action: c.write_before_reset ? 'fill' : 'click', selector: '#x' },
      { action: 'goto', url: '/' },
      { action: 'click', selector: '#right' },
      { assertion: 'text', recording_result: { passed: false } },
      { assertion: 'contains', recording_result: { passed: true } },
    ];
    const compacted = session.compactReplaySteps({ start_url: '/', approved_entry: baseUrl, steps });
    const expectedLen = c.write_before_reset ? 4 : 2;
    if (compacted.length !== expectedLen) {
      failures.push(`Case #${num} compaction mismatch (write=${String(c.write_before_reset)}): len=${compacted.length}, expected=${expectedLen}`);
    }
  }

  return { count: cases.length, failures };
}

export function auditDbPragmasAndIndexes(): string[] {
  const issues: string[] = [];
  const oldWs = process.env.AUTOSKILL_WORKSPACE;
  withTempDir('autoskill-audit-db-', (td: string) => {
    try {
      process.env.AUTOSKILL_WORKSPACE = td;
      database.init(td);
      database.withConnection((conn: DatabaseSync) => {
        const jmRow = conn.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
        const syncRow = conn.prepare('PRAGMA synchronous').get() as { synchronous?: unknown } | undefined;
        const jm = String(jmRow?.journal_mode ?? '').toLowerCase();
        const sync = syncRow?.synchronous;
        const idxRows = conn.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name?: string }>;
        const idxs = new Set(idxRows.map((r) => r.name));
        if (jm !== 'wal') issues.push(`SQLite journal_mode is ${jm}, expected wal`);
        if (sync !== 1) issues.push(`SQLite synchronous is ${String(sync)}, expected 1 (NORMAL)`);
        for (const reqIdx of ['results_latest_cover', 'results_by_run_cover']) {
          if (!idxs.has(reqIdx)) issues.push(`Missing SQLite covering index: ${reqIdx}`);
        }
      }, { root: td });
    } finally {
      if (oldWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
      else {
        process.env.AUTOSKILL_WORKSPACE = oldWs;
      }
    }
  });
  return issues;
}

export function main(): number {
  const t0 = performance.now();
  const staticIssues = auditStaticAst();
  const matrix = auditOrthogonalMatrix();
  const dbIssues = auditDbPragmasAndIndexes();
  const elapsedMs = performance.now() - t0;

  const allIssues = [...staticIssues, ...matrix.failures, ...dbIssues];
  const lines = [
    `Orthogonal Settings Audit finished in ${elapsedMs.toFixed(1)} ms`,
    `  - Static AST checks: ${staticIssues.length ? `FAIL (${staticIssues.length})` : 'PASS'}`,
    `  - Pairwise orthogonal matrix (${matrix.count} cases covering 100% 2-way combinations of 7 settings): ${matrix.failures.length ? `FAIL (${matrix.failures.length})` : 'PASS'}`,
    `  - SQLite WAL/pragma/index check: ${dbIssues.length ? `FAIL (${dbIssues.length})` : 'PASS'}`,
  ];
  if (allIssues.length) {
    lines.push('', 'FAILURES:');
    for (const item of allIssues) {
      lines.push(`  - ${item}`);
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
  return allIssues.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(main());
}
