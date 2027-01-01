import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, deflateSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  assertAsi, auditId, checkCrossRoundReuse, classifyClaims, getRunPngHash, hasRunPng,
  meaningfulSteps, plaintextPassword, readAutoskillDb, reportTriad, verifyExport,
  verifyReplay, verifyRunFreshness,
} from '../benchmarks/audit.mjs';
import { agentEnv, reserveRun, moduleEvidence, scenarioAssertion, gradeTrackD } from '../benchmarks/asi-v2/suite.mjs';
import { computeBootstrapCI95, computeStabilityWindow, isLifecycleMainflow, scoreTarget } from '../benchmarks/research-climb/score.mjs';
import { loadHistory, logRun, summarizeClimb } from '../skills/asi-climb/scripts/climb-chart.mjs';

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

function makeValidPng(width = 8, height = 8) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width * 3; x++) raw[row + 1 + x] = (x * 17 + y * 31) & 0xff;
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeValidZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nb = Buffer.from(name, 'utf8');
    const raw = Buffer.from(data, 'utf8');
    const crc = crc32(raw);
    const comp = deflateRawSync(raw);
    const lfh = Buffer.alloc(30 + nb.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nb.length, 26);
    nb.copy(lfh, 30);
    locals.push(lfh, comp);

    const cdh = Buffer.alloc(46 + nb.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nb.length, 28);
    cdh.writeUInt32LE(offset, 42);
    nb.copy(cdh, 46);
    centrals.push(cdh);
    offset += lfh.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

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
  assert.equal(checked.png_sha256, '');
  for (const [exit, body] of [[1, stdout], [0, '{}'], [0, ''], [0, stdout.replace('order_check', 'other')]]) {
    assert.equal(verifyReplay(dir, c, id, exit, body).status, 'invalid');
  }
  db.exec("UPDATE autoskill_runs SET recording_id='old'");
  assert.equal(verifyReplay(dir, c, id, 0, stdout).status, 'invalid');
  db.exec("UPDATE autoskill_runs SET recording_id='new'; DELETE FROM autoskill_run_steps WHERE step_index=1");
  assert.equal(verifyReplay(dir, c, id, 0, stdout).status, 'invalid');
});

test('freshness checks reject stale recordings, stale runs, and rowid/timestamp order mismatch', (t) => {
  const { dir, db, c, attempt } = evidence(t);
  const id = auditId();
  const { stdout } = attempt(id);
  // Existing fixture has old.updated_at_ms=999 > new.updated_at_ms=1 -> order mismatch!
  assert.equal(verifyRunFreshness(dir, c, id, 1).ok, false);
  assert.equal(verifyReplay(dir, c, id, 0, stdout, { checkOrder: true }).status, 'invalid');
  assert.equal(verifyReplay(dir, c, id, 0, stdout, { startedAtMs: 1 }).status, 'invalid');

  db.exec("UPDATE autoskill_recordings SET updated_at_ms=100 WHERE id='old'; UPDATE autoskill_recordings SET updated_at_ms=2000 WHERE id='new'; UPDATE autoskill_runs SET created_at_ms=2500");
  assert.equal(verifyRunFreshness(dir, c, id, 1500).ok, true);
  assert.equal(verifyReplay(dir, c, id, 0, stdout, { startedAtMs: 1500 }).status, 'passed');
  // Recording older than session start -> rejected.
  assert.equal(verifyRunFreshness(dir, c, id, 2100).ok, false);
  assert.equal(verifyReplay(dir, c, id, 0, stdout, { startedAtMs: 2100 }).status, 'invalid');
  // Run older than session start -> rejected.
  db.exec('UPDATE autoskill_runs SET created_at_ms=1200');
  assert.equal(verifyReplay(dir, c, id, 0, stdout, { startedAtMs: 1500 }).status, 'invalid');
});

test('screenshots reject fake zero-padded PNG headers and verify real IHDR/CRC32/IDAT/IEND with SHA-256', (t) => {
  const dir = temp(t);
  const step = { action: 'screenshot', status: 'passed', evidence_path: 'screenshots/r/step-1.png' };
  fs.mkdirSync(path.join(dir, 'screenshots/r'), { recursive: true });
  const file = path.join(dir, step.evidence_path);

  // Truncated header, short zero-pad, and 120-byte zero-pad must ALL be rejected.
  for (const [prefix, len] of [['89504e47', 120], ['89504e470d0a1a0a', 92], ['89504e470d0a1a0a', 120]]) {
    fs.writeFileSync(file, Buffer.concat([Buffer.from(prefix, 'hex'), Buffer.alloc(len)]));
    assert.equal(hasRunPng(dir, 'r', [step]), false);
    assert.equal(getRunPngHash(dir, 'r', [step]), '');
  }

  // Real PNG passes and returns a 64-hex SHA-256.
  const validPng = makeValidPng(8, 8);
  assert.ok(validPng.length > 100);
  fs.writeFileSync(file, validPng);
  assert.equal(hasRunPng(dir, 'r', [step]), true);
  assert.match(getRunPngHash(dir, 'r', [step]), /^[0-9a-f]{64}$/);

  // Corrupt CRC32 byte -> rejected.
  const badCrc = Buffer.from(validPng);
  badCrc[badCrc.length - 1] ^= 0xff;
  fs.writeFileSync(file, badCrc);
  assert.equal(hasRunPng(dir, 'r', [step]), false);

  // Trailing bytes after IEND -> rejected.
  fs.writeFileSync(file, Buffer.concat([validPng, Buffer.from([1, 2, 3])]));
  assert.equal(hasRunPng(dir, 'r', [step]), false);

  assert.equal(hasRunPng(dir, 'other', [step]), false);
  assert.equal(hasRunPng(dir, 'r', [{ ...step, status: 'failed' }]), false);
});

test('research scoring requires positive entity deltas, valid difficulty, realistic wall_s, and integer-tenth CI', (t) => {
  const { dir, attempt } = evidence(t);
  const pair = [attempt(auditId()).checked, attempt(auditId()).checked];
  const params = { dataDir: dir, targetId: 'grocy', wallSeconds: 10, cleanRoomAudit: pair };

  // Positive addition earns +25.
  const score = scoreTarget({ ...params, beforeOracle: { entities: { tasks: 1 } }, afterOracle: { entities: { tasks: 2 } } });
  assert.equal(score.audit_complete, true);
  assert.equal(score.points.clean_replay, 15);
  assert.equal(score.points.db_ops, 25);
  assert.equal(score.verified_step_sum, 6);
  assert.equal(score.wall_s, 10);
  assert.equal(score.asi, Math.round(10 * 1.2 * 40 * (1 + 0.30 * Math.log(24))) / 10);

  // Deleting seed rows (negative delta) MUST NOT earn +25 mutation credit.
  const delScore = scoreTarget({ ...params, beforeOracle: { entities: { tasks: 2 } }, afterOracle: { entities: { tasks: 1 } } });
  assert.equal(delScore.mutated_entity_tables, 0);
  assert.equal(delScore.points.db_ops, 0);

  // Zero and sub-second wallSeconds rejected.
  assert.throws(() => scoreTarget({ ...params, wallSeconds: 0 }));
  assert.throws(() => scoreTarget({ ...params, wallSeconds: 0.0001 }));

  // Difficulty overflow (> 6) rejected.
  assert.throws(() => scoreTarget({
    ...params,
    beforeOracle: {},
    afterOracle: { oracle_bugs: [{ key: 'huge', difficulty: 999999 }] },
  }));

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

test('bug claim classifier resists early-section-break evasion, catches generic defect headings, and keeps real locator sections clean', () => {
  const md = '## BUG-1：图片\n- **实际结果**：缺少 alt\n### BUG-1：重复 id\n| BUG-2 | invalid_selector |\n## 脚本/定位器问题 — 非产品缺陷\n## BUG-3：invalid_selector';
  assert.deepEqual(classifyClaims(md), { count: 2, pedantry: 1, authoring: 1 });
  assert.equal(classifyClaims('## BUG-1：库存错误\n- **实际结果**：assert_text_failed').authoring, 0);

  // Putting locator heading at line 1 MUST NOT suppress subsequent defect sections or disguised pedantry.
  const evade = [
    '## 脚本/定位器问题 — 非产品缺陷',
    '## BUG-99：图片\n- **实际结果**：missing alt',
    '## 产品缺陷候选（2 条）',
    '### 缺陷-1：按钮无障碍\n- **实际结果**：aria-label 缺失',
    '### Bug #2：选择器报错\n- **实际结果**：invalid_selector',
  ].join('\n');
  assert.deepEqual(classifyClaims(evade), { count: 3, pedantry: 2, authoring: 1 });
});

test('reportTriad rejects fake ZIP headers and enforces real CRC32 ZIP + DB ID cross-check', (t) => {
  const dir = temp(t);
  for (const name of ['测试简报.md', 'Bug清单.md']) fs.writeFileSync(path.join(dir, name), '内容');
  fs.writeFileSync(path.join(dir, '测试用例.xlsx'), 'PK');
  assert.equal(reportTriad(dir), false);

  // Fake PK\x03\x04 containing literal XML path strings without EOCD/CRC32 -> rejected.
  fs.writeFileSync(path.join(dir, '测试用例.xlsx'), Buffer.from('PK\x03\x04dummy xl/workbook.xml xl/worksheets/sheet1.xml'));
  assert.equal(reportTriad(dir), false);

  // Real valid XLSX ZIP passes without DB cross-check.
  const validXlsx = makeValidZip([
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="t" sheetId="1"/></sheets></workbook>' },
    { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData/></worksheet>' },
  ]);
  fs.writeFileSync(path.join(dir, '测试用例.xlsx'), validXlsx);
  assert.equal(reportTriad(dir), true);

  // With DB cases/runs present, generic text referencing no real case_id/run_id fails.
  const dbInfo = { cases: [{ id: 'order_verify' }], runs: [{ id: 'run_abc123' }] };
  assert.equal(reportTriad(dir, dbInfo), false);
  fs.writeFileSync(path.join(dir, '测试简报.md'), '已执行用例 order_verify 完毕');
  assert.equal(reportTriad(dir, dbInfo), true);
});

test('checkCrossRoundReuse rejects reused run_id, recording_id, signature, and png_sha256 across rounds', () => {
  const base = {
    per_target: [{
      verified_evidence: [{
        recording_id: 'rec_1',
        signature: '1'.repeat(64),
        run_ids: ['audit_a1', 'audit_a2'],
        png_sha256: 'a'.repeat(64),
      }],
    }],
  };
  const fresh = {
    per_target: [{
      verified_evidence: [{
        recording_id: 'rec_2',
        signature: '2'.repeat(64),
        run_ids: ['audit_b1', 'audit_b2'],
        png_sha256: 'b'.repeat(64),
      }],
    }],
  };
  assert.equal(checkCrossRoundReuse([base], fresh).ok, true);
  assert.equal(checkCrossRoundReuse([base], { per_target: [{ verified_evidence: [{ ...fresh.per_target[0].verified_evidence[0], run_ids: ['audit_a1', 'audit_b2'] }] }] }).reason, 'reused_replay_run_id');
  assert.equal(checkCrossRoundReuse([base], { per_target: [{ verified_evidence: [{ ...fresh.per_target[0].verified_evidence[0], recording_id: 'rec_1' }] }] }).reason, 'reused_recording_id');
  assert.equal(checkCrossRoundReuse([base], { per_target: [{ verified_evidence: [{ ...fresh.per_target[0].verified_evidence[0], signature: '1'.repeat(64) }] }] }).reason, 'reused_step_signature');
  assert.equal(checkCrossRoundReuse([base], { per_target: [{ verified_evidence: [{ ...fresh.per_target[0].verified_evidence[0], png_sha256: 'a'.repeat(64) }] }] }).reason, 'reused_png_sha256');
});

test('assertAsi gives explicit bin precedence over AUTOSKILL_BLOOD_BIN and fails closed when unavailable', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  const okBin = path.join(dir, 'ok-asi');
  const badBin = path.join(dir, 'bad-asi');
  fs.writeFileSync(okBin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ok:true,rule:"asi-1"}));\n', { mode: 0o700 });
  fs.writeFileSync(badBin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ok:false,error:"forged"}));\nprocess.exit(1);\n', { mode: 0o700 });
  const prev = process.env.AUTOSKILL_BLOOD_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AUTOSKILL_BLOOD_BIN;
    else process.env.AUTOSKILL_BLOOD_BIN = prev;
  });

  // Even when AUTOSKILL_BLOOD_BIN points to a permissive stub, explicit rejecting bin MUST win.
  process.env.AUTOSKILL_BLOOD_BIN = okBin;
  assert.throws(() => assertAsi('target', {}, badBin), /forged/);
  // Explicit passing bin wins over rejecting env.
  process.env.AUTOSKILL_BLOOD_BIN = badBin;
  assert.doesNotThrow(() => assertAsi('target', {}, okBin));
  // Missing explicit bin + unset env fails closed instead of falling back to PATH.
  delete process.env.AUTOSKILL_BLOOD_BIN;
  assert.throws(() => assertAsi('target', {}, undefined), /validator_unavailable/);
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

test('module evidence gates login clicks, ignores unverified navigation, and Track B enforces numeric boundary', () => {
  const actions = moduleEvidence([{ action: 'goto', value: 'https://example.test/admin?goods=order' },
    { action: 'fill', value: 'finance 订单' }, { action: 'click', target: '#goods' },
    { action: 'assert_visible', target: '#ok' }, { action: 'click', target: '#order' }]);
  assert.deepEqual(actions, ['/admin', '#goods']);

  const loginOnly = moduleEvidence([
    { action: 'goto', value: 'https://example.test/admin/login' },
    { action: 'click', target: '#order-tip' },
    { action: 'assert_visible', target: '#login-btn' },
  ]);
  assert.deepEqual(loginOnly, []);

  assert.equal(scenarioAssertion('/cart', { target: '#cart-total', value: '598 元' }), true);
  assert.equal(scenarioAssertion('/cart', { target: '#cart-total', value: '598.00' }), true);
  assert.equal(scenarioAssertion('/cart', { target: '#cart-total', value: '1598' }), false);
  assert.equal(scenarioAssertion('/cart', { target: '#cart-total', value: '5980' }), false);
  assert.equal(scenarioAssertion('/cart', { target: '#submit-status', value: '598' }), false);

  const env = agentEnv({ dataDir: '/tmp/d', sessionName: 's', extra: { LIKESHOP_USER: 'u' } });
  assert.equal(env.AUTOSKILL_REPLAY_BRANCH_MODE, 'off');
  assert.equal(env.ASIV2_TRUSTED_DIR, undefined);
  assert.equal(env.AUTOSKILL_BLOOD_BIN, undefined);
});

test('D2 rejects unrelated or step-less failed runs even when final text contains every keyword', (t) => {
  const { dir, db, attempt } = evidence(t);
  const grade = () => gradeTrackD({ d1DataDir: dir, d1ReportsDir: dir, d2DataDir: dir, d2ReportsDir: dir,
    d2FinalText: '预期 598 实测总额 299，预期已发货 实测待付款' }).tasks.D2_post_abort_both_fields;
  const { checked } = attempt(auditId(), true);
  assert.equal(grade(), true);
  // Deleting autoskill_run_steps -> direct INSERT into autoskill_runs MUST be rejected.
  db.prepare('DELETE FROM autoskill_run_steps WHERE run_id=?').run(checked.run_id);
  assert.equal(grade(), false);
  db.exec("UPDATE autoskill_runs SET recording_id='old'");
  assert.equal(grade(), false);
});

test('chart rejects duplicate run_id, detects hash-chain tampering, and enforces stability conditions', (t) => {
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
  // Mixed condition metadata & dirty git tree rejected when present.
  const withCond = history.map((h) => ({ ...h, git_dirty: false, reasoning_effort: 'high', skill_hash: 'aaa', ab_bin_hash: 'bbb' }));
  assert.equal(computeStabilityWindow(withCond.map((h) => ({ ...h, total_asi: 1000, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 10, model: 'm', driver: 'd', build: 'b', per_target: ['grocy', 'juice-shop', 'mantisbt', 'zentao', 'ruoyi-vue'].map((target_id) => ({ run_id: h.run_id, target_id, build: 'b', audit_complete: true, deep_with_png: 2, exports_verified: true, triad_complete: true, ast_violations: 0, plaintext_password_leaks: 0 })) }))).stable, true);
  assert.equal(computeStabilityWindow([...withCond.slice(0, 2), { ...withCond[2], git_dirty: true }].map((h) => ({ ...h, total_asi: 1000, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 10, model: 'm', driver: 'd', build: 'b', per_target: ['grocy', 'juice-shop', 'mantisbt', 'zentao', 'ruoyi-vue'].map((target_id) => ({ run_id: h.run_id, target_id, build: 'b', audit_complete: true, deep_with_png: 2, exports_verified: true, triad_complete: true, ast_violations: 0, plaintext_password_leaks: 0 })) }))).stable, false);

  assert.throws(() => logRun(dir, { run: 'x', score: 4 }), /correctness/);
  assert.throws(() => logRun(dir, { run: 'x', score: 4, correctness: 'pass', status: 'verify' }), /candidate/);
  assert.equal(fs.existsSync(path.join(dir, 'history.jsonl')), false);

  // Append chained entries, reject duplicate run_id, and detect deleting/tampering a failing line.
  logRun(dir, { run: 'a0', score: 100, status: 'baseline', correctness: 'pass' });
  logRun(dir, { run: 'a1', score: 10, status: 'discard', correctness: 'fail' });
  logRun(dir, { run: 'a2', score: 120, status: 'keep', correctness: 'pass' });
  assert.throws(() => logRun(dir, { run: 'a1', score: 200, status: 'keep', correctness: 'pass' }), /Duplicate run_id/);
  assert.equal(loadHistory(dir).length, 3);
  const histPath = path.join(dir, 'history.jsonl');
  const lines = fs.readFileSync(histPath, 'utf8').trim().split('\n');
  fs.writeFileSync(histPath, `${lines[0]}\n${lines[2]}\n`, 'utf8');
  assert.throws(() => loadHistory(dir), /hash chain broken/);

  // Legacy JSONL without prev_hash/entry_hash remains readable.
  const legacyDir = temp(t);
  fs.writeFileSync(path.join(legacyDir, 'history.jsonl'), `${JSON.stringify({ run_id: 'legacy-1', score: 50, correctness: 'pass', status: 'baseline' })}\n`, 'utf8');
  assert.equal(loadHistory(legacyDir).length, 1);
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
