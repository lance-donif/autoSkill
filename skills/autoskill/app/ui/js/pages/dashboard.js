// Dashboard: DSH native minimalist workbench card with authentic 8-dimension coverage and zero fabricated 100%.
import { h } from '../../vendor/preact-10.29.1.js';
import { api, attempt, fmtNumber, fmtPercent, fmtTime, go, href, scope, scopeQuery, toast } from '../core.js';
import { replayOptions } from '../preferences.js';
import { projectIndex, state } from '../shell.js';
import { stateResults } from '../status-view.js';
import { startRun } from '../ui.js';
import { Glyph, NativeRegion } from '../ui-components.js';

const MODE_LABELS = {
  selected: '完整测试',
  full: '完整测试',
  ui: '页面测试',
  api: '接口测试',
  mixed: '混合流程测试',
};

const LIFECYCLE_LABELS = {
  initialized: ['idle', '待启动'],
  discovering: ['running', '探索盘点'],
  discover: ['running', '探索盘点'],
  inventory: ['running', '功能清单'],
  designing: ['running', '场景设计'],
  design: ['running', '场景设计'],
  ready: ['pass', '设计就绪'],
  executing: ['running', '执行验证'],
  execute: ['running', '执行回归'],
  verifying: ['blocked', '候选验真'],
  verify: ['blocked', '候选验真'],
  regress: ['running', '增量回归'],
  completed: ['pass', '已完成'],
  settled: ['pass', '已结案'],
  idle: ['idle', '待启动'],
};

export const EIGHT_METRICS = [
  { key: 'feature_design_coverage', aliases: ['feature_design_coverage'], label: '功能设计' },
  { key: 'scenario_design_coverage', aliases: ['scenario_design_coverage'], label: '场景设计' },
  { key: 'equivalence_coverage', aliases: ['equivalence_coverage'], label: '等价类' },
  { key: 'boundary_coverage', aliases: ['boundary_coverage'], label: '边界值' },
  { key: 'execution_coverage', aliases: ['execution_coverage'], label: '执行' },
  { key: 'assertion_coverage', aliases: ['assertion_coverage'], label: '断言' },
  { key: 'automated_replay_coverage', aliases: ['automated_replay_coverage', 'replay_coverage', 'automation_coverage'], label: '自动化回放' },
  { key: 'requirement_coverage', aliases: ['requirement_coverage'], label: '需求' },
];

const UNKNOWN_METRIC = Object.freeze({ rate: null, numerator: 0, denominator: 0, unknown: true });

function parseStructuredMetricObject(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const denom = typeof detail.denominator === 'number' ? detail.denominator : 0;
  const num = typeof detail.numerator === 'number' ? detail.numerator : 0;
  if (detail.unknown || denom <= 0 || typeof detail.rate !== 'number') {
    return UNKNOWN_METRIC;
  }
  return { rate: detail.rate, numerator: num, denominator: denom, unknown: false };
}

function parseRawMetricNumber(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  const ratio = raw > 1 ? raw / 100 : raw;
  return { rate: ratio, numerator: null, denominator: null, unknown: false };
}

export function readMetricDetail(coverage, aliases) {
  const detailsBag = coverage?.metric_details || coverage?.summary?.metric_details || {};
  const metricsBag = coverage?.metrics || coverage?.summary?.metrics || {};
  for (const name of aliases) {
    const parsed = parseStructuredMetricObject(detailsBag[name]) || parseRawMetricNumber(metricsBag[name]);
    if (parsed) return parsed;
  }
  return UNKNOWN_METRIC;
}

export function formatMetricDisplay(metric) {
  if (!metric || metric.unknown || metric.rate === null) return '未知';
  return fmtPercent(metric.rate);
}

function pickActiveProject(selection, projects) {
  if (selection.projects.length > 0) {
    const found = projects.find((item) => item.id === selection.projects[0]);
    if (found) return found;
  }
  return projects.find((item) => (item.cases?.total ?? 0) > 0) || projects[0] || null;
}

export async function readView() {
  const selection = scope();
  const [data, allProjects] = await Promise.all([
    api(`/dashboard${scopeQuery({ limit: 5 })}`),
    projectIndex().catch(() => state.allProjects || []),
  ]);
  const validProjects = Array.isArray(allProjects) ? allProjects.filter((p) => !p.broken) : [];
  const project = pickActiveProject(selection, validProjects);
  let coverage = data.summary?.coverage_metrics || data.coverage || null;
  if (!coverage && project?.id) {
    coverage = await api(`/projects/${encodeURIComponent(project.id)}/coverage/matrix?summary_only=1`).catch(() => null);
  }
  return { ...data, selection, project, projects: validProjects, coverage };
}

function deriveOverviewFacts(summary, project, coverage) {
  const featDetail = readMetricDetail(coverage, ['feature_design_coverage']);
  const execDetail = readMetricDetail(coverage, ['execution_coverage']);
  const covSummary = coverage?.summary || {};
  const results = summary?.results || {};
  const casesTotal = covSummary.cases_total ?? project?.cases?.total ?? summary?.cases?.total ?? 0;

  const featTotal = featDetail.unknown ? 0 : featDetail.denominator;
  const featCovered = featDetail.unknown ? 0 : featDetail.numerator;
  const execTotal = execDetail.unknown ? casesTotal : execDetail.denominator;
  const execCovered = execDetail.unknown ? (covSummary.executed_count ?? 0) : execDetail.numerator;

  const passed = covSummary.passed_count ?? coverage?.pass_rate?.passed ?? results.passed ?? 0;
  const failed = covSummary.failed_count ?? coverage?.pass_rate?.failed ?? results.failed ?? 0;
  const blocked = coverage?.blocked?.count ?? covSummary.blocked_count ?? results.blocked ?? 0;
  const unverified = coverage?.unverified?.count ?? covSummary.unverified_count ?? 0;
  const excluded = coverage?.excluded?.count ?? covSummary.excluded_count ?? 0;
  const evidenceComplete = covSummary.evidence_complete_count ?? 0;

  const denomSum = featTotal + execTotal;
  const numSum = featCovered + execCovered;
  const progressRatio = denomSum > 0 ? Math.min(1, Math.max(0, numSum / denomSum)) : null;

  return {
    featCovered,
    featTotal,
    execCovered,
    execTotal,
    casesTotal,
    passed,
    failed,
    blocked,
    unverified,
    excluded,
    evidenceComplete,
    progressRatio,
  };
}

function derivePendingTodos(coverage, facts) {
  const byCat = coverage?.gaps?.by_category || {};
  const uncoveredFeatures = byCat.uncovered_features?.length || Math.max(0, facts.featTotal - facts.featCovered);
  const unexecuted = byCat.unexecuted_cases?.length
    || Math.max(0, facts.execTotal - facts.execCovered - facts.blocked - facts.unverified);
  const entries = [
    [uncoveredFeatures, 'fail', `${uncoveredFeatures} 个功能未验证`],
    [byCat.missing_boundaries?.length ?? 0, 'fail', `${byCat.missing_boundaries?.length ?? 0} 个边界场景缺失`],
    [byCat.missing_equivalence?.length ?? 0, 'blocked', `${byCat.missing_equivalence?.length ?? 0} 个等价类场景缺失`],
    [facts.unverified, 'blocked', `${facts.unverified} 条用例缺少独立断言或版本证据`],
    [unexecuted, 'idle', `${unexecuted} 条用例待执行`],
    [facts.blocked, 'blocked', `${facts.blocked} 条用例执行受阻`],
    [byCat.unknown_constraints?.length ?? (coverage?.unknown_scope?.count ?? 0), 'idle', `${byCat.unknown_constraints?.length ?? (coverage?.unknown_scope?.count ?? 0)} 项未知约束待确认`],
  ];
  return entries.filter(([count]) => count > 0).map(([, tone, text]) => ({ tone, text }));
}

async function handleExportReport(project, button) {
  if (!project?.id) {
    toast('暂无可导出的项目', { bad: true });
    return;
  }
  const encoded = encodeURIComponent(project.id);
  const res = await attempt(
    () => api(`/projects/${encoded}/report`, { method: 'POST', body: { verify: false } }),
    button,
  );
  const downloadUrl = res?.report?.download_url
    ? `/api${res.report.download_url}`
    : `/api/projects/${encoded}/report`;
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
  toast('正式测试报告已导出');
}

function handleContinueTesting(project, casesTotal, button) {
  if (!project?.id) {
    go('cases');
    return;
  }
  if (casesTotal > 0) {
    void startRun([{ project_id: project.id, name: project.name }], button);
    return;
  }
  go('inventory', { project: project.id });
}

function PhaseBadge({ phase }) {
  if (!phase) return null;
  const key = String(phase).toLowerCase();
  const [cls, label] = LIFECYCLE_LABELS[key] || ['idle', String(phase)];
  return h('span', { class: `status ${cls}` }, h(Glyph, { name: 'spark' }), label);
}

function PendingSection({ todos, hasScope }) {
  const emptyText = hasScope
    ? '当前范围内全部必测项均已具备独立证据。'
    : '尚未建立功能清单或用例，点击「继续测试」开始盘点。';
  return h('div', { class: 'stack', style: 'gap:8px;padding-top:12px;border-top:1px solid var(--line)', 'data-dashboard-pending': '' },
    h('div', { class: 'sub', style: 'font-weight:600;color:var(--ink-2)' }, '待处理'),
    todos.length > 0
      ? h('div', { class: 'row wrap', style: 'gap:8px' },
        todos.map((item) => h('span', { key: item.text, class: `status ${item.tone}` },
          h(Glyph, { name: item.tone === 'fail' ? 'warn' : 'info' }), item.text)))
      : h('p', { class: 'sub', style: 'margin:0' }, emptyText));
}

function PrimaryWorkbenchCard({ project, coverage, summary }) {
  const modeKey = replayOptions()?.mode || 'selected';
  const modeLabel = MODE_LABELS[modeKey] || '完整测试';
  const phase = summary?.lifecycle_phase || coverage?.lifecycle_phase || null;
  const facts = deriveOverviewFacts(summary, project, coverage);
  const todos = derivePendingTodos(coverage, facts);
  const pctText = facts.progressRatio === null ? '未知' : fmtPercent(facts.progressRatio);
  const barWidth = facts.progressRatio === null ? 0 : Math.round(facts.progressRatio * 100);
  const featText = facts.featTotal > 0 ? `${fmtNumber(facts.featCovered)} / ${fmtNumber(facts.featTotal)}` : '0 / 未知';
  const execText = `${fmtNumber(facts.execCovered)} / ${fmtNumber(facts.execTotal)}`;
  const covHref = href('coverage', project?.id ? { project: project.id } : {});

  return h('section', { class: 'card', 'aria-label': '项目测试概览', 'data-dashboard-overview': '' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow row wrap', style: 'gap:8px;align-items:center' },
        h('h1', { style: 'font-size:var(--t-xl);margin:0' }, project?.name || '全部项目'),
        h('span', { class: 'tag accent' }, `测试模式：${modeLabel}`),
        h(PhaseBadge, { phase }),
        facts.unverified > 0 && h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), `未验证 ${fmtNumber(facts.unverified)}`),
        facts.excluded > 0 && h('span', { class: 'tag' }, `排除 ${fmtNumber(facts.excluded)}`)),
      h('span', { class: 'mono', style: 'font-weight:700;font-size:var(--t-lg)', 'data-dashboard-progress-pct': '' },
        `总进度 ${pctText}`)),
    h('div', { class: 'card-body stack', style: 'gap:16px' },
      h('div', { class: 'progress', role: 'progressbar', 'aria-label': '总体测试进度',
        'aria-valuenow': facts.progressRatio === null ? undefined : barWidth, 'aria-valuemin': 0, 'aria-valuemax': 100 },
      h('i', { style: `width:${barWidth}%` })),
      h('div', { class: 'stats', style: 'margin-top:0;gap:24px' },
        h('div', { class: 'stat' },
          h('span', { class: 'stat-value' }, featText),
          h('span', { class: 'stat-label' }, '功能覆盖')),
        h('div', { class: 'stat' },
          h('span', { class: 'stat-value' }, execText),
          h('span', { class: 'stat-label' }, '用例执行')),
        h('div', { class: 'stat pass' },
          h('span', { class: 'stat-value' }, fmtNumber(facts.passed)),
          h('span', { class: 'stat-label' }, '通过')),
        h('div', { class: 'stat fail' },
          h('span', { class: 'stat-value' }, fmtNumber(facts.failed)),
          h('span', { class: 'stat-label' }, '失败')),
        h('div', { class: 'stat blocked' },
          h('span', { class: 'stat-value' }, fmtNumber(facts.blocked)),
          h('span', { class: 'stat-label' }, '受阻'))),
      h(PendingSection, { todos, hasScope: facts.featTotal > 0 || facts.execTotal > 0 }),
      h('div', { class: 'row wrap', style: 'gap:10px;padding-top:4px', 'data-dashboard-actions': '' },
        h('button', {
          class: 'btn primary',
          type: 'button',
          onClick: (event) => handleContinueTesting(project, facts.casesTotal, event.currentTarget),
        }, h(Glyph, { name: 'play' }), '继续测试'),
        h('a', { class: 'btn', href: covHref }, h(Glyph, { name: 'spark' }), '查看覆盖'),
        h('button', {
          class: 'btn',
          type: 'button',
          disabled: !project?.id,
          onClick: (event) => { void handleExportReport(project, event.currentTarget); },
        }, h(Glyph, { name: 'table' }), '导出报告'))));
}

function EightMetricsCard({ coverage, project }) {
  const target = href('coverage', project?.id ? { project: project.id } : {});
  const covSummary = coverage?.summary || {};
  const unknownCount = coverage?.unknown_scope?.count ?? covSummary.unknown_scope_count ?? 0;
  const completeCount = covSummary.evidence_complete_count ?? 0;
  const totalCases = covSummary.cases_total ?? 0;

  return h('section', { class: 'card', 'aria-label': '八维覆盖率明细' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow row wrap', style: 'gap:8px;align-items:center' },
        h('h2', null, '八维覆盖率'),
        h('span', { class: 'tag' }, `证据完整 ${fmtNumber(completeCount)} / ${fmtNumber(totalCases)}`),
        unknownCount > 0 && h('span', { class: 'tag action' }, `未知范围 ${fmtNumber(unknownCount)}`)),
      h('a', { class: 'card-link', href: target }, '覆盖矩阵详情', h(Glyph, { name: 'right' }))),
    h('div', { class: 'card-body' },
      h('div', { class: 'stats', style: 'margin-top:0;gap:20px' },
        EIGHT_METRICS.map((spec) => {
          const metric = readMetricDetail(coverage, spec.aliases);
          return h('div', { key: spec.key, class: 'stat' },
            h('span', { class: 'stat-value', style: 'font-size:var(--t-lg)' }, formatMetricDisplay(metric)),
            h('span', { class: 'stat-label' }, spec.label));
        }))));
}

function RecentFailuresCard({ failures }) {
  if (!failures?.items?.length) return null;
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('h2', { class: 'grow' }, '待修复失败'),
      h('a', { class: 'card-link', href: href('runs', { view: 'results', status: 'Fail' }) }, '全部', h(Glyph, { name: 'right' }))),
    h('div', { class: 'list' }, failures.items.slice(0, 4).map((item) =>
      h('a', { key: `${item.run_id}/${item.case_id}`, class: 'list-row', href: href(`runs/${item.run_id}`, { case: item.case_id }) },
        h(NativeRegion, { class: 'stack', style: 'gap:4px', version: JSON.stringify(item.state), build: () => stateResults(item) }),
        h('span', { class: 'grow' },
          h('div', { class: 'primary-text ellipsis' }, item.case_title),
          h('div', { class: 'secondary-text ellipsis' }, `${item.project_name} · ${item.reason || item.actual || '断言未通过'}`)),
        h('span', { class: 'secondary-text num' }, fmtTime(item.started_at))))));
}

export function View({ summary, failures, project, coverage }) {
  return [
    h(PrimaryWorkbenchCard, { project, coverage, summary }),
    h(EightMetricsCard, { coverage, project }),
    h(RecentFailuresCard, { failures }),
  ];
}
