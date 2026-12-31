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
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShopServer, USERS as SHOP_USERS } from '../autoSkill/examples/shop-demo/server.mjs';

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
  const fullArgs = dataDir ? ['--data-dir', dataDir, ...args] : [...args];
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
  const py = [
    'import json, sqlite3, sys',
    'db_path, pid = sys.argv[1], sys.argv[2]',
    'conn = sqlite3.connect(db_path)',
    'conn.row_factory = sqlite3.Row',
    'rows = conn.execute("SELECT * FROM autoskill_cases_v4 WHERE project_id = ? ORDER BY rowid ASC", (pid,)).fetchall()',
    'print(json.dumps([dict(r) for r in rows], ensure_ascii=False))',
  ].join('\n');
  const res = await runAsync('python3', ['-c', py, dbPath, projectId], { timeoutMs: 15_000 });
  if (res.status !== 0) {
    return [];
  }
  const parsed = parseLastJson(res.stdout);
  return Array.isArray(parsed) ? parsed : [];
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
  const adminKey = randomBytes(16).toString('hex');
  const { server, state } = createShopServer({ port: 0, bugs: 'default', adminKey });
  const token = randomBytes(24).toString('hex');
  const vip = SHOP_USERS.mock_vip;
  state.sessions.set(token, {
    id: vip.id,
    username: 'mock_vip',
    display_name: vip.display_name,
    role: vip.role,
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        cookie: `shop_session=${token}`,
        adminKey,
      });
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

function findBugCaseId(cases, keywords) {
  const lowered = keywords.map((k) => k.toLowerCase());
  const isBugRow = (row) =>
    Number(row.reproduced_bug) === 1 || row.verdict === 'failed' || Boolean(row.bug_code);
  const matchesRow = (row) => {
    const code = String(row.bug_code || '').toLowerCase();
    const hay = `${code} ${String(row.actual_reason || '').toLowerCase()} ${JSON.stringify(row).toLowerCase()}`;
    return lowered.some((k) => hay.includes(k));
  };
  const prioritized = [
    cases.find((r) => isBugRow(r) && matchesRow(r)),
    cases.find((r) => isBugRow(r)),
    cases.find((r) => matchesRow(r)),
  ].find(Boolean);
  return prioritized ? String(prioritized.case_id || prioritized.id || '') : '';
}

function extractFirstCaseId(autopilotJson, cases) {
  const lists = [autopilotJson?.case_ids, autopilotJson?.executed_case_ids];
  for (const lst of lists) {
    if (Array.isArray(lst) && lst.length > 0) return String(lst[0]);
  }
  if (cases.length > 0) {
    return String(cases[0].case_id || cases[0].id || '');
  }
  return '';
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

async function runGateB(dataDir) {
  log('=== Gate B: Pure Hookless CLI gate interception ===');

  // 1. doctor -> exit 0, has_browser: true
  const docRes = await runAutoskill(['doctor'], { dataDir });
  assert.equal(docRes.status, 0, `Gate B doctor exit=${docRes.status}\n${docRes.stdout}\n${docRes.stderr}`);
  const docJson = expectJson(docRes, 'Gate B doctor');
  assert.equal(docJson.has_browser, true, `Gate B doctor expected has_browser:true, got ${JSON.stringify(docJson)}`);
  log('[OK] doctor -> exit 0, has_browser: true');

  // 2. case lint-ast -> exit 43 reporting AST_E01, AST_E03, AST_E06
  const badCase = JSON.stringify({
    case_id: 'lint-bad-case',
    steps: [
      { action: 'click', target: '@e12' },
      { action: 'assert_exists', target: 'body' },
    ],
    standalone_expanded_steps: [],
  });
  const lintRes = await runAutoskill(['case', 'lint-ast', badCase], { dataDir });
  assert.equal(lintRes.status, 43, `Gate B case lint-ast expected exit 43, got ${lintRes.status}\n${lintRes.stdout}\n${lintRes.stderr}`);
  const lintJson = expectJson(lintRes, 'Gate B case lint-ast');
  const lintErrors = Array.isArray(lintJson.errors) ? lintJson.errors.map(String) : [];
  const lintBlob = JSON.stringify(lintJson);
  for (const code of ['AST_E01', 'AST_E03', 'AST_E06']) {
    assert.ok(
      lintErrors.some((e) => e.includes(code)) || lintBlob.includes(code),
      `Gate B case lint-ast missing ${code} in ${lintBlob}`,
    );
  }
  log('[OK] case lint-ast -> exit 43 (AST_E01, AST_E03, AST_E06)');

  // 3. trie-plan --shrink-to 1 -> exit 42 (after seeding a project with >= 2 routes)
  const projId = 'gate_b_probe';
  const addRes = await runAutoskill(['project', 'add', projId, 'GateB Probe', 'http://127.0.0.1:19999'], { dataDir });
  assert.equal(addRes.status, 0, `Gate B project add failed:\n${addRes.stdout}\n${addRes.stderr}`);

  const planRes = await runAutoskill(['trie-plan', projId, '--routes', '/a,/b,/c'], { dataDir });
  assert.equal(planRes.status, 0, `Gate B initial trie-plan failed:\n${planRes.stdout}\n${planRes.stderr}`);

  const shrinkRes = await runAutoskill(['trie-plan', projId, '--shrink-to', '1'], { dataDir });
  assert.equal(
    shrinkRes.status,
    42,
    `Gate B trie-plan --shrink-to 1 expected exit 42, got ${shrinkRes.status}\n${shrinkRes.stdout}\n${shrinkRes.stderr}`,
  );
  log('[OK] trie-plan --shrink-to 1 -> exit 42');

  // 4. report --seal before trie-autopilot -> exit 44
  const reportOut = join(dataDir, 'gate_b_report');
  const sealRes = await runAutoskill(['report', projId, reportOut, '--seal'], { dataDir });
  assert.equal(
    sealRes.status,
    44,
    `Gate B report --seal before autopilot expected exit 44, got ${sealRes.status}\n${sealRes.stdout}\n${sealRes.stderr}`,
  );
  log('[OK] report --seal (before trie-autopilot) -> exit 44');
}

function buildProjects(benchmarkRoot) {
  const eshopperDir = join(benchmarkRoot, 'eshopper');
  const eshopperDetail = existsSync(join(eshopperDir, 'product-details.html'))
    ? '/product-details.html'
    : '/detail.html';

  return [
    {
      id: 'uikit_oss',
      name: 'UIkit OSS',
      kind: 'static',
      dir: join(benchmarkRoot, 'uikit'),
      routes: ['/tests/modal.html', '/tests/tab.html', '/tests/form.html'],
      bugCheck: null,
    },
    {
      id: 'adminlte_oss',
      name: 'AdminLTE OSS',
      kind: 'static',
      dir: join(benchmarkRoot, 'adminlte'),
      routes: [
        '/pages/forms/validation.html',
        '/pages/examples/project-add.html',
        '/pages/examples/projects.html',
        '/pages/examples/project-edit.html',
      ],
      bugCheck: null,
    },
    {
      id: 'aviato_oss',
      name: 'Aviato OSS',
      kind: 'static',
      dir: join(benchmarkRoot, 'aviato'),
      routes: ['/product-single.html', '/cart.html', '/checkout.html', '/confirmation.html'],
      bugCheck: null,
    },
    {
      id: 'eshopper_oss',
      name: 'EShopper OSS',
      kind: 'static',
      dir: eshopperDir,
      routes: [eshopperDetail, '/cart.html', '/checkout.html'],
      bugCheck: null,
    },
    {
      id: 'reader_oss',
      name: 'Reader OSS',
      kind: 'static',
      dir: join(benchmarkRoot, 'reader'),
      routes: ['/index.html', '/contact.html', '/search-result.html'],
      bugCheck: {
        label: 'newsletter not-an-email bypass',
        keywords: ['invalid_email_accepted', 'not-an-email'],
      },
    },
    {
      id: 'shop_fullstack',
      name: 'Shop Demo Fullstack',
      kind: 'shop',
      routes: ['/#/products', '/#/admin/products', '/#/addresses'],
      bugCheck: {
        label: 'product_draft_margin_bypass',
        keywords: ['product_draft_margin_bypass', 'draft_margin', 'margin'],
        testYieldOnBug: true,
      },
    },
  ];
}

async function verifyProjectSerial(spec, dataDir, dbPath) {
  log(`\n--- Gate C Project: ${spec.id} (${spec.name}) ---`);
  let hosted;
  const extraArgs = [];
  const extraEnv = {};

  try {
    if (spec.kind === 'static') {
      hosted = await startStaticServer(spec.dir, spec.id);
    } else {
      hosted = await startShopDemo();
      extraArgs.push('--cookie', hosted.cookie);
      extraEnv.AUTOSKILL_AUTH_COOKIE = hosted.cookie;
      extraEnv.AUTOSKILL_ADMIN_KEY = hosted.adminKey;
    }

    const run = (args) => runAutoskill(args, { dataDir, env: extraEnv, timeoutMs: 240_000 });

    // 1. project add
    const addRes = await run(['project', 'add', spec.id, spec.name, hosted.baseUrl]);
    assert.equal(addRes.status, 0, `${spec.id} project add exit=${addRes.status}\n${addRes.stdout}\n${addRes.stderr}`);
    expectJson(addRes, `${spec.id} project add`);

    // 2. locator-lock
    const lockRes = await run(['locator-lock', spec.id, ...spec.routes, ...extraArgs]);
    assert.equal(lockRes.status, 0, `${spec.id} locator-lock exit=${lockRes.status}\n${lockRes.stdout}\n${lockRes.stderr}`);
    const lockJson = expectJson(lockRes, `${spec.id} locator-lock`);
    assert.ok(Number(lockJson.locked_count) > 0, `${spec.id} locator-lock returned 0 locked elements`);
    log(`  [OK] locator-lock: locked=${lockJson.locked_count}, hidden_clones_filtered=${lockJson.hidden_clones_filtered ?? 0}`);

    // 3. trie-plan
    const planRes = await run(['trie-plan', spec.id, '--routes', spec.routes.join(',')]);
    assert.equal(planRes.status, 0, `${spec.id} trie-plan exit=${planRes.status}\n${planRes.stdout}\n${planRes.stderr}`);
    const planJson = expectJson(planRes, `${spec.id} trie-plan`);
    assert.ok(Number(planJson.clusters) > 0, `${spec.id} trie-plan returned 0 clusters`);
    log(`  [OK] trie-plan: clusters=${planJson.clusters}, leaf_cases=${planJson.leaf_cases}, denom=${planJson.frozen_denominator}`);

    // 4. trie-autopilot (with BUG_YIELD exit 45 + --resume verification for shop_fullstack)
    let autoJson;
    if (spec.bugCheck?.testYieldOnBug) {
      let sawBugYield = false;
      let cursor = '';
      let attempts = 0;
      while (attempts < 12) {
        attempts += 1;
        const args = ['trie-autopilot', spec.id, '--yield-on-bug', ...extraArgs];
        if (cursor) args.push('--resume', cursor);
        const res = await run(args);
        const j = expectJson(res, `${spec.id} trie-autopilot attempt ${attempts}`);
        if (res.status === 45) {
          assert.equal(j.status, 'BUG_YIELD', `${spec.id}: exit 45 expected status=BUG_YIELD, got ${j.status}`);
          assert.ok(j.resume_cursor, `${spec.id}: BUG_YIELD missing resume_cursor`);
          assertNonEmptyFile(j.screenshot_path, `${spec.id} BUG_YIELD screenshot`);
          sawBugYield = true;
          cursor = String(j.resume_cursor);
          log(`  [OK] trie-autopilot BUG_YIELD exit 45 (bug=${j.bug_code}, cursor=${cursor})`);
          continue;
        }
        if (res.status === 44) {
          assert.ok(j.next_cursor, `${spec.id}: exit 44 missing next_cursor`);
          cursor = String(j.next_cursor);
          continue;
        }
        assert.equal(res.status, 0, `${spec.id} trie-autopilot exit=${res.status}\n${res.stdout}\n${res.stderr}`);
        autoJson = j;
        break;
      }
      assert.ok(sawBugYield, `${spec.id}: expected --yield-on-bug to hit exit 45 BUG_YIELD at least once`);
      assert.ok(autoJson, `${spec.id}: trie-autopilot did not reach completion after resume`);
    } else {
      let cursor = '';
      let attempts = 0;
      while (attempts < 12) {
        attempts += 1;
        const args = ['trie-autopilot', spec.id, ...extraArgs];
        if (cursor) args.push('--resume', cursor);
        const res = await run(args);
        const j = expectJson(res, `${spec.id} trie-autopilot attempt ${attempts}`);
        if (res.status === 44) {
          assert.ok(j.next_cursor, `${spec.id}: exit 44 missing next_cursor`);
          cursor = String(j.next_cursor);
          continue;
        }
        assert.equal(res.status, 0, `${spec.id} trie-autopilot exit=${res.status}\n${res.stdout}\n${res.stderr}`);
        autoJson = j;
        break;
      }
      assert.ok(autoJson, `${spec.id}: trie-autopilot did not complete`);
    }
    log(`  [OK] trie-autopilot completed: executed=${autoJson.executed_cases}, bugs=${autoJson.bugs_found}`);

    // 5. replay --mode standalone (clean-room verification + real bug reproduction)
    const cases = await queryDbCases(dbPath, spec.id);
    const targetCaseId = spec.bugCheck
      ? (findBugCaseId(cases, spec.bugCheck.keywords) || extractFirstCaseId(autoJson, cases))
      : extractFirstCaseId(autoJson, cases);
    assert.ok(targetCaseId, `${spec.id}: could not determine a case_id for standalone replay`);

    const standaloneRunId = `standalone-${spec.id}-verify`;
    const srRes = await run(['replay', spec.id, targetCaseId, standaloneRunId, '--mode', 'standalone', ...extraArgs]);
    assert.equal(srRes.status, 0, `${spec.id} standalone replay exit=${srRes.status}\n${srRes.stdout}\n${srRes.stderr}`);
    const srJson = expectJson(srRes, `${spec.id} standalone replay`);
    assertNonEmptyFile(srJson.screenshot_path, `${spec.id} standalone replay PNG`);
    if (spec.bugCheck) {
      assert.ok(
        srJson.reproduced_bug === true || srJson.verdict === 'failed',
        `${spec.id}: real bug (${spec.bugCheck.label}) did not reproduce in standalone replay: ${JSON.stringify(srJson)}`,
      );
    }
    log(`  [OK] replay --mode standalone: case=${targetCaseId}, verdict=${srJson.verdict}, reproduced_bug=${Boolean(srJson.reproduced_bug)}`);

    // 6. replay --mode trie --gate canary
    const trieRes = await run(['replay', spec.id, '--mode', 'trie', '--gate', 'canary', ...extraArgs]);
    assert.equal(trieRes.status, 0, `${spec.id} trie replay exit=${trieRes.status}\n${trieRes.stdout}\n${trieRes.stderr}`);
    const trieJson = expectJson(trieRes, `${spec.id} trie replay`);
    assert.equal(
      Number(trieJson.verdict_equivalence_pct),
      100.0,
      `${spec.id}: verdict_equivalence_pct=${trieJson.verdict_equivalence_pct} (expected 100.0)`,
    );
    const flatSteps = Number(trieJson.flat_expanded_steps);
    const trieSteps = Number(trieJson.trie_executed_steps);
    const reductionPct = Number.isFinite(Number(trieJson.step_reduction_pct))
      ? Number(trieJson.step_reduction_pct)
      : (flatSteps > 0 ? ((flatSteps - trieSteps) / flatSteps) * 100 : 0);
    assert.ok(
      reductionPct >= 25.0,
      `${spec.id}: step reduction ${reductionPct.toFixed(2)}% < 25% (flat=${flatSteps}, trie=${trieSteps})`,
    );
    log(`  [OK] replay --mode trie --gate canary: equiv=${trieJson.verdict_equivalence_pct}%, reduction=${reductionPct.toFixed(1)}% (${trieSteps}/${flatSteps})`);

    // 7. report --seal
    const outDir = join(dataDir, 'reports', spec.id);
    const repRes = await run(['report', spec.id, outDir, '--seal']);
    assert.equal(repRes.status, 0, `${spec.id} report --seal exit=${repRes.status}\n${repRes.stdout}\n${repRes.stderr}`);
    const repJson = expectJson(repRes, `${spec.id} report --seal`);
    assert.match(
      String(repJson.completion_seal_hmac || ''),
      /^[0-9a-f]{32,}$/i,
      `${spec.id}: missing or invalid completion_seal_hmac`,
    );
    assertNonEmptyFile(join(outDir, '测试用例.xlsx'), `${spec.id} 测试用例.xlsx`);
    assertNonEmptyFile(join(outDir, '测试简报.md'), `${spec.id} 测试简报.md`);
    assertNonEmptyFile(join(outDir, 'Bug清单.md'), `${spec.id} Bug清单.md`);
    log(`  [OK] report --seal: hmac=${String(repJson.completion_seal_hmac).slice(0, 12)}..., 3 report files verified`);

    return {
      id: spec.id,
      verdict_equivalence_pct: Number(trieJson.verdict_equivalence_pct),
      step_reduction_pct: Number(reductionPct.toFixed(2)),
      bugs_found: Number(autoJson.bugs_found ?? 0),
    };
  } finally {
    await closeServer(hosted?.server);
  }
}

async function runGateC(dataDir, benchmarkRoot) {
  log('=== Gate C: 5 OSS sites + shop-demo (STRICTLY SERIAL single Chromium) ===');
  const dbPath = join(dataDir, 'autoskill.db');
  const before = await snapshotProcesses();
  log(`Processes before Gate C: browsers=${before.browserPids.length}, zombies=${before.zombiePids.length}`);

  const projects = buildProjects(benchmarkRoot);
  const summary = [];
  for (const spec of projects) {
    summary.push(await verifyProjectSerial(spec, dataDir, dbPath));
  }

  // Give OS a brief beat to finish reaping any exiting child handles.
  await new Promise((r) => setTimeout(r, 500));
  const after = await snapshotProcesses();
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
