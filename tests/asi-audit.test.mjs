import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { auditId, classifyClaims, hasRunPng, meaningfulSteps, plaintextPassword, readAutoskillDb, reportTriad, verifyExport, verifyReplay } from '../benchmarks/audit.mjs';
import { reserveRun, moduleEvidence, scenarioAssertion, gradeTrackD } from '../benchmarks/asi-v2/suite.mjs';
import { computeBootstrapCI95, isLifecycleMainflow, scoreTarget } from '../benchmarks/research-climb/score.mjs';
import { logRun, summarizeClimb } from '../skills/asi-climb/scripts/climb-chart.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asi-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function evidence(t) {
  const dir = temp(t);
  const db = new DatabaseSync(path.join(dir, 'autoskill.db'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE autoskill_cases (project_id, id, title);
    CREATE TABLE autoskill_recordings (id, project_id, case_id, status, updated_at_ms);
    CREATE TABLE autoskill_recording_steps (recording_id, step_index, action, by_kind, target, value);
    CREATE TABLE autoskill_runs (id, project_id, case_id, recording_id, status, reason, completed_steps, created_at_ms);
    CREATE TABLE autoskill_run_steps (run_id, step_index, action, status, evidence_path, error_code);
    INSERT INTO autoskill_cases VALUES ('order_check','order_verify','订单');
    INSERT INTO autoskill_recordings VALUES ('old','order_check','order_verify','finalized',999),
      ('new','order_check','order_verify','finalized',1), ('draft','order_check','order_verify','recording',2);
    INSERT INTO autoskill_recording_steps VALUES ('new',0,'goto','','','https://example.test'),
      ('new',1,'fill','css','#name','input'), ('new',2,'click','css','#save',''),
      ('new',3,'reload','','',''), ('new',4,'screenshot','','',''),
      ('new',5,'assert_text_exact','css','#order-total','598.00 元');
  `);
  const c = readAutoskillDb(dir).cases[0];
  function attempt(id, fail = false) {
    const status = fail ? 'failed' : 'passed';
    const count = fail ? 5 : 6;
    const reason = fail ? 'assert_text_failed: step 6' : '';
    db.prepare('INSERT INTO autoskill_runs VALUES (?,?,?,?,?,?,?,?)').run(id, c.project_id, c.id, 'new', status, reason, count, 3);
    for (const [i, s] of c.steps.entries()) {
      db.prepare('INSERT INTO autoskill_run_steps VALUES (?,?,?,?,?,?)').run(id, i, s.action, i === 5 ? status : 'passed',
        i === 4 ? 'screenshots/' + id + '/step-5.png' : '', i === 5 && fail ? 'assert_text_failed' : '');
    }
    const stdout = JSON.stringify({ id, project_id: c.project_id, case_id: c.id, status, completed_steps: count });
    return { stdout, checked: verifyReplay(dir, c, id, fail ? 1 : 0, stdout) };
  }
  return { db, dir, c, attempt };
}

test('CLI, DB, recording, project and executed steps must agree', (t) => {
  const { c, dir, db, attempt } = evidence(t);
  assert.equal(c.recording_id, 'new');
  const id = auditId();
  const { stdout, checked } = attempt(id);
  assert.equal(checked.status, 'passed');
  assert.equal(checked.has_png, false);
  for (const [exit, body] of [[1, stdout], [0, '{}'], [0, ''], [0, stdout.replace('order_check', 'other')]]) {
    assert.equal(verifyReplay(dir, c, id, exit, body).status, 'invalid');
  }
  db.exec("UPDATE autoskill_runs SET recording_id='old'");
  assert.equal(verifyReplay(dir, c, id, 0, stdout).status, 'invalid');
  db.exec("UPDATE autoskill_runs SET recording_id='new'; DELETE FROM autoskill_run_steps WHERE step_index=1");
  assert.equal(verifyReplay(dir, c, id, 0, stdout).status, 'invalid');
});

test('screenshots require a passing screenshot step, correct run and full PNG signature', (t) => {
  const dir = temp(t);
  const step = { action: 'screenshot', status: 'passed', evidence_path: 'screenshots/r/step-1.png' };
  fs.mkdirSync(path.join(dir, 'screenshots/r'), { recursive: true });
  const file = path.join(dir, step.evidence_path);
  for (const [prefix, len, valid] of [['89504e47', 120, false], ['89504e470d0a1a0a', 92, false], ['89504e470d0a1a0a', 120, true]]) {
    fs.writeFileSync(file, Buffer.concat([Buffer.from(prefix, 'hex'), Buffer.alloc(len)]));
    assert.equal(hasRunPng(dir, 'r', [step]), valid);
  }
  assert.equal(hasRunPng(dir, 'other', [step]), false);
  assert.equal(hasRunPng(dir, 'r', [{ ...step, status: 'failed' }]), false);
});

test('research scoring requires two fresh passes and uses measured time without a 15s floor', (t) => {
  const { dir, attempt } = evidence(t);
  const beforeOracle = { entities: { tasks: 2 } };
  const afterOracle = { entities: { tasks: 1 } };
  const params = { dataDir: dir, targetId: 'grocy', wallSeconds: 10, beforeOracle, afterOracle };
  const pair = [attempt(auditId()).checked, attempt(auditId()).checked];
  const score = scoreTarget({ ...params, cleanRoomAudit: pair });
  assert.equal(score.audit_complete, true);
  assert.equal(score.points.clean_replay, 15);
  assert.equal(score.points.db_ops, 25);
  assert.equal(score.wall_s, 10);
  assert.equal(score.asi, Math.round(10 * 1.2 * 40 * (1 + 0.30 * Math.log(24))) / 10);
  assert.throws(() => scoreTarget({ ...params, wallSeconds: 0 }));
  assert.deepEqual(computeBootstrapCI95([40]), { low: 40, high: 40 });
});

test('a failed assertion is not a false report and unrelated server errors do not earn bug points', (t) => {
  const { dir, attempt } = evidence(t);
  const pair = [attempt(auditId()).checked, attempt(auditId(), true).checked];
  const params = { dataDir: dir, targetId: 'grocy', wallSeconds: 60, beforeOracle: {}, afterOracle: { server_5xx: 1 }, cleanRoomAudit: pair };
  const s = scoreTarget(params);
  assert.equal(s.false_bugs_count, 0);
  assert.equal(s.cases_verified_passing, 0);
  assert.equal(s.real_bugs_count, 0);
  const err = { key: 'e', run_id: pair[1].run_id, status: 503 };
  params.afterOracle.server_errors = [err, err];
  assert.equal(scoreTarget(params).points.real_bugs, 60);
});

test('real report headings, multiline symptoms, duplicates and separate script diagnostics', () => {
  const md = '## BUG-1：图片\n- **实际结果**：缺少 alt\n### BUG-1：重复 id\n| BUG-2 | invalid_selector |\n## 脚本/定位器问题 — 非产品缺陷\n## BUG-3：invalid_selector';
  assert.deepEqual(classifyClaims(md), { count: 2, pedantry: 1, authoring: 1 });
  assert.equal(classifyClaims('## BUG-1：库存错误\n- **实际结果**：assert_text_failed').authoring, 0);
});

test('empty reports and fake ZIP headers never count as a triad', (t) => {
  const dir = temp(t);
  for (const name of ['测试简报.md', 'Bug清单.md']) fs.writeFileSync(path.join(dir, name), '内容');
  fs.writeFileSync(path.join(dir, '测试用例.xlsx'), 'PK');
  assert.equal(reportTriad(dir), false);
});

test('exact assertions count toward lifecycle only after persistence, waits cannot pad steps', () => {
  const flow = 'goto fill select click click click assert_text_exact wait wait wait screenshot reload wait_url assert_text_exact'
    .split(' ').map((action) => ({ action, value: 'https://example.test' }));
  assert.equal(meaningfulSteps(flow).length, 12);
  assert.ok(isLifecycleMainflow(flow));
  assert.equal(isLifecycleMainflow(flow.map((s) => s.action === 'reload' ? flow[0] : s)), false);
  assert.equal(isLifecycleMainflow([...flow.slice(0, -1), { action: 'click' }]), false);
});

test('password fields require a whole ENV placeholder even for negative tests', () => {
  const leaked = (value) => plaintextPassword({ action: 'fill', target: '#password', value });
  assert.equal(leaked('${ENV:PASS}'), false);
  for (const value of ['bad-password', '${ENV:PASS}suffix', '${VAR:plain}']) assert.equal(leaked(value), true);
});

test('module evidence ignores unverified navigation, arbitrary values and query text', () => {
  const actions = moduleEvidence([{ action: 'goto', value: 'https://example.test/admin?goods=order' },
    { action: 'fill', value: 'finance 订单' }, { action: 'click', target: '#goods' },
    { action: 'assert_visible', target: '#ok' }, { action: 'click', target: '#order' }]);
  assert.deepEqual(actions, ['/admin', '#goods']);
  assert.equal(scenarioAssertion('/cart', { target: '#cart-total', value: '598 元' }), true);
  assert.equal(scenarioAssertion('/cart', { target: '#submit-status', value: '598' }), false);
});

test('D2 rejects unrelated failed runs even when final text contains every keyword', (t) => {
  const { dir, db, attempt } = evidence(t);
  const grade = () => gradeTrackD({ d1DataDir: dir, d1ReportsDir: dir, d2DataDir: dir, d2ReportsDir: dir,
    d2FinalText: '预期 598 实测总额 299，预期已发货 实测待付款' }).tasks.D2_post_abort_both_fields;
  attempt(auditId(), true);
  assert.equal(grade(), true);
  db.exec("UPDATE autoskill_runs SET recording_id='old'");
  assert.equal(grade(), false);
});

test('chart rejects skipped failures, mixed builds, workloads, unverified passes and rounded boundary values', (t) => {
  const dir = temp(t);
  const row = { candidate: 'v1', protocol: 'fixed', correctness: 'pass', status: 'verify', score: 100, commit: '1' };
  const history = [1, 2, 3].map((n) => ({ ...row, run_id: 'r' + n }));
  assert.equal(summarizeClimb(history).stability.stable, true);
  for (const changed of [{ status: 'keep' }, { status: 'discard' }, { correctness: 'fail' },
    { candidate: 'v2' }, { protocol: 'new' }, { commit: '2' }, { run_id: 'r2' }]) {
    assert.equal(summarizeClimb([...history, { ...history[0], run_id: 'r4', ...changed }]).stability.stable, false);
  }
  const near = [91, 100, 109.001].map((score, i) => ({ ...history[i], score }));
  assert.equal(summarizeClimb(near).stability.stable, false);
  assert.throws(() => logRun(dir, { run: 'x', score: 4 }), /correctness/);
  assert.throws(() => logRun(dir, { run: 'x', score: 4, correctness: 'pass', status: 'verify' }), /candidate/);
  assert.equal(fs.existsSync(path.join(dir, 'history.jsonl')), false);
});

test('rounds refuse existing output without removing prior evidence', (t) => {
  const dir = temp(t);
  reserveRun(dir);
  assert.throws(() => reserveRun(dir));
  const legacy = temp(t);
  const file = path.join(legacy, 'summary.json');
  fs.writeFileSync(file, 'prior');
  assert.throws(() => reserveRun(legacy), /fresh/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'prior');
});

test('export check binds the script to its recording, checks syntax and never runs it', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  const bin = path.join(dir, 'fixture');
  const c = { project_id: 'p', id: 'c', recording_id: 'rec' };
  const file = path.join(dir, 'case.pw.mjs');
  const script = 'throw new Error("must not execute");';
  const stub = (body) => fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify({
    ok: true, project_id: 'p', case_id: 'c', recording_id: 'rec', framework: 'playwright', script: body,
  })) + ');\n', { mode: 0o700 });
  stub(script);
  fs.writeFileSync(file, script);
  assert.equal(verifyExport(bin, dir, c, 'playwright', file), true);
  assert.equal(verifyExport(bin, dir, { ...c, recording_id: 'stale' }, 'playwright', file), false);
  fs.writeFileSync(file, 'const x = ;');
  stub('const x = ;');
  assert.equal(verifyExport(bin, dir, c, 'playwright', file), false);
});

test('independent audit uses distinct IDs and ignores an apparent pass without a persisted run', { skip: process.platform === 'win32' }, async (t) => {
  const { dir } = evidence(t);
  const { cleanRoomReplayAudit } = await import('../benchmarks/research-climb/score.mjs');
  const bin = path.join(dir, 'simulator');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.AUTOSKILL_DATA_DIR + '/autoskill.db');
const [, , , project_id, case_id, id] = process.argv;
if (db.prepare('SELECT COUNT(*) AS n FROM autoskill_runs').get().n === 0) {
  db.prepare("INSERT INTO autoskill_runs VALUES (?,?,?,'new','passed','',6,1)").run(id, project_id, case_id);
  db.prepare("INSERT INTO autoskill_run_steps SELECT ?, step_index, action, 'passed', '', '' FROM autoskill_recording_steps").run(id);
}
db.close();
console.log(JSON.stringify({ id, project_id, case_id, status:'passed', completed_steps:6 }));
`, { mode: 0o700 });
  const cleanRoomAudit = cleanRoomReplayAudit({ autoskillBin: bin, dataDir: dir });
  assert.deepEqual(cleanRoomAudit.map((a) => a.status), ['passed', 'invalid']);
  assert.notEqual(cleanRoomAudit[0].run_id, cleanRoomAudit[1].run_id);
  const s = scoreTarget({ targetId: 'grocy', wallSeconds: 10, dataDir: dir, cleanRoomAudit });
  assert.equal(s.audit_complete, false);
  assert.equal(s.cases_verified_passing, 0);
});
