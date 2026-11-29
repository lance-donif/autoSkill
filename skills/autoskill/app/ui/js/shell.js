// The frame around every page: navigation, and the scope bar that says what the numbers below cover.
import { Component, h as v, render } from '../vendor/preact-10.29.1.js';
import { h, icon, iconShape, api, attempt, route, scope, setScope, isDefaultScope, rangeText, RANGES, DEFAULT_RANGE, ENGINE } from './core.js';
import { menuButton, menuItem, preferredEngine, setEngine, preferredHeaded, setHeaded } from './ui.js';
import { preferenceDataId } from './preferences.js';
import { renderNavigation } from './navigation.js';

export const state = { projects: [], allProjects: [], status: null, active: 0, online: true };

let frameVersion = 0;
let projectRead = null;
let projectsLoaded = false;
let runtimeRead = null;

function readProjects() {
  const request = api('/projects').then((projects) => {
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
  const { page, id } = route();
  const role = state.status?.role ?? document.documentElement.dataset.role;
  renderNavigation({ page, id, center: role === 'center', active: state.active, online: state.online });
}

function projectText(s) {
  if (!s.projects.length) return '全部项目';
  const names = s.projects.map((id) => (state.allProjects.find((p) => p.id === id) || { name: id }).name);
  return names.length === 1 ? names[0] : `${names[0]} 等 ${names.length} 个项目`;
}

/** One place for how cases are replayed: engine, visible window, which browser. */
export function runSettings() {
  const trigger = h('button', { class: 'btn', title: '回放设置：引擎、浏览器窗口、使用哪个浏览器' }, icon('sliders'), '回放设置');
  return menuButton(trigger, (menu) => {
    const browser = state.status?.browser ?? {};
    const engines = h('div', { class: 'seg', role: 'group', 'aria-label': '页面用例的回放引擎' },
      ['playwright', 'selenium'].map((engine) => h('button', {
        'aria-pressed': String(preferredEngine() === engine),
        onClick: async (event) => {
          const button = event.currentTarget;
          if (await attempt(() => setEngine(engine), button)) {
            for (const other of engines.children) other.setAttribute('aria-pressed', String(other === button));
          }
        },
      }, ENGINE[engine])));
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
    menu.append(
      row('回放引擎', '只影响页面用例；接口用例始终走 HTTP', engines),
      h('div', { class: 'menu-sep' }),
      row('显示浏览器窗口', null, toggle('显示浏览器窗口', preferredHeaded(), (on) => setHeaded(on))),
      row('使用本机 Chrome', browser.system ? '启动不了时改用随包浏览器；Selenium 始终用随包浏览器' : '没有找到本机 Chrome，正在使用随包浏览器',
        toggle('使用本机 Chrome', browser.mode !== 'bundled', async (on) => {
          const mode = on ? 'system' : 'bundled';
          const saved = await api('/settings', { method: 'PUT', body: { browser: mode, expected_data_id: preferenceDataId() } });
          state.status = { ...state.status, browser: saved.browser };
          return saved;
        })));
  }, true);
}

class ScopeMenu extends Component {
  mount = (host) => {
    if (!host) return;
    const { name, glyph, label } = this.props;
    this.label = h('span', {}, label);
    const button = h('button', { class: 'btn', 'aria-label': name }, icon(glyph), this.label, icon('chevron'));
    host.append(menuButton(button, (menu, close) => this.props.build(menu, close)));
  };

  componentDidUpdate() { this.label.textContent = this.props.label; }

  render() { return v('div', { class: 'scope-control', ref: this.mount }); }
}

function mountSettings(host) {
  if (host) host.append(runSettings());
}

function pageScopeNote(page, id) {
  if (id) return ['runs', 'native-runs'].includes(page)
    ? '仅显示本次执行；返回列表可继续筛选。' : '使用当前页面选择的项目与内容。';
  const notes = {
    data: '设置保存在当前数据目录中',
    diagnostics: '检查当前机器的运行环境',
    // These pages render their own project picker, so the bar carries only the replay settings.
    'project-materials': '',
    'native-assets': '',
    conversations: '',
    'native-runs': '查看原生执行记录',
  };
  return notes[page];
}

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
  const today = new Date().toISOString().slice(0, 10);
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
  const { attributes, path } = iconShape('reset');
  return v('button', {
    class: 'btn ghost sm', title: timeless ? '回到全部项目' : '回到「全部项目 · 近 7 天」',
    onClick: () => setScope(timeless ? { projects: [] } : { projects: [], range: DEFAULT_RANGE, from: '', to: '' }),
  }, v('svg', attributes, v('path', { d: path })), '重置');
}

function ScopeBar({ page, note, selection, projects }) {
  const spacer = v('span', { key: 'spacer', class: 'grow' });
  const settings = v('div', { key: 'settings', class: 'scope-control', ref: mountSettings });
  if (note !== undefined) return [note && v('span', { key: 'note', class: 'scope-text' }, note), spacer, settings];
  const timeless = page === 'schedules';
  const reset = timeless ? selection.projects.length > 0 : !isDefaultScope(selection);
  return [
    v('span', { key: 'label', class: 'scope-label' }, '当前范围'),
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
  bar.hidden = page === 'case-plans' || (page === 'load-tests' && !!id);
  render(bar.hidden ? null : v(ScopeBar, {
    key: page + '/' + (id || ''), page, note: pageScopeNote(page, id), selection: scope(), projects: state.projects,
  }), bar);
}
