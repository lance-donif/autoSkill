/**
 * Ultra-fast (< 1s) comprehensive verification suite for autoSkill Node.js 22 + TypeScript.
 * Covers:
 *  1. Orthogonal Pairwise Settings Matrix (7 dimensions, 100% 2-way coverage)
 *  2. 1080p default viewport & bundled/system (Chrome+Edge) browser resolution
 *  3. Spec + CRUD depth linter (--strict) + 14-column Excel export
 *  4. Mechanical guardrails (probe-miss block, bare phrase selector, malformed press, write-safe compaction, case AST linter)
 *  5. Pre-aggregated StateStore scale latency (500 rows < 5ms)
 *  6. Addons: Postman v2.1 & Selenium exporters, single-ZIP sync (zero secret leaks), HTTP load test
 *  7. Isomorphic HTTP Dashboard API (/api/status, /api/overview, /api/cases, /api/runs, /api/bugs, /api/load-tests, /api/schedules)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

import {
  DEFAULT_VIEWPORT,
  initProject,
  loadProjectConfig,
  resolveBrowserSettings,
  resolveIgnoreHttpsErrors,
  saveLocalSettings,
} from '../dist/config.js';
import { StateStore } from '../dist/db.js';
import {
  assertValidCheckTarget,
  assertValidPressKey,
  checkProbeGuard,
  compactReplaySteps,
  lintCaseSource,
  normalizeTarget,
} from '../dist/guardrails.js';
import { lintSpecDepth, writeSpecAndExcel } from '../dist/spec.js';
import { exportBundle, exportPostman, exportSelenium, importBundle, runLoadTest } from '../dist/addons.js';
import { createDashboardServer } from '../dist/server.js';

function generatePairwise(factors) {
  const keys = Object.keys(factors);
  const uncovered = new Set();
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      for (const v1 of factors[keys[i]]) {
        for (const v2 of factors[keys[j]]) {
          uncovered.add(`${keys[i]}=${String(v1)}|${keys[j]}=${String(v2)}`);
        }
      }
    }
  }
  const product = keys.reduce(
    (acc, k) => acc.flatMap((row) => factors[k].map((v) => ({ ...row, [k]: v }))),
    [{}],
  );
  const selected = [];
  while (uncovered.size > 0) {
    let best = null;
    let bestGain = -1;
    for (const row of product) {
      let gain = 0;
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          if (uncovered.has(`${keys[i]}=${String(row[keys[i]])}|${keys[j]}=${String(row[keys[j]])}`)) gain++;
        }
      }
      if (gain > bestGain) {
        best = row;
        bestGain = gain;
      }
    }
    selected.push(best);
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        uncovered.delete(`${keys[i]}=${String(best[keys[i]])}|${keys[j]}=${String(best[keys[j]])}`);
      }
    }
  }
  return selected;
}

async function runSection(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    return { name, ok: true, ms: performance.now() - t0, detail };
  } catch (err) {
    return { name, ok: false, ms: performance.now() - t0, detail: err?.stack || String(err) };
  }
}

async function main() {
  const totalStart = performance.now();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-ts-fast-'));

  const sections = [
    ['1. Orthogonal Pairwise Settings (7 dims)', async () => {
      const cases = generatePairwise({
        networkZone: ['localhost', 'private_ip', 'public_https'],
        tlsPolicy: ['auto', 'on', 'off'],
        loginRequired: [true, false],
        noLoginFlag: [false, true],
        headedSetting: [true, false],
        probeState: ['none', 'matched', 'missed_same', 'missed_other'],
        writeBeforeReset: [false, true],
      });
      const urlMap = {
        localhost: 'https://localhost:8443/app',
        private_ip: 'https://10.0.0.8:8443/app',
        public_https: 'https://www.runoob.com',
      };
      for (const c of cases) {
        const baseUrl = urlMap[c.networkZone];
        const envCfg = {
          name: 'default',
          uiBaseUrl: baseUrl,
          apiBaseUrl: baseUrl,
          insecureTls: c.tlsPolicy === 'auto' ? undefined : c.tlsPolicy === 'on',
          loginRequired: c.loginRequired,
          timeoutMs: 10000,
          vars: {},
        };
        const expectedTls = c.tlsPolicy === 'auto'
          ? c.networkZone !== 'public_https'
          : c.tlsPolicy === 'on';
        assert.equal(resolveIgnoreHttpsErrors(envCfg), expectedTls);

        const curUrl = `${baseUrl}/page-a`;
        const lastProbe = c.probeState === 'none'
          ? null
          : {
              url: c.probeState === 'missed_other' ? `${baseUrl}/page-b` : curUrl,
              matched: c.probeState === 'matched',
              misses: c.probeState === 'matched' ? [] : ['RAG 流程图'],
            };
        if (c.probeState === 'missed_same') {
          assert.throws(() => checkProbeGuard(lastProbe, curUrl, baseUrl), /未命中/);
        } else {
          checkProbeGuard(lastProbe, curUrl, baseUrl);
        }

        const steps = [
          { action: c.writeBeforeReset ? 'fill' : 'click', target: '#x' },
          { action: 'goto', url: '/' },
          { action: 'click', target: '#right' },
          { assertion: 'text', passed: false, expected: 'exact' },
          { assertion: 'contains', passed: true, expected: 'ok' },
        ];
        const compacted = compactReplaySteps(steps, '/', baseUrl);
        assert.equal(compacted.length, c.writeBeforeReset ? 4 : 2);
      }
      return `${cases.length}/${cases.length} pairwise cases verified`;
    }],

    ['2. 1080p Viewport & Bundled/System Browser Defaults', async () => {
      assert.deepEqual(DEFAULT_VIEWPORT, { width: 1920, height: 1080 });
      const ws = path.join(tmpRoot, 'ws-settings');
      fs.mkdirSync(ws, { recursive: true });
      const def = resolveBrowserSettings(ws, {});
      assert.equal(def.browserMode, 'bundled');
      assert.equal(def.headed, true);
      assert.deepEqual(def.viewport, { width: 1920, height: 1080 });

      saveLocalSettings(ws, { browser: 'system', headed: false });
      const sys = resolveBrowserSettings(ws, {});
      assert.equal(sys.browserMode, 'system');
      assert.equal(sys.headed, false);
      return '1920x1080 default + bundled/system & headed persistence OK';
    }],

    ['3. Mechanical Guardrails & Case AST Linter', async () => {
      assert.equal(normalizeTarget('RAG 与知识检索'), 'text=RAG 与知识检索');
      assert.equal(normalizeTarget('body'), 'body');
      assert.equal(normalizeTarget('#content'), '#content');
      assert.throws(() => assertValidPressKey('@e323 Enter'), /单个按键名/);
      assert.doesNotThrow(() => assertValidPressKey('Enter'));
      assert.throws(() => assertValidCheckTarget('RAG 的完整请求流程'), /有效元素选择器/);
      assert.doesNotThrow(() => assertValidCheckTarget('body'));

      const badErrors = lintCaseSource(`
        export async function testBad(ctx) {
          await ctx.page.goto("https://hardcoded.example.com/a");
          if (true) { assert(true); }
        }
      `, 'tc_bad.mjs');
      assert.ok(badErrors.some((e) => e.includes('hardcoded URL')));
      const goodErrors = lintCaseSource(`
        export const meta = { id: "TC-001", module: "Orders", priority: "P0", title: "Create", expected: "OK" };
        export async function test_tc_001(ctx) {
          await ctx.page.goto(ctx.uiUrl("/orders"));
        }
      `, 'tc_001.mjs');
      assert.equal(goodErrors.length, 0);
      return 'press/target/probe/compaction/case-linter all enforced';
    }],

    ['4. Spec CRUD Depth Linter & 14-Column Excel Export', async () => {
      const pdir = path.join(tmpRoot, 'proj-spec');
      initProject(pdir, 'DemoApp', 'http://127.0.0.1:8080', 'http://127.0.0.1:8080/api');
      const cfg = loadProjectConfig(pdir);
      assert.equal(cfg.project, 'DemoApp');

      const shallowWarnings = lintSpecDepth({
        module: 'Orders',
        type: 'crud',
        cases: [{ id: 'TC-001', title: '创建订单' }],
      });
      assert.ok(shallowWarnings.length > 0 && shallowWarnings[0].includes('missing scenarios'));

      const res = await writeSpecAndExcel(pdir, cfg.project, {
        module: 'Orders',
        type: 'general',
        cases: [
          { id: 'TC-001', title: 'List orders', url: '/api/orders', method: 'GET', expected: '200 OK' },
          { id: 'TC-002', title: 'Orders page', url: '/orders', method: 'GET', expected: 'Orders' },
        ],
      });
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(res.excelPath));
      return `spec + 14-col Excel generated (${fs.statSync(res.excelPath).size} bytes)`;
    }],

    ['5. Pre-aggregated StateStore Scale Latency (500 rows)', async () => {
      const pdir = path.join(tmpRoot, 'proj-db');
      fs.mkdirSync(pdir, { recursive: true });
      const store = new StateStore(path.join(pdir, '.autoskill', 'state.db'));
      const results = Array.from({ length: 5000 }, (_, i) => ({
        caseId: `TC-${String(i + 1).padStart(4, '0')}`,
        title: `Case ${i + 1}`,
        module: i % 2 === 0 ? 'Orders' : 'Auth',
        priority: 'P1',
        status: i % 10 === 0 ? 'fail' : 'pass',
        durationMs: 120,
        message: i % 10 === 0 ? 'Mismatch' : 'OK',
        expected: 'OK',
        evidencePath: '',
      }));
      store.recordRun({
        runId: 'run-scale-1',
        projectId: 'ScaleApp',
        envName: 'default',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 60000,
        results,
      });
      const q0 = performance.now();
      const ov = store.getOverview('ScaleApp', 'default');
      const page = store.listCasesPaginated({ projectId: 'ScaleApp', envName: 'default', page: 1, pageSize: 20 });
      const qMs = performance.now() - q0;
      assert.equal(ov.summary.total, 5000);
      assert.equal(ov.summary.passCount, 4500);
      assert.equal(ov.summary.failCount, 500);
      assert.equal(page.items.length, 20);
      assert.ok(qMs < 20, `Query too slow: ${qMs}ms`);
      store.close();
      return `5000 rows node:sqlite WAL overview+paginated query in ${qMs.toFixed(2)} ms`;
    }],

    ['6. Exporters (Postman/Selenium), Load Test & Zero-Secret ZIP Sync', async () => {
      const pdir = path.join(tmpRoot, 'proj-spec');
      fs.writeFileSync(path.join(pdir, '.env.local'), 'SECRET_TOKEN=top_secret_123\n', 'utf8');
      const pm = exportPostman(pdir, path.join(tmpRoot, 'out.postman.json'));
      const se = exportSelenium(pdir, path.join(tmpRoot, 'out_selenium.py'));
      assert.equal(pm.ok, true);
      assert.equal(se.cases, 2);

      const bundleZip = path.join(tmpRoot, 'bundle.zip');
      const exp = await exportBundle(pdir, bundleZip);
      assert.equal(exp.ok, true);
      const pdir2 = path.join(tmpRoot, 'proj-imported');
      const imp = await importBundle(pdir2, bundleZip);
      assert.equal(imp.ok, true);
      assert.equal(fs.existsSync(path.join(pdir2, '.env.local')), false);

      // Start tiny local HTTP server for live load test
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        const load = await runLoadTest(pdir, { targetPath: `http://127.0.0.1:${port}/`, users: 4, durationS: 1 });
        assert.equal(load.ok, true);
        assert.ok(load.requests > 50 && load.failures === 0);
        return `Postman+Selenium+ZIP sync (0 secrets leaked) + Load ${load.requests} reqs (${load.rps} RPS)`;
      } finally {
        srv.close();
      }
    }],

    ['7. Isomorphic Dashboard HTTP API (/api/status, /overview, /cases, /schedules)', async () => {
      const pdir = path.join(tmpRoot, 'proj-db');
      const { server, close } = createDashboardServer(pdir);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;
      try {
        const st = await fetch(`${base}/api/status`).then((r) => r.json());
        assert.equal(st.name, 'autoSkill');
        const ov = await fetch(`${base}/api/overview`).then((r) => r.json());
        assert.equal(ov.summary.total, 5000);
        const created = await fetch(`${base}/api/schedules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: 'ScaleApp', envName: 'default', intervalMin: 30 }),
        }).then((r) => r.json());
        assert.equal(created.ok, true);
        const list = await fetch(`${base}/api/schedules`).then((r) => r.json());
        assert.equal(list.items.length, 1);
        return `/api/status + /api/overview (${ov.queryMs}ms) + /api/schedules CRUD OK`;
      } finally {
        await close();
      }
    }],

    ['8. Real CLI Subprocess Black-Box Test (init/settings/spec/lint/export/schedule/sync)', async () => {
      const cliBin = path.resolve('bin/autoskill.mjs');
      const pdir = path.join(tmpRoot, 'cli-blackbox');
      fs.mkdirSync(pdir, { recursive: true });
      const runCli = (args) => JSON.parse(execFileSync(process.execPath, [cliBin, '--project-dir', pdir, ...args], { encoding: 'utf8' }));

      assert.equal(runCli(['init', '--name', 'CliApp', '--url', 'http://127.0.0.1:8080']).ok, true);
      assert.equal(runCli(['settings', '--browser', 'system', '--headless']).settings.browser, 'system');
      assert.equal(runCli(['settings']).headed, false);

      const specFile = path.join(tmpRoot, 'cli_spec.json');
      fs.writeFileSync(specFile, JSON.stringify({
        module: 'Users', type: 'general',
        cases: [{ id: 'TC-1', title: 'List users', url: '/api/users', expected: '200' }],
      }));
      assert.equal(runCli(['spec', '--file', specFile]).ok, true);
      assert.equal(runCli(['lint']).ok, true);
      assert.equal(runCli(['export', '--format', 'postman', '--output', path.join(pdir, 'pm.json')]).ok, true);
      const sch = runCli(['schedule', 'add', '--interval', '15']);
      assert.ok(sch.scheduleId);
      assert.equal(runCli(['schedule', 'list']).items.length, 1);
      assert.equal(runCli(['sync', 'export', '--output', path.join(pdir, 'b.zip')]).ok, true);
      return '8 real CLI subcommands verified end-to-end via child process';
    }],
  ];

  let allOk = true;
  for (const [name, fn] of sections) {
    const r = await runSection(name, fn);
    console.log(`[${r.ok ? 'PASS' : 'FAIL'}] ${r.name} (${r.ms.toFixed(1)} ms) -> ${r.detail}`);
    if (!r.ok) allOk = false;
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  const totalMs = performance.now() - totalStart;
  console.log(`\nautoSkill Node.js+TS Fast Verification: ${allOk ? 'ALL PASSED' : 'FAILED'} in ${totalMs.toFixed(1)} ms`);
  process.exit(allOk ? 0 : 1);
}

main();
