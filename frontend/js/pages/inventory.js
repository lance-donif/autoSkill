// Feature Inventory: discovered pages, features, controls, constraint provenance/unknown tags, and 8-dimension coverage bar.
import { Component, h } from '../../vendor/preact-10.29.1.js';
import { api, attempt, fmtNumber, fmtPercent, go, href, refresh, route, scope, toast } from '../core.js';
import { projectIndex } from '../shell.js';
import { Glyph } from '../ui-components.js';
import { EIGHT_METRICS, readMetricDetail } from '../coverage-metrics.js';

const PROVENANCE_META = {
  dom: ['accent', 'DOM'],
  source: ['nav', '源码'],
  requirement: ['action', '需求'],
  observed: ['', '实测'],
};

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
  if (!project) return { projects, project: null, inventory: null, coverage: null };
  const encoded = encodeURIComponent(project.id);
  const [inventory, coverage] = await Promise.all([
    fetchOptional(`/projects/${encoded}/inventory`),
    fetchOptional(`/projects/${encoded}/coverage/matrix`),
  ]);
  if (!isCurrent()) return null;
  return { projects, project, inventory, coverage };
}

function isUnknownConstraint(constraint) {
  if (typeof constraint === 'string') return /\bunknown\b|未知/i.test(constraint);
  if (!constraint || typeof constraint !== 'object') return false;
  if (constraint.unknown === true || constraint.status === 'unknown') return true;
  const val = String(constraint.limit ?? constraint.value ?? constraint.rule ?? '').toLowerCase();
  return val === 'unknown' || val === '未知' || val === '';
}

function normalizeObjectConstraints(obj) {
  return Object.entries(obj).map(([name, val]) => ({
    key: name,
    name,
    value: typeof val === 'object' && val !== null ? (val.limit ?? val.value ?? '') : String(val ?? ''),
    provenance: typeof val === 'object' && val !== null ? String(val.provenance || val.source || '').toLowerCase() : '',
    unknown: isUnknownConstraint(val),
  }));
}

function normalizeConstraints(raw) {
  if (!raw) return [];
  if (!Array.isArray(raw)) return typeof raw === 'object' ? normalizeObjectConstraints(raw) : [];
  return raw.map((item, index) => {
    if (typeof item === 'string') {
      return { key: `${item}-${index}`, name: item, value: '', provenance: '', unknown: isUnknownConstraint(item) };
    }
    return {
      key: `${item.name || item.key || 'c'}-${index}`,
      name: item.name || item.key || item.type || '约束',
      value: item.limit ?? item.value ?? item.rule ?? '',
      provenance: String(item.provenance || item.source || '').toLowerCase(),
      unknown: isUnknownConstraint(item),
    };
  });
}

function attachPageItems(items, byPageId, key, idField) {
  const unlinked = [];
  for (const item of items) {
    const target = item?.page_id ? byPageId.get(String(item.page_id)) : null;
    if (!target) {
      unlinked.push(item);
      continue;
    }
    const itemId = item[idField] || item.id;
    const exists = Boolean(itemId) && target[key].some((entry) => (entry?.[idField] || entry?.id) === itemId);
    if (!exists) target[key].push(item);
  }
  return unlinked;
}

function normalizePages(inventory) {
  if (!inventory) return [];
  const features = Array.isArray(inventory.features) ? inventory.features : [];
  const controls = Array.isArray(inventory.controls) ? inventory.controls : [];
  if (Array.isArray(inventory.pages) && inventory.pages.length) {
    const grouped = inventory.pages.map((page) => ({
      ...page,
      id: page.id || page.page_id,
      features: Array.isArray(page.features) ? [...page.features] : [],
      controls: Array.isArray(page.controls) ? [...page.controls] : [],
    }));
    const byPageId = new Map();
    for (const page of grouped) {
      const pid = page.page_id || page.id;
      if (pid) byPageId.set(String(pid), page);
    }
    const unlinkedFeatures = attachPageItems(features, byPageId, 'features', 'feature_id');
    const unlinkedControls = attachPageItems(controls, byPageId, 'controls', 'control_id');
    if (unlinkedFeatures.length || unlinkedControls.length) {
      grouped.push({
        id: 'unlinked',
        page_id: 'unlinked',
        name: '未关联页面',
        url: '',
        features: unlinkedFeatures,
        controls: unlinkedControls,
      });
    }
    return grouped;
  }
  if (!features.length && !controls.length) return [];
  return [{ id: 'default', name: '已发现页面', url: inventory.base_url || '', features, controls }];
}

function countUnknown(raw) {
  return normalizeConstraints(raw).filter((item) => item.unknown).length;
}

function countControlsUnknown(list) {
  let total = 0;
  for (const ctrl of list) total += countUnknown(ctrl.constraints || ctrl.limits);
  return total;
}

function countPage(page) {
  const pageFeatures = Array.isArray(page.features) ? page.features : [];
  const pageControls = Array.isArray(page.controls) ? page.controls : [];
  let controls = pageControls.length;
  let unknownConstraints = countControlsUnknown(pageControls);
  for (const feat of pageFeatures) {
    const fControls = Array.isArray(feat.controls) ? feat.controls : [];
    controls += fControls.length;
    unknownConstraints += countUnknown(feat.constraints || feat.rules) + countControlsUnknown(fControls);
  }
  return { features: pageFeatures.length, controls, unknownConstraints };
}

function countInventory(pages, transitions) {
  let features = 0;
  let controls = 0;
  let unknownConstraints = 0;
  for (const page of pages) {
    const stats = countPage(page);
    features += stats.features;
    controls += stats.controls;
    unknownConstraints += stats.unknownConstraints;
  }
  return { pages: pages.length, features, controls, unknownConstraints, transitions: transitions.length };
}

function ProvenanceTag({ provenance }) {
  if (!provenance) return null;
  const [cls, label] = PROVENANCE_META[provenance] || ['', provenance];
  return h('span', { class: cls ? `tag ${cls}` : 'tag', title: `来源：${label}` }, label);
}

function ConstraintTags({ constraints }) {
  if (!constraints.length) return h('span', { class: 'sub' }, '无显式约束');
  return h('div', { class: 'row wrap', style: 'gap:6px' }, constraints.map((c) => {
    const text = c.unknown ? `${c.name}: 未知限制 (unknown)` : (c.value ? `${c.name}: ${c.value}` : c.name);
    return h('span', { key: c.key, class: 'row', style: 'gap:4px' },
      h('span', { class: c.unknown ? 'status blocked' : 'tag' }, c.unknown && h(Glyph, { name: 'warn' }), text),
      h(ProvenanceTag, { provenance: c.provenance }));
  }));
}

function ControlRow({ control }) {
  const constraints = normalizeConstraints(control.constraints || control.limits);
  const prov = String(control.provenance || control.source || '').toLowerCase();
  return h('tr', null,
    h('td', null, h('b', null, control.name || control.label || control.id || '未命名控件'),
      control.id && h('div', { class: 'sub mono' }, control.id)),
    h('td', null, h('span', { class: 'tag' }, control.type || control.kind || control.role || 'control')),
    h('td', null, h(ProvenanceTag, { provenance: prov }) || h('span', { class: 'sub' }, '—')),
    h('td', null, h(ConstraintTags, { constraints })));
}

function collectPageControls(features, directControls) {
  const nested = [];
  for (const feat of features) {
    for (const ctrl of Array.isArray(feat.controls) ? feat.controls : []) {
      nested.push({ ...ctrl, name: ctrl.name || ctrl.label || feat.name });
    }
  }
  return [...directControls, ...nested];
}

function filterPageItems(list, page, onlyUnknown, keyword, constraintField) {
  return list.filter((item) => {
    const constraints = normalizeConstraints(item[constraintField] || item.limits || item.rules);
    if (onlyUnknown && !constraints.some((c) => c.unknown)) return false;
    if (!keyword) return true;
    return [page.name, page.url, item.name, item.id, item.type, item.kind].join(' ').toLowerCase().includes(keyword);
  });
}

function PageSection({ page, onlyUnknown, keyword }) {
  const features = Array.isArray(page.features) ? page.features : [];
  const directControls = Array.isArray(page.controls) ? page.controls : [];
  const allControls = collectPageControls(features, directControls);
  const visibleControls = filterPageItems(allControls, page, onlyUnknown, keyword, 'constraints');
  const visibleFeatures = filterPageItems(features, page, onlyUnknown, keyword, 'constraints');
  if ((onlyUnknown || keyword) && !visibleControls.length && !visibleFeatures.length) return null;
  const prov = String(page.provenance || page.source || '').toLowerCase();
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' },
        h('h2', null, page.name || page.title || page.url || '页面'),
        page.url && h('p', { class: 'sub mono' }, page.url)),
      h(ProvenanceTag, { provenance: prov }),
      h('span', { class: 'tag' }, `${features.length} 功能 · ${allControls.length} 控件`)),
    visibleFeatures.length > 0 && h('div', { class: 'card-body stack', style: 'gap:8px;padding-bottom:8px' },
      h('div', { class: 'sub' }, '已发现功能点'),
      h('div', { class: 'row wrap', style: 'gap:8px' }, visibleFeatures.map((feat, idx) => {
        const hasUnknown = normalizeConstraints(feat.constraints || feat.rules).some((c) => c.unknown);
        const label = feat.feature_id || feat.id
          ? `${feat.feature_id || feat.id} · ${feat.name || ''}`
          : (feat.name || '功能点');
        return h('span', { key: feat.feature_id || feat.id || idx, class: hasUnknown ? 'status blocked' : 'tag' }, label);
      }))),
    visibleControls.length > 0 && h('div', { class: 'table-scroll', style: 'margin-top:8px' },
      h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['控件', '类型', '来源', '约束与未知边界'].map((head) => h('th', { key: head }, head)))),
        h('tbody', null, visibleControls.map((ctrl, idx) => h(ControlRow, { key: ctrl.id || idx, control: ctrl }))))));
}

function InventoryCoverageStrip({ coverage }) {
  if (!coverage) return null;
  const blocked = coverage?.blocked?.count ?? coverage?.summary?.blocked_count ?? 0;
  const unverified = coverage?.unverified?.count ?? coverage?.summary?.unverified_count ?? 0;
  const complete = coverage?.summary?.evidence_complete_count ?? 0;
  const total = coverage?.summary?.cases_total ?? 0;
  return h('section', { class: 'card card-body', 'aria-label': '清单关联覆盖率' },
    h('div', { class: 'row wrap', style: 'gap:8px;margin-bottom:10px;align-items:center' },
      h('b', { style: 'font-size:var(--t-sm)' }, '八维覆盖与证据摘要'),
      h('span', { class: 'status blocked' }, h(Glyph, { name: 'blocked' }), `受阻 ${fmtNumber(blocked)}`),
      h('span', { class: 'status idle' }, h(Glyph, { name: 'info' }), `未验证 ${fmtNumber(unverified)}`),
      h('span', { class: 'tag accent' }, `证据完整 ${fmtNumber(complete)} / ${fmtNumber(total)}`)),
    h('div', { class: 'stats', style: 'margin-top:0;gap:18px' },
      EIGHT_METRICS.map((spec) => {
        const m = readMetricDetail(coverage, spec.aliases);
        return h('div', { key: spec.key, class: 'stat' },
          h('span', { class: 'stat-value', style: 'font-size:var(--t-md)' }, m.unknown || m.rate === null ? '未知' : fmtPercent(m.rate)),
          h('span', { class: 'stat-label' }, spec.label));
      })));
}

function TransitionsCard({ transitions }) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'grow' }, h('h2', null, '页面状态迁移'), h('p', { class: 'sub' }, `共 ${transitions.length} 条迁移路径`))),
    transitions.length
      ? h('div', { class: 'table-scroll', style: 'margin-top:12px' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null, ['起始状态/页面', '触发动作', '目标状态/页面', '条件/来源'].map((head) => h('th', { key: head }, head)))),
          h('tbody', null, transitions.map((item, idx) => h('tr', { key: item.id || idx },
            h('td', { class: 'mono' }, item.from || item.from_page || item.from_state || '—'),
            h('td', null, h('span', { class: 'tag action' }, item.action || item.trigger || item.event || '跳转')),
            h('td', { class: 'mono' }, item.to || item.to_page || item.to_state || '—'),
            h('td', null, item.guard || item.condition || '', ' ',
              h(ProvenanceTag, { provenance: String(item.provenance || item.source || '').toLowerCase() })))))))
      : h('div', { class: 'empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'link' })), h('h3', null, '暂无状态迁移记录')));
}

export class View extends Component {
  state = { query: '', onlyUnknown: false };

  generateDesign = async (projectId, button) => {
    const result = await attempt(
      () => api(`/projects/${encodeURIComponent(projectId)}/design/generate`, { method: 'POST', body: {} }),
      button,
    );
    if (!result) return;
    const count = result.scenarios_count ?? result.generated_scenarios ?? result.scenarios?.length ?? 0;
    toast(count ? `已生成 ${count} 条确定性测试场景` : '已触发确定性场景生成');
    refresh();
  };

  render({ projects, project, inventory, coverage }, { query, onlyUnknown }) {
    if (!project) {
      return [
        h('div', { class: 'page-head' }, h('h1', null, '功能清单')),
        h('section', { class: 'card empty' }, h('div', { class: 'art' }, h(Glyph, { name: 'table' })), h('h3', null, '暂无项目')),
      ];
    }
    const pages = normalizePages(inventory);
    const rawTrans = inventory?.transitions || inventory?.state_transitions;
    const transitions = Array.isArray(rawTrans) ? rawTrans : [];
    const stats = countInventory(pages, transitions);
    const keyword = query.trim().toLowerCase();
    const hasData = pages.length > 0 || transitions.length > 0;
    return [
      h('div', { class: 'page-head' },
        h('div', { class: 'page-heading' }, h('h1', null, '功能清单'), h('span', { class: 'tag' }, project.name)),
        h('div', { class: 'page-actions' },
          h('select', { class: 'select', 'aria-label': '选择项目', value: project.id,
            onChange: (event) => go('inventory', { project: event.currentTarget.value }) },
          projects.map((item) => h('option', { key: item.id, value: item.id }, item.name))),
          h('a', { class: 'btn', href: href('coverage', { project: project.id }) }, h(Glyph, { name: 'spark' }), '覆盖矩阵'),
          h('button', { class: 'btn primary', type: 'button', onClick: (event) => this.generateDesign(project.id, event.currentTarget) },
            h(Glyph, { name: 'spark' }), '生成确定性场景'))),
      h(InventoryCoverageStrip, { coverage }),
      hasData ? [
        h('section', { class: 'card card-body' },
          h('div', { class: 'row wrap', style: 'justify-content:space-between;gap:12px' },
            h('div', { class: 'stats', style: 'margin-top:0' },
              h('div', { class: 'stat' }, h('span', { class: 'stat-value' }, fmtNumber(stats.pages)), h('span', { class: 'stat-label' }, '页面')),
              h('div', { class: 'stat' }, h('span', { class: 'stat-value' }, fmtNumber(stats.features)), h('span', { class: 'stat-label' }, '功能点')),
              h('div', { class: 'stat' }, h('span', { class: 'stat-value' }, fmtNumber(stats.controls)), h('span', { class: 'stat-label' }, '控件')),
              h('div', { class: 'stat blocked' }, h('span', { class: 'stat-value' }, fmtNumber(stats.unknownConstraints)), h('span', { class: 'stat-label' }, '未知约束')),
              h('div', { class: 'stat' }, h('span', { class: 'stat-value' }, fmtNumber(stats.transitions)), h('span', { class: 'stat-label' }, '状态迁移'))),
            h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' },
              h('button', { class: 'btn sm', type: 'button', 'aria-pressed': String(onlyUnknown),
                onClick: () => this.setState({ onlyUnknown: !onlyUnknown }) }, onlyUnknown ? '显示全部约束' : '仅看未知约束'),
              h('input', { class: 'input', type: 'search', placeholder: '搜索页面/功能/控件', value: query,
                style: 'width:200px', 'aria-label': '搜索功能清单', onInput: (event) => this.setState({ query: event.currentTarget.value }) })))),
        ...pages.map((page, idx) => h(PageSection, { key: page.id || page.url || idx, page, onlyUnknown, keyword })),
        h(TransitionsCard, { transitions }),
      ] : h('section', { class: 'card' },
        h('div', { class: 'empty' },
          h('div', { class: 'art' }, h(Glyph, { name: 'table' })),
          h('h3', null, '暂无功能清单数据'),
          h('p', null, '完成页面探索盘点后，这里将展示已发现的页面、功能点、控件约束（含 unknown 限制与来源标记）及状态迁移路径。'),
          h('div', { class: 'row wrap' },
            h('button', { class: 'btn primary', type: 'button', onClick: (event) => this.generateDesign(project.id, event.currentTarget) },
              h(Glyph, { name: 'spark' }), '生成确定性场景'),
            h('a', { class: 'btn', href: href('cases', { projects: project.id }) }, h(Glyph, { name: 'cases' }), '查看用例库')))),
    ];
  }
}
