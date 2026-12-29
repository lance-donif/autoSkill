#!/usr/bin/env node
// Store & API latency benchmark framework (0 / 1,000 / 5,000 records).
// Runs in an isolated /tmp directory and reports median / P95 latency for
// state-revision queries and project mutation calls.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

function parseArgs(argv) {
  const opts = {
    sizes: [0, 1000, 5000],
    warmup: 3,
    samples: 30,
    bin: process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood',
    buildType: process.env.AUTOSKILL_BUILD_TYPE || 'unknown',
    format: 'both', // table | json | both
    dryRun: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--sizes=')) {
      opts.sizes = arg.slice(8).split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n >= 0);
    } else if (arg.startsWith('--warmup=')) {
      opts.warmup = Number(arg.slice(9));
    } else if (arg.startsWith('--samples=')) {
      opts.samples = Number(arg.slice(10));
    } else if (arg.startsWith('--bin=')) {
      opts.bin = arg.slice(6);
    } else if (arg.startsWith('--build-type=')) {
      opts.buildType = arg.slice(13);
    } else if (arg.startsWith('--format=')) {
      opts.format = arg.slice(9);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/bench-store.mjs [--sizes=0,1000,5000] [--warmup=3] [--samples=30] [--bin=<blood_bin>] [--build-type=dev|release] [--format=table|json|both] [--dry-run]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.sizes.length) throw new Error('At least one valid non-negative size is required for --sizes=');
  if (!Number.isInteger(opts.warmup) || opts.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  if (!Number.isInteger(opts.samples) || opts.samples < 1) throw new Error('--samples must be a positive integer');
  if (!['table', 'json', 'both'].includes(opts.format)) throw new Error('--format must be table, json, or both');
  return opts;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarize(valuesMs) {
  const sorted = [...valuesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    samples: sorted.length,
    min_ms: Number(sorted[0].toFixed(3)),
    median_ms: Number(percentile(sorted, 50).toFixed(3)),
    p95_ms: Number(percentile(sorted, 95).toFixed(3)),
    max_ms: Number(sorted[sorted.length - 1].toFixed(3)),
    mean_ms: Number((sum / sorted.length).toFixed(3)),
  };
}

async function startServer(binPath, dataDir) {
  const child = spawn(binPath, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
  const port = JSON.parse(line).port;
  const base = `http://127.0.0.1:${port}`;
  const close = async () => {
    lines.close();
    if (child.exitCode === null && child.pid && child.kill()) {
      await once(child, 'close');
    }
  };
  return { base, close };
}

async function requestJson(base, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}/api/${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${method} /api/${path} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function seedProjects(base, count) {
  for (let i = 0; i < count; i++) {
    await requestJson(base, 'projects', {
      method: 'POST',
      body: { id: `bench-${i}`, name: `Bench Project ${i}`, base_url: `http://127.0.0.1:9000/${i}` },
    });
  }
}

async function measure(warmup, samples, fn) {
  for (let i = 0; i < warmup; i++) await fn(i, true);
  const timings = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    await fn(i, false);
    timings.push(performance.now() - t0);
  }
  return summarize(timings);
}

function renderTable(report) {
  const header = ['Records', 'Operation', 'Samples', 'Median (ms)', 'P95 (ms)', 'Min (ms)', 'Max (ms)'];
  const rows = [];
  for (const entry of report.results) {
    for (const [op, stats] of Object.entries(entry.metrics)) {
      rows.push([
        String(entry.records),
        op,
        String(stats.samples),
        stats.median_ms.toFixed(3),
        stats.p95_ms.toFixed(3),
        stats.min_ms.toFixed(3),
        stats.max_ms.toFixed(3),
      ]);
    }
  }
  const widths = header.map((h, col) => Math.max(h.length, ...rows.map(r => r[col].length)));
  const fmtRow = r => r.map((cell, col) => cell.padEnd(widths[col])).join(' | ');
  const sep = widths.map(w => '-'.repeat(w)).join('-+-');
  console.log(`Build: ${report.build_type} | Bin: ${report.bin} | Node: ${report.environment.node}`);
  console.log(fmtRow(header));
  console.log(sep);
  for (const r of rows) console.log(fmtRow(r));
}

async function startDryRunServer() {
  const { createServer } = await import('node:http');
  let revision = 0;
  const projects = new Map();
  const server = createServer((req, res) => {
    if (req.url === '/api/state-revision' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revision, count: projects.size }));
      return;
    }
    if (req.url === '/api/projects' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        projects.set(parsed.id || `p-${revision}`, parsed);
        revision++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, revision, ...parsed }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise(res => server.close(res));
  return { base, close };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const resolvedBin = resolve(opts.bin);
  const binToUse = opts.dryRun ? '(dry-run-in-memory)' : (existsSync(resolvedBin) ? resolvedBin : opts.bin);
  const buildType = opts.dryRun ? 'dry-run-synthetic' : opts.buildType;

  if (!opts.dryRun && opts.bin.includes('/') && !existsSync(resolvedBin)) {
    console.error(`ERROR: Specified blood binary not found: ${resolvedBin}`);
    process.exit(1);
  }

  const report = {
    timestamp: new Date().toISOString(),
    mode: opts.dryRun ? 'dry-run' : 'live',
    bin: binToUse,
    build_type: buildType,
    config: { sizes: opts.sizes, warmup: opts.warmup, samples: opts.samples },
    environment: {
      node: process.version,
      platform: `${platform()} ${release()}`,
      arch: process.arch,
      cpus: cpus().length,
      total_mem_mb: Math.round(totalmem() / (1024 * 1024)),
      tmpdir: '/tmp',
    },
    results: [],
  };

  for (const size of opts.sizes) {
    const dir = await mkdtemp(join('/tmp', `autoskill-bench-${size}-`));
    let server;
    try {
      server = opts.dryRun ? await startDryRunServer() : await startServer(binToUse, dir);
      if (size > 0) await seedProjects(server.base, size);

      const stateRevision = await measure(opts.warmup, opts.samples, async () => {
        await requestJson(server.base, 'state-revision');
      });

      const mutationTarget = {
        id: 'bench-target',
        name: 'Mutation Target',
        base_url: 'http://127.0.0.1:9001',
      };
      const projectMutate = await measure(opts.warmup, opts.samples, async (i, isWarmup) => {
        await requestJson(server.base, 'projects', {
          method: 'POST',
          body: { ...mutationTarget, name: `${isWarmup ? 'warmup' : 'sample'}-${i}` },
        });
      });

      report.results.push({
        records: size,
        metrics: {
          state_revision_get: stateRevision,
          project_mutate_post: projectMutate,
        },
      });
    } finally {
      await server?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  if (opts.format === 'table' || opts.format === 'both') renderTable(report);
  if (opts.format === 'json' || opts.format === 'both') console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
