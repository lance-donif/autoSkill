// Native and PTC executors consume these same public ToolDefinitions.
import { boundItems, contextBudget, truncateText } from './context-budget.mjs';
import { compactCoverageSummary, compactFeatureRef, extractLifecycleState } from './host-journal.mjs';
import { COVERAGE_OPERATIONS, MODEL_TASK_OPERATIONS, object, problem, READ_RESOURCES, TASK_OPERATIONS } from './host-operations.mjs';
import { hostSessionId } from './host-service.mjs';

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value) => JSON.parse(JSON.stringify(value));
const COVERAGE_OPERATION_SET = new Set(COVERAGE_OPERATIONS);

function gateSource(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.can_stop !== undefined || value.gate !== undefined) return value;
  const data = value.data;
  if (!data || typeof data !== 'object') return null;
  // Task receipts carry the gate inside step_status; without it the stop notice vanished right after case.submit.
  return data.can_stop !== undefined || data.gate !== undefined ? data : (data.step_status ?? data.summary ?? null);
}

const MAX_TOOL_TEXT_CHARS = 120_000;

function capToolText(raw, limit = MAX_TOOL_TEXT_CHARS) {
  if (raw.length <= limit) return raw;
  if (limit < MAX_TOOL_TEXT_CHARS) return raw.slice(0, limit) + '\n[已截断：返回共 ' + raw.length + ' 字符，仅显示前 ' + limit + '；缩小范围后重试]';
  return raw.slice(0, MAX_TOOL_TEXT_CHARS) + '\n[已截断：响应超过 120KB，避免撑爆对话上下文与内存]';
}

// DSH compacts once the request passes min(0.8 * window, window - output reserve - headroom) tokens: only ~29K on a
// 127K model with the default 65,536 headroom, and its pruner then cuts any tool result over 8,192 chars. The server
// sends a larger budget (view_chars) once the compaction switch has raised that threshold; without it views stay small.
const PAGE_VIEW_CHARS = 3600;
const PAGE_CHANGE_CHARS = 2500;
const UNSAVED_REMINDER_STEPS = 12;
const viewChars = (value) => (Number.isInteger(value?.view_chars) && value.view_chars > PAGE_VIEW_CHARS ? value.view_chars : PAGE_VIEW_CHARS);

function slimSnapshotLine(line, nameChars = 40) {
  const bare = line.replace(/ clickable \[[^\]]*\]\s*$/, '');
  const named = /^(\s*(?:- )?\S+ ")((?:[^"\\]|\\.)*)(".*)$/.exec(bare);
  if (!named) return bare;
  const name = named[2].length > nameChars ? named[2].slice(0, nameChars) + '…' : named[2];
  return named[1] + name + (name ? named[3].replace(/ hint="[^"]*"/, '') : named[3]);
}

/** A page that does not fit keeps its head and its tail (dialogs and dropdowns are appended last) and says what is missing. */
function fitPage(rows, budget) {
  // Budget the escaped JSON the model receives, including each encoded newline.
  const cost = row => JSON.stringify(row).length;
  const total = rows.reduce((sum, row) => sum + cost(row), 0);
  if (total <= budget) return rows;
  const take = (list, room) => {
    const kept = [];
    let used = 0;
    for (const row of list) {
      const size = cost(row);
      if (used + size > room) break;
      kept.push(row);
      used += size;
    }
    return kept;
  };
  const head = take(rows, Math.floor(budget * 0.6));
  const tail = take(rows.slice(head.length).reverse(), budget - Math.floor(budget * 0.6) - 80).reverse();
  const omitted = rows.length - head.length - tail.length;
  return [...head, '… 中间省略 ' + omitted + ' 行；用 ["snapshot","-s","<CSS 选择器>"] 只看某一块', ...tail];
}

/** What the last action changed, as the server's [mark, line] rows: "+" appeared, "-" disappeared, "=" unchanged parent. */
function changeRows(changes) {
  if (!Array.isArray(changes)) return changes;
  if (!changes.length) return '页面没有变化';
  const rows = changes.map(([mark, line]) => (mark === '=' ? '  ' : mark + ' ') + slimSnapshotLine(String(line), 60));
  const kept = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 4 > PAGE_CHANGE_CHARS) break;
    kept.push(row);
    used += row.length + 4;
  }
  if (kept.length < rows.length) kept.push('… 还有 ' + (rows.length - kept.length) + ' 处变化，用 ["snapshot"] 看完整页面');
  return kept;
}

function fitRows(rows, budget, hint) {
  const kept = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 1 > budget) break;
    kept.push(row);
    used += row.length + 1;
  }
  if (kept.length < rows.length) kept.push('… 其余 ' + (rows.length - kept.length) + ' 项已省略：' + hint);
  return kept;
}

/** Page views as the model reads them: same JSON envelope, without the fields that only cost context. */
function slimPageView(source) {
  if (!source || typeof source !== 'object') return source;
  // Bookkeeping the model cannot act on; the gate notice is derived from the original value, not from this view.
  const { view_chars: _budget, draft_steps: _steps, gate: _gate, can_stop: _stop, ...value } = source;
  const data = value.data;
  if (!data || typeof data !== 'object') return value;
  const budget = viewChars(source);
  if (typeof data.snapshot === 'string') {
    const { removedRefs: _removed, removed_refs: _removedAlt, snapshot, ...rest } = data;
    const rows = fitPage(snapshot.split('\n').map((line) => slimSnapshotLine(line, budget > PAGE_VIEW_CHARS ? 80 : 40)), budget);
    return { ...value, data: { ...rest, snapshot: rows.join('\n') } };
  }
  if (data.changes !== undefined) return { ...value, data: { ...data, changes: changeRows(data.changes) } };
  if (Array.isArray(data.visible_controls)) {
    const row = (item) => (item.role || item.tag || '') + ' "' + String(item.label ?? '').slice(0, 30) + '" → ' + (item.click_target || item.selector || '');
    const page = data.visible_controls.filter((item) => item?.in_global_nav !== true);
    const main = [...page.filter((item) => item.in_dialog === true).map((item) => '[弹窗] ' + row(item)), ...page.filter((item) => item.in_dialog !== true).map(row)];
    const nav = data.visible_controls.filter((item) => item?.in_global_nav === true).map(row);
    const revealed = (data.hover_revealed ?? []).map((item) => '[悬停 ' + String(item.container ?? '').slice(0, 20) + '] ' + row(item));
    const controls = fitRows([...main, ...revealed, ...nav.map((text) => '[导航] ' + text)], budget - 600,
      '用 ["snapshot"] 看整页和可点的 @eN 编号');
    return { ...value, data: { url: data.url, controls,
      ...(data.file_inputs?.length ? { file_inputs: data.file_inputs } : {}),
      ...(data.dialogs?.length ? { dialogs: data.dialogs } : {}),
      ...(data.required_playbooks?.length ? { required_playbooks: data.required_playbooks.slice(0, 4).map((book) => String(book.id ?? '') + '：'
        + (book.required_scenarios ?? []).map((scenario) => scenario.name).join('；')) } : {}),
      summary: data.summary } };
  }
  return value;
}

const COMPACT_ENTRY_KEYS = ['id', 'case_id', 'feature_id', 'module', 'title', 'name', 'status', 'priority', 'reason'];

function slimCompactEntry(entry) {
  if (typeof entry === 'string') return truncateText(entry, 120);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const slim = {};
  for (const key of COMPACT_ENTRY_KEYS) {
    const val = entry[key];
    if (typeof val === 'string' && val.trim()) slim[key] = truncateText(val.trim(), 100);
    else if (typeof val === 'number' || typeof val === 'boolean') slim[key] = val;
  }
  return Object.keys(slim).length ? slim : truncateText(JSON.stringify(entry), 100);
}

const COVERAGE_NEXT_ACTION_DEFAULTS = Object.freeze({
  'inventory.scan': '盘点完成后调 design.generate 生成结构化测试设计（先设计后执行）',
  'inventory.next': '围绕当前待测功能先确认设计（design.generate / design.review），再逐条执行并 case.submit',
  'design.generate': '调 design.review 评审并锁定 design_version / design_hash；遗漏场景用 design.append 补充',
  'design.review': '评审通过后按 active_case_id / next_pending_feature 逐条执行并 case.submit',
  'design.append': '追加后调 design.review 确认最新设计版本，再继续执行未测用例',
  'coverage.status': '有缺口时调 coverage.gaps 查看优先补测项；覆盖达标后调 regression.prepare 或 report.build',
  'coverage.gaps': '按缺口优先级补齐设计（design.append）并逐条实测 case.submit',
  'regression.prepare': '回归集已就绪，按需调 run.start(family:"replay") 执行回归，全部完成后调 report.build',
});

function pickCompactList(data, keys, maxItems) {
  for (const key of keys) {
    if (Array.isArray(data[key])) return { key, ...boundItems(data[key], maxItems, slimCompactEntry) };
    if (data[key] && typeof data[key] === 'object' && Array.isArray(data[key].items)) {
      return { key, ...boundItems(data[key].items, maxItems, slimCompactEntry) };
    }
  }
  return null;
}

/** Never dump raw full inventory or full coverage matrices into chat context; project a bounded structured summary. */
function copyScalarSummaryFields(summary, data) {
  for (const field of ['status', 'approved', 'regression_id', 'run_id', 'message']) {
    const val = data[field];
    if (typeof val === 'string' && val.trim()) summary[field] = truncateText(val.trim(), 160);
    else if (typeof val === 'boolean' || typeof val === 'number') summary[field] = val;
  }
}

function buildLifecycleHeader(lifecycle, data) {
  const header = {
    phase: lifecycle.phase ?? (typeof data.phase === 'string' ? truncateText(data.phase, 60) : null),
  };
  if (lifecycle.design_version !== undefined) header.design_version = lifecycle.design_version;
  if (lifecycle.design_hash) header.design_hash = lifecycle.design_hash;
  if (lifecycle.active_case_id) header.active_case_id = lifecycle.active_case_id;
  return header;
}

function slimCoverageResult(value, budget) {
  if (!value || typeof value !== 'object' || !COVERAGE_OPERATION_SET.has(value.operation)) return value;
  const data = value.data;
  if (!data || typeof data !== 'object') return value;
  const lifecycle = extractLifecycleState(value) ?? {};
  const summary = buildLifecycleHeader(lifecycle, data);
  const coverage = lifecycle.coverage_summary ?? compactCoverageSummary(data.coverage_summary ?? data.coverage ?? data.summary ?? data);
  if (coverage) summary.progress = coverage;
  const currentCase = compactFeatureRef(data.current_case ?? data.active_case ?? data.case);
  if (currentCase) summary.current_case = currentCase;
  const nextFeature = lifecycle.next_pending_feature ?? compactFeatureRef(data.next_pending_feature ?? data.next_feature ?? data.feature);
  if (nextFeature) summary.next_pending_feature = nextFeature;
  if (data.gaps && !Array.isArray(data.gaps) && typeof data.gaps === 'object' && data.gaps.by_priority) {
    summary.gaps = { total: data.gaps.total ?? 0, by_priority: data.gaps.by_priority };
  }
  const list = pickCompactList(data, ['gaps', 'pending_features', 'cases', 'items', 'features', 'matrix', 'rows'], budget?.items ?? 5);
  if (list) summary.sample = { kind: list.key, total: list.total, omitted: list.omitted, items: list.items };
  copyScalarSummaryFields(summary, data);
  const rawNext = data.next_action ?? data.recommended_action ?? COVERAGE_NEXT_ACTION_DEFAULTS[value.operation];
  summary.next_action = truncateText(String(rawNext ?? ''), 220);
  return { ...value, data: summary };
}

const FIX_EXAMPLES = {
  'case.submit': '{"operation":"case.submit","request_id":"s1","payload":{"case_id":"TC-001","module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}（DSH 下禁传 actions/assertions，先调 autoskill_browser(["assert","contains","@eN","预期"]) 记下断言再提交）',
  'scope.set': '{"operation":"scope.set","request_id":"c1","payload":{"items":["验证新增...","验证发布..."]}}（用户给了文件就传 {"file":"<用例表或需求文档的绝对路径>"}）',
  'report.build': '{"operation":"report.build","request_id":"r1","payload":{}}',
  'run.start': '{"operation":"run.start","request_id":"r1","payload":{"request":{"family":"replay","headed":true}}}',
  'inventory.scan': '{"operation":"inventory.scan","request_id":"inv1","payload":{}}',
  'inventory.next': '{"operation":"inventory.next","request_id":"inv2","payload":{}}',
  'design.generate': '{"operation":"design.generate","request_id":"des1","payload":{}}',
  'design.review': '{"operation":"design.review","request_id":"rev1","payload":{"freeze":true}}',
  'design.append': '{"operation":"design.append","request_id":"app1","payload":{"cases":[{"module":"模块","title":"验证..."}]}}',
  'coverage.status': '{"operation":"coverage.status","request_id":"cov1","payload":{}}',
  'coverage.gaps': '{"operation":"coverage.gaps","request_id":"gap1","payload":{}}',
  'regression.prepare': '{"operation":"regression.prepare","request_id":"reg1","payload":{}}',
};

function fixExampleFor(operation) {
  return typeof operation === 'string' ? (FIX_EXAMPLES[operation] ?? null) : null;
}

function scopeHint(scope) {
  const [next, ...later] = Array.isArray(scope.remaining) ? scope.remaining : [];
  if (!next) return `清单 ${scope.total}/${scope.total} 全部测完：调 autoskill_task(operation="report.build",request_id="r1",payload={}) 验证并出报告`;
  const how = next.steps?.length ? `（步骤：${next.steps.join(' ')}；预期：${(next.expected ?? []).join(' ')}）`.slice(0, 420) : '';
  return `清单已测 ${scope.done}/${scope.total}。现在测第 ${next.n} 条：${next.title}${how}，断言后调 case.submit 并带 item:${next.n}（title/steps/expected 不填就沿用清单原文）`
    + (later.length ? `；之后是 ${later.map((row) => row.n + '. ' + row.title).join('；')}` : '') + '；清单全部测完再调 report.build';
}

function planHint(sum, design, published, executed) {
  const hasRemaining = executed < design || sum.gate === 'PENDING_VERIFY';
  if (hasRemaining && published === 0) return '当前用例库仍为0条：请逐条执行计划用例，每执行完1条立即调 case.submit 保存到用例库';
  return hasRemaining ? '继续执行未测计划用例并逐条 case.submit 入库（每执行完1条立即保存）' : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
}

function directHint(st, sum, published, staged) {
  const gaps = Array.isArray(st?.crud_gaps) ? st.crud_gaps : [];
  const pages = pageGapText(st);
  // Saved cases the session has not delivered yet: staged ones, and ones already replayed into the library.
  const open = staged > 0 || Number(st?.report_due ?? 0) > 0;
  if (st?.business_cases === 0 && published > 0) {
    return '目前只有登录用例：进入目标页面，核对实际业务结果后逐条 case.submit';
  }
  if (open && gaps.length) {
    return `增删改查还没测完（${gaps.map((row) => `${row.module} 未测 ${row.missing.join('、')}`).join('；')}）：仅在授权范围内按 新增→查询→编辑→删除 实测，冒烟范围外的操作注明原因后交付并逐条 case.submit（module 沿用同一名称）${pages ? `；页面上没用过的功能也各测一条（${pages}）` : ''}；全部测完后调 autoskill_task(operation="report.build") 出报告`;
  }
  if (open && pages) {
    return `页面上还有没用过的功能（${pages}）：状态切换（发布/下线/启用/停用等）和每一项配置都算一个功能，各测一条并 case.submit（module 沿用同一名称）；全部测完后调 autoskill_task(operation="report.build") 出报告，确实不用测的在 payload.reason 里写明`;
  }
  if (open) {
    return '继续按上下文实测下一条功能并逐条 case.submit；全部测完后调 autoskill_task(operation="report.build",request_id="r1",payload={}) 交付 Excel/测试报告/Bug清单';
  }
  if (published > 0 && sum.gate !== 'PENDING_VERIFY') {
    return Number(st?.unpublished_cases ?? 0) > 0
      ? '报告已生成：照 [交付] 行的数字如实汇报，没通过回放的用例不要说成通过；未要求清理时禁止删除已测数据'
      : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
  }
  return '先用 inventory.scan 盘点并调 design.generate → design.review 完成设计，再按设计逐条操作并 case.submit；全部测完调 report.build 出三件套报告';
}

const PHASE_HINTS = Object.freeze({
  inventory: '当前处于盘点阶段：调 inventory.scan / inventory.next 登记功能清单后，调 design.generate 先设计后执行',
  design: '当前处于设计阶段：先调 design.generate / design.append 完善用例设计，再调 design.review 确认后执行',
  review: '当前处于设计评审阶段：调 design.review 锁定 design_version 与 design_hash 后再执行业务用例',
  regression: '当前处于回归阶段：调 regression.prepare 准备回归集，再按需 run.start 并调 report.build 交付',
});

function nextActionHint(st, sum, design, published, executed, writes, staged = 0) {
  if (st?.required_next) return st.required_next;
  if (writes > 0) {
    return design > 0
      ? '执行一条用例就保存一次：加完本条业务断言(["assert",...])后立即调 autoskill_task(operation="case.submit") 保存到用例库 示例：{"operation":"case.submit","request_id":"s1","payload":{"case_id":"TC-001","module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}'
      : '本条还没保存：加完本条业务断言(["assert",...])后调 autoskill_task(operation="case.submit") 保存，再测下一条 示例：{"operation":"case.submit","request_id":"s1","payload":{"module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}';
  }
  const phaseHint = PHASE_HINTS[st?.phase ?? sum?.phase];
  if (phaseHint) return phaseHint;
  if (st?.scope?.total > 0) return scopeHint(st.scope);
  if (design > 0) return planHint(sum, design, published, executed);
  return directHint(st, sum, published, staged);
}

/** Controls on the visited pages that no saved case has used yet, as the server lists them. */
function pageGapText(st, names = 8) {
  return (Array.isArray(st?.page_gaps) ? st.page_gaps : [])
    .map((row) => `${row.page} 还有 ${row.total} 项没测：${row.missing.slice(0, names).join('、')}${row.total > Math.min(names, row.missing.length) ? ' 等' : ''}`)
    .join('；');
}

/** One short line after a browser step; the full status and next-step text come with open, task results and the per-turn summary. */
function briefProgress(st, staged, published, writes) {
  const saved = '已保存 ' + (staged + published) + ' 条' + (staged > 0 && published > 0 ? '（' + staged + ' 条出报告时验证）' : '');
  const gaps = (Array.isArray(st?.crud_gaps) ? st.crud_gaps : []).map((row) => row.module + ' 未测 ' + row.missing.join('、')).join('；');
  let now = '';
  if (st?.assert_failed) now = '断言没通过：看页面实际显示后改对再断言；确认是产品缺陷才 case.submit 并加 bug 说明';
  else if (st?.required_next) now = '断言已通过，现在调 case.submit 保存本条';
  else if (st?.unsaved_after_pass) now = '上一条已断言通过还没保存：先 case.submit，再测下一个功能';
  else if (st?.path_hint) now = '已进入新页面：继续操作并断言业务结果，导航作为本条用例的前置步骤';
  else if (writes >= UNSAVED_REMINDER_STEPS) now = '本条已操作 ' + writes + ' 步还没保存：做完了就加 assert 再 case.submit；只是在摸索就 ["restart"] 重做本条';
  else if (writes > 0) now = '本条已操作 ' + writes + ' 步';
  else if (st?.scope?.remaining?.length) now = '清单 ' + st.scope.done + '/' + st.scope.total + '，现在测第 ' + st.scope.remaining[0].n + ' 条：' + String(st.scope.remaining[0].title).slice(0, 40);
  else if (gaps) now = gaps;
  else if (pageGapText({ page_gaps: (st?.page_gaps ?? []).slice(0, 1) }, 3)) now = pageGapText({ page_gaps: st.page_gaps.slice(0, 1) }, 3);
  else if (staged > 0 || Number(st?.report_due ?? 0) > 0) now = '全部测完后调 report.build 出报告';
  return '\n[进度] ' + saved + (now ? ' | ' + now : '') + (st?.browser_open === false ? ' | 浏览器已关闭' : '');
}

function formatStepStatusBar(value, extraStepStatus = null, brief = false) {
  if (!value || typeof value !== 'object') return '';
  const st = extraStepStatus ?? value._step_status ?? value.step_status ?? value.data?.step_status ?? null;
  const sum = st || value.data?.summary || value.summary || null;
  if (!sum || typeof sum !== 'object') return '';
  const proj = st?.project_id ?? value.identity?.project_id ?? value.data?.binding?.project_id ?? '未绑定';
  const phase = st?.phase ?? sum.phase ?? value.data?.phase ?? null;
  const design = Number(sum.design_cases ?? 0);
  const executed = Number(sum.executed_cases ?? sum.published_cases ?? 0);
  const published = Number(sum.published_cases ?? 0);
  const staged = Number(sum.staged_cases ?? 0);
  const writes = Number(sum.unverified_writes ?? value.draft_steps ?? 0);
  if (design === 0 && brief) return briefProgress(st, staged, published, writes);
  const browserOpen = st?.browser_open !== undefined ? (st.browser_open ? '开启' : '已关闭') : '就绪';
  const nextReq = nextActionHint(st, sum, design, published, executed, writes, staged);
  const progressCol = design > 0 ? `Excel计划:${design}条` : `暂存:${staged}条`;
  const phaseCol = phase ? ` | 阶段:${phase}` : '';
  return `\n[步骤状态] 项目:${proj}${phaseCol} | ${progressCol} | 用例库:${published}条 | 未入库写操作:${writes} | 浏览器:${browserOpen} | 下一步:${nextReq}`;
}

function firstRunFailureReason(runs) {
  if (!Array.isArray(runs)) return '';
  for (const run of runs) {
    const failedCases = Array.isArray(run?.failed_cases) ? run.failed_cases : [];
    for (const fc of failedCases) {
      const text = [fc?.status, fc?.reason || fc?.actual].filter(Boolean).join(': ');
      if (text) return text;
    }
    if (run?.reason) return `${run.status || 'Blocked'}: ${run.reason}`;
  }
  return '';
}

function firstUnpublishedReason(unpublished) {
  if (!unpublished || typeof unpublished !== 'object') return '';
  for (const [cid, info] of Object.entries(unpublished)) {
    const msg = typeof info === 'string' ? info : (info?.reason || info?.status || JSON.stringify(info));
    if (msg) return `${cid}: ${msg}`;
  }
  return '';
}

function unpublishedSubmitWarning(value) {
  const data = value?.data;
  if (value?.operation === 'report.build' && value?.request_state === 'completed' && data?.outcome?.message && data?.report_id) {
    return `\n[交付] ${data.outcome.message}`;
  }
  if (value?.operation !== 'case.submit' || value?.request_state !== 'completed') return '';
  // A save that was replayed on the spot says in one line how it came out and what to do next.
  if (data?.verdict?.message) return `\n[回放] ${data.verdict.message}`;
  if (!data || data.deferred_verify === true || data.reused_login === true) return '';
  if (!Array.isArray(data.published_ids) || data.published_ids.length > 0) return '';
  const detail = firstRunFailureReason(data.runs) || firstUnpublishedReason(data.unpublished)
    || '冷启回放未通过，请查看运行日志修复后重试';
  return `\n[未入库告警] 本次 case.submit 冷启验真未通过（published_ids 为空，用例库未新增）：${detail}`;
}

function gateStopNotice(value, extraStepStatus) {
  const st = extraStepStatus ?? value?._step_status ?? value?.step_status ?? value?.data?.step_status ?? value?.data?.summary ?? value?.summary ?? null;
  const writes = Number(st?.unverified_writes ?? value?.draft_steps ?? 0);
  const staged = Number(st?.staged_cases ?? 0);
  const due = Number(st?.report_due ?? 0);
  if (staged > 0 && writes === 0) {
    return `\n[未完成门禁] 已保存的 ${staged} 条还没验证和出报告，不要结束：继续实测，或调 autoskill_task(operation="report.build",request_id="r1",payload={}) 验证并生成三件套报告。`;
  }
  if (due > 0 && writes === 0) {
    return `\n[未完成门禁] 已保存的 ${due} 条还没出报告，不要结束：继续实测，或调 autoskill_task(operation="report.build",request_id="r1",payload={}) 生成三件套报告。`;
  }
  return '\n[未完成门禁] 本条操作还没保存，不要结束：加断言后调 autoskill_task(operation="case.submit") 保存当前用例。';
}

function renderWithGate(value, extraStepStatus = null, budgetOrLimit = MAX_TOOL_TEXT_CHARS, brief = false) {
  const isCoverage = Boolean(value && typeof value === 'object' && COVERAGE_OPERATION_SET.has(value.operation));
  const limit = typeof budgetOrLimit === 'number'
    ? budgetOrLimit
    : (isCoverage ? (budgetOrLimit?.summary ?? 1800) : (budgetOrLimit?.task ?? MAX_TOOL_TEXT_CHARS));
  const projected = isCoverage ? slimCoverageResult(value, budgetOrLimit) : slimPageView(value);
  const base = capToolText(typeof projected === 'string' ? projected : JSON.stringify(projected), limit);
  const statusBar = formatStepStatusBar(value, extraStepStatus, brief);
  const fix = value?.request_state === 'failed' && value?.error?.code === 'validation_error'
    ? fixExampleFor(value.operation)
    : null;
  const fixLine = fix ? '\n[最小合法示例] ' + fix + '（按报错修正后直接重试）' : '';
  const unpubLine = unpublishedSubmitWarning(value);
  const src = gateSource(value);
  // Browser steps of the direct flow carry the one-line progress only; the stop notice comes with task results.
  const direct = brief && statusBar.startsWith('\n[进度]');
  if (src?.can_stop === false && !direct) {
    return [{ type: 'text', text: base + fixLine + unpubLine + statusBar + gateStopNotice(value, extraStepStatus) }];
  }
  if (src?.gate === 'BLOCKED') {
    const stagedLeft = Number((extraStepStatus ?? src)?.staged_cases ?? 0);
    const deliver = stagedLeft > 0
      ? `先调 autoskill_task(operation="report.build") 交付已暂存的 ${stagedLeft} 条用例，再如实说明阻塞范围并停止，不要反复重试。`
      : '可如实说明阻塞范围并交付“未完成”，不要反复重试。';
    return [{ type: 'text', text: base + fixLine + unpubLine + statusBar + '\n[阻塞放行] 当前会话已记录真实阻塞，' + deliver }];
  }
  return [{ type: 'text', text: base + fixLine + unpubLine + statusBar }];
}

function stepFingerprint(args, value) {
  try {
    const aPart = args && typeof args === 'object' ? JSON.stringify(args.args ?? args.operation ?? args.resource ?? null) : '';
    const vRaw = JSON.stringify(value);
    const vPart = vRaw.length <= 16_384 ? vRaw : `${vRaw.length}:${vRaw.slice(0, 512)}:${vRaw.slice(-512)}`;
    return `${aPart}|${vPart}`;
  } catch {
    return '';
  }
}

function rememberStepStatus(args, rawRes, cleanRes, store) {
  const rawStep = rawRes?._step_status;
  if (!rawStep || typeof rawStep !== 'object') return;
  const cleanStep = canonical(rawStep);
  if (args && typeof args === 'object') store.byArgs.set(args, cleanStep);
  if (cleanRes && typeof cleanRes === 'object') store.byResult.set(cleanRes, cleanStep);
  const fp = stepFingerprint(args, cleanRes);
  if (fp) {
    if (store.byFingerprint.size >= 32 && !store.byFingerprint.has(fp)) {
      store.byFingerprint.delete(store.byFingerprint.keys().next().value);
    }
    store.byFingerprint.set(fp, cleanStep);
  }
}

function lookupStepStatus(args, value, store) {
  if (args && typeof args === 'object' && store.byArgs.has(args)) return store.byArgs.get(args);
  if (value && typeof value === 'object' && store.byResult.has(value)) return store.byResult.get(value);
  const fp = stepFingerprint(args, value);
  return fp && store.byFingerprint.has(fp) ? store.byFingerprint.get(fp) : null;
}

function createTaskOutput(store) {
  return {
    schema: { type: 'object', properties: { version: { type: 'integer' }, request_state: { type: 'string' },
      operation: { type: 'string' }, identity: { type: 'object' } }, required: ['version', 'request_state', 'operation', 'identity'], additionalProperties: true },
    render: (args, value) => renderWithGate(value, lookupStepStatus(args, value, store), store.budgets.get(args) ?? contextBudget()),
    presentationMeta: (_args, value) => ({ autoskill: { version: 1, ...value.identity, operation: value.operation,
      request_id: value.request_id, request_state: value.request_state } }),
  };
}

function createBrowserOutput(store) {
  return {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, data: {} }, required: ['ok'], additionalProperties: true },
    render: (args, value) => {
      const limit = (store.budgets.get(args) ?? contextBudget()).page;
      const view = Math.min(viewChars(value), limit);
      return renderWithGate({ ...value, view_chars: view }, lookupStepStatus(args, value, store), view + 900,
        Array.isArray(args?.args) && !['open', 'navigate', 'goto'].includes(args.args[0]));
    },
    presentationMeta: (args) => ({ autoskill: { version: 1, operation: 'browser.' + (args?.args?.[0] ?? 'raw') } }),
  };
}

function validate(args, field, values, keys) {
  object(args);
  if (!values.includes(args[field])) throw problem('validation_error', '请使用工具声明的' + field);
  if (Object.keys(args).some((key) => !keys.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
  if (args.binding_id !== undefined && typeof args.binding_id !== 'string') throw problem('validation_error', 'binding_id 需要是文字');
}

function presentation(args, result) {
  const meta = result?.meta?.autoskill;
  const operation = meta?.operation ?? args?.operation ?? args?.resource;
  if (typeof operation !== 'string') return undefined;
  const title = result ? (result.isError ? 'autoSkill 调用未完成：' : 'autoSkill 回执：') + operation : 'autoSkill：' + operation;
  return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput: { operation, binding_id: args.binding_id } }) };
}

function browserPresentation(args, result) {
  const op = 'browser.' + (args?.args?.[0] ?? 'raw');
  const title = result ? (result.isError ? 'autoSkill 浏览器未完成：' : 'autoSkill 浏览器：') + op : 'autoSkill：' + op;
  return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput: { args: args?.args, session: args?.session } }) };
}

function cancellationContent(exec, result, observed) {
  const code = result.error?.info?.code;
  if (code !== 'ABORTED' && code !== 'ABORTED_BEFORE_DISPATCH') return undefined;
  const requestId = exec.arguments?.request_id;
  return [...result.content, ...text({
    notice: code === 'ABORTED_BEFORE_DISPATCH' ? '本次工具未派发；业务状态未被改变为取消。'
      : '已停止本次宿主等待；这不代表业务已取消。已接受的运行仍由内核管理，不要换键重复提交。',
    request_id: requestId ?? null, observed_receipt: observed ?? null,
    recovery: requestId ? { tool: 'autoskill_read', resource: 'operation', query: { request_id: requestId } } : null,
  })];
}

export function toolDefinitions(service, ctx) {
  const observed = new WeakMap();
  const statusStore = {
    budgets: new WeakMap(),
    byArgs: new WeakMap(),
    byResult: new WeakMap(),
    byFingerprint: new Map(),
  };
  const output = createTaskOutput(statusStore);
  const browserOutput = createBrowserOutput(statusStore);
  return [{
    name: 'autoskill_read',
    description: '只读查询 context/run/report/operation；report 核验文件（delivery=initial 初版，默认终交三件套）供 present 交付。',
    parameters: { type: 'object', properties: { resource: { type: 'string', enum: READ_RESOURCES }, binding_id: { type: 'string' },
      query: { type: 'object', properties: { delivery: { type: 'string', enum: ['initial', 'final'] },
        task_id: { type: 'string', description: '原始任务编号，核对报告归属。' } }, additionalProperties: true } }, required: ['resource'], additionalProperties: false },
    output,
    async execute(args, exec) {
      validate(args, 'resource', READ_RESOURCES, ['resource', 'binding_id', 'query']);
      hostSessionId(exec.agent);
      statusStore.budgets.set(args, contextBudget(exec.agent, ctx));
      const rawRes = await service.read(exec.agent, args, exec.signal);
      const cleanRes = canonical(rawRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    isConcurrencySafe: (args) => args?.resource === 'context',
    presentCall: (args) => presentation(args),
    presentResult: (args, result) => presentation(args, result),
  }, {
    name: 'autoskill_task',
    description: '覆盖驱动任务操作（每次新调用用唯一 request_id，同参数超时重试沿用，改参数请换新键；project_id 默认省略，严禁传 dsh-* 会话 ID 或中文名）：先用 inventory.scan 盘点功能清单并用 inventory.next 取下一待测项（用户给了用例表或需求文档先调 scope.set）；正式执行前先调 design.generate → design.review 完成测试设计评审（遗漏场景用 design.append 追加）；登录成功后调 1 次 case.submit(as_login:true)，再按设计逐条在 autoskill_browser 操作并 ["assert",...] 后立即 case.submit（DSH 下禁传 actions/assertions；断言没通过且确认产品缺陷时加 bug）；用 coverage.status / coverage.gaps 核对覆盖缺口；回归前调 regression.prepare，全部测完调 report.build 生成 14 列 Excel、测试报告与 Bug 清单。',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: MODEL_TASK_OPERATIONS },
        binding_id: { type: 'string' },
        request_id: { type: 'string', description: '每次新调用换一个 request_id（如 s1、s2、s3 递增）；同参数超时重试沿用原值。' },
        payload: {
          type: 'object',
          properties: {
            module: { type: 'string' },
            title: { type: 'string' },
            steps: { type: 'array', items: { type: 'string' } },
            expected: { type: 'array', items: { type: 'string' } },
            as_login: { type: 'boolean' },
            bug: { type: 'string', description: '仅 case.submit：断言没通过且确认是产品缺陷时，写实际现象；页面正常时不要传。' },
            items: { type: 'array', items: { type: 'string' }, description: '仅 scope.set：要测的条目标题，一条一个。' },
            file: { type: 'string', description: '仅 scope.set：用户给的用例表（.xlsx）或需求文档（.docx/.md/.txt）的绝对路径。' },
            item: { type: 'integer', description: '仅 case.submit：本条对应清单里的第几条。' },
            reason: { type: 'string', description: '仅 report.build：页面确实没有某项增删改查功能或无法测试时，写明原因。' },
            project_id: { type: 'string', description: '通常省略以复用绑定项目；严禁传 dsh-* 会话 ID 或中文名。' },
            design_version: { type: ['integer', 'string'], description: '设计版本号（design.review / design.append / regression.prepare）。' },
            design_hash: { type: 'string', description: '设计摘要哈希，用于评审锁定与压缩恢复核对。' },
            feature_id: { type: 'string', description: '目标功能 ID（inventory.next / design.generate / design.append）。' },
            case_id: { type: 'string', description: '目标用例 ID。' },
            cases: { type: 'array', items: { type: 'object' }, description: '仅 design.append：追加的设计用例列表。' },
            freeze: { type: 'boolean', description: '仅 design.review：评审通过并冻结设计版本与 design_hash。' },
            approved: { type: 'boolean', description: '仅 design.review：是否评审通过（同 freeze）。' },
            feedback: { type: 'string', description: '仅 design.review：评审意见。' },
            limit: { type: 'integer' },
            cursor: { type: 'string' },
            request: { type: 'object' },
            run_id: { type: 'string' },
            report_id: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      required: ['operation', 'request_id'],
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      validate(args, 'operation', TASK_OPERATIONS, ['operation', 'binding_id', 'request_id', 'payload']);
      hostSessionId(exec.agent);
      statusStore.budgets.set(args, contextBudget(exec.agent, ctx));
      const rawRes = await service.task(exec.agent, args, exec.signal);
      const result = canonical(rawRes);
      rememberStepStatus(args, rawRes, result, statusStore);
      observed.set(exec, result);
      return result;
    },
    finalizeContent(exec, result) {
      const value = observed.get(exec);
      observed.delete(exec);
      return cancellationContent(exec, result, value);
    },
    presentCall: (args) => presentation(args),
    presentResult: (args, result) => presentation(args, result),
  }, {
    name: 'autoskill_browser',
    description: 'DSH 原生纯文本看页、登录与操作录制（首步 ["open","<目标或登录URL>"] 自动建/绑项目，紧接 ["snapshot"] 看整页文字和可点元素的 @eN）：click/fill 等动作的返回里 changes 是页面刚发生的变化（+ 新出现、- 消失，新行里的 @eN 可直接用），messages 是页面弹出的提示，changes 为“页面没有变化”说明这一步没生效；返回里有 dialog 说明浏览器确认框挡住了页面，先 ["dialog","accept"]（确定）或 ["dialog","dismiss"]（取消）再继续；点击/悬停优先 @eN，若 snapshot 中无 @eN 编号（如 StaticText "项目开发"、el-menu/ant-menu/自定义 div 菜单或标签）直接传 ["click","text=项目开发"] 或 ["click","css=选择器"] 一步真鼠标点击并录制（严禁用 eval 手写 .click() 或退回 CLI）；操作乱了想重做当前这条用例用 ["restart"]；启用 Jev 时连续点菜单/标签进页面可用 ["auto","进入商品列表"] 一次走完（照常录制，返回 auto.status 与 handoff，need_input/blocked/done 时交回你继续）；AI 每轮发送前 ["wait","ai","arm","回复CSS","本轮完成CSS"]，发送后 ["wait","ai","3600"] 再 ["assert","reply_contains","预期"]；支持 discover/hover/fill/press/wait/close、断言 ["assert","contains","@e8","预期"]、验证码 ["captcha","auto","@e14"]、跨源 ["auth-transfer","<URL>"]。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '一般省略（复用当前会话浏览器）；不要传宿主会话 ID。' },
        args: { type: 'array', items: { type: 'string' }, description: '命令数组：如 ["open","<URL>"]、["snapshot"]（整页；只看一块加 "-s","<CSS 选择器>"）、["discover"]；无 @eN 的菜单或文字直接 ["click","text=目标文字"] 或用 discover 的 click_target（禁 eval .click()、禁 evaluate 与截图）。' },
        stdin: { type: 'string', description: 'eval --stdin 的完整 JS 表达式。' },
        headed: { type: 'boolean', description: '首次启动显隐，日常省略。' },
        timeout: { type: 'number' },
        insecure_tls: { type: 'boolean', description: '忽略证书校验，同会话保持。' },
        project_id: { type: 'string', description: '通常省略以自动绑定；严禁传 dsh-* 会话 ID 或中文名。' },
      },
      required: ['args'],
      additionalProperties: false,
    },
    output: browserOutput,
    async execute(args, exec) {
      object(args);
      const allowed = ['session', 'args', 'stdin', 'headed', 'timeout', 'insecure_tls', 'project_id'];
      if (Object.keys(args).some((key) => !allowed.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
      if (!Array.isArray(args.args) || !args.args.length || !args.args.every((item) => typeof item === 'string')) {
        throw problem('validation_error', 'args 需要是非空字符串数组');
      }
      hostSessionId(exec.agent);
      statusStore.budgets.set(args, contextBudget(exec.agent, ctx));
      const rawRes = await service.browser(exec.agent, args, exec.signal);
      // DSH snapshotJsonValue enforces Reflect.ownKeys enumerable-only lossless JSON; never attach non-enumerable properties to cleanRes.
      const cleanRes = canonical(rawRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    presentCall: (args) => browserPresentation(args),
    presentResult: (args, result) => browserPresentation(args, result),
  }];
}

export function registerTools(ctx, service) {
  for (const definition of toolDefinitions(service, ctx)) ctx.effect(() => ctx.tools.register(definition), 'autoskill: ' + definition.name);
}
