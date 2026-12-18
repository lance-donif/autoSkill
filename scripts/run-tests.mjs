// Parallel dynamic-queue Node 24 runner over Tear's official layers (unit / pbt / mbt).
import { spawn } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LAYERS = Object.freeze(['unit', 'pbt', 'mbt']);

const WEIGHTS = {
  'mbt': 25,
  'pbt': 15,
  'unit': 8,
};

function layerOf(relPath) {
  const parts = relPath.replaceAll('\\', '/').split('/');
  return parts[0] === 'tests' && LAYERS.includes(parts[1]) ? parts[1] : 'unit';
}

const FILE_WEIGHTS = Object.freeze({
  'shopify-replay-contract.test.mjs': 60,
  'target-ranges-defect-injection.test.mjs': 55,
  'mock-ai-mutations-metamorphic.prop.test.mjs': 30,
  'stability-regression-concurrency.test.mjs': 25,
  'playwright-recording.test.mjs': 18,
  'dsh-intelligence-upgrades.test.mjs': 18,
  'mock-platform-lifecycle.test.mjs': 18,
  'dsh-auto-knowledge.test.mjs': 15,
  'flow.test.mjs': 15,
  'external-site-resilience.test.mjs': 12,
  'cross-environment-reuse.test.mjs': 7,
  'inventory-consistency.test.mjs': 7,
  'e2e-cross-scenarios.test.mjs': 6,
  'knowledge-wiring.test.mjs': 5,
  'dsh-context.test.mjs': 4,
});

function weightOf(relPath) {
  const base = basename(relPath);
  if (Object.hasOwn(FILE_WEIGHTS, base)) return FILE_WEIGHTS[base];
  if (base.endsWith('.mbt.test.mjs')) return WEIGHTS.mbt;
  if (base.endsWith('.prop.test.mjs')) return WEIGHTS.pbt;
  return WEIGHTS[layerOf(relPath)] ?? 8;
}

function ensureExecTmpBase() {
  let base = tmpdir();
  try { base = realpathSync.native(base); } catch { base = tmpdir(); }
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

export function discoverTests(selectedLayers = LAYERS, baseRoot = ROOT) {
  const out = [];
  for (const layer of selectedLayers) {
    const folder = join(baseRoot, 'tests', layer);
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
        out.push(relative(baseRoot, join(folder, entry.name)).replaceAll('\\', '/'));
      }
    }
  }
  return out;
}

export function buildShards(files, shardCount) {
  const ranked = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const buckets = Array.from({ length: shardCount }, () => ({ load: 0, files: [] }));
  for (const file of ranked) {
    buckets.sort((a, b) => a.load - b.load);
    buckets[0].files.push(file);
    buckets[0].load += weightOf(file);
  }
  return buckets.map((b) => b.files).filter((list) => list.length > 0);
}

function runFile(file, shardTmp, idx, fastMode = false) {
  return new Promise((resolveDone) => {
    const fileT0 = performance.now();
    mkdirSync(shardTmp, { recursive: true });
    const env = {
      ...process.env,
      TMPDIR: shardTmp,
      TEMP: shardTmp,
      TMP: shardTmp,
      PBT_FAILURE_DIR: 'none',
      ...(fastMode ? { AUTOSKILL_FAST_TESTS: '1', AUTOSKILL_CHROMIUM: 'off' } : {}),
    };
    // Browser subprocesses may inherit a Windows pipe. Capture logs in files so only the
    // test process controls completion, and never wait for a descendant to close stdout.
    const output = join(shardTmp, 'stdout.log');
    const errors = join(shardTmp, 'stderr.log');
    const out = openSync(output, 'w');
    const err = openSync(errors, 'w');
    let child;
    try {
      // On Windows this Chromium suite can stall after its last hook with zero active resources.
      // Check TAP below as well as the exit code. Node 24 can report an after-hook failure with status 0.
      const forceExitSuite = process.platform === 'win32' || file === 'tests/pbt/mock-ai-mutations-metamorphic.prop.test.mjs';
      const finish = forceExitSuite ? ['--test-force-exit'] : [];
      child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-isolation=none', ...finish, file],
        { cwd: ROOT, env, stdio: ['ignore', out, err], windowsHide: true });
    } finally {
      closeSync(out);
      closeSync(err);
    }
    let failure = '';
    const timeoutMs = Number(process.env.AUTOSKILL_TEST_TIMEOUT_MS) > 0
      ? Number(process.env.AUTOSKILL_TEST_TIMEOUT_MS)
      : 660_000;
    const timer = setTimeout(() => {
      failure = `[shard s${idx} timeout after ${Math.round(timeoutMs / 1000)}s] file=${file}`;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', error => { failure = error.message; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = readFileSync(output, 'utf8');
      const stderr = [readFileSync(errors, 'utf8'), failure].filter(Boolean).join('\n');
      const hasSummary = /^# tests [1-9]\d*\s*$/m.test(stdout);
      const failedTest = /^\s*not ok \d+\b/m.test(stdout);
      const badExit = Boolean(failure) || code !== 0 || Boolean(signal) || failedTest || !hasSummary;
      resolveDone({ code: badExit ? (code || 1) : 0, signal, file, idx, duration_ms: Math.round(performance.now() - fileT0), stdout, stderr });
    });
  });
}

function parseSelection(argv) {
  const layers = [];
  const explicit = [];
  let fast = process.env.AUTOSKILL_FAST_TESTS === '1';
  let browser = process.env.AUTOSKILL_BROWSER_TESTS === '1';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--layer') {
      const target = argv[++i];
      if (!LAYERS.includes(target)) throw new Error(`Unknown Tear layer: ${String(target)}`);
      layers.push(target);
    } else if (arg === '--fast' || arg === '--changed') {
      fast = true;
    } else if (arg === '--browser') {
      browser = true;
    } else if (!arg.startsWith('-')) {
      explicit.push(arg);
    }
  }
  const isUnitOnly = explicit.length === 0 && layers.length === 1 && layers[0] === 'unit';
  if (isUnitOnly && !browser) fast = true;
  if (browser) fast = false;
  const envBudget = Number(process.env.AUTOSKILL_UNIT_BUDGET_MS);
  const unitBudgetMs = isUnitOnly && !browser
    ? (Number.isFinite(envBudget) && envBudget > 0 ? envBudget : 60_000)
    : 0;
  const files = explicit.length > 0 ? explicit : discoverTests(layers.length > 0 ? layers : LAYERS);
  return { files, fast, unitBudgetMs };
}

export async function main(argv = process.argv.slice(2)) {
  const t0 = performance.now();
  const { files, fast, unitBudgetMs } = parseSelection(argv);
  if (files.length === 0) {
    process.stderr.write('No test files matched selection.\n');
    return 1;
  }
  const envWorkers = Number.parseInt(process.env.AUTOSKILL_TEST_WORKERS ?? '', 10);
  const defaultWorkers = Math.max(4, availableParallelism() * 2);
  const workers = Math.min(
    files.length,
    Math.max(1, Number.isFinite(envWorkers) && envWorkers > 0 ? envWorkers : defaultWorkers),
    8,
  );
  const queue = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  let cursor = 0;
  const tmpDir = ensureExecTmpBase();
  try {
    const runWorker = async (idx) => {
      const shardTmp = join(tmpDir, `s${idx}`);
      const out = [];
      while (cursor < queue.length) {
        const file = queue[cursor];
        cursor += 1;
        out.push(await runFile(file, shardTmp, idx, fast));
      }
      return out;
    };
    const results = await Promise.all(
      Array.from({ length: workers }, (_, idx) => runWorker(idx)),
    );
    let failed = false;
    for (const res of results.flat()) {
      if (res.code === 0 && process.env.GITHUB_ACTIONS) process.stdout.write(res.stdout);
      if (res.code !== 0) {
        failed = true;
        process.stderr.write(`[shard s${res.idx} failed: code=${res.code} signal=${res.signal ?? 'none'}] file=${res.file}\n`);
        process.stdout.write(res.stdout);
        process.stderr.write(res.stderr);
      }
    }
    const ms = Math.round(performance.now() - t0);
    const overBudget = unitBudgetMs > 0 && ms > unitBudgetMs;
    if (overBudget) {
      failed = true;
      const slowest = [...results.flat()]
        .sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))
        .slice(0, 5)
        .map((r) => `${r.file}=${r.duration_ms}ms`)
        .join(', ');
      process.stderr.write(`[unit budget exceeded: ${ms}ms > ${unitBudgetMs}ms] slowest: ${slowest}\n`);
    }
    process.stdout.write(
      JSON.stringify({
        ok: !failed,
        files: files.length,
        shards: workers,
        duration_ms: ms,
        ...(unitBudgetMs > 0 ? { budget_ms: unitBudgetMs } : {}),
      }) + '\n',
    );
    return failed ? 1 : 0;
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      void 0;
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
