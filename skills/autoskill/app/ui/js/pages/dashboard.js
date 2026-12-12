// Dashboard: every figure, chart and list is computed from the same scope.
import { Component, h } from '../../vendor/preact-10.29.1.js';
import { api, scope, scopeQuery, bounds, go, href,
  fmtNumber, fmtPercent, fmtTime, fmtUntil, fmtDuration, CATEGORY, ENGINE, TRIGGER, isDefaultScope } from '../core.js';
import { errorState } from '../ui.js';
import { trendChart, trendTable, legend, fillBuckets, splitBar } from '../charts.js';
import { activeState, stateResults } from '../status-view.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { state } from '../shell.js';

const DEFINITIONS = {
  rate: '最近一批运行通过的目标用例数 ÷ 该批目标用例数。',
  cases: '截至所选时间范围结束时仍然有效（未归档）的用例数。',
  passed: '全部步骤成功且所有适用断言通过的用例条次。没有断言时按步骤执行结果判断。',
  failed: '已开始执行后步骤、断言或结果校验失败的用例条次。',
  trend: '每个时间段内的用例执行条次，按结果堆叠。范围不超过一天时按小时，否则按天。',
};
const LIFECYCLE_PHASES = {
  discover: ['running', '探索盘点'],
  inventory: ['running', '功能清单'],
  design: ['running', '场景设计'],
  execute: ['running', '执行回归'],
  verify: ['blocked', '候选验真'],
  regress: ['running', '失败优先回归'],
  settled: ['pass', '已结案'],
  idle: ['idle', '待启动'],
};
const COMPACT_METRICS = [
  { key: 'feature_design', aliases: ['feature_design_coverage', 'feature_design', 'feature_coverage'], label: '功能设计' },
  { key: 'scenario_design', aliases: ['scenario_design_coverage', 'scenario_design', 'scenario_coverage'], label: '场景设计' },
  { key: 'boundary', aliases: ['boundary_coverage', 'boundary_value_coverage', 'boundary'], label: '边界值' },
  { key: 'equivalence', aliases: ['equivalence_coverage', 'equivalence_class_coverage', 'equivalence'], label: '等价类' },
  { key: 'execution', aliases: ['execution_coverage', 'execution'], label: '执行' },
  { key: 'assertion', aliases: ['assertion_coverage', 'assertion'], label: '断言' },
  { key: 'automation', aliases: ['automation_coverage', 'automation'], label: '自动化' },
  { key: 'requirement', aliases: ['requirement_coverage', 'requirement'], label: '需求' },
];
let showTable = false;
let currentOnly = false;

function normalizeRatio(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  return raw > 1 ? raw / 100 : raw;
}

function readCompactMetric(matrix, aliases) {
  const bag = matrix?.metrics || matrix?.coverage || matrix || {};
  for (const name of aliases) {
    const entry = bag[name];
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'number') return normalizeRatio(entry);
    if (typeof entry === 'object') {
      const rate = normalizeRatio(entry.ratio ?? entry.rate ?? entry.percent ?? entry.value);
      if (rate !== null) return rate;
      if (typeof entry.covered === 'number' && typeof entry.total === 'number' && entry.total > 0) {
        return entry.covered / entry.total;
      }
    }
  }
  return null;
}

function Empty({ glyph, title, actions }) {
  return h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: glyph })),
    h('h3', null, title), actions && h('div', { class: 'row wrap' }, actions));
}

function Definition({ text }) {
  return h('span', { class: 'def', tabIndex: 0, role: 'note', 'aria-label': '统计口径：' + text },
    h(Glyph, { name: 'info' }), h('span', { class: 'def-text' }, text));
}

function Kpi({ label, value, note, def, to, batch }) {
  return h('a', { class: 'kpi' + (batch ? ' hero' : ''), href: to },
    h('span', { class: 'kpi-label' }, label, h(Definition, { text: def })),
    h('span', { class: 'kpi-value' }, value),
    batch && h(NativeRegion, { tag: 'span', class: 'native-inline', version: JSON.stringify(batch), build: () => splitBar(batch) }),
    note && h('span', { class: 'kpi-note' }, note),
    h('span', { class: 'kpi-go' }, h(Glyph, { name: 'right' })));
}

export async function readView() {
  const selection = scope();
  const current = currentOnly;
  const query = scopeQuery();
  const data = await api('/dashboard' + scopeQuery({ current, limit: 6 }));
  const coverageProjectId = selection.projects[0] || state.projects[0]?.id || state.allProjects[0]?.id || '';
  let coverage = data.summary?.coverage_metrics || data.coverage || null;
  if (!coverage && coverageProjectId) {
    coverage = await api(`/projects/${encodeURIComponent(coverageProjectId)}/coverage/matrix`).catch(() => null);
  }
  return { ...data, selection, current, query, coverage, coverageProjectId };
}

export function View({ summary, failures, recent, selection, current, query, coverage, coverageProjectId }) {
  const { results, cases, runs } = summary;
  const center = (state.status?.role ?? document.documentElement.dataset.role) === 'center';
  const phase = summary.lifecycle_phase || summary.phase || coverage?.lifecycle_phase || null;
  if (isDefaultScope(selection) && !cases.total && !runs.total && !results.executions) {
    return [h(PageHead, { phase }), h('div', { class: 'card' }, h(Empty, {
      glyph: 'spark', title: '暂无测试记录',
    }))];
  }
  const hasRecent = recent.items.length > 0;
  return [
    h(PageHead, { phase }),
    summaryKpis(results, cases, runs.latest_batch, selection),
    h(CoverageSummaryCard, { coverage, projectId: coverageProjectId }),
    h('div', { class: 'dash-grid' + (center ? '' : ' full') },
      h(TrendCard, { trend: summary.trend, selection, hasRuns: results.executions > 0 }),
      center && h(TasksCard, { tasks: summary.tasks })),
    h('div', { class: 'dash-grid' + (hasRecent ? ' even' : ''), style: hasRecent ? undefined : 'grid-template-columns:minmax(0, 1fr)' },
      h(FailuresCard, { key: query, failures, current }), hasRecent && h(RecentCard, { recent })),
  ];
}

function CoverageSummaryCard({ coverage, projectId }) {
  const target = href('coverage', projectId ? { project: projectId } : {});
  const summary = coverage?.summary || coverage?.execution_summary || coverage || {};
  const blocked = summary.blocked ?? summary.blocked_count ?? 0;
  const unverified = summary.unverified ?? summary.unverified_count ?? 0;
  const unknownScope = summary.unknown_scope ?? summary.unknown_scope_count ?? 0;
  return h('section', { class: 'card', style: 'margin-top:16px', 'aria-label': '8 项覆盖率摘要' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow row wrap', style: 'gap:8px;align-items:center' },
        h('h2', null, '覆盖率矩阵摘要'),
        coverage && h('span', { class: 'status blocked' }, `受阻 ${fmtNumber(blocked)}`),
        coverage && h('span', { class: 'status idle' }, `待验真 ${fmtNumber(unverified)}`),
        coverage && h('span', { class: 'tag action' }, `未知范围 ${fmtNumber(unknownScope)}`)),
      h('a', { class: 'card-link', href: target }, '查看完整矩阵', h(Glyph, { name: 'right' }))),
    h('div', { class: 'card-body' },
      h('div', { class: 'stats', style: 'margin-top:0;gap:18px' },
        COMPACT_METRICS.map((item) => h('div', { key: item.key, class: 'stat' },
          h('span', { class: 'stat-value', style: 'font-size:var(--t-lg)' }, fmtPercent(readCompactMetric(coverage, item.aliases))),
          h('span', { class: 'stat-label' }, item.label))))));
}

class TrendCard extends Component {
  state = { table: showTable };

  choose(table) {
    showTable = table;
    this.setState({ table });
  }

  render({ trend, selection, hasRuns }, { table }) {
    const { start, end } = bounds(selection);
    const points = fillBuckets(trend.points, trend.unit, start, end);
    const open = (point) => {
      const day = point.bucket.slice(0, 10);
      go('runs', { view: 'results', range: 'custom', from: day, to: day });
    };
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', { class: 'grow row' }, '执行趋势', h(Definition, { text: DEFINITIONS.trend })),
        hasRuns && h(NativeRegion, { class: 'native-inline', build: legend }),
        hasRuns && h('div', { class: 'seg', role: 'group', 'aria-label': '趋势展示方式' },
          h('button', { 'aria-pressed': String(!table), onClick: () => this.choose(false) }, '图表'),
          h('button', { 'aria-pressed': String(table), onClick: () => this.choose(true) }, '表格'))),
      hasRuns
        ? h(NativeRegion, { class: 'card-body', version: JSON.stringify([points, trend.unit, table]),
          build: () => table ? trendTable(points, trend.unit) : trendChart(points, trend.unit, open) })
        : h(Empty, { glyph: 'runs', title: '暂无执行记录',
          actions: h('a', { class: 'btn primary', href: href('cases') }, h(Glyph, { name: 'play' }), '选择用例重新运行') }));
  }
}

function summaryKpis(r, c, batch, s) {
  return h('section', { class: 'kpis', 'aria-label': '汇总指标' },
    h(Kpi, { label: '最近一批通过率', value: fmtPercent(batch?.pass_rate), def: DEFINITIONS.rate,
      batch: batch || {}, to: href('runs') }),
    h(Kpi, { label: '用例总数', value: fmtNumber(c.total), def: DEFINITIONS.cases,
      note: [`页面 ${c.ui} · 接口 ${c.api}`, s.range !== 'all' && c.added ? ` · 新增 ${c.added}` : ''], to: href('cases') }),
    h(Kpi, { label: '通过', value: fmtNumber(r.passed), def: DEFINITIONS.passed,
      to: href('runs', { view: 'results', status: 'Pass' }) }),
    h(Kpi, { label: '失败', value: fmtNumber(r.failed), def: DEFINITIONS.failed,
      to: href('runs', { view: 'results', status: 'Fail' }) }));
}

function PageHead({ phase }) {
  const key = phase ? String(phase).toLowerCase() : '';
  const [cls, label] = LIFECYCLE_PHASES[key] || (phase ? ['idle', String(phase)] : [null, null]);
  return h('div', { class: 'page-head' },
    h('div', { class: 'page-heading' },
      h('h1', {}, '总览'),
      label && h('span', { class: 'status ' + cls, title: '当前测试生命周期阶段' }, h(Glyph, { name: 'spark' }), `阶段：${label}`)));
}

function TasksCard({ tasks }) {
  const body = tasks.total
    ? h('div', { class: 'list' }, tasks.tasks.map((task) => h('a', { key: task.id, class: 'list-row', href: href('schedules') },
      h('span', { class: 'grow' },
        h('div', { class: 'primary-text ellipsis' }, task.title),
        h('div', { class: 'secondary-text ellipsis' }, `${task.project_name} · ${task.enabled ? '下次 ' + fmtUntil(task.next_due) : '已暂停'}`)),
      h(NativeRegion, { class: 'stack', version: JSON.stringify([task.last_status, task.last_run_state]),
        build: () => [task.last_status && activeState({ state: task.last_run_state }), stateResults({ state: task.last_run_state })] }))))
    : h(Empty, { glyph: 'clock', title: '还没有定时任务',
      actions: h('a', { class: 'btn', href: href('schedules', { new: 1 }) }, h(Glyph, { name: 'plus' }), '新建定时任务') });
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', {}, '定时任务'),
        tasks.total > 0 && h('p', { class: 'sub' }, `启用 ${tasks.enabled} · 暂停 ${tasks.paused}`)),
      tasks.total > 0 && h('a', { class: 'card-link', href: href('schedules') }, '全部', h(Glyph, { name: 'right' }))),
    body);
}

function failuresBody(failures, current) {
  return [failures.items.length
    ? h('div', { class: 'list' }, failures.items.map((item) => h('a', { key: item.run_id + '/' + item.case_id, class: 'list-row', href: href('runs/' + item.run_id, { case: item.case_id }) },
      h(NativeRegion, { class: 'stack', style: 'gap:4px', version: JSON.stringify(item.state), build: () => stateResults(item) }),
      h('span', { class: 'grow' },
        h('div', { class: 'primary-text ellipsis' }, item.case_title),
        h('div', { class: 'secondary-text ellipsis' }, `${item.project_name} · ${CATEGORY[item.category] || '未分类'} · ${item.reason || item.actual}`)),
      h('span', { class: 'secondary-text num' }, fmtTime(item.started_at)))))
    : h(Empty, { glyph: 'check', title: current ? '没有仍在失败的用例' : '没有失败' }),
  failures.total > failures.items.length && h('div', { class: 'card-body', style: 'padding-top:8px' },
    h('a', { class: 'card-link', href: href('runs', { view: 'results', status: 'Fail' }) }, '查看全部', h(Glyph, { name: 'right' })))];
}

class FailuresCard extends Component {
  state = { active: currentOnly, busy: false, override: null, error: null };
  request = 0;

  componentWillUnmount() { this.request += 1; }

  async choose(active) {
    currentOnly = active;
    const source = this.props.failures;
    const mine = ++this.request;
    this.setState({ active, busy: true, error: null });
    try {
      const data = await api('/dashboard' + scopeQuery({ current: active, limit: 6 }));
      if (mine === this.request) this.setState({ override: { data: data.failures, source } });
    } catch (error) {
      if (mine === this.request) this.setState({ error });
    } finally {
      if (mine === this.request) this.setState({ busy: false });
    }
  }

  render({ failures, current }, { active, busy, override, error }) {
    const data = override && (current !== active || failures === override.source) ? override.data : failures;
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', { class: 'grow' }, '失败用例'),
        h('div', { class: 'seg', role: 'group', 'aria-label': '失败列表范围' },
          h('button', { 'aria-pressed': String(!active), onClick: () => this.choose(false) }, '全部'),
          h('button', { 'aria-pressed': String(active), onClick: () => this.choose(true) }, '当前仍失败'))),
      h('div', { 'data-dashboard-failures': '', 'aria-busy': busy ? 'true' : undefined },
        error ? h(NativeRegion, { version: error, build: () => errorState(error, () => this.choose(active)) })
          : failuresBody(data, active)));
  }
}

function RecentCard({ recent }) {
  const body = h('div', { class: 'list' }, recent.items.map((run) => h('a', { key: run.id, class: 'list-row', href: href('runs/' + run.id) },
      h(NativeRegion, { class: 'stack', style: 'gap:4px', version: JSON.stringify([run.state, run.delete_requested]),
        build: () => [activeState(run), stateResults(run)] }),
      h('span', { class: 'grow' },
        h('div', { class: 'primary-text ellipsis' }, run.project_name),
        h('div', { class: 'secondary-text ellipsis' }, ['Queued', 'Running'].includes(run.status)
          ? `${run.done}/${run.total} · ${run.current || '准备中'}`
          : `${run.passed}/${run.total} 通过 · ${TRIGGER[run.trigger] || run.trigger} · ${ENGINE[run.engine] || run.engine || '未记录'}${run.finished_at && run.started_at ? ' · ' + fmtDuration(new Date(run.finished_at) - new Date(run.started_at)) : ''}`)),
      h('span', { class: 'secondary-text num' }, fmtTime(run.created_at)))));
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('h2', { class: 'grow' }, '最近执行'),
      recent.total > 0 && h('a', { class: 'card-link', href: href('runs') }, '全部', h(Glyph, { name: 'right' }))),
    body);
}
