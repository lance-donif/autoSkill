import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as candidatePublication from '../../skills/autoskill/app/autoskill/candidate-publication.mts';
import { buildStructuredEvidence } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as executionRequests from '../../skills/autoskill/app/autoskill/execution-requests.mts';
import { upsertAccount } from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as reporting from '../../skills/autoskill/app/autoskill/reporting.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import * as jobs from '../../skills/autoskill/app/autoskill/server/jobs.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';
import { loadWorkbook } from '../../skills/autoskill/app/autoskill/xlsx.mts';
import { startHttpServer } from '../support/http-harness.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

type HttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface FlakyCounters {
  uiHits: number;
  firstFailHits: number;
  obsHits: number;
}

interface EvolutionState {
  createdSkus: Set<string>;
  totalMutateCalls: number;
}

interface SessionRecoveryState {
  tokenSeq: number;
  validSessions: Set<string>;
  expireNextVisit: boolean;
  submittedWrites: number;
}

interface EvidenceDetail {
  case_id?: string;
  worker_started_at?: number;
  actions_total?: number;
  actions_verified?: number;
  assertions_total?: number;
  assertions_passed?: number;
  repetition_index?: number;
  execution?: string;
  cold_replay?: boolean;
  evidence_complete?: boolean;
  execution_strategy?: string;
  relogin?: boolean;
  [key: string]: unknown;
}

interface StabilityReport {
  grade?: string;
  previous_grade?: string;
  passed?: number;
  failed?: number;
  total?: number;
  stability_ratio?: string;
  intermittent_failure?: boolean;
  first_failure_index?: number | null;
  history: Array<{ to?: string }>;
}

interface AdmissionView {
  repetitions: number;
  published_ids: string[];
  run_ids: string[];
  stability: Record<string, StabilityReport>;
}

interface ObserveView {
  run_ids: string[];
  cases: Record<string, StabilityReport>;
}

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

const EVIDENCE_FIELDS = [
  'case_id',
  'design_version',
  'execution',
  'actions_total',
  'actions_verified',
  'assertions_total',
  'assertions_passed',
  'cold_replay',
  'evidence_complete',
  'stability_grade',
  'repetition_index',
  'worker_started_at',
];

// Windows node:test owns stdio pipes before the suite starts.
const initialPipes = process.getActiveResourcesInfo().filter((name) => name === 'PipeWrap').length;

after(async () => {
  if (process.platform !== 'win32') return;
  const pending = () => {
    let stdio = initialPipes;
    return process.getActiveResourcesInfo().filter((name) =>
      name === 'PipeWrap' ? --stdio < 0 : ['ProcessWrap', 'TCPServerWrap', 'TCPSocketWrap'].includes(name));
  };
  const deadline = Date.now() + 5000;
  while (pending().length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(pending(), []);
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withHttpServer<T>(
  handler: HttpHandler,
  callback: (url: string, server: Server) => Promise<T>,
): Promise<T> {
  const srv = await startHttpServer(handler);
  try {
    return await callback(srv.url, srv.server);
  } finally {
    await srv.close();
  }
}

function explicitDoc(title: string, steps: string[], expected: string[], priority = 'P1') {
  return {
    description: title,
    preconditions: '测试服务已就绪',
    steps,
    expected,
    priority,
  };
}

function makeApiCase(
  id: string,
  title: string,
  method: string,
  path: string,
  assertions: Record<string, unknown>,
  options: Record<string, unknown> = {},
) {
  const priority = typeof options.priority === 'string' ? options.priority : 'P1';
  const c = builder.api_case(id, title, method, path, assertions, {
    ...options,
    test_case_document: explicitDoc(
      title,
      [`调用业务接口校验 ${title}`],
      [`业务接口返回预期结果：${title}`],
      priority,
    ),
  } as unknown as Parameters<typeof builder.api_case>[5]);
  c.extensions.oracle = { source: 'requirement' };
  return c;
}

function makeUiCase(
  id: string,
  title: string,
  automation: Record<string, unknown>,
  options: Record<string, unknown> = {},
) {
  const priority = typeof options.priority === 'string' ? options.priority : 'P1';
  const c = builder.ui_case(id, title, automation, {
    ...options,
    test_case_document: explicitDoc(
      title,
      [`在浏览器执行页面交互验证 ${title}`],
      [`页面呈现预期业务状态：${title}`],
      priority,
    ),
  } as unknown as Parameters<typeof builder.ui_case>[3]);
  c.extensions.oracle = { source: 'requirement' };
  return c;
}

function seedProject(
  root: string,
  projectId: string,
  baseUrl: string,
  cases: Array<ReturnType<typeof makeApiCase> | ReturnType<typeof makeUiCase>> = [],
) {
  projects.createProject(`稳定性测试-${projectId}`, baseUrl, '电商', projectId, root);
  if (cases.length) {
    projects.saveCases(projectId, cases as unknown as Parameters<typeof projects.saveCases>[1], {
      requirementRecords: [{ id: 'REQ-RECORDED', module: '核心业务', title: '稳定性验收', source: 'spec' }],
      root,
    });
  }
}

function assertCompleteEvidenceDetail(detail: EvidenceDetail, expectedCaseId: string) {
  assert.equal(detail.case_id, expectedCaseId);
  for (const key of EVIDENCE_FIELDS) {
    assert.equal(Object.hasOwn(detail, key), true, `missing detail.${key}`);
  }
  assert.equal(typeof detail.worker_started_at, 'number');
  assert.ok(Number.isFinite(detail.worker_started_at) && (detail.worker_started_at ?? 0) > 0);
  assert.ok(Number.isInteger(detail.actions_total) && (detail.actions_total ?? 0) >= 1);
  assert.ok(Number.isInteger(detail.assertions_total) && (detail.assertions_total ?? 0) >= 1);
  assert.ok(Number.isInteger(detail.repetition_index) && (detail.repetition_index ?? 0) >= 1);
}

function listLeakedProfileDirs(runIds: string[]) {
  const rootTmp = process.platform === 'linux' ? '/tmp' : tmpdir();
  const expectedNames = new Set(runIds.map((id) => `as-pw-${id.replace(/[^A-Za-z0-9_.-]/g, '_')}`));
  return readdirSync(rootTmp).filter((name) => expectedNames.has(name));
}

async function waitForRunStatus(
  runId: string,
  predicate: (row: Record<string, unknown>) => boolean,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.one('SELECT * FROM runs WHERE id = ?', [runId]) as Record<string, unknown> | null;
    if (row && predicate(row)) return row;
    await sleep(40);
  }
  throw new Error(`等待运行 ${runId} 状态超时`);
}

function serveFlakyUi(res: ServerResponse, counters: FlakyCounters) {
  counters.uiHits += 1;
  const outText = counters.uiHits % 3 === 0 ? 'ERR_TIMEOUT' : 'ORDER_OK';
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<button id="check" onclick="document.querySelector('#out').textContent='${outText}'">查询</button><div id="out">INIT</div>`);
}

function serveFirstFailApi(res: ServerResponse, counters: FlakyCounters) {
  counters.firstFailHits += 1;
  const code = counters.firstFailHits === 1 ? 500 : 200;
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ state: code === 200 ? 'READY' : 'BROKEN_ONCE' }));
}

function serveProbe20(res: ServerResponse, counters: FlakyCounters) {
  counters.obsHits += 1;
  const bad = counters.obsHits % 3 === 0;
  res.writeHead(bad ? 503 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: !bad, msg: bad ? 'ERR' : 'PASS_OK' }));
}

function createFlakyServerHandler(counters: FlakyCounters): HttpHandler {
  const routes: Record<string, (res: ServerResponse, counters: FlakyCounters) => void> = {
    '/flaky-ui': serveFlakyUi,
    '/first-fail-api': serveFirstFailApi,
    '/probe-20': serveProbe20,
  };
  return (req, res) => {
    const fn = routes[req.url ?? ''];
    if (fn) fn(res, counters);
    else {
      res.writeHead(404).end();
    }
  };
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
  }
  return body;
}

function createEvolutionServerHandler(state: EvolutionState): HttpHandler {
  return async (req, res) => {
    if (req.url === '/stable-ui') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<button id="load" onclick="document.querySelector(\'#badge\').textContent=\'STABLE_READY\'">加载</button><span id="badge">IDLE</span>');
      return;
    }
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"GREEN"}');
      return;
    }
    if (req.url === '/api/orders/create' && req.method === 'POST') {
      state.totalMutateCalls += 1;
      const raw = await readRequestBody(req);
      const parsed = JSON.parse(raw || '{}') as { sku?: string };
      const sku = parsed.sku || 'SKU-FIXED';
      if (state.createdSkus.has(sku)) {
        res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"DUPLICATE_DIRTY_WRITE"}');
        return;
      }
      state.createdSkus.add(sku);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"created":true,"sku":"SKU-FIXED"}');
      return;
    }
    res.writeHead(404).end();
  };
}

function readCookieSession(req: IncomingMessage, validSessions: Set<string>) {
  const cookies = req.headers.cookie || '';
  const sidMatch = /sid=([^;\s]+)/.exec(cookies);
  const sid = sidMatch ? sidMatch[1] : '';
  return { sid, authed: Boolean(sid && validSessions.has(sid)) };
}

function serveOrderForm(req: IncomingMessage, res: ServerResponse, state: SessionRecoveryState) {
  if (state.expireNextVisit) {
    state.validSessions.clear();
    state.expireNextVisit = false;
  }
  const { authed } = readCookieSession(req, state.validSessions);
  if (!authed) {
    res.writeHead(302, { location: '/login' }).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<button id="submit-order" onclick="fetch(\'/api/submit-order\',{method:\'POST\'}).then(r=>r.json()).then(d=>{document.querySelector(\'#res\').textContent=d.code})">提交订单</button><div id="res">PENDING</div>');
}

function serveDoLogin(_req: IncomingMessage, res: ServerResponse, state: SessionRecoveryState) {
  state.tokenSeq += 1;
  const sid = `SESS_${state.tokenSeq}`;
  state.validSessions.add(sid);
  res.writeHead(200, { 'set-cookie': `sid=${sid}; Path=/`, 'content-type': 'application/json' }).end('{"logged_in":true}');
}

function serveSubmitOrder(req: IncomingMessage, res: ServerResponse, state: SessionRecoveryState) {
  const { authed } = readCookieSession(req, state.validSessions);
  if (!authed) {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"session_expired"}');
    return;
  }
  state.submittedWrites += 1;
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"code":"ORDER_COMMITTED_ONCE"}');
}

function serveHomePage(req: IncomingMessage, res: ServerResponse, state: SessionRecoveryState) {
  const { authed } = readCookieSession(req, state.validSessions);
  if (!authed) res.writeHead(302, { location: '/login' }).end();
  else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<div id="welcome">WELCOME_USER</div>');
  }
}

function createSessionRecoveryHandler(state: SessionRecoveryState): HttpHandler {
  const routes: Record<string, (req: IncomingMessage, res: ServerResponse, state: SessionRecoveryState) => void> = {
    'GET /login': (_q, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<input id="user" /><button id="do-login" onclick="fetch(\'/api/do-login\',{method:\'POST\'}).then(()=>location.href=\'/home\')">登录</button>');
    },
    'POST /api/do-login': serveDoLogin,
    'GET /home': serveHomePage,
    'GET /order-form': serveOrderForm,
    'POST /api/submit-order': serveSubmitOrder,
  };
  return (req, res) => {
    const fn = routes[`${req.method ?? ''} ${req.url ?? ''}`];
    if (fn) fn(req, res, state);
    else {
      res.writeHead(404).end();
    }
  };
}

void describe('Agent 06 — 用例稳定性分级准入、增量回归真实 Worker 顺序与高并发故障恢复验收', () => {
  void test('1. 每3次失败1次与首次失败用例准确判定为 Flaky，绝不掩盖首次失败或误标为 Stable', browserTest, () => withTempWorkspace(async (root) => {
    const counters = { uiHits: 0, firstFailHits: 0, obsHits: 0 };
    await withHttpServer(createFlakyServerHandler(counters), async (baseUrl) => {
      const pid = 'flaky-detect-proj';
      seedProject(root, pid, baseUrl);

      // (A) Core (P0) UI case failing every 3rd execution (Pass, Pass, Fail -> 2/3 = 66.67% -> Flaky)
      const flakyCoreUi = makeUiCase('TC-UI-001', '核心订单查询间歇超时检测', {
        start_url: '/flaky-ui',
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#check' }] }],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#out' }], expected: 'ORDER_OK', timeout_seconds: 0.3, oracle: { source: 'explicit' } }],
      }, { priority: 'P0', tags: ['core'] });

      const stagedCore = candidatePublication.stage(pid, [flakyCoreUi as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'test_flaky_core' }, { root });
      const coreAdmission = (await candidatePublication.admitCandidate(stagedCore.id, { headed: false, root })) as unknown as AdmissionView;

      assert.equal(coreAdmission.repetitions, 3);
      assert.deepEqual(coreAdmission.published_ids, []);
      const coreReport = coreAdmission.stability['TC-UI-001'];
      assert.ok(coreReport);
      assert.equal(coreReport.grade, 'Flaky');
      assert.equal(coreReport.passed, 2);
      assert.equal(coreReport.failed, 1);
      assert.equal(coreReport.total, 3);
      assert.equal(coreReport.stability_ratio, '2/3 = 66.67%');
      assert.equal(coreReport.intermittent_failure, true);
      assert.equal(coreReport.first_failure_index, 3);

      // (B) First-run failure followed by 2 passes (Fail, Pass, Pass -> Flaky, first_failure_index = 1)
      const firstFailApi = makeApiCase('TC-API-001', '首次失败禁止被重试掩盖', 'GET', '/first-fail-api', {
        status: 200,
        body_contains: ['READY'],
      }, { priority: 'P0', tags: ['core'] });
      firstFailApi.extensions.execution = { api_only: true };

      const stagedFirstFail = candidatePublication.stage(pid, [firstFailApi as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'test_first_fail' }, { root });
      const firstFailAdmission = (await candidatePublication.admitCandidate(stagedFirstFail.id, { apiOnly: true, root })) as unknown as AdmissionView;
      assert.deepEqual(firstFailAdmission.published_ids, []);
      const ffReport = firstFailAdmission.stability['TC-API-001'];
      assert.ok(ffReport);
      assert.equal(ffReport.grade, 'Flaky');
      assert.equal(ffReport.first_failure_index, 1);
      assert.equal(ffReport.passed, 2);
      assert.equal(ffReport.failed, 1);

      // (C) 20-run stability observation on every-3rd-failure API case -> 14/20 = 70% -> immediately downgraded to Flaky
      const obsPid = 'flaky-20-proj';
      const obsCase = makeApiCase('TC-API-020', '20次观察识别每3次失败1次', 'GET', '/probe-20', {
        status: 200,
        body_contains: ['PASS_OK'],
      });
      obsCase.extensions.execution = { api_only: true };
      seedProject(root, obsPid, baseUrl, [obsCase]);

      const obs = (await candidatePublication.observeCaseStability(obsPid, ['TC-API-020'], { repetitions: 20, root })) as unknown as ObserveView;
      const rep = obs.cases['TC-API-020'];
      assert.ok(rep);
      assert.equal(rep.total, 20);
      assert.equal(rep.passed, 14);
      assert.equal(rep.failed, 6);
      assert.equal(rep.stability_ratio, '14/20 = 70%');
      assert.equal(rep.grade, 'Flaky');
      assert.equal(rep.intermittent_failure, true);
      assert.equal(rep.first_failure_index, 3);
    });
  }));

  void test('2. 完整演进 Draft → Recorded → Verified → Stable（含 5次CI准入、20次连续观察0泄漏）及写用例脏数据防护', browserTest, () => withTempWorkspace(async (root) => {
    const state: EvolutionState = { createdSkus: new Set<string>(), totalMutateCalls: 0 };

    await withHttpServer(createEvolutionServerHandler(state), async (baseUrl) => {
      const pid = 'stable-evolution-proj';
      seedProject(root, pid, baseUrl);

      // Step 1: Draft registration & illegal direct jump check
      const draftState = candidatePublication.registerDraftCase(pid, 'TC-UI-100', { root });
      assert.equal(draftState.grade, 'Draft');
      assert.equal(candidatePublication.canTransitionStability('Draft', 'Verified'), false);
      assert.throws(() => candidatePublication.transitionStabilityGrade('Draft', 'Stable'), /非法/);

      // Step 2: Stage Recorded readonly UI case -> 1x cold-start admission -> Verified
      const uiReadonly = makeUiCase('TC-UI-100', '稳定商品看板只读校验', {
        start_url: '/stable-ui',
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#load' }] }],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#badge' }], expected: 'STABLE_READY', oracle: { source: 'explicit' } }],
      }, { tags: ['readonly'] });

      const stagedUi = candidatePublication.stage(pid, [uiReadonly as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'readonly_stage' }, { root });
      assert.equal(candidatePublication.getCaseStability(pid, 'TC-UI-100', { root })?.grade, 'Recorded');

      const uiAdmitted = (await candidatePublication.admitCandidate(stagedUi.id, { headed: false, root })) as unknown as AdmissionView;
      assert.equal(uiAdmitted.repetitions, 1);
      assert.deepEqual(uiAdmitted.published_ids, ['TC-UI-100']);
      assert.equal(candidatePublication.getCaseStability(pid, 'TC-UI-100', { root })?.grade, 'Verified');

      const firstUiRunId = uiAdmitted.run_ids[0] ?? '';
      const uiDetailRow = db.one('SELECT detail FROM results WHERE run_id = ? AND case_id = ?', [firstUiRunId, 'TC-UI-100']);
      const uiDetail = JSON.parse(String(uiDetailRow?.detail ?? '{}')) as EvidenceDetail;
      assertCompleteEvidenceDetail(uiDetail, 'TC-UI-100');
      assert.equal(uiDetail.actions_total, 1);
      assert.equal(uiDetail.actions_verified, 1);
      assert.equal(uiDetail.assertions_total, 1);
      assert.equal(uiDetail.assertions_passed, 1);
      assert.equal(uiDetail.execution, 'passed');
      assert.equal(uiDetail.cold_replay, true);
      assert.equal(uiDetail.evidence_complete, true);

      // Step 3: CI blocking / gate case -> 5x cold-start admission -> directly Stable
      const ciGateApi = makeApiCase('TC-API-105', 'CI门禁健康检查', 'GET', '/api/health', {
        status: 200,
        body_contains: ['GREEN'],
      }, { tags: ['ci_blocking'] });
      ciGateApi.extensions.execution = { api_only: true };
      const stagedGate = candidatePublication.stage(pid, [ciGateApi as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'ci_gate_stage' }, { root });
      const gateAdmitted = (await candidatePublication.admitCandidate(stagedGate.id, { apiOnly: true, root })) as unknown as AdmissionView;
      assert.equal(gateAdmitted.repetitions, 5);
      assert.deepEqual(gateAdmitted.published_ids, ['TC-API-105']);
      assert.equal(gateAdmitted.stability['TC-API-105']?.grade, 'Stable');
      assert.equal(gateAdmitted.stability['TC-API-105']?.stability_ratio, '5/5 = 100%');

      // Step 4a: 20 consecutive API readonly runs proving Draft -> Recorded -> Verified -> Stable (20/20 = 100%)
      const apiDraftState = candidatePublication.registerDraftCase(pid, 'TC-API-100', { root });
      assert.equal(apiDraftState.grade, 'Draft');
      const apiReadonly = makeApiCase('TC-API-100', '稳定健康看板只读校验', 'GET', '/api/health', {
        status: 200,
        body_contains: ['GREEN'],
      }, { tags: ['readonly'] });
      apiReadonly.extensions.execution = { api_only: true };
      const stagedApi = candidatePublication.stage(pid, [apiReadonly as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'readonly_api_stage' }, { root });
      assert.equal(candidatePublication.getCaseStability(pid, 'TC-API-100', { root })?.grade, 'Recorded');
      const apiAdmitted = (await candidatePublication.admitCandidate(stagedApi.id, { apiOnly: true, root })) as unknown as AdmissionView;
      assert.equal(apiAdmitted.repetitions, 1);
      assert.deepEqual(apiAdmitted.published_ids, ['TC-API-100']);
      assert.equal(candidatePublication.getCaseStability(pid, 'TC-API-100', { root })?.grade, 'Verified');

      const obs20 = (await candidatePublication.observeCaseStability(pid, ['TC-API-100'], {
        repetitions: 20,
        root,
      })) as unknown as ObserveView;
      const stableRep = obs20.cases['TC-API-100'];
      assert.ok(stableRep);
      assert.equal(stableRep.previous_grade, 'Verified');
      assert.equal(stableRep.grade, 'Stable');
      assert.equal(stableRep.passed, 20);
      assert.equal(stableRep.failed, 0);
      assert.equal(stableRep.stability_ratio, '20/20 = 100%');

      const fullGrades = stableRep.history.map((h) => h.to);
      assert.deepEqual(fullGrades, ['Draft', 'Recorded', 'Verified', 'Stable']);

      // Step 4b: 3 consecutive UI cold-start runs on TC-UI-100 proving multi-run Chromium stability & 0 temp dir/handle leaks
      const obsUi3 = (await candidatePublication.observeCaseStability(pid, ['TC-UI-100'], {
        repetitions: 3,
        headed: false,
        root,
      })) as unknown as ObserveView;
      const uiStableRep = obsUi3.cases['TC-UI-100'];
      assert.ok(uiStableRep);
      assert.equal(uiStableRep.passed, 3);
      assert.equal(uiStableRep.failed, 0);
      assert.equal(uiStableRep.stability_ratio, '3/3 = 100%');
      assert.deepEqual(listLeakedProfileDirs([firstUiRunId, ...obsUi3.run_ids]), []);
      assert.equal(runner.reapChildren(), false);

      // Step 5: Side-effect write case blocks unisolated repetitions, runs 1x without reset, and runs 3x cleanly with resetHook
      const mutatingCase = makeApiCase('TC-API-MUT-1', '创建唯一商品订单写用例', 'POST', '/api/orders/create', {
        status: 200,
        body_contains: ['SKU-FIXED'],
      }, { risk: 'write', tags: ['side_effect'], json: { sku: 'SKU-FIXED' } });
      mutatingCase.extensions.execution = { api_only: true };

      const stagedMutNoReset = candidatePublication.stage(pid, [mutatingCase as unknown as Parameters<typeof candidatePublication.stage>[1][number]], {}, { kind: 'mut_no_reset' }, { root });
      await assert.rejects(
        () => candidatePublication.admitCandidate(stagedMutNoReset.id, { apiOnly: true, repetitions: 3, root }),
        /禁止重复验证产生脏数据/,
      );
      const singleMut = (await candidatePublication.admitCandidate(stagedMutNoReset.id, { apiOnly: true, root })) as unknown as AdmissionView;
      assert.equal(singleMut.repetitions, 1);
      assert.equal(state.totalMutateCalls, 1);
      assert.deepEqual(singleMut.published_ids, ['TC-API-MUT-1']);

      let resetCount = 0;
      const mutObserving = (await candidatePublication.observeCaseStability(pid, ['TC-API-MUT-1'], {
        repetitions: 3,
        isolatedResettable: true,
        resetHook: () => {
          resetCount += 1;
          state.createdSkus.clear();
        },
        root,
      })) as unknown as ObserveView;
      assert.equal(resetCount, 3);
      assert.equal(mutObserving.cases['TC-API-MUT-1']?.passed, 3);
      assert.equal(mutObserving.cases['TC-API-MUT-1']?.stability_ratio, '3/3 = 100%');
    });
  }));

  void test('3. 增量回归真实 Worker 执行顺序闭环：前置依赖 → 上次失败 → 上次受阻 → 直接受影响 → 上下游依赖 → 其他可复用', () => withTempWorkspace(async (root) => {
    const serverTimeline: string[] = [];
    await withHttpServer((req, res) => {
      serverTimeline.push(req.url ?? '');
      if (req.url === '/api/login') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"TOK_REG_1","ok":true}');
        return;
      }
      if (req.headers['x-auth'] !== 'TOK_REG_1') {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url, ok: true }));
    }, async (baseUrl) => {
      const pid = 'regression-order-proj';
      const authHeaders = { 'x-auth': '{{token}}' };

      const loginCase = makeApiCase('TC-API-000-LOGIN', '回归前置登录获取凭证', 'POST', '/api/login', {
        status: 200, body_contains: ['TOK_REG_1'],
      }, { extract: { token: '/token' } });
      const reusableCase = makeApiCase('TC-API-050-REUSE', '帮助中心其他可复用用例', 'GET', '/api/help', {
        status: 200, body_contains: ['ok'],
      }, { module: 'help', headers: authHeaders, depends_on: [loginCase.id] });
      const directCase = makeApiCase('TC-API-030-DIRECT', '结算页直接受影响用例', 'GET', '/api/checkout', {
        status: 200, body_contains: ['ok'],
      }, { module: 'checkout', headers: authHeaders, depends_on: [loginCase.id] });
      directCase.extensions.feature_id = 'ORDER.CHECKOUT';
      const depCase = makeApiCase('TC-API-040-DEP', '履约单下游依赖用例', 'GET', '/api/fulfillment', {
        status: 200, body_contains: ['ok'],
      }, { module: 'fulfillment', headers: authHeaders, depends_on: [loginCase.id, directCase.id] });
      const blockedCase = makeApiCase('TC-API-020-BLOCKED', '库存校验上次受阻用例', 'GET', '/api/inventory', {
        status: 200, body_contains: ['ok'],
      }, { module: 'inventory', headers: authHeaders, depends_on: [loginCase.id] });
      const failedCase = makeApiCase('TC-API-010-FAILED', '优惠券抵扣上次失败用例', 'GET', '/api/coupon', {
        status: 200, body_contains: ['ok'],
      }, { module: 'coupon', headers: authHeaders, depends_on: [loginCase.id] });

      for (const c of [loginCase, reusableCase, directCase, depCase, blockedCase, failedCase]) {
        c.extensions.execution = { api_only: true };
      }

      seedProject(root, pid, baseUrl, [reusableCase, depCase, directCase, blockedCase, failedCase, loginCase]);
      projects.setAuth(pid, { api_case: loginCase.id }, root);

      const seedRunId = 'run-hist-seed0001';
      db.insert('runs', {
        id: seedRunId, project_id: pid, engine: 'playwright', trigger: 'manual', status: 'Fail',
        case_ids: JSON.stringify([reusableCase.id, directCase.id, depCase.id, blockedCase.id, failedCase.id]),
        total: 5, done: 5, passed: 3, failed: 1, blocked: 1, created_at: db.now(), finished_at: db.now(),
      }, root);
      const historicalStatuses = [
        [loginCase.id, 'Pass'],
        [reusableCase.id, 'Pass'],
        [directCase.id, 'Pass'],
        [depCase.id, 'Pass'],
        [blockedCase.id, 'Blocked'],
        [failedCase.id, 'Fail'],
      ];
      for (const [cid, st] of historicalStatuses) {
        db.insert('results', {
          run_id: seedRunId, project_id: pid, case_id: cid, case_title: cid, kind: 'api', engine: 'http',
          status: st, started_at: db.now(), detail: JSON.stringify({ business_status: st }),
        }, root);
      }

      const regRun = await runner.create(pid, null, 'playwright', {
        trigger: 'regression',
        regression: { changedFeatures: ['ORDER.CHECKOUT'] },
      });

      const worker = new jobs.Worker();
      worker.start();
      try {
        const finished = await waitForRunStatus(regRun.id, (r) => db.FINISHED.includes(String(r.status ?? '')), 20_000);
        assert.equal(finished.status, 'Pass', String(finished.reason ?? ''));
      } finally {
        await worker.close();
        // A terminal DB status precedes executor exit. Windows holds the workspace until exit.
        if (process.platform === 'win32') {
          const deadline = Date.now() + 5000;
          while (process.getActiveResourcesInfo().includes('ProcessWrap') && Date.now() < deadline) {
            await sleep(40);
          }
          assert.ok(!process.getActiveResourcesInfo().includes('ProcessWrap'), 'executor still running at cleanup');
        }
      }

      const rows = db.rows('SELECT case_id, status, prerequisite, detail FROM results WHERE run_id = ? ORDER BY id ASC', [regRun.id], root);
      assert.deepEqual(rows.map((r) => r.case_id), [
        'TC-API-000-LOGIN',
        'TC-API-010-FAILED',
        'TC-API-020-BLOCKED',
        'TC-API-030-DIRECT',
        'TC-API-040-DEP',
        'TC-API-050-REUSE',
      ]);

      let prevStamp = 0;
      for (const row of rows) {
        assert.equal(row.status, 'Pass');
        const detail = JSON.parse(String(row.detail ?? '{}')) as EvidenceDetail;
        const caseId = String(row.case_id ?? '');
        assertCompleteEvidenceDetail(detail, caseId);
        assert.equal(detail.execution_strategy, 'model_free_replay');
        const stamp = Number(detail.worker_started_at ?? 0);
        assert.ok(stamp > prevStamp, `worker_started_at not strictly increasing at ${caseId}`);
        prevStamp = stamp;
      }
      assert.deepEqual(serverTimeline, [
        '/api/login',
        '/api/coupon',
        '/api/inventory',
        '/api/checkout',
        '/api/fulfillment',
        '/api/help',
      ]);
    });
  }));

  void test('4. 并发双账号重叠、独立浏览器上下文零串扰、同账号互斥与环境变量隔离', browserTest, () => withTempWorkspace(async (root) => {
    let activeParallel = 0;
    let peakParallel = 0;
    let activeBuyerA = 0;
    let peakBuyerA = 0;
    const windows: Array<{ buyer?: string; envTag?: string; incomingCookie: string; started: number; ended: number }> = [];
    const parallelWaiters: Array<() => void> = [];

    await withHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/account-ui/')) {
        res.writeHead(404).end();
        return;
      }
      const [, buyer, envTag] = url.pathname.split('/').filter(Boolean).map(String);
      const [acct, tag] = url.pathname.split('/').slice(2);
      const started = performance.now();
      activeParallel += 1;
      peakParallel = Math.max(peakParallel, activeParallel);
      if (acct === 'buyer_a') {
        activeBuyerA += 1;
        peakBuyerA = Math.max(peakBuyerA, activeBuyerA);
      }
      const incomingCookie = req.headers.cookie || '';
      const respond = () => {
        if (res.writableEnded) return;
        activeParallel -= 1;
        if (acct === 'buyer_a') activeBuyerA -= 1;
        windows.push({ buyer: acct || buyer, envTag: tag || envTag, incomingCookie, started, ended: performance.now() });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `acct_owner=${acct}; Path=/` });
        res.end(`<div id="who">${acct}:${tag}</div><div id="cookie-seen">${incomingCookie || 'CLEAN'}</div><script>localStorage.setItem('owner','${acct}');</script>`);
      };
      if (tag === 'TAG_ALPHA' || tag === 'TAG_BETA') {
        // Browser startup can skew arrival times. Only a real rendezvous may return success.
        const timer = setTimeout(() => res.writeHead(504).end('Missing concurrent buyer'), 10_000);
        timer.unref();
        parallelWaiters.push(() => {
          clearTimeout(timer);
          const release = setTimeout(respond, 50);
          release.unref();
        });
        if (parallelWaiters.length >= 2) {
          const flush = parallelWaiters.splice(0, parallelWaiters.length);
          for (const fn of flush) {
            fn();
          }
        }
      } else {
        const timer = setTimeout(respond, 300);
        timer.unref();
      }
    }, async (baseUrl) => {
      const pid = 'concurrency-accounts-proj';
      const uiCaseA = makeUiCase('TC-UI-ACC', '多账号隔离并发页面校验', {
        start_url: '/account-ui/{{buyer}}/{{run_tag}}',
        actions: [{ action: 'wait_visible', locators: [{ by: 'css', value: '#who' }] }],
        assertions: [
          { assertion: 'text', locators: [{ by: 'css', value: '#who' }], expected: '{{buyer}}:{{run_tag}}', oracle: { source: 'explicit' } },
          { assertion: 'text', locators: [{ by: 'css', value: '#cookie-seen' }], expected: 'CLEAN', oracle: { source: 'explicit' } },
        ],
      });
      uiCaseA.extensions.extract = { extracted_identity: '#who' };
      seedProject(root, pid, baseUrl, [uiCaseA]);

      upsertAccount('buyer_a', { username: 'buyer_a', variables: { buyer: 'buyer_a' } }, root);
      upsertAccount('buyer_b', { username: 'buyer_b', variables: { buyer: 'buyer_b' } }, root);
      const cfg = projects.config(pid, root);
      cfg.environments = [{
        id: 'staging', name: '预发', base_url: baseUrl,
        account_ids: ['buyer_a', 'buyer_b'], variables: { zone: 'ap' },
      }];
      projects.setConfig(pid, cfg, root);

      const runBuyerA = await runner.create(pid, ['TC-UI-ACC'], 'playwright', {
        environmentId: 'staging', accountId: 'buyer_a', inputs: { run_tag: 'TAG_ALPHA' }, headed: false,
      });
      const runBuyerB = await runner.create(pid, ['TC-UI-ACC'], 'playwright', {
        environmentId: 'staging', accountId: 'buyer_b', inputs: { run_tag: 'TAG_BETA' }, headed: false,
      });

      const [doneA, doneB] = await Promise.all([
        runner.execute(runBuyerA.id),
        runner.execute(runBuyerB.id),
      ]);
      assert.equal(doneA.status, 'Pass');
      assert.equal(doneB.status, 'Pass');
      assert.equal(peakParallel, 2, 'buyer_a and buyer_b must execute concurrently with overlapping windows');
      const winA = windows.find((w) => w.buyer === 'buyer_a');
      const winB = windows.find((w) => w.buyer === 'buyer_b');
      assert.ok(winA && winB);
      assert.ok(winA.started < winB.ended && winB.started < winA.ended, 'execution time windows must truly overlap');
      assert.equal(winA.envTag, 'TAG_ALPHA');
      assert.equal(winB.envTag, 'TAG_BETA');

      windows.length = 0;
      peakBuyerA = 0;
      const same1 = await runner.create(pid, ['TC-UI-ACC'], 'playwright', {
        environmentId: 'staging', accountId: 'buyer_a', inputs: { run_tag: 'WRITE_1' }, headed: false,
      });
      const same2 = await runner.create(pid, ['TC-UI-ACC'], 'playwright', {
        environmentId: 'staging', accountId: 'buyer_a', inputs: { run_tag: 'WRITE_2' }, headed: false,
      });
      const [s1Done, s2Done] = await Promise.all([
        runner.execute(same1.id),
        runner.execute(same2.id),
      ]);
      assert.equal(s1Done.status, 'Pass');
      assert.equal(s2Done.status, 'Pass');
      assert.equal(peakBuyerA, 1, 'same account buyer_a must never overlap');
      assert.equal(windows.length, 2);
      const w0 = windows[0];
      const w1 = windows[1];
      assert.ok(w0 && w1);
      assert.ok(w0.ended <= w1.started + 5, 'second run on buyer_a must wait until first finishes');
    });
  }));

  void test('5. 登录失效自动重登恢复（UI 跳回登录页 & 写操作不重复提交）', browserTest, () => withTempWorkspace(async (root) => {
    const state: SessionRecoveryState = {
      tokenSeq: 0,
      validSessions: new Set<string>(),
      expireNextVisit: true,
      submittedWrites: 0,
    };

    await withHttpServer(createSessionRecoveryHandler(state), async (baseUrl) => {
      const pid = 'session-recovery-proj';
      const uiLogin = makeUiCase('TC-UI-LOGIN', '账号登录前置用例', {
        start_url: '/login',
        actions: [
          { action: 'fill', locators: [{ by: 'css', value: '#user' }], value: 'buyer_a' },
          { action: 'click', locators: [{ by: 'css', value: '#do-login' }] },
        ],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#welcome' }], expected: 'WELCOME_USER', oracle: { source: 'explicit' } }],
      });
      const uiOrderWrite = makeUiCase('TC-UI-WRITE', '会话过期后自动重登且写操作仅提交一次', {
        start_url: '/order-form',
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#submit-order' }], timeout_seconds: 1 }],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#res' }], expected: 'ORDER_COMMITTED_ONCE', timeout_seconds: 1, oracle: { source: 'explicit' } }],
      }, { depends_on: [uiLogin.id] });

      seedProject(root, pid, baseUrl, [uiLogin, uiOrderWrite]);
      const cfg = projects.config(pid, root);
      cfg.timeout_seconds = 2;
      projects.setConfig(pid, cfg, root);
      projects.setAuth(pid, { ui_case: uiLogin.id }, root);

      const run = await runner.create(pid, [uiOrderWrite.id], 'playwright', { forceLogin: true, headed: false });
      const completed = await runner.execute(run.id);

      assert.equal(completed.status, 'Pass', String(completed.reason ?? ''));
      assert.equal(state.tokenSeq, 2, 'login must execute initially (1) and re-login once on expiry (2)');
      assert.equal(state.submittedWrites, 1, 'mutating write request must be committed strictly once');

      const writeRow = db.one('SELECT status, detail FROM results WHERE run_id = ? AND case_id = ?', [run.id, uiOrderWrite.id] as string[], root);
      assert.ok(writeRow);
      assert.equal(writeRow.status, 'Pass');
      const detail = JSON.parse(String(writeRow.detail ?? '{}')) as EvidenceDetail;
      assert.equal(detail.relogin, true);
      assertCompleteEvidenceDetail(detail, uiOrderWrite.id);
    });
  }));

  void test('6. 任务取消及时释放浏览器/临时目录/账号锁、孤儿 Worker PID (SIGKILL) 恢复与重复请求幂等', browserTest, () => withTempWorkspace(async (root) => {
    let apiExecCount = 0;
    let slowRequestNotify: (() => void) | null = null;

    await withHttpServer((req, res) => {
      if (req.url === '/slow-page') {
        slowRequestNotify?.();
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<div id="ok">DONE</div>');
          }
        }, 12_000);
        timer.unref();
        return;
      }
      if (req.url === '/fast-api') {
        apiExecCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"FAST_OK"}');
        return;
      }
      res.writeHead(404).end();
    }, async (baseUrl) => {
      const pid = 'resilience-cancel-orphan-proj';
      const slowUi = makeUiCase('TC-UI-SLOW', '慢加载可取消用例', {
        start_url: '/slow-page',
        actions: [{ action: 'wait_visible', locators: [{ by: 'css', value: '#ok' }] }],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#ok' }], expected: 'DONE', oracle: { source: 'explicit' } }],
      });
      const fastApi = makeApiCase('TC-API-FAST', '快速幂等恢复验证接口', 'GET', '/fast-api', {
        status: 200, body_contains: ['FAST_OK'],
      });
      fastApi.extensions.execution = { api_only: true };

      seedProject(root, pid, baseUrl, [slowUi, fastApi]);
      upsertAccount('buyer_a', { username: 'buyer_a', variables: { buyer: 'buyer_a' } }, root);
      const cfg = projects.config(pid, root);
      cfg.environments = [{ id: 'qa', name: 'QA', base_url: baseUrl, account_ids: ['buyer_a'] }];
      projects.setConfig(pid, cfg, root);

      // (A) Cancel running UI task while browser navigation is in flight -> aborts quickly, cleans temp profile dir, releases buyer_a lock
      const slowPageHit = new Promise<void>((resolve) => {
        slowRequestNotify = resolve;
      });
      const cancelRun = await runner.create(pid, [slowUi.id], 'playwright', {
        environmentId: 'qa', accountId: 'buyer_a', headed: false,
      });
      const execPromise = runner.execute(cancelRun.id);
      await slowPageHit;
      slowRequestNotify = null;

      const cancelStart = performance.now();
      jobs.cancel(cancelRun.id);
      const cancelledRes = await execPromise;
      const cancelElapsedMs = performance.now() - cancelStart;

      assert.equal(cancelledRes.status, 'Cancelled');
      assert.ok(cancelElapsedMs < 4000, `cancellation took too long: ${cancelElapsedMs}ms`);
      assert.equal(existsSync(runner.browserProfileTempDir(cancelRun.id)), false);

      // Immediately run on same account buyer_a to prove account lock was cleanly released
      const afterCancel = await runner.create(pid, [fastApi.id], 'playwright', {
        environmentId: 'qa', accountId: 'buyer_a', apiOnly: true,
      });
      const afterCancelDone = await runner.execute(afterCancel.id);
      assert.equal(afterCancelDone.status, 'Pass');

      // (B) Orphan worker PID (SIGKILL) recovery: spawn real worker process, SIGKILL it, verify follow-up queue recovers
      const doomedRun = await runner.create(pid, [slowUi.id], 'playwright', {
        environmentId: 'qa', accountId: 'buyer_a', headed: false,
      });
      await jobs.startQueued();
      const runningDoomed = await waitForRunStatus(
        doomedRun.id,
        (r) => r.status === 'Running' && typeof r.pid === 'number' && r.pid !== process.pid,
      );
      process.kill(Number(runningDoomed.pid), 'SIGKILL');
      await sleep(120);

      const queuedFollowUp = await runner.create(pid, [fastApi.id], 'playwright', {
        environmentId: 'qa', accountId: 'buyer_a', apiOnly: true,
      });
      await jobs.startQueued();

      const recoveredDoomed = db.one('SELECT status, pid, claim_token FROM runs WHERE id = ?', [doomedRun.id], root);
      assert.ok(recoveredDoomed);
      assert.equal(recoveredDoomed.status, 'Blocked');
      assert.equal(recoveredDoomed.pid, null);
      assert.equal(recoveredDoomed.claim_token, '');
      assert.equal(existsSync(runner.browserProfileTempDir(doomedRun.id)), false);

      const finishedFollowUp = await waitForRunStatus(queuedFollowUp.id, (r) => db.FINISHED.includes(String(r.status ?? '')), 15_000);
      assert.equal(finishedFollowUp.status, 'Pass');

      // (C) Concurrent duplicate execution-requests idempotency: 6 concurrent requests -> 1 run_id, 1 execution
      const beforeApiHits = apiExecCount;
      const reqPayload = {
        family: 'replay',
        project_id: pid,
        case_ids: [fastApi.id],
        environment_id: 'qa',
        account_id: 'buyer_a',
      };
      const submissions = await Promise.all(
        Array.from({ length: 6 }, () => executionRequests.start('ci-gate', 'idem-req-2026-001', reqPayload, {
          jobs: { ensureWorker: () => ({ status: 'running', pid: process.pid, reason: '' }) },
          root,
        } as unknown as Parameters<typeof executionRequests.start>[3])),
      );
      const uniqueRunIds = new Set(submissions.map((s) => s.run_id));
      assert.equal(uniqueRunIds.size, 1);
      const [onlyRunId] = [...uniqueRunIds];
      assert.ok(onlyRunId);
      const runRows = db.rows('SELECT id FROM runs WHERE id = ?', [String(onlyRunId)], root);
      assert.equal(runRows.length, 1);

      const idemFinished = await runner.execute(String(onlyRunId));
      assert.equal(idemFinished.status, 'Pass');
      assert.equal(apiExecCount - beforeApiHits, 1, 'idempotent request must trigger replay strictly once');
    });
  }));

  void test('7. Agent 06 ↔ Agent 05 证据链闭环核查：UI / 多规则 API / 前置登录 / Fail / Blocked 贯通 coverage 与 14列 Excel', browserTest, () => withTempWorkspace(async (root) => {
    const closureRoutes: Record<string, (res: ServerResponse) => void> = {
      '/api/auth': (res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"EV_TOK","role":"vip"}'); },
      '/api/order-detail': (res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-trace-ok': 'VERIFIED_TRACE' });
        res.end(JSON.stringify({ code: 0, amount: 188, currency: 'CNY', note: 'PAID_CONFIRMED' }));
      },
      '/ui-checkout': (res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<button id="pay" onclick="document.querySelector(\'#msg\').textContent=\'PAY_DONE\'">支付</button><div id="msg">WAIT</div>');
      },
      '/api/fail-biz': (res) => { res.writeHead(500, { 'content-type': 'application/json' }).end('{"code":500,"msg":"BIZ_ERROR"}'); },
    };
    await withHttpServer((req, res) => {
      const fn = closureRoutes[req.url ?? ''];
      if (fn) fn(res);
      else {
        res.writeHead(404).end();
      }
    }, async (baseUrl) => {
      const pid = 'evidence-closure-proj';
      const apiLogin = makeApiCase('TC-API-AUTH', '前置鉴权接口登录', 'POST', '/api/auth', {
        status: 200,
        json_equals: { '/role': 'vip' },
      }, { module: '账户鉴权', extract: { token: '/token' } });

      const apiMulti = makeApiCase('TC-API-MULTI', '多规则订单详情契约核验', 'GET', '/api/order-detail', {
        status: 200,
        header_contains: { 'x-trace-ok': 'VERIFIED_TRACE' },
        body_contains: ['PAID_CONFIRMED', 'CNY'],
        json_equals: { '/code': 0, '/amount': 188 },
      }, { module: '订单中心', headers: { authorization: 'Bearer {{token}}' }, depends_on: [apiLogin.id] });

      const uiCold = makeUiCase('TC-UI-PAY', '收银台冷启动支付确认', {
        start_url: '/ui-checkout',
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#pay' }] }],
        assertions: [{ assertion: 'text', locators: [{ by: 'css', value: '#msg' }], expected: 'PAY_DONE', oracle: { source: 'explicit' } }],
      }, { module: '收银台' });

      const apiFail = makeApiCase('TC-API-FAIL', '异常结算业务失败核验', 'GET', '/api/fail-biz', {
        status: 200,
        body_contains: ['SUCCESS_ONLY'],
      }, { module: '订单中心' });

      const apiBlocked = makeApiCase('TC-API-BLK', '缺失运行时变量受阻核验', 'GET', '/api/order-detail?tenant={{missing_tenant}}', {
        status: 200,
      }, { module: '订单中心' });

      for (const c of [apiLogin, apiMulti, apiFail, apiBlocked]) {
        c.extensions.execution = { api_only: true };
      }
      seedProject(root, pid, baseUrl, [apiLogin, apiMulti, uiCold, apiFail, apiBlocked]);
      projects.setAuth(pid, { api_case: apiLogin.id }, root);

      const run = await runner.create(pid, [apiMulti.id, uiCold.id, apiFail.id, apiBlocked.id], 'playwright', {
        mixed: true,
        headed: false,
      });
      const finished = await runner.execute(run.id);
      assert.equal(finished.status, 'Fail');

      const byCase = new Map<string, Record<string, unknown> & { detail: EvidenceDetail }>(
        db.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id ASC', [run.id], root)
          .map((r) => [String(r.case_id ?? ''), { ...r, detail: JSON.parse(String(r.detail ?? '{}')) as EvidenceDetail }]),
      );

      // 1) Prerequisite login case recorded with prerequisite=1 & boolean cold_replay=true
      const prereqRow = byCase.get(apiLogin.id);
      assert.ok(prereqRow);
      assert.equal(prereqRow.prerequisite, 1);
      assert.equal(prereqRow.detail.cold_replay, true);
      assert.equal(prereqRow.detail.assertions_total, 2);
      assert.equal(prereqRow.detail.assertions_passed, 2);

      // 2) Multi-rule API case: 1 status + 1 header + 2 body_contains + 2 json_equals = 6 assertions!
      const apiRow = byCase.get(apiMulti.id);
      assert.ok(apiRow);
      assert.equal(apiRow.detail.actions_total, 1);
      assert.equal(apiRow.detail.actions_verified, 1);
      assert.equal(apiRow.detail.assertions_total, 6);
      assert.equal(apiRow.detail.assertions_passed, 6);
      assert.equal(apiRow.detail.cold_replay, true);
      assert.equal(apiRow.detail.evidence_complete, true);
      const apiEval = buildStructuredEvidence(apiMulti, apiRow);
      assert.equal(apiEval.assertion_verified, true);
      assert.equal(apiEval.structured.cold_replay, true);
      assert.equal(apiEval.structured.evidence_complete, true);
      assert.equal(apiEval.structured.assertions_total, 6);
      assert.equal(apiEval.structured.assertions_passed, 6);

      // 3) Cold-start UI case: assertion_verified=true, cold_replay=true, evidence_complete=true
      const uiRow = byCase.get(uiCold.id);
      assert.ok(uiRow);
      const uiEval = buildStructuredEvidence(uiCold, uiRow);
      assert.equal(uiEval.assertion_verified, true);
      assert.equal(uiEval.structured.cold_replay, true);
      assert.equal(uiEval.structured.evidence_complete, true);

      // 4) Export strictly dual-sheet 14-column Excel (概览 + 功能测试用例) via Agent 05 reporting.writeTask
      const runRow = db.one('SELECT * FROM runs WHERE id = ?', [run.id], root);
      assert.ok(runRow);
      const snapshot = taskReportData.runSnapshot(runRow as unknown as Parameters<typeof taskReportData.runSnapshot>[0], { root });
      const xlsxPath = join(root, 'closure-verify.xlsx');
      reporting.writeTask(snapshot, xlsxPath);
      const wb = loadWorkbook(xlsxPath);
      try {
        assert.deepEqual(wb.sheetnames, ['概览', '功能测试用例']);
        assert.equal(wb.active?.title, '概览');
        const mainSheet = wb.getSheet('功能测试用例');
        const conclusions = new Map<string, string>();
        for (let rowNum = 2; rowNum <= mainSheet.max_row; rowNum += 1) {
          const displayId = String(mainSheet.cell(rowNum, 1).value ?? '').trim();
          if (!displayId) continue;
          const commentText = String(mainSheet.cell(rowNum, 1).comment?.text ?? '');
          const remarksText = String(mainSheet.cell(rowNum, 13).value ?? '');
          const orig = /原始用例标识：([^\r\n]+)/.exec(commentText)?.[1]?.trim()
            ?? /原始标识：([^；;\r\n]+)/.exec(remarksText)?.[1]?.trim();
          if (orig) conclusions.set(orig, String(mainSheet.cell(rowNum, 10).value ?? ''));
        }
        assert.equal(conclusions.get('TC-API-MULTI'), '通过');
        assert.equal(conclusions.get('TC-UI-PAY'), '通过');
        assert.equal(conclusions.get('TC-API-FAIL'), '失败');
        assert.equal(conclusions.get('TC-API-BLK'), '受阻');

        const failRow = byCase.get(apiFail.id);
        assert.ok(failRow);
        const failEval = buildStructuredEvidence(apiFail, failRow);
        assert.equal(failEval.structured.execution, 'failed');
        assert.equal(failEval.structured.evidence_complete, false);

        const blkRow = byCase.get(apiBlocked.id);
        assert.ok(blkRow);
        const blkEval = buildStructuredEvidence(apiBlocked, blkRow);
        assert.equal(blkEval.structured.execution, 'blocked');
        assert.equal(blkEval.structured.evidence_complete, false);
      } finally {
        wb.close();
      }
    });
  }));
});
