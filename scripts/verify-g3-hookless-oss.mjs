#!/usr/bin/env node
// G3-R2-10 end-to-end serial verification harness (Gate A / Gate B / Gate C).
// Uses async child_process.execFile so in-process HTTP benchmark servers never block.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShopServer } from '../autoSkill/examples/shop-demo/server.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const AUTOSKILL_DEV_SH = join(REPO_ROOT, 'scripts', 'autoskill-dev.sh');
const AUTOSKILL_NATIVE = join(REPO_ROOT, 'autoSkill', process.platform === 'win32' ? 'autoskill.exe' : 'autoskill');
const BENCHMARK_ROOT = process.env.AUTOSKILL_BENCHMARK_ROOT || resolve(REPO_ROOT, '..', 'benchmark_sites');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

const GATE_A_TESTS = Object.freeze([
  'tests/dsh-formal.test.mjs',
  'tests/dsh-model.test.mjs',
  'tests/plugin.test.mjs',
  'tests/skill.test.mjs',
  'tests/skills-formal.test.mjs',
  'tests/frontend-e2e-contract.test.mjs',
  'tests/navigation-model.test.mjs',
]);

const SCHEMA_V4_TABLES = Object.freeze([
  'autoskill_path_locators',
  'autoskill_prefix_clusters',
  'autoskill_cases_v4',
]);

const SCHEMA_V4_TX_FNS = Object.freeze([
  'store_upsert_path_locator_tx',
  'store_count_path_locators',
  'store_upsert_prefix_cluster_tx',
  'store_upsert_case_v4_tx',
  'store_count_pending_cases_v4',
]);

const SECTION_24_THEOREMS = Object.freeze([
  'scoped_pom_strict_unique',
  'zero_area_clone_never_selected',
  'prefix_dag_dual_replay_equivalence',
  'hookless_seal_completeness',
]);

const TS_EXT_RE = /\.(ts|mts|cts|tsx)$/i;
const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', 'target']);

function parseArgs(argv) {
  let gates = new Set(['A', 'B', 'C']);
  let benchmarkRoot = BENCHMARK_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--gate=')) {
      const raw = arg.slice('--gate='.length).trim().toUpperCase();
      gates = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--gate' && argv[i + 1]) {
      const raw = argv[i + 1].trim().toUpperCase();
      gates = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith('--benchmark-root=')) {
      benchmarkRoot = resolve(arg.slice('--benchmark-root='.length));
    } else if (arg === '--benchmark-root' && argv[i + 1]) {
      benchmarkRoot = resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  for (const g of gates) {
    if (!['A', 'B', 'C'].includes(g)) {
      throw new Error(`Invalid gate '${g}'. Expected A, B, or C.`);
    }
  }
  return { gates, benchmarkRoot };
}

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function stripLineComments(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      let inStr = false;
      let quote = '';
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const next = line[i + 1];
        if (inStr) {
          if (ch === '\\') {
            i += 1;
          } else if (ch === quote) {
            inStr = false;
          }
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          inStr = true;
          quote = ch;
        } else if (ch === '/' && next === '/') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_WALK_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function normalizeCloneLines(text) {
  const lines = [];
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i += 1) {
    const trimmed = raw[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (/^[{}(),;[\]]+$/.test(collapsed)) continue;
    lines.push({ lineNo: i + 1, text: collapsed });
  }
  return lines;
}

function detectCloneClusters6(files, windowSize = 6, minCount = 3) {
  const buckets = new Map();
  for (const absPath of files) {
    const relPath = relative(REPO_ROOT, absPath).replace(/\\/g, '/');
    const lines = normalizeCloneLines(readFileSync(absPath, 'utf8'));
    for (let i = 0; i + windowSize <= lines.length; i += 1) {
      const slice = lines.slice(i, i + windowSize);
      const key = slice.map((l) => l.text).join('\n');
      let hits = buckets.get(key);
      if (!hits) {
        hits = [];
        buckets.set(key, hits);
      }
      hits.push({ file: relPath, line: slice[0].lineNo });
    }
  }
  const clusters = [];
  for (const [key, hits] of buckets.entries()) {
    if (hits.length >= minCount) {
      clusters.push({ count: hits.length, hits, preview: key.split('\n')[0].slice(0, 80) });
    }
  }
  clusters.sort((a, b) => b.count - a.count || a.preview.localeCompare(b.preview));
  return clusters;
}

function runAsync(cmd, args, opts = {}) {
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd || REPO_ROOT,
        env: opts.env || process.env,
        timeout: opts.timeoutMs ?? 180_000,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const exitCode = err
          ? (typeof err.code === 'number' ? err.code : 1)
          : 0;
        const out = String(stdout ?? '');
        const errOut = String(stderr ?? '');
        resolvePromise({
          status: exitCode,
          signal: err?.signal || null,
          timedOut: Boolean(err?.killed),
          stdout: out,
          stderr: errOut,
          json: parseLastJson(out),
          durationMs: Date.now() - startedAt,
        });
      },
    );
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.end(opts.stdin);
    }
  });
}

function parseLastJson(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to parsing the last JSON object line in mixed CLI output.
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const cand = line.trim();
      if (cand.startsWith('{') && cand.endsWith('}')) {
        try {
          return JSON.parse(cand);
        } catch {
          // continue searching upward
        }
      }
    }
    return null;
  }
}

function runAutoskill(args, { dataDir, env = {}, stdin, timeoutMs = 180_000 } = {}) {
  // The native binary has no global --data-dir flag; the data dir travels via AUTOSKILL_DATA_DIR.
  const fullArgs = [...args];
  const mergedEnv = {
    ...process.env,
    ...(dataDir ? { AUTOSKILL_DATA_DIR: dataDir } : {}),
    ...env,
  };
  const directBin = mergedEnv.AUTOSKILL_BLOOD_BIN && existsSync(mergedEnv.AUTOSKILL_BLOOD_BIN)
    ? mergedEnv.AUTOSKILL_BLOOD_BIN
    : existsSync(AUTOSKILL_NATIVE)
      ? AUTOSKILL_NATIVE
      : '';
  if (directBin) {
    return runAsync(directBin, fullArgs, { env: mergedEnv, stdin, timeoutMs });
  }
  return runAsync('sh', [AUTOSKILL_DEV_SH, ...fullArgs], { env: mergedEnv, stdin, timeoutMs });
}

function expectJson(res, label) {
  assert.ok(
    res.json && typeof res.json === 'object',
    `${label}: expected JSON output (exit=${res.status})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  return res.json;
}

function assertNonEmptyFile(filePath, label) {
  assert.ok(existsSync(filePath), `${label}: missing file ${filePath}`);
  const st = statSync(filePath);
  assert.ok(st.isFile() && st.size > 0, `${label}: empty file ${filePath}`);
  return st.size;
}

async function queryDbCases(dbPath, projectId) {
  // Built-in node:sqlite (no Python); any open/query error propagates instead of returning [].
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT case_id, route, cluster_id, source_kind, status, verdict FROM autoskill_cases_v4 WHERE project_id = ? ORDER BY rowid ASC')
      .all(projectId);
  } finally {
    db.close();
  }
}

async function snapshotProcesses() {
  const res = await runAsync('ps', ['-eo', 'pid=,ppid=,stat=,comm=,args='], { timeoutMs: 10_000 });
  if (res.status !== 0) {
    return { browserPids: [], zombiePids: [], rawCount: 0 };
  }
  const browserPids = [];
  const zombiePids = [];
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const stat = m[3];
    const comm = m[4];
    const args = m[5];
    if (stat.includes('Z')) {
      zombiePids.push(`${pid}:${comm}`);
    }
    if (/(chromium|chrome|chromedriver)/i.test(comm) && !/verify-g3-hookless-oss/.test(args)) {
      browserPids.push(`${pid}:${comm}`);
    }
  }
  return { browserPids, zombiePids, rawCount: lines.length };
}

function startStaticServer(rootDir, label) {
  const absRoot = resolve(rootDir);
  assert.ok(existsSync(absRoot), `${label}: benchmark directory missing: ${absRoot}`);
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      let rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
      rel = rel.replace(/^\/+/, '');
      const full = resolve(absRoot, rel);
      if (full !== absRoot && !full.startsWith(absRoot + sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (!existsSync(full) || statSync(full).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ctype = MIME_TYPES[extname(full).toLowerCase()] || 'application/octet-stream';
      const body = readFileSync(full);
      res.writeHead(200, { 'Content-Type': ctype, 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function startShopDemo() {
  // The login page is public, so no pre-seeded session is needed for the lifecycle probe.
  const adminKey = randomBytes(16).toString('hex');
  const { server } = createShopServer({ port: 0, bugs: 'default', adminKey });
  return new Promise((resolvePromise, rejectPromise) => {
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((r) => server.close(() => r()));
}

async function runGateA() {
  log('=== Gate A: Static contracts, zero clones, and regression tests ===');

  // 1. Zero TypeScript files across the repository.
  const tsFiles = walkFiles(REPO_ROOT, (_full, name) => TS_EXT_RE.test(name))
    .map((p) => relative(REPO_ROOT, p).replace(/\\/g, '/'));
  assert.equal(tsFiles.length, 0, `Gate A: forbidden TS files found: ${tsFiles.join(', ')}`);
  log('[OK] zero .ts/.mts/.cts/.tsx files');

  // 2. cli/*.blood checks: zero `let mut`, zero duplicate free functions.
  const cliDir = join(REPO_ROOT, 'cli');
  const bloodFiles = walkFiles(cliDir, (_full, name) => name.endsWith('.blood')).sort();
  assert.ok(bloodFiles.length > 0, 'Gate A: no cli/*.blood files found');

  const letMutHits = [];
  const fnDefs = new Map();
  for (const file of bloodFiles) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/');
    const code = stripLineComments(readFileSync(file, 'utf8'));
    const lines = code.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/\blet\s+mut\b/.test(lines[i])) {
        letMutHits.push(`${rel}:${i + 1}`);
      }
      const m = lines[i].match(/^(?:pub\s+|priv\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) {
        const fnName = m[1];
        const prev = fnDefs.get(fnName) || [];
        prev.push(`${rel}:${i + 1}`);
        fnDefs.set(fnName, prev);
      }
    }
  }
  assert.equal(letMutHits.length, 0, `Gate A: forbidden 'let mut' found: ${letMutHits.join(', ')}`);
  const dupFns = [...fnDefs.entries()].filter(([, locs]) => locs.length > 1);
  assert.equal(
    dupFns.length,
    0,
    `Gate A: duplicate free function names in cli/*.blood: ${dupFns.map(([n, l]) => `${n} (${l.join(', ')})`).join('; ')}`,
  );
  log(`[OK] cli/*.blood (${bloodFiles.length} files): zero let mut, zero duplicate free functions (${fnDefs.size} unique)`);

  // 3. cli/trie_engine.blood must exist and contain zero load_state/save_state calls.
  const trieEnginePath = join(cliDir, 'trie_engine.blood');
  assert.ok(existsSync(trieEnginePath), 'Gate A: missing cli/trie_engine.blood');
  const trieCode = stripLineComments(readFileSync(trieEnginePath, 'utf8'));
  const snapshotCalls = trieCode.match(/\b(load_state|save_state)\s*\(/g) || [];
  assert.equal(
    snapshotCalls.length,
    0,
    `Gate A: cli/trie_engine.blood must not call load_state/save_state: ${snapshotCalls.join(', ')}`,
  );
  log('[OK] cli/trie_engine.blood has zero load_state/save_state calls');

  // 4. 6-line production clone clusters (3+ occurrences) == 0.
  const prodBloodFiles = bloodFiles.filter((p) => {
    const base = p.split(sep).pop() || '';
    return !base.startsWith('verify_') && !base.startsWith('model_') && base !== 'tests.blood';
  });
  const bfsPath = join(REPO_ROOT, 'scripts', 'task-check', 'bfs.mjs');
  const cloneTargets = existsSync(bfsPath) ? [...prodBloodFiles, bfsPath] : prodBloodFiles;
  const cloneClusters = detectCloneClusters6(cloneTargets, 6, 3);
  if (cloneClusters.length > 0) {
    const summary = cloneClusters
      .slice(0, 15)
      .map((c) => `  x${c.count}: ${c.preview} @ ${c.hits.map((h) => `${h.file}:${h.line}`).join(', ')}`)
      .join('\n');
    assert.fail(`Gate A: prod_clone_clusters_3plus=${cloneClusters.length} (expected 0)\n${summary}`);
  }
  log(`[OK] prod_clone_clusters_3plus == 0 across ${cloneTargets.length} production files`);

  // 5. Schema v4 tables & 5 tx functions in cli/store.blood.
  const storeCode = readFileSync(join(cliDir, 'store.blood'), 'utf8');
  for (const tbl of SCHEMA_V4_TABLES) {
    assert.ok(storeCode.includes(tbl), `Gate A: cli/store.blood missing table ${tbl}`);
  }
  for (const fn of SCHEMA_V4_TX_FNS) {
    assert.ok(storeCode.includes(fn), `Gate A: cli/store.blood missing tx function ${fn}`);
  }
  log('[OK] cli/store.blood contains Schema v4 3 tables and 5 tx functions');

  // 6. Cross-platform worker heartbeat in cli/task_worker_io.blood.
  const twIoCode = readFileSync(join(cliDir, 'task_worker_io.blood'), 'utf8');
  assert.ok(
    twIoCode.includes('.worker.parent.heartbeat'),
    'Gate A: cli/task_worker_io.blood missing .worker.parent.heartbeat',
  );
  log('[OK] cli/task_worker_io.blood contains .worker.parent.heartbeat');

  // 7. Frontend cursor pagination & syntax checks.
  const pageFiles = ['runs.js', 'cases.js', 'schedules.js'].map((f) =>
    join(REPO_ROOT, 'frontend', 'js', 'pages', f),
  );
  for (const pf of pageFiles) {
    assert.ok(existsSync(pf), `Gate A: missing ${pf}`);
    const content = readFileSync(pf, 'utf8');
    const hasCursor = /(after_id|cursor_ms|next_cursor)/.test(content);
    assert.ok(hasCursor, `Gate A: ${relative(REPO_ROOT, pf)} missing cursor pagination tokens`);
  }
  const syntaxRes = await runAsync('node', ['--check', ...pageFiles], { timeoutMs: 30_000 });
  assert.equal(syntaxRes.status, 0, `Gate A: node --check failed on frontend pages:\n${syntaxRes.stderr}`);
  log('[OK] frontend/js/pages/{runs,cases,schedules}.js cursor pagination + node --check');

  // 8. Formal Lean Section 24 theorems.
  const leanPath = join(REPO_ROOT, 'formal', 'AutoSkillInvariants.lean');
  const leanCode = readFileSync(leanPath, 'utf8');
  for (const thm of SECTION_24_THEOREMS) {
    assert.ok(leanCode.includes(thm), `Gate A: formal/AutoSkillInvariants.lean missing theorem ${thm}`);
  }
  log('[OK] formal/AutoSkillInvariants.lean contains Section 24 theorems (4/4)');

  // 9. skills/blood/examples (16 .blood files) and 计划.md exist.
  const bloodExamples = walkFiles(join(REPO_ROOT, 'skills', 'blood', 'examples'), (_f, n) => n.endsWith('.blood'));
  assert.equal(bloodExamples.length, 16, `Gate A: expected 16 .blood examples, found ${bloodExamples.length}`);
  assertNonEmptyFile(join(REPO_ROOT, '计划.md'), 'Gate A: 计划.md');
  log('[OK] skills/blood/examples has 16 .blood files and 计划.md exists');

  // 10. API contract check & regression test suite.
  const apiRes = await runAsync('node', ['scripts/check-api-contracts.mjs'], { timeoutMs: 60_000 });
  assert.equal(
    apiRes.status,
    0,
    `Gate A: check-api-contracts.mjs failed:\n${apiRes.stdout}\n${apiRes.stderr}`,
  );
  log('[OK] node scripts/check-api-contracts.mjs');

  const testRes = await runAsync('node', ['--test', ...GATE_A_TESTS], { timeoutMs: 120_000 });
  assert.equal(
    testRes.status,
    0,
    `Gate A: regression tests failed:\n${testRes.stdout}\n${testRes.stderr}`,
  );
  log(`[OK] node --test (${GATE_A_TESTS.length} suites passed)`);
}

async function expectExit(run, args, code, label, check) {
  const res = await run(args);
  assert.equal(
    res.status,
    code,
    `${label}: expected exit ${code}, got ${res.status}\n${res.stdout}\n${res.stderr}`,
  );
  if (check) check(res.json ?? {}, `${res.stdout}\n${res.stderr}`);
  log(`[OK] ${label} -> exit ${code}`);
  return res;
}

async function runGateB(dataDir) {
  log('=== Gate B: Native hookless CLI contracts (no browser session) ===');
  const run = (args) => runAutoskill(args, { dataDir });

  // 1. doctor -> exit 0 with agent-browser and writable DB.
  await expectExit(run, ['doctor'], 0, 'Gate B doctor', (j) => {
    assert.equal(j.has_agent_browser, true, `Gate B doctor: has_agent_browser must be true: ${JSON.stringify(j)}`);
    assert.equal(j.db_writable, true, `Gate B doctor: db_writable must be true: ${JSON.stringify(j)}`);
  });

  // 2. case lint-ast -> exit 43 reporting AST_E01, AST_E03, AST_E06.
  const badCase = JSON.stringify({
    case_id: 'lint-bad-case',
    steps: [
      { action: 'click', target: '@e12' },
      { action: 'assert_exists', target: 'body' },
    ],
    standalone_expanded_steps: [],
  });
  await expectExit(run, ['case', 'lint-ast', badCase], 43, 'Gate B case lint-ast', (_j, raw) => {
    for (const code of ['AST_E01', 'AST_E03', 'AST_E06']) {
      assert.ok(raw.includes(code), `Gate B case lint-ast missing ${code}: ${raw}`);
    }
  });

  const projId = 'gate_b_probe';
  await expectExit(run, ['project', 'add', projId, 'GateB Probe', 'http://127.0.0.1:19999'], 0, 'Gate B project add');

  // 3. Strict argument parsing: flags are never swallowed as IDs.
  const hasReason = (reason) => (_j, raw) => assert.ok(raw.includes(reason), `expected ${reason}: ${raw}`);
  await expectExit(run, ['trie-autopilot', projId, '--max-routes', '3'], 2, 'Gate B trie-autopilot flag as case id', hasReason('unknown_argument'));
  await expectExit(run, ['trie-autopilot', projId, 'c1', '--bogus'], 2, 'Gate B trie-autopilot unknown flag', hasReason('unknown_argument'));
  await expectExit(run, ['trie-autopilot', projId, 'c1', '--priority', 'high'], 2, 'Gate B trie-autopilot non-integer priority', hasReason('invalid_priority'));
  await expectExit(run, ['locator-lock', projId, '/a', 'title', 'h1', 'css', '--bogus'], 2, 'Gate B locator-lock unknown flag', hasReason('unknown_argument'));
  await expectExit(run, ['trie-plan', projId, '--routes', '/a', 'extra'], 2, 'Gate B trie-plan extra positional');

  // 4. Only locked routes can be planned; partial replans keep other routes.
  await expectExit(run, ['trie-plan', projId, '--routes', '/a,/b,/c'], 42, 'Gate B trie-plan unlocked routes', hasReason('unlocked_route'));
  for (const route of ['/a', '/b', '/c']) {
    await expectExit(run, ['locator-lock', projId, route, 'title', 'h1', 'css'], 0, `Gate B locator-lock ${route}`);
  }
  await expectExit(run, ['trie-plan', projId, '--routes', '/a,/b,/c'], 0, 'Gate B trie-plan 3 locked routes', (j) => {
    assert.equal(Number(j.frozen_denominator), 3, `Gate B trie-plan frozen_denominator: ${JSON.stringify(j)}`);
  });
  await expectExit(run, ['trie-plan', projId, '--routes', '/b'], 0, 'Gate B partial replan of /b', (j) => {
    assert.equal(Number(j.total_v4_cases), 3, `Gate B partial replan must keep 3 cases: ${JSON.stringify(j)}`);
  });
  const rows = await queryDbCases(join(dataDir, 'autoskill.db'), projId);
  assert.deepEqual(
    rows.map((r) => r.route).sort(),
    ['/a', '/b', '/c'],
    `Gate B partial replan lost routes: ${JSON.stringify(rows)}`,
  );
  log('[OK] partial replan keeps one placeholder per locked route');

  // 5. Frozen denominator, unlocked autopilot route, seal and canary fail closed.
  await expectExit(run, ['trie-plan', projId, '--shrink-to', '1'], 42, 'Gate B trie-plan --shrink-to');
  await expectExit(run, ['trie-autopilot', projId, 'c1', '--route', '/zzz'], 42, 'Gate B trie-autopilot unlocked --route', hasReason('unlocked_route'));
  await expectExit(run, ['report', projId, join(dataDir, 'gate_b_report'), '--seal'], 44, 'Gate B report --seal with pending cases', hasReason('incomplete_autopilot'));
  await expectExit(run, ['replay', projId, '--mode', 'trie', '--gate', 'canary'], 45, 'Gate B canary without recorded cases', hasReason('no_verified_comparisons'));
  await expectExit(run, ['replay', 'gate_b_missing', '--mode', 'trie', '--gate', 'canary'], 42, 'Gate B canary on missing project');
}

function buildProjects(benchmarkRoot) {
  const h1 = (route, text) => ({ route, selector: 'h1', text });
  const site = (id, name, dir, pages) => ({ id, name, kind: 'static', dir: join(benchmarkRoot, dir), pages });
  return [
    site('uikit_oss', 'UIkit OSS', 'uikit', [h1('/tests/modal.html', 'Modal'), h1('/tests/form.html', 'Form')]),
    site('adminlte_oss', 'AdminLTE OSS', 'adminlte', [
      h1('/pages/forms/validation.html', 'Validation'),
      h1('/pages/examples/projects.html', 'Projects'),
    ]),
    site('aviato_oss', 'Aviato OSS', 'aviato', [
      { route: '/cart.html', selector: 'h1.page-name', text: 'Cart' },
      { route: '/checkout.html', selector: 'h1.page-name', text: 'Checkout' },
    ]),
    // EShopper headings are CSS upper-cased, so only visibility is asserted there.
    site('eshopper_oss', 'EShopper OSS', 'eshopper', [h1('/cart.html', ''), h1('/checkout.html', '')]),
    site('reader_oss', 'Reader OSS', 'reader', [
      h1('/contact.html', 'Contact Us'),
      // Section titles are CSS upper-cased; assert visibility only.
      { route: '/index.html', selector: 'h2.section-title', text: '' },
    ]),
    {
      id: 'shop_fullstack',
      name: 'Shop Demo Fullstack',
      kind: 'shop',
      pages: [{
        route: '/',
        url: '/#/login',
        selector: 'h1',
        text: '星选商城登录',
        extra: [
          { action: 'click', by: 'testid', target: 'login-submit' },
          { action: 'assert_visible', by: 'testid', target: 'login-error' },
        ],
      }],
    },
  ];
}

function pageSteps(baseUrl, page, overrides = {}) {
  const path = page.url || page.route;
  const steps = [
    { action: 'goto', value: `${baseUrl}${path}` },
    { action: 'assert_url', value: overrides.url ?? path },
  ];
  const text = overrides.text ?? page.text;
  steps.push(text
    ? { action: 'assert_text', by: 'css', target: page.selector, value: text }
    : { action: 'assert_visible', by: 'css', target: page.selector });
  if (!overrides.text && !overrides.url) steps.push(...(page.extra || []));
  return steps;
}

async function recordCase(run, dataDir, projectId, caseId, steps) {
  const recId = `rec_${caseId}`;
  const stepsFile = join(dataDir, `${caseId}.steps.json`);
  writeFileSync(stepsFile, JSON.stringify(steps.map((s) => ({ by: '', target: '', value: '', ...s }))));
  const phases = [
    ['record', 'start', recId, projectId, caseId, `Gate C ${caseId}`],
    ['record', 'steps', recId, stepsFile],
    ['record', 'finish', recId],
  ];
  for (const args of phases) {
    const res = await run(args);
    assert.equal(res.status, 0, `${projectId} ${args.slice(0, 2).join(' ')} ${caseId} exit=${res.status}\n${res.stdout}\n${res.stderr}`);
  }
}

async function replayCase(run, projectId, caseId, runId) {
  const res = await run(['replay', projectId, caseId, runId]);
  return { res, json: res.json ?? {} };
}

async function verifyProjectSerial(spec, dataDir, dbPath) {
  log(`\n--- Gate C Project: ${spec.id} (${spec.name}) ---`);
  let hosted;
  try {
    hosted = spec.kind === 'static' ? await startStaticServer(spec.dir, spec.id) : await startShopDemo();
    const run = (args) => runAutoskill(args, { dataDir, timeoutMs: 240_000 });
    const label = (s) => `  ${spec.id} ${s}`;
    const routes = spec.pages.map((p) => p.route);

    // 1. project add + lock one stable selector per route + plan all routes.
    await expectExit(run, ['project', 'add', spec.id, spec.name, hosted.baseUrl], 0, label('project add'));
    for (const page of spec.pages) {
      await expectExit(run, ['locator-lock', spec.id, page.route, 'heading', page.selector, 'css'], 0, label(`locator-lock ${page.route}`));
    }
    await expectExit(run, ['trie-plan', spec.id, '--routes', routes.join(',')], 0, label('trie-plan'), (j) => {
      assert.equal(Number(j.frozen_denominator), routes.length, `${spec.id} frozen_denominator: ${JSON.stringify(j)}`);
    });

    // 2. record one real case per route and bind it to that route.
    const caseIds = [];
    for (const [i, page] of spec.pages.entries()) {
      const caseId = `${spec.id}_r${i + 1}`;
      await recordCase(run, dataDir, spec.id, caseId, pageSteps(hosted.baseUrl, page));
      await expectExit(run, ['trie-autopilot', spec.id, caseId, '--route', page.route], 0, label(`trie-autopilot ${caseId}`));
      caseIds.push(caseId);
    }
    await expectExit(run, ['report', spec.id, join(dataDir, 'reports', `${spec.id}-early`), '--seal'], 44, label('seal before replays'));

    // 3. real replays: every positive case must pass; seal stays 44 until all routes are covered.
    for (const [i, caseId] of caseIds.entries()) {
      const { res, json } = await replayCase(run, spec.id, caseId, `gc-${caseId}`);
      assert.equal(res.status, 0, `${spec.id} replay ${caseId} exit=${res.status}\n${res.stdout}\n${res.stderr}`);
      assert.equal(json.status, 'passed', `${spec.id} replay ${caseId}: ${JSON.stringify(json)}`);
      log(`[OK] ${label(`replay ${caseId}`)} -> passed (${json.completed_steps} steps)`);
      if (i + 1 < caseIds.length) {
        await expectExit(run, ['report', spec.id, join(dataDir, 'reports', `${spec.id}-partial`), '--seal'], 44, label('seal with uncovered routes'));
      }
    }

    // 4. negative probes: wrong text / wrong URL must fail, never silently pass.
    const probes = [
      { suffix: 'neg_text', overrides: { text: 'autoskill-negative-probe-text' } },
      { suffix: 'neg_url', overrides: { url: '/autoskill-negative-probe-url' } },
    ];
    for (const probe of probes) {
      const caseId = `${spec.id}_${probe.suffix}`;
      await recordCase(run, dataDir, spec.id, caseId, pageSteps(hosted.baseUrl, spec.pages[0], probe.overrides));
      const { res, json } = await replayCase(run, spec.id, caseId, `gc-${caseId}`);
      assert.notEqual(res.status, 0, `${spec.id} negative ${caseId} must exit non-zero\n${res.stdout}`);
      assert.equal(json.status, 'failed', `${spec.id} negative ${caseId}: ${JSON.stringify(json)}`);
      log(`[OK] ${label(`negative ${probe.suffix}`)} -> failed as expected`);
    }

    // 5. canary re-runs the bound cases and must agree 100%.
    const canary = await expectExit(run, ['replay', spec.id, '--mode', 'trie', '--gate', 'canary'], 0, label('canary'), (j) => {
      assert.equal(Number(j.verdict_equivalence_pct), 100, `${spec.id} canary: ${JSON.stringify(j)}`);
      assert.equal(Number(j.canary_checked), caseIds.length, `${spec.id} canary_checked: ${JSON.stringify(j)}`);
    });

    // 6. every planned/bound v4 case is completed, then the seal succeeds with report files.
    const rows = await queryDbCases(dbPath, spec.id);
    const open = rows.filter((r) => r.status !== 'completed');
    assert.equal(open.length, 0, `${spec.id} unfinished v4 cases: ${JSON.stringify(open)}`);
    const outDir = join(dataDir, 'reports', spec.id);
    const seal = await expectExit(run, ['report', spec.id, outDir, '--seal'], 0, label('report --seal'), (j) => {
      assert.match(String(j.completion_seal_hmac || ''), /^[0-9a-f]{32,}$/i, `${spec.id} completion_seal_hmac: ${JSON.stringify(j)}`);
    });
    for (const f of ['测试用例.xlsx', '测试简报.md', 'Bug清单.md']) {
      assertNonEmptyFile(join(outDir, f), `${spec.id} ${f}`);
    }
    return {
      id: spec.id,
      routes: routes.length,
      v4_cases: rows.length,
      verdict_equivalence_pct: Number(canary.json.verdict_equivalence_pct),
      passed: Number(seal.json.passed ?? 0),
    };
  } finally {
    await closeServer(hosted?.server);
  }
}

async function runGateC(dataDir, benchmarkRoot) {
  log('=== Gate C: 5 OSS sites + shop-demo real-browser lifecycle (strictly serial) ===');
  const dbPath = join(dataDir, 'autoskill.db');
  const before = await snapshotProcesses();
  log(`Processes before Gate C: browsers=${before.browserPids.length}, zombies=${before.zombiePids.length}`);

  const projects = buildProjects(benchmarkRoot);
  const summary = [];
  for (const spec of projects) {
    summary.push(await verifyProjectSerial(spec, dataDir, dbPath));
  }

  // Poll briefly so exiting browser children are reaped before the leak check.
  let after = await snapshotProcesses();
  for (let i = 0; i < 20; i += 1) {
    const leaked = after.browserPids.filter((p) => !before.browserPids.includes(p));
    if (leaked.length === 0) break;
    await new Promise((r) => setTimeout(r, 250));
    after = await snapshotProcesses();
  }
  log(`Processes after Gate C: browsers=${after.browserPids.length}, zombies=${after.zombiePids.length}`);

  const newBrowsers = after.browserPids.filter((p) => !before.browserPids.includes(p));
  const newZombies = after.zombiePids.filter((p) => !before.zombiePids.includes(p));
  assert.equal(
    newBrowsers.length,
    0,
    `Gate C: leaked Chromium/ChromeDriver processes: ${newBrowsers.join(', ')}`,
  );
  assert.equal(
    newZombies.length,
    0,
    `Gate C: leaked zombie processes: ${newZombies.join(', ')}`,
  );
  log('[OK] zero browser or zombie process leaks after Gate C');
  log(`Summary: ${JSON.stringify(summary)}`);
}

async function main() {
  const { gates, benchmarkRoot } = parseArgs(process.argv.slice(2));
  const needsTmp = gates.has('B') || gates.has('C');
  const dataDir = needsTmp ? mkdtempSync(join(tmpdir(), 'autoskill-g3-verify-')) : '';

  try {
    if (gates.has('A')) {
      await runGateA();
    }
    if (gates.has('B')) {
      await runGateB(dataDir);
    }
    if (gates.has('C')) {
      await runGateC(dataDir, benchmarkRoot);
    }
    log(`\n[PASS] G3-R2-10 verification passed for gate(s): ${[...gates].join(',')}`);
  } finally {
    if (dataDir && process.env.AUTOSKILL_KEEP_TMP !== '1') {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  process.stderr.write(`\n[FAIL] ${err?.stack || err}\n`);
  process.exit(1);
});
