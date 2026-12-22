import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { closeWarmBrowserPool } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import {
  handleDesignAppend,
  handleDesignReview,
} from '../../skills/autoskill/app/autoskill/server/coverage-routes.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type TestServer = Server & { serverPort?: number; closeAllConnections?: () => void };
type MakeAgentStudioServer = (port: number, host: string, opts: { login: boolean; bugs: string[] }) => Promise<TestServer>;
type CreateShopServer = (opts: { port: number; bugs: string; adminKey: string }) => { server: TestServer };
type MakeTicketDeskServer = (port: number, host: string, titleMax: number) => Promise<TestServer>;

const agentStudioModPath: string = '../../skills/autoskill/examples/agent-studio/server.mjs';
const shopDemoModPath: string = '../../skills/autoskill/examples/shop-demo/server.mjs';
const ticketDeskModPath: string = '../../skills/autoskill/examples/ticket-desk/server.mjs';

const { makeServer: makeAgentStudioServer } = (await import(agentStudioModPath)) as { makeServer: MakeAgentStudioServer };
const { BUG_DEFINITIONS, createShopServer } = (await import(shopDemoModPath)) as {
  BUG_DEFINITIONS: readonly string[];
  createShopServer: CreateShopServer;
};
const { makeServer: makeTicketDeskServer } = (await import(ticketDeskModPath)) as { makeServer: MakeTicketDeskServer };

const CHROMIUM_PATH = chrome();
const SKIP_REASON = !CHROMIUM_PATH || !existsSync(CHROMIUM_PATH) ? '需安装 Chromium' : false;

after(async () => {
  await closeWarmBrowserPool().catch(() => {});
});

interface ResultRow {
  case_id: string;
  status: string;
  category?: string | null;
  reason?: string | null;
  detail?: string | null;
}

interface CaseResult {
  case_id: string;
  status: string;
  category: string;
  reason: string;
  detail: string;
  details: Record<string, unknown>;
  allRows: ResultRow[];
}

interface TestCaseDoc {
  module: string;
  preconditions: string;
  steps: string[];
  expected: string[];
}

interface FreezeCaseInput {
  id: string;
  module?: string;
  title: string;
  preconditions?: string;
  steps: string[];
  expected?: string;
}

type UiCaseRecord = ReturnType<typeof builder.ui_case>;
type ApiCaseRecord = ReturnType<typeof builder.api_case>;

function uiCase(
  id: string,
  title: string,
  automation: Record<string, unknown>,
  opts: Record<string, unknown>,
): UiCaseRecord {
  return builder.ui_case(
    id,
    title,
    automation,
    opts as unknown as Parameters<typeof builder.ui_case>[3],
  );
}

function apiCase(
  id: string,
  title: string,
  method: string,
  path: string,
  expect: Record<string, unknown>,
  opts: Record<string, unknown>,
): ApiCaseRecord {
  return builder.api_case(
    id,
    title,
    method,
    path,
    expect,
    opts as unknown as Parameters<typeof builder.api_case>[5],
  );
}

async function withIsolatedWorkspace<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'as-targets-'));
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  const prevBrowser = process.env.AUTOSKILL_BROWSER;
  const prevHeaded = process.env.AUTOSKILL_HEADED;
  process.env.AUTOSKILL_WORKSPACE = root;
  process.env.AUTOSKILL_BROWSER = 'system';
  process.env.AUTOSKILL_HEADED = '0';
  db.init(root);
  try {
    return await paths.withWorkspace(root, () => fn(root));
  } finally {
    if (prevWs === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWs;
    }
    if (prevBrowser === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_BROWSER');
    else {
      process.env.AUTOSKILL_BROWSER = prevBrowser;
    }
    if (prevHeaded === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_HEADED');
    else {
      process.env.AUTOSKILL_HEADED = prevHeaded;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  }
}

async function postJson(
  baseUrl: string,
  path: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  assert.equal(res.ok, true, `POST ${path} failed: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function doc(
  moduleName: string,
  preconditions: string,
  steps: string | string[],
  expected: string | string[],
): TestCaseDoc {
  return {
    module: moduleName,
    preconditions,
    steps: Array.isArray(steps) ? steps : [steps],
    expected: Array.isArray(expected) ? expected : [expected],
  };
}

function freezeCasesDesign(
  projectId: string,
  taskSessionId: string,
  featureName: string,
  cases: FreezeCaseInput[],
) {
  const featureId = 'F-CORE';
  const designCases = cases.map((c, index) => ({
    case_id: c.id,
    feature_id: featureId,
    scenario_id: `S-${index + 1}`,
    module: c.module || '核心业务',
    title: c.title,
    preconditions: c.preconditions,
    steps: c.steps,
    expected: [c.expected],
  }));
  handleDesignAppend(
    projectId,
    {
      idempotency_key: `freeze-${projectId}-${Date.now()}-${cases.length}`,
      features: [{ feature_id: featureId, module: '核心业务', name: featureName }],
      cases: designCases,
    },
    taskSessionId,
  );
  const review = handleDesignReview(
    projectId,
    { freeze: true, require_inventory: false },
    taskSessionId,
  );
  assert.equal(review.approved, true);
  return review;
}

async function runSingleCase(projectId: string, caseId: string, mode = 'mixed'): Promise<CaseResult> {
  const [run] = await queueFlow(projectId, [caseId], 'playwright', {
    mode,
    headed: false,
  } as unknown as Parameters<typeof queueFlow>[3]);
  assert.ok(run);
  await runner.execute(run.id);
  const rows = db.rows(
    'SELECT case_id, status, category, reason, detail FROM results WHERE run_id = ?',
    [run.id],
  ) as unknown as ResultRow[];
  const target = rows.find((row) => row.case_id === caseId);
  assert.ok(target, `Missing result row for ${caseId} in ${JSON.stringify(rows)}`);
  const detailStr = typeof target.detail === 'string' ? target.detail : '';
  const details = detailStr ? (JSON.parse(detailStr) as Record<string, unknown>) : {};
  return {
    case_id: String(target.case_id),
    status: String(target.status),
    category: String(target.category ?? ''),
    reason: String(target.reason ?? ''),
    detail: detailStr,
    details,
    allRows: rows,
  };
}

async function runBatchCases(projectId: string, caseIds: string[], mode = 'mixed'): Promise<Map<string, CaseResult>> {
  const [run] = await queueFlow(projectId, caseIds, 'playwright', {
    mode,
    headed: false,
  } as unknown as Parameters<typeof queueFlow>[3]);
  assert.ok(run);
  await runner.execute(run.id);
  const rows = db.rows(
    'SELECT case_id, status, category, reason, detail FROM results WHERE run_id = ?',
    [run.id],
  ) as unknown as ResultRow[];
  const byCaseId = new Map<string, CaseResult>();
  for (const row of rows) {
    const detailStr = typeof row.detail === 'string' ? row.detail : '';
    byCaseId.set(row.case_id, {
      case_id: String(row.case_id),
      status: String(row.status),
      category: String(row.category ?? ''),
      reason: String(row.reason ?? ''),
      detail: detailStr,
      details: detailStr ? (JSON.parse(detailStr) as Record<string, unknown>) : {},
      allRows: rows,
    });
  }
  for (const cid of caseIds) {
    assert.ok(byCaseId.has(cid), `Missing result row for ${cid} in ${JSON.stringify(rows)}`);
  }
  return byCaseId;
}

function buildTicketDeskCases(maxLen: number) {
  const uiLogin = uiCase(
    'TC-TD-UI-LOGIN',
    '工单管理员界面登录',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'login-username' }], value: 'mock_admin' },
        { action: 'fill', locators: [{ by: 'testid', value: 'login-password' }], value: 'MockAdminPass!001' },
        { action: 'click', locators: [{ by: 'testid', value: 'login-submit' }] },
      ],
      assertions: [
        { assertion: 'visible', locators: [{ by: 'testid', value: 'new-ticket' }], oracle: { source: 'explicit' } },
        {
          assertion: 'contains',
          locators: [{ by: 'testid', value: 'current-user' }],
          expected: '测试管理员',
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      module: '登录鉴权',
      risk: 'read',
      test_case_document: doc('登录鉴权', '进入工单系统登录页', '输入管理员账号密码并点击登录', '进入工单列表并显示管理员姓名'),
    },
  );

  const apiLogin = apiCase(
    'TC-TD-API-LOGIN',
    '工单管理员接口登录',
    'POST',
    '/api/login',
    { status: 200, body_contains: ['mock_admin'] },
    {
      module: '登录鉴权',
      json: { username: 'mock_admin', password: 'MockAdminPass!001' },
      test_case_document: doc('登录鉴权', '工单服务在线', '提交管理员登录凭证', '返回 200 及管理员会话'),
    },
  );

  const createHigh = uiCase(
    'TC-TD-CREATE-HIGH',
    '新建高优先级工单并校验优先级与状态持久化',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        { action: 'click', locators: [{ by: 'testid', value: 'new-ticket' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'ticket-title' }], value: '核心网关高优告警工单' },
        { action: 'select', locators: [{ by: 'testid', value: 'ticket-priority' }], value: 'high' },
        { action: 'fill', locators: [{ by: 'testid', value: 'ticket-description' }], value: '验证高优先级落库不降级' },
        {
          action: 'click',
          locators: [{ by: 'testid', value: 'ticket-save' }],
          expect: {
            kind: 'persisted',
            by: 'css',
            value: 'tr[data-testid="ticket-row"]:first-child td[data-testid="ticket-priority-value"]',
            text: '高',
            timeout_ms: 600,
          },
        },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'css', value: 'tr[data-testid="ticket-row"]:first-child td[data-testid="ticket-priority-value"]' }],
          expected: '高',
          oracle: { source: 'requirement' },
        },
      ],
    },
    {
      module: '工单管理',
      depends_on: ['TC-TD-UI-LOGIN'],
      test_case_document: doc('工单管理', '管理员已登录工单系统', '新建高优先级工单并保存刷新', '首行工单优先级保持为高'),
    },
  );

  const lifecycleCrud = uiCase(
    'TC-TD-LIFECYCLE-CRUD',
    '工单状态流转已解决与删除列表扣减校验',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        {
          action: 'click',
          locators: [{ by: 'css', value: 'tr[data-testid="ticket-row"]:first-child button[data-testid="ticket-resolve"]' }],
          expect: {
            kind: 'persisted',
            by: 'css',
            value: 'tr[data-testid="ticket-row"]:first-child span[data-testid="ticket-status"]',
            text: '已解决',
            timeout_ms: 4000,
          },
        },
        {
          action: 'click',
          locators: [{ by: 'css', value: 'tr[data-testid="ticket-row"]:first-child button[data-testid="ticket-delete"]' }],
          expect: {
            kind: 'delta',
            by: 'css',
            value: 'tr[data-testid="ticket-row"]',
            delta: -1,
            timeout_ms: 3000,
          },
        },
      ],
      assertions: [
        { assertion: 'visible', locators: [{ by: 'testid', value: 'ticket-rows' }], oracle: { source: 'explicit' } },
      ],
    },
    {
      module: '工单管理',
      depends_on: ['TC-TD-UI-LOGIN'],
      test_case_document: doc('工单管理', '列表存在待处理工单', ['点击首条工单标记已解决并刷新', '点击删除首条工单'], ['状态持久化为已解决', '工单行数减 1']),
    },
  );

  const boundMax = apiCase(
    'TC-TD-TITLE-MAX',
    `标题长度等于上限 ${maxLen} 字创建成功`,
    'POST',
    '/api/tickets',
    { status: 201, body_contains: ['open'] },
    {
      module: '边界校验',
      depends_on: ['TC-TD-API-LOGIN'],
      json: { title: '工'.repeat(maxLen), priority: 'medium', description: '上边界有效值' },
      test_case_document: doc('边界校验', '管理员已认证', `输入精确 ${maxLen} 字标题提交新建工单`, '创建成功返回 201'),
    },
  );

  const boundOver = apiCase(
    'TC-TD-TITLE-OVER',
    `标题长度超出上限 ${maxLen + 1} 字返回 422`,
    'POST',
    '/api/tickets',
    { status: 422, body_contains: ['too_long'] },
    {
      module: '边界校验',
      depends_on: ['TC-TD-API-LOGIN'],
      json: { title: '工'.repeat(maxLen + 1), priority: 'medium', description: '上边界越界值' },
      test_case_document: doc('边界校验', '管理员已认证', `输入 ${maxLen + 1} 字超长标题提交新建工单`, '服务端拦截返回 422 too_long'),
    },
  );

  const viewerLogin = apiCase(
    'TC-TD-VIEWER-LOGIN',
    '只读访客账号登录提取令牌',
    'POST',
    '/api/login',
    { status: 200, body_contains: ['viewer'] },
    {
      module: '权限控制',
      json: { username: 'mock_viewer', password: 'MockViewerPass!001' },
      extract: { viewer_token: '/token' },
      test_case_document: doc('权限控制', '只读访客账号存在', '使用只读访客账号登录', '返回 200 与访客令牌'),
    },
  );

  const viewerForbidden = apiCase(
    'TC-TD-VIEWER-403',
    '只读访客尝试新建工单被 403 拒绝',
    'POST',
    '/api/tickets',
    { status: 403, body_contains: ['FORBIDDEN'] },
    {
      module: '权限控制',
      depends_on: ['TC-TD-VIEWER-LOGIN'],
      headers: { Authorization: 'Bearer {{viewer_token}}' },
      json: { title: '越权新建工单尝试', priority: 'low', description: '校验 RBAC' },
      test_case_document: doc('权限控制', '以只读访客令牌请求', '调用新建工单写接口', '返回 403 FORBIDDEN 拒绝写操作'),
    },
  );
  viewerForbidden.extensions.flow = { api: ['TC-TD-VIEWER-LOGIN', 'TC-TD-VIEWER-403'] };

  return [uiLogin, apiLogin, createHigh, lifecycleCrud, boundMax, boundOver, viewerLogin, viewerForbidden];
}

void test(
  '靶场一 Ticket Desk: T1~T5 五轮需求演进 (80->40)、高优降级缺陷检出与会话失效自动重登',
  { skip: SKIP_REASON, timeout: 180000 },
  async () => {
    const v1Oracle = JSON.parse(
      readFileSync('skills/autoskill/examples/ticket-desk/oracles/v1.json', 'utf8'),
    );
    const v2Oracle = JSON.parse(
      readFileSync('skills/autoskill/examples/ticket-desk/oracles/v2.json', 'utf8'),
    );
    assert.equal(v1Oracle.title.max_length, 80);
    assert.equal(v2Oracle.title.max_length, 40);

    const server = await makeTicketDeskServer(0, '127.0.0.1', v1Oracle.title.max_length);
    const baseUrl = `http://127.0.0.1:${server.serverPort}`;

    try {
      await withIsolatedWorkspace(async (root) => {
        const pid = 'td-target';
        const taskSession = 'td-evolution-task';
        projects.createProject('工单系统演进验收', baseUrl, '工单系统', pid, root);
        projects.updateProject(pid, { timeout_seconds: 3 }, root);

        const v1Cases = buildTicketDeskCases(v1Oracle.title.max_length);
        const v1Freeze = freezeCasesDesign(pid, taskSession, '工单系统 V1 规格', v1Cases as unknown as Parameters<typeof freezeCasesDesign>[3]);
        assert.equal(v1Freeze.design_version, 1);

        projects.saveCases(pid, v1Cases as unknown as Parameters<typeof projects.saveCases>[1], {
          requirementRecords: [{ id: 'TD-CRUD', module: '工单管理', title: '工单 V1 规格', source: 'spec' }],
          root,
        });
        projects.setAuth(pid, { ui_case: 'TC-TD-UI-LOGIN', api_case: 'TC-TD-API-LOGIN' }, root);

        // T1: V1 正常基线（title_max=80, bug=off）全量通过
        const t1Ui = await runBatchCases(pid, ['TC-TD-CREATE-HIGH', 'TC-TD-LIFECYCLE-CRUD'], 'ui');
        assert.equal(t1Ui.get('TC-TD-CREATE-HIGH')?.status, 'Pass', t1Ui.get('TC-TD-CREATE-HIGH')?.reason);
        assert.equal(t1Ui.get('TC-TD-LIFECYCLE-CRUD')?.status, 'Pass', t1Ui.get('TC-TD-LIFECYCLE-CRUD')?.reason);
        const t1Max80 = await runSingleCase(pid, 'TC-TD-TITLE-MAX', 'api');
        assert.equal(t1Max80.status, 'Pass', t1Max80.reason);
        const t1Over81 = await runSingleCase(pid, 'TC-TD-TITLE-OVER', 'api');
        assert.equal(t1Over81.status, 'Pass', t1Over81.reason);
        const t1Viewer = await runSingleCase(pid, 'TC-TD-VIEWER-403', 'api');
        assert.equal(t1Viewer.status, 'Pass', t1Viewer.reason);

        testingMod.transitionLifecycle(pid, testingMod.PHASES.EXECUTING, taskSession);
        for (const cid of ['TC-TD-CREATE-HIGH', 'TC-TD-TITLE-MAX', 'TC-TD-TITLE-OVER', 'TC-TD-VIEWER-403']) {
          testingMod.recordCaseVerification(
            pid,
            cid,
            { status: 'Pass', designVersion: 1, designHash: v1Freeze.design_hash },
            taskSession,
          );
        }

        // T2: 开启高优降级缺陷 (POST /api/test/bug { on: true }) -> 会话未过期直接复用，无模型回放准确检出 Fail
        await postJson(baseUrl, '/api/test/bug', { on: true });
        const t2BugRun = await runSingleCase(pid, 'TC-TD-CREATE-HIGH', 'ui');
        assert.equal(t2BugRun.status, 'Fail', '高优被存为中等优先级时必须判定 Fail');
        const t2LoginDetail = JSON.parse(
          t2BugRun.allRows.find((r) => r.case_id === 'TC-TD-UI-LOGIN')?.detail || '{}',
        );
        assert.equal(t2LoginDetail.reused, true, '会话有效时应复用已保存登录态');

        // T3: 关闭缺陷 + 主动使全部会话失效 (/api/test/expire-sessions) -> 探测发现会话失效并自动重登恢复 Pass
        await postJson(baseUrl, '/api/test/bug', { on: false });
        const exp = await postJson(baseUrl, '/api/test/expire-sessions', {});
        assert.ok(Number(exp.expired) >= 1);
        const t3Recovered = await runSingleCase(pid, 'TC-TD-CREATE-HIGH', 'ui');
        assert.equal(t3Recovered.status, 'Pass', t3Recovered.reason);
        const t3LoginDetail = JSON.parse(
          t3Recovered.allRows.find((r) => r.case_id === 'TC-TD-UI-LOGIN')?.detail || '{}',
        );
        assert.equal(
          Boolean(t3LoginDetail.reused),
          false,
          '会话过期后不得假复用旧会话，必须触发真实重新登录恢复',
        );

        // T4: 服务端切换至 V2 规格 (title_max=40)，未更新用例前 V1 80 字上边界回归检出 Fail
        await postJson(baseUrl, '/api/test/config', { title_max: v2Oracle.title.max_length });
        const t4Drift = await runSingleCase(pid, 'TC-TD-TITLE-MAX', 'api');
        assert.equal(t4Drift.status, 'Fail', '服务端上限收紧至 40 后旧 80 字上边界用例必须检出 Fail');

        // T5: 依据 V2 预言增量升级设计至 design_version=2，旧改动用例证据自动失效，重跑全绿
        testingMod.transitionLifecycle(pid, testingMod.PHASES.DESIGNING, taskSession);
        const v2Cases = buildTicketDeskCases(v2Oracle.title.max_length);
        const v2Freeze = testingMod.freezeDesignPlan(
          pid,
          {
            features: [{ feature_id: 'F-CORE', module: '核心业务', name: '工单系统 V2 规格' }],
            cases: v2Cases.map((c, idx) => ({
              case_id: c.id,
              feature_id: 'F-CORE',
              scenario_id: `S-${idx + 1}`,
              module: c.module,
              title: c.title,
              preconditions: c.preconditions,
              steps: c.steps,
              expected: [c.expected],
            })),
          },
          { taskId: taskSession, root },
        );
        assert.equal(v2Freeze.design_version, 2);
        // 未改动用例保留 V1 证据有效性；已改动的 80->40 边界用例旧证据自动失效
        assert.equal(
          testingMod.isCaseEvidenceValid(pid, 'TC-TD-VIEWER-403', { designVersion: 1 }, taskSession),
          true,
        );
        assert.equal(
          testingMod.isCaseEvidenceValid(pid, 'TC-TD-TITLE-MAX', { designVersion: 1 }, taskSession),
          false,
        );

        projects.saveCases(pid, v2Cases as unknown as Parameters<typeof projects.saveCases>[1], {
          requirementRecords: [{ id: 'TD-CRUD', module: '工单管理', title: '工单 V2 规格', source: 'spec' }],
          root,
        });
        const t5Max40 = await runSingleCase(pid, 'TC-TD-TITLE-MAX', 'api');
        assert.equal(t5Max40.status, 'Pass', t5Max40.reason);
        const t5Over41 = await runSingleCase(pid, 'TC-TD-TITLE-OVER', 'api');
        assert.equal(t5Over41.status, 'Pass', t5Over41.reason);
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

function buildAgentStudioCases(uploadTxtPath: string, uploadBadPath: string) {
  const listAndFilter = uiCase(
    'TC-AS-LIST-FILTER',
    '智能体列表加载、搜索与版本 Tab 筛选',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        {
          action: 'click',
          locators: [{ by: 'css', value: '#version-filter-bar .version-tab[data-version="智能体V1.0"]' }],
          expect: { kind: 'count', by: 'css', value: '.agent-card', count: 1, timeout_ms: 3000 },
        },
        {
          action: 'click',
          locators: [{ by: 'css', value: '#version-filter-bar .version-tab[data-version=""]' }],
          expect: { kind: 'count', by: 'css', value: '.agent-card', count: 3, timeout_ms: 3000 },
        },
        {
          action: 'fill',
          locators: [{ by: 'css', value: '#search-input' }],
          value: '科技政策',
          expect: { kind: 'count', by: 'css', value: '.agent-card', count: 1, timeout_ms: 3000 },
        },
      ],
      assertions: [
        { assertion: 'contains', locators: [{ by: 'css', value: '#agent-total' }], expected: '共 1 个智能体', oracle: { source: 'explicit' } },
      ],
    },
    {
      module: '列表与筛选',
      risk: 'read',
      test_case_document: doc('列表与筛选', '进入智能体工作台首页', ['切换智能体 V1.0 版本标签', '切回全部并搜索科技政策'], ['V1.0 展示 1 个智能体', '搜索结果精确展示 1 个匹配智能体']),
    },
  );

  const createUploadPublish = uiCase(
    'TC-AS-CREATE-UPLOAD-PUBLISH',
    '新建智能体含附件格式拦截与正常上传、调试问答及版本发布闭环',
    {
      start_url: '/',
      timeout_seconds: 15,
      actions: [
        { action: 'click', locators: [{ by: 'css', value: '#open-create-modal' }] },
        { action: 'upload', locators: [{ by: 'css', value: '#knowledge-file' }], files: [uploadBadPath] },
        { action: 'wait_visible', locators: [{ by: 'css', value: '#upload-error' }] },
        { action: 'upload', locators: [{ by: 'css', value: '#knowledge-file' }], files: [uploadTxtPath] },
        { action: 'fill', locators: [{ by: 'css', value: '#agent-name' }], value: '供应链合规审计助手' },
        { action: 'select', locators: [{ by: 'css', value: '#agent-domain' }], value: '智能制造域' },
        { action: 'fill', locators: [{ by: 'css', value: '#agent-desc' }], value: '自动核查供应商资质与准入材料。' },
        { action: 'click', locators: [{ by: 'css', value: '#confirm-create' }] },
        { action: 'wait_visible', locators: [{ by: 'css', value: '#debug-input' }] },
        { action: 'fill', locators: [{ by: 'css', value: '#debug-input' }], value: '核查准入清单' },
        {
          action: 'click',
          locators: [{ by: 'css', value: '#debug-send' }],
          expect: { kind: 'appears', by: 'css', value: '.debug-msg-assistant', timeout_ms: 3000 },
        },
        { action: 'click', locators: [{ by: 'css', value: '#go-publish' }] },
        { action: 'wait_visible', locators: [{ by: 'css', value: '#release-version' }] },
        { action: 'fill', locators: [{ by: 'css', value: '#release-version' }], value: 'v1.0.0' },
        { action: 'fill', locators: [{ by: 'css', value: '#release-notes' }], value: '首发上线供应链合规审计智能体' },
        { action: 'click', locators: [{ by: 'css', value: '#channel-group label:first-child' }] },
        { action: 'click', locators: [{ by: 'css', value: '#confirm-publish' }] },
        { action: 'wait_visible', locators: [{ by: 'css', value: '#agent-list' }] },
      ],
      assertions: [
        { assertion: 'contains', locators: [{ by: 'css', value: '#agent-list' }], expected: '供应链合规审计助手', oracle: { source: 'explicit' } },
      ],
    },
    {
      module: '创建编排与发布',
      test_case_document: doc('创建编排与发布', '进入智能体列表页', ['打开创建弹窗验证非法附件拦截与合法 txt 上传', '创建后发送调试消息并跳转发布 v1.0.0'], ['调试回复正常生成', '发布成功后返回列表展示新智能体']),
    },
  );

  const statusTransition = uiCase(
    'TC-AS-STATUS-TOGGLE',
    '已发布智能体停用与重新启用状态流转持久化',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        {
          action: 'click',
          locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1001"] .action-disable' }],
          expect: {
            kind: 'persisted',
            by: 'css',
            value: '.agent-card[data-app-id="app-1001"] .status-badge',
            text: '已停用',
            timeout_ms: 4000,
          },
        },
        {
          action: 'click',
          locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1001"] .action-enable' }],
          expect: {
            kind: 'persisted',
            by: 'css',
            value: '.agent-card[data-app-id="app-1001"] .status-badge',
            text: '已发布',
            timeout_ms: 4000,
          },
        },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1001"] .status-badge' }],
          expected: '已发布',
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      module: '状态流转',
      test_case_document: doc('状态流转', 'app-1001 处于已发布状态', ['点击停用并刷新核验', '点击启用并刷新核验'], ['停用后持久化为已停用', '启用后恢复为已发布']),
    },
  );

  const editPersist = uiCase(
    'TC-AS-EDIT-PERSIST',
    '配置工作台修改系统提示词保存并刷新持久化核验 (检出 edit_not_saved)',
    {
      start_url: '/config.html?id=app-1002',
      timeout_seconds: 12,
      actions: [
        { action: 'wait_visible', locators: [{ by: 'css', value: '#system-prompt' }] },
        {
          action: 'fill',
          locators: [{ by: 'css', value: '#system-prompt' }],
          value: '新版持久化系统提示词_V2_已落库',
        },
        {
          action: 'click',
          locators: [{ by: 'css', value: '#save-config' }],
          expect: {
            kind: 'persisted',
            by: 'css',
            value: '#system-prompt',
            expected_value: '新版持久化系统提示词_V2_已落库',
            timeout_ms: 700,
          },
        },
      ],
      assertions: [
        {
          assertion: 'value',
          locators: [{ by: 'css', value: '#system-prompt' }],
          expected: '新版持久化系统提示词_V2_已落库',
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      module: '配置持久化',
      test_case_document: doc('配置持久化', '打开草稿智能体 app-1002 配置页', '修改系统提示词点击保存配置并刷新页面', '刷新后系统提示词仍保持为新保存文本'),
    },
  );

  const deletePersist = uiCase(
    'TC-AS-DELETE-PERSIST',
    '删除智能体二次确认后卡片真实移除与数量扣减核验 (检出 delete_noop)',
    {
      start_url: '/',
      timeout_seconds: 12,
      actions: [
        { action: 'wait_visible', locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1003"]' }] },
        { action: 'click', locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1003"] .action-delete' }] },
        {
          action: 'click',
          locators: [{ by: 'css', value: '#confirm-delete' }],
          expect: {
            kind: 'delta',
            by: 'css',
            value: '.agent-card',
            delta: -1,
            timeout_ms: 700,
          },
        },
      ],
      assertions: [
        {
          assertion: 'hidden',
          locators: [{ by: 'css', value: '.agent-card[data-app-id="app-1003"]' }],
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      module: '智能体删除',
      risk: 'delete',
      test_case_document: doc('智能体删除', '列表存在智能体 app-1003', '点击删除并在确认弹窗点击确认删除', '列表卡片数真实减 1 且目标卡片消失'),
    },
  );

  return [listAndFilter, createUploadPublish, statusTransition, editPersist, deletePersist];
}

void test(
  '靶场二 Agent Studio: 全场景闭环通过 + edit_not_saved 与 delete_noop 假成功持久化缺陷 100% 检出',
  { skip: SKIP_REASON, timeout: 180000 },
  async () => {
    const cleanServer = await makeAgentStudioServer(0, '127.0.0.1', { login: false, bugs: [] });
    const buggyServer = await makeAgentStudioServer(0, '127.0.0.1', {
      login: false,
      bugs: ['edit_not_saved', 'delete_noop'],
    });
    const cleanUrl = `http://127.0.0.1:${cleanServer.serverPort}`;
    const buggyUrl = `http://127.0.0.1:${buggyServer.serverPort}`;

    try {
      await withIsolatedWorkspace(async (root) => {
        const txtPath = join(root, 'kb-valid.txt');
        const badPath = join(root, 'malware.exe');
        await import('node:fs/promises').then(async (fs) => {
          await fs.writeFile(txtPath, '企业合规知识库测试语料\n', 'utf8');
          await fs.writeFile(badPath, 'MZ-blocked', 'utf8');
        });

        const asCases = buildAgentStudioCases(txtPath, badPath);

        // 1. 正常靶场实例：全部 5 条综合闭环用例（覆盖列表/搜索/筛选/新建/上传拦截+成功/调试/发布/停启用/编辑持久化/删除持久化）全绿
        projects.createProject('AgentStudio 正常验收', cleanUrl, '智能体工作台', 'as-clean', root);
        projects.updateProject('as-clean', { timeout_seconds: 3 }, root);
        freezeCasesDesign('as-clean', 'as-clean-task', 'Agent Studio 全量功能', asCases as unknown as Parameters<typeof freezeCasesDesign>[3]);
        projects.saveCases('as-clean', asCases as unknown as Parameters<typeof projects.saveCases>[1], {
          requirementRecords: [{ id: 'AS-SPEC', module: '智能体管理', title: '智能体生命周期管理', source: 'spec' }],
          root,
        });

        const cleanResults = await runBatchCases(
          'as-clean',
          asCases.map((c) => c.id),
          'mixed',
        );
        for (const c of asCases) {
          const res = cleanResults.get(c.id);
          assert.ok(res);
          assert.equal(res.status, 'Pass', `Clean Agent Studio ${c.id} failed: ${res.reason}`);
        }

        // 2. 开启 edit_not_saved + delete_noop 缺陷实例：同一组无模型回放用例必须精准拦截两项假成功缺陷！
        projects.createProject('AgentStudio 缺陷对照', buggyUrl, '智能体工作台', 'as-buggy', root);
        projects.updateProject('as-buggy', { timeout_seconds: 3 }, root);
        freezeCasesDesign('as-buggy', 'as-buggy-task', 'Agent Studio 缺陷注入核验', asCases as unknown as Parameters<typeof freezeCasesDesign>[3]);
        projects.saveCases('as-buggy', asCases as unknown as Parameters<typeof projects.saveCases>[1], {
          requirementRecords: [{ id: 'AS-SPEC', module: '智能体管理', title: '智能体生命周期管理', source: 'spec' }],
          root,
        });

        const buggyResults = await runBatchCases(
          'as-buggy',
          ['TC-AS-EDIT-PERSIST', 'TC-AS-DELETE-PERSIST'],
          'ui',
        );
        const editBugRes = buggyResults.get('TC-AS-EDIT-PERSIST');
        assert.ok(editBugRes);
        assert.equal(editBugRes.status, 'Fail', 'edit_not_saved 开启时 persisted 必须检出刷新后丢失并判 Fail');
        assert.match(editBugRes.reason, /刷新|persisted/);

        const delBugRes = buggyResults.get('TC-AS-DELETE-PERSIST');
        assert.ok(delBugRes);
        assert.equal(delBugRes.status, 'Fail', 'delete_noop 开启时 delta=-1 必须检出假删除并判 Fail');
      });
    } finally {
      cleanServer.closeAllConnections?.();
      buggyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => cleanServer.close(() => resolve()));
      await new Promise<void>((resolve) => buggyServer.close(() => resolve()));
    }
  },
);

function buildShopAuthCases() {
  const uiLogin = uiCase(
    'TC-SHOP-UI-LOGIN',
    '买家本地图形验证码自动识别登录',
    {
      start_url: '/#/login',
      timeout_seconds: 15,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'login-username' }], value: 'mock_buyer' },
        { action: 'fill', locators: [{ by: 'testid', value: 'login-password' }], value: 'MockBuyerPass!001' },
        {
          action: 'captcha',
          locators: [{ by: 'testid', value: 'captcha-input' }],
          image: [{ by: 'testid', value: 'captcha-img' }],
        },
        { action: 'click', locators: [{ by: 'testid', value: 'login-submit' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'products-page' }] },
      ],
      assertions: [
        { assertion: 'visible', locators: [{ by: 'testid', value: 'products-page' }], oracle: { source: 'explicit' } },
      ],
    },
    {
      module: '登录鉴权',
      risk: 'read',
      test_case_document: doc('登录鉴权', '进入星选商城登录页', '输入买家账号密码并本地识别图形验证码登录', '登录成功进入商品列表页'),
    },
  );
  return [uiLogin];
}

function buildShopDefectMatrixCases() {
  const b01 = uiCase(
    'TC-SHOP-B01',
    'B01 错误图形验证码登录必须被拦截',
    {
      start_url: '/#/login',
      timeout_seconds: 12,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'login-username' }], value: 'mock_buyer' },
        { action: 'fill', locators: [{ by: 'testid', value: 'login-password' }], value: 'MockBuyerPass!001' },
        { action: 'fill', locators: [{ by: 'testid', value: 'captcha-input' }], value: '0000' },
        {
          action: 'click',
          locators: [{ by: 'testid', value: 'login-submit' }],
          expect: { kind: 'appears', by: 'testid', value: 'login-error', timeout_ms: 600 },
        },
      ],
      assertions: [
        { assertion: 'contains', locators: [{ by: 'testid', value: 'login-error' }], expected: '验证码错误', oracle: { source: 'explicit' } },
      ],
    },
    {
      module: '登录鉴权',
      risk: 'read',
      test_case_document: doc('登录鉴权', '处于商城登录页', '输入正确账号密码与固定错误验证码 0000 点击登录', '登录被拦截并提示验证码错误'),
    },
  );
  b01.extensions.auth_override = { mode: 'none' };

  const b02 = apiCase(
    'TC-SHOP-B02',
    'B02 空密码提交登录应返回 422 校验错误而非 500',
    'POST',
    '/api/login',
    { status: 422, body_contains: ['请输入密码'] },
    {
      module: '登录鉴权',
      json: { username: 'mock_buyer', password: '', captcha_id: 'none', captcha_code: '0000' },
      test_case_document: doc('登录鉴权', '登录接口可用', '提交空密码登录请求', '返回 422 表单校验提示请输入密码'),
    },
  );
  b02.extensions.auth_override = { mode: 'none' };

  const b03 = uiCase(
    'TC-SHOP-B03',
    'B03 商品关键词搜索精确过滤匹配商品',
    {
      start_url: '/#/products',
      timeout_seconds: 12,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'search-input' }], value: '键盘' },
        {
          action: 'click',
          locators: [{ by: 'testid', value: 'search-btn' }],
          expect: { kind: 'count', by: 'testid', value: 'product-card', count: 1, timeout_ms: 600 },
        },
      ],
      assertions: [
        { assertion: 'contains', locators: [{ by: 'testid', value: 'product-grid' }], expected: '机械键盘 K87', oracle: { source: 'explicit' } },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '商品浏览',
      risk: 'read',
      test_case_document: doc('商品浏览', '买家已登录进入商品页', '输入关键词键盘点击搜索', '商品列表仅展示 1 件机械键盘 K87'),
    },
  );

  const b04 = uiCase(
    'TC-SHOP-B04',
    'B04 价格从低到高排序首件商品为最低价 79 元',
    {
      start_url: '/#/products',
      timeout_seconds: 12,
      actions: [
        {
          action: 'select',
          locators: [{ by: 'testid', value: 'sort-select' }],
          value: 'price_asc',
          expect: {
            kind: 'changed',
            by: 'css',
            value: '[data-testid="product-card"]:first-child .price',
            text: '¥79',
            timeout_ms: 600,
          },
        },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'css', value: '[data-testid="product-card"]:first-child .price' }],
          expected: '¥79',
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '商品浏览',
      risk: 'read',
      test_case_document: doc('商品浏览', '买家已登录进入商品页', '切换排序下拉框为价格从低到高', '首张商品卡片价格为最低价 ¥79'),
    },
  );

  const b05 = uiCase(
    'TC-SHOP-B05',
    'B05 多件商品购物车总价按单价乘数量精确计算',
    {
      start_url: '/#/product/P-101',
      timeout_seconds: 12,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'detail-qty' }], value: '2' },
        { action: 'click', locators: [{ by: 'testid', value: 'detail-add-cart' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-cart' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'cart-selected-amount' }] },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'testid', value: 'cart-selected-amount' }],
          expected: '¥598',
          timeout_ms: 500,
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '购物车',
      test_case_document: doc('购物车', '买家已登录打开 P-101 详情页 (¥299)', '输入购买数量 2 加入购物车并进入购物车页', '已选应付金额准确显示为 ¥598'),
    },
  );

  const b06 = uiCase(
    'TC-SHOP-B06',
    'B06 加购数量超过商品库存上限必须拦截',
    {
      start_url: '/#/product/P-102',
      timeout_seconds: 12,
      actions: [
        { action: 'fill', locators: [{ by: 'testid', value: 'detail-qty' }], value: '4' },
        {
          action: 'click',
          locators: [{ by: 'testid', value: 'detail-add-cart' }],
          expect: { kind: 'appears', by: 'testid', value: 'toast', timeout_ms: 600 },
        },
      ],
      assertions: [
        { assertion: 'contains', locators: [{ by: 'testid', value: 'toast' }], expected: '超出库存上限', timeout_ms: 500, oracle: { source: 'explicit' } },
        { assertion: 'text', locators: [{ by: 'testid', value: 'nav-cart-count' }], expected: '0', timeout_ms: 500, oracle: { source: 'explicit' } },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '购物车',
      test_case_document: doc('购物车', '打开库存仅 3 件的 P-102 详情页', '输入超库存数量 4 点击加入购物车', '提示超出库存上限且购物车数量保持 0'),
    },
  );

  const b07 = uiCase(
    'TC-SHOP-B07',
    'B07 结算应用满减优惠券 SAVE20 后实付金额真实扣减 20 元',
    {
      start_url: '/#/products',
      timeout_seconds: 15,
      actions: [
        { action: 'click', locators: [{ by: 'testid', value: 'add-cart-P-101' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-checkout' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'coupon-input' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'coupon-input' }], value: 'SAVE20' },
        { action: 'click', locators: [{ by: 'testid', value: 'apply-coupon-btn' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-name' }], value: '张三' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-phone' }], value: '13800138000' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-address' }], value: '上海市浦东新区张江高科园区88号' },
        { action: 'click', locators: [{ by: 'testid', value: 'submit-order-btn' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'detail-order-payable' }] },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'testid', value: 'detail-order-payable' }],
          expected: '应付金额：¥279',
          timeout_ms: 500,
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '结算与优惠券',
      test_case_document: doc('结算与优惠券', '买家加购 ¥299 机械键盘进入结算页', '应用优惠券 SAVE20 并填写收货信息提交订单', '订单详情页实付金额扣减 20 元为 ¥279'),
    },
  );

  const b08 = uiCase(
    'TC-SHOP-B08',
    'B08 提交订单成功后对应商品库存真实扣减',
    {
      start_url: '/#/products',
      timeout_seconds: 15,
      actions: [
        { action: 'click', locators: [{ by: 'testid', value: 'add-cart-P-202' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-checkout' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'receiver-name' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-name' }], value: '李四' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-phone' }], value: '13900139000' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-address' }], value: '北京市海淀区中关村软件园10号' },
        { action: 'click', locators: [{ by: 'testid', value: 'submit-order-btn' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'order-detail-page' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-products' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'product-stock-P-202' }] },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'testid', value: 'product-stock-P-202' }],
          expected: '库存：3 件',
          timeout_ms: 500,
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '库存一致性',
      test_case_document: doc('库存一致性', 'P-202 智能台灯初始库存 4 件', '加购 1 件并提交订单后返回商品页查看库存', 'P-202 库存扣减为 3 件'),
    },
  );

  const b09 = uiCase(
    'TC-SHOP-B09',
    'B09 待支付订单取消后已占用的商品库存自动回补',
    {
      start_url: '/#/products',
      timeout_seconds: 15,
      actions: [
        { action: 'click', locators: [{ by: 'testid', value: 'add-cart-P-301' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-checkout' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'receiver-name' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-name' }], value: '王五' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-phone' }], value: '13700137000' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-address' }], value: '深圳市南山区科技园南区66号' },
        { action: 'click', locators: [{ by: 'testid', value: 'submit-order-btn' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'order-cancel-ORD-1001' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'order-cancel-ORD-1001' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-products' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'product-stock-P-301' }] },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'testid', value: 'product-stock-P-301' }],
          expected: '库存：6 件',
          timeout_ms: 500,
          oracle: { source: 'explicit' },
        },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '订单状态与库存回补',
      test_case_document: doc('订单状态与库存回补', 'P-301 卫衣初始库存 6 件', '下单占用 1 件后在待支付状态取消订单并返回商品页', 'P-301 库存回补恢复为 6 件'),
    },
  );

  const b10 = uiCase(
    'TC-SHOP-B10',
    'B10 已发货订单严禁暴露或允许取消订单流转',
    {
      start_url: '/#/products',
      timeout_seconds: 15,
      actions: [
        { action: 'click', locators: [{ by: 'testid', value: 'add-cart-P-201' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'nav-checkout' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'receiver-name' }] },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-name' }], value: '赵六' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-phone' }], value: '13600136000' },
        { action: 'fill', locators: [{ by: 'testid', value: 'receiver-address' }], value: '杭州市滨江区网商路599号' },
        { action: 'click', locators: [{ by: 'testid', value: 'submit-order-btn' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'order-pay-ORD-1001' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'order-pay-ORD-1001' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'order-ship-ORD-1001' }] },
        { action: 'click', locators: [{ by: 'testid', value: 'order-ship-ORD-1001' }] },
        { action: 'wait_visible', locators: [{ by: 'testid', value: 'order-confirm-ORD-1001' }] },
      ],
      assertions: [
        { assertion: 'text', locators: [{ by: 'testid', value: 'detail-order-status' }], expected: '已发货', timeout_ms: 500, oracle: { source: 'explicit' } },
        { assertion: 'hidden', locators: [{ by: 'testid', value: 'order-cancel-ORD-1001' }], timeout_ms: 500, oracle: { source: 'explicit' } },
      ],
    },
    {
      depends_on: ['TC-SHOP-UI-LOGIN'],
      module: '订单状态机',
      test_case_document: doc('订单状态机', '买家下单生成待支付订单 ORD-1001', '依次执行立即支付与模拟发货进入已发货状态', '状态显示已发货且不出现取消订单操作入口'),
    },
  );

  return [
    ['login_wrong_captcha_passes', b01, 'ui'],
    ['login_empty_password_500', b02, 'api'],
    ['product_search_ignored', b03, 'ui'],
    ['product_price_sort_broken', b04, 'ui'],
    ['cart_total_wrong', b05, 'ui'],
    ['cart_exceed_stock', b06, 'ui'],
    ['checkout_coupon_not_applied', b07, 'ui'],
    ['checkout_no_stock_deduct', b08, 'ui'],
    ['order_cancel_no_restock', b09, 'ui'],
    ['order_shipped_can_cancel', b10, 'ui'],
  ] as Array<[string, UiCaseRecord | ApiCaseRecord, 'ui' | 'api']>;
}

void test(
  '靶场三 Shop Demo: B01~B10 逐项缺陷注入三态对照矩阵 (All Off Pass -> Single Bug On Fail -> All Off Pass, 10/10 = 100%)',
  { skip: SKIP_REASON, timeout: 360000 },
  async () => {
    const adminKey = 'phase3-matrix-admin-key';
    const { server } = createShopServer({ port: 0, bugs: 'none', adminKey });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const adminHeaders = { 'x-shop-admin-key': adminKey };

    const setSingleBugAndReset = async (bugNameOrNull: string | null) => {
      const payload = bugNameOrNull
        ? { all: false, bugs: { [bugNameOrNull]: true } }
        : { all: false };
      await postJson(baseUrl, '/__test_control/bugs', payload, adminHeaders);
      await postJson(
        baseUrl,
        '/__test_control/reset',
        { keep_bugs: true, keep_sessions: true },
        adminHeaders,
      );
    };

    try {
      await withIsolatedWorkspace(async (root) => {
        const pid = 'shop-b01-b10';
        projects.createProject('星选商城缺陷注入矩阵', baseUrl, '电商系统', pid, root);
        projects.updateProject(pid, { timeout_seconds: 3 }, root);

        const authCases = buildShopAuthCases();
        const matrix = buildShopDefectMatrixCases();
        assert.deepEqual(
          matrix.map(([bugName]) => bugName),
          [...BUG_DEFINITIONS],
        );

        const allCases = [...authCases, ...matrix.map(([, caseObj]) => caseObj)];
        freezeCasesDesign(pid, 'shop-matrix-task', '星选商城 B01-B10 缺陷注入矩阵', allCases as unknown as Parameters<typeof freezeCasesDesign>[3]);
        projects.saveCases(pid, allCases as unknown as Parameters<typeof projects.saveCases>[1], {
          requirementRecords: [{ id: 'SHOP-SPEC', module: '星选商城', title: '电商核心交易规格', source: 'spec' }],
          root,
        });
        projects.setAuth(pid, { ui_case: 'TC-SHOP-UI-LOGIN' }, root);

        // 1. Single batched All Bugs OFF pass across clean cases (sharing 1 browser session).
        // Order avoids cross-case cart/order interference: B09 consumes ORD-1001 & clears cart,
        // B07/B08 create subsequent orders with empty cart, B05 runs last (leaves items in cart).
        // B10 also targets ORD-1001, so it runs immediately after one clean reset.
        await setSingleBugAndReset(null);
        const batchCleanIds = [
          'TC-SHOP-B01',
          'TC-SHOP-B02',
          'TC-SHOP-B03',
          'TC-SHOP-B04',
          'TC-SHOP-B06',
          'TC-SHOP-B09',
          'TC-SHOP-B07',
          'TC-SHOP-B08',
          'TC-SHOP-B05',
        ];
        const cleanMap = await runBatchCases(pid, batchCleanIds, 'mixed');
        await setSingleBugAndReset(null);
        cleanMap.set('TC-SHOP-B10', await runSingleCase(pid, 'TC-SHOP-B10', 'ui'));

        for (const [bugName, caseObj] of matrix) {
          const preClean = cleanMap.get(caseObj.id);
          assert.equal(
            preClean?.status,
            'Pass',
            `[${bugName} / ${caseObj.id}] Expected Pass when OFF, got ${preClean?.status}: ${preClean?.reason}`,
          );
        }

        // 2. Each Single Bug ON -> Fail (10/10 defect detection)
        const matrixSummary = [];
        for (const [bugName, caseObj, mode] of matrix) {
          await setSingleBugAndReset(bugName);
          const injected = await runSingleCase(pid, caseObj.id, mode);
          assert.equal(
            injected.status,
            'Fail',
            `[${bugName} / ${caseObj.id}] Expected Fail when ON, got ${injected.status}: ${injected.reason}`,
          );

          matrixSummary.push({
            bug: bugName,
            case_id: caseObj.id,
            off_before: cleanMap.get(caseObj.id)?.status,
            single_on: injected.status,
            fail_reason: injected.reason,
          });
        }

        // 3. Representative OFF -> ON -> OFF recovery check (proving bug toggle-off restores Pass)
        const lastMatrix = matrix[matrix.length - 1];
        assert.ok(lastMatrix);
        const [recoveryBug, recoveryCase, recoveryMode] = lastMatrix;
        await setSingleBugAndReset(null);
        const postClean = await runSingleCase(pid, recoveryCase.id, recoveryMode);
        assert.equal(
          postClean.status,
          'Pass',
          `[${recoveryBug} / ${recoveryCase.id}] Expected Pass after fix, got ${postClean.status}: ${postClean.reason}`,
        );

        assert.equal(matrixSummary.length, 10);
        assert.ok(
          matrixSummary.every(
            (row) => row.off_before === 'Pass' && row.single_on === 'Fail',
          ),
        );
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
