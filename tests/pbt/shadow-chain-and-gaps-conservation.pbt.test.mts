import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { fitJsonObject } from '../../plugin/context-budget.mts';
import { taskRoute } from '../../plugin/host-operations.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import { GAP_CATEGORIES } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import {
  normalizeAgentSelectorChain,
  splitChainedShadowTarget,
  splitSelectorChain,
} from '../../skills/autoskill/app/autoskill/core/target-semantics.mts';
import { paginateCoverageGaps } from '../../skills/autoskill/app/autoskill/server/coverage-routes-gaps.mts';

const TRAILER_SPLIT_RE = /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行)\])/;

function extractJsonBody(renderedText: string): string {
  const idx = renderedText.search(TRAILER_SPLIT_RE);
  return idx === -1 ? renderedText : renderedText.slice(0, idx);
}

interface SyntheticGap {
  id: string;
  category: string;
  priority: 'P0' | 'P1' | 'P2';
  feature_id: string;
  route: string;
  module: string;
  label: string;
  reason: string;
  page_url: string;
}

const ALL_GAP_CATEGORIES = Object.values(GAP_CATEGORIES);
const CATEGORY_PLURAL_MAP: Readonly<Record<string, string>> = Object.freeze({
  uncovered_feature: 'uncovered_features',
  missing_scenario: 'missing_scenarios',
  missing_boundary: 'missing_boundaries',
  missing_equivalence: 'missing_equivalences',
  unexecuted_case: 'unexecuted_cases',
  assertionless_case: 'assertionless_cases',
  unreplayed_case: 'unreplayed_cases',
  blocked_item: 'blocked_items',
  unverified_item: 'unverified_items',
  uncovered_requirement: 'uncovered_requirements',
  unknown_constraint: 'unknown_constraints',
});

function buildSyntheticGapsCoverage(gapCount: number, noiseLen: number, heavyMeta: boolean) {
  const priorities: Array<'P0' | 'P1' | 'P2'> = ['P0', 'P1', 'P2'];
  const noise = '长噪声_X"\\'.repeat(Math.max(1, Math.ceil(noiseLen / 8))).slice(0, noiseLen);
  const items: SyntheticGap[] = Array.from({ length: gapCount }, (_, i) => {
    const category = ALL_GAP_CATEGORIES[i % ALL_GAP_CATEGORIES.length] ?? 'missing_scenario';
    const priority = priorities[i % 3] ?? 'P1';
    const route = `/pages/route-${i % 8}.html`;
    return {
      id: `GAP-${String(i + 1).padStart(4, '0')}`,
      category,
      priority,
      feature_id: `F${String((i % 12) + 1).padStart(2, '0')}`,
      route,
      page_url: `https://example.test${route}`,
      module: `mod-${i % 4}`,
      label: `lbl-${i + 1}-${noise}`,
      reason: `缺少独立验证-${i + 1}-${noise}`,
    };
  });
  return {
    project_id: 'proj-pbt-conservation',
    task_id: 'task-pbt-conservation',
    lifecycle_phase: 'EXECUTING',
    gaps: {
      total: items.length,
      by_priority: {
        P0: items.filter((x) => x.priority === 'P0'),
        P1: items.filter((x) => x.priority === 'P1'),
        P2: items.filter((x) => x.priority === 'P2'),
      },
      by_category: {},
      items,
    },
    ...(heavyMeta
      ? {
          qa_depth_audit: {
            overall_score: 45,
            threshold: 70,
            passed: false,
            summary: 'shallow audit '.repeat(12),
            pages: Array.from({ length: 20 }, (_, p) => ({
              route_pattern: `/heavy/audit/page-${p}/detail`,
              page_kind: 'form',
              case_count: 1,
              score: 40,
              passed: false,
              avg_ops: 2,
            })),
            high_value_missing_gaps: Array.from({ length: 12 }, (_, j) => ({
              priority: 'P0',
              route_pattern: `/heavy/route/${j}`,
              dimension: 'boundary',
              gap_type: 'missing_boundary',
              reason: 'missing high value boundary check '.repeat(4),
            })),
          },
          coverage_checklist: {
            policy: 'unvisited-first',
            total_pages: 15,
            completed_count: 3,
            remaining_count: 12,
            blocked_or_excluded_count: 0,
            remaining_pages: Array.from({ length: 12 }, (_, j) => ({
              route: `/very/long/remaining/route/number-${j}/view.html`,
              status: 'unvisited',
              executed_cases: 0,
              gap_count: 5,
            })),
            next_frontier: Array.from({ length: 12 }, (_, j) => `/very/long/remaining/route/number-${j}/view.html`),
            invariant_ok: true,
          },
        }
      : {}),
  };
}

function makeDshRequest() {
  return {
    headers: {
      get: (k: string) => (k.toLowerCase() === 'x-autoskill-host' ? 'dsh' : null),
    },
    query_params: null,
  };
}

function makeTaskTool(cov: Record<string, unknown>, contextWindow: number, usedRatio: number) {
  const agent = {
    session: {
      id: 'pbt-gaps-host',
      requestContext: () => ({ contextWindow }),
    },
  };
  const ctx = {
    get: () => ({
      measure: () => ({ totalTokens: Math.floor(contextWindow * usedRatio) }),
    }),
  };
  const taskTool = toolDefinitions(
    {
      read: async () => ({}),
      browser: async () => ({}),
      task: async (_a, args) => ({
        version: 1,
        ok: true,
        operation: 'coverage.gaps',
        request_id: String(args.request_id ?? 'r1'),
        request_state: 'completed',
        identity: { host: 'dsh', project_id: 'proj-pbt-conservation' },
        data: paginateCoverageGaps(cov, { request: makeDshRequest(), body: args.payload }),
      }),
    },
    ctx,
  ).find((t) => t.name === 'autoskill_task');
  assert.ok(taskTool);
  return { taskTool, agent };
}

void describe('PBT — Shadow DOM Selector Chain & coverage.gaps Pagination Conservation', () => {
  const hostSegGen = gen.constantFrom(
    'my-shell',
    '#app-root',
    'testid=panel-a',
    'css=x-card',
    '[data-expr="a>>b"]',
    'div:has-text("x>>y")',
    "[title='k>>v']",
  );
  const leafSegGen = gen.constantFrom(
    '.save-btn',
    'button.primary',
    'testid=confirm-btn',
    'css=input[name="q"]',
    'text=确认提交',
    'role=button:提交',
  );

  propTest(
    'Property 1: splitSelectorChain / splitChainedShadowTarget / normalizeAgentSelectorChain protect quoted/bracketed/paren >> and round-trip cleanly',
    property(
      gen.array(hostSegGen, { minLength: 1, maxLength: 4 }),
      leafSegGen,
      (hosts, leaf) => {
        const expr = `${hosts.join(' >> ')} >> ${leaf}`;
        const parts = splitSelectorChain(expr);
        assert.equal(parts.length, hosts.length + 1);
        assert.deepEqual(parts, [...hosts, leaf]);

        const split = splitChainedShadowTarget(`css=${expr}`);
        assert.ok(split, `expected splitChainedShadowTarget to split: css=${expr}`);
        assert.equal(split.hostSelectors.length, hosts.length);
        const reconstructed = splitSelectorChain(`${split.hostSelectors.join(' >> ')} >> ${split.leafToken}`);
        assert.equal(reconstructed.length, hosts.length + 1);

        const normalized = normalizeAgentSelectorChain(`css=${expr}`);
        const normParts = splitSelectorChain(normalized);
        assert.equal(normParts.length, hosts.length + 1);
        assert.ok(
          normParts.every((seg) => !/^testid=/i.test(seg) && !/^css=/i.test(seg)),
          `unexpected unnormalized prefix in ${normalized}`,
        );
      },
    ).withOptions({ maxRuns: 80 }),
  );

  void it('rejects non-chained, quoted-only >>, xpath/text/role prefixes, and >> nth= in splitChainedShadowTarget', () => {
    for (const raw of [
      '@e12',
      '#submit',
      'css=.btn',
      'css=[data-expr="a>>b"]',
      'css=div:has-text("x>>y")',
      'css=button >> nth=0',
      'xpath=//a[text()=">>"]',
      'text=a >> b',
      'role=button:a >> b',
    ]) {
      assert.equal(splitChainedShadowTarget(raw), null, `should not split: ${raw}`);
    }
    assert.deepEqual(splitSelectorChain('css=[data-expr="a>>b"]'), ['css=[data-expr="a>>b"]']);
    assert.deepEqual(splitSelectorChain('my-host >> `a>>b`'), ['my-host', '`a>>b`']);
  });

  propTest(
    'Property 2: coverage.gaps paged union satisfies ∪ pages === full_gaps (zero loss, zero dup) or explicitly flags client_truncated/next_cursor_unsafe',
    property(
      gen.constantFrom(0, 1, 9, 44, 95, 231),
      gen.int({ min: 0, max: 180 }),
      gen.bool(),
      gen.constantFrom(
        { win: 128_000, ratio: 0.1 },
        { win: 128_000, ratio: 0.92 },
        { win: 256_000, ratio: 0.1 },
      ),
      gen.constantFrom(null, 5, 10, 25),
      (gapCount, noiseLen, heavyMeta, budgetSpec, explicitLimit) => {
        const cov = buildSyntheticGapsCoverage(gapCount, noiseLen, heavyMeta);
        const expectedIds = cov.gaps.items.map((x) => x.id);
        const { taskTool } = makeTaskTool(cov, budgetSpec.win, budgetSpec.ratio);
        const seenIds: string[] = [];
        let cursor: string | null = null;
        let sawUnsafeTruncation = false;
        let pageGuard = 0;

        while (true) {
          pageGuard += 1;
          assert.ok(pageGuard <= Math.max(2, gapCount + 2), 'pagination exceeded bound');
          const payload: Record<string, unknown> = {
            ...(explicitLimit !== null ? { limit: explicitLimit } : {}),
            ...(cursor ? { cursor } : {}),
          };
          const args = { operation: 'coverage.gaps', request_id: `gap-${pageGuard}`, payload };
          const rawRes = {
            version: 1,
            ok: true,
            operation: 'coverage.gaps',
            request_id: args.request_id,
            request_state: 'completed',
            identity: { host: 'dsh', project_id: 'proj-pbt-conservation' },
            data: paginateCoverageGaps(cov, { request: makeDshRequest(), body: payload }),
          };
          const rendered = taskTool.output.render(args, structuredClone(rawRes))[0];
          assert.ok(rendered);
          const parsed = JSON.parse(extractJsonBody(rendered.text)) as {
            data: {
              page: {
                returned: number;
                has_more: boolean;
                next_cursor: string | null;
                client_truncated?: boolean;
                server_returned?: number;
                next_cursor_unsafe?: boolean;
              };
              sample?: { items: Array<{ id: string }> };
            };
          };
          const items = parsed.data.sample?.items ?? [];
          const page = parsed.data.page;
          assert.equal(items.length, page.returned, 'delivered item count must match page.returned');
          if (page.client_truncated) {
            sawUnsafeTruncation = true;
            assert.equal(typeof page.server_returned, 'number');
            if (page.has_more || page.next_cursor) {
              assert.equal(page.next_cursor_unsafe, true);
            }
          }
          for (const item of items) {
            seenIds.push(item.id);
          }
          if (!page.has_more || !page.next_cursor) break;
          assert.notEqual(page.next_cursor, cursor, 'cursor must advance');
          cursor = page.next_cursor;
        }

        if (!sawUnsafeTruncation) {
          assert.equal(seenIds.length, expectedIds.length, `expected ${expectedIds.length} items, got ${seenIds.length}`);
          assert.equal(new Set(seenIds).size, expectedIds.length, 'duplicate gap id across pages');
          assert.deepEqual(new Set(seenIds), new Set(expectedIds));
        } else {
          // Only extreme minimal-budget oversized-item envelopes should ever report client_truncated.
          assert.ok(budgetSpec.ratio >= 0.9 || heavyMeta);
        }
      },
    ).withOptions({ maxRuns: 40 }),
  );

  void it('respects compact_gaps:false end-to-end across taskRoute, paginateCoverageGaps, and host-tools', () => {
    const identity = {
      host: 'dsh',
      host_session_id: 'hs-gaps',
      task_session_id: 'ts-gaps',
      project_id: 'proj-pbt-conservation',
      binding_token: 'bt-gaps',
      binding_id: 'bid-gaps',
    };
    const route = taskRoute('coverage.gaps', { project_id: 'proj-pbt-conservation', compact_gaps: false }, identity, 'req-1');
    assert.doesNotMatch(route.path, /compact=true/);
    assert.equal(route.body?.compact, undefined);
    assert.equal(route.body?.compact_gaps, false);

    const cov = buildSyntheticGapsCoverage(44, 24, true);
    const { taskTool, agent } = makeTaskTool(cov, 256_000, 0.1);
    const args = {
      operation: 'coverage.gaps',
      request_id: 'req-full-fields',
      payload: { compact_gaps: false, priority: 'P0' },
    };
    const rawRes = {
      version: 1,
      ok: true,
      operation: 'coverage.gaps',
      request_id: args.request_id,
      request_state: 'completed',
      identity: { host: 'dsh', project_id: 'proj-pbt-conservation' },
      data: paginateCoverageGaps(cov, { request: makeDshRequest(), body: args.payload }),
    };
    assert.equal((rawRes.data.gaps as { filtered_total: number }).filtered_total, cov.gaps.items.filter((x) => x.priority === 'P0').length);
    const rendered = taskTool.output.render(args, structuredClone(rawRes))[0];
    assert.ok(rendered);
    const parsed = JSON.parse(extractJsonBody(rendered.text)) as {
      data: { sample?: { items: Array<Record<string, unknown>> } };
    };
    const first = parsed.data.sample?.items[0];
    assert.ok(first);
    assert.equal(typeof first.label, 'string');
    assert.equal(typeof first.page_url, 'string');
    assert.ok(String(first.label).startsWith('lbl-'));
    void agent;
  });

  void it('matches all 11 GAP_CATEGORIES in both singular and plural alias forms (including missing_equivalences)', () => {
    const cov = buildSyntheticGapsCoverage(ALL_GAP_CATEGORIES.length * 2, 16, false);
    for (const singular of ALL_GAP_CATEGORIES) {
      const plural = CATEGORY_PLURAL_MAP[singular];
      assert.ok(plural, `missing plural mapping for ${singular}`);
      const resSingular = paginateCoverageGaps(cov, {
        request: makeDshRequest(),
        body: { compact_gaps: false, category: singular },
      });
      const resPlural = paginateCoverageGaps(cov, {
        request: makeDshRequest(),
        body: { compact_gaps: false, category: plural },
      });
      const sTotal = (resSingular.gaps as { filtered_total: number }).filtered_total;
      const pTotal = (resPlural.gaps as { filtered_total: number }).filtered_total;
      assert.equal(sTotal, 2, `singular ${singular} expected 2`);
      assert.equal(pTotal, 2, `plural ${plural} expected 2`);
    }
  });

  void it('fitJsonObject dropMetaBeforeSample preserves sample.items and flags unsafe truncation only when forced', () => {
    const cov = buildSyntheticGapsCoverage(10, 40, true);
    const payload = {
      ok: true,
      operation: 'coverage.gaps',
      data: {
        phase: 'EXECUTING',
        page: { total: 44, returned: 10, offset: 0, limit: 10, has_more: true, next_cursor: 'cur-10' },
        qa_depth_audit: cov.qa_depth_audit,
        high_value_missing_gaps: cov.qa_depth_audit?.high_value_missing_gaps,
        coverage_checklist: cov.coverage_checklist,
        sample: {
          kind: 'gaps',
          total: 10,
          omitted: 0,
          items: cov.gaps.items.map((x) => ({
            id: x.id,
            category: x.category,
            priority: x.priority,
            route: x.route,
            reason: 'missing boundary test',
          })),
        },
      },
    };
    const fittedKeep = JSON.parse(fitJsonObject(payload, 2400, { dropMetaBeforeSample: true })) as {
      data: {
        qa_depth_audit?: unknown;
        coverage_checklist?: unknown;
        page: { returned: number; client_truncated?: boolean };
        sample: { items: unknown[] };
      };
    };
    assert.equal(fittedKeep.data.qa_depth_audit, undefined);
    assert.equal(fittedKeep.data.coverage_checklist, undefined);
    assert.equal(fittedKeep.data.sample.items.length, 10);
    assert.equal(fittedKeep.data.page.returned, 10);
    assert.equal(fittedKeep.data.page.client_truncated, undefined);

    const fittedTiny = JSON.parse(fitJsonObject(payload, 400, { dropMetaBeforeSample: true })) as {
      data: {
        page: { returned: number; server_returned?: number; client_truncated?: boolean; next_cursor_unsafe?: boolean };
        sample: { items: unknown[] };
      };
    };
    assert.equal(fittedTiny.data.sample.items.length, fittedTiny.data.page.returned);
    assert.equal(fittedTiny.data.page.client_truncated, true);
    assert.equal(fittedTiny.data.page.server_returned, 10);
    assert.equal(fittedTiny.data.page.next_cursor_unsafe, true);
  });
});
