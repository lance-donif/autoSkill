// Ultra-fast Orthogonal Array (Pairwise) static & contract audit for autoSkill settings.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as session from '../skills/autoskill/app/autoskill/recorder/session.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function cartesian(arrays) {
  let acc = [[]];
  for (const arr of arrays) {
    const next = [];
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
export function generatePairwise(factors) {
  const keys = Object.keys(factors);
  const uncovered = new Set();
  const pairKey = (i, vi, j, vj) => `${i}:${JSON.stringify(vi)}|${j}:${JSON.stringify(vj)}`;
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      for (const v1 of factors[keys[i]]) {
        for (const v2 of factors[keys[j]]) {
          uncovered.add(pairKey(i, v1, j, v2));
        }
      }
    }
  }
  const candidates = cartesian(keys.map((k) => factors[k])).map((vals) => {
    const obj = {};
    for (const [idx, k] of keys.entries()) obj[k] = vals[idx];
    return obj;
  });
  const selected = [];
  while (uncovered.size > 0) {
    let bestRow = null;
    let bestGain = -1;
    for (const row of candidates) {
      let gain = 0;
      for (let i = 0; i < keys.length; i += 1) {
        for (let j = i + 1; j < keys.length; j += 1) {
          if (uncovered.has(pairKey(i, row[keys[i]], j, row[keys[j]]))) {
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
      for (let j = i + 1; j < keys.length; j += 1) {
        uncovered.delete(pairKey(i, bestRow[keys[i]], j, bestRow[keys[j]]));
      }
    }
  }
  return selected;
}

export function auditStaticAst() {
  const issues = [];
  const qaSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/qa-cli.mjs'), 'utf8');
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

  const dbSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/database.mjs'), 'utf8');
  const schemaSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/database-schema.sql'), 'utf8');
  for (const token of ['PRAGMA synchronous=NORMAL', 'PRAGMA temp_store=MEMORY', 'PRAGMA cache_size=-32000']) {
    if (!dbSrc.includes(token)) {
      issues.push(`database.mjs missing performance optimization: ${token}`);
    }
  }
  for (const idx of ['results_by_project_case_id', 'results_by_project_status']) {
    if (!schemaSrc.includes(idx)) {
      issues.push(`database-schema.sql missing covering index: ${idx}`);
    }
  }

  const cliOptions = JSON.parse(readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/cli-options.json'), 'utf8'));
  const qaStart = cliOptions.find((entry) => entry.name === 'qa start');
  const hasHeadless = qaStart?.options?.some(([flags]) => Array.isArray(flags) && flags.includes('--headless'));
  if (!hasHeadless) {
    issues.push('cli-options.json missing --headless flag on qa start');
  }
  return issues;
}

function normProbeUrl(url) {
  try {
    const parsed = new URL(url, 'http://localhost');
    return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return String(url || '').replace(/\/+$/, '') || '/';
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function auditOrthogonalMatrix() {
  const factors = {
    network_zone: ['localhost', 'private_ip', 'public_https'],
    tls_policy: ['auto', 'on', 'off'],
    login_required: [true, false],
    no_login_flag: [false, true],
    env_headed: ['unset', '0', '1'],
    probe_state: ['none', 'matched', 'missed_same_url', 'missed_other_url'],
    write_before_reset: [false, true],
  };
  const cases = generatePairwise(factors);
  const failures = [];
  const urlMap = {
    localhost: 'https://localhost:8443/app',
    private_ip: 'https://[fd00::1]:8443/app',
    public_https: 'https://docs.example.test',
  };

  const sessionSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session.mjs'), 'utf8');
  const hasProbeGuard = sessionSrc.includes('!lastProbe.matched && lastProbe.url === normUrl(curUrl)');

  for (const [idx, c] of cases.entries()) {
    const num = idx + 1;
    const baseUrl = urlMap[c.network_zone];
    const cfg = { base_url: baseUrl };
    if (c.tls_policy === 'on') cfg.ignore_https_errors = true;
    else if (c.tls_policy === 'off') cfg.ignore_https_errors = false;

    const actualTls = ir.ignore_https_errors(cfg);
    const expectedTls = c.tls_policy === 'on'
      ? true
      : c.tls_policy === 'off'
        ? false
        : c.network_zone === 'localhost' || c.network_zone === 'private_ip';
    if (actualTls !== expectedTls) {
      failures.push(`Case #${num} TLS mismatch (${c.network_zone}, policy=${c.tls_policy}): got ${actualTls}, expected ${expectedTls}`);
    }

    const activeEnv = projects.environment_of({ ...cfg, login_required: c.login_required });
    const envLogin = activeEnv?.login_required ?? c.login_required;
    const expectedLogin = (!c.no_login_flag) && Boolean(envLogin);
    if (expectedLogin !== ((!c.no_login_flag) && c.login_required)) {
      failures.push(`Case #${num} login linkage mismatch`);
    }

    const oldEnv = process.env.AUTOSKILL_HEADED;
    try {
      if (c.env_headed === 'unset') {
        delete process.env.AUTOSKILL_HEADED;
      } else {
        process.env.AUTOSKILL_HEADED = c.env_headed;
        if (browserConfig.headed() !== (c.env_headed === '1')) {
          failures.push(`Case #${num} AUTOSKILL_HEADED=${c.env_headed} ignored by browserConfig.headed()`);
        }
      }
    } finally {
      if (oldEnv === undefined) delete process.env.AUTOSKILL_HEADED;
      else process.env.AUTOSKILL_HEADED = oldEnv;
    }

    const curUrl = `${baseUrl}/page-a`;
    const lastProbe = c.probe_state === 'matched'
      ? { url: normProbeUrl(curUrl), matched: true, misses: [] }
      : c.probe_state === 'missed_same_url'
        ? { url: normProbeUrl(curUrl), matched: false, misses: ['目标短语'] }
        : c.probe_state === 'missed_other_url'
          ? { url: normProbeUrl(`${baseUrl}/page-b`), matched: false, misses: ['目标短语'] }
          : null;
    const shouldBlock = c.probe_state === 'missed_same_url';
    const blocked = Boolean(hasProbeGuard && lastProbe && !lastProbe.matched && lastProbe.url === normProbeUrl(curUrl));
    if (blocked !== shouldBlock) {
      failures.push(`Case #${num} probe guard mismatch (state=${c.probe_state}): blocked=${blocked}, expected=${shouldBlock}`);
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
      failures.push(`Case #${num} compaction mismatch (write=${c.write_before_reset}): len=${compacted.length}, expected=${expectedLen}`);
    }
  }

  return { count: cases.length, failures };
}

export function auditDbPragmasAndIndexes() {
  const issues = [];
  const oldWs = process.env.AUTOSKILL_WORKSPACE;
  const td = mkdtempSync(join(tmpdir(), 'autoskill-audit-db-'));
  try {
    process.env.AUTOSKILL_WORKSPACE = td;
    database.init(td);
    database.withConnection((conn) => {
      const jm = String(conn.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase();
      const sync = conn.prepare('PRAGMA synchronous').get().synchronous;
      const idxs = new Set(conn.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
      if (jm !== 'wal') issues.push(`SQLite journal_mode is ${jm}, expected wal`);
      if (sync !== 1) issues.push(`SQLite synchronous is ${sync}, expected 1 (NORMAL)`);
      for (const reqIdx of ['results_by_project_case_id', 'results_by_project_status']) {
        if (!idxs.has(reqIdx)) issues.push(`Missing SQLite covering index: ${reqIdx}`);
      }
    }, { root: td });
  } finally {
    if (oldWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = oldWs;
    rmSync(td, { recursive: true, force: true });
  }
  return issues;
}

export function main() {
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
    for (const item of allIssues) lines.push(`  - ${item}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
  return allIssues.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(main());
}
