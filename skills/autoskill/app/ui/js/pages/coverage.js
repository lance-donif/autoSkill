// Coverage Matrix: 8 split coverage metrics, separate pass/blocked/unverified/unknown-scope badges, traceability table, and prioritized gaps.
import { Component, h } from '../../vendor/preact-10.29.1.js';
import { api, fmtNumber, fmtPercent, go, href, route, scope } from '../core.js';
import { projectIndex } from '../shell.js';
import { Glyph } from '../ui-components.js';

const COVERAGE_METRICS = [
  { key: 'feature_design', aliases: ['feature_design_coverage', 'feature_design', 'feature_coverage'], label: '功能设计覆盖率', def: '已设计场景的功能点数 ÷ 范围内功能点总数。' },
  { key: 'scenario_design', aliases: ['scenario_design_coverage', 'scenario_design', 'scenario_coverage'], label: '场景设计覆盖率', def: '已映射用例的场景数 ÷ 已设计场景总数。' },
  { key: 'boundary', aliases: ['boundary_coverage', 'boundary_value_coverage', 'boundary'], label: '边界值覆盖率', def: '已覆盖边界值约束数 ÷ 已知边界约束总数。' },
  { key: 'equivalence', aliases: ['equivalence_coverage', 'equivalence_class_coverage', 'equivalence'], label: '等价类覆盖率', def: '已覆盖等价类分区数 ÷ 识别的等价类总数。' },
  { key: 'execution', aliases: ['execution_coverage', 'execution'], label: '执行覆盖率', def: '已执行用例数 ÷ 范围内用例总数。' },
  { key: 'assertion', aliases: ['assertion_coverage', 'assertion'], label: '断言覆盖率', def: '包含有效业务断言的用例数 ÷ 已执行用例总数。' },
  { key: 'automation', aliases: ['automation_coverage', 'automation'], label: '自动化覆盖率', def: '可自动回放的用例数 ÷ 范围内用例总数。' },
  { key: 'requirement', aliases: ['requirement_coverage', 'requirement'], label: '需求覆盖率', def: '已关联并覆盖的需求数 ÷ 范围内需求总数。' },
];

const PRIORITY_RANK = { P0: 0, critical: 0, high: 1, P1: 1, medium: 2, P2: 2, low: 3, P3: 3 };
const EXECUTION_LABELS = { pass: ['pass', '通过', 'check'], passed: ['pass', '通过', 'check'], fail: ['fail', '失败', 'x'], failed: ['fail', '失败', 'x'], blocked: ['blocked', '受阻', 'blocked'], unverified: ['idle', '待验真', 'info'], not_run: ['idle', '未执行', 'info'], pending: ['idle', '待执行', 'info'] };

function normalizeRatio(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  return raw > 1 ? raw / 100 : raw;
}

function readMetric(source, spec) {
  const bag = source?.metrics || source?.coverage || source || {};
  let entry = null;
  for (const name of spec.aliases) {
    if (bag[name] !== undefined && bag[name] !== null) {
      entry = bag[name];
      break;
    }
  }
  if (typeof entry === 'number') return { ratio: normalizeRatio(entry), covered: null, total: null, unknown: false };
  if (!entry || typeof entry !== 'object') return { ratio: null, covered: null, total: null, unknown: false };
  const covered = typeof entry.covered === 'number' ? entry.covered : (typeof entry.numerator === 'number' ? entry.numerator : null);
  const total = typeof entry.total === 'number' ? entry.total : (typeof entry.denominator === 'number' ? entry.denominator : null);
  const rawRate = entry.ratio ?? entry.rate ?? entry.percent ?? entry.value;
  const computed = covered !== null && total !== null && total > 0 ? covered / total : null;
  const unknown = Boolean(entry.unknown_scope || entry.status === 'unknown_scope' || (total === 0 && covered === 0));
  return { ratio: normalizeRatio(rawRate) ?? computed, covered, total, unknown };
}

function readSummaryBadges(matrix) {
  const summary = matrix?.summary || matrix?.execution_summary || matrix || {};
  const passRate = normalizeRatio(summary.pass_rate ?? matrix?.pass_rate);
  const blocked = summary.blocked ?? summary.blocked_count ?? matrix?.blocked_count ?? 0;
  const unverified = summary.unverified ?? summary.unverified_count ?? matrix?.unverified_count ?? 0;
  const unknownScope = summary.unknown_scope ?? summary.unknown_scope_count ?? matrix?.unknown_scope_count ?? 0;
  return { passRate, blocked, unverified, unknownScope };
}

function normalizeRows(matrix) {
  const list = matrix?.rows || matrix?.matrix || matrix?.traceability || [];
  if (!Array.isArray(list)) return [];
  return list.map((row, index) => ({
    key: [row.feature_id, row.scenario_id, row.case_id, index].filter(Boolean).join('/'),
    feature_id: row.feature_id || row.feature || '—',
    feature_name: row.feature_name || '',
    scenario_id: row.scenario_id || row.scenario || '—',
    scenario_name: row.scenario_name || '',
    method: row.method || row.technique || row.design_method || '—',
    case_id: row.case_id || row.case || '',
    execution: String(row.execution || row.execution_status || 'not_run').toLowerCase(),
    assertion: String(row.assertion || row.assertion_status || 'not_run').toLowerCase(),
    replay: String(row.replay || row.replay_status || 'not_run').toLowerCase(),
    run_id: row.run_id || '',
  }));
}

function normalizeGaps(gapsData, matrix) {
  const raw = gapsData?.gaps || gapsData?.items || (Array.isArray(gapsData) ? gapsData : null) || matrix?.gaps || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => ({
    key: item.id || `${item.feature_id || 'gap'}-${item.scenario_id || index}-${index}`,
    priority: String(item.priority || item.severity || 'P2'),
    category: item.category || item.gap_type || item.type || '覆盖缺口',
    feature_id: item.feature_id || '',
    scenario_id: item.scenario_id || '',
    title: item.title || item.summary || item.message || '未覆盖项',
    recommendation: item.recommendation || item.suggestion || item.detail || '',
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
  return h('span', { class: 'status ' + cls }, h(Glyph, { name: glyph }), label);
}

function CoverageMetricCard({ spec, metric }) {
  const note = metric.unknown
    ? '未知范围（待补充约束或清单）'
    : (metric.covered !== null && metric.total !== null ? `${fmtNumber(metric.covered)} / ${fmtNumber(metric.total)}` : '暂无统计样本');
  return h('div', { class: 'kpi' },
    h('span', { class: 'kpi-label' }, spec.label,
      h('span', { class: 'def', tabIndex: 0, role: 'note', 'aria-label': '统计口径：' + spec.def },
        h(Glyph, { name: 'info' }), h('span', { class: 'def-text' }, spec.def))),
    h('span', { class: 'kpi-value' }, metric.unknown ? '未知' : fmtPercent(metric.ratio)),
    h('span', { class: 'kpi-note' }, note));
}

function OutcomeBadges({ badges }) {
  const passCls = badges.passRate === null ? 'idle' : (badges.passRate >= 0.9 ? 'pass' : 'fail');
  return h('div', { class: 'row wrap', style: 'gap:8px;margin-top:12px', 'aria-label': '结果与范围状态' },
    h('span', { class: 'status ' + passCls }, h(Glyph, { name: passCls === 'pass' ? 'check' : 'info' }), `通过率 ${fmtPercent(badges.passRate)}`),
    h('span', { class: 'status blocked' }, h(Glyph, { name: 'blocked' }), `受阻 ${fmtNumber(badges.blocked)}`),
    h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), `待验真 ${fmtNumber(badges.unverified)}`),
    h('span', { class: 'tag action' }, `未知范围 ${fmtNumber(badges.unknownScope)}`));
}

function TraceabilityTable({ rows, projectId, filter, query, onFilter, onQuery }) {
  const keyword = query.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (filter === 'fail' && row.execution !== 'fail' && row.execution !== 'failed') return false;
    if (filter === 'blocked' && row.execution !== 'blocked') return false;
    if (filter === 'gap' && row.case_id && row.execution !== 'not_run' && row.execution !== 'pending') return false;
    if (!keyword) return true;
    return [row.feature_id, row.feature_name, row.scenario_id, row.scenario_name, row.method, row.case_id]
      .join(' ').toLowerCase().includes(keyword);
  });
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '可追溯覆盖矩阵'), h('p', { class: 'sub' }, `共 ${filtered.length} / ${rows.length} 条链路`)),
      h('div', { class: 'row wrap', style: 'gap:8px' },
        h('div', { class: 'seg', role: 'group', 'aria-label': '矩阵筛选' },
          [['all', '全部'], ['gap', '未覆盖/未执行'], ['fail', '失败'], ['blocked', '受阻']].map(([id, text]) =>
            h('button', { key: id, type: 'button', 'aria-pressed': String(filter === id), onClick: () => onFilter(id) }, text))),
        h('input', { class: 'input', type: 'search', placeholder: '筛选功能/场景/用例', value: query,
          style: 'width:200px', 'aria-label': '筛选覆盖矩阵', onInput: (event) => onQuery(event.currentTarget.value) }))),
    filtered.length
      ? h('div', { class: 'table-scroll', style: 'margin-top:12px' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null, ['功能 ID', '场景 ID', '测试方法', '用例 ID', '执行', '断言', '回放'].map((head) => h('th', { key: head }, head)))),
          h('tbody', null, filtered.map((row) => h('tr', { key: row.key },
            h('td', null, h('span', { class: 'mono' }, row.feature_id), row.feature_name && h('div', { class: 'sub ellipsis' }, row.feature_name)),
            h('td', null, h('span', { class: 'mono' }, row.scenario_id), row.scenario_name && h('div', { class: 'sub ellipsis' }, row.scenario_name)),
            h('td', null, h('span', { class: 'tag' }, row.method)),
            h('td', null, row.case_id
              ? h('a', { class: 'card-link mono', href: href('cases', { projects: projectId }) }, row.case_id)
              : h('span', { class: 'sub' }, '未绑定')),
            h('td', null, row.run_id
              ? h('a', { href: href('runs/' + row.run_id, row.case_id ? { case: row.case_id } : {}) }, h(StatusTag, { value: row.execution }))
              : h(StatusTag, { value: row.execution })),
            h('td', null, h(StatusTag, { value: row.assertion })),
            h('td', null, h(StatusTag, { value: row.replay })))))))
      : h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'table' })), h('h3', null, '暂无匹配的追溯记录')));
}

function GapList({ gaps, projectId }) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '优先级缺口清单'), h('p', { class: 'sub' }, `按风险优先级排序 · 共 ${gaps.length} 项`)),
      h('a', { class: 'card-link', href: href('inventory', { project: projectId }) }, '前往功能清单补充', h(Glyph, { name: 'right' }))),
    gaps.length
      ? h('div', { class: 'list', style: 'margin-top:8px' }, gaps.map((gap) => h('div', { key: gap.key, class: 'list-row' },
        h('span', { class: 'status ' + (gap.priority === 'P0' || gap.priority === 'critical' ? 'fail' : (gap.priority === 'P1' || gap.priority === 'high' ? 'blocked' : 'idle')) }, gap.priority),
        h('span', { class: 'grow' },
          h('div', { class: 'primary-text' }, gap.title),
          h('div', { class: 'secondary-text' }, [gap.category, gap.feature_id, gap.scenario_id, gap.recommendation].filter(Boolean).join(' · '))))))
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
          h('a', { class: 'btn', href: href('inventory', { project: project.id }) }, h(Glyph, { name: 'table' }), '功能清单'))),
      hasData ? [
        h(OutcomeBadges, { badges }),
        h('section', { class: 'kpis', style: 'grid-template-columns:repeat(auto-fit,minmax(210px,1fr));margin-top:16px', 'aria-label': '8 项覆盖率指标' },
          COVERAGE_METRICS.map((spec) => h(CoverageMetricCard, { key: spec.key, spec, metric: readMetric(matrix, spec) }))),
        h(TraceabilityTable, {
          rows, projectId: project.id, filter, query,
          onFilter: (next) => this.setState({ filter: next }),
          onQuery: (next) => this.setState({ query: next }),
        }),
        h(GapList, { gaps: gapItems, projectId: project.id }),
      ] : h('section', { class: 'card' },
        h('div', { class: 'empty' },
          h('div', { class: 'art' }, h(Glyph, { name: 'spark' })),
          h('h3', null, '暂无覆盖矩阵数据'),
          h('p', null, '先在功能清单中完成页面盘点并生成确定性场景，或执行一次回归后即可查看 8 项拆分覆盖率与追溯矩阵。'),
          h('div', { class: 'row wrap' },
            h('a', { class: 'btn primary', href: href('inventory', { project: project.id }) }, h(Glyph, { name: 'table' }), '打开功能清单'),
            h('a', { class: 'btn', href: href('cases', { projects: project.id }) }, h(Glyph, { name: 'cases' }), '查看用例库')))),
    ];
  }
}
