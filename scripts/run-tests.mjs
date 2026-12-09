// Parallel LPT-sharded Node 24 test runner sharing warm V8 module caches per shard.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const LIVE_BROWSER_TESTS = new Set([
  'dashboard-e2e.test.mjs',
  'dashboard-schedule-range-e2e.test.mjs',
  'dsh-compaction-toggle.test.mjs',
  'dsh-page-view-e2e.test.mjs',
  'dsh-replay-fidelity-e2e.test.mjs',
  'cli-export-dialog.test.mjs',
  'cli-decimal-formula.test.mjs',
  'cli-paged-verdict.test.mjs',
  'cli-report-locale.test.mjs',
  'cli-export-restock.test.mjs',
  'cli-button-image-name.test.mjs',
  'cli-table-header-roles.test.mjs',
  'cli-disabled-checkbox.test.mjs',
  'cli-action-deadline.test.mjs',
  'recorder.test.mjs',
  'replay-api-ui.test.mjs',
  'runoob-guardrails.test.mjs',
  'ui-automation-actions.test.mjs',
  'swarm-full-lifecycle-e2e.test.mjs',
  'agent-studio-range.test.mjs',
  'real-user-bugs-e2e.test.mjs',
  'wave3-user-bugs-e2e.test.mjs',
  'wave4-user-bugs-e2e.test.mjs',
  'dsh-crud-e2e.test.mjs',
]);

const WEIGHTS = {
  'cli-bridge.test.mjs': 120,
  'server-api.test.mjs': 90,
  'windows-report-delivery.test.mjs': 80,
  'runoob-guardrails.test.mjs': 70,
  'load-engine.test.mjs': 60,
  'shop-demo.test.mjs': 45,
  'coverage-gate.test.mjs': 40,
  'runner-process.test.mjs': 38,
  'replay-api-ui.test.mjs': 38,
  'dashboard-e2e.test.mjs': 35,
  'task-workbook.test.mjs': 28,
  'scheduler-jobs.test.mjs': 28,
  'plans-delivery.test.mjs': 24,
  'code-review.test.mjs': 22,
  'critic-shard2-regressions.test.mjs': 21,
  'recorder.test.mjs': 20,
  'single-track-autoclose.test.mjs': 115,
  'swarm-full-lifecycle-e2e.test.mjs': 100,
  'agent-studio-range.test.mjs': 25,
  'real-user-bugs-e2e.test.mjs': 60,
  'wave4-user-bugs-e2e.test.mjs': 25,
  'blind-fixes-regressions.test.mjs': 17,
  'data-sync-share.test.mjs': 16,
};

function ensureExecTmpBase() {
  const base = tmpdir();
  const probe = join(base, `autoskill-exec-probe-${process.pid}`);
  try {
    writeFileSync(probe, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(probe, 0o755);
    accessSync(probe, constants.X_OK);
    return mkdtempSync(join(base, 'autoskill-shards-'));
  } catch {
    const fallbackRoot = join(dirname(ROOT), '.as-tmp');
    mkdirSync(fallbackRoot, { recursive: true });
    return mkdtempSync(join(fallbackRoot, 'run-'));
  } finally {
    rmSync(probe, { force: true });
  }
}

export function buildShards(files, shardCount) {
  const ranked = [...files].sort((a, b) => {
    const diff = (WEIGHTS[basename(b)] ?? 5) - (WEIGHTS[basename(a)] ?? 5);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const buckets = Array.from({ length: shardCount }, () => ({ load: 0, files: [] }));
  for (const file of ranked) {
    buckets.sort((a, b) => a.load - b.load);
    buckets[0].files.push(file);
    buckets[0].load += WEIGHTS[basename(file)] ?? 5;
  }
  return buckets.map((b) => b.files).filter((list) => list.length > 0);
}

function runShard(files, shardTmp, idx) {
  return new Promise((resolveDone) => {
    mkdirSync(shardTmp, { recursive: true });
    const env = { ...process.env, TMPDIR: shardTmp, TEMP: shardTmp, TMP: shardTmp };
    const child = spawn(
      process.execPath,
      ['--test', '--test-isolation=none', '--test-concurrency=1', ...files],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      err.push(Buffer.from(`\n[shard s${idx} timeout after 180s] files=${files.join(',')}\n`, 'utf8'));
      child.kill('SIGKILL');
    }, 180_000);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveDone({ code: 127, signal: null, files, idx, stdout: '', stderr: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      const hasTestSummary = /ℹ tests [1-9]\d*/.test(stdout);
      const badExit = code !== 0 || Boolean(signal) || !hasTestSummary;
      resolveDone({ code: badExit ? (code || 1) : 0, signal, files, idx, stdout, stderr });
    });
  });
}

const HOST_SUITES = [
  'tests/plugin.test.mjs',
  'tests/host-adapter.test.mjs',
  'tests/host-backend.test.mjs',
  'tests/host-commands.test.mjs',
  'tests/host-state-summary.test.mjs',
  'tests/dsh-sdk-tools.test.mjs',
  'tests/dsh-session-context.test.mjs',
];

function classifyChangedFile(file) {
  if (file.startsWith('tests/') && file.endsWith('.test.mjs')) return [file];
  if (file.startsWith('plugin/')) return HOST_SUITES;
  if (file.endsWith('/host-context.mjs') || file.endsWith('/host-bindings.mjs')) {
    return [...HOST_SUITES, 'tests/cases-folders-context.test.mjs', 'tests/task-state-reports.test.mjs'];
  }
  if (file.startsWith('scripts/')) {
    return ['tests/code-review.test.mjs', 'tests/archive-packaging.test.mjs', 'tests/dynamic-workflow.test.mjs'];
  }
  if (file === 'package.json' || file === 'biome.json') {
    return ['tests/code-review.test.mjs', 'tests/archive-packaging.test.mjs'];
  }
  if (file.includes('references/test-cases/')) {
    return ['tests/plugin.test.mjs', 'tests/case-skill-validator.test.mjs', 'tests/task-workbook.test.mjs'];
  }
  if (file.endsWith('.md') || file.endsWith('source.json')) return ['tests/plugin.test.mjs'];
  return null;
}

function mapChangedToTests(fast) {
  const git = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (git.status !== 0) return null;
  const changed = git.stdout
    .split(/\r?\n/)
    .flatMap((l) => l.slice(3).trim().split(' -> '))
    .map((item) => item.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  const picked = new Set(['tests/conventions.test.mjs']);
  for (const file of changed) {
    const mapped = classifyChangedFile(file);
    if (!mapped) return null;
    for (const item of mapped) picked.add(item);
  }
  return [...picked].filter((f) => existsSync(join(ROOT, f)) && (!fast || !LIVE_BROWSER_TESTS.has(basename(f)))).sort();
}

function selectFiles(argv) {
  const fast = argv.includes('--fast');
  const explicit = argv.filter((arg) => !arg.startsWith('-'));
  if (explicit.length > 0) return fast ? explicit.filter((f) => !LIVE_BROWSER_TESTS.has(basename(f))) : explicit;
  if (argv.includes('--changed')) {
    const mapped = mapChangedToTests(fast);
    if (mapped) return mapped;
  }
  return readdirSync(join(ROOT, 'tests'))
    .filter((f) => f.endsWith('.test.mjs') && (!fast || !LIVE_BROWSER_TESTS.has(f)))
    .sort()
    .map((f) => join('tests', f));
}

export async function main(argv = process.argv.slice(2)) {
  const t0 = performance.now();
  const files = selectFiles(argv);
  const workers = Math.min(files.length, Math.max(4, availableParallelism() * 2), 8);
  const shards = buildShards(files, workers);
  const tmpDir = ensureExecTmpBase();
  try {
    const results = await Promise.all(
      shards.map((list, idx) => runShard(list, join(tmpDir, `s${idx}`), idx)),
    );
    let failed = false;
    for (const res of results) {
      if (res.code !== 0) {
        failed = true;
        process.stderr.write(`[shard s${res.idx} failed: code=${res.code} signal=${res.signal ?? 'none'}] files=${res.files.join(',')}\n`);
        process.stdout.write(res.stdout);
        process.stderr.write(res.stderr);
      }
    }
    const ms = Math.round(performance.now() - t0);
    process.stdout.write(
      JSON.stringify({ ok: !failed, files: files.length, shards: shards.length, duration_ms: ms }) + '\n',
    );
    return failed ? 1 : 0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
