// Coverage Matrix: 8 authentic coverage dimensions, structured evidence completeness table, independent status tags, and gaps.
import { Component, h } from '../../vendor/preact-10.29.1.js';
import { api, attempt, fmtNumber, fmtPercent, go, href, route, scope } from '../core.js';
import { projectIndex } from '../shell.js';
import { Glyph } from '../ui-components.js';
import { readMetricDetail } from '../coverage-metrics.js';

import { downloadCases } from './report-controls.js';

const COVERAGE_METRICS = [
  { key: 'feature_design_coverage', aliases: ['feature_design_coverage'], label: '功能设计覆盖率', def: '已设计场景的功能点数 ÷ 范围内功能点总数。' },
  { key: 'scenario_design_coverage', aliases: ['scenario_design_coverage'], label: '场景设计覆盖率', def: '已设计必测场景数 ÷ 范围内必测场景总数。' },
  { key: 'equivalence_coverage', aliases: ['equivalence_coverage'], label: '等价类覆盖率', def: '已独立断言验证的等价类分区数 ÷ 范围内等价类总数。' },
  { key: 'boundary_coverage', aliases: ['boundary_coverage'], label: '边界值覆盖率', def: '已独立断言验证的边界值点数 ÷ 范围内必测边界总数。' },
  { key: 'execution_coverage', aliases: ['execution_coverage'], label: '执行覆盖率', def: '已执行用例数（含失败） ÷ 范围内计划用例总数。' },
  { key: 'assertion_coverage', aliases: ['assertion_coverage'], label: '断言覆盖率', def: '独立断言执行并通过核验的用例数 ÷ 范围内计划用例总数。' },
  { key: 'automated_replay_coverage', aliases: ['automated_replay_coverage', 'replay_coverage', 'automation_coverage'], label: '自动化回放覆盖率', def: '通过独立冷启动无模型回放的用例数 ÷ 可自动回放用例总数。' },
  { key: 'requirement_coverage', aliases: ['requirement_coverage'], label: '需求覆盖率', def: '具备完整独立验证证据的需求数 ÷ 范围内需求总数。' },
];

const PRIORITY_RANK = { P0: 0, critical: 0, high: 1, P1: 1, medium: 2, P2: 2, low: 3, P3: 3 };
const EXECUTION_LABELS = {
  pass: ['pass', '通过', 'check'],
  passed: ['pass', '通过', 'check'],
  verified: ['pass', '已验证', 'check'],
  fail: ['fail', '失败', 'x'],
  failed: ['fail', '失败', 'x'],
  blocked: ['blocked', '受阻', 'blocked'],
  unverified: ['idle', '未验证', 'info'],
  missing_evidence: ['idle', '缺步骤证据', 'warn'],
  corrupted_evidence: ['fail', '证据异常', 'x'],
  stale: ['blocked', '证据过期', 'warn'],
  stale_evidence: ['blocked', '证据过期', 'warn'],
  not_run: ['idle', '未执行', 'info'],
  unrun: ['idle', '未执行', 'info'],
  not_replayed: ['idle', '未冷启回放', 'info'],
  not_automatable: ['idle', '人工用例', 'info'],
  undesigned: ['idle', '未设计', 'info'],
  pending: ['idle', '待执行', 'info'],
};

function normalizeRatio(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  return raw > 1 ? raw / 100 : raw;
}

export function readMetric(source, spec) {
  const detail = readMetricDetail(source, spec.aliases);
  if (detail.unknown || detail.rate === null) {
    return { ratio: null, covered: null, total: null, unknown: true };
  }
  return {
    ratio: normalizeRatio(detail.rate),
    covered: detail.numerator,
    total: detail.denominator,
    unknown: false,
  };
}

function readSummaryBadges(matrix) {
  const summary = matrix?.summary || {};
  const prObj = matrix?.pass_rate;
  const rawPassRate = typeof prObj === 'object' && prObj !== null ? prObj.rate : (summary.pass_rate ?? prObj);
  return {
    passRate: normalizeRatio(rawPassRate),
    designedCount: summary.designed_count ?? summary.cases_designed ?? summary.cases_total ?? 0,
    executedCount: summary.executed_count ?? summary.cases_executed ?? 0,
    passedCount: summary.passed_count ?? summary.cases_passed ?? 0,
    blocked: matrix?.blocked?.count ?? summary.blocked_count ?? 0,
    unverified: matrix?.unverified?.count ?? summary.unverified_count ?? 0,
    unknownScope: matrix?.unknown_scope?.count ?? summary.unknown_scope_count ?? 0,
    excluded: matrix?.excluded?.count ?? summary.excluded_count ?? 0,
    evidenceComplete: summary.evidence_complete_count ?? 0,
    missingStepEvidence: matrix?.missing_step_evidence_count ?? summary.missing_step_evidence_count ?? 0,
    corruptedEvidence: matrix?.corrupted_evidence_count ?? summary.corrupted_evidence_count ?? 0,
    casesTotal: summary.cases_total ?? 0,
  };
}

function normalizeSingleTraceRow(row, index) {
  const assertionRaw = row.assertion || (row.assertion_verified ? 'passed' : 'unverified');
  return {
    key: [row.feature_id, row.scenario_id, row.case_id, index].filter(Boolean).join('/'),
    feature_id: row.feature_id || row.feature || '—',
    feature_name: row.feature_name || '',
    scenario_id: row.scenario_id || row.scenario || '—',
    scenario_name: row.scenario_name || '',
    method: row.method || row.technique || row.design_method || '—',
    case_id: row.case_id || row.case || '',
    execution: String(row.verdict || row.execution || row.execution_status || row.status || 'not_run').toLowerCase(),
    assertion: String(row.step_evidence_status || assertionRaw).toLowerCase(),
    replay: String(row.replay || row.replay_status || 'not_replayed').toLowerCase(),
    evidence_complete: Boolean(row.evidence_complete),
    out_of_scope: Boolean(row.out_of_scope),
    run_id: row.matched_run_id || row.run_id || '',
  };
}

function normalizeRows(matrix) {
  const list = matrix?.items || matrix?.rows || matrix?.matrix || matrix?.traceability || [];
  return Array.isArray(list) ? list.map(normalizeSingleTraceRow) : [];
}

function normalizeEvidenceList(matrix) {
  const list = matrix?.summary?.cases_evidence || matrix?.evidence?.structured || [];
  return Array.isArray(list) ? list : [];
}

function extractRawGapsArray(gapsData, matrix) {
  if (Array.isArray(gapsData?.gaps?.items)) return gapsData.gaps.items;
  if (Array.isArray(gapsData?.items)) return gapsData.items;
  if (Array.isArray(gapsData?.gaps)) return gapsData.gaps;
  return Array.isArray(matrix?.gaps?.items) ? matrix.gaps.items : [];
}

function normalizeGaps(gapsData, matrix) {
  const raw = extractRawGapsArray(gapsData, matrix);
  return raw.map((item, index) => ({
    key: item.id || `${item.feature_id || 'gap'}-${item.scenario_id || index}-${index}`,
    priority: String(item.priority || item.severity || 'P2'),
    category: item.category || item.gap_type || '覆盖缺口',
    feature_id: item.feature_id || '',
    scenario_id: item.scenario_id || '',
    title: item.label || item.title || item.summary || '未覆盖项',
    recommendation: item.reason || item.recommendation || item.detail || '',
  })).toSorted((a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9));
}

async function fetchOptional(path) {
  try {
    return await api(path);
  } catch (error) {
    if (error.status === 404 || error.status === 405) return null;
    throw error;
  }
}

export async function readView({ isCurrent }) {
  const { params } = route();
  const all = await projectIndex().catch(() => []);
  const projects = Array.isArray(all) ? all.filter((item) => !item.broken) : [];
  if (!isCurrent()) return null;
  const preferred = params.get('project') || scope().projects[0];
  const project = projects.find((item) => item.id === preferred) ?? projects[0] ?? null;
  if (!project) return { projects, project: null, matrix: null, gaps: null };
  const encoded = encodeURIComponent(project.id);
  const [matrix, gaps] = await Promise.all([
    fetchOptional(`/projects/${encoded}/coverage/matrix`),
    fetchOptional(`/projects/${encoded}/coverage/gaps`),
  ]);
  if (!isCurrent()) return null;
  return { projects, project, matrix, gaps };
}

function StatusTag({ value }) {
  const [cls, label, glyph] = EXECUTION_LABELS[value] || ['idle', value || '—', 'info'];
  return h('span', { class: `status ${cls}` }, h(Glyph, { name: glyph }), label);
}

function CoverageMetricCard({ spec, metric }) {
  const zeroDenom = metric.total === 0;
  const isUnknown = metric.unknown || metric.ratio === null;
  const hasCounts = metric.covered !== null && metric.total !== null;
  const valueText = zeroDenom ? '不适用' : (isUnknown ? '未知' : fmtPercent(metric.ratio));
  const note = zeroDenom
    ? '分母为 0（不适用，不计 0%）'
    : (isUnknown
      ? '分母未知或暂无样本（不计满分）'
      : (hasCounts ? `${fmtNumber(metric.covered)} / ${fmtNumber(metric.total)}` : '实测覆盖'));
  return h('div', { class: 'kpi' },
    h('span', { class: 'kpi-label' }, spec.label,
      h('span', { class: 'def', tabIndex: 0, role: 'note', 'aria-label': `统计口径：${spec.def}` },
        h(Glyph, { name: 'info' }), h('span', { class: 'def-text' }, spec.def))),
    h('span', { class: 'kpi-value' }, valueText),
    h('span', { class: 'kpi-note' }, note));
}

function OutcomeBadges({ badges }) {
  const noCases = badges.casesTotal === 0 && badges.passRate === null;
  const passText = noCases ? '不适用' : (badges.passRate === null ? '未知' : fmtPercent(badges.passRate));
  const passCls = (noCases || badges.passRate === null) ? 'idle' : (badges.passRate >= 0.9 ? 'pass' : 'fail');
  return h('div', { class: 'row wrap', style: 'gap:8px;margin-top:12px', 'aria-label': '结果与范围独立统计' },
    h('span', { class: 'tag' }, `设计 ${fmtNumber(badges.designedCount)}`),
    h('span', { class: 'tag' }, `执行 ${fmtNumber(badges.executedCount)}`),
    h('span', { class: 'status pass' }, h(Glyph, { name: 'check' }), `通过 ${fmtNumber(badges.passedCount)}`),
    h('span', { class: `status ${passCls}` }, h(Glyph, { name: passCls === 'pass' ? 'check' : 'info' }), `通过率 ${passText}`),
    h('span', { class: 'status blocked' }, h(Glyph, { name: 'blocked' }), `阻塞 ${fmtNumber(badges.blocked)}`),
    h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), `待核实 ${fmtNumber(badges.unverified)}`),
    h('span', { class: 'tag action' }, `未知范围 ${fmtNumber(badges.unknownScope)}`),
    h('span', { class: 'tag' }, `排除项 ${fmtNumber(badges.excluded)}`),
    h('span', { class: 'tag accent' }, `证据完整 ${fmtNumber(badges.evidenceComplete)} / ${fmtNumber(badges.casesTotal)}`),
    badges.missingStepEvidence > 0 && h('span', { class: 'status idle', role: 'status' }, h(Glyph, { name: 'info' }), `缺步骤证据 ${fmtNumber(badges.missingStepEvidence)}`),
    badges.corruptedEvidence > 0 && h('span', { class: 'status fail', role: 'alert' }, h(Glyph, { name: 'x' }), `证据异常 ${fmtNumber(badges.corruptedEvidence)}`));
}

function matchesRowFilter(row, filter) {
  if (filter === 'fail') return row.execution === 'fail' || row.execution === 'failed';
  if (filter === 'blocked') return row.execution === 'blocked';
  if (filter === 'unverified') return row.execution === 'unverified' || !row.evidence_complete;
  if (filter === 'gap') return !row.case_id || row.execution === 'not_run' || row.execution === 'undesigned';
  return true;
}

function TraceabilityTable({ rows, projectId, filter, query, onFilter, onQuery }) {
  const keyword = query.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (!matchesRowFilter(row, filter)) return false;
    if (!keyword) return true;
    return [row.feature_id, row.feature_name, row.scenario_id, row.scenario_name, row.method, row.case_id]
      .join(' ').toLowerCase().includes(keyword);
  });
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '可追溯覆盖矩阵'), h('p', { class: 'sub' }, `共 ${filtered.length} / ${rows.length} 条链路`)),
      h('div', { class: 'row wrap', style: 'gap:8px' },
        h('div', { class: 'seg', role: 'group', 'aria-label': '矩阵筛选' },
          [['all', '全部'], ['gap', '未覆盖/未执行'], ['unverified', '未验证/缺证据'], ['fail', '失败'], ['blocked', '受阻']].map(([id, text]) =>
            h('button', { key: id, type: 'button', 'aria-pressed': String(filter === id), onClick: () => onFilter(id) }, text))),
        h('input', { class: 'input', type: 'search', placeholder: '筛选功能/场景/用例', value: query,
          style: 'width:200px', 'aria-label': '筛选覆盖矩阵', onInput: (event) => onQuery(event.currentTarget.value) }))),
    filtered.length
      ? h('div', { class: 'table-scroll', style: 'margin-top:12px' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null, ['功能 ID', '场景 ID', '方法', '用例 ID', '执行', '断言', '冷启回放', '证据完整'].map((head) => h('th', { key: head }, head)))),
          h('tbody', null, filtered.map((row) => h('tr', { key: row.key },
            h('td', null, h('span', { class: 'mono' }, row.feature_id), row.feature_name && h('div', { class: 'sub ellipsis' }, row.feature_name)),
            h('td', null, h('span', { class: 'mono' }, row.scenario_id), row.scenario_name && h('div', { class: 'sub ellipsis' }, row.scenario_name)),
            h('td', null, h('span', { class: 'tag' }, row.method)),
            h('td', null, row.case_id
              ? h('a', { class: 'card-link mono', href: href('cases', { projects: projectId }) }, row.case_id)
              : h('span', { class: 'sub' }, '未绑定')),
            h('td', null, h(StatusTag, { value: row.out_of_scope ? '排除' : row.execution })),
            h('td', null, h(StatusTag, { value: row.assertion })),
            h('td', null, h(StatusTag, { value: row.replay })),
            h('td', null, row.evidence_complete
              ? h('span', { class: 'status pass' }, h(Glyph, { name: 'check' }), '完整')
              : h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), '不完整')))))))
      : h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'table' })), h('h3', null, '暂无匹配的追溯记录')));
}

function EvidenceTable({ items }) {
  if (!items.length) return null;
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '结构化执行证据'), h('p', { class: 'sub' }, `严格独立核验动作、断言与冷启动无模型回放 · 共 ${items.length} 条`))),
    h('div', { class: 'table-scroll', style: 'margin-top:12px' },
      h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['用例 ID', '设计版本', '执行状态', '动作核验', '断言核验', '冷启回放', '证据完整度'].map((head) => h('th', { key: head }, head)))),
        h('tbody', null, items.map((ev) => h('tr', { key: ev.case_id },
          h('td', { class: 'mono' }, ev.case_id),
          h('td', { class: 'mono' }, `v${ev.design_version}`),
          h('td', null, h(StatusTag, { value: ev.execution })),
          h('td', { class: 'mono' }, `${ev.actions_verified} / ${ev.actions_total}`),
          h('td', { class: 'mono' }, `${ev.assertions_passed} / ${ev.assertions_total}`),
          h('td', null, ev.cold_replay
            ? h('span', { class: 'status pass' }, h(Glyph, { name: 'check' }), '已通过')
            : h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), '未验证')),
          h('td', null, ev.evidence_complete
            ? h('span', { class: 'status pass' }, h(Glyph, { name: 'check' }), '完整')
            : h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), '未完成'))))))));
}

function GapList({ gaps, projectId }) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '未覆盖缺口清单'), h('p', { class: 'sub' }, `按风险优先级排序 · 共 ${gaps.length} 项`)),
      h('a', { class: 'card-link', href: href('inventory', { project: projectId }) }, '前往功能清单补充', h(Glyph, { name: 'right' }))),
    gaps.length
      ? h('div', { class: 'list', style: 'margin-top:8px' }, gaps.map((gap) => {
        const cls = gap.priority === 'P0' ? 'fail' : (gap.priority === 'P1' ? 'blocked' : 'idle');
        return h('div', { key: gap.key, class: 'list-row' },
          h('span', { class: `status ${cls}` }, gap.priority),
          h('span', { class: 'grow' },
            h('div', { class: 'primary-text' }, gap.title),
            h('div', { class: 'secondary-text' }, [gap.category, gap.feature_id, gap.scenario_id, gap.recommendation].filter(Boolean).join(' · '))));
      }))
      : h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'check' })), h('h3', null, '当前没有待补齐的覆盖缺口')));
}

export class View extends Component {
  state = { filter: 'all', query: '' };

  render({ projects, project, matrix, gaps }, { filter, query }) {
    if (!project) {
      return [
        h('div', { class: 'page-head' }, h('h1', null, '覆盖矩阵')),
        h('section', { class: 'card empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'spark' })), h('h3', null, '暂无项目')),
      ];
    }
    const rows = normalizeRows(matrix);
    const evidenceItems = normalizeEvidenceList(matrix);
    const gapItems = normalizeGaps(gaps, matrix);
    const hasData = Boolean(matrix) || gapItems.length > 0;
    const badges = readSummaryBadges(matrix);
    return [
      h('div', { class: 'page-head' },
        h('div', { class: 'page-heading' }, h('h1', null, '覆盖矩阵'), h('span', { class: 'tag' }, project.name)),
        h('div', { class: 'page-actions' },
          h('select', { class: 'select', 'aria-label': '选择项目', value: project.id,
            onChange: (event) => go('coverage', { project: event.currentTarget.value }) },
          projects.map((item) => h('option', { key: item.id, value: item.id }, item.name))),
          h('a', { class: 'btn', href: href('inventory', { project: project.id }) }, h(Glyph, { name: 'table' }), '功能清单'),
          h('button', {class:'btn', onClick:event => attempt(() => downloadCases(project.id), event.currentTarget)}, h(Glyph, { name: 'folder' }), '导出 Excel'))),
      hasData ? [
        h(OutcomeBadges, { badges }),
        h('section', { class: 'kpis', style: 'grid-template-columns:repeat(auto-fit,minmax(210px,1fr));margin-top:16px', 'aria-label': '8 项覆盖率指标' },
          COVERAGE_METRICS.map((spec) => h(CoverageMetricCard, { key: spec.key, spec, metric: readMetric(matrix, spec) }))),
        h(TraceabilityTable, {
          rows, projectId: project.id, filter, query,
          onFilter: (next) => this.setState({ filter: next }),
          onQuery: (next) => this.setState({ query: next }),
        }),
        h(EvidenceTable, { items: evidenceItems }),
        h(GapList, { gaps: gapItems, projectId: project.id }),
      ] : h('section', { class: 'card' },
        h('div', { class: 'empty' },
          h('div', { class: 'art' }, h(Glyph, { name: 'spark' })),
          h('h3', null, '暂无覆盖矩阵数据'),
          h('p', null, '先在功能清单中完成页面盘点并生成确定性场景，或执行一次回归后即可查看 8 项覆盖率与结构化证据。'),
          h('div', { class: 'row wrap' },
            h('a', { class: 'btn primary', href: href('inventory', { project: project.id }) }, h(Glyph, { name: 'table' }), '打开功能清单'),
            h('a', { class: 'btn', href: href('cases', { projects: project.id }) }, h(Glyph, { name: 'cases' }), '查看用例库')))),
    ];
  }
}
