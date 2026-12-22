import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import { GAP_CATEGORIES, GAP_PRIORITIES } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import * as jevExplore from '../../skills/autoskill/app/autoskill/jev-explore.mts';
import * as pageActions from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';

const TRAILER_SPLIT_RE = /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行)\])/;

function extractJsonBody(renderedText: string): string {
  const idx = renderedText.search(TRAILER_SPLIT_RE);
  return idx === -1 ? renderedText : renderedText.slice(0, idx);
}

type GapPriority = 'P0' | 'P1' | 'P2';
interface GapEntry {
  id: string;
  category: string;
  priority: GapPriority;
  feature_id: string;
  scenario_id: string;
  label: string;
  reason: string;
}

function buildRandomGapsPayload(gapCount: number, noisyChunk: string) {
  const priorities: GapPriority[] = [GAP_PRIORITIES.P0 as GapPriority, GAP_PRIORITIES.P1 as GapPriority, GAP_PRIORITIES.P2 as GapPriority];
  const categories = [
    GAP_CATEGORIES.MISSING_SCENARIO,
    GAP_CATEGORIES.MISSING_BOUNDARY,
    GAP_CATEGORIES.UNEXECUTED_CASE,
    GAP_CATEGORIES.UNKNOWN_CONSTRAINT,
  ];
  const byPriority: Record<GapPriority, GapEntry[]> = { P0: [], P1: [], P2: [] };
  const items: GapEntry[] = [];
  for (let i = 0; i < gapCount; i += 1) {
    const priority = priorities[i % 3] ?? 'P2';
    const featureId = `F${String((i % 60) + 1).padStart(2, '0')}`;
    const scenarioId = `${featureId}-S${(i % 5) + 1}`;
    const entry: GapEntry = {
      id: `GAP-${i + 1}`,
      category: categories[i % categories.length] ?? GAP_CATEGORIES.MISSING_SCENARIO,
      priority,
      feature_id: featureId,
      scenario_id: scenarioId,
      label: `${scenarioId}(随机场景_${i + 1}_${noisyChunk})`,
      reason: `缺少验证证据_${noisyChunk}`,
    };
    byPriority[priority].push(entry);
    items.push(entry);
  }
  return { total: gapCount, by_priority: byPriority, items };
}

function buildTaskResultEnvelope(operation: string, gapCount: number, noisyChunk: string, canStop: boolean) {
  const gaps = buildRandomGapsPayload(gapCount, noisyChunk);
  const stepStatus = {
    project_id: 'proj-pbt-shop',
    phase: 'EXECUTING',
    design_cases: Math.max(1, gapCount),
    executed_cases: 0,
    published_cases: 0,
    staged_cases: canStop ? 0 : 2,
    unverified_writes: canStop ? 0 : 1,
    can_stop: canStop,
    gate: canStop ? 'READ_ONLY' : 'PENDING_VERIFY',
  };
  return {
    version: 1,
    ok: true,
    operation,
    request_id: 'req-pbt-1',
    request_state: 'completed',
    identity: { host: 'dsh', host_session_id: 'pbt-host', project_id: 'proj-pbt-shop' },
    step_status: stepStatus,
    data: {
      lifecycle_phase: 'EXECUTING',
      design_version: 2,
      design_hash: 'hash-pbt-v2',
      gaps,
      extra_blob: noisyChunk,
      step_status: stepStatus,
    },
  };
}

function expectedChineseBigrams(text: string): string[] {
  const bigrams = new Set<string>();
  const segments = String(text).match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const seg of segments) {
    const chars = [...seg];
    for (let i = 0; i + 1 < chars.length; i += 1) {
      bigrams.add(`${chars[i] ?? ''}${chars[i + 1] ?? ''}`);
    }
  }
  return [...bigrams];
}

function buildTableSnapshot(rows: Array<{ code: string; customer: string }>, actionLabel: string): string {
  const lines = ['- table "动态业务列表":'];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    lines.push(`  - row "${row.code} ${row.customer} ${actionLabel}":`);
    lines.push(`    - cell "${row.code}"`);
    lines.push(`    - cell "${row.customer}"`);
    lines.push('    - cell:');
    lines.push(`      - button "${actionLabel}" [ref=e${i + 1}]`);
  }
  return lines.join('\n');
}

void describe('Layer 2 PBT — B/C Snapshot Paging, Context Projection JSON Integrity, and Jev Bigram Disambiguation', () => {
  propTest(
    'Property 1: arbitrary 0..500 gaps and oversized noisy strings always render 100% JSON.parse-valid body and retain stop gate when can_stop is false',
    property(
      gen.int({ min: 0, max: 500 }),
      gen.int({ min: 0, max: 60 }),
      gen.string({ charset: 'ascii_printable', minLength: 1, maxLength: 40 }),
      gen.constantFrom('coverage.gaps', 'coverage.status', 'design.review', 'case.submit'),
      gen.bool(),
      gen.constantFrom(0.15, 0.58, 0.76, 0.91),
      (gapCount, repeatCount, rawNoise, operation, canStop, usageRatio, cx) => {
        cx.collect(gapCount === 0 ? 'empty-gaps' : gapCount > 100 ? 'large-gaps' : 'medium-gaps');
        cx.collect(canStop ? 'can-stop' : 'cannot-stop');
        const noisyChunk = `${rawNoise}"\\换行\n中文长字段_`.repeat(repeatCount);
        const host = {
          get: () => ({ measure: () => ({ totalTokens: Math.floor(128_000 * usageRatio) }) }),
        };
        const noopService = {
          read: async () => ({}),
          task: async () => ({}),
          browser: async () => ({}),
        };
        const taskTool = toolDefinitions(noopService, host).find((item) => item.name === 'autoskill_task');
        assert.ok(taskTool, 'expected autoskill_task tool definition');
        const args = { operation, request_id: 'req-pbt-1', payload: {} };
        const envelope = buildTaskResultEnvelope(operation, gapCount, noisyChunk, canStop);
        const firstChunk = taskTool.output.render(args, envelope)[0];
        assert.ok(firstChunk, 'expected rendered output chunk');
        const renderedText = firstChunk.text;
        const jsonBody = extractJsonBody(renderedText);
        const parsed = JSON.parse(jsonBody);

        assert.equal(parsed.operation, operation);
        if (operation === 'coverage.gaps') {
          assert.equal(parsed.data.gaps.total, gapCount);
          const sumByPri =
            parsed.data.gaps.by_priority.P0
            + parsed.data.gaps.by_priority.P1
            + parsed.data.gaps.by_priority.P2;
          assert.equal(sumByPri, gapCount);
          assert.equal(typeof parsed.data.next_action, 'string');
          assert.ok(parsed.data.next_action.length > 0);
        }
        if (!canStop) {
          assert.match(renderedText, /\[未完成门禁\]/);
        } else {
          assert.doesNotMatch(renderedText, /\[未完成门禁\]/);
        }
      },
    ).withOptions({ maxRuns: 80 }),
  );

  const cjkPhraseGen = gen.constantFrom(
    '去退款审核',
    '前往售后订单详情',
    '进入商品库存配置中心',
    '打开财务对账审批列表',
    '查看客户退款申请单',
    '切换到物流异常监控面板',
  );
  const engWordGen = gen.constantFrom('order', 'refund', 'audit', 'sku', 'detail', 'panel');
  const codeNumGen = gen.int({ min: 1, max: 9999 });

  propTest(
    'Property 2: mixed CJK/ASCII/code goals cover 100% of adjacent Chinese bigrams and multi-row same-name table buttons never overwrite one another',
    property(
      cjkPhraseGen,
      engWordGen,
      codeNumGen,
      gen.int({ min: 1, max: 24 }),
      gen.constantFrom('查看详情', '编辑配置', '查看日志', '售后处理'),
      (cjkPhrase, engWord, codeNum, rowCount, btnLabel, cx) => {
        cx.collect(rowCount === 1 ? 'single-row' : 'multi-row');
        const targetOffset = codeNum % rowCount;
        const targetCode = `SO${String(1000 + targetOffset)}`;
        const mixedGoal = `${cjkPhrase} ${engWord} ${targetCode}`;
        const extracted = jevExplore.extractGoalTokens(mixedGoal);

        for (const bg of expectedChineseBigrams(mixedGoal)) {
          assert.ok((extracted.bigrams as string[]).includes(bg), `missing sliding bigram ${bg} in ${mixedGoal}`);
          assert.ok((extracted.tokens as string[]).includes(bg), `missing token ${bg} in ${mixedGoal}`);
        }
        assert.ok((extracted.codes as string[]).includes(targetCode.toLowerCase()));

        const rows = Array.from({ length: rowCount }, (_, i) => ({
          code: `SO${String(1000 + i)}`,
          customer: `客户_${i + 1}`,
        }));
        const snapshotText = buildTableSnapshot(rows, btnLabel);
        const parsed = jevExplore.parseSnapshot(snapshotText);

        assert.equal(parsed.clickable.length, rowCount);
        const refs = parsed.clickable.map((item) => item.ref);
        const expectedRefs = Array.from({ length: rowCount }, (_, i) => `e${i + 1}`);
        assert.deepEqual(refs, expectedRefs);

        const ranked = jevExplore.rankCandidates(parsed.clickable, mixedGoal, undefined);
        assert.equal(ranked[0]?.ref, `e${targetOffset + 1}`);
      },
    ).withOptions({ maxRuns: 80 }),
  );

  const lineKindGen = gen.constantFrom('heading', 'button', 'textbox', 'link', 'row');

  propTest(
    'Property 3: arbitrary snapshot line counts paged sequentially via --offset and --limit reconstruct the exact snapshot with zero loss or duplication',
    property(
      gen.array(lineKindGen, { minLength: 0, maxLength: 260 }),
      gen.int({ min: 1, max: 35 }),
      (kinds, limit, cx) => {
        cx.collect(kinds.length === 0 ? 'empty-snapshot' : kinds.length <= limit ? 'one-page' : 'multi-page');
        const originalLines = kinds.map((kind, i) => `- ${kind} "节点_${i + 1}_订单中心" [ref=e${i + 1}]`);
        const fullText = originalLines.join('\n');

        const reconstructed = [];
        let offset = 0;
        let guard = 0;
        while (true) {
          guard += 1;
          assert.ok(guard <= originalLines.length + 2, 'pagination loop exceeded line bound');
          const res = pageActions.filterSnapshotLines(fullText, { offset, limit });
          assert.equal(res.total_lines, originalLines.length);
          const pageLines = res.snapshot.length > 0 ? res.snapshot.split('\n') : [];
          for (const line of pageLines) {
            reconstructed.push(line);
          }
          if (!res.has_more) {
            assert.equal(res.next_offset, null);
            break;
          }
          assert.equal(typeof res.next_offset, 'number');
          const nextOffset = res.next_offset;
          assert.ok(typeof nextOffset === 'number' && nextOffset > offset);
          offset = nextOffset;
        }

        assert.deepEqual(reconstructed, originalLines);
      },
    ).withOptions({ maxRuns: 90 }),
  );
});
