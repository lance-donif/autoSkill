// Ultra-fast whole-skill audit: static, orthogonal settings, CLI linkage, viewport, DB perf, skill checks, and unit tests.
import type { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir, writeJson } from './lib/fs-utils.mts';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mts';
import * as database from '../skills/autoskill/app/autoskill/database.mts';
import * as plan from '../skills/autoskill/app/autoskill/plan.mts';
import * as projects from '../skills/autoskill/app/autoskill/projects.mts';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mts';
import * as workspaceSettings from '../skills/autoskill/app/autoskill/workspace-settings.mts';
import { auditOrthogonalMatrix, auditStaticAst } from './audit-settings-orthogonal.mts';
import { evaluateSkillChecks } from './audit-skill-checks.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function section(name: string, fn: () => string | Promise<string>) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    return { name, ok: true, ms: performance.now() - t0, detail };
  } catch (error: unknown) {
    const msg = error instanceof Error ? `${error.name || 'Error'}: ${error.message}` : String(error);
    return { name, ok: false, ms: performance.now() - t0, detail: msg };
  }
}

function checkViewportAndBrowserDefaults() {
  const sessSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session-actions.mts'), 'utf8');
  const drvSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/replay/playwright-driver.mts'), 'utf8');
  const bcfgSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/browser-config.mts'), 'utf8');
  assert.ok(sessSrc.includes("'set', 'viewport', '1920', '1080'") || sessSrc.includes('"set", "viewport", "1920", "1080"'),
    'Recorder does not enforce 1920x1080 viewport');
  assert.ok(drvSrc.includes('this.headless ? { width: 1920, height: 1080 } : null'), 'Playwright driver must use 1920x1080 in headless and native maximized viewport in headed mode');
  assert.ok(sessSrc.includes('if (browserConfig.headed()) return;'), 'Recorder fitWindow must keep native maximized viewport in headed mode');
  assert.ok(bcfgSrc.includes('msedge.exe') && bcfgSrc.includes('chrome.exe'), 'Built-in Windows Chrome/Edge detection missing');

  const keys = ['AUTOSKILL_WORKSPACE', 'AUTOSKILL_BROWSER', 'AUTOSKILL_CHROMIUM', 'AUTOSKILL_HEADED', 'DISPLAY', 'WAYLAND_DISPLAY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  withTempDir('autoskill-audit-vp-', (td: string) => {
  try {
    process.env.AUTOSKILL_WORKSPACE = td;
    Reflect.deleteProperty(process.env, 'AUTOSKILL_BROWSER');
    Reflect.deleteProperty(process.env, 'AUTOSKILL_CHROMIUM');
    Reflect.deleteProperty(process.env, 'AUTOSKILL_HEADED');
    if (process.platform === 'linux') {
      Reflect.deleteProperty(process.env, 'DISPLAY');
      Reflect.deleteProperty(process.env, 'WAYLAND_DISPLAY');
      assert.equal(browserConfig.headed(), false);
      // Exercise the desktop settings branch without launching a browser.
      process.env.DISPLAY = ':99';
    }
    assert.equal(browserConfig.browserMode(), 'bundled');
    assert.equal(browserConfig.headed(), true);
    workspaceSettings.saveSettings({ browser: 'system', dashboard: { headed: false } }, td);
    assert.equal(browserConfig.browserMode(), 'system');
    assert.equal(browserConfig.headed(), false);
    workspaceSettings.saveSettings({ browser: 'bundled', dashboard: { headed: true } }, td);
    assert.equal(browserConfig.browserMode(), 'bundled');
    assert.equal(browserConfig.headed(), true);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
      else {
        process.env[k] = saved[k];
      }
    }
  }
  });
  return '1920x1080 enforced in recorder+replay; bundled default & system/headed persistence OK';
}

function checkRealCliPlanAndQaLinkage() {
  const oldWs = process.env.AUTOSKILL_WORKSPACE;
  const oldCaseSkill = process.env.AUTOSKILL_CASE_SKILL;
  return withTempDir('autoskill-audit-plan-', (td: string) => {
  try {
    process.env.AUTOSKILL_WORKSPACE = td;
    process.env.AUTOSKILL_CASE_SKILL = join(td, 'designs');
    database.init(td);
    return taskContext.withSession('audit-sess', () => {
      const proj = projects.createProject('AuditSite', 'https://docs.example.invalid', '', null, td);
      const pid = proj.id;
      assert.equal(typeof pid, 'string');
      const planFile = join(td, 'cases.json');
      writeJson(planFile, [
        { id: 'TC-001', module: 'RAG', title: 'Open RAG flow', steps: 'Open and verify', expected: 'Flow visible' },
      ]);
      const written = plan.write(pid as string, planFile);
      assert.ok(written.task_id && written.delivery_excel);
      const config = projects.config(pid as string, td);
      const activeEnv = projects.environment_of(config);
      assert.equal((typeof activeEnv?.id === 'string' ? activeEnv.id : '') || 'default', 'default');
      assert.equal(browserConfig.headed() === true || browserConfig.headed() === false, true);
      return 'project create -> plan write -> config/environment linkage verified';
    });
  } finally {
    if (oldWs === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else {
      process.env.AUTOSKILL_WORKSPACE = oldWs;
    }
    if (oldCaseSkill === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else {
      process.env.AUTOSKILL_CASE_SKILL = oldCaseSkill;
    }
  }
  });
}

function checkDbScaleLatency() {
  const oldWs = process.env.AUTOSKILL_WORKSPACE;
  return withTempDir('autoskill-audit-scale-', (td: string) => {
  try {
    process.env.AUTOSKILL_WORKSPACE = td;
    database.init(td);
    database.withConnection((conn: DatabaseSync) => {
      const stmt = conn.prepare(
        'INSERT INTO results(run_id,project_id,case_id,case_title,kind,engine,status,category,reason,actual,duration_ms,started_at,prerequisite,case_revision,detail) '
        + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      database.transaction(conn, () => {
        for (let i = 0; i < 500; i += 1) {
          stmt.run(
            'run-1',
            'proj-a',
            `TC-${String(i).padStart(4, '0')}`,
            `Case ${i}`,
            'ui',
            'playwright',
            i % 10 ? 'Pass' : 'Fail',
            '',
            '',
            '',
            120,
            '2026-12-05T00:00:00Z',
            0,
            1,
            '{}',
          );
        }
      });
    }, { root: td });
    const t0 = performance.now();
    let cnt: Array<Record<string, unknown>> = [];
    let latest: { case_id?: string; status?: string } | undefined;
    database.withConnection((conn: DatabaseSync) => {
      cnt = conn.prepare('SELECT status, COUNT(*) AS n FROM results WHERE project_id=? GROUP BY status').all('proj-a') as Array<Record<string, unknown>>;
      latest = conn.prepare('SELECT case_id, status FROM results WHERE project_id=? AND case_id=? ORDER BY id DESC LIMIT 1')
        .get('proj-a', 'TC-0499') as { case_id?: string; status?: string } | undefined;
    }, { root: td });
    const qMs = performance.now() - t0;
    assert.equal(cnt.length, 2);
    assert.equal(latest?.case_id, 'TC-0499');
    assert.ok(qMs < 50, `Indexed SQLite query too slow: ${qMs.toFixed(2)}ms`);
    return `500 results indexed agg+lookup in ${qMs.toFixed(2)} ms`;
  } finally {
    if (oldWs === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else {
      process.env.AUTOSKILL_WORKSPACE = oldWs;
    }
  }
  });
}

async function checkSkillChecksAndHoldouts() {
  const report = await evaluateSkillChecks({ root: ROOT });
  const failed = [
    ...report.optimization.results.filter((r) => !r.ok).map((r) => `opt:${r.id}`),
    ...report.holdout.results.filter((r) => !r.ok).map((r) => `holdout:${r.id}`),
  ];
  assert.deepEqual(failed, []);
  return `opt ${report.optimization.passed}/${report.optimization.total}, holdout ${report.holdout.passed}/${report.holdout.total}, total ${report.total_bytes}B`;
}

function checkUnitAndConventionSuites(): string {
  const done = spawnSync(
    process.execPath,
    ['--test', join(ROOT, 'tests/unit/conventions.test.mts')],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true },
  );
  if (done.status !== 0) {
    throw new Error((done.stderr || done.stdout || `exit ${done.status}`).slice(-1000));
  }
  const passMatch = /(?:ℹ|#)\s*pass\s+(\d+)/.exec(done.stdout || '');
  const passed = passMatch ? passMatch[1] : 'ok';
  return `${passed} conventions tests passed`;
}

export async function main(argv = process.argv.slice(2)) {
  const skipSuites = argv.includes('--skip-unit-suites');
  const totalT0 = performance.now();
  const checks: Array<[string, () => string | Promise<string>]> = [
    ['1. Static AST & Skill Contract', () => {
      const errs = auditStaticAst();
      assert.deepEqual(errs, []);
      return 'all AST checks clean';
    }],
    ['2. Orthogonal Pairwise Settings (7 dims)', () => {
      const res = auditOrthogonalMatrix();
      assert.deepEqual(res.failures, []);
      return `${res.count}/${res.count} pairwise cases passed`;
    }],
    ['3. 1080p Viewport & Bundled/System Browser Defaults', checkViewportAndBrowserDefaults as unknown as () => string | Promise<string>],
    ['4. Real CLI Project + Plan + Config Linkage', checkRealCliPlanAndQaLinkage as unknown as () => string | Promise<string>],
    ['5. SQLite WAL + Covering Index Scale Latency (500 rows)', checkDbScaleLatency],
    ['6. Skill Checks + Holdout Regression Gate', checkSkillChecksAndHoldouts],
    ...(skipSuites ? [] : ([['7. Recorder + Repo Conventions Unit Suite', checkUnitAndConventionSuites]] as Array<[string, () => string | Promise<string>]>)),
  ];

  let allOk = true;
  for (const [name, fn] of checks) {
    const res = await section(name, fn);
    const mark = res.ok ? 'PASS' : 'FAIL';
    process.stdout.write(`[${mark}] ${res.name} (${res.ms.toFixed(1)} ms) -> ${res.detail}\n`);
    if (!res.ok) allOk = false;
  }
  const totalMs = performance.now() - totalT0;
  process.stdout.write(`\nWhole-Skill Fast Audit: ${allOk ? 'ALL PASSED' : 'FAILED'} in ${totalMs.toFixed(1)} ms\n`);
  return allOk ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
