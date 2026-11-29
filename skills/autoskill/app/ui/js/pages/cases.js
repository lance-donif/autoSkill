// Projects and cases: see what exists, run one case or a batch, open a case to read its steps.
import { Component, Fragment, h as v } from '../../vendor/preact-10.29.1.js';
import { h, icon, api, deleteSelection, scope, scopeQuery, attempt, toast, fmtTime, route, refresh, onChange } from '../core.js';
import { runButton, startRun, drawer, closeOverlay, confirm, menuButton, menuItem } from '../ui.js';
import { runtimeFields, projectSettingsTabs, credentialControls } from '../project-settings.js';
import { state, caseProjects, refreshShell } from '../shell.js';
import { loadTestButton } from './load-tests.js';
import { ALL_FOLDERS, folderSelection, FolderTree, folderPath, folderEditor, moveCases } from '../folders.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { editCase } from '../case-editor.js';
import { stateResults } from '../status-view.js';


const selected = new Map();  // "project/case" -> {project_id, case_id}
let kind = '';
let query = '';
let deletionErrors = [];
let deletionWarnings = [];
let handledEntry = '';
onChange(() => { if (route().page !== 'cases') handledEntry = ''; });

const keyOf = (item) => item.project_id + '/' + item.case_id;
const kindTag = (value) => h('span', { class: 'tag' }, icon(value === 'ui' ? 'globe' : 'api'), value === 'ui' ? '页面' : '接口');
const caseFolder = (tree, id) => tree && Object.hasOwn(tree.assignments, id) ? folderPath(tree, tree.assignments[id]) : '';
const searchText = (value) => value.trim().toLowerCase().replace(/\s*\/\s*/g, '/');

// The scope bar sticks on desktop. Compact and embedded layouts keep the navigation bar on top instead.
const scopeBar = document.getElementById('scope');
const sideBar = document.getElementById('side');
const headerSizes = new ResizeObserver(() => {
  const header = getComputedStyle(scopeBar).position === 'sticky' ? scopeBar : sideBar;
  document.getElementById('view').style.setProperty('--case-filter-top', header.getBoundingClientRect().height + 'px');
});
headerSizes.observe(scopeBar, { box: 'border-box' });
headerSizes.observe(sideBar, { box: 'border-box' });

function activeEnvOf(project) {
  const envs = Array.isArray(project?.environments) ? project.environments : [];
  return project?.environment || envs.find((item) => item.id === project.active_environment_id) || envs.find((item) => item.is_default) || null;
}

function envAccountsOf(project, env) {
  if (!env) return [];
  if (Array.isArray(env.accounts)) return env.accounts;
  const all = Array.isArray(project?.accounts) ? project.accounts : [];
  if (Array.isArray(env.account_ids) && env.account_ids.length) {
    return env.account_ids.map((id) => all.find((acc) => acc.id === id)).filter(Boolean);
  }
  return all;
}

function activeAccountOf(project, env) {
  if (!env?.login_required) return null;
  const accounts = envAccountsOf(project, env);
  if (!accounts.length) return null;
  const currentId = project.account?.id || project.active_account_id || env.default_account_id;
  return accounts.find((acc) => acc.id === currentId) || project.account || accounts[0];
}

function runTargetFor(projectId, caseIds) {
  const project = state.projects.find((item) => item.id === projectId) || state.allProjects.find((item) => item.id === projectId);
  const env = activeEnvOf(project);
  const account = activeAccountOf(project, env);
  const item = { project_id: projectId, case_ids: caseIds, name: project?.name || projectId };
  if (env?.id) item.environment_id = env.id;
  if (account?.id) item.account_id = account.id;
  return item;
}

async function switchContext(project, patch) {
  try {
    return await api(`/projects/${encodeURIComponent(project.id)}/active-context`, { method: 'PUT', body: patch });
  } catch (error) {
    if (error.status !== 404 && error.status !== 405) throw error;
    if (patch.environment_id !== undefined) {
      return await api(`/projects/${encodeURIComponent(project.id)}/environments`, {
        method: 'PUT',
        body: { environments: project.environments, active_environment_id: patch.environment_id },
      });
    }
    return await api(`/projects/${encodeURIComponent(project.id)}`, { method: 'PATCH', body: { active_account_id: patch.account_id } });
  }
}

function projectEnvPicker(project, activeEnv) {
  if (!project.environments?.length) return null;
  const button = h('button', { class: 'btn sm', type: 'button', 'aria-label': '切换运行环境', dataset: { projectEnv: project.id } },
    icon('globe'), activeEnv?.name || '选择环境', icon('chevron'));
  return menuButton(button, (menu, close) => {
    for (const item of project.environments) {
      menu.append(menuItem(item.name + (item.is_default ? '（默认）' : ''), {
        checked: activeEnv?.id === item.id,
        meta: item.base_url || '',
        onPick: async () => {
          close();
          const saved = await attempt(() => switchContext(project, { environment_id: item.id }), button);
          if (saved) { await refreshShell(); refresh(); }
        },
      }));
    }
  });
}

function projectAccountPicker(project, activeEnv) {
  if (!activeEnv?.login_required) return null;
  const accounts = envAccountsOf(project, activeEnv);
  if (!accounts.length) {
    return h('button', { class: 'btn sm env-account-missing', type: 'button', 'aria-label': '未配置账号',
      onClick: () => projectSettings(project.id) }, icon('lock'), '未配置账号');
  }
  const activeAcc = activeAccountOf(project, activeEnv);
  const button = h('button', { class: 'btn sm', type: 'button', 'aria-label': '切换运行账号', dataset: { projectAccount: project.id } },
    icon('lock'), activeAcc?.label || activeAcc?.username || '选择账号', icon('chevron'));
  return menuButton(button, (menu, close) => {
    for (const acc of accounts) {
      const label = acc.label || acc.username || acc.id;
      const meta = acc.label && acc.username ? acc.username : (acc.platform_name || '');
      menu.append(menuItem(label, {
        checked: activeAcc?.id === acc.id,
        meta,
        onPick: async () => {
          close();
          const saved = await attempt(() => switchContext(project, { environment_id: activeEnv.id, account_id: acc.id }), button);
          if (saved) { await refreshShell(); refresh(); }
        },
      }));
    }
  });
}

export async function readView({ isCurrent }) {
  const scopeIds = scope().projects;
  const { params } = route();
  const [data, allProjects] = await Promise.all([api('/cases' + scopeQuery()), caseProjects()]);
  if (isCurrent() && [...selected.values()].some((item) => item.workspace_identity !== data.workspace_identity)) {
    selected.clear();
    folderSelection.clear();
  }
  const projects = scopeIds.length ? allProjects.filter((project) => scopeIds.includes(project.id)) : allProjects;
  const byProject = new Map();
  for (const item of data.items) {
    if (!byProject.has(item.project_id)) byProject.set(item.project_id, []);
    byProject.get(item.project_id).push({ ...item, workspace_identity: data.workspace_identity });
  }
  return { data, projects, byProject, hasProjects: !!allProjects.length, settings: params.get('settings') };
}

function picked(items, on) {
  for (const item of items) {
    const key = keyOf(item);
    if (on) selected.set(key, item);
    else selected.delete(key);
  }
}

function targets(items, make) {
  const groups = new Map();
  for (const { project_id, case_id } of items) {
    if (!groups.has(project_id)) groups.set(project_id, []);
    groups.get(project_id).push(case_id);
  }
  return [...groups].map(([project, ids]) => make(project, ids));
}

function EmptyCases({ title, text, glyph = 'folder' }) {
  return v('div', { class: 'empty' }, v('div', { class: 'art' }, v(Glyph, { name: glyph })),
    v('h3', null, title), v('p', null, text));
}

function Filters({ current, typed, setKind, setQuery }) {
  return v('div', { class: 'toolbar case-filters' },
    v('div', { class: 'seg', role: 'group', 'aria-label': '用例类型' },
      [['', '全部'], ['ui', '页面'], ['api', '接口']].map(([value, label]) =>
        v('button', { key: value, 'aria-pressed': String(current === value), onClick: () => setKind(value) }, label))),
    v('input', { class: 'input', type: 'search', placeholder: '搜索编号、标题、菜单名或目录', value: typed,
      'aria-label': '搜索用例', style: 'width:280px', onInput: (event) => setQuery(event.currentTarget.value) }));
}

function clearSelection(items, update, control) {
  if (items) picked(items, false);
  else selected.clear();
  update();
  const next = selected.size ? control.nextElementSibling : document.querySelector('.case-filters [aria-pressed="true"]');
  next?.focus({ preventScroll: true });
}

function CaseSelection({ visibleKeys, trees, scopedProjects, update }) {
  const items = [...selected.values()];
  if (!items.length) return null;
  const grouped = targets(items, runTargetFor);
  const apiTargets = targets(items.filter((item) => item.kind === 'api'), (project_id, case_ids) => ({ project_id, case_ids }));
  const hidden = items.filter((item) => !visibleKeys.has(keyOf(item)));
  const scopeReady = items.every((item) => !scopedProjects.has(item.project_id) || !!trees.get(item.project_id)?.data);
  const version = JSON.stringify([items.map(keyOf), scopeReady]);
  return v('div', { class: 'select-bar' },
    v('span', { class: 'grow' }, v('b', null, `已选 ${items.length} 条用例`), grouped.length > 1 ? ` · ${grouped.length} 个项目` : '',
      hidden.length > 0 && v('span', { class: 'muted' }, `　其中 ${hidden.length} 条不在当前显示范围，运行所选仍会包含它们。`)),
    hidden.length > 0 && v('button', { class: 'btn', onClick: (event) => clearSelection(hidden, update, event.currentTarget) }, `清除隐藏的 ${hidden.length} 条`),
    v('button', { class: 'btn ghost', onClick: (event) => clearSelection(null, update, event.currentTarget) }, '清除'),
    v(DeleteCases, { items, bulk: true }),
    v('button', { class: 'btn', disabled: !scopeReady, onClick: () => moveCases(items) }, v(Glyph, { name: 'folder' }), '移动到文件夹'),
    apiTargets.length > 0 && v(NativeRegion, { class: 'native-inline', version, build: () => loadTestButton('压测所选', () => apiTargets) }),
    v(NativeRegion, { class: 'native-inline', version, build: () =>
      runButton(`运行所选 ${items.length} 条`, () => targets(items, runTargetFor),
        { disabled: !scopeReady, title: scopeReady ? '运行所有勾选的用例，包含当前筛选隐藏的用例' : '文件夹范围尚未加载，请刷新后再运行' }) }));
}

export class View extends Component {
  state = { trees: new Map(), query, kind };
  requests = new Map();

  componentDidMount() { this.updateWorkspace(null); }
  componentDidUpdate(previous) { this.updateWorkspace(previous); }
  componentWillUnmount() { for (const request of this.requests.values()) request.abort(); }

  updateWorkspace(previous) {
    const { data, projects, settings } = this.props;
    if (previous?.data !== data) {
      for (const request of this.requests.values()) request.abort();
      this.requests.clear();
      const activeProjects = new Set(projects.map((project) => project.id));
      this.setState(({ trees }) => ({ trees: previous?.data.workspace_identity === data.workspace_identity
        ? new Map([...trees].filter(([id]) => activeProjects.has(id))) : new Map() }));
      for (const project of projects) void this.loadTree(project);
    }
    const entry = settings ? 'settings:' + settings : '';
    if (entry !== handledEntry) {
      handledEntry = entry;
      if (settings && !document.querySelector('#layer [role="dialog"]')) void projectSettings(settings);
    }
  }

  async loadTree(project) {
    this.requests.get(project.id)?.abort();
    const request = new AbortController();
    this.requests.set(project.id, request);
    let result;
    try { result = { data: await api(`/projects/${encodeURIComponent(project.id)}/folders`, { signal: request.signal }) }; }
    catch (error) { result = { error }; }
    if (request.signal.aborted) return;
    this.requests.delete(project.id);
    const selection = folderSelection.get(project.id);
    if (result.data && selection && selection !== ALL_FOLDERS && !result.data.folders.some((folder) => folder.id === selection)) {
      folderSelection.delete(project.id);
    }
    this.setState(({ trees }) => ({ trees: new Map(trees).set(project.id, result) }));
  }

  setQuery = (value) => {
    query = value;
    this.setState({ query: value });
  };

  setKind = (value) => {
    kind = value;
    this.setState({ kind: value });
  };

  updateSelection = () => this.forceUpdate();

  render({ data, projects, byProject, hasProjects }, { trees, query: typed, kind: current }) {
    const search = searchText(typed);
    const visibleKeys = new Set();
    const cards = projects.map((project) => {
      const result = trees.get(project.id);
      const tree = result?.data;
      const folderId = folderSelection.get(project.id) ?? ALL_FOLDERS;
      const items = (byProject.get(project.id) || []).filter((item) => {
        const place = caseFolder(tree, item.case_id);
        const folder = tree?.assignments[item.case_id] || '';
        return (folderId === ALL_FOLDERS || (tree && folderId === folder)) && (!current || item.kind === current)
          && (!search || searchText([item.case_id, item.title, item.module, place].join(' ')).includes(search));
      });
      for (const item of items) visibleKeys.add(keyOf(item));
      return v(ProjectCard, { key: project.id, project, items, result, folderId, update: this.updateSelection,
        retry: () => this.loadTree(project),
        choose: (id) => { folderSelection.set(project.id, id); this.forceUpdate(); } });
    });
    const card = hasProjects ? { title: '没有符合筛选的项目', text: '换一个项目筛选查看已有用例。' }
      : { glyph: 'spark', title: '还没有测试用例', text: '在 DSH 对话中告诉 AI 测试地址与目标，验证通过的用例会自动显示在这里。' };
    return [
      v('div', { class: 'page-head' }, v('div', { class: 'grow' }, v('h1', null, '测试用例'),
        v('p', { class: 'sub' }, `${projects.length} 个项目 · ${data.total} 条用例`))),
      hasProjects && v(Filters, { current, typed, setKind: this.setKind, setQuery: this.setQuery }),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify([deletionWarnings, deletionErrors]), build: caseDeletionNotice }),
      v('div', { class: 'stack' }, cards.length ? cards : v('div', { class: 'card' }, v(EmptyCases, card))),
      v(CaseSelection, { visibleKeys, trees, scopedProjects: new Set(projects.map((project) => project.id)), update: this.updateSelection }),
    ];
  }
}

function ProjectHeader({ project }) {
  const environment = activeEnvOf(project);
  const settings = () => projectSettings(project.id);
  const base = environment?.base_url || project.base_url || '';
  return v('div', { class: 'card-head project-head' },
    v('div', { class: 'grow' },
      v('div', { class: 'row wrap project-title-row' }, v('h2', null, project.name),
        v(NativeRegion, { class: 'native-inline', version: JSON.stringify([environment?.id, project.environments]),
          build: () => projectEnvPicker(project, environment) }),
        v(NativeRegion, { class: 'native-inline', version: JSON.stringify([environment, project.accounts, activeAccountOf(project, environment)?.id]),
          build: () => projectAccountPicker(project, environment) })),
      v('p', { class: 'sub ellipsis' }, `${base} · 页面 ${project.cases.ui} · 接口 ${project.cases.api}`)),
    project.cases.api > 0 && v(NativeRegion, { class: 'native-inline',
      build: () => loadTestButton('压测', () => [{ project_id: project.id }], { small: true }) }),
    v('a', { class: 'btn sm', href: `/api/projects/${encodeURIComponent(project.id)}/folders/export`, download: '' },
      v(Glyph, { name: 'table' }), '导出测试用例'),
    v('button', { class: 'btn sm icon', 'aria-label': `「${project.name}」设置`, title: '项目设置', onClick: settings }, v(Glyph, { name: 'edit' })));
}

function CaseActions({ item, tree }) {
  const choose = (action) => (event) => { event.stopPropagation(); action(); };
  return v('td', { class: 'actions' },
    v('button', { class: 'btn sm icon', title: '编辑用例', 'aria-label': `编辑用例 ${item.case_id}`,
      onClick: choose(() => editCase(item.project_id, item.case_id)) }, v(Glyph, { name: 'edit' })),
    v('button', { class: 'btn sm icon', title: '移动到文件夹', 'aria-label': `移动用例 ${item.case_id}`,
      disabled: !tree, onClick: choose(() => moveCases([item])) }, v(Glyph, { name: 'folder' })),
    item.kind === 'api' && v(NativeRegion, { class: 'native-inline',
      build: () => loadTestButton('压测', () => [{ project_id: item.project_id, case_ids: [item.case_id] }], { small: true }) }),
    v('button', { class: 'btn sm', title: '只运行这一条', onClick: (event) => {
      event.stopPropagation();
      startRun([runTargetFor(item.project_id, [item.case_id])], event.currentTarget);
    } }, v(Glyph, { name: 'play' }), '运行'),
    v(DeleteCases, { items: [item], small: true }));
}

function CaseRow({ item, tree, update }) {
  const key = keyOf(item);
  const checked = selected.has(key);
  const deps = JSON.parse(item.depends_on || '[]');
  const openDetail = () => caseDrawer(item.project_id, item.case_id);
  return v('tr', { class: 'click' + (checked ? ' selected' : ''), 'data-case': key, onClick: openDetail },
    v('td', null, v('input', { class: 'check', type: 'checkbox', checked, 'aria-label': `选择 ${item.case_id}`,
      onClick: (event) => event.stopPropagation(),
      onChange: (event) => { picked([item], event.currentTarget.checked); update(); },
    })),
    v('td', null, v('button', { class: 'title case-title', type: 'button', 'aria-haspopup': 'dialog',
      onClick: (event) => { event.stopPropagation(); openDetail(); } }, item.title),
    v('div', { class: 'sub mono' }, item.case_id, deps.length ? `　前置 ${deps.join('、')}` : '')),
    v('td', null, v(NativeRegion, { class: 'native-inline', version: item.kind, build: () => kindTag(item.kind) })),
    v('td', { class: 'sub' }, item.module),
    v('td', null, v(NativeRegion, { class: 'native-inline', version: JSON.stringify(item.state), build: () => stateResults(item) })),
    v('td', { class: 'sub num' }, fmtTime(item.last_run_at)),
    v(CaseActions, { item, tree }));
}

function ProjectTable({ project, items, tree, update }) {
  if (!items.length) return tree && v(EmptyCases, { glyph: 'cases', title: '没有符合条件的用例', text: '换一个类型、搜索词或文件夹试试。' });
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.module)) groups.set(item.module, []);
    groups.get(item.module).push(item);
  }
  const checked = items.every((item) => selected.has(keyOf(item)));
  const indeterminate = !checked && items.some((item) => selected.has(keyOf(item)));
  return v('table', { class: 'table' },
    v('thead', null, v('tr', null, v('th', { style: 'width:36px' }, v('input', {
      class: 'check', type: 'checkbox', checked, indeterminate,
      'aria-label': `选择「${project.name}」当前显示的 ${items.length} 条用例`,
      onChange: (event) => { picked(items, event.currentTarget.checked); update(); },
    })), ['用例', '类型', '菜单名', '当前结果', '最近执行'].map((text) => v('th', { key: text }, text)),
    v('th', { class: 'actions' }))),
    v('tbody', null, [...groups].map(([module, rows]) => v(Fragment, { key: module },
      groups.size > 1 && v('tr', { class: 'group' }, v('td', { colSpan: 7 }, `菜单名：${module}`, v('span', { class: 'muted' }, `　${rows.length} 条`))),
      rows.map((item) => v(CaseRow, { key: keyOf(item), item, tree, update }))))));
}

function ProjectCard({ project, items, result, folderId, update, retry, choose }) {
  const { error, data: tree } = result || {};
  const missing = project.missing_secrets || [];
  return v('section', { class: 'card', 'data-project-card': project.id },
    v(ProjectHeader, { project }),
    missing.length > 0 && v('div', { class: 'card-body', style: 'padding-bottom:0' },
      v('div', { class: 'banner' }, v(Glyph, { name: 'lock' }), v('span', null, `缺少凭据 ${missing.join('、')}：依赖它的用例会被阻塞。`),
        v('button', { class: 'btn sm', onClick: () => projectSettings(project.id) }, '去填写'))),
    error && v('div', { class: 'card-body' }, v('div', { class: 'banner bad', role: 'alert' }, v(Glyph, { name: 'warn' }),
      `文件夹加载失败：${error.message}`, v('button', { class: 'btn sm', onClick: retry }, '重试文件夹'))),
    v('div', { class: error ? '' : 'project-folders' },
      tree ? v(FolderTree, { project, tree, selectedId: folderId, choose })
        : !error && v('div', { class: 'folder-tree' }, v('p', { class: 'sub', role: 'status' }, '正在加载文件夹…')),
      v('div', { class: 'folder-content' }, !error && (tree || folderId === ALL_FOLDERS) &&
        v(ProjectFolderTools, { project, tree, folderId, count: items.length }),
      v('div', { class: 'table-scroll', role: 'region', tabIndex: 0, 'aria-label': `${project.name}用例表格` },
        v(ProjectTable, { project, items, tree, update })))));
}

function ProjectFolderTools({ project, tree, folderId, count }) {
  const folder = tree?.folders.find((item) => item.id === folderId);
  return v('div', { class: 'folder-toolbar row wrap' }, v('div', { class: 'grow' },
    v('h3', {}, folderId === ALL_FOLDERS ? '全部用例' : folderPath(tree, folderId)),
    v('p', { class: 'sub' }, `${count} 条用例`)),
  folder && v('button', { class: 'btn sm', onClick: () => folderEditor(project, tree, folder.parent_id, folder) }, v(Glyph, { name: 'edit' }), '编辑文件夹'),
  folderId !== ALL_FOLDERS && v('a', { class: 'btn sm', download: '', title: '包含当前文件夹及全部子文件夹的用例',
    href: `/api/projects/${encodeURIComponent(project.id)}/folders/export?folder_id=${encodeURIComponent(folderId || 'root')}&recursive=true&expected_revision=${encodeURIComponent(tree.revision)}` },
  v(Glyph, { name: 'table' }), '导出文件夹 Excel'),
  v('button', { class: 'btn sm', disabled: !tree, onClick: () => folderEditor(project, tree, folderId === ALL_FOLDERS ? null : folderId) }, v(Glyph, { name: 'plus' }), '新建文件夹'));
}

function DeleteCases({ items, bulk = false, small = false }) {
  const label = bulk ? '删除所选' : '删除用例';
  return v('button', { class: 'btn danger' + (small ? ' sm icon' : ''),
    title: label, 'aria-label': small ? `删除用例 ${items[0].case_id}` : label,
    onClick: (event) => { event.stopPropagation(); deleteCases(items, event.currentTarget, bulk); },
  }, v(Glyph, { name: 'trash' }), !small && label);
}

async function deleteCases(items, button, bulk) {
  const first = items[0];
  const agreed = await confirm({ title: bulk ? `删除所选的 ${items.length} 条用例？` : '删除这条用例？',
    text: bulk ? `将删除所选的 ${items.length} 条用例定义。已有执行记录会保留。`
      : `将删除「${first.title || first.case_id}」（${first.case_id}）的用例定义。已有执行记录会保留。`,
    action: bulk ? '删除所选' : '删除用例', danger: true });
  if (!agreed) return;
  const result = await attempt(() => bulk
    ? deleteSelection('/cases/delete', items, { method: 'POST', body: { items: items.map(({ project_id, case_id }) => ({ project_id, case_id })) } })
    : deleteSelection(`/projects/${encodeURIComponent(first.project_id)}/cases/${encodeURIComponent(first.case_id)}`, items), button);
  if (!result) return;
  selected.clear();
  deletionErrors = result.errors || [];
  deletionWarnings = (result.deleted || []).flatMap((item) => (item.warnings || []).map((message) => ({ ...item, message })));
  const count = (result.deleted || []).length;
  toast(`已删除 ${count} 条用例` + (deletionErrors.length ? `，${deletionErrors.length} 条未删除` : ''), { bad: deletionErrors.length > 0 });
  await refreshShell();
  refresh();
}

function caseDeletionNotice() {
  return [deletionWarnings.length > 0 && h('div', { class: 'banner info', role: 'status' }, icon('warn'),
    h('div', { class: 'grow' }, h('b', {}, '用例已删除，部分关联展示尚未刷新'),
      deletionWarnings.map((item) => h('p', {}, `${item.project_id} / ${item.case_id}：${item.message}`))),
    h('button', { class: 'btn sm icon', 'aria-label': '关闭刷新提示', onClick: () => { deletionWarnings = []; refresh(); } }, icon('x'))),
  deletionErrors.length > 0 && h('div', { class: 'banner bad', role: 'alert' }, icon('warn'),
    h('div', { class: 'grow' }, h('b', {}, '部分用例未删除'),
      deletionErrors.map((error) => h('p', {}, `${error.project_id || ''} / ${error.case_id || ''}：${error.message}`))),
    h('button', { class: 'btn sm icon', 'aria-label': '关闭删除提示', onClick: () => { deletionErrors = []; refresh(); } }, icon('x')))];
}

async function projectSettings(projectId) {
  const source = location.hash;
  let project;
  let platformStore = null;
  try {
    [project, platformStore] = await Promise.all([
      api('/projects/' + projectId),
      api('/platform-accounts').catch(() => null),
    ]);
  } catch (error) { toast(error.message, { bad: true }); return; }
  if (location.hash !== source) return;
  const name = h('input', { class: 'input', value: project.name, id: 'ps-name' });
  const runtime = runtimeFields(project);
  const credentials = credentialControls(project, async () => { await refreshShell(); refresh(); });
  const session = project.session;
  const forget = h('button', { class: 'btn', type: 'button' }, '清除登录态');
  forget.addEventListener('click', async () => {
    const done = await attempt(() => api(`/projects/${projectId}/session`, { method: 'DELETE' }), forget);
    if (done) { toast('已清除登录态'); closeOverlay(); }
  });
  const sessionNode = session?.saved ? h('div', { class: 'row wrap' },
    h('span', { class: 'sub grow' }, `登录态保存于 ${fmtTime(session.saved_at)}`), forget) : null;
  const exportNode = h('details', { class: 'more' }, h('summary', {}, '导出'),
    h('div', { class: 'row wrap', style: 'margin-top:12px' },
      h('a', { class: 'btn', href: `/api/projects/${projectId}/report`, download: '' }, icon('table'), 'Excel 测试报告'),
      h('a', { class: 'btn', href: `/api/projects/${projectId}/postman?part=collection`, download: '' }, icon('api'), 'Postman 集合'),
      h('a', { class: 'btn', href: `/api/projects/${projectId}/postman?part=environment`, download: '' }, 'Postman 环境')));
  const tabs = projectSettingsTabs(project, { runtime, credentials, sessionNode, exportNode, platformStore });

  const save = h('button', { class: 'btn primary', type: 'button' }, '保存');
  save.addEventListener('click', async () => {
    const done = await attempt(async () => {
      const changes = { ...runtime.changes(), ...tabs.changes() };
      if (name.value.trim() !== project.name.trim()) changes.name = name.value.trim();
      await tabs.saveAccounts();
      return Object.keys(changes).length ? api('/projects/' + projectId, { method: 'PATCH', body: changes }) : true;
    }, save);
    if (done) { await refreshShell(); closeOverlay(); toast('已保存'); refresh(); }
  });

  drawer({
    title: '项目设置', subtitle: project.base_url || '未配置地址', wide: true,
    body: [h('div', { class: 'field' }, h('label', { for: 'ps-name' }, '项目名称'), name), tabs.node],
    foot: [h('button', { class: 'btn', type: 'button', onClick: () => closeOverlay() }, '取消'), save],
  });
}

async function caseDrawer(projectId, caseId) {
  const source = location.hash;
  const caseUrl = `/projects/${encodeURIComponent(projectId)}/cases/${encodeURIComponent(caseId)}`;
  let item;
  try { item = await api(caseUrl); } catch (error) { toast(error.message, { bad: true }); return; }
  if (location.hash !== source) return;
  const body = [];
  if (item.depends_on?.length) {
    body.push(h('div', { class: 'banner info' }, icon('link'), h('span', {}, `前置用例：${item.depends_on.join('、')}。运行这条用例时会自动先执行。`)));
  }
  if (item.sync?.file) {
    body.push(h('div', { class: 'banner info' }, icon('folder'), h('span', {}, `来自同步目录：${item.sync.file}` + (item.sync.synced_at ? `，同步于 ${fmtTime(item.sync.synced_at)}` : ''))));
  }
  if (item.kind === 'ui') {
    body.push(h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '回放步骤'),
      h('ol', { class: 'steps' },
        h('li', {}, h('span', { class: 'step-text' }, '打开 ' + item.start_url)),
        (item.steps || []).map((step) => h('li', { class: step.check ? 'is-check' : '' },
          h('span', { class: 'step-text' }, step.check && h('span', { class: 'tag accent' }, '断言'), step.text),
          step.locators?.length > 1 && h('span', { class: 'step-sub' }, `备选定位：${step.locators.slice(1).join(' / ')}`))))));
    if (!item.replayable) body.push(h('div', { class: 'banner' }, icon('warn'), '这条用例没有可回放的步骤。'));
    else body.push(h('div', { class: 'row wrap' }, h('span', { class: 'sub' }, '独立脚本（不依赖 autoSkill）：'),
      ['playwright', 'selenium'].map((engine) => h('a', { class: 'btn sm', download: '', href: `/api${caseUrl}/script?engine=${engine}` },
        engine === 'playwright' ? 'Playwright .py' : 'Selenium .py'))));
  } else {
    const request = item.request;
    body.push(h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '请求'),
      h('div', { class: 'req-line' }, h('span', { class: 'method ' + request.method.toLowerCase() }, request.method), h('span', { class: 'mono' }, request.path)),
      ['headers', 'params', 'json', 'form'].filter((part) => hasRequestValue(request[part])).map((part) => h('div', {},
        h('div', { class: 'sub', style: 'margin:6px 0 4px' }, { headers: '请求头', params: '查询参数', json: '请求体', form: '表单' }[part]),
        h('pre', { class: 'code' }, JSON.stringify(request[part], null, 2))))));
    const rules = item.assertions || {};
    const rows = apiAssertionRows(rules);
    if (rows.length) body.push(h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '断言'),
      h('table', { class: 'table kv' }, h('tbody', {}, rows.map(([label, value]) => h('tr', {}, h('td', { class: 'sub' }, label), h('td', { class: 'mono' }, String(value))))))));
    const extract = Object.entries(item.extract || {});
    if (extract.length) body.push(h('p', { class: 'sub' }, '为后续用例提供变量：' + extract.map(([name, pointer]) => `{{${name}}} ← ${pointer}`).join('，')));
    if (item.traffic === 'resource' || item.traffic === 'static') body.push(h('div', { class: 'banner info' }, icon('info'), '这是「页面资源或静态数据文件可访问」检查，不是业务接口测试。'));
  }
  const run = h('button', { class: 'btn primary' }, icon('play'), '运行这条用例');
  run.addEventListener('click', async () => { const started = await startRun([runTargetFor(projectId, [caseId])], run); if (started) closeOverlay(); });
  const subtitle = `${item.id} · ${item.kind === 'ui' ? '页面用例' : '接口用例'} · 菜单名 ${item.module} · 第 ${item.revision} 版`;
  drawer({ title: item.title, subtitle, body, wide: true,
    foot: [h('button', { class: 'btn', onClick: () => closeOverlay() }, '关闭'), item.replayable && run] });
}

function hasRequestValue(value) {
  return value !== null && value !== undefined && value !== '' && (typeof value !== 'object' || Object.keys(value).length > 0);
}

function apiAssertionRows(rules) {
  const rows = rules.status === null || rules.status === undefined ? [] : [['状态码', rules.status]];
  for (const [pointer, value] of Object.entries(rules.json_equals || {})) rows.push([`字段 ${pointer}`, JSON.stringify(value)]);
  for (const [name, value] of Object.entries(rules.header_contains || {})) rows.push([`响应头 ${name} 包含`, value]);
  for (const value of rules.body_contains || []) rows.push(['响应内容包含', value]);
  if (rules.schema) rows.push(['响应结构', '与录制时一致（字段和类型）']);
  if (rules.max_ms) rows.push(['响应时间不超过', rules.max_ms + ' ms']);
  return rows;
}
