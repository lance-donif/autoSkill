import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCoverageTreeIndex,
  normalizeRouteOrKey,
  projectCoverageStatusCompact,
  projectCoverageTreeNodeDetail,
  resolveCoverageGroupKey,
  toStableNodeId,
  type CoverageTreeNode,
} from '../../skills/autoskill/app/autoskill/server/coverage-routes-matrix.mts';
import { paginateCoverageGaps } from '../../skills/autoskill/app/autoskill/server/coverage-routes-gaps.mts';
import { parseDiscoveryEvalResult } from '../../skills/autoskill/app/autoskill/server/app-browser-state.mts';

function makeSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface SyntheticCoverage extends Record<string, unknown> {
  project_id: string;
  task_id: string;
  lifecycle_phase: string;
  design_version: number;
  design_hash: string;
  metrics: Record<string, number | null>;
  summary: Record<string, unknown>;
  matrix: Array<Record<string, unknown>>;
  gaps: { total: number; items: Array<Record<string, unknown>> };
  pass_rate: { rate: number | null; passed: number; total: number };
  blocked: { count: number; items: Array<Record<string, unknown>> };
  unverified: { count: number; items: Array<Record<string, unknown>> };
  unknown_scope: { count: number; items: Array<Record<string, unknown>> };
  excluded: { count: number; items: Array<Record<string, unknown>> };
  unverified_boundaries: Array<Record<string, unknown>>;
  unverified_equivalence: Array<Record<string, unknown>>;
  unverified_requirements: Array<Record<string, unknown>>;
  design_gate: Record<string, unknown>;
  completion_gate: Record<string, unknown>;
  unknown_constraints: Array<Record<string, unknown>>;
  qa_depth_audit: Record<string, unknown>;
  high_value_missing_gaps: Array<Record<string, unknown>>;
  warnings: string[];
}

function buildSyntheticCoverage({
  seed,
  routeCount,
  rowCount,
  gapCount,
  detailRepeat = 1,
}: {
  seed: number;
  routeCount: number;
  rowCount: number;
  gapCount: number;
  detailRepeat?: number;
}): SyntheticCoverage {
  const rand = makeSeededPrng(seed);
  const routes = Array.from({ length: routeCount }, (_, i) => `/module-${i % 6}/page-${i}.html`);
  const matrix: Array<Record<string, unknown>> = [];
  let passedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < rowCount; i += 1) {
    const rIdx = i < routeCount ? i : Math.floor(rand() * routeCount);
    const route = routes[rIdx] ?? '/fallback.html';
    const roll = rand();
    const status = roll < 0.65 ? 'covered_pass' : (roll < 0.85 ? 'covered_fail' : 'unverified');
    if (status === 'covered_pass') passedCount += 1;
    else if (status === 'covered_fail') failedCount += 1;
    matrix.push({
      scenario_id: `SC-${i + 1}`,
      feature_id: `F-${rIdx + 1}`,
      feature_name: `Feature ${rIdx + 1}`,
      scenario_name: `Scenario ${i + 1} on ${route}`,
      scenario_type: i % 3 === 0 ? '无效' : '正常',
      route,
      module: `mod-${rIdx % 6}`,
      status,
      priority: i % 5 === 0 ? 'P0' : 'P1',
      out_of_scope: false,
      case_id: `TC-UI-${String(i + 1).padStart(3, '0')}`,
      evidence: 'Detailed verification payload '.repeat(detailRepeat),
    });
  }

  const gapItems: Array<Record<string, unknown>> = [];
  for (let i = 0; i < gapCount; i += 1) {
    const rIdx = Math.floor(rand() * routeCount);
    const route = routes[rIdx] ?? '/fallback.html';
    gapItems.push({
      gap_id: `G-${i + 1}`,
      route,
      module: `mod-${rIdx % 6}`,
      feature_id: `F-${rIdx + 1}`,
      priority: i % 4 === 0 ? 'P0' : 'P1',
      category: 'negative',
      reason: 'Missing boundary/negative verification assertion '.repeat(detailRepeat),
    });
  }

  const judged = passedCount + failedCount;
  const passRate = judged > 0 ? Number((passedCount / judged).toFixed(4)) : null;
  return {
    project_id: 'proj_tree_test',
    task_id: 'sess_tree_test',
    lifecycle_phase: 'EXECUTE',
    design_version: 3,
    design_hash: 'sha256:treehash001',
    metrics: {
      feature_design_coverage: 0.9,
      scenario_design_coverage: 0.85,
      equivalence_coverage: 0.8,
      boundary_coverage: 0.75,
      execution_coverage: rowCount > 0 ? Number((judged / rowCount).toFixed(4)) : null,
      execution_pass_rate: rowCount > 0 ? Number((passedCount / rowCount).toFixed(4)) : null,
      assertion_coverage: 0.9,
      assertion_pass_rate: passRate,
      automated_replay_coverage: 0.85,
      replay_coverage: 0.85,
      replay_pass_rate: passRate,
      requirement_coverage: 0.8,
      happy_path_coverage: 0.95,
      negative_path_coverage: 0.7,
      state_transition_coverage: 0.8,
      evidence_completeness_rate: 0.88,
    },
    summary: {
      cases_evidence: matrix.map((m) => ({
        case_id: m.case_id,
        status: m.status,
        note: 'Summary evidence '.repeat(detailRepeat),
      })),
    },
    matrix,
    gaps: { total: gapItems.length, items: gapItems },
    pass_rate: { rate: passRate, passed: passedCount, total: judged },
    blocked: { count: 0, items: [] },
    unverified: { count: rowCount - judged, items: [] },
    unknown_scope: { count: 0, items: [] },
    excluded: { count: 0, items: [] },
    unverified_boundaries: [],
    unverified_equivalence: [],
    unverified_requirements: [],
    design_gate: { passed: true, blockers: [] },
    completion_gate: { passed: false, blockers: [] },
    unknown_constraints: [],
    qa_depth_audit: {},
    high_value_missing_gaps: [],
    warnings: Array.from({ length: 12 }, (_, i) => `Warning ${i + 1}: check postcondition`),
  };
}

describe('Coverage L0 -> L1 Tree Index Projection & Node Filter', () => {
  it('conserves totals, passed, failed, and gap counts across seeded runs with priority sorting', () => {
    const cov = buildSyntheticCoverage({ seed: 20261219, routeCount: 12, rowCount: 80, gapCount: 25 });
    const l0 = projectCoverageStatusCompact(cov);
    const tree = l0.tree as CoverageTreeNode[];

    assert.equal(l0.level, 'L0');
    assert.equal(l0.compact, true);
    assert.equal(l0.tree_truncated, false);
    assert.equal(l0.tree_total, tree.length);

    const sumTotal = tree.reduce((acc, n) => acc + n.total, 0);
    const sumPassed = tree.reduce((acc, n) => acc + n.passed, 0);
    const sumFailed = tree.reduce((acc, n) => acc + n.failed, 0);
    const sumGaps = tree.reduce((acc, n) => acc + n.gap_count, 0);

    assert.equal(sumTotal, cov.matrix.length);
    assert.equal(sumPassed, l0.covered_pass_rows);
    assert.equal(sumFailed, l0.covered_fail_rows);
    assert.equal(sumGaps, cov.gaps.items.length);

    for (let i = 1; i < tree.length; i += 1) {
      const prev = tree[i - 1]!;
      const curr = tree[i]!;
      const ordered =
        prev.gap_count > curr.gap_count
        || (prev.gap_count === curr.gap_count && prev.failed > curr.failed)
        || (prev.gap_count === curr.gap_count && prev.failed === curr.failed && prev.total > curr.total)
        || (
          prev.gap_count === curr.gap_count
          && prev.failed === curr.failed
          && prev.total === curr.total
          && prev.route.localeCompare(curr.route) <= 0
        );
      assert.equal(ordered, true, `tree out of priority order at index ${i}`);
    }
    assert.equal(l0.pass_rate, cov.pass_rate.rate);
  });

  it('truncates tree at 30 nodes by default and preserves tree_total and full conservation', () => {
    const cov = buildSyntheticCoverage({ seed: 42, routeCount: 42, rowCount: 150, gapCount: 50 });
    const l0 = projectCoverageStatusCompact(cov);
    const tree = l0.tree as CoverageTreeNode[];

    assert.equal(tree.length, 30);
    assert.equal(l0.tree_total, 42);
    assert.equal(l0.tree_truncated, true);

    const { allNodes } = buildCoverageTreeIndex(cov, { maxNodes: 100 });
    assert.equal(allNodes.length, 42);
    assert.equal(allNodes.reduce((acc, n) => acc + n.total, 0), 150);
    assert.equal(allNodes.reduce((acc, n) => acc + n.gap_count, 0), 50);
  });

  it('slices L1 detail cleanly by node_id, route, module, and feature_id with disjoint isolation', () => {
    const cov = buildSyntheticCoverage({ seed: 777, routeCount: 10, rowCount: 90, gapCount: 30 });
    const l0 = projectCoverageStatusCompact(cov);
    const tree = l0.tree as CoverageTreeNode[];
    assert.ok(tree.length >= 2);
    const first = tree[0]!;
    const second = tree[1]!;

    const byNode1 = projectCoverageTreeNodeDetail(cov, { nodeId: first.node_id });
    const byNode2 = projectCoverageTreeNodeDetail(cov, { nodeId: second.node_id });
    const byRoute1 = projectCoverageTreeNodeDetail(cov, { route: first.route });

    assert.equal(byNode1.level, 'L1');
    assert.equal(byNode1.compact, true);
    assert.equal(byNode1.rows_total, first.total);
    assert.equal(byNode1.gaps_total, first.gap_count);
    assert.equal(byNode1.pass_rate, l0.pass_rate);
    assert.deepEqual(byRoute1.node, byNode1.node);
    assert.equal(toStableNodeId(first.route), first.node_id);
    assert.notEqual(byNode1.node, byNode2.node);

    const byModule = projectCoverageTreeNodeDetail(cov, { module: 'mod-0' });
    const modRows = byModule.rows as Array<Record<string, unknown>>;
    assert.ok(modRows.every((r) => r.module === 'mod-0'));

    const byFeature = projectCoverageTreeNodeDetail(cov, { featureId: 'F-1' });
    const featRows = byFeature.rows as Array<Record<string, unknown>>;
    assert.ok(featRows.every((r) => r.feature_id === 'F-1'));
  });

  it('achieves >=80% payload reduction on 240-case / 60-gap synthetic coverage', () => {
    const cov = buildSyntheticCoverage({
      seed: 9999,
      routeCount: 18,
      rowCount: 240,
      gapCount: 60,
      detailRepeat: 4,
    });
    const fullBytes = Buffer.byteLength(JSON.stringify(cov), 'utf8');
    const l0 = projectCoverageStatusCompact(cov);
    const l0Bytes = Buffer.byteLength(JSON.stringify(l0), 'utf8');
    const topNode = (l0.tree as CoverageTreeNode[])[0]!;
    const l1 = projectCoverageTreeNodeDetail(cov, { nodeId: topNode.node_id });
    const l1Bytes = Buffer.byteLength(JSON.stringify(l1), 'utf8');
    const reductionPct = Number(((1 - l0Bytes / fullBytes) * 100).toFixed(2));

    console.log(JSON.stringify({ fullBytes, l0Bytes, l1Bytes, reductionPct, treeNodes: (l0.tree as unknown[]).length }));
    assert.ok(reductionPct >= 80, `expected >=80% reduction, got ${reductionPct}%`);
    assert.ok(l1Bytes < fullBytes, 'expected L1 node slice strictly smaller than full payload');
  });

  it('filters coverage.gaps compact results accurately by node_id, route, module, and rejects unknown node_id', () => {
    const cov = buildSyntheticCoverage({ seed: 20261220, routeCount: 8, rowCount: 40, gapCount: 24 });
    const l0 = projectCoverageStatusCompact(cov);
    const tree = (l0.tree as CoverageTreeNode[]).filter((n) => n.gap_count > 0);
    assert.ok(tree.length >= 2, 'expected at least two nodes with gaps');
    const first = tree[0]!;
    const second = tree[1]!;

    const res1 = paginateCoverageGaps(cov, {
      body: { compact: true, node_id: first.node_id, limit: 1 },
    });
    const gaps1 = res1.gaps as { total: number; filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gaps1.total, cov.gaps.items.length);
    assert.equal(gaps1.filtered_total, first.gap_count);
    assert.ok(gaps1.items.length >= 1);
    assert.ok(gaps1.items.every((item) => item.route === first.route));

    const res1All = paginateCoverageGaps(cov, {
      body: { compact: true, node_id: first.node_id, all: true },
    });
    const gaps1All = res1All.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gaps1All.filtered_total, first.gap_count);
    assert.equal(gaps1All.items.length, first.gap_count);

    const res2 = paginateCoverageGaps(cov, {
      body: { compact: true, node_id: second.node_id, all: true },
    });
    const gaps2 = res2.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gaps2.filtered_total, second.gap_count);
    assert.equal(gaps2.items.length, second.gap_count);
    assert.ok(gaps2.items.every((item) => item.route === second.route));
    assert.ok(gaps2.items.every((item) => item.route !== first.route));

    const resByRoute = paginateCoverageGaps(cov, {
      body: { compact: true, route: second.route, all: true },
    });
    const gapsByRoute = resByRoute.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gapsByRoute.filtered_total, second.gap_count);
    assert.deepEqual(gapsByRoute.items, gaps2.items);

    const resByUrl = paginateCoverageGaps(cov, {
      body: { compact: true, route: `https://example.com${second.route}`, all: true },
    });
    const gapsByUrl = resByUrl.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gapsByUrl.filtered_total, second.gap_count);

    const resByModule = paginateCoverageGaps(cov, {
      body: { compact: true, module: 'mod-0', all: true },
    });
    const gapsByModule = resByModule.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    const expectedMod0 = cov.gaps.items.filter((g) => g.module === 'mod-0').length;
    assert.equal(gapsByModule.filtered_total, expectedMod0);

    const resUnknown = paginateCoverageGaps(cov, {
      body: { compact: true, node_id: 'n_deadbeef', all: true },
    });
    const gapsUnknown = resUnknown.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
    assert.equal(gapsUnknown.filtered_total, 0);
    assert.equal(gapsUnknown.items.length, 0);

    const page1 = res1.page as { next_cursor: string | null };
    if (page1.next_cursor) {
      assert.throws(
        () => paginateCoverageGaps(cov, { body: { compact: true, node_id: second.node_id, cursor: page1.next_cursor } }),
        /cursor_invalid/,
      );
    }
  });

  it('produces identical groupKey and node_id across matrix and gaps for diverse route/URL/fallback samples', () => {
    const samples: Array<{ item: Record<string, unknown>; expectedKey: string }> = [
      { item: { route: 'http://127.0.0.1:8822/iframes.html?x=1' }, expectedKey: '/iframes.html' },
      { item: { page_url: 'https://example.com/mouse_interaction.html' }, expectedKey: '/mouse_interaction.html' },
      { item: { page: '/formPage.html' }, expectedKey: '/formPage.html' },
      { item: { module: 'MOD_ALERTS' }, expectedKey: 'MOD_ALERTS' },
      { item: { feature_id: 'F-99' }, expectedKey: 'F-99' },
      { item: {}, expectedKey: '__ungrouped__' },
    ];

    assert.equal(normalizeRouteOrKey('http://127.0.0.1:8822/'), '/');
    assert.equal(normalizeRouteOrKey('  /plain  '), '/plain');

    const cov = buildSyntheticCoverage({ seed: 101, routeCount: 1, rowCount: 0, gapCount: 0 });
    cov.matrix = samples.map((s, idx) => ({
      ...s.item,
      scenario_id: `SC-P-${idx}`,
      status: 'covered_pass',
    }));
    cov.gaps = {
      total: samples.length,
      items: samples.map((s, idx) => ({
        ...s.item,
        gap_id: `G-P-${idx}`,
        priority: 'P1',
        category: 'negative',
      })),
    };

    const { allNodes } = buildCoverageTreeIndex(cov);
    assert.equal(allNodes.length, samples.length);

    for (const s of samples) {
      const groupKey = resolveCoverageGroupKey(s.item);
      const nodeId = toStableNodeId(groupKey);
      assert.equal(groupKey, s.expectedKey);

      const nodeDetail = projectCoverageTreeNodeDetail(cov, { nodeId });
      assert.equal(nodeDetail.rows_total, 1);
      assert.equal(nodeDetail.gaps_total, 1);

      const gapsRes = paginateCoverageGaps(cov, {
        body: { compact: true, node_id: nodeId, all: true },
      });
      const gapsData = gapsRes.gaps as { filtered_total: number; items: Array<Record<string, unknown>> };
      assert.equal(gapsData.filtered_total, 1);
      assert.equal(gapsData.items.length, 1);
    }
  });
});

describe('parseDiscoveryEvalResult explicit diagnostics', () => {
  it('flags truncated malformed JSON with discovery_parse_error=true and truncated_hint=true', () => {
    const truncated = `{"url":"http://127.0.0.1:8822/iframes.html","visible_controls":[${'a'.repeat(15_936)}`;
    assert.equal(truncated.length, 16_000);

    const parsed = parseDiscoveryEvalResult({ result: truncated });
    assert.equal(parsed.discovery_parse_error, true);
    assert.equal(parsed.truncated_hint, true);
    assert.equal(parsed.raw_length, 16_000);
    assert.equal(typeof parsed.parse_error_reason, 'string');
    assert.ok(String(parsed.parse_error_reason).startsWith('json_parse_error:'));
  });

  it('flags short malformed JSON, empty output, and non-object JSON without silent empty objects', () => {
    const shortBad = parseDiscoveryEvalResult({ result: '{bad' });
    assert.equal(shortBad.discovery_parse_error, true);
    assert.equal(shortBad.truncated_hint, false);
    assert.equal(shortBad.raw_length, 4);

    const empty = parseDiscoveryEvalResult({ result: '   ' });
    assert.equal(empty.discovery_parse_error, true);
    assert.equal(empty.parse_error_reason, 'empty_eval_result');

    const valid = parseDiscoveryEvalResult({ result: '{"url":"/ok.html","visible_controls":[]}' });
    assert.equal(valid.discovery_parse_error, undefined);
    assert.equal(valid.url, '/ok.html');
  });
});

