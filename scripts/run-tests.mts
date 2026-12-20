// Parallel dynamic-queue Node 24 runner over Tear's official layers (unit / pbt / mbt).
import { spawn } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ChildProcess } from 'node:child_process';

type Layer = 'unit' | 'pbt' | 'mbt';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LAYERS: readonly Layer[] = Object.freeze(['unit', 'pbt', 'mbt'] as const);

const WEIGHTS: Record<Layer, number> = {
  mbt: 25,
  pbt: 15,
  unit: 8,
};

function isLayer(value: string | undefined): value is Layer {
  return value === 'unit' || value === 'pbt' || value === 'mbt';
}

function layerOf(relPath: string): Layer {
  const parts = relPath.replaceAll('\\', '/').split('/');
  const second = parts[1];
  return parts[0] === 'tests' && isLayer(second) ? second : 'unit';
}

const FILE_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({
  'shopify-replay-contract.test.mts': 60,
  'target-ranges-defect-injection.test.mts': 55,
  'lifecycle-design-gate.test.mts': 36,
  'fixer-a-report-replay.test.mts': 35,
  'mock-ai-mutations-metamorphic.prop.test.mts': 30,
  'multi-agent-jev-bc.test.mts': 26,
  'stability-regression-concurrency.test.mts': 25,
  'flow.test.mts': 24,
  'excel-independent-verify.test.mts': 22,
  'playwright-recording.test.mts': 18,
  'knowledge-loop.test.mts': 18,
  'dsh-intelligence-upgrades.test.mts': 18,
  'mock-platform-lifecycle.test.mts': 18,
  'dsh-auto-knowledge.test.mts': 15,
  'external-site-resilience.test.mts': 12,
  'cross-environment-reuse.test.mts': 7,
  'inventory-consistency.test.mts': 7,
  'e2e-cross-scenarios.test.mts': 6,
  'knowledge-wiring.test.mts': 5,
  'dsh-context.test.mts': 4,
});

function weightOf(relPath: string): number {
  const base = basename(relPath);
  if (Object.hasOwn(FILE_WEIGHTS, base)) return FILE_WEIGHTS[base] ?? 8;
  if (base.endsWith('.mbt.test.mts')) return WEIGHTS.mbt;
  if (base.endsWith('.prop.test.mts')) return WEIGHTS.pbt;
  return WEIGHTS[layerOf(relPath)] ?? 8;
}

function ensureExecTmpBase(): string {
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

export function discoverTests(selectedLayers: readonly Layer[] = LAYERS, baseRoot = ROOT): string[] {
  const out: string[] = [];
  for (const layer of selectedLayers) {
    const folder = join(baseRoot, 'tests', layer);
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith('.test.mts')) {
        out.push(relative(baseRoot, join(folder, entry.name)).replaceAll('\\', '/'));
      }
    }
  }
  return out;
}

export function buildShards(files: string[], shardCount: number): string[][] {
  const ranked = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const buckets: Array<{ load: number; files: string[] }> = Array.from({ length: shardCount }, () => ({ load: 0, files: [] }));
  for (const file of ranked) {
    buckets.sort((a, b) => a.load - b.load);
    const first = buckets[0];
    if (!first) continue;
    first.files.push(file);
    first.load += weightOf(file);
  }
  return buckets.map((b) => b.files).filter((list) => list.length > 0);
}

interface RunFileResult {
  code: number;
  signal: NodeJS.Signals | null;
  file: string;
  idx: number;
  duration_ms: number;
  stdout: string;
  stderr: string;
}

function runFile(file: string, shardTmp: string, idx: number, fastMode = false): Promise<RunFileResult> {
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
    let child: ChildProcess;
    try {
      // On Windows this Chromium suite can stall after its last hook with zero active resources.
      // Check TAP below as well as the exit code. Node 24 can report an after-hook failure with status 0.
      const forceExitSuite = process.platform === 'win32' || file === 'tests/pbt/mock-ai-mutations-metamorphic.prop.test.mts';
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
    child.on('error', (error: Error) => { failure = error.message; });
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

function parseSelection(argv: string[]): { files: string[]; fast: boolean; unitBudgetMs: number } {
  const layers: Layer[] = [];
  const explicit: string[] = [];
  let fast = process.env.AUTOSKILL_FAST_TESTS === '1';
  let browser = process.env.AUTOSKILL_BROWSER_TESTS === '1';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--layer') {
      const target = argv[++i];
      if (!isLayer(target)) throw new Error(`Unknown Tear layer: ${String(target)}`);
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
  const defaultUnitBudgetMs = process.platform === 'win32' ? 120_000 : 60_000;
  const unitBudgetMs = isUnitOnly && !browser
    ? (Number.isFinite(envBudget) && envBudget > 0 ? envBudget : defaultUnitBudgetMs)
    : 0;
  const files = explicit.length > 0 ? explicit : discoverTests(layers.length > 0 ? layers : LAYERS);
  return { files, fast, unitBudgetMs };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const t0 = performance.now();
  const { files, fast, unitBudgetMs } = parseSelection(argv);
  if (files.length === 0) {
    process.stderr.write('No test files matched selection.\n');
    return 1;
  }
  const envWorkers = Number.parseInt(process.env.AUTOSKILL_TEST_WORKERS ?? '', 10);
  const hasMbt = files.some((file) => layerOf(file) === 'mbt');
  const win32DefaultCap = hasMbt ? 3 : 4;
  const hasExplicitWorkers = Number.isFinite(envWorkers) && envWorkers > 0;
  const defaultWorkers = process.platform === 'win32'
    ? Math.min(win32DefaultCap, Math.max(1, availableParallelism()))
    : Math.max(4, availableParallelism() * 2);
  const maxWorkers = process.platform === 'win32' && !hasExplicitWorkers ? win32DefaultCap : 8;
  const workers = Math.min(
    files.length,
    Math.max(1, hasExplicitWorkers ? envWorkers : defaultWorkers),
    maxWorkers,
  );
  const queue = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  let cursor = 0;
  const tmpDir = ensureExecTmpBase();
  try {
    const runWorker = async (idx: number): Promise<RunFileResult[]> => {
      const shardTmp = join(tmpDir, `s${idx}`);
      const out: RunFileResult[] = [];
      while (cursor < queue.length) {
        const file = queue[cursor];
        cursor += 1;
        if (!file) continue;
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
      const slowest = results.flat()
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
