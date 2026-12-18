import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextBudget, simulateBudgetTier } from '../../plugin/context-budget.mjs';
import { compactionCheckpoint, simulateCompactionRecovery } from '../../plugin/host-compaction.mjs';
import { attachContext } from '../../plugin/host-context.mjs';
import { HostService } from '../../plugin/host-service.mjs';
import { toolDefinitions } from '../../plugin/host-tools.mjs';
import { classifyGaps, GAP_CATEGORIES, GAP_PRIORITIES } from '../../skills/autoskill/app/autoskill/coverage/gaps.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mjs';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mjs';

const TRAILER_SPLIT_RE = /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行)\])/;
const T04_SCENARIO_COUNT = 1_200;

function parseRenderedJsonBody(renderedText) {
  const idx = renderedText.search(TRAILER_SPLIT_RE);
  const jsonPart = idx === -1 ? renderedText : renderedText.slice(0, idx);
  return JSON.parse(jsonPart);
}

function buildLargeControlSnapshot(controlCount) {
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

function buildRealisticClassifyGapsMock(p0Count, p1Count, longSuffix = '') {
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

async function collectFilteredGapsViaCursor(service, agent, featureIds, wantedSet) {
  const routeCollected = [];
  const collectedCaseIds = [];
  let routeCursor = null;
  let pages = 0;
  while (true) {
    pages += 1;
    const payload = { project_id: 'route-gaps', feature_ids: featureIds, limit: 18 };
    if (routeCursor) payload.cursor = routeCursor;
    const receipt = await service.task(agent, {
      operation: 'coverage.gaps',
      request_id: `gap-page-${pages}`,
      payload,
    });
    assert.equal(receipt.request_state, 'completed');
    assert.ok(receipt.data.gaps.total >= T04_SCENARIO_COUNT);
    for (const item of receipt.data.gaps.items) {
      assert.ok(wantedSet.has(item.feature_id));
      routeCollected.push(item.id);
      if (item.category === GAP_CATEGORIES.UNEXECUTED_CASE) {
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

for (const [contextWindow, chars] of [[128000, 3600], [256000, 7200], [1000000, 14400]]) {
  test('DSH ' + contextWindow + ' limits are per invocation and preserve original receipts', async () => {
    const agent = { session: { id: 'test', requestContext: () => ({ contextWindow }) } };
    let totalTokens = 0;
    const host = { get: () => ({ measure: () => ({ totalTokens }) }) };
    assert.equal(contextBudget(agent, host).page, chars);
    const snapshot = Array.from({ length: 2000 }, (_, i) => '- button "Action" [ref=e' + i + ']').join('\n');
    const tool = toolDefinitions({ browser: async () => ({ ok: true, data: { snapshot }, view_chars: 50000 }) }, host)
      .find((item) => item.name === 'autoskill_browser');
    const args = { args: ['snapshot'] };
    const value = await tool.execute(args, { agent });
    assert.equal(value.data.snapshot, snapshot);
    const view = tool.output.render(args, structuredClone(value))[0].text;
    assert.match(view, /中间省略/);
    assert.match(view, /e1999/);
    assert.ok(view.length > chars * 0.85 && view.length < chars + 900);
    totalTokens = contextWindow * 0.8;
    assert.equal(contextBudget(agent, host).page, 3600);
  });
}

test('DSH compaction re-injects a lost task snapshot exactly once, retaining the stop gate', async () => {
  const agent = { session: { surface: { nodes: [] }, eventAt: (node) => node } };
  const context = { status: 'active', binding: { id: 'b1' }, summary: { can_stop: false, published_cases: 2 } };
  const hook = attachContext({ on: (_, cb) => cb }, { context: async () => context });
  const invoke = async () => (await hook(
    { agent, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'accept', messages: [] }),
  )).messages;
  const [first] = await invoke();
  assert.match(first.content[0].text, /未完成门禁/);
  agent.session.surface.nodes.push({ type: 'user/message', data: first });
  assert.equal((await invoke()).length, 0);
  agent.session.surface.nodes.length = 0;
  const restored = await invoke();
  assert.equal(restored.length, 1);
  assert.match(restored[0].content[0].text, /"published_cases":2/);
});

test('DSH coverage.gaps projection normalizes real classifyGaps object arrays and survives 60+ gaps with 50KB fields', async () => {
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

  let currentResponse = cleanPayload;
  const taskTool = toolDefinitions({ task: async () => currentResponse }, host)
    .find((item) => item.name === 'autoskill_task');

  const cleanArgs = { operation: 'coverage.gaps', request_id: 'gap-clean', payload: {} };
  const cleanVal = await taskTool.execute(cleanArgs, { agent });
  const rawCleanText = taskTool.output.render(cleanArgs, structuredClone(cleanVal))[0].text;
  const parsedClean = JSON.parse(rawCleanText);
  assert.deepEqual(parsedClean.data.gaps, { total: 72, by_priority: { P0: 60, P1: 12, P2: 0 } });
  assert.equal(parsedClean.data.sample.kind, 'gaps');
  assert.equal(parsedClean.data.sample.total, 72);
  assert.equal(parsedClean.data.sample.items[0].feature_id, 'F01');
  assert.equal(parsedClean.data.sample.items[0].scenario_id, 'F01-S1');
  assert.equal(parsedClean.data.sample.items[0].category, GAP_CATEGORIES.MISSING_SCENARIO);
  assert.match(parsedClean.data.sample.items[0].label, /^F01-S1\(/);
  assert.ok(parsedClean.data.next_action.length > 0);

  currentResponse = gatedPayload;
  const gatedArgs = { operation: 'coverage.gaps', request_id: 'gap-gated', payload: {} };
  const gatedVal = await taskTool.execute(gatedArgs, { agent });
  const rawGatedText = taskTool.output.render(gatedArgs, structuredClone(gatedVal))[0].text;
  assert.match(rawGatedText, /\[未完成门禁\]/);
  const parsedGated = parseRenderedJsonBody(rawGatedText);
  assert.deepEqual(parsedGated.data.gaps, { total: 72, by_priority: { P0: 60, P1: 12, P2: 0 } });
  assert.equal(parsedGated.data.sample.items[0].scenario_id, 'F01-S1');
  assert.equal(parsedGated.data.sample.items[0].category, GAP_CATEGORIES.MISSING_SCENARIO);
  assert.ok(typeof parsedGated.data.sample.items[0].label === 'string' && parsedGated.data.sample.items[0].label.length > 0);
  assert.ok(typeof parsedGated.data.next_action === 'string' && parsedGated.data.next_action.length > 0);
});

test('T01: 50-control normal page uses Strategy B intact return without omission or extra calls', async () => {
  const agent = { session: { id: 't01-host', requestContext: () => ({ contextWindow: 128000 }) } };
  const host = { get: () => ({ measure: () => ({ totalTokens: 10_000 }) }) };
  const snapshot = Array.from({ length: 50 }, (_, idx) => `- button "操作控件_${idx + 1}" [ref=e${idx + 1}]`).join('\n');
  let browserCalls = 0;
  const browserTool = toolDefinitions({
    browser: () => {
      browserCalls += 1;
      return Promise.resolve({ ok: true, data: { origin: 'https://shop.test/dashboard', snapshot } });
    },
  }, host).find((item) => item.name === 'autoskill_browser');

  const args = { args: ['snapshot'] };
  const value = await browserTool.execute(args, { agent });
  const view = browserTool.output.render(args, structuredClone(value))[0].text;

  assert.equal(browserCalls, 1);
  assert.doesNotMatch(view, /中间省略/);
  const parsed = parseRenderedJsonBody(view);
  assert.equal(parsed.data.snapshot, snapshot);
});

for (const [label, controlCount] of [['T02', 2000], ['T03', 10000]]) {
  test(`${label}: ${controlCount}-control large page uses Strategy C compact projection in <100ms with >=60% char reduction`, async () => {
    const agent = { session: { id: `${label}-host`, requestContext: () => ({ contextWindow: 256000 }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens: 20_000 }) }) };
    const snapshot = buildLargeControlSnapshot(controlCount);
    const browserTool = toolDefinitions({
      browser: async () => ({ ok: true, data: { origin: 'https://shop.test/orders', snapshot } }),
    }, host).find((item) => item.name === 'autoskill_browser');

    const args = { args: ['snapshot'] };
    const value = await browserTool.execute(args, { agent });
    const cloned = structuredClone(value);
    const started = performance.now();
    const view = browserTool.output.render(args, cloned)[0].text;
    const elapsedMs = performance.now() - started;

    assert.ok(elapsedMs < 100, `expected Strategy C render < 100ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.match(view, /中间省略/);
    assert.match(view, /--grep/);
    assert.match(view, /--offset/);
    assert.ok(
      view.length <= snapshot.length * 0.4,
      `expected >=60% reduction from ${snapshot.length} chars, got ${view.length} chars`,
    );
    const parsed = parseRenderedJsonBody(view);
    assert.match(parsed.data.snapshot, /ref=e1\b/);
    assert.match(parsed.data.snapshot, new RegExp(`ref=e${controlCount}\\b`));
  });
}

test('T04: classifyGaps enforces deterministic secondary sort and 1,200+ gaps support cursor paging + feature_ids filter without loss or duplication', async () => {
  const featuresForward = Array.from({ length: 20 }, (_, i) => {
    const fid = `F${String(i + 1).padStart(2, '0')}`;
    return { feature_id: fid, name: `功能_${fid}`, designed: false, out_of_scope: false, source: 'dom' };
  });
  const scenariosForward = Array.from({ length: 45 }, (_, i) => {
    const fid = `F${String((i % 15) + 1).padStart(2, '0')}`;
    const sid = `${fid}-S${Math.floor(i / 15) + 1}`;
    return {
      scenario_id: sid,
      feature_id: fid,
      name: `场景_${sid}`,
      scenario_type: '异常',
      mandatory: i % 2 === 0,
      designed: false,
      out_of_scope: false,
      source: 'design',
    };
  });
  const emptyEvidence = { cases: [], byFeatureId: new Map(), byScenarioId: new Map() };
  const matrixResult = {
    unverified_boundaries: [],
    unverified_equivalence: [],
    unverified_requirements: [],
    unknown_scope: { items: [{ feature_id: 'F09', case_id: 'UNK-2', label: '未知规则2' }, { feature_id: 'F02', case_id: 'UNK-1', label: '未知规则1' }] },
  };

  const forward = classifyGaps({
    obligations: { features: featuresForward, scenarios: scenariosForward },
    evidence: emptyEvidence,
    matrixResult,
  });
  const reversed = classifyGaps({
    obligations: { features: [...featuresForward].reverse(), scenarios: [...scenariosForward].reverse() },
    evidence: emptyEvidence,
    matrixResult: {
      ...matrixResult,
      unknown_scope: { items: [...matrixResult.unknown_scope.items].reverse() },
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
      .filter((item) => wantedFeatures.has(item.feature_id))
      .map((item) => item.case_id)
      .sort();
    assert.equal(expectedCaseIds.length, 60);

    const srv = await startTestServer(root);
    try {
      const fullRes = await srv.request(
        '/api/projects/route-gaps/coverage/gaps?session=t04-route-agent&feature_ids=F04,F37,F59&all=true',
      );
      assert.equal(fullRes.status, 200);
      assert.ok(fullRes.json.gaps.total >= T04_SCENARIO_COUNT);
      const expectedAllIds = fullRes.json.gaps.items.map((item) => item.id);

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

test('T08: 128K, 256K, and 1M dynamic budgets adjust across 0-50%, 50-70%, 70-85%, and 85%+ watermarks with recovery flags', () => {
  const tiers = [
    [128_000, '128k', 3600, 3600],
    [256_000, '256k', 7200, 5400],
    [1_000_000, '1m', 14400, 7200],
  ];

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

test('T09: consecutive context compactions preserve project/task/design, clear retested failures, track gap counts, and surface unknown writes', async () => {
  const agent = {
    session: {
      id: 't09-session',
      requestContext: () => ({ contextWindow: 256_000 }),
      surface: { nodes: [] },
      eventAt: (node) => node,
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
  const hook = attachContext({ on: (_, cb) => cb }, service);
  const runTurn = async (turn) => (await hook(
    { agent, turn, signal: new AbortController().signal },
    async () => ({ kind: 'accept', messages: [] }),
  )).messages;

  // Compaction #1: initial state recovery
  agent.session.surface.nodes.length = 0;
  const [msg1] = await runTurn(1);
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
  const text2 = msg2.content[0].text;
  assert.match(text2, /"design_version":2/);
  assert.match(text2, /"design_hash":"hash-order-v2"/);
  assert.ok(!savedCheckpoint.failed_cases.some((item) => item.case_id === 'TC-002'));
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
  assert.equal(round3.fullCheckpoint.failed_cases, undefined);
  assert.equal(round3.fullCheckpoint.pending_unknown_writes, undefined);
  assert.deepEqual(round3.fullCheckpoint.remaining_gaps_counts, { total: 0, P0: 0, P1: 0, P2: 0 });
  assert.match(round3.recoveryText, /"design_version":2/);
  assert.match(round3.recoveryText, /"design_hash":"hash-order-v2"/);
});

test('design.review shows the blocking validation error even when the coverage gate passes', async () => {
  const args = { operation: 'design.review', request_id: 'review-1', payload: { freeze: true } };
  const issue = { severity: 'error', code: 'missing_equivalence_coverage', feature_id: 'F01', message: 'Missing equivalence partition' };
  const data = {
    approved: false, design_gate: { passed: true },
    validation: { issues: [{ severity: 'warning', message: 'notice' }, issue] },
  };
  const tool = toolDefinitions({ task: async () => ({ ...args, data, request_state: 'completed' }) }, {})
    .find((item) => item.name === 'autoskill_task');
  const agent = { session: { id: 'review' } };
  const value = await tool.execute(args, { agent });
  const summary = JSON.parse(tool.output.render(args, value)[0].text).data;
  assert.deepEqual(summary.validation.issues, [issue]);
  assert.match(summary.next_action, /重审/);
});
