import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as jevExplore from '../../skills/autoskill/app/autoskill/jev-explore.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as reporting from '../../skills/autoskill/app/autoskill/reporting.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import {
  assertCapabilityParity,
  scanAllCapabilities,
} from '../support/capability-scanner.mts';
import { runAgentProfile } from '../support/mock-ai/agent-profiles.mts';
import {
  createCordisSimulator,
  startMockJevServer,
} from '../support/mock-ai/cordis-simulator.mts';
import { ENV_NAMES, ROLES } from '../support/mock-systems/archetypes.mts';
import { startMockSystem } from '../support/mock-systems/factory.mts';
import {
  verifyDefectDetectionMatrix,
  verifyStaticDenominatorFloors,
  verifySystemInvariants,
} from '../support/oracles/independent-oracle.mts';
import { REPO_ROOT } from '../support/tear-runner.mts';

const CHROMIUM_BIN = chrome();
const HAS_CHROMIUM = Boolean(CHROMIUM_BIN && existsSync(CHROMIUM_BIN));

type MockSystem = Awaited<ReturnType<typeof startMockSystem>>;
type MockJevServer = Awaited<ReturnType<typeof startMockJevServer>>;
type CordisSim = Awaited<ReturnType<typeof createCordisSimulator>>;
type ScanReport = Awaited<ReturnType<typeof scanAllCapabilities>>;
type AuditState = ReturnType<MockSystem['getAuditState']>;
type SqlRow = Record<string, unknown>;

interface BuiltCase {
  id: string;
  title: string;
  module?: string;
  preconditions?: string;
  steps?: string[];
  expected?: string | string[];
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

interface FormalMetaInput {
  moduleName: string;
  preconditions: string;
  steps: string | string[];
  expected: string | string[];
  reqId: string;
  featureId: string;
  scenarioId: string;
  designVersion?: number;
}

function makeWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'case-sheet'), { recursive: true });
  db.init(dir);
  return dir;
}

function attachFormalMeta(builtCase: Record<string, unknown>, {
  moduleName,
  preconditions,
  steps,
  expected,
  reqId,
  featureId,
  scenarioId,
  designVersion = 1,
}: FormalMetaInput): BuiltCase {
  const existingExt = (builtCase.extensions ?? {}) as Record<string, unknown>;
  return {
    ...builtCase,
    id: String(builtCase.id ?? ''),
    title: String(builtCase.title ?? ''),
    module: moduleName,
    preconditions,
    steps: Array.isArray(steps) ? steps : [steps],
    expected: typeof expected === 'string' ? expected : expected.join('；'),
    requirement_ids: [reqId],
    extensions: {
      ...existingExt,
      design_version: designVersion,
      feature_id: featureId,
      scenario_id: scenarioId,
      covers: [scenarioId],
    },
  };
}

function uiCase(
  id: string,
  title: string,
  automation: Record<string, unknown>,
  opts: Record<string, unknown>,
): Record<string, unknown> {
  return builder.ui_case(
    id,
    title,
    automation,
    opts as unknown as Parameters<typeof builder.ui_case>[3],
  ) as unknown as Record<string, unknown>;
}

function apiCase(
  id: string,
  title: string,
  method: string,
  path: string,
  expect: Record<string, unknown>,
  opts: Record<string, unknown>,
): Record<string, unknown> {
  return builder.api_case(
    id,
    title,
    method,
    path,
    expect,
    opts as unknown as Parameters<typeof builder.api_case>[5],
  ) as unknown as Record<string, unknown>;
}

function seedThreeEnvsAndFourRoles(root: string, projectId: string, sys: MockSystem, platformId: string) {
  platformAccounts.upsertPlatform(
    platformId,
    {
      name: `${sys.name}认证平台`,
      login_url: `${sys.origin}/login`,
      auth_mode: 'account_password',
    },
    root,
  );
  const accountIds: string[] = [];
  for (const role of ROLES) {
    const acc = sys.accounts[role];
    assert.ok(acc);
    const accId = `acc-${projectId}-${role}`;
    accountIds.push(accId);
    platformAccounts.upsertAccount(
      accId,
      {
        platform_id: platformId,
        username: acc.username,
        password: acc.password,
        label: `${role}-mock-account`,
        environment_key: 'test',
        environment_name: '测试环境',
      },
      root,
    );
  }
  const environments = ENV_NAMES.map((envKey) => ({
    id: `env-${envKey}`,
    name: `${envKey.toUpperCase()}环境`,
    base_url: sys.origin,
    platform_id: platformId,
    account_ids: accountIds,
    default_account_id: '',
  }));
  projects.updateProject(
    projectId,
    {
      environments,
      active_environment_id: 'env-test',
      active_account_id: '',
    },
    root,
  );
  return { accountIds, environments };
}

function freezeFormalProjectCases(
  root: string,
  projectId: string,
  featureId: string,
  featureName: string,
  casesList: BuiltCase[],
  reqId: string,
) {
  return paths.withWorkspace(root, () => {
    const designCases = casesList.map((item, idx) => ({
      case_id: item.id,
      id: item.id,
      feature_id: featureId,
      scenario_id: String(item.extensions?.scenario_id || `S-${idx + 1}`),
      module: item.module,
      title: item.title,
      preconditions: item.preconditions,
      steps: item.steps,
      expected: [String(item.expected)],
    }));
    const firstModule = casesList[0]?.module ?? '核心业务';
    const frozen = testingMod.freezeDesignPlan(
      projectId,
      {
        features: [{ feature_id: featureId, id: featureId, module: firstModule, name: featureName }],
        cases: designCases,
      },
      { taskId: 'default', session: 'default', root },
    );
    projects.saveCases(projectId, casesList, {
      requirementRecords: [{ id: reqId, module: firstModule, title: featureName, source: 'spec' }],
      root,
    });
    return frozen;
  });
}

function buildEcommerceSuite(sys: MockSystem) {
  const op = sys.accounts.operator;
  assert.ok(op);
  const loginCase = attachFormalMeta(
    uiCase(
      'TC-UI-101',
      '星选电商图形验证码与会话登录验证',
      {
        start_url: '/login',
        timeout_seconds: 15,
        actions: [
          { action: 'fill', locators: [{ by: 'css', value: '#login-username' }], value: op.username },
          { action: 'fill', locators: [{ by: 'css', value: '#login-password' }], value: op.password },
          {
            action: 'captcha',
            locators: [{ by: 'css', value: '#login-captcha' }],
            image: [{ by: 'css', value: '#captcha-img' }],
          },
          { action: 'click', locators: [{ by: 'css', value: '#login-submit-btn' }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'css', value: 'h1' }], expected: '星选电商', oracle: { source: 'explicit' } },
        ],
      },
      { module: '登录鉴权', risk: 'read' },
    ),
    {
      moduleName: '登录鉴权',
      preconditions: '电商登录服务在线且图形验证码接口就绪',
      steps: ['输入运营账号与密码并自动识别图形验证码', '点击登录系统进入电商工作台'],
      expected: '成功写入会话 Cookie 并展示星选电商主标题',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-LOGIN',
    },
  );

  const rowDetailCase = attachFormalMeta(
    uiCase(
      'TC-UI-102',
      '订单列表同名行查看详情按钮精准命中 ORD002',
      {
        start_url: '/app',
        timeout_seconds: 15,
        actions: [
          { action: 'click', locators: [{ by: 'testid', value: 'detail-ORD002' }] },
        ],
        assertions: [
          {
            assertion: 'contains',
            locators: [{ by: 'testid', value: 'detail-panel' }],
            expected: '详情 [ORD002]',
            oracle: { source: 'explicit' },
          },
        ],
      },
      { module: '订单工作台', depends_on: ['TC-UI-101'], risk: 'read' },
    ),
    {
      moduleName: '订单工作台',
      preconditions: '运营账号已登录进入订单列表页',
      steps: ['定位订单表格第二行 ORD002 并点击同名按钮「查看详情」'],
      expected: '详情面板精确展示 ORD002 单据详情摘要',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-DETAIL',
    },
  );

  const uiCreateOrderCase = attachFormalMeta(
    uiCase(
      'TC-UI-103',
      '工作台弹窗新建订单落库展示校验',
      {
        start_url: '/app',
        timeout_seconds: 15,
        actions: [
          { action: 'click', locators: [{ by: 'css', value: '#open-create-btn' }] },
          { action: 'fill', locators: [{ by: 'css', value: '#form-title' }], value: '星选闭环验收单' },
          { action: 'fill', locators: [{ by: 'css', value: '#form-amount' }], value: '240' },
          { action: 'fill', locators: [{ by: 'css', value: '#form-qty' }], value: '1' },
          { action: 'click', locators: [{ by: 'css', value: '#form-save-btn' }] },
        ],
        assertions: [
          {
            assertion: 'contains',
            locators: [{ by: 'testid', value: 'entity-table' }],
            expected: '星选闭环验收单',
            timeout_seconds: 2,
            oracle: { source: 'explicit' },
          },
        ],
      },
      { module: '订单工作台', depends_on: ['TC-UI-101'], risk: 'write' },
    ),
    {
      moduleName: '订单工作台',
      preconditions: '运营账号已登录且具备新建订单权限',
      steps: ['打开新增记录弹窗填写订单标题与金额数量', '点击保存提交刷新订单主表'],
      expected: '新订单持久化落库并出现在订单列表中',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-UI-CREATE',
    },
  );

  const apiStockOrderCase = attachFormalMeta(
    apiCase(
      'TC-API-103',
      '订单创建接口精确扣减库存与满减实付核验',
      'POST',
      '/api/items',
      {
        status: 201,
        json_equals: { '/ok': true, '/item/stock': 28, '/item/payable': 200 },
      },
      {
        module: '订单交易接口',
        risk: 'write',
        headers: {
          Authorization: `Bearer ${op.token}`,
          'X-Idempotency-Key': 'mock-idem-r12-api103',
        },
        json: { title: '接口库存扣减核验单', amount: 220, quantity: 2, stock: 30 },
      },
    ),
    {
      moduleName: '订单交易接口',
      preconditions: '交易网关在线且基准库存为 30',
      steps: ['携带运营令牌调用创建订单接口购买 2 件满减商品'],
      expected: '返回 HTTP 201，实付金额为 200 且扣减后库存精确为 28',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-API-CREATE',
    },
  );

  const apiSoftDropGuardCase = attachFormalMeta(
    apiCase(
      'TC-API-105',
      '订单创建接口拒绝假成功 HTTP 200 软丢单校验',
      'POST',
      '/api/items',
      {
        status: 201,
        json_equals: { '/ok': true, '/item/quantity': 1 },
      },
      {
        module: '订单交易接口',
        risk: 'write',
        headers: {
          Authorization: `Bearer ${op.token}`,
          'X-Idempotency-Key': 'mock-idem-r12-api105',
        },
        json: { title: '接口防软丢单核验单', amount: 150, quantity: 1, stock: 25 },
      },
    ),
    {
      moduleName: '订单交易接口',
      preconditions: '交易网关在线且具备写库权限',
      steps: ['携带独立幂等键提交订单创建请求并核验 201 真实落库状态'],
      expected: '返回 HTTP 201 且响应不包含软丢单标记',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-API-PERSIST',
    },
  );

  const apiQueryCase = attachFormalMeta(
    apiCase(
      'TC-API-104',
      '订单查询接口按单号过滤返回基准记录',
      'GET',
      '/api/items',
      {
        status: 200,
        json_equals: { '/ok': true },
        body_contains: ['ORD001'],
      },
      {
        module: '订单交易接口',
        risk: 'read',
        params: { q: 'ORD001' },
        headers: { Authorization: `Bearer ${op.token}` },
      },
    ),
    {
      moduleName: '订单交易接口',
      preconditions: '订单库已初始化基准单据 ORD001',
      steps: ['向订单查询接口传入关键字 ORD001 发起检索'],
      expected: '返回 HTTP 200 且响应报文包含单据 ORD001',
      reqId: 'REQ-ECOM-R12',
      featureId: 'F-ECOM-CORE',
      scenarioId: 'S-ECOM-API-QUERY',
    },
  );

  return [loginCase, rowDetailCase, uiCreateOrderCase, apiStockOrderCase, apiSoftDropGuardCase, apiQueryCase];
}

function buildComplexUiSuite(sys: MockSystem) {
  const op = sys.accounts.operator;
  assert.ok(op);
  const frameCtx = [{ kind: 'frame', locators: [{ by: 'css', value: '#complex-embed-frame' }] }];
  const loginCase = attachFormalMeta(
    uiCase(
      'TC-UI-201',
      '复杂组件工作台运营登录验证',
      {
        start_url: '/login',
        timeout_seconds: 15,
        actions: [
          { action: 'fill', locators: [{ by: 'css', value: '#login-username' }], value: op.username },
          { action: 'fill', locators: [{ by: 'css', value: '#login-password' }], value: op.password },
          { action: 'click', locators: [{ by: 'css', value: '#login-submit-btn' }] },
        ],
        assertions: [
          { assertion: 'visible', locators: [{ by: 'css', value: '#load-lazy-btn' }], oracle: { source: 'explicit' } },
          { assertion: 'contains', locators: [{ by: 'css', value: 'h2' }], expected: 'iframe', oracle: { source: 'explicit' } },
        ],
      },
      { module: '复杂交互登录', risk: 'read' },
    ),
    {
      moduleName: '复杂交互登录',
      preconditions: '复杂组件工作台在线',
      steps: ['输入运营账号密码点击登录系统'],
      expected: '成功进入包含内嵌录单与懒加载面板的主工作台',
      reqId: 'REQ-CPLX-R12',
      featureId: 'F-CPLX-CORE',
      scenarioId: 'S-CPLX-LOGIN',
    },
  );

  const complexBizCase = attachFormalMeta(
    uiCase(
      'TC-UI-202',
      '同名行审核弹窗确认、懒加载面板与同源内嵌表单联动',
      {
        start_url: '/app',
        timeout_seconds: 15,
        actions: [
          { action: 'click', locators: [{ by: 'testid', value: 'review-SO002' }] },
          { action: 'click', locators: [{ by: 'css', value: '#confirm-accept-btn' }] },
          { action: 'click', locators: [{ by: 'css', value: '#load-lazy-btn' }] },
          {
            action: 'fill',
            locators: [{ by: 'css', value: '#iframe-title' }],
            value: '内嵌闭环录单',
            context: frameCtx,
          },
          {
            action: 'click',
            locators: [{ by: 'css', value: '#iframe-submit-btn' }],
            context: frameCtx,
          },
        ],
        assertions: [
          {
            assertion: 'contains',
            locators: [{ by: 'testid', value: 'lazy-panel-box' }],
            expected: '懒加载汇总就绪',
            oracle: { source: 'explicit' },
          },
          {
            assertion: 'contains',
            locators: [{ by: 'testid', value: 'iframe-result' }],
            expected: '内嵌提交已响应',
            context: frameCtx,
            oracle: { source: 'explicit' },
          },
        ],
      },
      { module: '复杂组件业务', depends_on: ['TC-UI-201'], risk: 'write' },
    ),
    {
      moduleName: '复杂组件业务',
      preconditions: '运营已登录复杂组件工作台',
      steps: ['点击 SO002 行审核按钮并在二次确认弹窗确认执行', '触发懒加载汇总面板并在内嵌表单提交快捷录单'],
      expected: '懒加载汇总面板与内嵌表单回执均显示成功响应',
      reqId: 'REQ-CPLX-R12',
      featureId: 'F-CPLX-CORE',
      scenarioId: 'S-CPLX-FLOW',
    },
  );

  return [loginCase, complexBizCase];
}

function buildAiChatSuite(sys: MockSystem) {
  const op = sys.accounts.operator;
  assert.ok(op);
  const loginCase = attachFormalMeta(
    uiCase(
      'TC-UI-301',
      '异步流式工作台运营登录验证',
      {
        start_url: '/login',
        timeout_seconds: 15,
        actions: [
          { action: 'fill', locators: [{ by: 'css', value: '#login-username' }], value: op.username },
          { action: 'fill', locators: [{ by: 'css', value: '#login-password' }], value: op.password },
          { action: 'click', locators: [{ by: 'css', value: '#login-submit-btn' }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'testid', value: 'chat-status' }], expected: '当前状态', oracle: { source: 'explicit' } },
        ],
      },
      { module: '流式工作台登录', risk: 'read' },
    ),
    {
      moduleName: '流式工作台登录',
      preconditions: '异步流式工作台在线',
      steps: ['输入运营账号与密码登录系统'],
      expected: '成功进入流式对话工作台且状态栏为空闲',
      reqId: 'REQ-AI-R12',
      featureId: 'F-AI-CORE',
      scenarioId: 'S-AI-LOGIN',
    },
  );

  const streamCase = attachFormalMeta(
    uiCase(
      'TC-UI-302',
      '流式对话分块生成收口与本轮回复断言',
      {
        start_url: '/app',
        timeout_seconds: 15,
        actions: [
          {
            action: 'ai_begin',
            reply_selector: '#chat-messages .assistant-message',
            busy_selector: '[aria-busy="true"]',
            done_selector: '#chat-status[data-turn-status="completed"]',
          },
          { action: 'fill', locators: [{ by: 'css', value: '#chat-input' }], value: '核验订单库存与账实一致性' },
          { action: 'click', locators: [{ by: 'css', value: '#chat-send-btn' }] },
          { action: 'wait_ai_idle', timeout_seconds: 10, quiet_ms: 200 },
        ],
        assertions: [
          { assertion: 'reply_contains', expected: '核验结论一致通过', oracle: { source: 'explicit' } },
          { assertion: 'contains', locators: [{ by: 'testid', value: 'chat-status' }], expected: '生成完成', oracle: { source: 'explicit' } },
        ],
      },
      { module: '流式智能问答', depends_on: ['TC-UI-301'], risk: 'write' },
    ),
    {
      moduleName: '流式智能问答',
      preconditions: '已登录流式对话工作台',
      steps: ['标记本轮对话起点并发送库存账实核验提问', '等待流式输出收敛至完成态'],
      expected: '本轮助手回复包含核验结论一致通过且状态栏显示生成完成',
      reqId: 'REQ-AI-R12',
      featureId: 'F-AI-CORE',
      scenarioId: 'S-AI-STREAM',
    },
  );

  return [loginCase, streamCase];
}

let coldReplayEnvQueue: Promise<void> = Promise.resolve();

async function executeColdReplayRun(
  root: string,
  projectId: string,
  caseIds: string[],
  mode = 'mixed',
  forceLogin = false,
): Promise<{ runId: string; rows: SqlRow[] }> {
  const previous = coldReplayEnvQueue;
  const { promise: done, resolve: release } = Promise.withResolvers<void>();
  coldReplayEnvQueue = previous.then(() => done);
  await previous;
  const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_CASE_SKILL = join(root, 'case-sheet');
  try {
    return await paths.withWorkspace(root, async () => {
      const [run] = await queueFlow(projectId, caseIds, 'playwright', {
        mode,
        headed: false,
        forceLogin,
        force_login: forceLogin,
      } as unknown as Parameters<typeof queueFlow>[3]);
      assert.ok(run);
      db.execute("UPDATE runs SET trigger = 'cold_replay', force_login = ? WHERE id = ?", [forceLogin ? 1 : 0, run.id], root);
      await runner.execute(run.id, forceLogin);
      const rows = db.rows(
        'SELECT * FROM results WHERE run_id = ? AND prerequisite = 0 ORDER BY id ASC',
        [run.id],
        root,
      ) as unknown as SqlRow[];
      return { runId: run.id, rows };
    });
  } finally {
    if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else {
      process.env.AUTOSKILL_CASE_SKILL = prevSheet;
    }
    release();
  }
}

void describe('Layer 1 Unit & Live Playwright R1-R12 — Model-Free Full-Chain Lifecycle & P4 System Invariants', () => {
  let prevHeaded: string | undefined;
  let prevBrowser: string | undefined;
  let ecomSys: MockSystem;
  let complexSys: MockSystem;
  let aiSys: MockSystem;
  let jevServer: MockJevServer;
  let managedRoot = '';
  let managedSim: CordisSim;
  let ecomRoot = '';
  let complexRoot = '';
  let aiRoot = '';

  const ECOM_PROJ = 'proj-ecom-r12';
  const COMPLEX_PROJ = 'proj-complex-r12';
  const AI_PROJ = 'proj-aichat-r12';
  const IMPACTED_BY_BUG: Record<string, string[]> = {
    stock_not_deducted: ['TC-API-103'],
    soft_200_error: ['TC-API-103', 'TC-API-105'],
  };

  let scanReport: ScanReport | null = null;
  let r8AuditState: AuditState | null = null;
  let r8Results: SqlRow[] = [];
  let r9Results: SqlRow[] = [];
  let beforeCleanAudit: AuditState | null = null;
  let afterCleanAudit: AuditState | null = null;
  let finalCleanRunId = '';

  before(async () => {
    prevHeaded = process.env.AUTOSKILL_HEADED;
    prevBrowser = process.env.AUTOSKILL_BROWSER;
    process.env.AUTOSKILL_HEADED = '0';
    process.env.AUTOSKILL_BROWSER = 'system';

    [ecomSys, complexSys, aiSys, jevServer] = await Promise.all([
      startMockSystem('ecommerce', { seedCount: 8, requireCaptcha: true }),
      startMockSystem('browser-complex-ui', { seedCount: 6 }),
      startMockSystem('ai-chat-async', { seedCount: 4, streamChunkIntervalMs: 10 }),
      startMockJevServer(),
    ]);

    managedRoot = makeWorkspace('as-r12-managed-');
    ecomRoot = makeWorkspace('as-r12-ecom-');
    complexRoot = makeWorkspace('as-r12-cplx-');
    aiRoot = makeWorkspace('as-r12-ai-');

    managedSim = await createCordisSimulator({
      workspace: managedRoot,
      headed: false,
      sessionId: 'cordis-r12-main-session',
    });
  });

  after(async () => {
    if (managedSim) await managedSim.close();
    await Promise.all([
      ecomSys?.close(),
      complexSys?.close(),
      aiSys?.close(),
      jevServer?.close(),
    ]);
    for (const dir of [managedRoot, ecomRoot, complexRoot, aiRoot]) {
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
    if (prevHeaded === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_HEADED');
    else {
      process.env.AUTOSKILL_HEADED = prevHeaded;
    }
    if (prevBrowser === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_BROWSER');
    else {
      process.env.AUTOSKILL_BROWSER = prevBrowser;
    }
  });

  void test('P0 Static Denominator Gate: scanAllCapabilities + assertCapabilityParity + verifyStaticDenominatorFloors lock system-wide floors', async () => {
    scanReport = await scanAllCapabilities({ root: REPO_ROOT });
    const parity = await assertCapabilityParity({ root: REPO_ROOT });
    const floorsVerdict = verifyStaticDenominatorFloors(scanReport);

    assert.equal(parity.ok, true);
    assert.equal(floorsVerdict.ok, true, JSON.stringify(floorsVerdict.violations));
    assert.equal(scanReport.denominators.dshToolCount, 3);
    assert.ok(scanReport.denominators.dshTaskOperationCount >= 18);
    assert.ok(scanReport.denominators.cliLeafCommandCount >= 70);
    assert.ok(scanReport.denominators.browserSubcommandCount >= 28);
    assert.ok(scanReport.denominators.httpRouteCount >= 55);
    assert.equal(scanReport.diffs.unmappedModelOperations.length, 0);
  });

  void test(
    'R1-R7: 3-env 4-role mock_* account pool, Cordis/MockJev black-box agents (A01/A04/A07/A08/A10), live Chromium cold-start & replay, and concurrent env/account switch',
    { skip: !HAS_CHROMIUM && '需安装 Chromium' },
    async () => {
      // R1: Initialize 3 projects, 3 environments (dev/test/staging), and 4 role mock_* accounts
      paths.withWorkspace(ecomRoot, () => {
        projects.createProject('星选电商验收项目', ecomSys.origin, '电商', ECOM_PROJ, ecomRoot);
      });
      const seededPool = seedThreeEnvsAndFourRoles(ecomRoot, ECOM_PROJ, ecomSys, 'plat-ecom');
      assert.equal(seededPool.environments.length, 3);
      assert.equal(seededPool.accountIds.length, 4);

      paths.withWorkspace(complexRoot, () => {
        projects.createProject('复杂组件验收项目', complexSys.origin, '中台', COMPLEX_PROJ, complexRoot);
      });
      seedThreeEnvsAndFourRoles(complexRoot, COMPLEX_PROJ, complexSys, 'plat-complex');

      paths.withWorkspace(aiRoot, () => {
        projects.createProject('异步流式验收项目', aiSys.origin, '智能助手', AI_PROJ, aiRoot);
      });
      seedThreeEnvsAndFourRoles(aiRoot, AI_PROJ, aiSys, 'plat-aichat');

      // R2-R3: Verify Mock Jev local HTTP disambiguation + drive black-box Agents A01, A04, A07, A10
      let jevClicked = '';
      const jevOutcome = await jevExplore.explore({
        goal: '查看 ORD002 订单详情',
        cfg: { url: jevServer.url, key: jevServer.key, model: jevServer.model, auto: true },
        exec: async (cmd) => {
          await Promise.resolve();
          if (cmd[0] === 'snapshot') {
            return {
              ok: true,
              data: {
                origin: `${ecomSys.origin}/app`,
                snapshot: jevClicked
                  ? '- heading "详情 [ORD002]" [ref=e50]'
                  : '- row "ORD001 待支付":\n  - button "查看详情" [ref=e11]\n- row "ORD002 已支付":\n  - button "查看详情" [ref=e22]',
              },
            };
          }
          if (cmd[0] === 'click') jevClicked = cmd[1] ?? '';
          return { ok: true, data: {} };
        },
      });
      assert.equal(jevOutcome.status, 'done');
      assert.equal(jevClicked, '@e22');
      assert.ok(jevServer.requests.length >= 1);

      // A04 pre-snapshot guessing guard on Cordis simulator (zero draft pollution)
      const a04BareGuess = await managedSim.callTool('autoskill_browser', { args: ['click', 'e12'] });
      const a04TestIdGuess = await managedSim.callTool('autoskill_browser', {
        args: ['click', 'testid=mock-guess-btn'],
      });
      assert.equal(a04BareGuess.ok, false);
      assert.equal(a04TestIdGuess.ok, false);
      assert.equal(a04BareGuess.code, 'validation_error');

      // Pre-create independent API agent profile projects in managedRoot
      paths.withWorkspace(managedRoot, () => {
        for (const profileId of ['A01', 'A07', 'A10']) {
          const agentProjId = `proj-agent-${profileId.toLowerCase()}`;
          projects.createProject(`${profileId} 黑盒画像项目`, ecomSys.origin, '电商', agentProjId, managedRoot);
        }
        projects.createProject('A08 并发画像项目', ecomSys.origin, '电商', 'proj-agent-a08', managedRoot);
      });

      const runSimpleApiProfile = async (profileId: string, idx: number) => {
        const agentProjId = `proj-agent-${profileId.toLowerCase()}`;
        const subSim = managedSim.spawnSubagent(`runner-${profileId.toLowerCase()}-${idx}`);
        const bindRes = await subSim.callTool('autoskill_task', {
          operation: 'binding.put',
          request_id: `bind-init-${profileId.toLowerCase()}`,
          payload: {
            project_id: agentProjId,
            label: `${profileId} 绑定上下文`,
          },
        });
        assert.equal(bindRes.ok, true, bindRes.text);
        const brief = {
          ...ecomSys.toTaskBrief({ role: 'operator' }),
          projectId: agentProjId,
          apiCases: [
            {
              method: 'GET',
              path: '/api/health',
              title: `${profileId}_健康探针契约核验`,
              assertions: { status: 200, json_equals: { '/ok': true } },
            },
          ],
        };
        const profOut = await runAgentProfile({
          profileId,
          simulator: subSim,
          taskBrief: brief,
          mode: 'api',
          seed: 20261213 + idx,
        });
        assert.equal(profOut.ok, true, `${profileId} failed: ${JSON.stringify(profOut)}`);
        assert.equal(profOut.completedPhase, 'COMPLETED');
        assert.equal(profOut.draftPolluted, false);
        if (profileId === 'A07') assert.ok(profOut.compactionsRecovered >= 1);
        if (profileId === 'A10') assert.ok(profOut.errorsSelfCorrected >= 1);
        return profOut;
      };

      const runA08Profile = async () => {
        const a08SubSim = managedSim.spawnSubagent('runner-a08-concurrent');
        const a08Bind = await a08SubSim.callTool('autoskill_task', {
          operation: 'binding.put',
          request_id: 'bind-init-a08',
          payload: { project_id: 'proj-agent-a08', label: 'A08 并发绑定' },
        });
        assert.equal(a08Bind.ok, true, a08Bind.text);
        const a08Out = await runAgentProfile({
          profileId: 'A08',
          simulator: a08SubSim,
          taskBrief: {
            ...ecomSys.toTaskBrief({ role: 'admin' }),
            projectId: 'proj-agent-a08',
            subagentCount: 3,
            apiCases: [
              {
                method: 'GET',
                path: '/api/items?page=1&limit=4',
                title: 'A08_多智能体并发分页读取核验',
                headers: { Authorization: `Bearer ${ecomSys.accounts.admin.token}` },
                assertions: { status: 200, json_equals: { '/ok': true } },
              },
            ],
          },
          mode: 'api',
          seed: 20261220,
        });
        assert.equal(a08Out.ok, true);
        assert.equal(a08Out.draftPolluted, false);
        assert.ok(a08Out.submittedCaseIds.length >= 4);
        return a08Out;
      };

      // Freeze deterministic test designs across all 3 representative Mock systems
      const ecomCases = buildEcommerceSuite(ecomSys);
      const complexCases = buildComplexUiSuite(complexSys);
      const aiCases = buildAiChatSuite(aiSys);

      const frozenEcom = freezeFormalProjectCases(ecomRoot, ECOM_PROJ, 'F-ECOM-CORE', '星选电商核心交易', ecomCases, 'REQ-ECOM-R12');
      freezeFormalProjectCases(complexRoot, COMPLEX_PROJ, 'F-CPLX-CORE', '复杂组件联动', complexCases, 'REQ-CPLX-R12');
      freezeFormalProjectCases(aiRoot, AI_PROJ, 'F-AI-CORE', '异步流式对话', aiCases, 'REQ-AI-R12');
      paths.withWorkspace(ecomRoot, () => projects.setAuth(ECOM_PROJ, { ui_case: 'TC-UI-101' }, ecomRoot));
      paths.withWorkspace(complexRoot, () => projects.setAuth(COMPLEX_PROJ, { ui_case: 'TC-UI-201' }, complexRoot));
      paths.withWorkspace(aiRoot, () => projects.setAuth(AI_PROJ, { ui_case: 'TC-UI-301' }, aiRoot));
      assert.equal(frozenEcom.phase, 'READY');

      // R4-R6: serialize cold replay runs so global AUTOSKILL_CASE_SKILL never leaks across projects
      const r6Ecom = await executeColdReplayRun(ecomRoot, ECOM_PROJ, ecomCases.map((c) => c.id), 'mixed');
      const r6Complex = await executeColdReplayRun(complexRoot, COMPLEX_PROJ, complexCases.map((c) => c.id), 'ui');
      const r6Ai = await executeColdReplayRun(aiRoot, AI_PROJ, aiCases.map((c) => c.id), 'ui');

      // API agent profiles (A01/A07/A10 serialized, then A08) share managedSim/managedRoot and run without AUTOSKILL_CASE_SKILL mutated
      for (const [idx, profileId] of (['A01', 'A07', 'A10'] as const).entries()) {
        await runSimpleApiProfile(profileId, idx);
      }
      await runA08Profile();

      assert.equal(r6Ecom.rows.length, 6);
      assert.equal(r6Ecom.rows.every((r) => r.status === 'Pass'), true, JSON.stringify(r6Ecom.rows));
      assert.equal(r6Complex.rows.length, 2);
      assert.equal(r6Complex.rows.every((r) => r.status === 'Pass'), true, JSON.stringify(r6Complex.rows));
      assert.equal(r6Ai.rows.length, 2);
      assert.equal(r6Ai.rows.every((r) => r.status === 'Pass'), true, JSON.stringify(r6Ai.rows));

      // R7: Switch environment/account & exclusive account leasing
      const switchedCfg = projects.updateProject(
        ECOM_PROJ,
        {
          active_environment_id: 'env-staging',
          active_account_id: `acc-${ECOM_PROJ}-admin`,
        },
        ecomRoot,
      );
      assert.equal(switchedCfg.active_environment_id, 'env-staging');
      const r7ApiSwitch = await executeColdReplayRun(ecomRoot, ECOM_PROJ, ['TC-API-104'], 'api');
      assert.equal(r7ApiSwitch.rows[0]?.status, 'Pass');
      const lease1 = platformAccounts.acquireAccountLease(ECOM_PROJ, 'conc-worker-1', { root: ecomRoot });
      const lease2 = platformAccounts.acquireAccountLease(ECOM_PROJ, 'conc-worker-2', { root: ecomRoot });
      assert.equal(lease1.leased, true);
      assert.equal(lease2.leased, true);
      assert.notEqual(lease1.account_id, lease2.account_id);
      platformAccounts.releaseAccountLease(ECOM_PROJ, 'conc-worker-1', { root: ecomRoot });
      platformAccounts.releaseAccountLease(ECOM_PROJ, 'conc-worker-2', { root: ecomRoot });
      projects.updateProject(
        ECOM_PROJ,
        {
          active_environment_id: 'env-test',
          active_account_id: '',
        },
        ecomRoot,
      );
    },
  );

  void test(
    'R8-R9: controllable business bug injection (stock_not_deducted + soft_200_error), P4 verifyDefectDetectionMatrix, and zero-code-change recovery',
    { skip: !HAS_CHROMIUM && '需安装 Chromium' },
    async () => {
      // R8: Enable business defects and run regression
      ecomSys.reset({ clearBugs: true });
      ecomSys.setBugs(['stock_not_deducted', 'soft_200_error']);

      const r8Run = await executeColdReplayRun(
        ecomRoot,
        ECOM_PROJ,
        ['TC-UI-102', 'TC-API-103', 'TC-API-105', 'TC-API-104'],
        'mixed',
        false,
      );
      r8Results = r8Run.rows;
      r8AuditState = ecomSys.getAuditState();

      assert.ok((r8AuditState.faultHitCount.stock_not_deducted ?? 0) >= 1);
      assert.ok((r8AuditState.faultHitCount.soft_200_error ?? 0) >= 1);

      const r8ApiStock = r8Results.find((r) => r.case_id === 'TC-API-103');
      const r8ApiSoft = r8Results.find((r) => r.case_id === 'TC-API-105');
      const r8UiClean = r8Results.find((r) => r.case_id === 'TC-UI-102');
      const r8ApiClean = r8Results.find((r) => r.case_id === 'TC-API-104');

      assert.equal(r8ApiStock?.status, 'Fail');
      assert.equal(r8ApiStock?.category, 'assertion_failed');
      assert.equal(r8ApiSoft?.status, 'Fail');
      assert.equal(r8ApiSoft?.category, 'assertion_failed');
      assert.equal(r8UiClean?.status, 'Pass');
      assert.equal(r8ApiClean?.status, 'Pass');

      // R9: Disable defects with ZERO case code change and verify 100% Pass differential recovery
      ecomSys.reset({ clearBugs: true });
      beforeCleanAudit = ecomSys.getAuditState();

      const r9Run = await executeColdReplayRun(
        ecomRoot,
        ECOM_PROJ,
        ['TC-UI-101', 'TC-UI-102', 'TC-UI-103', 'TC-API-103', 'TC-API-105', 'TC-API-104'],
        'mixed',
        true,
      );
      finalCleanRunId = r9Run.runId;
      r9Results = r9Run.rows;
      afterCleanAudit = ecomSys.getAuditState();

      assert.equal(r9Results.length, 6);
      assert.equal(r9Results.every((r) => r.status === 'Pass'), true, JSON.stringify(r9Results));

      const defectMatrix = verifyDefectDetectionMatrix({
        bugIds: ['stock_not_deducted', 'soft_200_error'],
        r8AuditState,
        r8Results,
        r9Results,
        impactedCaseIdsByBug: IMPACTED_BY_BUG,
      });
      assert.equal(defectMatrix.ok, true, JSON.stringify(defectMatrix));
      assert.equal(defectMatrix.tpr, 1);
      assert.equal(defectMatrix.fpr, 0);
      assert.deepEqual(defectMatrix.scriptFragilityFailures, []);
      assert.deepEqual(defectMatrix.falseAlarms, []);
    },
  );

  void test(
    'R10-R12: HTTP 503 / host compaction / killAndRespawnDashboard resilience, formal 14-column .xlsx export & P4 verifySystemInvariants master verdict',
    { skip: !HAS_CHROMIUM && '需安装 Chromium' },
    async () => {
      // R10a: HTTP 503 transient fault injection & recovery on target Mock system and Mock Jev
      ecomSys.setFaults({ next503Count: 1 });
      const faultedResp = await fetch(`${ecomSys.origin}/api/health`);
      assert.equal(faultedResp.status, 503);
      const recoveredResp = await fetch(`${ecomSys.origin}/api/health`);
      assert.equal(recoveredResp.status, 200);

      jevServer.setFault({ status: 503, times: 1 });
      const jev503 = await fetch(jevServer.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jevServer.key}`,
        },
        body: JSON.stringify({ questions: { next: { criteria: { DONE: '完成' } } } }),
      });
      assert.equal(jev503.status, 503);
      const jev200 = await fetch(jevServer.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jevServer.key}`,
        },
        body: JSON.stringify({ questions: { next: { criteria: { DONE: '完成' } } } }),
      });
      assert.equal(jev200.status, 200);

      // R10b: Host context compaction checkpoint recovery
      const r10Bind = await managedSim.callTool('autoskill_task', {
        operation: 'binding.put',
        request_id: 'r10-bind-put',
        payload: {
          project_id: 'proj-agent-a01',
          label: 'R10 压缩恢复绑定验证',
        },
      });
      assert.equal(r10Bind.ok, true, r10Bind.text);
      const compactInfo = managedSim.triggerHostCompaction({
        keepRecentNodes: 0,
        newUsedTokens: 14_000,
      });
      assert.equal(compactInfo.retainedNodes, 0);
      const preStepAfterCompact = await managedSim.runPreStep({ turn: 99 });
      assert.equal(preStepAfterCompact.hasCompactionRecovery, true);
      assert.match(preStepAfterCompact.text, /\[压缩恢复状态\]/);

      // R10c: Kill and respawn managed Dashboard subprocess & verify seamless recovery
      const pidBefore = managedSim.pid;
      const respawned = await managedSim.killAndRespawnDashboard();
      assert.equal(respawned.respawnCount, 1);
      assert.notEqual(respawned.pid, pidBefore);

      const statusHttp = await fetch(`${managedSim.origin}/api/status`);
      assert.equal(statusHttp.status, 200);
      const statusBody = (await statusHttp.json()) as { name?: string };
      assert.equal(statusBody.name, 'autoSkill');
      const ctxAfterRespawn = await managedSim.callTool('autoskill_read', {
        resource: 'context',
      });
      assert.equal(ctxAfterRespawn.ok, true);

      // R11-R12: Export formal 14-column .xlsx workbook & invoke P4 verifySystemInvariants master oracle
      const xlsxPath = join(ecomRoot, '.local', 'runs', finalCleanRunId, 'r12-formal-delivery.xlsx');
      const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
      process.env.AUTOSKILL_CASE_SKILL = join(ecomRoot, 'case-sheet');
      try {
        paths.withWorkspace(ecomRoot, () => {
          const deliverySnap = taskReportData.projectDeliverySnapshot(ECOM_PROJ, {
            includeCandidates: false,
            root: ecomRoot,
          });
          const reportReceipt = reporting.writeTask(deliverySnap, xlsxPath);
          assert.equal(reportReceipt.cases, 6);
        });
      } finally {
        if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
        else {
          process.env.AUTOSKILL_CASE_SKILL = prevSheet;
        }
      }

      const isolationSnapshots = [
        {
          projectId: ECOM_PROJ,
          tenantId: ecomSys.accounts.operator.tenantId,
          dataDir: ecomRoot,
          sessionCookies: [`mock_ecom_tok=${ecomSys.accounts.operator.token}`],
          caseIds: paths.withWorkspace(ecomRoot, () => projects.cases(ECOM_PROJ, { root: ecomRoot }).map((c) => c.id)),
          auditState: afterCleanAudit,
        },
        {
          projectId: COMPLEX_PROJ,
          tenantId: complexSys.accounts.operator.tenantId,
          dataDir: complexRoot,
          sessionCookies: [`mock_cplx_tok=${complexSys.accounts.operator.token}`],
          caseIds: paths.withWorkspace(complexRoot, () => projects.cases(COMPLEX_PROJ, { root: complexRoot }).map((c) => c.id)),
          auditState: complexSys.getAuditState(),
        },
        {
          projectId: AI_PROJ,
          tenantId: aiSys.accounts.operator.tenantId,
          dataDir: aiRoot,
          sessionCookies: [`mock_ai_tok=${aiSys.accounts.operator.token}`],
          caseIds: paths.withWorkspace(aiRoot, () => projects.cases(AI_PROJ, { root: aiRoot }).map((c) => c.id)),
          auditState: aiSys.getAuditState(),
        },
      ];

      const masterVerdict = verifySystemInvariants({
        requireAll: true,
        scanReport,
        beforeAudit: beforeCleanAudit,
        afterAudit: afterCleanAudit,
        workspaceRoot: ecomRoot,
        projectId: ECOM_PROJ,
        runId: finalCleanRunId,
        isolationSnapshots,
        bugIds: ['stock_not_deducted', 'soft_200_error'],
        r8AuditState,
        r8Results,
        r9Results,
        impactedCaseIdsByBug: IMPACTED_BY_BUG,
        workbookPath: xlsxPath,
      });

      assert.equal(masterVerdict.ok, true, JSON.stringify(masterVerdict, null, 2));
      assert.equal(masterVerdict.staticDenominators?.ok, true);
      assert.equal(masterVerdict.domainConservation?.ok, true);
      assert.equal(masterVerdict.noFalsePass?.ok, true);
      assert.equal(masterVerdict.noFalsePass?.falsePassCount, 0);
      assert.equal(masterVerdict.noFalsePass?.duplicateSubmissionCount, 0);
      assert.equal(masterVerdict.crossProjectIsolation?.ok, true);
      assert.equal(masterVerdict.crossProjectIsolation?.crossProjectContaminationCount, 0);
      assert.equal(masterVerdict.defectDetectionMatrix?.ok, true);
      assert.equal(masterVerdict.workbookEvidenceParity?.ok, true);
      assert.ok(masterVerdict.workbookEvidenceParity?.checkedScreenshots >= 3);
      assert.equal(masterVerdict.workbookEvidenceParity?.missingOrEmptyScreenshots.length, 0);
    },
  );
});
