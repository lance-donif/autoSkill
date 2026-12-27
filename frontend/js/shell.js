// The frame around every page: navigation, and the scope bar that says what the numbers below cover.
import { Component, h as v, render } from '../vendor/preact-10.29.1.js';
import { h, icon, api, attempt, route, scope, setScope, isDefaultScope, rangeText, RANGES, DEFAULT_RANGE, refresh, toast } from './core.js';
import { menuButton, menuItem, preferredHeaded, setHeaded, confirm } from './ui.js';
import { preferenceDataId, replayOptions, updateReplay } from './preferences.js';
import { Glyph } from './ui-components.js';
import { renderNavigation } from './navigation.js';

export const state = { projects: [], allProjects: [], status: null, active: 0, online: true };

let frameVersion = 0;
let projectRead = null;
let projectsLoaded = false;
let runtimeRead = null;

function readProjects() {
  const request = api('/projects').then((payload) => {
    const projects = Array.isArray(payload) ? payload : (Array.isArray(payload?.items) ? payload.items : []);
    if (projectRead === request) {
      state.allProjects = projects.filter((p) => !p.broken);
      state.projects = state.allProjects.filter((p) => p.cases?.total);
      projectsLoaded = true;
      renderScope();
    }
    return projects;
  }).finally(() => { if (projectRead === request) projectRead = null; });
  projectsLoaded = false;
  projectRead = request;
  return request;
}

// Share an in-flight read. An explicit workspace refresh starts a newer snapshot.
export function projectIndex() { return projectRead ?? readProjects(); }
export function caseProjects() {
  if (projectsLoaded) return Promise.resolve(state.projects);
  return projectIndex().then(() => projectsLoaded ? state.projects : caseProjects());
}

export async function refreshShell() {
  const version = ++frameVersion;
  const projects = readProjects();
  runtimeRead ??= api('/status').finally(() => { runtimeRead = null; });
  const reads = await Promise.allSettled([
    projects,
    runtimeRead.then((status) => { if (version === frameVersion) { state.status = status; renderSide(); } }),
    api('/runs?limit=1&status=active').then((active) => { if (version === frameVersion) { state.active = active.total; renderSide(); } }),
  ]);
  if (version === frameVersion) {
    state.online = reads.every((item) => item.status === 'fulfilled');
    renderSide();
    renderScope();
  }
}

export function applyTheme(name) {
  document.documentElement.dataset.theme = name;
}

export function renderSide() {
  const { page } = route();
  const role = state.status?.role ?? document.documentElement.dataset.role;
  renderNavigation({ page, center: role === 'center', active: state.active, online: state.online });
}

function projectText(s) {
  if (!s.projects.length) return '全部项目';
  const names = s.projects.map((id) => (state.allProjects.find((p) => p.id === id) || { name: id }).name);
  return names.length === 1 ? names[0] : `${names[0]} 等 ${names.length} 个项目`;
}

const COMPACTION_TIERS = [['128k', '128K'], ['256k', '256K'], ['1m', '1M']];

function compactionNote(setting, live) {
  if (!setting.enabled) return '模型每步都在压缩上下文时打开';
  if (live?.enabled !== true || live.tier !== setting.tier) return '等待 DSH 应用（仅在 DSH 内生效）';
  return live.ok ? '已在 DSH 生效' : '未生效：' + (live.reason ?? '原因未知');
}

/** DSH compaction switch and its context-window tier; the DSH plugin applies the saved choice within a few seconds. */
async function compactionRows(host, toggle, row) {
  let saved = await api('/settings');
  const draw = () => {
    const setting = saved.dsh_compaction ?? { enabled: false, tier: '128k' };
    const save = async (next) => {
      saved = await api('/settings', { method: 'PUT', body: { dsh_compaction: next, expected_data_id: preferenceDataId() } });
      draw();
      setTimeout(async () => {
        if (!host.isConnected) return;
        try { saved = await api('/settings'); draw(); } catch { /* the note keeps its last known state */ }
      }, 6000);
      return saved;
    };
    const tiers = h('div', { class: 'seg', role: 'group', 'aria-label': '模型上下文' }, COMPACTION_TIERS.map(([value, label]) => {
      const button = h('button', { type: 'button', 'aria-pressed': String(setting.tier === value), disabled: !setting.enabled }, label);
      button.addEventListener('click', () => attempt(() => save({ enabled: true, tier: value }), button));
      return button;
    }));
    host.replaceChildren(
      row('DSH 压缩优化', compactionNote(setting, saved.dsh_compaction_state),
        toggle('DSH 压缩优化', setting.enabled, (on) => save({ enabled: on, tier: setting.tier }))),
      row('模型上下文', '按所用模型的上下文窗口选档', tiers));
  };
  draw();
}

const JEV_STATES = { ok: '最近调用：成功', auth: '最近调用：密钥无效', network: '最近调用：连不上服务', http: '最近调用：服务异常', schema: '最近调用：返回格式不对' };

function jevNote(setting, live) {
  if (!setting.enabled) return '关闭时不调用 Jev';
  if (!setting.configured && !live?.available) return '请填写私有服务地址和密钥';
  return JEV_STATES[live?.state] ?? '已保存，尚未调用';
}

/** Private service for recording. Replay never calls a model. */
async function jevRows(host, toggle, row) {
  let saved = await api('/settings');
  const save = async (patch) => {
    saved = await api('/settings', { method: 'PUT', body: { jev: patch, expected_data_id: preferenceDataId() } });
    draw();
    return saved;
  };
  const draw = () => {
    const setting = saved.jev ?? { enabled: false, url: '', api_key: '', auto: true };
    const rows = [row('Jev', jevNote(setting, saved.jev_state), toggle('Jev', setting.enabled, (on) => save({ enabled: on })))];
    if (setting.enabled) {
      const url = h('input', { class: 'input mono', value: setting.url, placeholder: 'https://…', 'aria-label': 'Jev 请求地址', spellcheck: false });
      const model = h('input', { class: 'input mono', value: setting.model, 'aria-label': '模型名称' });
      const key = h('input', { type: 'password', class: 'input mono', autocomplete: 'new-password',
        placeholder: setting.configured ? '已配置，留空保留' : '输入密钥', 'aria-label': 'Jev 密钥' });
      const apply = h('button', { class: 'btn sm', onClick: () => attempt(async () => {
        const patch = { url: url.value.trim(), model: model.value.trim() };
        if (!patch.url || (!key.value.trim() && (!setting.configured || patch.url !== setting.url))) throw new Error('请输入地址和密钥');
        if (key.value.trim()) patch.api_key = key.value.trim();
        await save(patch);
        toast('导航设置已保存');
      }, apply) }, '保存连接');
      rows.push(row('服务地址', null, url), row('模型', null, model), row('密钥', null, key),
        row('仅录制时使用', '回放不调用模型', apply),
        row('快速导航', null, toggle('快速导航', setting.auto, on => save({ auto: on }))));
    }
    host.replaceChildren(...rows);
  };
  draw();
}

/** One place for how cases are replayed: visible window and browser. */
export function runSettings() {
  const trigger = h('button', { class: 'btn sm', title: '回放设置' }, icon('sliders'), '回放设置');
  return menuButton(trigger, (menu, close) => {
    const browser = state.status?.browser ?? {};
    const toggle = (label, on, onChange) => {
      const button = h('button', { class: 'switch', role: 'switch', 'aria-checked': String(on), 'aria-label': label });
      button.addEventListener('click', async () => {
        const next = button.getAttribute('aria-checked') !== 'true';
        if (await attempt(() => onChange(next), button)) button.setAttribute('aria-checked', String(next));
      });
      return button;
    };
    const row = (title, note, control) => h('div', { class: 'setting-row' },
      h('div', { class: 'grow' }, h('div', { class: 'setting-title' }, title), note && h('div', { class: 'setting-note' }, note)), control);
    menu.classList.add('settings');
    const execution = h('div', { class: 'flow-settings' });
    const select = (label, choices, value, change) => h('select', { class: 'input', 'aria-label': label,
      onChange: event => change(event.target.value) }, choices.map(([id, name]) => h('option', { value: id, selected: id === value }, name)));
    const draw = () => {
      const { mode, pool, parallel } = replayOptions();
        execution.replaceChildren(row('回放方式', '仅本窗口生效', select('回放方式',
          [['selected','按所选用例'],['ui','纯 UI'],['api','纯接口'],['mixed','混合流程']], mode, next => updateReplay({ mode: next }))),
          row('自动分配账号', pool ? '使用当前环境的账号池' : '沿用所选账号',
            toggle('自动分配账号', pool, on => { updateReplay({ pool: on, parallel: on ? 2 : 1 }); draw(); })));
        if (pool) execution.append(row('并发上限', '按可用账号和执行槽位分配', select('并发上限',
          [1,2,4,8,16,32].map(n => [n, String(n)]), parallel, n => updateReplay({ parallel: Number(n) }))));
    };
    draw();
    menu.append(execution, h('div', { class: 'menu-sep' }),
      row('显示浏览器窗口', null, toggle('显示浏览器窗口', preferredHeaded(), (on) => setHeaded(on))),
      row('使用本机 Chrome', browser.mode === 'system' ? (browser.system ? '启动失败时使用随包浏览器' : '没有找到本机 Chrome') : null,
        toggle('使用本机 Chrome', browser.mode === 'system', async (on) => {
          const mode = on ? 'system' : 'bundled';
          const saved = await api('/settings', { method: 'PUT', body: { browser: mode, expected_data_id: preferenceDataId() } });
          state.status = { ...state.status, browser: saved.browser };
          return saved;
        })));
    const compaction = h('div', {});
    const advanced = h('details', { class: 'flow-advanced' }, h('summary', {}, '录制与模型'), compaction);
    menu.append(advanced);
    compactionRows(compaction, toggle, row).catch(() => compaction.remove());
    const jevHost = h('div', {});
    advanced.append(jevHost);
    jevRows(jevHost, toggle, row).catch(() => jevHost.remove());
    const clearBtn = h('button', {
      class: 'btn danger sm',
      type: 'button',
      'data-testid': 'settings-clear-data-btn',
    }, icon('trash'), '清空');
    clearBtn.addEventListener('click', async () => {
      close();
      if (document.documentElement.dataset.autoskillPreview === 'true') {
        toast('预览模式仅演示界面，不会清理本地数据');
        return;
      }
      const ok = await confirm({
        title: '确认清空用例与缓存',
        text: '将清空全部用例、运行与缓存记录、交付物、全部项目及知识库（projects/*）、全局锁缓存（~/.autoskill/maintenance）与 credentials.json；保留 settings.json。',
        action: '确认清空',
        danger: true,
      });
      if (!ok) return;
      const body = { include_projects: true, include_credentials: true, include_maintenance_locks: true };
      const dataId = preferenceDataId();
      if (dataId) body.expected_data_id = dataId;
      await attempt(async () => {
        const receipt = await api('/data/clear', { method: 'POST', body });
        const c = receipt?.cleared || {};
        toast(`已清空：用例 ${c.cases ?? 0} 条、运行 ${c.runs ?? 0} 条、缓存 ${c.cache_entries ?? 0} 项、项目 ${c.projects ?? 0} 个`);
        await refreshShell();
        refresh();
      }, clearBtn);
    });
    menu.append(h('div', { class: 'menu-sep' }), row('用例与缓存', '清除全部用例、运行记录与本地缓存', clearBtn));
  }, true);
}

class ScopeMenu extends Component {
  mount = (host) => {
    if (!host) return;
    const { name, glyph, label } = this.props;
    this.label = h('span', {}, label);
    const button = h('button', { class: 'btn sm', 'aria-label': name }, icon(glyph), this.label, icon('chevron'));
    host.append(menuButton(button, (menu, close) => this.props.build(menu, close)));
  };

  componentDidUpdate() { this.label.textContent = this.props.label; }

  render() { return v('div', { class: 'scope-control', ref: this.mount }); }
}

function mountSettings(host) {
  if (host) host.append(runSettings());
}

const SCOPE_PAGES = new Set(['dashboard', 'cases', 'runs', 'load-tests', 'schedules']);

function projectMenu(menu, close, selection, projects) {
  const choose = (ids) => { close(); setScope({ projects: ids }); };
  menu.append(menuItem('全部项目', { checked: !selection.length, meta: projects.length, onPick: () => choose([]) }));
  if (projects.length) menu.append(h('div', { class: 'menu-sep' }));
  for (const project of projects) {
    const checked = selection.includes(project.id);
    menu.append(menuItem(project.name, {
      checked,
      onPick: () => choose(checked ? selection.filter((id) => id !== project.id) : [...selection, project.id]),
    }));
  }
  if (!projects.length) menu.append(h('div', { class: 'menu-title' }, '还没有项目'));
}

function rangeMenu(menu, close, selection) {
  const choose = (range, from = '', to = '') => { close(); setScope({ range, from, to }); };
  for (const range of RANGES) {
    menu.append(menuItem(range.label, { checked: selection.range === range.id, onPick: () => choose(range.id) }));
  }
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  const from = h('input', { class: 'input', type: 'date', value: selection.from || today, max: today, 'aria-label': '开始日期' });
  const to = h('input', { class: 'input', type: 'date', value: selection.to || today, max: today, 'aria-label': '结束日期' });
  menu.append(h('div', { class: 'menu-sep' }), h('div', { class: 'menu-foot' },
    h('div', { class: 'menu-title', style: 'padding:0' }, '自定义范围'),
    h('div', { class: 'row' }, from, h('span', { class: 'muted' }, '至'), to),
    h('button', { class: 'btn primary sm',
      onClick: () => { if (from.value && to.value && from.value <= to.value) choose('custom', from.value, to.value); },
    }, '应用')));
}

function ResetScope({ timeless }) {
  return v('button', {
    class: 'btn ghost sm', title: timeless ? '回到全部项目' : '回到「全部项目 · 近 7 天」',
    onClick: () => setScope(timeless ? { projects: [] } : { projects: [], range: DEFAULT_RANGE, from: '', to: '' }),
  }, v(Glyph, { name: 'reset' }), '重置');
}

function ScopeBar({ page, selection, projects }) {
  const spacer = v('span', { key: 'spacer', class: 'grow' });
  const settings = v('div', { key: 'settings', class: 'scope-control', ref: mountSettings });
  const timeless = page === 'schedules';
  const reset = timeless ? selection.projects.length > 0 : !isDefaultScope(selection);
  return [
    v(ScopeMenu, {
      key: 'projects', name: '筛选项目', glyph: 'folder', label: projectText(selection),
      build: (menu, close) => projectMenu(menu, close, selection.projects, projects),
    }),
    !timeless && v(ScopeMenu, {
      key: 'range', name: '筛选时间范围', glyph: 'clock', label: rangeText(selection),
      build: (menu, close) => rangeMenu(menu, close, selection),
    }),
    reset && v(ResetScope, { key: 'reset', timeless }), spacer, page !== 'load-tests' && settings,
  ];
}

export function renderScope() {
  const bar = document.getElementById('scope');
  const { page, id } = route();
  bar.hidden = !SCOPE_PAGES.has(page) || !!id;
  render(bar.hidden ? null : v(ScopeBar, {
    key: page + '/' + (id || ''), page, selection: scope(), projects: state.projects,
  }), bar);
}
