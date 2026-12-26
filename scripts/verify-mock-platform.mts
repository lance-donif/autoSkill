import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { withTempDir } from './lib/fs-utils.mts';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { generateDeterministicScenarios } from '../skills/autoskill/app/autoskill/design/generator.mts';
import * as projects from '../skills/autoskill/app/autoskill/projects.mts';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mts';
import {
  assertCapabilityParity,
  REPO_ROOT,
  scanAllCapabilities,
} from '../tests/support/capability-scanner.mts';
import {
  AGENT_PROFILES,
  parseSnapshotControls,
  runAgentProfile,
} from '../tests/support/mock-ai/agent-profiles.mts';
import {
  createCordisSimulator,
  startMockJevServer,
} from '../tests/support/mock-ai/cordis-simulator.mts';
import {
  CLICK_VARIANTS,
  generateSubSchemaCoveringArrays,
  generateToolMutations,
  MUTATION_CLASSES,
} from '../tests/support/mock-ai/parameter-mutator.mts';
import {
  ARCHETYPES,
  buildFleetSpecs,
  TOTAL_ARCHETYPE_BUGS,
} from '../tests/support/mock-systems/archetypes.mts';
import { startMockSystem } from '../tests/support/mock-systems/factory.mts';
import {
  ORACLE_ENGINE_FINGERPRINT,
  verifyCrossProjectIsolation,
  verifyDomainConservation,
  verifyStaticDenominatorFloors,
  verifySystemInvariants,
  verifyWorkbookEvidenceParity,
} from '../tests/support/oracles/independent-oracle.mts';

type JsonRecord = Record<string, unknown>;

interface CliOptions {
  mode: 'fast' | 'full';
  explicitSystems: number | null;
  explicitSeedCount: number | null;
  seed: number;
  json: boolean;
  reportOut: string | null;
  enforceFastBudget: boolean;
  help: boolean;
  systemCount: number;
  seedCount: number;
}

interface NetworkTelemetry {
  totalFetchCalls: number;
  loopbackFetchCalls: number;
  externalFetchUrls: string[];
}

interface HttpJsonResponse {
  status: number;
  ok: boolean;
  body: JsonRecord;
}

interface MockAccount {
  role: string;
  username: string;
  password: string;
  token: string;
  tenantId: string;
}

interface AuditState {
  recordsCount: number;
  faultHitCount?: Record<string, number>;
  [key: string]: unknown;
}

interface MockSystemInstance {
  systemId: string;
  origin: string;
  archetype: string;
  envName: string;
  accounts: MockAccount[];
  setBugs(bugs: string[]): void;
  getAuditState(): AuditState;
  reset(opts: { clearBugs: boolean }): { ok: boolean; activeBugs: string[] };
  close(): Promise<void>;
}

interface ToolResult {
  ok: boolean;
  text?: string;
  value?: {
    data?: JsonRecord & {
      binding?: { id?: string };
      snapshot?: string;
      status?: string;
      run_id?: string;
      published_ids?: string[];
      project_id?: string;
      case_id?: string;
      resolved_case_ids?: string[];
      report_id?: string;
      results?: RunResultItem[];
      passed?: number;
      failed?: number;
      blocked?: number;
      total?: number;
    };
    identity?: {
      run_id?: string;
      project_id?: string;
    };
  };
  parsed?: {
    data?: {
      snapshot?: string;
    };
  };
}

interface RunResultItem {
  case_id?: string;
  status?: string;
  category?: string;
  detail?: string | { category?: string };
}

interface SimHandle {
  origin: string;
  contextWindow: number;
  service: {
    download(agent: unknown, reportId: string, format: string): Promise<Response>;
  };
  agent: unknown;
  callTool(toolName: string, toolArgs: JsonRecord, opts?: JsonRecord): Promise<ToolResult>;
  runPreStep(opts: JsonRecord): Promise<{ hasCompactionRecovery: boolean; text: string }>;
  triggerHostCompaction(opts: JsonRecord): { retainedNodes: number };
  setContextWindow(win: number): void;
  setUsedTokens(tokens: number): { page: number };
  spawnSubagent(subId: string): { callTool(tName: string, tArgs: JsonRecord, opts?: JsonRecord): Promise<ToolResult> } & JsonRecord;
  close(): Promise<void>;
}

interface JevServerHandle {
  url: string;
  key: string;
  model: string;
  setFault(mode: string): void;
  close(): Promise<void>;
}

interface SnapshotControl {
  ref?: string;
  role: string;
  label: string;
}

interface FleetSpec {
  systemId: string;
  shortCode: string;
  entityLabel: string;
  statuses: string[];
  categories: string[];
  defaultAction: string;
  transitions: Record<string, { from: string[]; to: string; minRole: string }>;
}

interface AgentProfileResult {
  ok: boolean;
  draftPolluted: boolean;
  completedPhase: string;
  stepsExecuted: number;
  mutationsInjected: number;
  errorsSelfCorrected: number;
  submittedCaseIds: string[];
}

interface StageResult {
  ok: boolean;
  durationMs: number;
  metrics: JsonRecord;
}

interface IsolationSnapshot {
  projectId: string;
  tenantId: string;
  dataDir: string;
  sessionCookies: string;
  caseIds: string[];
  auditState: AuditState;
}

interface VerificationReport {
  ok: boolean;
  mode: 'fast' | 'full';
  fastBudgetEnforced: boolean;
  fastBudgetLimitMs: number;
  totalDurationMs: number;
  generatedAt: string;
  nodeVersion: string;
  config: {
    systemCount: number;
    seedCount: number;
    seed: number;
  };
  stages: Partial<Record<'stage1' | 'stage2' | 'stage3' | 'stage4' | 'stage5' | 'stage6', StageResult>>;
  errors: string[];
}

const FAST_BUDGET_MS = 30_000;
const STATIC_FLOORS = Object.freeze({
  dshToolCount: 3,
  dshTaskOperationCount: 18,
  cliLeafCommandCount: 70,
  browserSubcommandCount: 45,
  httpRouteCount: 161,
});
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const TERMINAL_RUN_STATUSES = new Set(['Pass', 'Fail', 'Blocked', 'Cancelled']);
const BEARER_ENV_TOKEN_REF = `Bearer $${'{ENV:MOCK_ECOM_OP_TOKEN}'}`;

function roundMs(value: number): number {
  return Math.round(Number(value) * 100) / 100;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await workerFn(item, idx);
      }
    }
  };
  const laneCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(Array.from({ length: laneCount }, () => runWorker()));
  return results;
}

function readNextOptionValue(argv: readonly string[], index: number, flagName: string): string {
  if (index + 1 >= argv.length) {
    throw new Error(`${flagName} requires a value`);
  }
  return argv[index + 1] ?? '';
}

function parsePositiveInt(raw: string, flagName: string): number {
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flagName} must be a positive integer, got: ${String(raw)}`);
  }
  return parsed;
}

export function parseCliArgs(argv: readonly string[] = process.argv.slice(2)): CliOptions {
  const options = {
    mode: 'fast' as 'fast' | 'full',
    explicitSystems: null as number | null,
    explicitSeedCount: null as number | null,
    seed: 20261213,
    json: false,
    reportOut: null as string | null,
    enforceFastBudget: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--fast') {
      options.mode = 'fast';
      options.enforceFastBudget = true;
    } else if (arg === '--full') {
      options.mode = 'full';
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--systems') {
      options.explicitSystems = parsePositiveInt(readNextOptionValue(argv, i, '--systems'), '--systems');
      i += 1;
    } else if (arg.startsWith('--systems=')) {
      options.explicitSystems = parsePositiveInt(arg.slice('--systems='.length), '--systems');
    } else if (arg === '--seed-count') {
      options.explicitSeedCount = parsePositiveInt(readNextOptionValue(argv, i, '--seed-count'), '--seed-count');
      i += 1;
    } else if (arg.startsWith('--seed-count=')) {
      options.explicitSeedCount = parsePositiveInt(arg.slice('--seed-count='.length), '--seed-count');
    } else if (arg === '--seed') {
      options.seed = parsePositiveInt(readNextOptionValue(argv, i, '--seed'), '--seed');
      i += 1;
    } else if (arg.startsWith('--seed=')) {
      options.seed = parsePositiveInt(arg.slice('--seed='.length), '--seed');
    } else if (arg === '--report-out') {
      options.reportOut = resolve(readNextOptionValue(argv, i, '--report-out'));
      i += 1;
    } else if (arg.startsWith('--report-out=')) {
      options.reportOut = resolve(arg.slice('--report-out='.length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  const systemCount = options.explicitSystems ?? (options.mode === 'full' ? 30 : 12);
  const seedCount = options.explicitSeedCount ?? 60;
  const resolvedMode: 'fast' | 'full' = systemCount >= 30 || options.mode === 'full' ? 'full' : 'fast';
  return {
    ...options,
    mode: resolvedMode,
    systemCount,
    seedCount,
    enforceFastBudget: options.enforceFastBudget || (resolvedMode === 'fast' && options.explicitSystems === null),
  };
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl));
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return true;
  }
}

function installOutboundNetworkAuditor(): { telemetry: NetworkTelemetry; restore(): void } {
  const originalFetch = globalThis.fetch;
  const telemetry: NetworkTelemetry = {
    totalFetchCalls: 0,
    loopbackFetchCalls: 0,
    externalFetchUrls: [],
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlText = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    telemetry.totalFetchCalls += 1;
    if (isLoopbackUrl(urlText)) {
      telemetry.loopbackFetchCalls += 1;
    } else {
      telemetry.externalFetchUrls.push(urlText);
    }
    return await originalFetch(input, init);
  };

  return {
    telemetry,
    restore(): void {
      globalThis.fetch = originalFetch;
    },
  };
}

async function httpRequestJson(
  origin: string,
  path: string,
  {
    method = 'GET',
    token = '',
    headers = {},
    body = undefined,
  }: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<HttpJsonResponse> {
  const reqHeaders: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: reqHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = (await response.json().catch(() => ({}))) as JsonRecord;
  return { status: response.status, ok: response.ok, body: parsed };
}

function accountTokenByRole(inst: MockSystemInstance, role = 'operator'): string {
  const matched = inst.accounts.find((acc) => acc.role === role) ?? inst.accounts[0];
  if (!matched) throw new Error(`No account found on ${inst.systemId}`);
  return matched.token;
}

async function runStage1CapabilityParity(): Promise<StageResult & { scanReport: Awaited<ReturnType<typeof scanAllCapabilities>> }> {
  const started = performance.now();
  const scanReport = await scanAllCapabilities({ root: REPO_ROOT });
  const parity = await assertCapabilityParity({ root: REPO_ROOT });
  const floorAudit = verifyStaticDenominatorFloors(scanReport, STATIC_FLOORS);

  const { denominators, diffs } = scanReport;
  const undeclaredDiffCount =
    diffs.unmappedModelOperations.length
    + diffs.undeclaredPluginTopArgs.length
    + diffs.undeclaredReadQueryFields.length
    + diffs.undeclaredTaskPayloadFields.length;

  assert.equal(parity.ok, true, 'Capability parity check must pass');
  assert.equal(floorAudit.ok, true, `Static floor audit failed: ${JSON.stringify(floorAudit.violations)}`);
  assert.equal(undeclaredDiffCount, 0, `Expected 0 undeclared capability diffs, got ${undeclaredDiffCount}`);

  return {
    ok: true,
    durationMs: roundMs(performance.now() - started),
    scanReport,
    metrics: {
      dshToolCount: denominators.dshToolCount,
      dshReadResourceCount: denominators.dshReadResourceCount,
      dshTaskOperationCount: denominators.dshTaskOperationCount,
      declaredPluginFieldCount: denominators.declaredPluginFieldCount,
      cliLeafCommandCount: denominators.cliLeafCommandCount,
      cliOptionCount: denominators.cliOptionCount,
      browserSubcommandCount: denominators.browserSubcommandCount,
      httpRouteCount: denominators.httpRouteCount,
      undeclaredDiffCount,
    },
  };
}

interface ToolMutationSample {
  id: string;
  classId: string;
  expectedOutcome: string;
  tool: string;
  args: JsonRecord;
}

async function verifyLiveSchemaRejectionSamples(
  sim: SimHandle,
  samples: ToolMutationSample[],
): Promise<{ testedRejections: number; intercepted: number }> {
  const rejectSamples = samples
    .filter((item) => ['C02', 'C03', 'C04', 'C05', 'C06', 'C07'].includes(item.classId) && item.expectedOutcome === 'reject')
    .slice(0, 12);
  let intercepted = 0;
  for (const sample of rejectSamples) {
    const res = await sim.callTool(sample.tool, sample.args);
    assert.equal(res.ok, false, `Expected mutation ${sample.id} (${sample.classId}) to be rejected`);
    intercepted += 1;
  }
  const cleanContext = await sim.callTool('autoskill_read', { resource: 'context' });
  assert.equal(cleanContext.ok, true, 'Standard C01 autoskill_read(context) must succeed cleanly');
  return { testedRejections: rejectSamples.length, intercepted };
}

async function runStage2ParameterMutator(sharedSim: SimHandle, seed: number): Promise<StageResult> {
  const started = performance.now();
  const mutations = generateToolMutations({ seed, projectId: 'proj-verify-p1' }) as unknown as ToolMutationSample[];
  const classIds = Object.keys(MUTATION_CLASSES);
  const coveredClasses = new Set(mutations.map((m) => m.classId));

  assert.equal(classIds.length, 16, 'Expected 16 mutation classes C01-C16');
  for (const cid of classIds) {
    assert.equal(coveredClasses.has(cid), true, `Missing mutation sample for class ${cid}`);
  }
  assert.ok(mutations.length >= 66, `Expected >= 66 mutation samples, got ${mutations.length}`);
  assert.equal(CLICK_VARIANTS.length, 9, `Expected 9 click variants, got ${CLICK_VARIANTS.length}`);

  const twoWay = generateSubSchemaCoveringArrays({ strength: 2, projectId: 'proj-verify-p1' });
  const threeWay = generateSubSchemaCoveringArrays({ strength: 3, projectId: 'proj-verify-p1' });

  assert.equal(twoWay.summary.totalTables, 4, 'Expected 4 orthogonal sub-schema tables');
  assert.equal(twoWay.pairCoverage, 1, 'Expected 100% 2-Way legal pair coverage');
  assert.equal(twoWay.summary.allPairsVerified, true, 'All 2-Way sub-schema pairs must be verified');
  assert.equal(threeWay.pairCoverage, 1, 'Expected 100% 2-Way coverage on strength=3 arrays');
  assert.equal(threeWay.tripleCoverage, 1, 'Expected 100% 3-Way legal triple coverage');
  assert.equal(threeWay.highRiskTripleCoverage, 1, 'Expected 100% high-risk 3-Way triple coverage');
  assert.equal(threeWay.summary.allHighRiskTriplesVerified, true, 'High-risk 3-Way triples must be verified');

  const liveProbe = await verifyLiveSchemaRejectionSamples(sharedSim, mutations);

  return {
    ok: true,
    durationMs: roundMs(performance.now() - started),
    metrics: {
      mutationClassCount: coveredClasses.size,
      totalMutations: mutations.length,
      clickVariantCount: CLICK_VARIANTS.length,
      liveSchemaRejectionsVerified: liveProbe.intercepted,
      orthogonalTableCount: twoWay.summary.totalTables,
      twoWayTotalRows: twoWay.summary.totalRows,
      twoWayPairCoverage: twoWay.pairCoverage,
      threeWayTotalRows: threeWay.summary.totalRows,
      threeWayTripleCoverage: threeWay.tripleCoverage,
    },
  };
}

async function verifyMockJevContractIsolated(): Promise<{ choice: string; confidence: number; probSum: number }> {
  const localJev = (await startMockJevServer({ key: 'mock-jev-token-selfcheck' })) as unknown as JevServerHandle;
  try {
    const criteria = {
      a1: '点击 订单履约管理',
      a2: '点击 系统设置',
      a3: '点击 帮助中心',
      DONE: '目标已完成',
    };
    const okRes = await fetch(localJev.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localJev.key}`,
      },
      body: JSON.stringify({
        state: { goal: '进入订单履约管理', browser: { recent_actions: [], page_text: '首页导航' } },
        questions: { next: { criteria } },
      }),
    });
    assert.equal(okRes.status, 200, 'Mock Jev normal decision must return HTTP 200');
    const payload = (await okRes.json()) as {
      answers?: {
        next?: {
          type?: string;
          choice?: string;
          confidence?: number;
          probabilities?: Record<string, unknown>;
        };
      };
    };
    const nextAns = payload?.answers?.next;
    assert.equal(nextAns?.type, 'choice');
    assert.equal(nextAns?.choice, 'a1');
    assert.ok((nextAns?.confidence ?? 0) >= 0.85, `Expected Jev confidence >= 0.85, got ${nextAns?.confidence}`);
    const probSum = Object.values(nextAns?.probabilities ?? {}).reduce<number>((acc, v) => acc + Number(v), 0);
    assert.ok(Math.abs(probSum - 1.0) <= 1e-12, `Expected exact probability sum 1.0, got ${probSum}`);

    localJev.setFault('503');
    const faultRes = await fetch(localJev.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localJev.key}` },
      body: JSON.stringify({ questions: { next: { criteria } } }),
    });
    assert.equal(faultRes.status, 503, 'Mock Jev fault mode must return HTTP 503');
    localJev.setFault('none');
    return {
      choice: String(nextAns?.choice ?? ''),
      confidence: roundMs((nextAns?.confidence ?? 0) * 1000) / 1000,
      probSum,
    };
  } finally {
    await localJev.close();
  }
}

async function verifyContextWindowsAndCompaction(
  serverOrigin: string,
  serverWorkspace: string,
  tempRoot: string,
): Promise<{ windowsVerified: number; windowPages: Array<{ window: number; pageAt20Pct: number; pageAt88Pct: number }>; compactionRecovered: boolean }> {
  const windows = [128_000, 256_000, 1_000_000];
  const windowPages: Array<{ window: number; pageAt20Pct: number; pageAt88Pct: number }> = [];
  const sim = (await createCordisSimulator({
    workspace: join(tempRoot, 'cordis-budget-check'),
    origin: serverOrigin,
    sessionId: 'sess-budget-compaction',
    contextWindow: 128_000,
  } as unknown as Parameters<typeof createCordisSimulator>[0])) as unknown as SimHandle;
  try {
    const projectId = 'proj-p2-compaction';
    projects.createProject('压缩恢复核验项目', 'http://127.0.0.1:8787', '压缩核验', projectId, serverWorkspace);
    const bindPut = await sim.callTool('autoskill_task', {
      operation: 'binding.put',
      request_id: 'bind-put-compact-1',
      payload: { expected_revision: 0, project_id: projectId, task_session_id: 'ts-compact-1', label: '压缩核验' },
    });
    assert.equal(bindPut.ok, true);
    const bindingId = bindPut.value?.data?.binding?.id;
    const bindSel = await sim.callTool('autoskill_task', {
      operation: 'binding.select',
      request_id: 'bind-sel-compact-1',
      payload: { expected_revision: 0, binding_id: bindingId },
    });
    assert.equal(bindSel.ok, true);

    await sim.callTool('autoskill_task', {
      operation: 'inventory.scan',
      request_id: 'inv-compact-1',
      payload: {
        project_id: projectId,
        url: 'http://127.0.0.1:8787/app',
        module: '订单中心',
        visible_controls: [{ feature_id: 'F01', role: 'button', label: '查询', selector: '#search-btn' }],
      },
    });

    for (const win of windows) {
      sim.setContextWindow(win);
      const low = sim.setUsedTokens(Math.round(win * 0.2));
      const mid = sim.setUsedTokens(Math.round(win * 0.55));
      const high = sim.setUsedTokens(Math.round(win * 0.75));
      const minimal = sim.setUsedTokens(Math.round(win * 0.88));
      assert.ok(low.page >= mid.page && mid.page >= high.page && high.page >= minimal.page);
      windowPages.push({ window: win, pageAt20Pct: low.page, pageAt88Pct: minimal.page });
    }

    await sim.runPreStep({ turn: 1 });
    const compacted = sim.triggerHostCompaction({ keepRecentNodes: 0, newUsedTokens: 12_000 });
    assert.equal(compacted.retainedNodes, 0);
    const restored = await sim.runPreStep({ turn: 2 });
    assert.equal(restored.hasCompactionRecovery, true, 'Post-compaction pre-step must inject [压缩恢复状态]');
    assert.ok(restored.text.includes(projectId), 'Compaction recovery payload must preserve bound project_id');
    return { windowsVerified: windows.length, windowPages, compactionRecovered: true };
  } finally {
    await sim.close();
  }
}

async function runSingleAgentProfileIsolated({
  profile,
  index,
  serverOrigin,
  serverWorkspace,
  mockTarget,
  tempRoot,
  seed,
}: {
  profile: { id: string; name: string };
  index: number;
  serverOrigin: string;
  serverWorkspace: string;
  mockTarget: MockSystemInstance;
  tempRoot: string;
  seed: number;
}): Promise<AgentProfileResult> {
  const slug = profile.id.toLowerCase();
  const projectId = `proj-p2-${slug}`;
  const taskSessionId = `ts-p2-${slug}`;
  projects.createProject(
    `画像验证_${profile.id}_${profile.name}`,
    mockTarget.origin,
    mockTarget.archetype,
    projectId,
    serverWorkspace,
  );

  const sim = (await createCordisSimulator({
    workspace: join(tempRoot, `cordis-${slug}`),
    origin: serverOrigin,
    sessionId: `sess-p2-${slug}`,
    contextWindow: 128_000,
  } as unknown as Parameters<typeof createCordisSimulator>[0])) as unknown as SimHandle;

  const wrappedCaller = async (toolName: string, toolArgs: JsonRecord, opts?: JsonRecord): Promise<ToolResult> => {
    const payload = toolArgs?.payload;
    if (toolName === 'autoskill_task' && toolArgs?.operation === 'case.submit' && payload && typeof payload === 'object') {
      return await sim.callTool(
        toolName,
        {
          ...toolArgs,
          payload: { ...(payload as JsonRecord), defer_verify: true },
        },
        opts,
      );
    }
    return await sim.callTool(toolName, toolArgs, opts);
  };

  const fastProfileSim = {
    ...sim,
    contextWindow: sim.contextWindow,
    callTool: wrappedCaller,
    runPreStep: (opts: JsonRecord) => sim.runPreStep(opts),
    triggerHostCompaction: (opts: JsonRecord) => sim.triggerHostCompaction(opts),
    setUsedTokens: (tokens: number) => sim.setUsedTokens(tokens),
    spawnSubagent: (subId: string) => {
      const sub = sim.spawnSubagent(subId);
      return {
        ...sub,
        callTool: (tName: string, tArgs: JsonRecord, opts?: JsonRecord) => wrappedCaller(tName, tArgs, { ...opts, agentId: subId }),
      };
    },
  };

  try {
    const putRes = await sim.callTool('autoskill_task', {
      operation: 'binding.put',
      request_id: `init-bind-${slug}`,
      payload: {
        expected_revision: 0,
        project_id: projectId,
        task_session_id: taskSessionId,
        label: `Profile ${profile.id}`,
      },
    });
    assert.equal(putRes.ok, true, `binding.put failed for ${profile.id}`);
    const bindingId = putRes.value?.data?.binding?.id;
    const selRes = await sim.callTool('autoskill_task', {
      operation: 'binding.select',
      request_id: `init-sel-${slug}`,
      payload: { expected_revision: 0, binding_id: bindingId },
    });
    assert.equal(selRes.ok, true, `binding.select failed for ${profile.id}`);

    const result = (await runAgentProfile({
      profileId: profile.id,
      simulator: fastProfileSim,
      mode: 'api',
      seed: seed + index * 17,
      taskBrief: {
        projectId,
        baseUrl: mockTarget.origin,
        entryUrl: `${mockTarget.origin}/login`,
        businessUrl: `${mockTarget.origin}/app`,
        module: '订单管理',
        accounts: mockTarget.accounts,
        apiCases: [
          {
            method: 'GET',
            path: '/api/health',
            title: `验证_${profile.id}_健康检查契约`,
            assertions: { status: 200, body_contains: [mockTarget.systemId] },
          },
          {
            method: 'GET',
            path: '/api/items?page=1&limit=5',
            headers: { Authorization: BEARER_ENV_TOKEN_REF },
            title: `验证_${profile.id}_业务列表鉴权查询`,
            assertions: { status: 200, body_contains: ['"ok":true'] },
          },
        ],
      },
    } as unknown as Parameters<typeof runAgentProfile>[0])) as unknown as AgentProfileResult;

    assert.equal(result.ok, true, `Agent profile ${profile.id} failed to converge: phase=${result.completedPhase}`);
    assert.equal(result.draftPolluted, false, `Agent profile ${profile.id} left polluted draft`);
    assert.equal(result.completedPhase, 'COMPLETED');
    return result;
  } finally {
    await sim.close();
  }
}

async function runStage3AgentProfiles({
  serverOrigin,
  serverWorkspace,
  mockTarget,
  tempRoot,
  seed,
}: {
  serverOrigin: string;
  serverWorkspace: string;
  mockTarget: MockSystemInstance;
  tempRoot: string;
  seed: number;
}): Promise<StageResult> {
  const started = performance.now();
  assert.equal(AGENT_PROFILES.length, 12, 'Expected 12 agent profiles A01-A12');
  const profileResults = await mapWithConcurrency(AGENT_PROFILES, 4, (profile, idx) =>
    runSingleAgentProfileIsolated({
      profile: profile as { id: string; name: string },
      index: idx,
      serverOrigin,
      serverWorkspace,
      mockTarget,
      tempRoot,
      seed,
    }),
  );

  const budgetCheck = await verifyContextWindowsAndCompaction(serverOrigin, serverWorkspace, tempRoot);
  const jevCheck = await verifyMockJevContractIsolated();

  const totalSteps = profileResults.reduce((acc, item) => acc + item.stepsExecuted, 0);
  const totalMutationsInjected = profileResults.reduce((acc, item) => acc + item.mutationsInjected, 0);
  const totalSelfCorrected = profileResults.reduce((acc, item) => acc + item.errorsSelfCorrected, 0);
  const totalSubmittedCases = profileResults.reduce((acc, item) => acc + item.submittedCaseIds.length, 0);

  return {
    ok: true,
    durationMs: roundMs(performance.now() - started),
    metrics: {
      profilesTotal: AGENT_PROFILES.length,
      profilesPassed: profileResults.filter((r) => r.ok).length,
      totalStepsExecuted: totalSteps,
      mutationsInjected: totalMutationsInjected,
      errorsSelfCorrected: totalSelfCorrected,
      submittedCases: totalSubmittedCases,
      contextWindowsVerified: budgetCheck.windowsVerified,
      compactionRecovered: budgetCheck.compactionRecovered,
      mockJevConfidence: jevCheck.confidence,
      mockJevProbSum: jevCheck.probSum,
    },
  };
}

function buildSyntheticInventoryForSpec(spec: FleetSpec): JsonRecord {
  const code = spec.shortCode.toUpperCase();
  const statusOpts = spec.statuses.map((s) => ({ label: s, value: s }));
  const catOpts = spec.categories.map((c) => ({ label: c, value: c }));
  const transitions: Array<{ from: string; event: string; to: string; role: string }> = [];
  for (const [action, rule] of Object.entries(spec.transitions)) {
    for (const fromState of rule.from) {
      transitions.push({ from: fromState, event: action, to: rule.to, role: rule.minRole });
    }
  }

  return {
    controls: [
      {
        control_id: `${code}_TITLE`,
        feature_id: `${code}_CREATE`,
        field: 'title',
        label: `${spec.entityLabel}标题`,
        tag: 'input',
        input_type: 'text',
        required: true,
        minLength: 2,
        maxLength: 160,
      },
      {
        control_id: `${code}_AMOUNT`,
        feature_id: `${code}_CREATE`,
        field: 'amount',
        label: `${spec.entityLabel}金额`,
        tag: 'input',
        input_type: 'number',
        required: true,
        min: 1,
        max: 99999,
        step: 0.01,
      },
      {
        control_id: `${code}_QTY`,
        feature_id: `${code}_CREATE`,
        field: 'quantity',
        label: `${spec.entityLabel}数量`,
        tag: 'input',
        input_type: 'number',
        required: true,
        min: 1,
        max: 500,
        step: 1,
      },
      {
        control_id: `${code}_STATUS_FILTER`,
        feature_id: `${code}_FILTER`,
        field: 'status',
        label: '状态筛选',
        role: 'combobox',
        tag: 'select',
        options: statusOpts,
      },
      {
        control_id: `${code}_CAT_FILTER`,
        feature_id: `${code}_FILTER`,
        field: 'category',
        label: '分类筛选',
        role: 'combobox',
        tag: 'select',
        options: catOpts,
      },
      {
        control_id: `${code}_START_DATE`,
        feature_id: `${code}_DATE`,
        page_id: `${code}_LIST`,
        field: 'start_date',
        label: '开始日期',
        tag: 'input',
        input_type: 'date',
        min: '2026-01-01',
        max: '2026-12-31',
      },
      {
        control_id: `${code}_END_DATE`,
        feature_id: `${code}_DATE`,
        page_id: `${code}_LIST`,
        field: 'end_date',
        label: '结束日期',
        tag: 'input',
        input_type: 'date',
        min: '2026-01-01',
        max: '2026-12-31',
      },
    ],
    state_graphs: [
      {
        feature_id: `${code}_FLOW`,
        initial_state: spec.statuses[0],
        states: [...spec.statuses],
        transitions,
      },
    ],
    permission_rules: [
      {
        feature_id: `${code}_RBAC`,
        action: spec.defaultAction,
        allowed_roles: ['operator', 'admin'],
        denied_roles: ['auditor'],
      },
    ],
    pairwise_groups: [
      {
        feature_id: `${code}_QUERY_MATRIX`,
        parameters: [
          { name: 'status', values: spec.statuses.slice(0, 3) },
          { name: 'category', values: spec.categories.slice(0, 3) },
          { name: 'sort', values: ['seq_asc', 'amount_desc'] },
        ],
      },
    ],
  };
}

type BugTriggerFn = (inst: MockSystemInstance) => Promise<void>;

function buildBugTriggerRegistry(): Record<string, BugTriggerFn> {
  return {
    stock_not_deducted: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '库存漏扣探针单', amount: 120, quantity: 2 },
      });
    },
    coupon_math_wrong: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '优惠券算反探针单', amount: 200, quantity: 1, coupon_code: 'SAVE20' },
      });
    },
    duplicate_order_on_retry: async (inst) => {
      const token = accountTokenByRole(inst, 'operator');
      const headers = { 'Idempotency-Key': 'idem-ecom-probe-1' };
      const body = { title: '重试幂等探针单', amount: 120, quantity: 1 };
      await httpRequestJson(inst.origin, '/api/items', { method: 'POST', token, headers, body });
      await httpRequestJson(inst.origin, '/api/items', { method: 'POST', token, headers, body });
    },
    soft_200_error: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '假200未落库探针单', amount: 120, quantity: 1 },
      });
    },
    transfer_balance_drift: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/WMS001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { action: 'transfer', quantity: 2 },
      });
    },
    negative_stock_allowed: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '负库存放行探针单', amount: 100, quantity: 9999 },
      });
    },
    edit_not_persisted: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/WMS001', {
        method: 'PATCH',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '编辑未落库探针' },
      });
    },
    stage_skip_guard_broken: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/CRM001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { action: 'win' },
      });
    },
    amount_truncated: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '金额精度截断探针', amount: 188.88, quantity: 1 },
      });
    },
    delete_noop: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/CRM001', {
        method: 'DELETE',
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    unauthorized_approve: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/OA001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'buyer'),
        body: { action: 'approve_l1' },
      });
    },
    rejected_still_payable: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/OA001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'admin'),
        body: { action: 'reject' },
      });
    },
    audit_log_missing: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '漏记审计日志探针', amount: 120, quantity: 1 },
      });
    },
    priority_inverted: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: 'P0与P2反置探针', amount: 100, quantity: 1, priority: 'P0' },
      });
    },
    close_without_resolution: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/TKT001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { action: 'close', resolution: '' },
      });
    },
    status_stuck_open: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/TKT001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { action: 'assign', resolution: '分派工程师' },
      });
    },
    ledger_imbalance: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '借贷失衡探针账单', amount: 500, fee: 10, quantity: 1 },
      });
    },
    double_refund: async (inst) => {
      const token = accountTokenByRole(inst, 'admin');
      await httpRequestJson(inst.origin, '/api/items/FIN003/transition', {
        method: 'POST',
        token,
        body: { action: 'refund' },
      });
      await httpRequestJson(inst.origin, '/api/items/FIN003/transition', {
        method: 'POST',
        token,
        body: { action: 'refund' },
      });
    },
    fee_sign_flipped: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '手续费方向反置探针', amount: 500, fee: 10, quantity: 1 },
      });
    },
    draft_leaked_public: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items?visibility=public&limit=20', {
        token: accountTokenByRole(inst, 'buyer'),
      });
    },
    unpublish_stale_cache: async (inst) => {
      const token = accountTokenByRole(inst, 'operator');
      await httpRequestJson(inst.origin, '/api/items/CMS001/transition', {
        method: 'POST',
        token,
        body: { action: 'unpublish' },
      });
      await httpRequestJson(inst.origin, '/api/items?page=1&limit=10', { token });
    },
    title_xss_unescaped: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '<b>未转义标签探针</b>', amount: 100, quantity: 1 },
      });
    },
    stream_truncated_no_complete: async (inst) => {
      await httpRequestJson(inst.origin, '/api/chat/send', {
        method: 'POST',
        token: accountTokenByRole(inst, 'buyer'),
        body: { prompt: '流式截断探针提问' },
      });
    },
    wrong_turn_answer: async (inst) => {
      await httpRequestJson(inst.origin, '/api/chat/send', {
        method: 'POST',
        token: accountTokenByRole(inst, 'buyer'),
        body: { prompt: '多轮串话探针提问' },
      });
    },
    export_job_stuck: async (inst) => {
      await httpRequestJson(inst.origin, '/api/exports', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { name: '异步导出卡死探针' },
      });
    },
    kpi_sum_mismatch: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items?page=1&limit=10', {
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    page_2_duplicates_page_1: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items?page=2&limit=10', {
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    filter_ignored: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items?status=verified&q=BI001', {
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    idempotency_key_ignored: async (inst) => {
      const token = accountTokenByRole(inst, 'operator');
      const headers = { 'Idempotency-Key': 'idem-gw-probe-1' };
      const body = { title: '网关幂等忽略探针', amount: 150, quantity: 1 };
      await httpRequestJson(inst.origin, '/api/items', { method: 'POST', token, headers, body });
      await httpRequestJson(inst.origin, '/api/items', { method: 'POST', token, headers, body });
    },
    downstream_partial_commit: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '半提交未回滚探针', amount: 150, quantity: 1 },
      });
    },
    http_200_soft_500: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '网关软500探针', amount: 150, quantity: 1 },
      });
    },
    cross_tenant_leak: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items?limit=20', {
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    readonly_role_can_write: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items', {
        method: 'POST',
        token: accountTokenByRole(inst, 'auditor'),
        body: { title: '只读审计员越权写探针', amount: 100, quantity: 1 },
      });
    },
    session_tenant_confused: async (inst) => {
      await httpRequestJson(inst.origin, '/api/me', {
        token: accountTokenByRole(inst, 'operator'),
      });
    },
    modal_confirm_noop: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/SO001/transition', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { action: 'review', via: 'modal' },
      });
    },
    iframe_submit_lost: async (inst) => {
      await httpRequestJson(inst.origin, '/api/iframe-submit', {
        method: 'POST',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '内嵌表单丢失探针', amount: 260, quantity: 1 },
      });
    },
    row_action_wrong_id: async (inst) => {
      await httpRequestJson(inst.origin, '/api/items/SO002', {
        method: 'PATCH',
        token: accountTokenByRole(inst, 'operator'),
        body: { title: '行操作错改首行探针' },
      });
    },
  };
}

async function verifyInstanceRoleAndTenantGuards(inst: MockSystemInstance): Promise<void> {
  const auditorBlocked = await httpRequestJson(inst.origin, '/api/items', {
    method: 'POST',
    token: accountTokenByRole(inst, 'auditor'),
    body: { title: '只读拦截自检', amount: 80, quantity: 1 },
  });
  assert.equal(auditorBlocked.status, 403, `Clean auditor write must return 403 on ${inst.systemId}`);

  if (inst.archetype === 'multitenant-saas') {
    const listRes = await httpRequestJson(inst.origin, '/api/items?limit=50', {
      token: accountTokenByRole(inst, 'operator'),
    });
    assert.equal(listRes.status, 200);
    const items = Array.isArray(listRes.body?.items) ? (listRes.body.items as Array<{ tenantId?: string }>) : [];
    const leaked = items.filter((item) => item.tenantId !== 'tenant_alpha');
    assert.equal(leaked.length, 0, `Clean multitenant-saas ${inst.systemId} leaked foreign tenant rows`);
  }
}

async function probeAllBugsOnRepresentativeSystems(
  instances: MockSystemInstance[],
): Promise<{ verifiedBugs: number; avgResetMs: number; maxResetMs: number }> {
  const triggers = buildBugTriggerRegistry();
  const repByArchetype = new Map<string, MockSystemInstance>();
  for (const inst of instances) {
    if (!repByArchetype.has(inst.archetype)) repByArchetype.set(inst.archetype, inst);
  }

  let verifiedBugs = 0;
  const resetDurationsMs: number[] = [];

  for (const arch of ARCHETYPES) {
    const inst = repByArchetype.get(arch.id);
    assert.ok(inst, `Missing live instance for archetype ${arch.id}`);
    for (const bugId of arch.availableBugs) {
      const triggerFn = triggers[bugId];
      if (typeof triggerFn !== 'function') {
        throw new Error(`Missing trigger probe for bug ${bugId}`);
      }
      inst.setBugs([bugId]);
      await triggerFn(inst);
      const afterBugAudit: AuditState = inst.getAuditState();
      const hits = Number(afterBugAudit.faultHitCount?.[bugId] ?? 0);
      assert.ok(hits >= 1, `Bug ${bugId} on ${inst.systemId} had faultHitCount=${hits} (expected >= 1)`);

      const resetStart = performance.now();
      const resetRes = inst.reset({ clearBugs: true });
      resetDurationsMs.push(performance.now() - resetStart);
      assert.equal(resetRes.ok, true);
      assert.equal(resetRes.activeBugs.length, 0);
      verifiedBugs += 1;
    }
  }

  const maxResetMs = roundMs(Math.max(...resetDurationsMs));
  const avgResetMs = roundMs(resetDurationsMs.reduce((a, b) => a + b, 0) / resetDurationsMs.length);
  return { verifiedBugs, avgResetMs, maxResetMs };
}

async function runStage4MockFleet({
  systemCount,
  seedCount,
  tempRoot,
}: {
  systemCount: number;
  seedCount: number;
  tempRoot: string;
}): Promise<StageResult & { isolationSnapshots: IsolationSnapshot[] }> {
  const started = performance.now();
  const fleetSpecs30 = buildFleetSpecs(30) as unknown as FleetSpec[];
  assert.equal(fleetSpecs30.length, 30, 'buildFleetSpecs(30) must produce 30 system specs');

  let totalDeterministicScenarios = 0;
  for (const spec of fleetSpecs30) {
    const generated = generateDeterministicScenarios(
      buildSyntheticInventoryForSpec(spec) as unknown as Parameters<typeof generateDeterministicScenarios>[0],
    );
    assert.equal(generated.validation.valid, true, `Design validation failed for ${spec.systemId}`);
    totalDeterministicScenarios += generated.summary.total;
  }
  assert.ok(
    totalDeterministicScenarios >= 1000,
    `Expected >= 1000 deterministic scenarios across 30-system fleet, got ${totalDeterministicScenarios}`,
  );

  const activeSpecs = buildFleetSpecs(systemCount);
  const instances = (await Promise.all(
    activeSpecs.map((spec) => startMockSystem(spec, { seedCount })),
  )) as unknown as MockSystemInstance[];

  try {
    let totalSeededRecords = 0;
    const envDistribution: Record<string, number> = { dev: 0, test: 0, staging: 0 };
    for (const inst of instances) {
      const audit = inst.getAuditState();
      assert.equal(audit.recordsCount, seedCount, `Expected ${seedCount} seeded rows on ${inst.systemId}`);
      totalSeededRecords += audit.recordsCount;
      if (Object.hasOwn(envDistribution, inst.envName)) {
        envDistribution[inst.envName] = (envDistribution[inst.envName] ?? 0) + 1;
      }
    }

    const bugProbe = await probeAllBugsOnRepresentativeSystems(instances);
    assert.equal(bugProbe.verifiedBugs, TOTAL_ARCHETYPE_BUGS, `Expected all ${TOTAL_ARCHETYPE_BUGS} bugs verified`);

    await Promise.all(instances.map((inst) => verifyInstanceRoleAndTenantGuards(inst)));

    const isolationSnapshots: IsolationSnapshot[] = instances.map((inst, idx) => {
      const cleanAudit = inst.getAuditState();
      const cons = verifyDomainConservation(null, cleanAudit);
      assert.equal(cons.ok, true, `Clean domain conservation failed on ${inst.systemId}`);
      const opAcc = inst.accounts.find((a) => a.role === 'operator') ?? inst.accounts[0];
      if (!opAcc) throw new Error(`Missing operator account on ${inst.systemId}`);
      return {
        projectId: `fleet-${inst.systemId}`,
        tenantId: opAcc.tenantId,
        dataDir: join(tempRoot, 'fleet-iso', inst.systemId),
        sessionCookies: `mock_sid_${inst.systemId}=${opAcc.token}_${idx}`,
        caseIds: [`TC-${inst.systemId.toUpperCase()}-001`],
        auditState: cleanAudit,
      };
    });

    return {
      ok: true,
      durationMs: roundMs(performance.now() - started),
      isolationSnapshots,
      metrics: {
        activeSystems: instances.length,
        archetypesCovered: new Set(instances.map((i) => i.archetype)).size,
        fleetSpecsGenerated: fleetSpecs30.length,
        totalSeededSqliteRecords: totalSeededRecords,
        deterministicScenariosGenerated: totalDeterministicScenarios,
        bugsProbedAndVerified: bugProbe.verifiedBugs,
        totalCatalogBugs: TOTAL_ARCHETYPE_BUGS,
        avgResetMs: bugProbe.avgResetMs,
        maxResetMs: bugProbe.maxResetMs,
        envDistribution,
      },
    };
  } finally {
    await Promise.all(instances.map((inst) => inst.close()));
  }
}

function extractSnapshotText(toolRes: ToolResult): string {
  return String(toolRes?.value?.data?.snapshot ?? toolRes?.parsed?.data?.snapshot ?? '');
}

function findRefByRoleAndLabel(controls: SnapshotControl[], roleSet: Set<string>, pattern: RegExp): string {
  const hit = controls.find((c) => Boolean(c.ref) && roleSet.has(c.role) && pattern.test(c.label));
  if (!hit || !hit.ref) {
    throw new Error(`Unable to locate control matching ${String(pattern)} in snapshot`);
  }
  return `@${hit.ref}`;
}

function readActivePublishedCaseIds(workspaceRoot: string, projectId: string): string[] {
  return (projects.cases(projectId, { root: workspaceRoot }) as Array<{ id: unknown }>).map((c) => String(c.id));
}

async function pollReplayRunUntilFinished(
  sim: SimHandle,
  runId: string,
  timeoutMs = 45_000,
): Promise<NonNullable<NonNullable<ToolResult['value']>['data']>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const readRes = await sim.callTool('autoskill_read', {
      resource: 'run',
      query: { run_id: runId, all: true },
    });
    assert.equal(readRes.ok, true, `Failed reading run ${runId}: ${readRes.text ?? ''}`);
    const runData = readRes.value?.data;
    if (runData && typeof runData.status === 'string' && TERMINAL_RUN_STATUSES.has(runData.status)) {
      return runData;
    }
    await delay(100);
  }
  throw new Error(`Replay run ${runId} did not finish within ${timeoutMs}ms`);
}

async function triggerAndAwaitReplay(
  sim: SimHandle,
  projectId: string,
  requestId: string,
  { forceLogin = false, caseIds = null }: { forceLogin?: boolean; caseIds?: string[] | null } = {},
): Promise<{ runId: string; runData: NonNullable<NonNullable<ToolResult['value']>['data']> }> {
  const startRes = await sim.callTool('autoskill_task', {
    operation: 'run.start',
    request_id: requestId,
    payload: {
      request: {
        family: 'replay',
        project_id: projectId,
        headed: false,
        force_login: forceLogin,
        ...(Array.isArray(caseIds) ? { case_ids: caseIds } : {}),
      },
    },
  });
  assert.equal(startRes.ok, true, `run.start (${requestId}) failed: ${startRes.text ?? ''}`);
  const runId = startRes.value?.data?.run_id ?? startRes.value?.identity?.run_id;
  assert.ok(runId, `run.start (${requestId}) did not return run_id`);
  const runData = await pollReplayRunUntilFinished(sim, runId);
  return { runId, runData };
}

function buildStage5PlannedDesign(moduleName: string): JsonRecord {
  return {
    features: [{ feature_id: 'F01', id: 'F01', kind: 'input', module: moduleName, name: `${moduleName}核心核验` }],
    scenarios: [
      {
        scenario_id: 'F01.UI.SEARCH_001',
        id: 'F01.UI.SEARCH_001',
        feature_id: 'F01',
        module: moduleName,
        type: '正常',
        method: 'equivalence',
        expect_outcome: 'accept',
        name: '检索商城订单编号并校验列表展示',
        title: '检索商城订单编号并校验列表展示',
        expected: '列表精准展示目标订单记录',
      },
      {
        scenario_id: 'F01.API.LIST_001',
        id: 'F01.API.LIST_001',
        feature_id: 'F01',
        module: moduleName,
        type: '正常',
        method: 'equivalence',
        expect_outcome: 'accept',
        name: '分页查询商城订单列表接口',
        title: '分页查询商城订单列表接口',
        expected: '返回200及首屏订单数据',
      },
      {
        scenario_id: 'F01.API.COUPON_002',
        id: 'F01.API.COUPON_002',
        feature_id: 'F01',
        module: moduleName,
        type: '正常',
        method: 'decision_table',
        expect_outcome: 'accept',
        name: '创建满减订单并核验实付金额',
        title: '创建满减订单并核验实付金额',
        expected: '满200使用SAVE20立减20实付180',
      },
      {
        scenario_id: 'F01.API.INVALID_003',
        id: 'F01.API.INVALID_003',
        feature_id: 'F01',
        module: moduleName,
        type: '无效',
        method: 'boundary',
        expect_outcome: 'reject',
        name: '非法查询参数或空关键词应被校验拦截',
        title: '非法查询参数或空关键词应被校验拦截',
        expected: '接口拒绝无效请求并返回校验错误提示',
      },
    ],
    cases: [
      {
        case_id: 'TC-R5-UI-001',
        id: 'TC-R5-UI-001',
        feature_id: 'F01',
        scenario_id: 'F01.UI.SEARCH_001',
        module: moduleName,
        title: '检索商城订单编号并核验表格结果行',
        preconditions: '运营账号已登录商城工作台',
        steps: [
          '1. 在商城订单工作台核对搜索关键字输入框与查询按钮初态',
          '2. 在搜索关键字输入框填写目标订单编号 ORD001',
          '3. 点击查询按钮并核验表格展示 ORD001 与热插拔机械键盘订单-001',
        ],
        expected: ['3. 表格展示 ORD001 与热插拔机械键盘订单-001'],
      },
      {
        case_id: 'TC-R5-API-001',
        id: 'TC-R5-API-001',
        feature_id: 'F01',
        scenario_id: 'F01.API.LIST_001',
        module: moduleName,
        title: '查询商城订单列表首屏记录接口',
        preconditions: '携带有效运营鉴权令牌',
        steps: ['1. 在商城订单列表发起分页查询请求'],
        expected: ['1. 返回 HTTP 200 且包含 ORD001'],
      },
      {
        case_id: 'TC-R5-API-002',
        id: 'TC-R5-API-002',
        feature_id: 'F01',
        scenario_id: 'F01.API.COUPON_002',
        module: moduleName,
        title: '创建商城满减订单并校验实付抵扣金额',
        preconditions: '携带有效运营鉴权令牌且库存充足',
        steps: ['1. 在商城订单接口提交200元满减订单与优惠券 SAVE20'],
        expected: ['1. 返回 HTTP 201 且实付金额 payable 为 180'],
      },
      {
        case_id: 'TC-R5-NEG-003',
        id: 'TC-R5-NEG-003',
        feature_id: 'F01',
        scenario_id: 'F01.API.INVALID_003',
        module: moduleName,
        title: '非法查询参数拒绝校验负例',
        preconditions: '携带有效运营鉴权令牌',
        steps: ['1. 在商城订单查询输入框提交空值或非法字符'],
        expected: ['1. 返回校验失败错误提示并拒绝非法请求'],
      },
    ],
  };
}

async function recordLoginAndFreezeDesign(
  sim: SimHandle,
  mockSys: MockSystemInstance,
): Promise<{ projectId: string; operator: MockAccount; loginCaseId: string }> {
  const operator = mockSys.accounts.find((a) => a.role === 'operator') ?? mockSys.accounts[0];
  if (!operator) throw new Error(`Missing operator account on ${mockSys.systemId}`);
  await sim.callTool('autoskill_browser', { args: ['open', `${mockSys.origin}/login`] }, { throwOnError: true });
  const loginSnap = await sim.callTool('autoskill_browser', { args: ['snapshot'] }, { throwOnError: true });
  const loginControls = parseSnapshotControls(extractSnapshotText(loginSnap)) as unknown as SnapshotControl[];

  const inputRoles = new Set(['textbox', 'searchbox']);
  const btnRoles = new Set(['button']);
  const userRef = findRefByRoleAndLabel(loginControls, inputRoles, /账号/);
  const passRef = findRefByRoleAndLabel(loginControls, inputRoles, /密码/);
  const loginBtnRef = findRefByRoleAndLabel(loginControls, btnRoles, /登录系统/);

  await sim.callTool('autoskill_browser', { args: ['fill', userRef, operator.username] }, { throwOnError: true });
  await sim.callTool('autoskill_browser', { args: ['fill', passRef, operator.password] }, { throwOnError: true });
  await sim.callTool('autoskill_browser', { args: ['click', loginBtnRef] }, { throwOnError: true });

  const appSnap = await sim.callTool('autoskill_browser', { args: ['snapshot'] }, { throwOnError: true });
  const appControls = parseSnapshotControls(extractSnapshotText(appSnap)) as unknown as SnapshotControl[];
  const headingRef = findRefByRoleAndLabel(appControls, new Set(['heading']), /星选电商/);
  await sim.callTool(
    'autoskill_browser',
    { args: ['assert', 'contains', headingRef, '星选电商'] },
    { throwOnError: true },
  );

  const loginSubmit = await sim.callTool('autoskill_task', {
    operation: 'case.submit',
    request_id: 's5-login-submit',
    payload: {
      as_login: true,
      module: '登录认证',
      title: '验证运营账号登录商城订单中心',
      steps: ['1. 输入运营账号与密码并点击登录系统'],
      expected: ['1. 进入商城工作台并显示主标题'],
    },
  });
  assert.equal(loginSubmit.ok, true, `Login case.submit failed: ${loginSubmit.text ?? ''}`);
  const loginCaseId = loginSubmit.value?.data?.published_ids?.[0];
  assert.ok(loginCaseId, `Login case must cold-verify and publish: ${loginSubmit.text ?? ''}`);
  const projectId = loginSubmit.value?.identity?.project_id ?? loginSubmit.value?.data?.project_id;
  assert.ok(projectId, 'Expected bound projectId after login case.submit');

  const interactiveRoles = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'button', 'checkbox', 'radio', 'switch', 'spinbutton']);
  const visibleControls = appControls
    .filter((c) => Boolean(c.ref) && interactiveRoles.has(String(c.role ?? '').toLowerCase()) && !/退出|logout|sign\s*out/i.test(String(c.label ?? '')))
    .slice(0, 6)
    .map((c, idx) => ({
      feature_id: 'F01',
      role: c.role,
      label: c.label || `ctrl_${idx + 1}`,
      selector: `[data-ref="${c.ref ?? ''}"]`,
    }));

  const invRes = await sim.callTool('autoskill_task', {
    operation: 'inventory.scan',
    request_id: 's5-inv-scan',
    payload: { project_id: projectId, url: `${mockSys.origin}/app`, module: '商城订单', visible_controls: visibleControls },
  });
  assert.equal(invRes.ok, true, `inventory.scan failed: ${invRes.text ?? ''}`);

  const appendRes = await sim.callTool('autoskill_task', {
    operation: 'design.append',
    request_id: 's5-design-append',
    payload: { project_id: projectId, ...buildStage5PlannedDesign('商城订单') },
  });
  assert.equal(appendRes.ok, true, `design.append failed: ${appendRes.text ?? ''}`);

  const freezeRes = await sim.callTool('autoskill_task', {
    operation: 'design.review',
    request_id: 's5-design-freeze',
    payload: { project_id: projectId, freeze: true },
  });
  assert.equal(freezeRes.ok, true, `design.review(freeze:true) failed: ${freezeRes.text ?? ''}`);
  assert.equal(
    freezeRes.value?.data?.approved,
    true,
    `design.review(freeze:true) did not approve freeze: ${freezeRes.text ?? ''}`,
  );

  return { projectId, operator, loginCaseId };
}

async function recordAndBatchColdVerifyCases(
  sim: SimHandle,
  projectId: string,
  deliveryDir: string,
): Promise<{ uiCaseId: string; apiListCaseId: string; apiCouponCaseId: string }> {
  const snapRes = await sim.callTool('autoskill_browser', { args: ['snapshot', '--full'] }, { throwOnError: true });
  const controls = parseSnapshotControls(extractSnapshotText(snapRes)) as unknown as SnapshotControl[];
  const searchRef = findRefByRoleAndLabel(controls, new Set(['textbox', 'searchbox']), /搜索关键字/);
  const queryBtnRef = findRefByRoleAndLabel(controls, new Set(['button']), /^查询$/);

  await sim.callTool('autoskill_browser', { args: ['fill', searchRef, 'ORD001'] }, { throwOnError: true });
  await sim.callTool('autoskill_browser', { args: ['click', queryBtnRef] }, { throwOnError: true });
  const tableSnap = await sim.callTool('autoskill_browser', { args: ['snapshot', '--full'] }, { throwOnError: true });
  const tableControls = parseSnapshotControls(extractSnapshotText(tableSnap)) as unknown as SnapshotControl[];
  const rowCell = tableControls.find((c) => Boolean(c.ref) && /热插拔机械键盘订单-001/.test(c.label));
  const assertTarget = rowCell?.ref ? `@${rowCell.ref}` : 'testid=entity-table';
  await sim.callTool(
    'autoskill_browser',
    { args: ['assert', 'contains', assertTarget, '热插拔机械键盘订单-001'] },
    { throwOnError: true },
  );

  const uiSubmit = await sim.callTool('autoskill_task', {
    operation: 'case.submit',
    request_id: 's5-submit-ui-001',
    payload: {
      project_id: projectId,
      case_id: 'TC-R5-UI-001',
      defer_verify: true,
      module: '商城订单',
      title: '检索商城订单编号并核验表格结果行',
      steps: [
        '1. 在商城订单工作台核对搜索关键字输入框与查询按钮初态',
        '2. 在搜索关键字输入框填写目标订单编号 ORD001',
        '3. 点击查询按钮并核验表格展示 ORD001 与热插拔机械键盘订单-001',
      ],
      expected: ['3. 表格展示 ORD001 与热插拔机械键盘订单-001'],
    },
  });
  assert.equal(uiSubmit.ok, true, `UI case.submit failed: ${uiSubmit.text ?? ''}`);
  const uiCaseId = uiSubmit.value?.data?.case_id ?? uiSubmit.value?.data?.resolved_case_ids?.[0];
  assert.ok(uiCaseId, 'UI case must be staged for batch cold verification');

  const authHeaders = { Authorization: BEARER_ENV_TOKEN_REF };
  const apiListSubmit = await sim.callTool('autoskill_task', {
    operation: 'case.submit',
    request_id: 's5-submit-api-001',
    payload: {
      project_id: projectId,
      case_id: 'TC-R5-API-001',
      kind: 'api',
      no_login: true,
      defer_verify: true,
      feature_id: 'F01',
      module: '商城订单',
      title: '查询商城订单列表首屏记录接口',
      method: 'GET',
      path: '/api/items?page=1&limit=5',
      headers: authHeaders,
      assertions: { status: 200, body_contains: ['ORD001'] },
      steps: ['1. 在商城订单列表发起首屏分页查询'],
      expected: ['1. 返回 HTTP 200 且包含 ORD001'],
    },
  });
  assert.equal(apiListSubmit.ok, true, `API list case.submit failed: ${apiListSubmit.text ?? ''}`);
  const apiListCaseId = apiListSubmit.value?.data?.case_id ?? apiListSubmit.value?.data?.resolved_case_ids?.[0];
  assert.ok(apiListCaseId, 'API list case must be staged');

  const apiCouponSubmit = await sim.callTool('autoskill_task', {
    operation: 'case.submit',
    request_id: 's5-submit-api-002',
    payload: {
      project_id: projectId,
      case_id: 'TC-R5-API-002',
      kind: 'api',
      no_login: true,
      defer_verify: true,
      feature_id: 'F01',
      module: '商城订单',
      title: '创建商城满减订单并校验实付抵扣金额',
      method: 'POST',
      path: '/api/items',
      headers: authHeaders,
      json: {
        title: '双速闭环满减核验单',
        amount: 200,
        quantity: 1,
        coupon_code: 'SAVE20',
      },
      assertions: { status: 201, body_contains: ['"payable":180'] },
      steps: ['1. 在商城订单接口提交200元满减订单与优惠券 SAVE20'],
      expected: ['1. 返回 HTTP 201 且实付金额 payable 为 180'],
    },
  });
  assert.equal(apiCouponSubmit.ok, true, `API coupon case.submit failed: ${apiCouponSubmit.text ?? ''}`);
  const apiCouponCaseId = apiCouponSubmit.value?.data?.case_id ?? apiCouponSubmit.value?.data?.resolved_case_ids?.[0];
  assert.ok(apiCouponCaseId, 'API coupon case must be staged');

  await sim.callTool('autoskill_browser', { args: ['close'] });

  const coldVerifyRes = await sim.callTool('autoskill_task', {
    operation: 'report.build',
    request_id: 's5-cold-verify-publish',
    payload: {
      project_id: projectId,
      verify: true,
      delivery_dir: deliveryDir,
      reason: '批量冷启验真并入库正式 UI 与 API 用例',
    },
  });
  assert.equal(coldVerifyRes.ok, true, `Batch cold verification failed: ${coldVerifyRes.text ?? ''}`);

  return { uiCaseId, apiListCaseId, apiCouponCaseId };
}

async function exportStage5Workbook(
  sim: SimHandle,
  projectId: string,
  stage5Workspace: string,
  deliveryDir: string,
  r9RunId: string,
): Promise<{ reportId: string; workbookPath: string }> {
  const finalDeliveryDir = join(deliveryDir, 'final');
  const reportRes = await sim.callTool('autoskill_task', {
    operation: 'report.build',
    request_id: 's5-report-build-final',
    payload: {
      project_id: projectId,
      verify: false,
      delivery_dir: finalDeliveryDir,
      reason: 'R1-R12 录制、冷启验真与三态回放全量闭环完成',
    },
  });
  assert.equal(reportRes.ok, true, `report.build failed: ${reportRes.text ?? ''}`);
  assert.ok(reportRes.value?.data?.report_id, 'report.build must return report_id');

  const runReportId = `run_${r9RunId}`;
  const dlResp = await sim.service.download(sim.agent, runReportId, 'excel');
  assert.equal(dlResp.status, 200, `Run workbook download failed with HTTP ${dlResp.status}`);
  const runEvidenceDir = join(stage5Workspace, '.local', 'runs', r9RunId);
  mkdirSync(runEvidenceDir, { recursive: true });
  const workbookPath = join(runEvidenceDir, `${r9RunId}-14col.xlsx`);
  writeFileSync(workbookPath, Buffer.from(await dlResp.arrayBuffer()));
  return { reportId: runReportId, workbookPath };
}

interface Stage5Output extends StageResult {
  workspaceRoot: string;
  projectId: string;
  reportId: string;
  workbookPath: string;
  testedBugIds: string[];
  impactedCaseIdsByBug: Record<string, string[]>;
  r7RunId: string;
  r8RunId: string;
  r9RunId: string;
  r8AuditState: AuditState;
  r8Results: RunResultItem[];
  r9Results: RunResultItem[];
  beforeR9Audit: AuditState;
  afterR9Audit: AuditState;
  isolationSnapshot: IsolationSnapshot;
}

async function runStage5EndToEndLoop({
  jevServer,
  sharedRoot,
}: {
  jevServer: JevServerHandle;
  sharedRoot: string;
}): Promise<Stage5Output> {
  const started = performance.now();
  const stage5Workspace = join(sharedRoot, 'stage5-ws');
  mkdirSync(stage5Workspace, { recursive: true });
  const deliveryDir = join(stage5Workspace, 'delivery');
  const mockSys = (await startMockSystem('ecommerce-01', { seedCount: 60, useFileDb: true })) as unknown as MockSystemInstance;
  const opAcc = mockSys.accounts.find((a) => a.role === 'operator') ?? mockSys.accounts[0];
  if (!opAcc) throw new Error('Missing operator account on ecommerce-01');
  secrets.setSecret('MOCK_ECOM_OP_TOKEN', opAcc.token, stage5Workspace);
  let sim: SimHandle | null = null;

  try {
    sim = (await createCordisSimulator({
      workspace: stage5Workspace,
      headed: false,
      env: {
        AUTOSKILL_JEV_URL: jevServer.url,
        AUTOSKILL_JEV_KEY: jevServer.key,
        AUTOSKILL_JEV_MODEL: jevServer.model,
        AUTOSKILL_JEV_AUTO: '1',
        AUTOSKILL_DELIVERY_DIR: deliveryDir,
        MOCK_ECOM_OP_TOKEN: opAcc.token,
      },
    } as unknown as Parameters<typeof createCordisSimulator>[0])) as unknown as SimHandle;

    const { projectId, operator } = await recordLoginAndFreezeDesign(sim, mockSys);
    const { uiCaseId, apiListCaseId, apiCouponCaseId } = await recordAndBatchColdVerifyCases(
      sim,
      projectId,
      deliveryDir,
    );
    const activeCases = readActivePublishedCaseIds(stage5Workspace, projectId);
    assert.ok(
      activeCases.includes(uiCaseId) && activeCases.includes(apiListCaseId) && activeCases.includes(apiCouponCaseId),
      `Expected UI+API cases in active library, got: ${activeCases.join(', ')}`,
    );

    const r7 = await triggerAndAwaitReplay(sim, projectId, 's5-run-r7-clean');
    assert.equal(r7.runData.status, 'Pass', `Expected R7 normal replay Pass, got ${String(r7.runData.status)}`);
    assert.equal(r7.runData.failed, 0);
    assert.equal(r7.runData.blocked, 0);
    assert.ok((r7.runData.passed ?? 0) >= 3, `Expected >= 3 business cases passed in R7, got ${String(r7.runData.passed)}`);
    assert.equal(r7.runData.passed, r7.runData.total);

    mockSys.setBugs(['coupon_math_wrong']);
    const r8 = await triggerAndAwaitReplay(sim, projectId, 's5-run-r8-bug-on', { caseIds: [apiListCaseId, apiCouponCaseId] });
    const r8AuditState = mockSys.getAuditState();
    assert.equal(r8.runData.status, 'Fail', `Expected R8 bug-on replay Fail, got ${String(r8.runData.status)}`);
    assert.ok(
      Number(r8AuditState.faultHitCount?.coupon_math_wrong ?? 0) >= 1,
      'Expected coupon_math_wrong faultHitCount >= 1 during R8 replay',
    );
    const r8Impacted = (r8.runData.results ?? []).find((r) => r.case_id === apiCouponCaseId);
    const r8Detail = (typeof r8Impacted?.detail === 'string'
      ? JSON.parse(r8Impacted.detail)
      : r8Impacted?.detail) as { category?: string } | undefined;
    const r8Category = r8Impacted?.category || r8Detail?.category;
    assert.equal(r8Impacted?.status, 'Fail');
    assert.equal(r8Category, 'assertion_failed');

    mockSys.reset({ clearBugs: true });
    const beforeR9Audit = mockSys.getAuditState();
    const r9 = await triggerAndAwaitReplay(sim, projectId, 's5-run-r9-bug-off', { forceLogin: true });
    const afterR9Audit = mockSys.getAuditState();
    assert.equal(r9.runData.status, 'Pass', `Expected R9 regression replay Pass, got ${String(r9.runData.status)}`);
    assert.equal(r9.runData.failed, 0);
    assert.equal(r9.runData.blocked, 0);
    assert.equal(r9.runData.passed, r9.runData.total);

    const { reportId, workbookPath } = await exportStage5Workbook(sim, projectId, stage5Workspace, deliveryDir, r9.runId);
    assert.equal(existsSync(workbookPath), true, 'Exported 14-column .xlsx workbook must exist');
    assert.ok(statSync(workbookPath).size > 0, 'Exported .xlsx workbook must be non-empty');

    return {
      ok: true,
      durationMs: roundMs(performance.now() - started),
      workspaceRoot: stage5Workspace,
      projectId,
      reportId,
      workbookPath,
      testedBugIds: ['coupon_math_wrong'],
      impactedCaseIdsByBug: { coupon_math_wrong: [apiCouponCaseId] },
      r7RunId: r7.runId,
      r8RunId: r8.runId,
      r9RunId: r9.runId,
      r8AuditState,
      r8Results: r8.runData.results ?? [],
      r9Results: r9.runData.results ?? [],
      beforeR9Audit,
      afterR9Audit,
      isolationSnapshot: {
        projectId,
        tenantId: operator.tenantId,
        dataDir: join(stage5Workspace, 'projects', projectId),
        sessionCookies: `mock_s5_sid=${operator.token}`,
        caseIds: activeCases,
        auditState: afterR9Audit,
      },
      metrics: {
        publishedFormalCases: activeCases.length,
        r7CleanReplayStatus: `${String(r7.runData.status)} (${String(r7.runData.passed)}/${String(r7.runData.total)})`,
        r8DefectReplayStatus: `${String(r8.runData.status)} (category=assertion_failed, hits=${String(r8AuditState.faultHitCount?.coupon_math_wrong ?? 0)})`,
        r9RegressionStatus: `${String(r9.runData.status)} (${String(r9.runData.passed)}/${String(r9.runData.total)})`,
        workbookBytes: statSync(workbookPath).size,
      },
    };
  } finally {
    if (sim) await sim.close();
    await mockSys.close();
  }
}

function countExternalUrlsInWorkspaceSqlite(workspaceRoots: string[]): number {
  let externalSystemDeps = 0;
  for (const root of workspaceRoots) {
    const dbFile = join(root, '.local', 'autoskill.db');
    if (!existsSync(dbFile)) continue;
    const conn = new DatabaseSync(dbFile, { readOnly: true, timeout: 5000 });
    try {
      const projRows = conn.prepare('SELECT base_url FROM projects').all() as Array<{ base_url?: unknown }>;
      for (const row of projRows) {
        if (row?.base_url && !isLoopbackUrl(String(row.base_url))) externalSystemDeps += 1;
      }
    } finally {
      conn.close();
    }
  }
  return externalSystemDeps;
}

function runStage6IndependentOracle({
  stage1,
  stage4,
  stage5,
  networkTelemetry,
  workspaceRoots,
}: {
  stage1: StageResult & { scanReport: Awaited<ReturnType<typeof scanAllCapabilities>> };
  stage4: StageResult & { isolationSnapshots: IsolationSnapshot[] };
  stage5: Stage5Output;
  networkTelemetry: NetworkTelemetry;
  workspaceRoots: string[];
}): StageResult {
  const started = performance.now();
  const combinedSnapshots = [...stage4.isolationSnapshots, stage5.isolationSnapshot];

  const invariants = verifySystemInvariants({
    requireAll: true,
    scanReport: stage1.scanReport,
    floors: STATIC_FLOORS,
    beforeAudit: stage5.beforeR9Audit,
    afterAudit: stage5.afterR9Audit,
    noFalsePass: {
      beforeAudit: stage5.beforeR9Audit,
      afterAudit: stage5.afterR9Audit,
      workspaceRoot: stage5.workspaceRoot,
      projectId: stage5.projectId,
      runId: stage5.r9RunId,
    },
    isolationSnapshots: combinedSnapshots,
    defectMatrix: {
      bugIds: stage5.testedBugIds,
      r8AuditState: stage5.r8AuditState,
      r8Results: stage5.r8Results,
      r9Results: stage5.r9Results,
      impactedCaseIdsByBug: stage5.impactedCaseIdsByBug,
    },
    workbook: {
      workbookPath: stage5.workbookPath,
      workspaceRoot: stage5.workspaceRoot,
      projectId: stage5.projectId,
      runId: stage5.r9RunId,
    },
  });

  const isolationCheck = verifyCrossProjectIsolation(
    combinedSnapshots as unknown as Parameters<typeof verifyCrossProjectIsolation>[0],
  );
  const workbookCheck = verifyWorkbookEvidenceParity({
    workbookPath: stage5.workbookPath,
    workspaceRoot: stage5.workspaceRoot,
    projectId: stage5.projectId,
    runId: stage5.r9RunId,
  } as unknown as Parameters<typeof verifyWorkbookEvidenceParity>[0]);

  const externalAiCalls = networkTelemetry.externalFetchUrls.length;
  const externalSystemDeps = countExternalUrlsInWorkspaceSqlite(workspaceRoots) + networkTelemetry.externalFetchUrls.length;
  const falsePassCount = invariants.noFalsePass?.falsePassCount ?? -1;
  const duplicateSubmissionCount = invariants.noFalsePass?.duplicateSubmissionCount ?? -1;
  const crossProjectContaminationCount = isolationCheck.crossProjectContaminationCount;
  const tpr = invariants.defectDetectionMatrix?.tpr ?? 0;
  const fpr = invariants.defectDetectionMatrix?.fpr ?? 1;
  const conservationOk = Boolean(invariants.domainConservation?.ok);
  const workbookParityOk = Boolean(workbookCheck.ok && invariants.workbookEvidenceParity?.ok);

  assert.equal(workbookParityOk, true, `Workbook parity failed: ${JSON.stringify(workbookCheck.violations)}`);
  assert.equal(invariants.ok, true, `System invariants failed: ${JSON.stringify(invariants.violations)}`);
  assert.equal(externalAiCalls, 0, `Expected externalAiCalls === 0, got ${externalAiCalls}`);
  assert.equal(externalSystemDeps, 0, `Expected externalSystemDeps === 0, got ${externalSystemDeps}`);
  assert.equal(falsePassCount, 0, `Expected falsePassCount === 0, got ${falsePassCount}`);
  assert.equal(duplicateSubmissionCount, 0, `Expected duplicateSubmissionCount === 0, got ${duplicateSubmissionCount}`);
  assert.equal(crossProjectContaminationCount, 0, `Expected crossProjectContaminationCount === 0, got ${crossProjectContaminationCount}`);
  assert.equal(tpr, 1, `Expected defectDetection.tpr === 1, got ${tpr}`);
  assert.equal(fpr, 0, `Expected defectDetection.fpr === 0, got ${fpr}`);
  assert.equal(conservationOk, true, 'Expected conservationOk === true');
  assert.equal(workbookParityOk, true, `Workbook parity failed: ${JSON.stringify(workbookCheck.violations)}`);

  return {
    ok: true,
    durationMs: roundMs(performance.now() - started),
    metrics: {
      oracleFingerprint: ORACLE_ENGINE_FINGERPRINT,
      evaluatedChecks: invariants.evaluatedChecks,
      externalAiCalls,
      externalSystemDeps,
      falsePassCount,
      duplicateSubmissionCount,
      crossProjectContaminationCount,
      defectDetection: { tpr, fpr },
      conservationOk,
      workbookParityOk,
      workbookSheetsVerified: workbookCheck.sheetsVerified,
      workbookCaseCount: workbookCheck.caseCount,
      checkedScreenshots: workbookCheck.checkedScreenshots,
      loopbackFetchCallsAudited: networkTelemetry.loopbackFetchCalls,
    },
  };
}

function formatStageLine(stageNo: number, label: string, stageObj: StageResult | undefined, summaryText: string): string {
  const badge = stageObj?.ok ? 'PASS' : 'FAIL';
  const ms = String(stageObj?.durationMs ?? 0).padStart(7, ' ');
  return `  [${badge}] Stage ${stageNo} (${ms} ms) | ${label}\n         └─ ${summaryText}`;
}

function renderHumanScorecard(report: VerificationReport): string {
  const s1 = report.stages.stage1?.metrics ?? {};
  const s2 = report.stages.stage2?.metrics ?? {};
  const s3 = report.stages.stage3?.metrics ?? {};
  const s4 = report.stages.stage4?.metrics ?? {};
  const s5 = report.stages.stage5?.metrics ?? {};
  const s6 = report.stages.stage6?.metrics ?? {};
  const defectDetection = s6.defectDetection as { tpr?: number; fpr?: number } | undefined;

  const lines = [
    '========================================================================================',
    `  autoSkill Dual-Speed Full-Dimension Offline Mock Platform Verifier [${report.mode.toUpperCase()}]`,
    '========================================================================================',
    `  Status: ${report.ok ? 'ALL GATES PASSED (100%)' : 'VERIFICATION FAILED'} | Total Duration: ${report.totalDurationMs} ms${report.fastBudgetEnforced ? ` (Budget < ${FAST_BUDGET_MS} ms)` : ''} | Node: ${report.nodeVersion}`,
    '----------------------------------------------------------------------------------------',
    formatStageLine(
      1,
      'P0 全系统能力双源对账',
      report.stages.stage1,
      `Tools=${String(s1.dshToolCount)}, Params=${String(s1.declaredPluginFieldCount)} (CLI Opts=${String(s1.cliOptionCount)}), CLI=${String(s1.cliLeafCommandCount)}, BrowserOps=${String(s1.browserSubcommandCount)}, Routes=${String(s1.httpRouteCount)}, Diffs=${String(s1.undeclaredDiffCount)}`,
    ),
    formatStageLine(
      2,
      'P1 16类输入变异 & IPO/IPOG-t 正交矩阵',
      report.stages.stage2,
      `Classes=${String(s2.mutationClassCount)}/16 (${String(s2.totalMutations)} samples), ClickVariants=${String(s2.clickVariantCount)}/9, Tables=${String(s2.orthogonalTableCount)} (2-Way=${Number(s2.twoWayPairCoverage ?? 0) * 100}% / 3-Way=${Number(s2.threeWayTripleCoverage ?? 0) * 100}%)`,
    ),
    formatStageLine(
      3,
      'P2 A01-A12 行为画像 & 128K/256K/1M 压缩恢复',
      report.stages.stage3,
      `Profiles=${String(s3.profilesPassed)}/${String(s3.profilesTotal)} COMPLETED, Steps=${String(s3.totalStepsExecuted)}, SelfHealed=${String(s3.errorsSelfCorrected)}, Windows=${String(s3.contextWindowsVerified)} (Compaction=OK), JevSum=${String(s3.mockJevProbSum)}`,
    ),
    formatStageLine(
      4,
      'P3 异构业务系统集群 & 37 项缺陷探针',
      report.stages.stage4,
      `Systems=${String(s4.activeSystems)} (Archetypes=${String(s4.archetypesCovered)}/12), SQLiteRows=${String(s4.totalSeededSqliteRecords)}, DesignScenarios=${String(s4.deterministicScenariosGenerated)}, Bugs=${String(s4.bugsProbedAndVerified)}/${String(s4.totalCatalogBugs)}, AvgReset=${String(s4.avgResetMs)}ms`,
    ),
    formatStageLine(
      5,
      'R1-R12 真实引擎 + Playwright 三态闭环 & 14列工作簿',
      report.stages.stage5,
      `Cases=${String(s5.publishedFormalCases)}, R7=${String(s5.r7CleanReplayStatus)}, R8=${String(s5.r8DefectReplayStatus)}, R9=${String(s5.r9RegressionStatus)}, XLSX=${String(s5.workbookBytes)}B`,
    ),
    formatStageLine(
      6,
      'P4 独立结果校验引擎 (Oracle) 六大不变式终审',
      report.stages.stage6,
      `extAI=${String(s6.externalAiCalls)}, extDeps=${String(s6.externalSystemDeps)}, falsePass=${String(s6.falsePassCount)}, dupSub=${String(s6.duplicateSubmissionCount)}, crossContam=${String(s6.crossProjectContaminationCount)}, TPR=${String(defectDetection?.tpr)}/FPR=${String(defectDetection?.fpr)}, Conservation=${String(s6.conservationOk)}, WorkbookParity=${String(s6.workbookParityOk)}`,
    ),
  ];

  if (report.errors.length > 0) {
    lines.push('----------------------------------------------------------------------------------------');
    for (const err of report.errors) {
      lines.push(`  [ERROR] ${err}`);
    }
  }
  lines.push('========================================================================================');
  return `${lines.join('\n')}\n`;
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: node scripts/verify-mock-platform.mts [options]',
      '',
      'Options:',
      '  --fast                Default fast 6-stage closed-loop verification (< 30s, 12 archetypes / 720 SQLite rows)',
      '  --full                Full 30-system fleet verification (30 systems / 1,800+ SQLite rows)',
      '  --systems <N>         Override concurrent mock business system count (e.g. 12 or 30)',
      '  --seed-count <N>      Override initial SQLite business records per system (default: 60)',
      '  --seed <N>            Deterministic PRNG seed (default: 20261213)',
      '  --json                Print machine-readable JSON report to stdout',
      '  --report-out <path>   Write JSON verification report to the given path',
      '  -h, --help            Show this help message',
      '',
    ].join('\n'),
  );
}

export async function runVerification(cliOpts: CliOptions): Promise<VerificationReport> {
  const overallStart = performance.now();
  const auditor = installOutboundNetworkAuditor();
  const stages: VerificationReport['stages'] = {};
  const errors: string[] = [];
  await withTempDir('autoskill-verify-shared-', async (sharedRoot) => {
    const serverWorkspace = join(sharedRoot, 'server-ws');
    let jevServer: JevServerHandle | null = null;
    let p2MockTarget: MockSystemInstance | null = null;
    let sharedSim: SimHandle | null = null;

    try {
      const jev = (await startMockJevServer({ key: 'mock-jev-token-verify' })) as unknown as JevServerHandle;
      jevServer = jev;

      const runLaneA = async () => {
        const mockTarget = (await startMockSystem('ecommerce-01', { seedCount: 30 })) as unknown as MockSystemInstance;
        p2MockTarget = mockTarget;
        const p2OpToken = accountTokenByRole(mockTarget, 'operator');
        mkdirSync(serverWorkspace, { recursive: true });
        secrets.setSecret('MOCK_ECOM_OP_TOKEN', p2OpToken, serverWorkspace);

        const sim = (await createCordisSimulator({
          workspace: serverWorkspace,
          headed: false,
          env: {
            AUTOSKILL_JEV_URL: jev.url,
            AUTOSKILL_JEV_KEY: jev.key,
            AUTOSKILL_JEV_MODEL: jev.model,
            AUTOSKILL_JEV_AUTO: '1',
            AUTOSKILL_DELIVERY_DIR: join(serverWorkspace, 'delivery'),
            MOCK_ECOM_OP_TOKEN: p2OpToken,
          },
        } as unknown as Parameters<typeof createCordisSimulator>[0])) as unknown as SimHandle;
        sharedSim = sim;

        const stage1 = await runStage1CapabilityParity();
        stages.stage1 = { ok: stage1.ok, durationMs: stage1.durationMs, metrics: stage1.metrics };

        const stage2 = await runStage2ParameterMutator(sim, cliOpts.seed);
        stages.stage2 = stage2;

        const stage3 = await runStage3AgentProfiles({
          serverOrigin: sim.origin,
          serverWorkspace,
          mockTarget,
          tempRoot: sharedRoot,
          seed: cliOpts.seed,
        });
        stages.stage3 = stage3;

        const stage4 = await runStage4MockFleet({
          systemCount: cliOpts.systemCount,
          seedCount: cliOpts.seedCount,
          tempRoot: sharedRoot,
        });
        stages.stage4 = { ok: stage4.ok, durationMs: stage4.durationMs, metrics: stage4.metrics };
        return { stage1, stage4 };
      };

      const runLaneB = async () => {
        const stage5 = await runStage5EndToEndLoop({ jevServer: jev, sharedRoot });
        stages.stage5 = { ok: stage5.ok, durationMs: stage5.durationMs, metrics: stage5.metrics };
        return stage5;
      };

      const [laneARes, laneBRes] = await Promise.allSettled([runLaneA(), runLaneB()]);
      if (laneARes.status === 'rejected') throw laneARes.reason;
      if (laneBRes.status === 'rejected') throw laneBRes.reason;
      const { stage1, stage4 } = laneARes.value;
      const stage5 = laneBRes.value;

      const stage6 = runStage6IndependentOracle({
        stage1,
        stage4,
        stage5,
        networkTelemetry: auditor.telemetry,
        workspaceRoots: [serverWorkspace, stage5.workspaceRoot],
      });
      stages.stage6 = stage6;
    } catch (error: unknown) {
      errors.push(error instanceof Error ? (error.stack || error.message) : String(error));
    } finally {
      auditor.restore();
      if (sharedSim !== null) await (sharedSim as SimHandle).close().catch(() => undefined);
      if (p2MockTarget !== null) await (p2MockTarget as MockSystemInstance).close().catch(() => undefined);
      if (jevServer !== null) await (jevServer as JevServerHandle).close().catch(() => undefined);
    }
  });

  const totalDurationMs = roundMs(performance.now() - overallStart);
  if (cliOpts.enforceFastBudget && totalDurationMs >= FAST_BUDGET_MS) {
    errors.push(`--fast total duration ${totalDurationMs}ms exceeded hard ceiling ${FAST_BUDGET_MS}ms`);
  }

  const allStagesOk = (['stage1', 'stage2', 'stage3', 'stage4', 'stage5', 'stage6'] as const).every(
    (key) => stages[key]?.ok === true,
  );

  return {
    ok: allStagesOk && errors.length === 0,
    mode: cliOpts.mode,
    fastBudgetEnforced: cliOpts.enforceFastBudget,
    fastBudgetLimitMs: FAST_BUDGET_MS,
    totalDurationMs,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    config: {
      systemCount: cliOpts.systemCount,
      seedCount: cliOpts.seedCount,
      seed: cliOpts.seed,
    },
    stages,
    errors,
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let cliOpts: CliOptions;
  try {
    cliOpts = parseCliArgs(argv);
  } catch (error: unknown) {
    process.stderr.write(`[verify-mock-platform] CLI Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return 1;
  }

  if (cliOpts.help) {
    printHelp();
    return 0;
  }

  const report = await runVerification(cliOpts);

  if (cliOpts.reportOut) {
    mkdirSync(dirname(cliOpts.reportOut), { recursive: true });
    writeFileSync(cliOpts.reportOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (cliOpts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderHumanScorecard(report));
  }

  if (!report.ok) {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await main();
  process.exit(exitCode);
}
