import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeStabilityWindow, scoreTarget } from '../benchmarks/research-climb/score.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = process.env.AUTOSKILL_BLOOD_BIN || '';

function runCli(args, dataDir, extraEnv = {}) {
  try {
    const stdout = execFileSync(BIN, args, {
      encoding: 'utf8',
      env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || '').trim(),
    };
  }
}

function walkPy(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkPy(full));
    else if (ent.isFile() && ent.name.endsWith('.py')) out.push(full);
  }
  return out;
}

test('zero Python runtime files exist inside autoSkill/', () => {
  const pyFiles = walkPy(path.join(ROOT, 'autoSkill'));
  assert.deepEqual(pyFiles, [], `autoSkill/ must ship zero .py files, found: ${pyFiles.join(', ')}`);
});

test('Guard 1 & 2: unlocked trie-plan preserves non-trie_plan v4 cases; missing project / 0-comparison replay fails closed', (t) => {
  if (!BIN || !fs.existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-reg-guard12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Missing project MUST fail closed on replay --mode trie --gate canary and report --seal
  const missingReplay = runCli(['replay', 'no_such_proj', '--mode', 'trie', '--gate', 'canary'], dir);
  assert.equal(missingReplay.status, 42, `expected exit 42 for missing project replay, got ${missingReplay.status}: ${missingReplay.stdout}`);
  assert.equal(JSON.parse(missingReplay.stdout).error, 'project_not_found');

  const missingSeal = runCli(['report', 'no_such_proj', '--seal'], dir);
  assert.equal(missingSeal.status, 44, `expected exit 44 for missing project seal, got ${missingSeal.status}: ${missingSeal.stdout}`);

  // Create real project, lock /locked, insert an autopilot v4 case (different source_kind)
  assert.equal(runCli(['project', 'add', 'p1', 'Demo', 'http://127.0.0.1:18888'], dir).status, 0);
  assert.equal(runCli(['locator-lock', 'p1', '/locked', 'submit_btn', '#submit', 'css'], dir).status, 0);
  assert.equal(runCli(['trie-autopilot', 'p1', 'manual_keep'], dir).status, 0);

  // Plan on locked route succeeds and preserves manual_keep
  const okPlan = runCli(['trie-plan', 'p1', '--routes', '/locked'], dir);
  assert.equal(okPlan.status, 0, `expected exit 0 on locked route plan: ${okPlan.stdout}`);

  // Re-planning on an unlocked route MUST fail with exit 42 AND must NOT wipe manual_keep or /locked trie_plan
  const badPlan = runCli(['trie-plan', 'p1', '--routes', '/unlocked'], dir);
  assert.equal(badPlan.status, 42, `expected exit 42 on unlocked route plan, got ${badPlan.status}: ${badPlan.stdout}`);
  assert.equal(JSON.parse(badPlan.stdout).error, 'unlocked_route');

  const db = new DatabaseSync(path.join(dir, 'autoskill.db'), { open: true, readOnly: true });
  const v4Rows = db.prepare('SELECT case_id, source_kind FROM autoskill_cases_v4 WHERE project_id = ? ORDER BY case_id').all('p1');
  db.close();
  assert.ok(v4Rows.some((r) => r.case_id === 'manual_keep' && r.source_kind === 'autopilot'), 'autopilot v4 case must survive unlocked trie-plan');
  assert.ok(v4Rows.some((r) => r.source_kind === 'trie_plan'), 'prior locked trie_plan case must survive rejected unlocked plan');

  // Replaying project with v4 cases but 0 finalized recordings (0 verified comparisons) MUST NOT report 100% / exit 0
  const zeroCmp = runCli(['replay', 'p1', '--mode', 'trie', '--gate', 'canary'], dir);
  assert.equal(zeroCmp.status, 45, `expected exit 45 when canary_checked=0, got ${zeroCmp.status}: ${zeroCmp.stdout}`);
  const zeroJson = JSON.parse(zeroCmp.stdout);
  assert.equal(zeroJson.ok, false);
  assert.equal(zeroJson.canary_checked, 0);
  assert.equal(zeroJson.verdict_equivalence_pct, 0);
});

test('Guard 3: native Blood Playwright & Selenium export preserves wait_hidden, assert_url, query params, env vars, and valid syntax', (t) => {
  if (!BIN || !fs.existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-reg-guard3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(runCli(['project', 'add', 'shop', 'Shop', 'http://127.0.0.1:18888'], dir).status, 0);
  assert.equal(runCli(['record', 'start', 'rec1', 'shop', 'item_flow', 'Switch query product'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'goto', 'http://127.0.0.1:18888/product?id=1#tab'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'fill', 'label', 'Secret', '${ENV:SHOP_SECRET}'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'wait_hidden', 'label', 'Secret'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'goto', 'http://127.0.0.1:18888/product?id=2#tab'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'assert_text', 'css', 'iframe#detail >> #name', 'Widget Two'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec1', 'assert_url', '?id=2'], dir).status, 0);
  assert.equal(runCli(['record', 'finish', 'rec1'], dir).status, 0);

  // Check generated_script stored in DB: wait_hidden does NOT clear input; assert_url actually checks URL
  const db = new DatabaseSync(path.join(dir, 'autoskill.db'), { open: true, readOnly: true });
  const scrRow = db.prepare('SELECT generated_script FROM autoskill_recording_scripts WHERE recording_id = ?').get('rec1');
  db.close();
  assert.ok(scrRow && !scrRow.generated_script.includes('el.value = ""'), 'wait_hidden must never clear input value');
  assert.ok(scrRow.generated_script.includes('assert_url:'), 'exported agent-browser script must actually assert URL');
  assert.ok(scrRow.generated_script.includes('?id=2'), 'exported script must keep ?id=2 assertion');

  // Export all 4 combinations natively via Blood CLI and syntax-check JS outputs
  const pwJsPath = path.join(dir, 'case.pw.mjs');
  const selJsPath = path.join(dir, 'case.sel.mjs');
  const pwPyPath = path.join(dir, 'case.pw.py');
  const selPyPath = path.join(dir, 'case.sel.py');

  assert.equal(runCli(['case', 'export', 'shop', 'item_flow', 'playwright', '--lang', 'js', '--out', pwJsPath], dir).status, 0);
  assert.equal(runCli(['case', 'export', 'shop', 'item_flow', 'selenium', '--lang', 'js', '--out', selJsPath], dir).status, 0);
  assert.equal(runCli(['case', 'export', 'shop', 'item_flow', 'playwright', '--lang', 'py', '--out', pwPyPath], dir).status, 0);
  assert.equal(runCli(['case', 'export', 'shop', 'item_flow', 'selenium', '--lang', 'py', '--out', selPyPath], dir).status, 0);

  execFileSync(process.execPath, ['--check', pwJsPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', selJsPath], { stdio: 'pipe' });
  try {
    execFileSync('python3', ['-m', 'py_compile', pwPyPath, selPyPath], { stdio: 'pipe' });
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const pwJs = fs.readFileSync(pwJsPath, 'utf8');
  const selPy = fs.readFileSync(selPyPath, 'utf8');
  assert.ok(pwJs.includes('product?id=1#tab') && pwJs.includes('product?id=2#tab'));
  assert.ok(pwJs.includes("state: 'hidden'") && pwJs.includes('assertUrlMatch'));
  assert.ok(pwJs.includes('expandVars(') && pwJs.includes('${ENV:SHOP_SECRET}'));
  assert.ok(selPy.includes('invisibility_of_element_located') && selPy.includes('assert_url_match'));
  assert.ok(selPy.includes('in_frames(driver, ["iframe#detail"])'));
});

test('Guard 4: research-climb score prevents old-recording credit, cross-project collision, and duplicate run_id stability', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-reg-guard4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'autoskill.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE autoskill_cases (project_id TEXT, id TEXT, title TEXT, kind TEXT);
    CREATE TABLE autoskill_recordings (id TEXT, project_id TEXT, case_id TEXT, status TEXT, step_count INTEGER, updated_at_ms INTEGER);
    CREATE TABLE autoskill_recording_steps (recording_id TEXT, step_index INTEGER, label TEXT, action TEXT, by_kind TEXT, target TEXT, value TEXT);
    CREATE TABLE autoskill_runs (id TEXT, project_id TEXT, case_id TEXT, recording_id TEXT, status TEXT, reason TEXT, completed_steps INTEGER, created_at_ms INTEGER);
  `);

  const insertSteps = (recId, n) => {
    const ins = db.prepare('INSERT INTO autoskill_recording_steps VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(recId, 0, '', 'goto', '', '', `http://127.0.0.1/${recId}`);
    for (let i = 1; i < n - 1; i++) ins.run(recId, i, '', 'click', 'css', `#btn-${i}`, '');
    ins.run(recId, n - 1, '', 'assert_visible', 'css', '#done', '');
  };

  // Case A in proj_a: old recording passed, NEW finalized recording never replayed -> MUST NOT score!
  db.prepare('INSERT INTO autoskill_cases VALUES (?, ?, ?, ?)').run('proj_a', 'shared_id', 'Case A', 'ui');
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_old', 'proj_a', 'shared_id', 'finalized', 6, 1000);
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_new', 'proj_a', 'shared_id', 'finalized', 8, 2000);
  insertSteps('rec_old', 6);
  insertSteps('rec_new', 8);
  db.prepare('INSERT INTO autoskill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run_old', 'proj_a', 'shared_id', 'rec_old', 'passed', '', 6, 1500);

  // Case B in proj_b: SAME case_id ('shared_id'), finalized and passed -> ONLY proj_b should pass, never cross-credit proj_a!
  db.prepare('INSERT INTO autoskill_cases VALUES (?, ?, ?, ?)').run('proj_b', 'shared_id', 'Case B', 'ui');
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_b', 'proj_b', 'shared_id', 'finalized', 7, 3000);
  insertSteps('rec_b', 7);
  db.prepare('INSERT INTO autoskill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run_b', 'proj_b', 'shared_id', 'rec_b', 'passed', '', 7, 3500);
  db.close();

  const scoreAll = scoreTarget({
    targetId: 'grocy',
    beforeOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    afterOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    dataDir: dir,
    reportsDir: path.join(dir, 'no_reports'),
    projectId: null,
  });
  assert.equal(scoreAll.cases_verified_passing, 1, 'only proj_b::shared_id with matching recording_id should pass (not stale rec_old or cross-project)');

  const scoreA = scoreTarget({
    targetId: 'grocy',
    beforeOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    afterOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    dataDir: dir,
    reportsDir: path.join(dir, 'no_reports'),
    projectId: 'proj_a',
  });
  assert.equal(scoreA.cases_verified_passing, 0, 'stale run from rec_old must NOT credit unrun rec_new');

  // Duplicate run_id committed 3 times MUST NOT pass 3-run stability gate
  const dupRun = { run_id: 'same-run', total_asi: 1200, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 15 };
  const winDup = computeStabilityWindow([dupRun, dupRun, dupRun], 3);
  assert.equal(winDup.stable, false);
  assert.equal(winDup.reason, 'duplicate_run_ids_in_window');

  // Distinct 3 runs with low variance pass stability gate
  const winOk = computeStabilityWindow([
    { run_id: 'r1', total_asi: 1200, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 15 },
    { run_id: 'r2', total_asi: 1180, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 16 },
    { run_id: 'r3', total_asi: 1220, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 17 },
  ], 3);
  assert.equal(winOk.stable, true);
});

test('Guard 5: strict trie args, partial replan, canary infra-error mismatch, and dialog export', (t) => {
  if (!BIN || !fs.existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-reg-guard5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(runCli(['project', 'add', 'p5', 'Guard5', 'http://127.0.0.1:18888'], dir).status, 0);

  // Strict arg parsing rejects unknown flags & flag-like IDs with exit 2
  assert.equal(runCli(['trie-autopilot', 'p5', '--max-routes', '3'], dir).status, 2);
  assert.equal(runCli(['trie-autopilot', 'p5', 'c1', '--priority', 'high'], dir).status, 2);
  assert.equal(runCli(['locator-lock', 'p5', '/a', 'btn', '#a', 'css', '--bogus'], dir).status, 2);

  // Partial replan preserves sibling locked routes
  assert.equal(runCli(['locator-lock', 'p5', '/a', 'btn', '#a', 'css'], dir).status, 0);
  assert.equal(runCli(['locator-lock', 'p5', '/b', 'btn', '#b', 'css'], dir).status, 0);
  assert.equal(runCli(['trie-plan', 'p5', '--routes', '/a,/b'], dir).status, 0);
  const partial = runCli(['trie-plan', 'p5', '--routes', '/b'], dir);
  assert.equal(partial.status, 0, `partial replan failed: ${partial.stdout}`);
  assert.equal(JSON.parse(partial.stdout).total_v4_cases, 2);

  // Record a case with dialog step, bind to /a, and mark v4 verdict='failed' to test canary infra-error fail-closed
  assert.equal(runCli(['record', 'start', 'rec5', 'p5', 'dlg_case', 'Dialog flow'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec5', 'goto', 'http://127.0.0.1:18888/a'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec5', 'dialog', 'accept', 'hello'], dir).status, 0);
  assert.equal(runCli(['record', 'step', 'rec5', 'click', 'css', '#a'], dir).status, 0);
  assert.equal(runCli(['record', 'finish', 'rec5'], dir).status, 0);
  assert.equal(runCli(['trie-autopilot', 'p5', 'dlg_case', '--route', '/a'], dir).status, 0);

  // Verify exported Playwright & Selenium scripts arm dialog handling properly
  const pwJsPath = path.join(dir, 'dlg.pw.mjs');
  const selJsPath = path.join(dir, 'dlg.sel.mjs');
  const selPyPath = path.join(dir, 'dlg.sel.py');
  assert.equal(runCli(['case', 'export', 'p5', 'dlg_case', 'playwright', '--lang', 'js', '--out', pwJsPath], dir).status, 0);
  assert.equal(runCli(['case', 'export', 'p5', 'dlg_case', 'selenium', '--lang', 'js', '--out', selJsPath], dir).status, 0);
  assert.equal(runCli(['case', 'export', 'p5', 'dlg_case', 'selenium', '--lang', 'py', '--out', selPyPath], dir).status, 0);
  execFileSync(process.execPath, ['--check', pwJsPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', selJsPath], { stdio: 'pipe' });
  assert.ok(fs.readFileSync(pwJsPath, 'utf8').includes("page.once('dialog'"));
  assert.ok(fs.readFileSync(selJsPath, 'utf8').includes('dialog_armed'));
  assert.ok(fs.readFileSync(selPyPath, 'utf8').includes('dialog_armed'));

  // Seed recorded v4 verdict = 'failed', then run canary with broken browser binary:
  // infra error MUST count as mismatch (exit 45), NEVER false-match 'failed' as 100%!
  const db = new DatabaseSync(path.join(dir, 'autoskill.db'));
  db.prepare("UPDATE autoskill_cases_v4 SET status = 'completed', verdict = 'failed' WHERE project_id = 'p5' AND case_id = 'dlg_case'").run();
  db.close();
  const brokenCanary = runCli(
    ['replay', 'p5', '--mode', 'trie', '--gate', 'canary'],
    dir,
    { AUTOSKILL_BROWSER_CLI_BIN: '/nonexistent/agent-browser-missing', PATH: '/usr/bin:/bin' },
  );
  assert.equal(brokenCanary.status, 45, `broken browser canary must exit 45, got ${brokenCanary.status}: ${brokenCanary.stdout}`);
  const cj = JSON.parse(brokenCanary.stdout);
  assert.equal(cj.ok, false);
  assert.equal(cj.verdict_equivalence_pct, 0);
  assert.ok(Array.isArray(cj.mismatches) && cj.mismatches.length >= 1, `expected mismatch entry: ${brokenCanary.stdout}`);
});
