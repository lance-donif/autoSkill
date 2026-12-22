import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextBudget, simulateBudgetTier } from '../../plugin/context-budget.mts';
import { compactionCheckpoint, simulateCompactionRecovery } from '../../plugin/host-compaction.mts';
import { attachContext } from '../../plugin/host-context.mts';
import { readRoute, taskRoute } from '../../plugin/host-operations.mts';
import { HostService } from '../../plugin/host-service.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import type { CollectEvidenceResult } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { classifyGaps, GAP_CATEGORIES, GAP_PRIORITIES } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import type { BuildCoverageMatrixResult } from '../../skills/autoskill/app/autoskill/coverage/matrix.mts';
import type { DeriveObligationsResult, FeatureObligation, ScenarioObligation } from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { parseRenderedJsonBody } from '../support/dsh-assertions.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

type ToolServiceParam = Parameters<typeof toolDefinitions>[0];
type ToolHostParam = Parameters<typeof toolDefinitions>[1];
type ToolDef = ReturnType<typeof toolDefinitions>[number];
type SurfaceNode = { type: string; data: unknown };
type PreStepResult = {
  kind?: string;
  messages: Array<{
    content: Array<{ text: string }>;
    source?: { kind?: string; context_key?: string | null };
    [key: string]: unknown;
  }>;
};
type PreStepHook = (
  input: { agent: Record<string, unknown>; turn: number; signal: AbortSignal },
  next: () => Promise<{ kind?: string; messages: Array<Record<string, unknown>> }>,
) => Promise<PreStepResult>;

interface GapEntryLike {
  id: string;
  feature_id: string;
  category?: string;
  case_id?: string;
  scenario_id?: string;
  label?: string;
}

interface GapsReceiptLike {
  request_state: string;
  data: {
    gaps: { total: number; by_priority?: Record<string, number>; items: GapEntryLike[] };
    page: { has_more: boolean; next_cursor: string | null };
    sample?: { kind?: string; total?: number; items: GapEntryLike[] };
    next_action?: string;
  };
}

interface SnapshotReceiptLike {
  data: { snapshot: string };
}

function makeToolService(overrides: Partial<ToolServiceParam>): ToolServiceParam {
  return {
    read: async () => ({ ok: true }),
    task: async () => ({ ok: true }),
    browser: async () => ({ ok: true }),
    ...overrides,
  };
}

function getTool(service: ToolServiceParam, host: ToolHostParam, name: string): ToolDef {
  const found = toolDefinitions(service, host).find((item) => item.name === name);
  assert.ok(found, `Expected tool ${name} to be defined`);
  return found;
}

function renderFirstText(tool: ToolDef, args: Record<string, unknown>, value: unknown): string {
  const parts = tool.output.render(args, value);
  const first = parts?.[0];
  assert.ok(first, `Expected rendered output for ${tool.name}`);
  return first.text;
}

const T04_SCENARIO_COUNT = 1_200;

function buildLargeControlSnapshot(controlCount: number): string {
  const lines = ['- heading "订单履约工作台" [ref=e1]'];
  for (let i = 2; i <= controlCount; i += 1) {
    if (i % 250 === 0) {
      lines.push(`- region "业务分区_${i}" [ref=e${i}]`);
    } else if (i % 3 === 0) {
      lines.push(`- textbox "筛选条件输入框_${i}" [ref=e${i}]`);
    } else {
      lines.push(`- button "订单明细操作按钮_${i}" [ref=e${i}]`);
    }
  }
  return lines.join('\n');
}

function buildRealisticClassifyGapsMock(p0Count: number, p1Count: number, longSuffix = '') {
  const p0Items = Array.from({ length: p0Count }, (_, idx) => {
    const fid = `F${String((idx % 30) + 1).padStart(2, '0')}`;
    const sid = `${fid}-S${(idx % 3) + 1}`;
    return {
      id: sid,
      category: GAP_CATEGORIES.MISSING_SCENARIO,
      priority: GAP_PRIORITIES.P0,
      feature_id: fid,
      scenario_id: sid,
      label: `${sid}(核心必测异常场景_${idx + 1}_${longSuffix})`,
      reason: `缺少必测场景验证_${longSuffix}`,
    };
  });
  const p1Items = Array.from({ length: p1Count }, (_, idx) => {
    const fid = `F${String((idx % 30) + 31).padStart(2, '0')}`;
    const sid = `${fid}-EQ${idx + 1}`;
    return {
      id: sid,
      category: GAP_CATEGORIES.MISSING_EQUIVALENCE,
      priority: GAP_PRIORITIES.P1,
      feature_id: fid,
      scenario_id: sid,
      label: `${sid}(等价类覆盖_${idx + 1})`,
      reason: `等价类缺少独立断言验证_${longSuffix}`,
    };
  });
  const items = [...p0Items, ...p1Items];
  return {
    total: items.length,
    by_priority: { P0: p0Items, P1: p1Items, P2: [] },
    items,
  };
}

async function collectFilteredGapsViaCursor(
  service: HostService,
  agent: { session: { id: string } },
  featureIds: string[],
  wantedSet: Set<string>,
) {
  const routeCollected: string[] = [];
  const collectedCaseIds: string[] = [];
  let routeCursor: string | null = null;
  let pages = 0;
  while (true) {
    pages += 1;
    const payload: Record<string, unknown> = { project_id: 'route-gaps', feature_ids: featureIds, limit: 18 };
    if (routeCursor) payload.cursor = routeCursor;
    const receipt = (await service.task(agent, {
      operation: 'coverage.gaps',
      request_id: `gap-page-${pages}`,
      payload,
    })) as GapsReceiptLike;
    assert.equal(receipt.request_state, 'completed');
    assert.ok(receipt.data.gaps.total >= T04_SCENARIO_COUNT);
    for (const item of receipt.data.gaps.items) {
      assert.ok(wantedSet.has(item.feature_id));
      routeCollected.push(item.id);
      if (item.category === GAP_CATEGORIES.UNEXECUTED_CASE && item.case_id) {
        collectedCaseIds.push(item.case_id);
      }
    }
    if (!receipt.data.page.has_more) {
      assert.equal(receipt.data.page.next_cursor, null);
      break;
    }
    routeCursor = receipt.data.page.next_cursor;
  }
  return { routeCollected, collectedCaseIds, pages };
}

for (const [contextWindow, chars] of [[128000, 3600], [256000, 7200], [1000000, 14400]] as const) {
  void test('DSH ' + contextWindow + ' limits are per invocation and preserve original receipts', async () => {
    const agent = { session: { id: 'test', requestContext: () => ({ contextWindow }) } };
    let totalTokens = 0;
    const host = { get: () => ({ measure: () => ({ totalTokens }) }) };
    assert.equal(contextBudget(agent, host).page, chars);
    const snapshot = Array.from({ length: 2000 }, (_, i) => '- button "Action" [ref=e' + i + ']').join('\n');
    const tool = getTool(
      makeToolService({ browser: async () => ({ ok: true, data: { snapshot }, view_chars: 50000 }) }),
      host,
      'autoskill_browser',
    );
    const args = { args: ['snapshot'] };
    const value = (await tool.execute(args, { agent })) as SnapshotReceiptLike;
    assert.equal(value.data.snapshot, snapshot);
    const view = renderFirstText(tool, args, structuredClone(value));
    assert.match(view, /中间省略/);
    assert.match(view, /e1999/);
    assert.ok(view.length > chars * 0.85 && view.length < chars + 900);
    totalTokens = contextWindow * 0.8;
    assert.equal(contextBudget(agent, host).page, 3600);
  });
}

void test('DSH compaction re-injects a lost task snapshot exactly once, retaining the stop gate', async () => {
  const agent = { session: { surface: { nodes: [] as SurfaceNode[] }, eventAt: (node: unknown) => node as { type?: string; data?: { source?: { kind?: string; context_key?: string | null } } } | null } };
  const context = { status: 'active', binding: { id: 'b1' }, summary: { can_stop: false, published_cases: 2 } };
  const hook = attachContext({ on: (_, cb) => cb }, { context: async () => context }) as PreStepHook;
  const invoke = async () => (await hook(
    { agent, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'accept', messages: [] }),
  )).messages;
  const [first] = await invoke();
  assert.ok(first?.content[0]);
  assert.match(first.content[0].text, /未完成门禁/);
  agent.session.surface.nodes.push({ type: 'user/message', data: first });
  assert.equal((await invoke()).length, 0);
  agent.session.surface.nodes.length = 0;
  const restored = await invoke();
  assert.equal(restored.length, 1);
  assert.ok(restored[0]?.content[0]);
  assert.match(restored[0].content[0].text, /"published_cases":2/);
});

void test('DSH coverage.gaps projection normalizes real classifyGaps object arrays and survives 60+ gaps with 50KB fields', async () => {
  const agent = { session: { id: 'test-gaps', requestContext: () => ({ contextWindow: 128000 }) } };
  const host = { get: () => ({ measure: () => ({ totalTokens: 0 }) }) };
  const huge50KbField = '异常长诊断堆栈_'.repeat(6500);
  assert.ok(huge50KbField.length >= 50_000);
  const gaps = buildRealisticClassifyGapsMock(60, 12, huge50KbField);

  const cleanPayload = {
    version: 1,
    ok: true,
    operation: 'coverage.gaps',
    request_id: 'gap-clean',
    request_state: 'completed',
    identity: { host: 'dsh', host_session_id: 'test-gaps', project_id: 'proj-shop' },
    data: { lifecycle_phase: 'DESIGNING', gaps },
  };
  const gatedPayload = {
    ...cleanPayload,
    request_id: 'gap-gated',
    step_status: {
      project_id: 'proj-shop',
      phase: 'EXECUTING',
      design_cases: 72,
      executed_cases: 10,
      published_cases: 10,
      unverified_writes: 1,
      can_stop: false,
      gate: 'PENDING_VERIFY',
    },
    data: {
      ...cleanPayload.data,
      step_status: {
        project_id: 'proj-shop',
        can_stop: false,
        unverified_writes: 1,
        design_cases: 72,
      },
    },
  };

  let currentResponse: Record<string, unknown> = cleanPayload;
  const taskTool = getTool(
    makeToolService({ task: async () => currentResponse }),
    host,
    'autoskill_task',
  );

  const cleanArgs = { operation: 'coverage.gaps', request_id: 'gap-clean', payload: {} };
  const cleanVal = await taskTool.execute(cleanArgs, { agent });
  const rawCleanText = renderFirstText(taskTool, cleanArgs, structuredClone(cleanVal));
  const parsedClean = JSON.parse(rawCleanText) as GapsReceiptLike;
  assert.deepEqual(parsedClean.data.gaps, { total: 72, by_priority: { P0: 60, P1: 12, P2: 0 } });
  assert.ok(parsedClean.data.sample);
  assert.equal(parsedClean.data.sample.kind, 'gaps');
  assert.equal(parsedClean.data.sample.total, 72);
  const cleanSample0 = parsedClean.data.sample.items[0];
  assert.ok(cleanSample0);
  assert.equal(cleanSample0.feature_id, 'F01');
  assert.equal(cleanSample0.scenario_id, 'F01-S1');
  assert.equal(cleanSample0.category, GAP_CATEGORIES.MISSING_SCENARIO);
  assert.match(cleanSample0.label ?? '', /^F01-S1\(/);
  assert.ok((parsedClean.data.next_action ?? '').length > 0);

  currentResponse = gatedPayload;
  const gatedArgs = { operation: 'coverage.gaps', request_id: 'gap-gated', payload: {} };
  const gatedVal = await taskTool.execute(gatedArgs, { agent });
  const rawGatedText = renderFirstText(taskTool, gatedArgs, structuredClone(gatedVal));
  assert.match(rawGatedText, /\[未完成门禁\]/);
  const parsedGated = parseRenderedJsonBody(rawGatedText) as GapsReceiptLike;
  assert.deepEqual(parsedGated.data.gaps, { total: 72, by_priority: { P0: 60, P1: 12, P2: 0 } });
  assert.ok(parsedGated.data.sample);
  const gatedSample0 = parsedGated.data.sample.items[0];
  assert.ok(gatedSample0);
  assert.equal(gatedSample0.scenario_id, 'F01-S1');
  assert.equal(gatedSample0.category, GAP_CATEGORIES.MISSING_SCENARIO);
  assert.ok(typeof gatedSample0.label === 'string' && gatedSample0.label.length > 0);
  assert.ok(typeof parsedGated.data.next_action === 'string' && parsedGated.data.next_action.length > 0);
});

void test('T01: 50-control normal page uses Strategy B intact return without omission or extra calls', async () => {
  const agent = { session: { id: 't01-host', requestContext: () => ({ contextWindow: 128000 }) } };
  const host = { get: () => ({ measure: () => ({ totalTokens: 10_000 }) }) };
  const snapshot = Array.from({ length: 50 }, (_, idx) => `- button "操作控件_${idx + 1}" [ref=e${idx + 1}]`).join('\n');
  let browserCalls = 0;
  const browserTool = getTool(
    makeToolService({
      browser: () => {
        browserCalls += 1;
        return Promise.resolve({ ok: true, data: { origin: 'https://shop.test/dashboard', snapshot } });
      },
    }),
    host,
    'autoskill_browser',
  );

  const args = { args: ['snapshot'] };
  const value = await browserTool.execute(args, { agent });
  const view = renderFirstText(browserTool, args, structuredClone(value));

  assert.equal(browserCalls, 1);
  assert.doesNotMatch(view, /中间省略/);
  const parsed = parseRenderedJsonBody(view) as SnapshotReceiptLike;
  assert.equal(parsed.data.snapshot, snapshot);
});

for (const [label, controlCount] of [['T02', 2000], ['T03', 10000]] as const) {
  void test(`${label}: ${controlCount}-control large page uses Strategy C compact projection in <100ms with >=60% char reduction`, async () => {
    const agent = { session: { id: `${label}-host`, requestContext: () => ({ contextWindow: 256000 }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens: 20_000 }) }) };
    const snapshot = buildLargeControlSnapshot(controlCount);
    const browserTool = getTool(
      makeToolService({
        browser: async () => ({ ok: true, data: { origin: 'https://shop.test/orders', snapshot } }),
      }),
      host,
      'autoskill_browser',
    );

    const args = { args: ['snapshot'] };
    const value = await browserTool.execute(args, { agent });
    const cloned = structuredClone(value);
    const started = performance.now();
    const view = renderFirstText(browserTool, args, cloned);
    const elapsedMs = performance.now() - started;

    assert.ok(elapsedMs < 100, `expected Strategy C render < 100ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.match(view, /中间省略/);
    assert.match(view, /--grep/);
    assert.match(view, /--offset/);
    assert.ok(
      view.length <= snapshot.length * 0.4,
      `expected >=60% reduction from ${snapshot.length} chars, got ${view.length} chars`,
    );
    const parsed = parseRenderedJsonBody(view) as SnapshotReceiptLike;
    assert.match(parsed.data.snapshot, /ref=e1\b/);
    assert.match(parsed.data.snapshot, new RegExp(`ref=e${controlCount}\\b`));
  });
}

void test('T04: classifyGaps enforces deterministic secondary sort and 1,200+ gaps support cursor paging + feature_ids filter without loss or duplication', async () => {
  const featuresForward: FeatureObligation[] = Array.from({ length: 20 }, (_, i) => {
    const fid = `F${String(i + 1).padStart(2, '0')}`;
    return {
      feature_id: fid,
      name: `功能_${fid}`,
      module: '',
      kind: 'input',
      page: '',
      source: 'dom',
      sources: ['dom'],
      discovered: true,
      designed: false,
      rules: '',
      controls: [],
      options: [],
      constraints: [],
      boundaries: [],
      equivalence_classes: [],
      constraints_unknown: false,
      out_of_scope: false,
      out_of_scope_reason: '',
      has_valid_out_of_scope_reason: false,
    };
  });
  const scenariosForward: ScenarioObligation[] = Array.from({ length: 45 }, (_, i) => {
    const fid = `F${String((i % 15) + 1).padStart(2, '0')}`;
    const sid = `${fid}-S${Math.floor(i / 15) + 1}`;
    return {
      scenario_id: sid,
      slot_key: sid,
      feature_id: fid,
      feature_name: `功能_${fid}`,
      name: `场景_${sid}`,
      scenario_type: '异常',
      method: '',
      input: '',
      expected: '',
      mandatory: i % 2 === 0,
      designed: false,
      out_of_scope: false,
      out_of_scope_reason: '',
      has_valid_out_of_scope_reason: false,
      source: 'design',
    };
  });
  const emptyEvidence: CollectEvidenceResult = {
    cases: [],
    structured: [],
    byCaseId: new Map(),
    byFeatureId: new Map(),
    byScenarioId: new Map(),
    byBoundaryId: new Map(),
    byEquivalenceId: new Map(),
    byRequirementId: new Map(),
    buckets: {
      executed: [],
      passed: [],
      failed: [],
      blocked: [],
      unverified: [],
      not_run: [],
      assertion_verified: [],
      assertionless: [],
      automatable: [],
      replay_verified: [],
      evidence_complete: [],
      stale_evidence: [],
      excluded: [],
      unknown_scope: [],
    },
    pass_rate: { rate: null, passed: 0, failed: 0, judged: 0 },
  };
  const emptyMetric = { rate: null, percentage: null, numerator: 0, denominator: 0, unknown: true };
  const unknownItems = [
    { kind: 'unknown', feature_id: 'F09', case_id: 'UNK-2', label: '未知规则2', reason: '' },
    { kind: 'unknown', feature_id: 'F02', case_id: 'UNK-1', label: '未知规则1', reason: '' },
  ];
  const matrixResult: BuildCoverageMatrixResult = {
    matrix: [],
    metrics: {
      feature_design_coverage: null,
      scenario_design_coverage: null,
      equivalence_coverage: null,
      boundary_coverage: null,
      execution_coverage: null,
      assertion_coverage: null,
      automated_replay_coverage: null,
      replay_coverage: null,
      automation_coverage: null,
      requirement_coverage: null,
      navigation_coverage: null,
    },
    metric_details: {
      feature_design_coverage: emptyMetric,
      scenario_design_coverage: emptyMetric,
      equivalence_coverage: emptyMetric,
      boundary_coverage: emptyMetric,
      execution_coverage: emptyMetric,
      assertion_coverage: emptyMetric,
      automated_replay_coverage: emptyMetric,
      replay_coverage: emptyMetric,
      automation_coverage: emptyMetric,
      requirement_coverage: emptyMetric,
      navigation_coverage: { ...emptyMetric, verified: 0 },
    },
    pass_rate: { rate: null, passed: 0, failed: 0, judged: 0 },
    blocked: { count: 0, case_ids: [], items: [] },
    unverified: { count: 0, case_ids: [], items: [] },
    excluded: { count: 0, features_count: 0, scenarios_count: 0, cases_count: 0, items: [] },
    unverified_boundaries: [],
    unverified_equivalence: [],
    unverified_requirements: [],
    unknown_scope: { count: unknownItems.length, items: unknownItems },
  };

  const baseObligations: Omit<DeriveObligationsResult, 'features' | 'scenarios'> = {
    boundaries: [],
    equivalence_classes: [],
    requirements: [],
    unknown_constraints: [],
    unknownConstraints: [],
    out_of_scope: [],
  };

  const forward = classifyGaps({
    obligations: { ...baseObligations, features: featuresForward, scenarios: scenariosForward },
    evidence: emptyEvidence,
    matrixResult,
  });
  const reversed = classifyGaps({
    obligations: {
      ...baseObligations,
      features: [...featuresForward].reverse(),
      scenarios: [...scenariosForward].reverse(),
    },
    evidence: emptyEvidence,
    matrixResult: {
      ...matrixResult,
      unknown_scope: { count: unknownItems.length, items: [...unknownItems].reverse() },
    },
  });
  assert.equal(forward.total, 67);
  assert.deepEqual(forward.items, reversed.items);

  const featureIds = ['F04', 'F37', 'F59'];
  const wantedFeatures = new Set(featureIds);
  await withTempWorkspace(async (root) => {
    projects.createProject('多页缺口分页项目', 'https://gaps.test', '电商', 'route-gaps', root);
    const pagedScenarios = Array.from({ length: T04_SCENARIO_COUNT }, (_, idx) => {
      const fid = `F${String((idx % 60) + 1).padStart(2, '0')}`;
      const sid = `${fid}-RS${String(Math.floor(idx / 60) + 1).padStart(4, '0')}`;
      return {
        scenario_id: sid,
        feature_id: fid,
        title: `路由多页过滤场景_${idx + 1}`,
        type: idx % 2 === 0 ? '异常' : '正常',
        expected: '按预期校验业务结果',
      };
    });
    testingMod.appendDesignPlan(
      'route-gaps',
      { scenarios: pagedScenarios },
      { taskId: 't04-route-agent', session: 't04-route-agent', root },
    );
    const persisted = testingMod.getDesignPlan('route-gaps', {
      taskId: 't04-route-agent',
      session: 't04-route-agent',
      root,
    });
    const expectedCaseIds = persisted.cases
      .filter((item) => wantedFeatures.has(String(item.feature_id)))
      .map((item) => item.case_id)
      .sort();
    assert.equal(expectedCaseIds.length, 60);

    const srv = await startTestServer(root);
    try {
      const fullRes = await srv.request(
        '/api/projects/route-gaps/coverage/gaps?session=t04-route-agent&feature_ids=F04,F37,F59&all=true',
      );
      assert.equal(fullRes.status, 200);
      const fullJson = fullRes.json as { gaps: { total: number; items: GapEntryLike[] } };
      assert.ok(fullJson.gaps.total >= T04_SCENARIO_COUNT);
      const expectedAllIds = fullJson.gaps.items.map((item) => item.id);

      const service = new HostService({ origin: srv.baseUrl, workspace: root });
      const agent = { session: { id: 't04-route-agent' } };
      const { routeCollected, collectedCaseIds, pages } = await collectFilteredGapsViaCursor(
        service,
        agent,
        featureIds,
        wantedFeatures,
      );
      assert.ok(pages >= 4, `expected multi-page cursor walk, got ${pages} page(s)`);
      assert.equal(new Set(routeCollected).size, routeCollected.length);
      assert.deepEqual(routeCollected, expectedAllIds);
      assert.deepEqual([...collectedCaseIds].sort(), expectedCaseIds);
    } finally {
      await srv.close();
    }
  });
});

void test('T08: 128K, 256K, and 1M dynamic budgets adjust across 0-50%, 50-70%, 70-85%, and 85%+ watermarks with recovery flags', () => {
  const tiers = [
    [128_000, '128k', 3600, 3600],
    [256_000, '256k', 7200, 5400],
    [1_000_000, '1m', 14400, 7200],
  ] as const;

  for (const [contextWindow, tierKey, nominalPage, midPage] of tiers) {
    let totalTokens = Math.floor(contextWindow * 0.25);
    const agent = { session: { id: `t08-${tierKey}`, requestContext: () => ({ contextWindow }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens }) }) };

    const low = contextBudget(agent, host);
    assert.equal(low.nominalTier, tierKey);
    assert.equal(low.strategy, 'B');
    assert.equal(low.page, nominalPage);
    assert.equal(low.degraded, false);
    assert.equal(low.minimalRecovery, false);

    totalTokens = Math.floor(contextWindow * 0.6);
    const mid = contextBudget(agent, host);
    assert.equal(mid.strategy, 'B+C');
    assert.equal(mid.page, midPage);
    assert.equal(mid.degraded, false);
    assert.equal(mid.minimalRecovery, false);

    totalTokens = Math.floor(contextWindow * 0.78);
    const high = contextBudget(agent, host);
    assert.equal(high.strategy, 'C');
    assert.equal(high.page, 3600);
    assert.equal(high.degraded, true);
    assert.equal(high.minimalRecovery, false);

    totalTokens = Math.floor(contextWindow * 0.9);
    const critical = contextBudget(agent, host);
    assert.equal(critical.strategy, 'minimal');
    assert.equal(critical.page, 2400);
    assert.equal(critical.summary, 1200);
    assert.equal(critical.items, 3);
    assert.equal(critical.degraded, true);
    assert.equal(critical.minimalRecovery, true);

    totalTokens = Math.floor(contextWindow * 0.15);
    const restored = simulateBudgetTier(contextWindow, { usedTokens: totalTokens });
    assert.equal(restored.strategy, 'B');
    assert.equal(restored.page, nominalPage);
    assert.equal(restored.degraded, false);
    assert.equal(restored.minimalRecovery, false);
  }
});

void test('T09: consecutive context compactions preserve project/task/design, clear retested failures, track gap counts, and surface unknown writes', async () => {
  const agent = {
    session: {
      id: 't09-session',
      requestContext: () => ({ contextWindow: 256_000 }),
      surface: { nodes: [] as SurfaceNode[] },
      eventAt: (node: unknown) => node as { type?: string; data?: { source?: { kind?: string; context_key?: string | null } } } | null,
    },
  };
  let savedCheckpoint = compactionCheckpoint({
    project_id: 'proj-order',
    task_id: 'task-order-09',
    phase: 'EXECUTING',
    design_version: 1,
    design_hash: 'hash-order-v1',
    frozen_case_ids: ['TC-001', 'TC-002', 'TC-005'],
    failed_cases: [{ case_id: 'TC-002', reason: '退款金额未扣减' }],
    gaps: { total: 6, by_priority: { P0: 4, P1: 2, P2: 0 } },
  });

  let liveContext = {
    host_session_id: 't09-session',
    status: 'active',
    binding: { id: 'bind-order', project_id: 'proj-order', task_session_id: 'task-order-09' },
    summary: { can_stop: false, design_cases: 3, executed_cases: 1, published_cases: 0, phase: 'EXECUTING' },
  };
  const service = {
    context: async () => liveContext,
    getCompactionCheckpoint: async () => savedCheckpoint,
  };
  const hook = attachContext({ on: (_, cb) => cb }, service) as PreStepHook;
  const runTurn = async (turn: number) => (await hook(
    { agent, turn, signal: new AbortController().signal },
    async () => ({ kind: 'accept', messages: [] }),
  )).messages;

  // Compaction #1: initial state recovery
  agent.session.surface.nodes.length = 0;
  const [msg1] = await runTurn(1);
  assert.ok(msg1?.content[0]);
  const text1 = msg1.content[0].text;
  assert.match(text1, /"project_id":"proj-order"/);
  assert.match(text1, /"task_id":"task-order-09"/);
  assert.match(text1, /"design_version":1/);
  assert.match(text1, /"design_hash":"hash-order-v1"/);
  assert.match(text1, /TC-002/);
  assert.match(text1, /"remaining_gaps_counts":\{"total":6,"P0":4,"P1":2,"P2":0\}/);
  agent.session.surface.nodes.push({ type: 'user/message', data: msg1 });

  // Design upgrade v2 + TC-002 retested Pass + TC-005 newly failed + unknown write sub-unknown-07
  savedCheckpoint = compactionCheckpoint(
    {
      project_id: 'proj-order',
      task_id: 'task-order-09',
      phase: 'EXECUTING',
      design_version: 2,
      design_hash: 'hash-order-v2',
      passed_case_ids: ['TC-002'],
      failed_cases: [{ case_id: 'TC-005', reason: '审核状态未同步' }],
      gaps: { total: 2, by_priority: { P0: 1, P1: 1, P2: 0 } },
    },
    savedCheckpoint,
  );
  savedCheckpoint = compactionCheckpoint(
    {
      project_id: 'proj-order',
      task_id: 'task-order-09',
      operation: 'case.submit',
      request_id: 'sub-unknown-07',
      request_state: 'unknown',
    },
    savedCheckpoint,
  );
  liveContext = {
    ...liveContext,
    summary: { can_stop: false, design_cases: 4, executed_cases: 2, published_cases: 1, phase: 'EXECUTING' },
  };

  // Compaction #2: history wiped again
  agent.session.surface.nodes.length = 0;
  const [msg2] = await runTurn(2);
  assert.ok(msg2?.content[0]);
  const text2 = msg2.content[0].text;
  assert.match(text2, /"design_version":2/);
  assert.match(text2, /"design_hash":"hash-order-v2"/);
  assert.ok(savedCheckpoint);
  const failedCases = Array.isArray(savedCheckpoint.failed_cases)
    ? (savedCheckpoint.failed_cases as Array<{ case_id?: string }>)
    : [];
  assert.ok(!failedCases.some((item) => item.case_id === 'TC-002'));
  assert.match(text2, /TC-005/);
  assert.match(text2, /"remaining_gaps_counts":\{"total":2,"P0":1,"P1":1,"P2":0\}/);
  assert.match(text2, /sub-unknown-07/);
  assert.match(text2, /autoskill_read\(resource:\\?"operation\\?"\)|resource:"operation"/);

  // Unknown write reconciled + TC-005 fixed, followed by Compaction #3
  const round3 = simulateCompactionRecovery([
    savedCheckpoint,
    {
      project_id: 'proj-order',
      task_id: 'task-order-09',
      operation: 'case.submit',
      request_id: 'sub-unknown-07',
      request_state: 'completed',
      passed_case_ids: ['TC-005'],
      gaps: { total: 0, by_priority: { P0: 0, P1: 0, P2: 0 } },
    },
  ], { tier: '256k' });
  assert.ok(round3.fullCheckpoint);
  assert.equal(round3.fullCheckpoint.failed_cases, undefined);
  assert.equal(round3.fullCheckpoint.pending_unknown_writes, undefined);
  assert.deepEqual(round3.fullCheckpoint.remaining_gaps_counts, { total: 0, P0: 0, P1: 0, P2: 0 });
  assert.match(round3.recoveryText, /"design_version":2/);
  assert.match(round3.recoveryText, /"design_hash":"hash-order-v2"/);
});

void test('design.review shows the blocking validation error even when the coverage gate passes', async () => {
  const args = { operation: 'design.review', request_id: 'review-1', payload: { freeze: true } };
  const issue = { severity: 'error', code: 'missing_equivalence_coverage', feature_id: 'F01', message: 'Missing equivalence partition' };
  const data = {
    approved: false, design_gate: { passed: true },
    validation: { issues: [{ severity: 'warning', message: 'notice' }, issue] },
  };
  const tool = getTool(
    makeToolService({ task: async () => ({ ...args, data, request_state: 'completed' }) }),
    {},
    'autoskill_task',
  );
  const agent = { session: { id: 'review' } };
  const value = await tool.execute(args, { agent });
  const summary = (JSON.parse(renderFirstText(tool, args, value)) as {
    data: { validation: { issues: unknown[] }; next_action: string };
  }).data;
  assert.deepEqual(summary.validation.issues, [issue]);
  assert.match(summary.next_action, /重审/);
});

void test('autoskill_read(resource=run) compacts 30-case run response through real renderWithGate path', async () => {
  const passedResults = Array.from({ length: 27 }, (_, i) => ({
    case_id: `TC-UI-${String(i + 1).padStart(3, '0')}`,
    title: `Happy path workflow test ${i + 1} verifying full persistence state`,
    status: 'passed',
    outcome: 'pass',
    duration_ms: 1100 + i * 50,
    steps: [{ action: 'click', target: '#submit', ok: true }],
    detail: 'verbose execution trace '.repeat(12),
  }));
  const failedResults = Array.from({ length: 3 }, (_, i) => ({
    case_id: `TC-UI-${String(28 + i).padStart(3, '0')}`,
    title: `Negative boundary test ${i + 1}`,
    status: 'failed',
    outcome: 'fail',
    duration_ms: 2400 + i * 100,
    reason: `Expected validation banner after invalid input ${i + 1} ` + 'trace '.repeat(20),
    failed_step: 4,
    route: `/app/orders/edit-${i + 1}`,
    screenshot: `runs/run-30/fail-${i + 1}.png`,
    steps: Array.from({ length: 4 }, (_, s) => ({ step: s + 1, raw: 'z'.repeat(100) })),
    stdout: 'step output\n'.repeat(20),
    stderr: 'timeout\n'.repeat(10),
  }));
  const runData = {
    run_id: 'run-30-cases',
    id: 'run-30-cases',
    status: 'failed',
    total: 30,
    passed: 27,
    failed: 3,
    published_ids: ['TC-UI-001', 'TC-UI-002'],
    case_ids: Array.from({ length: 30 }, (_, i) => `TC-UI-${String(i + 1).padStart(3, '0')}`),
    results: [...passedResults, ...failedResults],
    test_report: {
      id: 'rep-30',
      status: 'failed',
      passed: 27,
      failed: 3,
      total: 30,
      summary: '3 negative boundary cases failed',
      html: '<html>' + '<p>row</p>'.repeat(120) + '</html>',
      details: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, note: 'detail '.repeat(15) })),
    },
  };
  const rawBytes = Buffer.byteLength(JSON.stringify(runData), 'utf8');
  const args = { resource: 'run', query: { run_id: 'run-30-cases' } };
  const tool = getTool(
    makeToolService({
      read: async () => ({
        version: 1,
        request_state: 'completed',
        operation: 'read',
        identity: { project_id: 'p1', run_id: 'run-30-cases' },
        data: runData,
      }),
    }),
    {},
    'autoskill_read',
  );
  const agent = { session: { id: 'run-read-compact' } };
  const value = await tool.execute(args, { agent });
  const rendered = renderFirstText(tool, args, value);
  const renderedBytes = Buffer.byteLength(rendered, 'utf8');
  const parsed = JSON.parse(rendered) as {
    data: {
      run_id: string;
      status: string;
      compact: boolean;
      passed_total: number;
      passed_truncated: boolean;
      passed_cases: unknown[];
      failed_or_blocked_count: number;
      failed_or_blocked: Array<{ case_id: string; reason: string; failed_step: number; steps?: unknown }>;
      test_report: { id: string; summary: string; html?: unknown; details?: unknown };
      published_ids: string[];
    };
  };

  assert.ok(renderedBytes < 2600, `Expected compact run read <2600 B, got ${renderedBytes} B (raw ${rawBytes} B)`);
  assert.ok(renderedBytes < rawBytes * 0.15, `Expected >85% reduction from ${rawBytes} B, got ${renderedBytes} B`);
  assert.equal(parsed.data.run_id, 'run-30-cases');
  assert.equal(parsed.data.status, 'failed');
  assert.equal(parsed.data.compact, true);
  assert.equal(parsed.data.passed_total, 27);
  assert.equal(parsed.data.passed_truncated, true);
  assert.equal(parsed.data.passed_cases.length, 20);
  assert.equal(typeof parsed.data.passed_cases[0], 'string');
  assert.equal(parsed.data.failed_or_blocked_count, 3);
  assert.equal(parsed.data.failed_or_blocked.length, 3);
  assert.equal(parsed.data.failed_or_blocked[0]?.failed_step, 4);
  assert.equal(parsed.data.failed_or_blocked[0]?.steps, undefined);
  assert.equal(parsed.data.test_report.id, 'rep-30');
  assert.equal(parsed.data.test_report.html, undefined);
  assert.equal(parsed.data.test_report.details, undefined);
  assert.deepEqual(parsed.data.published_ids, ['TC-UI-001', 'TC-UI-002']);
});

void test('Leg 44: coverage.gaps defaults compact=true and report read forwards query params', () => {
  const identity = {
    host: 'dsh',
    host_session_id: 'hs-leg44',
    task_session_id: 'ts-leg44',
    project_id: 'proj-leg44',
    binding_token: 'bt-leg44',
    binding_id: 'bid-leg44',
  };

  const gapsDefault = taskRoute('coverage.gaps', { project_id: 'proj-leg44' }, identity, 'req-gaps-1');
  assert.equal(gapsDefault.method, 'POST');
  assert.match(gapsDefault.path, /compact=true/);
  assert.equal(gapsDefault.body?.compact, true);

  const gapsFull = taskRoute('coverage.gaps', { project_id: 'proj-leg44', full: true }, identity, 'req-gaps-2');
  assert.doesNotMatch(gapsFull.path, /compact=true/);
  assert.match(gapsFull.path, /full=(?:1|true)/);
  assert.equal(gapsFull.body?.compact, undefined);
  assert.equal(gapsFull.body?.full, true);

  const reportDefault = readRoute('report', { report_id: 'rep-44' }, { project_id: 'proj-leg44' });
  assert.equal(reportDefault, '/api/task-reports/rep-44?compact=true');

  const reportPaged = readRoute(
    'report',
    { report_id: 'rep-44', limit: 10, cursor: 'c2', full: true },
    { project_id: 'proj-leg44' },
  );
  assert.match(reportPaged, /^\/api\/task-reports\/rep-44\?/);
  assert.match(reportPaged, /limit=10/);
  assert.match(reportPaged, /cursor=c2/);
  assert.match(reportPaged, /full=(?:1|true)/);
  assert.doesNotMatch(reportPaged, /compact=true/);
});

void test('Leg 44: renderWithGate compacts read(report), case.submit, and run.start unless full=true', async () => {
  const reportData = {
    report_id: 'rep-leg44',
    status: 'completed',
    summary: '44 checks executed',
    html: '<html>' + '<div class="row">verbose</div>'.repeat(200) + '</html>',
    details: Array.from({ length: 30 }, (_, i) => ({
      id: `item-${i + 1}`,
      message: `row-${i + 1}`,
      steps: [{ action: 'click', selector: '#btn' }],
    })),
  };

  const readTool = getTool(
    makeToolService({
      read: async () => ({
        version: 1,
        request_state: 'completed',
        operation: 'read',
        resource: 'report',
        identity: { project_id: 'p1' },
        data: reportData,
      }),
    }),
    {},
    'autoskill_read',
  );
  const readArgs = { resource: 'report', query: { report_id: 'rep-leg44' } };
  const readVal = await readTool.execute(readArgs, { agent: { session: { id: 'leg44-report-compact' } } });
  const readText = renderFirstText(readTool, readArgs, readVal);
  assert.ok(Buffer.byteLength(readText, 'utf8') < 4000, `Expected compact report <4000 B, got ${Buffer.byteLength(readText, 'utf8')} B`);
  const readParsed = JSON.parse(readText) as {
    data: {
      compact?: boolean;
      html?: unknown;
      details?: Array<{ message: string; steps?: unknown }>;
      details_total?: number;
      details_truncated?: boolean;
    };
  };
  assert.equal(readParsed.data.compact, true);
  assert.equal(readParsed.data.html, undefined);
  assert.equal(readParsed.data.details_total, 30);
  assert.equal(readParsed.data.details_truncated, true);
  assert.equal(readParsed.data.details?.length, 20);
  assert.equal(readParsed.data.details?.[0]?.steps, undefined);

  const readFullArgs = { resource: 'report', query: { report_id: 'rep-leg44', full: true } };
  const readFullVal = await readTool.execute(readFullArgs, { agent: { session: { id: 'leg44-report-full' } } });
  const readFullText = renderFirstText(readTool, readFullArgs, readFullVal);
  const readFullParsed = JSON.parse(readFullText) as { data: { compact?: boolean; html?: string } };
  assert.equal(readFullParsed.data.compact, undefined);
  assert.equal(typeof readFullParsed.data.html, 'string');

  const taskTool = getTool(
    makeToolService({
      task: async (input) => {
        const op = String((input as { operation?: string }).operation ?? '');
        return {
          version: 1,
          request_state: 'completed',
          operation: op,
          identity: { project_id: 'p1' },
          data: {
            status: 'accepted',
            published_ids: ['TC-001'],
            raw_html: '<html>' + '<p>bulk</p>'.repeat(180) + '</html>',
            cases: Array.from({ length: 28 }, (_, i) => ({
              case_id: `TC-${i + 1}`,
              steps: [{ type: 'click' }],
            })),
          },
        };
      },
    }),
    {},
    'autoskill_task',
  );

  for (const operation of ['case.submit', 'run.start'] as const) {
    const args = { operation, payload: { project_id: 'p1' } };
    const value = await taskTool.execute(args, { agent: { session: { id: `leg44-${operation}` } } });
    const text = renderFirstText(taskTool, args, value);
    assert.ok(Buffer.byteLength(text, 'utf8') < 4000, `Expected compact ${operation} <4000 B, got ${Buffer.byteLength(text, 'utf8')} B`);
    const parsed = JSON.parse(text) as {
      data: {
        compact?: boolean;
        raw_html?: unknown;
        cases?: Array<{ case_id: string; steps?: unknown }>;
        cases_total?: number;
        cases_truncated?: boolean;
      };
    };
    assert.equal(parsed.data.compact, true);
    assert.equal(parsed.data.raw_html, undefined);
    assert.equal(parsed.data.cases_total, 28);
    assert.equal(parsed.data.cases_truncated, true);
    assert.equal(parsed.data.cases?.length, 20);
    assert.equal(parsed.data.cases?.[0]?.steps, undefined);
  }
});

