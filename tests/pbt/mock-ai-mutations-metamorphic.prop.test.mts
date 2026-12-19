import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe } from 'node:test';
import { gen, property, registerProfile } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import * as candidatePublication from '../../skills/autoskill/app/autoskill/candidate-publication.mts';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import {
  generatePairwiseCombinations,
  verifyAllTuplesCovered,
} from '../../skills/autoskill/app/autoskill/design/pairwise.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as executionRequests from '../../skills/autoskill/app/autoskill/execution-requests.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { parseSnapshotControls } from '../support/mock-ai/agent-profiles.mts';
import {
  assertSnapshotJsonValue,
  createCordisSimulator,
} from '../support/mock-ai/cordis-simulator.mts';
import {
  CLICK_VARIANTS,
  generateSubSchemaCoveringArrays,
  generateToolMutations,
  MUTATION_CLASSES,
} from '../support/mock-ai/parameter-mutator.mts';
import { startMockSystem } from '../support/mock-systems/factory.mts';
import { verifyCrossProjectIsolation } from '../support/oracles/independent-oracle.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

const CHROMIUM_BIN = chrome();
const HAS_CHROMIUM = Boolean(CHROMIUM_BIN && existsSync(CHROMIUM_BIN));
const GUARD_LIVE_SESSION = 'pbt-guard-live-sess';
const HEAVY_METAMORPHIC_PROFILE = 'metamorphic-heavy';
registerProfile(
  HEAVY_METAMORPHIC_PROFILE,
  {
    slowCaseMs: 60_000,
    totalGenerationTimeoutMs: 120_000,
  },
  'pr',
);

interface MockAccount {
  username: string;
  password: string;
  token: string;
  tenantId?: string;
}

interface MockAuditState {
  writeLog: unknown[];
  recordsCount: number;
  currentTotals: unknown;
}

interface MockSystemInstance {
  origin: string;
  accounts: { operator: MockAccount };
  getAuditState(): MockAuditState;
  reset(opts?: { clearBugs?: boolean }): void;
  close(): Promise<void>;
}

interface ToolCallOutcome {
  ok: boolean;
  code?: string;
  text?: string;
  value?: {
    code?: string;
    snapshot?: string;
    error?: { code?: string };
    data?: {
      snapshot?: string;
      published_ids?: string[];
      run_ids?: string[];
      status?: string;
      request_state?: string;
    };
  };
}

interface CordisSubagent {
  agent: unknown;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome>;
}

interface CordisSimInstance {
  service: {
    buildBrowserRequest(agent: unknown, req: Record<string, unknown>): { body: { session: string } };
  };
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome>;
  spawnSubagent(id: string): CordisSubagent;
  close(): Promise<void>;
}

interface TestServerInstance {
  baseUrl: string;
  close(): Promise<void>;
}

interface SharedGuardContext {
  root: string;
  mockSys: MockSystemInstance;
  mr4Alpha: MockSystemInstance;
  mr4Beta: MockSystemInstance;
  server: TestServerInstance;
  sim: CordisSimInstance;
  frozenProj: string;
  unfrozenProj: string;
}

interface TenantWorkloadSpec {
  sys: MockSystemInstance;
  projectId: string;
  orderTitle: string;
  amount: number;
  qty: number;
  idemKey: string;
}

interface MutableCaseRecord {
  id?: string;
  created_at?: unknown;
  updated_at?: unknown;
  kind?: string;
  module?: string;
  priority?: string;
  method?: string;
  requirement_ids?: string[];
  extensions?: {
    internal_id?: unknown;
    design_binding?: {
      project_id?: string;
      design_hash?: string;
      case_id?: string;
      design_id?: string;
      scenario_id?: string;
      bound_at?: unknown;
    };
    automation?: {
      actions?: Array<{ action: string; value?: unknown }>;
      assertions?: Array<{ assertion: string; expected?: unknown }>;
    };
  };
  [key: string]: unknown;
}

interface SubSchemaTable {
  rows: Array<Record<string, unknown>>;
  parameters: Array<{ name: string; values: unknown[] }>;
  toolCalls: Array<{ args: unknown }>;
}

const createSim = createCordisSimulator as (opts: {
  workspace: string;
  origin?: string | null;
  sessionId?: string | null;
}) => Promise<CordisSimInstance>;

const queueFlowTyped = queueFlow as (
  projectId: string,
  caseIds: string[],
  runnerName: string,
  opts?: { mode?: string; parallel?: number; pool?: boolean; headed?: boolean },
) => Promise<Array<{ id: string }>>;

const verifyIsolationTyped = verifyCrossProjectIsolation as (
  snapshots: unknown[],
) => { ok: boolean; crossProjectContaminationCount: number; crossTenantLeakCount: number };

const startExecRequest = executionRequests.start as (
  scope: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
  opts: { jobs: { ensureWorker: () => { status: string } }; root: string },
) => Promise<{ payload_hash: string; run_id: string }>;

function makeSeededPermuter(seed: number): () => number {
  let state = (Number(seed) >>> 0) || 20261213;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function permuteObjectKeysDeep(value: unknown, rng: () => number): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => permuteObjectKeysDeep(item, rng));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source);
  for (let i = keys.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = keys[i];
    const swap = keys[j];
    if (tmp !== undefined && swap !== undefined) {
      keys[i] = swap;
      keys[j] = tmp;
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    out[key] = permuteObjectKeysDeep(source[key], rng);
  }
  return out;
}

function stripIdentityVolatileFields(caseObj: unknown): MutableCaseRecord {
  const clone = structuredClone(caseObj) as MutableCaseRecord;
  Reflect.deleteProperty(clone, 'id');
  Reflect.deleteProperty(clone, 'created_at');
  Reflect.deleteProperty(clone, 'updated_at');
  if (clone.extensions && typeof clone.extensions === 'object') {
    Reflect.deleteProperty(clone.extensions, 'internal_id');
    if (clone.extensions.design_binding && typeof clone.extensions.design_binding === 'object') {
      Reflect.deleteProperty(clone.extensions.design_binding, 'case_id');
      Reflect.deleteProperty(clone.extensions.design_binding, 'design_id');
      Reflect.deleteProperty(clone.extensions.design_binding, 'scenario_id');
      Reflect.deleteProperty(clone.extensions.design_binding, 'bound_at');
    }
  }
  return clone;
}

function freezeSingleApiDesign(root: string, projectId: string, caseIds: string[], taskId = 'default') {
  const cases = caseIds.map((cid, idx) => ({
    case_id: cid,
    id: cid,
    feature_id: 'F-PBT-01',
    scenario_id: `S-PBT-${idx + 1}`,
    module: '订单接口',
    title: `验证订单接口场景_${cid}`,
    preconditions: '服务在线',
    steps: ['发起订单接口调用'],
    expected: ['接口返回预期状态与载荷'],
  }));
  return paths.withWorkspace(root, () =>
    testingMod.freezeDesignPlan(
      projectId,
      {
        features: [{ feature_id: 'F-PBT-01', id: 'F-PBT-01', module: '订单接口', name: '订单核验' }],
        cases,
      },
      { taskId, session: taskId, root },
    ),
  );
}

function matchesExcludeRule(row: Record<string, unknown>, rule: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(rule)) {
    if (!Object.hasOwn(row, key)) return false;
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false;
    } else if (row[key] !== expected) {
      return false;
    }
  }
  return true;
}

function extractSubSchemaExcludeRules(tableName: string): Array<Record<string, unknown>> {
  if (tableName === 'browser_snapshot_slice') {
    return [
      { view_mode: 'full', filter_mode: ['grep_cn', 'grep_role'] },
      { view_mode: 'full', window_offset: [40, 160] },
    ];
  }
  if (tableName === 'case_submit_ui_create') {
    return [
      { case_role: 'as_login', outcome_mode: 'product_bug' },
      { case_role: 'as_login', scope_binding: 'checklist_item' },
    ];
  }
  if (tableName === 'case_submit_api_create') {
    return [
      { http_method: 'GET', body_kind: ['json_object', 'form_urlencoded'] },
      { http_method: 'GET', risk_level: ['write', 'delete'] },
      { http_method: 'GET', expected_status: 201 },
      { http_method: 'POST', risk_level: 'read' },
      { http_method: 'PUT', risk_level: 'read' },
      { http_method: 'DELETE', risk_level: ['read', 'write'] },
      { http_method: 'DELETE', expected_status: 201 },
    ];
  }
  return [];
}

async function createIsolatedWorkspaceDir(prefix: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'case-sheet'), { recursive: true });
  database.init(dir);
  await Promise.resolve();
  return dir;
}

function projectUiSemanticCore(caseDef: MutableCaseRecord) {
  const auto = caseDef?.extensions?.automation ?? {};
  const actions = (auto.actions ?? [])
    .filter((step) => step.action !== 'goto')
    .map((step) => ({
      action: step.action,
      value: step.value ?? null,
    }));
  const assertions = (auto.assertions ?? []).map((step) => ({
    assertion: step.assertion,
    expected: step.expected ?? null,
  }));
  return {
    kind: caseDef.kind,
    module: caseDef.module,
    priority: caseDef.priority,
    actionsCount: actions.length,
    actions,
    assertions,
  };
}

function extractSnapshotText(res: ToolCallOutcome): string {
  return String(res?.value?.data?.snapshot ?? res?.value?.snapshot ?? '');
}

async function runDshRecordedSubmission(mockSys: MockSystemInstance, keyword: string, ordinal: string) {
  const safeOrdinal = String(ordinal).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const root = await createIsolatedWorkspaceDir('as-mr3-dsh-');
  const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_CASE_SKILL = join(root, 'case-sheet');
  const server = (await startTestServer(root)) as TestServerInstance;
  const sim = await createSim({
    workspace: root,
    origin: server.baseUrl,
    sessionId: `mr3-dsh-sess-${safeOrdinal}`,
  });
  try {
    const projectId = `proj-mr3-w1-${safeOrdinal}`;
    paths.withWorkspace(root, () => {
      projects.createProject('MR3 DSH 录制商城', mockSys.origin, '电商', projectId, root);
    });
    const acc = mockSys.accounts.operator;

    const openRes = await sim.callTool('autoskill_browser', {
      args: ['open', `${mockSys.origin}/login`],
      headed: false,
      project_id: projectId,
    });
    assert.equal(openRes.ok, true, openRes.text);

    const loginSnap = await sim.callTool('autoskill_browser', {
      args: ['snapshot', '--full'],
      headed: false,
    });
    const loginControls = parseSnapshotControls(extractSnapshotText(loginSnap));
    const userRef = loginControls.find((c) => c.role === 'textbox' && c.label.includes('账号'))?.target;
    const passRef = loginControls.find((c) => c.role === 'textbox' && c.label.includes('密码'))?.target;
    const btnRef = loginControls.find((c) => c.role === 'button' && c.label.includes('登录'))?.target;
    assert.ok(userRef && passRef && btnRef, 'expected login refs in snapshot');

    await sim.callTool('autoskill_task', {
      operation: 'design.append',
      request_id: `mr3-design-${safeOrdinal}`,
      payload: {
        project_id: projectId,
        features: [{ feature_id: 'F-SEARCH', module: '订单检索', name: '关键字检索订单' }],
        cases: [
          {
            case_id: 'TC-UI-002',
            feature_id: 'F-SEARCH',
            scenario_id: 'S-SEARCH-01',
            module: '订单检索',
            title: `检索关键字_${keyword}`,
            preconditions: '已登录电商工作台',
            steps: [`输入检索词 ${keyword} 并点击查询`],
            expected: [`列表区域包含单号 ${keyword}`],
          },
        ],
      },
    });
    const rev = await sim.callTool('autoskill_task', {
      operation: 'design.review',
      request_id: `mr3-freeze-${safeOrdinal}`,
      payload: { project_id: projectId, freeze: true },
    });
    assert.equal(rev.ok, true);

    await sim.callTool('autoskill_browser', { args: ['fill', userRef, acc.username] });
    await sim.callTool('autoskill_browser', { args: ['fill', passRef, acc.password] });
    await sim.callTool('autoskill_browser', { args: ['click', btnRef] });
    await sim.callTool('autoskill_browser', { args: ['assert', 'contains', 'css=h1', '星选电商'] });
    const loginSub = await sim.callTool('autoskill_task', {
      operation: 'case.submit',
      request_id: `mr3-login-${safeOrdinal}`,
      payload: {
        project_id: projectId,
        as_login: true,
        wait_seconds: 30,
        allow_in_process_fallback: true,
        module: '登录认证',
        title: '验证运营账号登录工作台',
        steps: ['输入运营账号与密码并点击登录系统'],
        expected: ['成功进入星选电商工作台'],
      },
    });
    assert.equal(loginSub.ok, true, loginSub.text);

    const appSnap = await sim.callTool('autoskill_browser', { args: ['snapshot', '--full'] });
    const appControls = parseSnapshotControls(extractSnapshotText(appSnap));
    const searchRef = appControls.find((c) => c.role === 'textbox' && c.label.includes('搜索'))?.target;
    const queryBtnRef = appControls.find((c) => c.role === 'button' && c.label === '查询')?.target;
    assert.ok(searchRef && queryBtnRef, 'expected search input and query button refs');

    await sim.callTool('autoskill_browser', { args: ['fill', searchRef, keyword] });
    await sim.callTool('autoskill_browser', { args: ['click', queryBtnRef] });
    await sim.callTool('autoskill_browser', {
      args: ['assert', 'contains', 'testid=entity-table', keyword],
    });

    const bizSub = await sim.callTool('autoskill_task', {
      operation: 'case.submit',
      request_id: `mr3-biz-${safeOrdinal}`,
      payload: {
        project_id: projectId,
        case_id: 'TC-UI-002',
        module: '订单检索',
        priority: 'P1',
        title: `检索关键字_${keyword}`,
        steps: [`在搜索框输入 ${keyword} 并点击查询按钮`],
        expected: [`业务主数据表包含目标单号 ${keyword}`],
        wait_seconds: 30,
        allow_in_process_fallback: true,
      },
    });
    await sim.callTool('autoskill_browser', { args: ['close'] });
    assert.equal(bizSub.ok, true, bizSub.text);
    const dshData: { published_ids?: string[]; run_ids?: string[] } = bizSub.value?.data ?? {};
    const publishedIds = dshData.published_ids ?? [];
    assert.equal(
      publishedIds.includes('TC-UI-002'),
      true,
      `expected TC-UI-002 in published_ids, got ${JSON.stringify(dshData)}`,
    );

    const caseId = 'TC-UI-002';
    const saved = paths.withWorkspace(root, () => projects.getCase(projectId, caseId, root)) as MutableCaseRecord;
    const replayRow = paths.withWorkspace(root, () =>
      caseSubmission.replayRow(dshData.run_ids, caseId, { root }),
    );
    return { status: 'published', replayStatus: replayRow?.status, core: projectUiSemanticCore(saved) };
  } finally {
    await sim.close();
    await server.close();
    if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else process.env.AUTOSKILL_CASE_SKILL = prevSheet;
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runCliDeclarativeSubmission(mockSys: MockSystemInstance, keyword: string, ordinal: string) {
  const safeOrdinal = String(ordinal).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const root = await createIsolatedWorkspaceDir('as-mr3-cli-');
  const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_CASE_SKILL = join(root, 'case-sheet');
  try {
    const projectId = `proj-mr3-w2-${safeOrdinal}`;
    const acc = mockSys.accounts.operator;
    paths.withWorkspace(root, () => {
      projects.createProject('MR3 CLI 声明商城', mockSys.origin, '电商', projectId, root);
      testingMod.freezeDesignPlan(
        projectId,
        {
          features: [{ feature_id: 'F-SEARCH', module: '订单检索', name: '关键字检索订单' }],
          cases: [
            {
              case_id: 'TC-UI-002',
              feature_id: 'F-SEARCH',
              scenario_id: 'S-SEARCH-01',
              module: '订单检索',
              title: `检索关键字_${keyword}`,
              preconditions: '已登录电商工作台',
              steps: [`输入检索词 ${keyword} 并点击查询`],
              expected: [`列表区域包含单号 ${keyword}`],
            },
          ],
        },
        { taskId: 'default', session: 'default', root },
      );
    });

    const batchReceipt = await paths.withWorkspace(root, () =>
      caseSubmission.submit(
        projectId,
        [
          {
            kind: 'ui',
            as_login: true,
            module: '登录认证',
            title: '验证运营账号登录工作台',
            preconditions: '电商系统在线且运营测试账号可用',
            start_url: `${mockSys.origin}/login`,
            actions: [
              { action: 'fill', target: 'label=账号', value: acc.username },
              { action: 'fill', target: 'label=密码', value: acc.password },
              { action: 'click', target: 'button=登录系统' },
            ],
            assertions: [{ assertion: 'contains', target: 'css=h1', expected: '星选电商' }],
            steps: ['输入运营账号与密码并点击登录系统'],
            expected: ['成功进入星选电商工作台'],
          },
          {
            kind: 'ui',
            case_id: 'TC-UI-002',
            module: '订单检索',
            priority: 'P1',
            title: `检索关键字_${keyword}`,
            preconditions: '已登录星选电商订单工作台',
            start_url: `${mockSys.origin}/app`,
            actions: [
              { action: 'fill', target: 'label=搜索关键字', value: keyword },
              { action: 'click', target: 'button=查询' },
            ],
            assertions: [{ assertion: 'contains', target: 'testid=entity-table', expected: keyword }],
            steps: [`在搜索框输入 ${keyword} 并点击查询按钮`],
            expected: [`业务主数据表包含目标单号 ${keyword}`],
          },
        ],
        { waitSeconds: 45, allowInProcessFallback: true, headed: false, root },
      ),
    );
    const cliPublished = Array.isArray(batchReceipt.published_ids) ? (batchReceipt.published_ids as string[]) : [];
    assert.equal(cliPublished.includes('TC-UI-002'), true);

    const saved = paths.withWorkspace(root, () => projects.getCase(projectId, 'TC-UI-002', root)) as MutableCaseRecord;
    const replayRow = paths.withWorkspace(root, () =>
      caseSubmission.replayRow(batchReceipt.run_ids as string[] | null | undefined, 'TC-UI-002', { root }),
    );
    return { status: 'published', replayStatus: replayRow?.status, core: projectUiSemanticCore(saved) };
  } finally {
    if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else process.env.AUTOSKILL_CASE_SKILL = prevSheet;
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runTenantProjectWorkload({ sys, projectId, orderTitle, amount, qty, idemKey }: TenantWorkloadSpec) {
  const root = await createIsolatedWorkspaceDir(`as-mr4-${projectId}-`);
  try {
    const token = sys.accounts.operator.token;
    paths.withWorkspace(root, () => {
      projects.createProject(`租户项目_${projectId}`, sys.origin, '多租户', projectId, root);
    });
    freezeSingleApiDesign(root, projectId, ['TC-API-001', 'TC-API-002']);

    const staged = await paths.withWorkspace(root, () =>
      caseSubmission.submit(
        projectId,
        [
          {
            kind: 'api',
            no_login: true,
            case_id: 'TC-API-001',
            module: '订单接口',
            title: `创建租户单据_${orderTitle}`,
            method: 'POST',
            path: '/api/items',
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Idempotency-Key': idemKey,
            },
            json: { title: orderTitle, amount, quantity: qty },
            assertions: { status: 201, json_equals: { '/ok': true } },
            steps: ['调用创建单据接口写入新记录'],
            expected: ['返回 201 且单据落库'],
          },
          {
            kind: 'api',
            no_login: true,
            case_id: 'TC-API-002',
            module: '订单接口',
            title: `查询租户单据列表_${projectId}`,
            method: 'GET',
            path: '/api/items?page=1&limit=5',
            headers: { Authorization: `Bearer ${token}` },
            assertions: { status: 200, json_equals: { '/ok': true } },
            steps: ['调用单据列表接口校验租户可见范围'],
            expected: ['返回 200 且列表查询成功'],
          },
        ],
        { deferVerify: true, root },
      ),
    );
    const builtCases = paths.withWorkspace(root, () =>
      candidatePublication.read(String(staged.candidate_id), root).cases,
    );
    paths.withWorkspace(root, () => projects.saveCases(projectId, builtCases, { root }));
    const caseIds = builtCases.map((c) => c.id);
    const [run] = await paths.withWorkspace(root, () =>
      queueFlowTyped(projectId, caseIds, 'playwright', { mode: 'api', headed: false }),
    );
    assert.ok(run, 'expected queued run');
    await paths.withWorkspace(root, () => runner.execute(run.id));
    const resultRows = paths.withWorkspace(root, () =>
      database.rows(
        'SELECT case_id, status FROM results WHERE run_id = ? AND prerequisite = 0',
        [run.id],
        root,
      ),
    );
    const passedCount = resultRows.filter((r) => r.status === 'Pass').length;
    const passRate = caseIds.length > 0 ? passedCount / caseIds.length : 0;

    return {
      projectId,
      tenantId: sys.accounts.operator.tenantId,
      sessionCookies: [`mock_tok_${projectId}=${token}`],
      caseIds: caseIds.map((id) => `${projectId}:${id}`),
      passRate,
      auditState: sys.getAuditState(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

describe('Layer 2 Tear PBT — 16-Class AI Parameter Mutations, IPO/IPOG-t Covering Arrays & 5 Metamorphic Relations', () => {
  let sharedGuardCtx: SharedGuardContext | null = null;
  let prevHeadedEnv: string | undefined;
  let prevBrowserEnv: string | undefined;

  before(async () => {
    prevHeadedEnv = process.env.AUTOSKILL_HEADED;
    prevBrowserEnv = process.env.AUTOSKILL_BROWSER;
    process.env.AUTOSKILL_HEADED = '0';
    process.env.AUTOSKILL_BROWSER = 'system';

    const root = await createIsolatedWorkspaceDir('as-pbt-guard-');
    const mockSys = (await startMockSystem('ecommerce', { seedCount: 12 })) as MockSystemInstance;
    const mr4Alpha = (await startMockSystem('ecommerce', { seedCount: 10 })) as MockSystemInstance;
    const mr4Beta = (await startMockSystem('multitenant-saas', { seedCount: 10 })) as MockSystemInstance;
    const server = (await startTestServer(root)) as TestServerInstance;
    const sim = await createSim({
      workspace: root,
      origin: server.baseUrl,
      sessionId: 'pbt-guard-host-session',
    });
    const frozenProj = 'proj-pbt-frozen';
    const unfrozenProj = 'proj-pbt-unfrozen';
    paths.withWorkspace(root, () => {
      projects.createProject('已冻结守卫项目', mockSys.origin, '电商', frozenProj, root);
      projects.createProject('未冻结守卫项目', mockSys.origin, '电商', unfrozenProj, root);
      testingMod.transitionLifecycle(unfrozenProj, testingMod.PHASES.DISCOVERING, {
        taskId: 'default',
        root,
      });
      testingMod.transitionLifecycle(unfrozenProj, testingMod.PHASES.DESIGNING, {
        taskId: 'default',
        root,
      });
    });
    freezeSingleApiDesign(root, frozenProj, ['TC-API-001']);

    if (HAS_CHROMIUM) {
      await sim.callTool('autoskill_browser', {
        args: ['open', `${mockSys.origin}/login`],
        session: GUARD_LIVE_SESSION,
        headed: false,
        project_id: frozenProj,
      });
    }
    sharedGuardCtx = { root, mockSys, mr4Alpha, mr4Beta, server, sim, frozenProj, unfrozenProj };
  });

  after(async () => {
    if (sharedGuardCtx) {
      if (HAS_CHROMIUM) {
        await sharedGuardCtx.sim
          .callTool('autoskill_browser', { args: ['close'], session: GUARD_LIVE_SESSION })
          .catch(() => null);
      }
      await sharedGuardCtx.sim.close();
      await sharedGuardCtx.server.close();
      await Promise.all([sharedGuardCtx.mockSys.close(), sharedGuardCtx.mr4Alpha.close(), sharedGuardCtx.mr4Beta.close()]);
      rmSync(sharedGuardCtx.root, { recursive: true, force: true, maxRetries: 4 });
    }
    if (prevHeadedEnv === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_HEADED');
    else process.env.AUTOSKILL_HEADED = prevHeadedEnv;
    if (prevBrowserEnv === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_BROWSER');
    else process.env.AUTOSKILL_BROWSER = prevBrowserEnv;
  });

  // -------------------------------------------------------------------------
  // PBT-1: 16 Mutation Classes (C01-C16) & 9 Click Boundary Guards
  // -------------------------------------------------------------------------
  propTest(
    'PBT-1a: generateToolMutations covers all 16 classes C01-C16 and all 9 CLICK_VARIANTS across arbitrary seeds',
    property(gen.int({ min: 1, max: 2_000_000_000 }), (seed, cx) => {
      const mutations = generateToolMutations({ seed, projectId: 'proj-mut-pbt' });
      assert.ok(mutations.length >= 60, `expected >= 60 mutations, got ${mutations.length}`);

      const expectedClasses = Object.keys(MUTATION_CLASSES);
      assert.equal(expectedClasses.length, 16);
      const seenClasses = new Set(mutations.map((m) => m.classId));
      for (const cls of expectedClasses) {
        assert.equal(seenClasses.has(cls), true, `missing mutation class ${cls} for seed=${seed}`);
      }

      assert.equal(CLICK_VARIANTS.length, 9);
      const seenClickVariants = new Set(mutations.map((m) => m.clickVariant).filter(Boolean));
      for (const variant of CLICK_VARIANTS) {
        assert.equal(
          seenClickVariants.has(variant.variantId),
          true,
          `missing click variant ${variant.variantId}`,
        );
        assertSnapshotJsonValue(variant.args);
      }

      for (const item of mutations) {
        if (item.args !== null) assertSnapshotJsonValue(item.args);
      }
      cx.collect(`mutations-${mutations.length}`);
    }).withOptions({ maxRuns: 50 }),
  );

  propTest(
    'PBT-1b: bare e12, empty target, trailing unknown flags, unknown verbs, unfrozen writes, and stale_ref 100% return structured errors with zero browserDraft or backend writeLog pollution',
    property(
      gen.constantFrom(
        'bare_ref',
        'empty_target',
        'missing_target',
        'trailing_flag',
        'unknown_verb',
        'unfrozen_write',
        ...(HAS_CHROMIUM ? ['stale_ref_unexposed', 'stale_ref_drifted'] : []),
      ),
      gen.int({ min: 2, max: 99 }),
      async (faultKind, refNum, cx) => {
        cx.collect(faultKind);
        const guardCtx = sharedGuardCtx;
        assert.ok(guardCtx, 'expected sharedGuardCtx to be initialized');
        const { root, mockSys, sim, frozenProj, unfrozenProj } = guardCtx;
        const isStaleCheck = faultKind.startsWith('stale_ref');
        const subId = `guard-sub-${faultKind}-${refNum}`;
        const sub = sim.spawnSubagent(subId);
        const browserSession = isStaleCheck
          ? GUARD_LIVE_SESSION
          : sim.service.buildBrowserRequest(sub.agent, { args: ['snapshot'] }).body.session;

        paths.withWorkspace(root, () => {
          browserDraft.updateRefs(
            browserSession,
            {
              url: `${mockSys.origin}/login`,
              full: true,
              snapshot: '- button "保存提交" [ref=e1]\n- button "查看详情" [ref=e10]',
              refs: {
                e1: { role: 'button', name: '保存提交' },
                e10: { role: 'button', name: '查看详情' },
              },
            },
            ['snapshot'],
            { root },
          );
          if (!isStaleCheck) {
            browserDraft.updateRefs(
              browserSession,
              {
                url: `${mockSys.origin}/app`,
                full: true,
                snapshot: '- button "保存提交" [ref=e1]\n- button "查看详情" [ref=e10]',
                refs: {
                  e1: { role: 'button', name: '保存提交' },
                  e10: { role: 'button', name: '查看详情' },
                },
              },
              ['snapshot'],
              { root },
            );
          } else if (faultKind === 'stale_ref_drifted') {
            browserDraft.updateRefs(
              browserSession,
              {
                url: `${mockSys.origin}/login`,
                full: true,
                refs: {
                  e1: { role: 'button', name: '保存提交' },
                  e10: { role: 'button', name: '确认删除' },
                },
              },
              ['snapshot'],
              { silent: true, root },
            );
          }
        });

        const draftBefore = paths.withWorkspace(root, () => browserDraft.readDraft(browserSession, { root }));
        const auditBefore = mockSys.getAuditState();

        let callArgs;
        if (faultKind === 'bare_ref') {
          callArgs = { args: ['click', `e${refNum}`], project_id: frozenProj };
        } else if (faultKind === 'empty_target') {
          callArgs = { args: ['click', ''], project_id: frozenProj };
        } else if (faultKind === 'missing_target') {
          callArgs = { args: ['click'], project_id: frozenProj };
        } else if (faultKind === 'trailing_flag') {
          callArgs = { args: ['click', '@e1', '--timeout', '5000'], project_id: frozenProj };
        } else if (faultKind === 'unknown_verb') {
          callArgs = { args: ['点击', '@e1'], project_id: frozenProj };
        } else if (faultKind === 'unfrozen_write') {
          callArgs = { args: ['fill', '@e1', 'mock_unfrozen_order'], project_id: unfrozenProj };
        } else if (faultKind === 'stale_ref_unexposed') {
          callArgs = {
            args: ['click', `@e99${refNum}`],
            session: GUARD_LIVE_SESSION,
            project_id: frozenProj,
          };
        } else {
          callArgs = {
            args: ['click', '@e10'],
            session: GUARD_LIVE_SESSION,
            project_id: frozenProj,
          };
        }

        const res = await sub.callTool('autoskill_browser', callArgs);
        assert.equal(res.ok, false, `expected ${faultKind} to be rejected, got ok=true`);
        const structuredCode = res.code || res.value?.code || res.value?.error?.code || '';
        assert.ok(
          typeof structuredCode === 'string' && structuredCode.length > 0,
          `expected structured error code for ${faultKind}, got ${res.text}`,
        );
        if (isStaleCheck) {
          assert.equal(structuredCode, 'stale_ref');
        } else if (faultKind === 'unfrozen_write') {
          assert.equal(structuredCode, 'DESIGN_NOT_FROZEN');
        } else {
          assert.equal(structuredCode, 'validation_error');
        }

        const draftAfter = paths.withWorkspace(root, () => browserDraft.readDraft(browserSession, { root }));
        const auditAfter = mockSys.getAuditState();
        assert.equal(
          draftAfter.steps?.length ?? 0,
          draftBefore.steps?.length ?? 0,
          `${faultKind} polluted browserDraft.steps`,
        );
        assert.equal(
          draftAfter.write_ops ?? 0,
          draftBefore.write_ops ?? 0,
          `${faultKind} polluted browserDraft.write_ops`,
        );
        assert.equal(
          auditAfter.writeLog.length,
          auditBefore.writeLog.length,
          `${faultKind} caused dirty writeLog entry`,
        );
        assert.equal(auditAfter.recordsCount, auditBefore.recordsCount);
      },
    ).withOptions({ maxRuns: 32, slowCaseMs: 10_000 }),
  );

  // -------------------------------------------------------------------------
  // PBT-2: IPO 2-way & IPOG 3-way Combinatorial Covering Array Invariants
  // -------------------------------------------------------------------------
  propTest(
    'PBT-2: IPO 2-way and IPOG 3-way sub-schema covering arrays achieve 100% verifyAllTuplesCovered and respect all excludeRules',
    property(
      gen.constantFrom(2, 3),
      gen.array(gen.int({ min: 2, max: 3 }), { minLength: 3, maxLength: 5 }),
      (strength, arities, cx) => {
        cx.collect(`strength-${strength}`);
        const matrix = generateSubSchemaCoveringArrays({ strength, projectId: 'proj-cov-pbt' });
        assert.equal(matrix.strength, strength);
        assert.equal(matrix.pairCoverage, 1);
        assert.equal(matrix.summary.allPairsVerified, true);
        if (strength === 3) {
          assert.equal(matrix.tripleCoverage, 1);
          assert.equal(matrix.summary.allHighRiskTriplesVerified, true);
        }

        for (const [name, rawTable] of Object.entries(matrix.tables)) {
          const table = rawTable as SubSchemaTable;
          const rules = extractSubSchemaExcludeRules(name);
          const check = verifyAllTuplesCovered(table.rows, table.parameters, {
            strength,
            excludeRules: rules,
          });
          assert.equal(check.ok, true, `${name} failed ${strength}-way tuple coverage`);
          assert.equal(check.coverage_rate, 1);
          assert.equal(check.missing_tuples.length, 0);

          for (const row of table.rows) {
            const violated = rules.some((rule) => matchesExcludeRule(row, rule));
            assert.equal(violated, false, `${name} row violated excludeRule: ${JSON.stringify(row)}`);
          }
          for (const call of table.toolCalls) {
            assertSnapshotJsonValue(call.args);
          }
        }

        const dynParams = arities.map((count, idx) => ({
          name: `factor_${idx + 1}`,
          values: Array.from({ length: count }, (_, v) => `val_${idx + 1}_${v}`),
        }));
        const dynExclude = [{ factor_1: 'val_1_0', factor_2: 'val_2_0' }];
        const generated = generatePairwiseCombinations(dynParams, {
          strength,
          exclude: dynExclude,
        });
        const dynVerify = verifyAllTuplesCovered(generated.combinations, dynParams, {
          strength,
          excludeRules: dynExclude,
        });
        assert.equal(dynVerify.ok, true);
        assert.equal(dynVerify.coverage_rate, 1);
        for (const combo of generated.combinations) {
          assert.equal(matchesExcludeRule(combo, dynExclude[0] ?? {}), false);
        }
      },
    ).withOptions({ maxRuns: 20 }),
  );

  // -------------------------------------------------------------------------
  // PBT-3: 5 Metamorphic Relations (MR-1 .. MR-5)
  // -------------------------------------------------------------------------
  propTest(
    'MR-1 (JSON key-order independence): arbitrarily permuted nested payload keys normalize to identical contentHash and stored business state',
    property(
      gen.int({ min: 1, max: 1_000_000 }),
      gen.constantFrom('P0', 'P1', 'P2'),
      gen.int({ min: 100, max: 900 }),
      async (permSeed, priority, amount) => {
        await withTempWorkspace(async (root: string) => {
          const projA = 'mr1-proj-a';
          const projB = 'mr1-proj-b';
          projects.createProject('MR1 基准项目', 'https://mr1.example.test', '电商', projA, root);
          projects.createProject('MR1 乱序项目', 'https://mr1.example.test', '电商', projB, root);
          const designA = freezeSingleApiDesign(root, projA, ['TC-API-001']);
          freezeSingleApiDesign(root, projB, ['TC-API-001']);
          assert.ok(designA.design_hash);

          const canonicalPayload = {
            kind: 'api',
            no_login: true,
            case_id: 'TC-API-001',
            module: '订单接口',
            priority,
            risk: 'write',
            title: '验证订单接口场景_TC-API-001',
            method: 'POST',
            path: '/api/items',
            headers: {
              Authorization: 'Bearer mock-token-mr1',
              'X-Trace-Mode': 'strict',
              'X-Tenant': 'tenant_alpha',
            },
            json: {
              title: '机械键盘单',
              amount,
              quantity: 2,
              extra: { warehouse: 'WH-A', gift: false, tags: ['core', 'vip'] },
            },
            assertions: {
              status: 201,
              json_equals: { '/ok': true, '/item/quantity': 2 },
              body_not_contains: 'softDropped',
            },
            requirement_ids: ['REQ-MR1-01', 'REQ-MR1-02'],
            steps: ['提交乱序与正序 JSON 请求体'],
            expected: ['规范化落库哈希完全一致'],
          };

          const rng = makeSeededPermuter(permSeed);
          const permutedPayload = permuteObjectKeysDeep(canonicalPayload, rng) as Record<string, unknown>;

          const subA = await caseSubmission.submit(projA, canonicalPayload, { deferVerify: true, root });
          const subB = await caseSubmission.submit(projB, permutedPayload, { deferVerify: true, root });
          assert.equal(subA.status, 'staged');
          assert.equal(subB.status, 'staged');

          const candA = stripIdentityVolatileFields(
            candidatePublication.read(String(subA.candidate_id), root).cases[0],
          );
          const candB = stripIdentityVolatileFields(
            candidatePublication.read(String(subB.candidate_id), root).cases[0],
          );
          if (candA.extensions?.design_binding && candB.extensions?.design_binding) {
            candB.extensions.design_binding.project_id = candA.extensions.design_binding.project_id;
            candB.extensions.design_binding.design_hash = candA.extensions.design_binding.design_hash;
          }

          assert.equal(executionInputs.contentHash(candA), executionInputs.contentHash(candB));
          assert.deepEqual(candA, candB);
        });
      },
    ).withOptions({ maxRuns: 10, slowCaseMs: 10_000 }),
  );

  propTest(
    'MR-2 (default parameter omission vs explicit defaults + tri-state & non-empty requirement_ids guard): priority P1, method GET, and force_login false match omitted defaults while requirement_ids [] is rejected',
    property(
      gen.int({ min: 1, max: 9999 }),
      gen.constantFrom('/api/items', '/api/health', '/api/me'),
      async (seqNum, apiPath) => {
        await withTempWorkspace(async (root: string) => {
          const projOmit = 'mr2-omit';
          const projExplicit = 'mr2-explicit';
          projects.createProject('MR2 省略默认', 'https://mr2.example.test', '电商', projOmit, root);
          projects.createProject('MR2 显式默认', 'https://mr2.example.test', '电商', projExplicit, root);
          freezeSingleApiDesign(root, projOmit, ['TC-API-001']);
          freezeSingleApiDesign(root, projExplicit, ['TC-API-001']);

          const baseFields = {
            kind: 'api',
            no_login: true,
            case_id: 'TC-API-001',
            module: '订单接口',
            title: '验证订单接口场景_TC-API-001',
            path: `${apiPath}?seq=${seqNum}`,
            assertions: { status: 200 },
            steps: ['发起默认 GET 请求'],
            expected: ['返回 HTTP 200'],
          };

          const omittedSub = await caseSubmission.submit(projOmit, baseFields, { deferVerify: true, root });
          const explicitSub = await caseSubmission.submit(
            projExplicit,
            { ...baseFields, priority: 'P1', method: 'GET' },
            { deferVerify: true, root },
          );

          const caseOmit = stripIdentityVolatileFields(candidatePublication.read(String(omittedSub.candidate_id), root).cases[0]);
          const caseExp = stripIdentityVolatileFields(candidatePublication.read(String(explicitSub.candidate_id), root).cases[0]);
          assert.ok(caseOmit.extensions?.design_binding && caseExp.extensions?.design_binding);
          caseExp.extensions.design_binding.project_id = caseOmit.extensions.design_binding.project_id;
          caseExp.extensions.design_binding.design_hash = caseOmit.extensions.design_binding.design_hash;

          assert.equal(caseOmit.priority, 'P1');
          assert.equal(caseOmit.method, 'GET');
          assert.deepEqual(caseOmit.requirement_ids, caseExp.requirement_ids);
          assert.equal(executionInputs.contentHash(caseOmit), executionInputs.contentHash(caseExp));

          await assert.rejects(
            () =>
              caseSubmission.submit(
                projOmit,
                { ...baseFields, requirement_ids: [] },
                { deferVerify: true, root },
              ),
            /requirement_ids 必须是非空字符串数组/,
          );

          const savedCase = candidatePublication.read(String(omittedSub.candidate_id), root).cases[0];
          assert.ok(savedCase, 'expected saved case in candidate publication');
          projects.saveCases(projOmit, [savedCase], { root });

          const reqOmit = await startExecRequest(
            'mr2-scope',
            `idem-omit-${seqNum}`,
            { family: 'replay', project_id: projOmit, case_ids: [savedCase.id] },
            { jobs: { ensureWorker: () => ({ status: 'mock' }) }, root },
          );
          const reqExplicitFalse = await startExecRequest(
            'mr2-scope',
            `idem-false-${seqNum}`,
            { family: 'replay', project_id: projOmit, case_ids: [savedCase.id], force_login: false },
            { jobs: { ensureWorker: () => ({ status: 'mock' }) }, root },
          );
          const reqExplicitTrue = await startExecRequest(
            'mr2-scope',
            `idem-true-${seqNum}`,
            { family: 'replay', project_id: projOmit, case_ids: [savedCase.id], force_login: true },
            { jobs: { ensureWorker: () => ({ status: 'mock' }) }, root },
          );

          assert.equal(reqOmit.payload_hash, reqExplicitFalse.payload_hash);
          assert.notEqual(reqOmit.payload_hash, reqExplicitTrue.payload_hash);
          const dbOne = database.one as (sql: string, params: unknown[], dbRoot: string) => { force_login?: number } | null;
          const runFalseRow = dbOne('SELECT force_login FROM runs WHERE id = ?', [reqExplicitFalse.run_id], root);
          const runTrueRow = dbOne('SELECT force_login FROM runs WHERE id = ?', [reqExplicitTrue.run_id], root);
          assert.equal(runFalseRow?.force_login, 0);
          assert.equal(runTrueRow?.force_login, 1);
        });
      },
    ).withOptions({ maxRuns: 8, slowCaseMs: 10_000 }),
  );

  (HAS_CHROMIUM ? propTest : propTest.skip)(
    'MR-3 (DSH recorded draft submit vs CLI declarative submit equivalence): live headless Chromium cold replay produces identical normalized projection and Pass verdict',
    property(gen.constantFrom('ORD001', 'ORD002', 'ORD003'), async (orderCode, cx) => {
      cx.collect(orderCode);
      assert.ok(sharedGuardCtx, 'expected sharedGuardCtx to be initialized');
      const { mockSys } = sharedGuardCtx;
      const tag = `${orderCode.toLowerCase()}-${Date.now()}`;
      const dshOutcome = await runDshRecordedSubmission(mockSys, orderCode, tag);
      const cliOutcome = await runCliDeclarativeSubmission(mockSys, orderCode, tag);

      assert.equal(dshOutcome.status, 'published');
      assert.equal(cliOutcome.status, 'published');
      assert.equal(dshOutcome.replayStatus, 'Pass');
      assert.equal(cliOutcome.replayStatus, 'Pass');
      assert.deepEqual(dshOutcome.core, cliOutcome.core);
    }).withOptions({ profile: HEAVY_METAMORPHIC_PROFILE, maxRuns: 1, slowCaseMs: 60_000 }),
  );

  propTest(
    'MR-4 (multi-project / multi-tenant serial vs parallel equivalence): serial and concurrent execution yield identical auditState totals, 100% pass rate, and zero cross-project contamination',
    property(
      gen.int({ min: 120, max: 360 }),
      gen.int({ min: 1, max: 3 }),
      async (amount, qty) => {
        assert.ok(sharedGuardCtx, 'expected sharedGuardCtx to be initialized');
        const { mr4Alpha: sysAlpha, mr4Beta: sysBeta } = sharedGuardCtx;
        sysAlpha.reset({ clearBugs: true });
        sysBeta.reset({ clearBugs: true });
          const specA = {
            sys: sysAlpha,
            projectId: 'proj-mr4-alpha',
            orderTitle: `串并等价电商单_${amount}`,
            amount,
            qty,
            idemKey: `mr4-alpha-${amount}-${qty}`,
          };
          const specB = {
            sys: sysBeta,
            projectId: 'proj-mr4-beta',
            orderTitle: `串并等价租户单_${amount}`,
            amount: amount + 40,
            qty,
            idemKey: `mr4-beta-${amount}-${qty}`,
          };

          const serialA = await runTenantProjectWorkload(specA);
          const serialB = await runTenantProjectWorkload(specB);

          sysAlpha.reset({ clearBugs: true });
          sysBeta.reset({ clearBugs: true });

          const [parallelA, parallelB] = await Promise.all([
            runTenantProjectWorkload(specA),
            runTenantProjectWorkload(specB),
          ]);

          assert.equal(serialA.passRate, 1);
          assert.equal(serialB.passRate, 1);
          assert.equal(parallelA.passRate, serialA.passRate);
          assert.equal(parallelB.passRate, serialB.passRate);
          assert.deepEqual(parallelA.auditState.currentTotals, serialA.auditState.currentTotals);
          assert.deepEqual(parallelB.auditState.currentTotals, serialB.auditState.currentTotals);
          assert.equal(parallelA.auditState.writeLog.length, serialA.auditState.writeLog.length);
          assert.equal(parallelB.auditState.writeLog.length, serialB.auditState.writeLog.length);

          const isolation = verifyIsolationTyped([parallelA, parallelB]);
          assert.equal(isolation.ok, true);
          assert.equal(isolation.crossProjectContaminationCount, 0);
          assert.equal(isolation.crossTenantLeakCount, 0);
      },
    ).withOptions({ profile: HEAVY_METAMORPHIC_PROFILE, maxRuns: 4, slowCaseMs: 30_000 }),
  );

  propTest(
    'MR-5 (disconnect/restart idempotency): retrying case.submit (deferVerify:false) and autoskill_read(operation) after server restart yields idempotent:true and zero duplicate cases or writeLog growth',
    property(gen.int({ min: 100, max: 999 }), async (orderNum) => {
      const root = await createIsolatedWorkspaceDir('as-mr5-idem-');
      const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
      process.env.AUTOSKILL_CASE_SKILL = join(root, 'case-sheet');
      const mockSys = (await startMockSystem('ecommerce', { seedCount: 10 })) as MockSystemInstance;
      let server1: TestServerInstance | null = (await startTestServer(root)) as TestServerInstance;
      let sim1: CordisSimInstance | null = await createSim({
        workspace: root,
        origin: server1.baseUrl,
        sessionId: `mr5-host-sess-${orderNum}`,
      });
      let server2: TestServerInstance | null = null;
      let sim2: CordisSimInstance | null = null;
      try {
        const projectId = `proj-mr5-${orderNum}`;
        const reqId = `mr5-submit-req-${orderNum}`;
        const bizIdemKey = `mock-order-idem-${orderNum}`;
        paths.withWorkspace(root, () => {
          projects.createProject('MR5 断连幂等项目', mockSys.origin, '电商', projectId, root);
        });
        freezeSingleApiDesign(root, projectId, ['TC-API-001']);

        const submitPayload = {
          project_id: projectId,
          kind: 'api',
          no_login: true,
          case_id: 'TC-API-001',
          module: '订单接口',
          title: '验证订单接口场景_TC-API-001',
          method: 'POST',
          path: '/api/items',
          headers: {
            Authorization: `Bearer ${mockSys.accounts.operator.token}`,
            'X-Idempotency-Key': bizIdemKey,
          },
          json: { title: `断连重试订单_${orderNum}`, amount: orderNum, quantity: 1 },
          assertions: { status: 201, json_equals: { '/ok': true } },
          steps: ['携带幂等键创建订单'],
          expected: ['返回 201 且单据唯一落库'],
          wait_seconds: 25,
          allow_in_process_fallback: true,
        };

        const firstRes = await sim1.callTool('autoskill_task', {
          operation: 'case.submit',
          request_id: reqId,
          payload: submitPayload,
        });
        assert.equal(firstRes.ok, true);
        if (firstRes.value?.data?.status !== 'published') {
          for (const rid of firstRes.value?.data?.run_ids ?? []) {
            await paths.withWorkspace(root, () => runner.execute(rid));
          }
        }
        const directFirst = await paths.withWorkspace(root, () =>
          caseSubmission.submit(projectId, submitPayload, {
            deferVerify: false,
            idempotencyKey: reqId,
            waitSeconds: 25,
            allowInProcessFallback: true,
            root,
          }),
        );
        assert.equal(directFirst.status, 'published');
        await assert.rejects(
          paths.withWorkspace(root, () => caseSubmission.submit(projectId,
            { ...submitPayload, preconditions: '显式修改前置条件' }, { idempotencyKey: reqId, root })),
          { code: 'idempotency_conflict' },
        );

        const casesCountAfterFirst = paths.withWorkspace(
          root,
          () => projects.cases(projectId, { activeOnly: false, root }).length,
        );
        const auditAfterFirst = mockSys.getAuditState();
        assert.equal(casesCountAfterFirst, 1);
        assert.equal(auditAfterFirst.writeLog.length, 1);

        await sim1.close();
        await server1.close();
        sim1 = null;
        server1 = null;

        server2 = (await startTestServer(root)) as TestServerInstance;
        sim2 = await createSim({
          workspace: root,
          origin: server2.baseUrl,
          sessionId: `mr5-host-sess-${orderNum}`,
        });

        const opReceipt = await sim2.callTool('autoskill_read', {
          resource: 'operation',
          query: { request_id: reqId },
        });
        assert.equal(opReceipt.ok, true);
        assert.equal(opReceipt.value?.data?.request_state, 'completed');

        const retryTaskRes = await sim2.callTool('autoskill_task', {
          operation: 'case.submit',
          request_id: reqId,
          payload: submitPayload,
        });
        assert.equal(retryTaskRes.ok, true);

        const retryDirectRes = await paths.withWorkspace(root, () =>
          caseSubmission.submit(projectId, submitPayload, {
            deferVerify: false,
            idempotencyKey: reqId,
            waitSeconds: 25,
            allowInProcessFallback: true,
            root,
          }),
        );
        assert.equal(retryDirectRes.idempotent, true);
        assert.equal(retryDirectRes.status, 'published');

        const casesCountAfterRetry = paths.withWorkspace(
          root,
          () => projects.cases(projectId, { activeOnly: false, root }).length,
        );
        const auditAfterRetry = mockSys.getAuditState();
        assert.equal(casesCountAfterRetry, casesCountAfterFirst);
        assert.equal(auditAfterRetry.writeLog.length, auditAfterFirst.writeLog.length);
        assert.equal(auditAfterRetry.recordsCount, auditAfterFirst.recordsCount);
      } finally {
        if (sim1) await sim1.close();
        if (server1) await server1.close();
        if (sim2) await sim2.close();
        if (server2) await server2.close();
        await mockSys.close();
        if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
        else process.env.AUTOSKILL_CASE_SKILL = prevSheet;
        rmSync(root, { recursive: true, force: true, maxRetries: 4 });
      }
    }).withOptions({ profile: HEAVY_METAMORPHIC_PROFILE, maxRuns: 2, slowCaseMs: 30_000 }),
  );
});
