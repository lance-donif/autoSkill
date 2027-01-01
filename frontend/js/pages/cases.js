// Projects and cases: see what exists, run one case or a batch, open a case to read its steps, and view 8-dimension coverage & evidence.
import { Component, h as v } from '../../vendor/preact-10.29.1.js';
import { api, apiUrl, attempt, deleteSelection, fmtNumber, fmtPercent, fmtTime, go, h, href, icon, onChange, refresh, route, scope, scopeQuery, toast } from '../core.js';
import { ALL_FOLDERS, FolderTree, folderEditor, folderPath, folderSelection, moveCases } from '../folders.js';
import { caseProjects, refreshShell, state } from '../shell.js';
import { statePill, stateResults } from '../status-view.js';
import { closeOverlay, confirm, drawer, menuButton, menuItem, moreMenu, preferredHeaded, runButton, startRun } from '../ui.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { EIGHT_METRICS, readMetricDetail } from '../coverage-metrics.js';
import { downloadCases } from './report-controls.js';

const selected = new Map(); // "project/case" -> {project_id, case_id}
const sidebarModeByProject = new Map(); // projectId -> 'folders' | 'execution'
const execNodeSelection = new Map(); // projectId -> node_id | '__all__'
const ALL_EXEC_NODES = '__all__';
const CASE_PAGE_LIMIT = 50;
let kind = '';
let query = '';
let deletionErrors = [];
let deletionWarnings = [];
let handledEntry = '';
let casePagerScope = '';
let caseCursorTrail = [];
onChange(() => { if (route().page !== 'cases') handledEntry = ''; });

const keyOf = (item) => `${item.project_id}/${item.case_id}`;
const selKey = (item) => (item.is_candidate ? `cand:${item.candidate_id}/${item.case_id}` : keyOf(item));
const caseTitles = new Map();
const kindTag = (value) => h('span', { class: 'tag' }, icon(value === 'ui' ? 'globe' : 'api'), value === 'ui' ? '页面' : '接口');
const caseFolder = (tree, id) => (tree && Object.hasOwn(tree.assignments, id) ? folderPath(tree, tree.assignments[id]) : '');
const searchText = (value) => value.trim().toLowerCase().replace(/\s*\/\s*/g, '/');
const isDeterministicCase = (item) => Boolean(item?.deterministic || item?.design_source === 'deterministic' || item?.origin === 'deterministic' || item?.generated_by === 'deterministic');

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
  if (!project.environments?.length) {
    return h('button', { class: 'btn sm', type: 'button', 'aria-label': '配置运行环境', dataset: { projectEnv: project.id },
      onClick: () => projectSettings(project.id, { addEnv: true }) }, icon('globe'), '配置环境');
  }
  const button = h('button', { class: 'btn sm', type: 'button', 'aria-label': '切换运行环境', dataset: { projectEnv: project.id } },
    icon('globe'), activeEnv?.name || '选择环境', icon('chevron'));
  return menuButton(button, (menu, close) => {
    for (const item of project.environments) {
      menu.append(menuItem(`${item.name}${item.is_default ? '（默认）' : ''}`, {
        checked: activeEnv?.id === item.id,
        meta: item.base_url || '',
        onPick: async () => {
          close();
          const saved = await attempt(() => switchContext(project, { environment_id: item.id }), button);
          if (saved) { await refreshShell(); refresh(); }
        },
      }));
    }
    menu.append(h('div', { class: 'menu-sep', role: 'separator' }));
    menu.append(menuItem('编辑当前环境（地址/账号）', {
      glyph: 'edit',
      onPick: () => { close(); void projectSettings(project.id, { envId: activeEnv?.id }); },
    }));
    menu.append(menuItem('新增开发环境', {
      glyph: 'plus',
      onPick: () => { close(); void projectSettings(project.id, { addEnv: true }); },
    }));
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

function pruneStaleFolderSelections(treeEntries) {
  for (const [projectId, result] of treeEntries) {
    const pickedFolder = folderSelection.get(projectId);
    const missing = result.data && pickedFolder && pickedFolder !== ALL_FOLDERS && !result.data.folders.some((f) => f.id === pickedFolder);
    if (missing) folderSelection.delete(projectId);
  }
}

function groupCasesByProject(items, candidates, workspaceIdentity) {
  const byProject = new Map();
  for (const item of [...items, ...candidates]) {
    if (item.title) caseTitles.set(keyOf(item), item.title);
    if (!byProject.has(item.project_id)) byProject.set(item.project_id, []);
    byProject.get(item.project_id).push({ ...item, workspace_identity: workspaceIdentity });
  }
  return byProject;
}

function extractCaseNextCursor(data) {
  if (typeof data?.next_cursor === 'string' && data.next_cursor) return { after_id: data.next_cursor };
  if (data?.next_cursor && typeof data.next_cursor === 'object') {
    const ms = data.next_cursor.cursor_ms ?? data.next_cursor_ms;
    const id = data.next_cursor.cursor_id ?? data.next_cursor_id ?? '';
    return ms != null && ms !== '' ? { cursor_ms: String(ms), cursor_id: String(id) } : null;
  }
  if (data?.next_cursor_id) {
    return data.next_cursor_ms != null && data.next_cursor_ms !== ''
      ? { cursor_ms: String(data.next_cursor_ms), cursor_id: String(data.next_cursor_id) }
      : { after_id: String(data.next_cursor_id) };
  }
  return null;
}

export async function readView({ isCurrent }) {
  const scopeIds = scope().projects;
  const { params } = route();
  const afterId = params.get('after_id') || '';
  const cursorMs = params.get('cursor_ms') || '';
  const cursorId = cursorMs ? (params.get('cursor_id') || '') : '';
  const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
  const limit = Math.max(1, Number(params.get('limit') || CASE_PAGE_LIMIT) || CASE_PAGE_LIMIT);
  const useCursor = Boolean(afterId || cursorMs);
  const caseQueryParams = {
    include_candidates: '1',
    limit,
    ...(useCursor ? { after_id: afterId, cursor_ms: cursorMs, cursor_id: cursorId } : { offset: offset || '' }),
  };
  const knownProjects = state.allProjects.length
    ? (scopeIds.length ? state.allProjects.filter((project) => scopeIds.includes(project.id)) : state.allProjects)
    : [];
  const prefetchedTrees = new Map();
  const prefetchedCov = new Map();
  for (const project of knownProjects) {
    prefetchedTrees.set(
      project.id,
      api(`/projects/${encodeURIComponent(project.id)}/folders`)
        .then((tree) => [project.id, { data: tree }])
        .catch((error) => [project.id, { error }]),
    );
    prefetchedCov.set(
      project.id,
      api(`/projects/${encodeURIComponent(project.id)}/coverage/matrix?summary_only=1`)
        .then((cov) => [project.id, cov])
        .catch(() => [project.id, null]),
    );
  }
  const [data, allPublished] = await Promise.all([api(`/cases${scopeQuery(caseQueryParams)}`), caseProjects()]);
  if (isCurrent() && [...selected.values()].some((item) => item.workspace_identity !== data.workspace_identity)) {
    selected.clear();
    folderSelection.clear();
    execNodeSelection.clear();
  }
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const candProjIds = new Set(candidates.map((item) => item.project_id));
  const available = state.allProjects.length
    ? state.allProjects.filter((project) => (project.cases?.total > 0) || candProjIds.has(project.id))
    : allPublished;
  const projects = scopeIds.length ? available.filter((project) => scopeIds.includes(project.id)) : available;
  const [treeEntries, coverageEntries] = await Promise.all([
    Promise.all(projects.map((project) => (
      prefetchedTrees.get(project.id)
      || api(`/projects/${encodeURIComponent(project.id)}/folders`)
        .then((tree) => [project.id, { data: tree }])
        .catch((error) => [project.id, { error }])
    ))),
    Promise.all(projects.map((project) => (
      prefetchedCov.get(project.id)
      || api(`/projects/${encodeURIComponent(project.id)}/coverage/matrix?summary_only=1`)
        .then((cov) => [project.id, cov])
        .catch(() => [project.id, null])
    ))),
  ]);
  if (!isCurrent()) return null;
  pruneStaleFolderSelections(treeEntries);
  const scopeKey = `${data.workspace_identity || ''}|${scopeIds.join(',')}|${limit}`;
  if (casePagerScope !== scopeKey || (!useCursor && offset === 0)) {
    casePagerScope = scopeKey;
    caseCursorTrail = [];
  }
  const pagination = {
    limit,
    offset,
    total: Number(data.total ?? 0),
    count: (data.items || []).length,
    useCursor,
    current: useCursor ? { after_id: afterId || null, cursor_ms: cursorMs || null, cursor_id: cursorId || null } : null,
    next: extractCaseNextCursor(data),
    params: Object.fromEntries(params),
  };
  return {
    data,
    projects,
    byProject: groupCasesByProject(data.items || [], candidates, data.workspace_identity),
    initialTrees: new Map(treeEntries),
    coverageByProject: new Map(coverageEntries),
    hasProjects: !!available.length,
    candidateTotal: candidates.length,
    settings: params.get('settings'),
    pagination,
  };
}

function picked(items, on) {
  for (const item of items) {
    const key = selKey(item);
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

function EmptyCases({ title, glyph = 'folder' }) {
  return v('div', { class: 'empty' }, v('div', { class: 'art' }, v(Glyph, { name: glyph })),
    v('h3', null, title));
}

function Filters({ current, typed, setKind, setQuery }) {
  return v('div', { class: 'page-actions case-filters' },
    v('div', { class: 'seg', role: 'group', 'aria-label': '用例类型' },
      [['', '全部'], ['ui', '页面'], ['api', '接口']].map(([value, label]) =>
        v('button', { key: value, 'aria-pressed': String(current === value), onClick: () => setKind(value) }, label))),
    v('input', { class: 'input', type: 'search', placeholder: '搜索用例', value: typed,
      'aria-label': '搜索用例', onInput: (event) => setQuery(event.currentTarget.value) }));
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
  const cands = items.filter((item) => item.is_candidate);
  const published = items.filter((item) => !item.is_candidate);
  const grouped = targets(items, runTargetFor);
  const hidden = items.filter((item) => !visibleKeys.has(selKey(item)));
  const scopeReady = published.every((item) => !scopedProjects.has(item.project_id) || !!trees.get(item.project_id)?.data);
  const version = JSON.stringify([published.map(keyOf), scopeReady]);
  return v('div', { class: 'select-bar' },
    v('span', { class: 'grow' }, v('b', null, `已选 ${items.length} 条用例`), grouped.length > 1 ? ` · ${grouped.length} 个项目` : '',
      hidden.length > 0 && v('span', { class: 'muted' }, `　其中 ${hidden.length} 条不在当前显示范围，运行所选仍会包含它们。`)),
    hidden.length > 0 && v('button', { class: 'btn', onClick: (event) => clearSelection(hidden, update, event.currentTarget) }, `清除隐藏的 ${hidden.length} 条`),
    v('button', { class: 'btn ghost', onClick: (event) => clearSelection(null, update, event.currentTarget) }, '清除'),
    v(DeleteCases, { items }),
    published.length > 0 && v('button', { class: 'btn', disabled: !scopeReady, onClick: () => moveCases(published) }, v(Glyph, { name: 'folder' }), '移动到文件夹'),
    published.length > 0 && v(NativeRegion, { class: 'native-inline', version, build: () =>
      runButton(`运行所选 ${published.length} 条`, () => targets(published, runTargetFor),
        { disabled: !scopeReady, title: scopeReady ? '运行所有勾选的用例，包含当前筛选隐藏的用例' : '文件夹范围尚未加载，请刷新后再运行' }) }));
}

function handleSettingsEntry(settings) {
  const entry = settings ? `settings:${settings}` : '';
  if (entry === handledEntry) return;
  handledEntry = entry;
  if (settings && !document.querySelector('#layer [role="dialog"]')) {
    void projectSettings(settings);
  }
}

export class View extends Component {
  state = { trees: this.props.initialTrees || new Map(), execTrees: new Map(), query, kind };
  requests = new Map();
  execRequests = new Map();

  componentDidMount() { this.updateWorkspace(null); }
  componentDidUpdate(previous) { this.updateWorkspace(previous); }
  componentWillUnmount() { this.abortPendingRequests(); }

  abortPendingRequests() {
    for (const request of this.requests.values()) request.abort();
    this.requests.clear();
    for (const request of this.execRequests.values()) request.abort();
    this.execRequests.clear();
  }

  syncProjectTrees(projects, initialTrees) {
    this.abortPendingRequests();
    const nextTrees = initialTrees ? new Map(initialTrees) : new Map();
    this.setState({ trees: nextTrees, execTrees: new Map() });
    for (const project of projects) {
      if (!nextTrees.has(project.id)) void this.loadTree(project);
      if (sidebarModeByProject.get(project.id) === 'execution') void this.loadExecutionTree(project);
    }
  }

  updateWorkspace(previous) {
    const { data, projects, initialTrees, settings } = this.props;
    if (previous && previous.data !== data) {
      this.syncProjectTrees(projects, initialTrees);
    }
    handleSettingsEntry(settings);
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

  async loadExecutionTree(project) {
    this.execRequests ||= new Map();
    this.execRequests.get(project.id)?.abort();
    const request = new AbortController();
    this.execRequests.set(project.id, request);
    let result;
    try { result = { data: await api(`/projects/${encodeURIComponent(project.id)}/execution-tree`, { signal: request.signal }) }; }
    catch (error) { result = { error }; }
    if (request.signal.aborted) return;
    this.execRequests.delete(project.id);
    this.setState(({ execTrees }) => ({ execTrees: new Map(execTrees || []).set(project.id, result) }));
  }

  setSidebarMode = (project, mode) => {
    sidebarModeByProject.set(project.id, mode);
    if (mode === 'execution' && !this.state.execTrees?.get(project.id)?.data) {
      void this.loadExecutionTree(project);
    }
    this.forceUpdate();
  };

  setQuery = (value) => {
    query = value;
    this.setState({ query: value });
  };

  setKind = (value) => {
    kind = value;
    this.setState({ kind: value });
  };

  updateSelection = () => this.forceUpdate();

  render({ data, projects, byProject, coverageByProject, hasProjects, candidateTotal = 0, pagination }, { trees, execTrees, query: typed, kind: current }) {
    const search = searchText(typed);
    const visibleKeys = new Set();
    const cards = projects.map((project) => {
      const result = trees.get(project.id);
      const tree = result?.data;
      const sidebarMode = sidebarModeByProject.get(project.id) || 'folders';
      const execResult = execTrees?.get(project.id);
      const execTree = execResult?.data;
      const folderId = folderSelection.get(project.id) ?? ALL_FOLDERS;
      const execNodeId = execNodeSelection.get(project.id) ?? ALL_EXEC_NODES;
      const allowedExecCases = sidebarMode === 'execution' && execNodeId !== ALL_EXEC_NODES
        ? collectExecutionNodeCaseIds(execTree?.tree || [], execNodeId)
        : null;
      const allItems = byProject.get(project.id) || [];
      const candidateCount = allItems.filter((item) => item.is_candidate).length;
      const items = allItems.filter((item) => {
        if (sidebarMode === 'execution') {
          if (allowedExecCases && !allowedExecCases.has(item.case_id)) return false;
          return matchesCaseFilter(item, tree, ALL_FOLDERS, current, search);
        }
        return matchesCaseFilter(item, tree, folderId, current, search);
      });
      for (const item of items) visibleKeys.add(selKey(item));
      return v(ProjectCard, {
        key: project.id,
        project,
        items,
        candidateCount,
        coverage: coverageByProject?.get(project.id) || null,
        result,
        folderId,
        sidebarMode,
        execResult,
        execNodeId,
        setSidebarMode: (mode) => this.setSidebarMode(project, mode),
        retryExecTree: () => this.loadExecutionTree(project),
        chooseExecNode: (nodeId) => { execNodeSelection.set(project.id, nodeId); this.forceUpdate(); },
        update: this.updateSelection,
        retry: () => this.loadTree(project),
        choose: (id) => { folderSelection.set(project.id, id); this.forceUpdate(); },
      });
    });
    const card = hasProjects ? { title: '暂无匹配项目' } : { glyph: 'spark', title: '暂无测试用例' };
    return [
      v('div', { class: 'page-head' },
        v('div', { class: 'page-heading' }, v('h1', null, '测试用例'), v('span', { class: 'tag' }, data.total),
          candidateTotal > 0 && v('span', { class: 'tag' }, `${candidateTotal} 条待验真`)),
        hasProjects && v(Filters, { current, typed, setKind: this.setKind, setQuery: this.setQuery })),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify([deletionWarnings, deletionErrors]), build: caseDeletionNotice }),
      v('div', { class: 'stack' }, cards.length ? cards : v('div', { class: 'card' }, v(EmptyCases, card))),
      pagination && v(CasesPager, { pagination }),
      v(CaseSelection, { visibleKeys, trees, scopedProjects: new Set(projects.map((project) => project.id)), update: this.updateSelection }),
    ];
  }
}

function CasesPager({ pagination }) {
  const { limit, offset, total, count, useCursor, current, next, params } = pagination;
  const canPrev = useCursor || offset > 0;
  const canNext = Boolean(next) || (!useCursor && offset + limit < total);
  if (!canPrev && !canNext) return null;
  const jump = (patch) => go('cases', { ...params, ...patch });
  const onPrev = () => {
    if (!useCursor) { jump({ offset: Math.max(0, offset - limit) || null, after_id: null, cursor_ms: null, cursor_id: null }); return; }
    const back = caseCursorTrail.pop() || {};
    jump({ offset: null, after_id: back.after_id || null, cursor_ms: back.cursor_ms || null, cursor_id: back.cursor_id || null });
  };
  const onNext = () => {
    if (!next) { jump({ offset: offset + limit, after_id: null, cursor_ms: null, cursor_id: null }); return; }
    caseCursorTrail.push(current || {});
    jump({ offset: null, after_id: next.after_id || null, cursor_ms: next.cursor_ms || null, cursor_id: next.cursor_id || null });
  };
  return v('nav', { class: 'card card-body row', 'aria-label': '测试用例分页', style: 'justify-content:flex-end;gap:8px;margin-top:12px' },
    v('span', { class: 'sub num' }, useCursor ? `本页 ${count} 条 / 共 ${total} 条` : `${offset + 1}–${Math.min(offset + limit, total)} / ${total}`),
    v('button', { type: 'button', class: 'btn sm', disabled: !canPrev, onClick: onPrev }, '上一页'),
    v('button', { type: 'button', class: 'btn sm', disabled: !canNext, onClick: onNext }, '下一页'));
}

function matchesCaseFilter(item, tree, folderId, current, search) {
  const folder = tree?.assignments[item.case_id] || '';
  if (folderId !== ALL_FOLDERS && (!tree || folderId !== folder)) return false;
  if (current && item.kind !== current) return false;
  if (!search) return true;
  const place = caseFolder(tree, item.case_id);
  return searchText([item.case_id, item.title, item.module, item.feature_id, item.scenario_id, place].join(' ')).includes(search);
}

class MoreMenu extends Component {
  build = (menu, close) => this.props.build(menu, close);

  render({ label, floating }) {
    return v(NativeRegion, { class: 'native-inline', version: label, build: () => moreMenu(label, this.build, floating) });
  }
}

function ProjectHeader({ project, candidateCount = 0 }) {
  const environment = activeEnvOf(project);
  const base = environment?.base_url || project.base_url || '';
  const apiCases = project.cases.api;
  const count = project.cases.ui + apiCases;
  const countText = count > 0
    ? (candidateCount > 0 ? `${count} 条 · ${candidateCount} 条待验真` : `${count} 条`)
    : `${candidateCount} 条待验真`;
  return v('div', { class: 'card-head project-head' },
    v('div', { class: 'row grow project-title-row' }, v('h2', { class: 'ellipsis', title: project.name }, project.name),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify([environment?.id, project.environments]),
        build: () => projectEnvPicker(project, environment) }),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify([environment, project.accounts, activeAccountOf(project, environment)?.id]),
        build: () => projectAccountPicker(project, environment) }),
      v('span', { class: 'sub ellipsis', title: base }, base ? `${base} · ${countText}` : countText)),
    v('button', { class: 'btn sm icon', 'aria-label': `「${project.name}」设置`, title: '项目设置',
      onClick: () => projectSettings(project.id) }, v(Glyph, { name: 'edit' })),
    v(MoreMenu, { label: '项目更多操作', build: (menu, close) => {
      menu.append(h('a', { class: 'menu-item', role: 'menuitem', download: '', onClick: close,
        href: apiUrl(`/projects/${encodeURIComponent(project.id)}/report?part=markdown`) }, icon('list'), '下载测试报告 (.md)'));
      menu.append(h('a', { class: 'menu-item', role: 'menuitem', download: '', onClick: close,
        href: apiUrl(`/projects/${encodeURIComponent(project.id)}/report?part=bugs`) }, icon('warn'), '下载 Bug 清单 (.md)'));
    } }));
}

function ProjectCoverageStrip({ project, coverage }) {
  if (!coverage) return null;
  const summary = coverage.summary || {};
  const designed = summary.designed_count ?? summary.cases_designed ?? summary.cases_total ?? 0;
  const executed = summary.executed_count ?? summary.cases_executed ?? 0;
  const passed = summary.passed_count ?? summary.cases_passed ?? 0;
  const blocked = coverage.blocked?.count ?? summary.blocked_count ?? 0;
  const unverified = coverage.unverified?.count ?? summary.unverified_count ?? 0;
  const excluded = coverage.excluded?.count ?? summary.excluded_count ?? 0;
  const complete = summary.evidence_complete_count ?? 0;
  const total = summary.cases_total ?? 0;
  return v('div', { class: 'card-body row wrap', style: 'gap:8px;padding-top:10px;padding-bottom:10px;border-bottom:1px solid var(--line);align-items:center' },
    EIGHT_METRICS.map((spec) => {
      const m = readMetricDetail(coverage, spec.aliases);
      const val = m.denominator === 0 ? '不适用' : (m.unknown || m.rate === null ? '未知' : fmtPercent(m.rate));
      return v('span', { key: spec.key, class: 'tag' }, `${spec.label} ${val}`);
    }),
    v('span', { class: 'tag' }, `设计 ${fmtNumber(designed)}`),
    v('span', { class: 'tag' }, `执行 ${fmtNumber(executed)}`),
    v('span', { class: 'status pass' }, `通过 ${fmtNumber(passed)}`),
    v('span', { class: 'tag accent' }, `证据完整 ${fmtNumber(complete)}/${fmtNumber(total)}`),
    blocked > 0 && v('span', { class: 'status blocked' }, `阻塞 ${fmtNumber(blocked)}`),
    unverified > 0 && v('span', { class: 'status idle' }, `待核实 ${fmtNumber(unverified)}`),
    excluded > 0 && v('span', { class: 'tag' }, `排除 ${fmtNumber(excluded)}`),
    v('a', { class: 'card-link', style: 'margin-left:auto', href: href('coverage', { project: project.id }) }, '覆盖矩阵', v(Glyph, { name: 'right' })));
}

const CANDIDATE_STATUS = {
  blocked: ['blocked', '验真阻塞', 'info'],
  failed: ['fail', '验真未通过', 'x'],
  pending: ['idle', '待验真', 'info'],
};

function candidatePill(item) {
  const [cls, text, glyph] = CANDIDATE_STATUS[item.candidate_status] || CANDIDATE_STATUS.pending;
  return h('span', { class: `status ${cls}`, title: item.unpublished_reason || text }, icon(glyph), text);
}

function CaseActions({ item, tree }) {
  return v('td', { class: 'actions case-actions', onClick: (event) => event.stopPropagation() },
    v('div', { class: 'row-action-controls' },
      v('button', { class: 'btn primary sm', title: '只运行这一条', onClick: (event) => {
        startRun([runTargetFor(item.project_id, [item.case_id])], event.currentTarget);
      } }, v(Glyph, { name: 'play' }), '运行'),
      v(MoreMenu, { label: `更多操作 ${item.case_id}`, floating: true, build: (menu, close) => {
        const pick = (action) => () => { close(); action(); };
        const move = menuItem('移动到文件夹', { glyph: 'folder', onPick: pick(() => moveCases([item])) });
        move.disabled = !tree;
        menu.append(menuItem('编辑', { glyph: 'edit', onPick: pick(() => {
          void import('../case-editor.js').then(({ editCase }) => editCase(item.project_id, item.case_id));
        }) }), move);
        menu.append(h('div', { class: 'menu-sep', role: 'separator' }),
          menuItem('删除', { glyph: 'trash', onPick: pick(() => deleteCases([item], null, false)) }));
      } })));
}

function CaseEvidenceTags({ evidence }) {
  if (!evidence || evidence.execution === 'not_run') return null;
  return [
    v('span', { class: 'tag', title: '独立断言通过数 / 总断言数' }, `断言 ${evidence.assertions_passed}/${evidence.assertions_total}`),
    evidence.cold_replay && v('span', { class: 'tag accent', title: '已通过无模型冷启动回放' }, '冷启回放'),
    evidence.evidence_complete && v('span', { class: 'tag accent', title: '结构化执行与断言证据完整' }, '证据完整'),
    evidence.stale_evidence && v('span', { class: 'tag', title: '用例版本已升级，旧证据不再有效' }, '证据过期'),
  ];
}

function renderCaseRowVerdict(item, evidence) {
  if (item.is_candidate) return candidatePill(item);
  if (evidence?.execution === 'unverified') {
    return statePill('unverified', '', evidence.stale_evidence ? '证据过期' : '未验证');
  }
  if (evidence?.execution === 'blocked') {
    return statePill('blocked', '', '受阻');
  }
  return stateResults(item);
}

function CaseRow({ item, evidence, tree, update }) {
  const key = keyOf(item);
  const checked = selected.has(selKey(item));
  const openDetail = () => caseDrawer(item.project_id, item.case_id, item.last_run_at, item.is_candidate ? item : null, evidence);
  const statusVersion = item.is_candidate
    ? `${item.candidate_status}:${item.unpublished_reason || ''}`
    : JSON.stringify([item.state, evidence?.execution, evidence?.stale_evidence]);
  return v('tr', { class: checked ? 'selected' : '', 'data-case': key, ...(item.is_candidate ? { 'data-candidate': item.candidate_id } : {}), onClick: openDetail },
    v('td', null, v('input', { class: 'check', type: 'checkbox', checked,
      'aria-label': item.is_candidate ? `选择待验真候选 ${item.case_id}` : `选择 ${item.case_id}`,
      onClick: (event) => event.stopPropagation(),
      onChange: (event) => { picked([item], event.currentTarget.checked); update(); },
    })),
    v('td', null, v('button', { class: 'title case-title', type: 'button', 'aria-haspopup': 'dialog',
      onClick: (event) => { event.stopPropagation(); openDetail(); } }, item.title),
    v('div', { class: 'row wrap', style: 'gap:6px' },
      v('span', { class: 'sub mono' }, item.case_id),
      item.feature_id && v('span', { class: 'tag', title: '功能 ID' }, item.feature_id),
      item.scenario_id && v('span', { class: 'tag', title: '场景 ID' }, item.scenario_id),
      isDeterministicCase(item) && v('span', { class: 'tag accent', title: '确定性生成用例' }, '确定性'),
      item.is_candidate ? v('span', { class: 'tag' }, '待验真') : v(CaseEvidenceTags, { evidence })),
    item.is_candidate && item.unpublished_reason && v('div', { class: 'sub ellipsis', title: item.unpublished_reason }, item.unpublished_reason)),
    v('td', null, v(NativeRegion, { class: 'native-inline', version: item.kind, build: () => kindTag(item.kind) })),
    v('td', null, v(NativeRegion, { class: 'native-inline', version: statusVersion,
      build: () => renderCaseRowVerdict(item, evidence) })),
    v(CaseActions, { item, tree }));
}

function ProjectTable({ project, items, evidenceByCase, tree, update }) {
  if (!items.length) return tree && v(EmptyCases, { glyph: 'cases', title: '暂无匹配用例' });
  const checked = items.length > 0 && items.every((item) => selected.has(selKey(item)));
  const indeterminate = !checked && items.some((item) => selected.has(selKey(item)));
  return v('table', { class: 'table' },
    v('thead', null, v('tr', null, v('th', { class: 'case-check' }, v('input', {
      class: 'check', type: 'checkbox', checked, indeterminate, disabled: !items.length,
      'aria-label': `选择「${project.name}」当前显示的 ${items.length} 条用例`,
      onChange: (event) => { picked(items, event.currentTarget.checked); update(); },
    })), ['用例名称', '类型', '最近结果', '操作'].map((text) => v('th', { key: text, class: text === '操作' ? 'actions' : undefined }, text)))),
    v('tbody', null, items.map((item) => v(CaseRow, {
      key: item.is_candidate ? `cand:${item.candidate_id}/${item.case_id}` : keyOf(item),
      item,
      evidence: evidenceByCase.get(item.case_id) || null,
      tree,
      update,
    }))));
}

function buildEvidenceIndex(coverage) {
  const list = coverage?.summary?.cases_evidence || coverage?.evidence?.structured || [];
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const ev of list) {
    if (ev?.case_id) map.set(ev.case_id, ev);
  }
  return map;
}

function collectSubtreeCases(node, out) {
  if (!node) return;
  for (const leaf of node.cases || []) {
    const cid = typeof leaf === 'string' ? leaf : leaf?.case_id;
    if (cid) out.add(cid);
  }
  for (const child of node.children || []) {
    collectSubtreeCases(child, out);
  }
}

function collectExecutionNodeCaseIds(nodes, targetNodeId) {
  const out = new Set();
  const find = (list) => {
    for (const node of list || []) {
      if (node.node_id === targetNodeId) {
        collectSubtreeCases(node, out);
        return true;
      }
      if (find(node.children)) return true;
    }
    return false;
  };
  find(nodes);
  return out;
}

function ExecutionTree({ project, data, selectedId, choose }) {
  if (data && data.has_step_evidence === false) {
    return v('nav', { class: 'folder-tree', 'aria-label': `${project.name}执行路径树` },
      v('p', { class: 'sub', style: 'padding:8px', role: 'status' }, '暂无步骤级执行证据，当前数据不构成父子执行树。'));
  }
  const nodes = Array.isArray(data?.tree) ? data.tree : [];
  const totalCases = data?.summary?.total_cases ?? 0;
  const renderNode = (node, depth) => [
    v('div', { key: node.node_id, class: 'folder-row', style: `padding-inline-start:${Math.min(depth, 6) * 12}px` },
      v('button', {
        class: `folder-item${selectedId === node.node_id ? ' selected' : ''}`,
        type: 'button',
        'data-exec-node-id': node.node_id,
        'aria-pressed': String(selectedId === node.node_id),
        title: `${node.label}${node.route_pattern ? ` (${node.route_pattern})` : ''}`,
        onClick: () => choose(node.node_id),
      },
      v('span', { class: 'tag', style: 'font-size:10px;padding:1px 4px' }, node.node_kind || 'page'),
      v('span', { class: 'grow ellipsis' }, node.label || node.node_id),
      node.anomaly && v('span', { class: 'tag', style: 'font-size:10px;padding:1px 4px', title: node.anomaly }, node.anomaly),
      node.status && v('span', { class: 'sub num', title: `状态: ${node.status}` }, node.status),
      v('span', { class: 'sub num', title: `被 ${node.reused_by_count} 条下游用例复用` }, `共用 · ${node.reused_by_count}`))),
    ...(node.children || []).flatMap((child) => renderNode(child, depth + 1)),
  ];
  return v('nav', { class: 'folder-tree', 'aria-label': `${project.name}执行路径树` },
    v('div', { class: 'folder-row' },
      v('button', {
        class: `folder-item${selectedId === ALL_EXEC_NODES ? ' selected' : ''}`,
        type: 'button',
        'aria-pressed': String(selectedId === ALL_EXEC_NODES),
        onClick: () => choose(ALL_EXEC_NODES),
      }, v(Glyph, { name: 'list' }), v('span', { class: 'grow ellipsis' }, '全部路径'), v('span', { class: 'sub num' }, totalCases))),
    nodes.length > 0
      ? nodes.flatMap((node) => renderNode(node, 0))
      : v('p', { class: 'sub', style: 'padding:8px' }, '暂无共享路径节点'));
}

function ProjectCard({ project, items, candidateCount, coverage, result, folderId, sidebarMode = 'folders', execResult, execNodeId = ALL_EXEC_NODES, setSidebarMode, retryExecTree, chooseExecNode, update, retry, choose }) {
  const { error, data: tree } = result || {};
  const missing = project.missing_secrets || [];
  const evidenceByCase = buildEvidenceIndex(coverage);
  const modeSwitcher = setSidebarMode && v('div', { class: 'row', style: 'gap:4px;padding:8px 8px 4px;border-bottom:1px solid var(--line)' },
    v('button', {
      class: `btn sm${sidebarMode === 'folders' ? ' primary' : ''}`,
      type: 'button',
      'aria-pressed': String(sidebarMode === 'folders'),
      onClick: () => setSidebarMode('folders'),
    }, '业务目录'),
    v('button', {
      class: `btn sm${sidebarMode === 'execution' ? ' primary' : ''}`,
      type: 'button',
      'aria-pressed': String(sidebarMode === 'execution'),
      onClick: () => setSidebarMode('execution'),
    }, '执行树'));
  const sidebarBody = sidebarMode === 'execution'
    ? (execResult?.data
      ? v(ExecutionTree, { project, data: execResult.data, selectedId: execNodeId, choose: chooseExecNode })
      : (execResult?.error
        ? v('div', { class: 'folder-tree' }, v('p', { class: 'sub' }, `执行树加载失败：${execResult.error.message}`),
          v('button', { class: 'btn sm', onClick: retryExecTree }, '重试'))
        : v('div', { class: 'folder-tree' }, v('p', { class: 'sub', role: 'status' }, '正在加载执行树…'))))
    : (tree ? v(FolderTree, { project, tree, selectedId: folderId, choose })
      : !error && v('div', { class: 'folder-tree' }, v('p', { class: 'sub', role: 'status' }, '正在加载文件夹…')));
  return v('section', { class: 'card', 'data-project-card': project.id },
    v(ProjectHeader, { project, candidateCount }),
    v(ProjectCoverageStrip, { project, coverage }),
    missing.length > 0 && v('div', { class: 'card-body', style: 'padding-bottom:0' },
      v('div', { class: 'banner' }, v(Glyph, { name: 'lock' }), v('span', null, `缺少凭据 ${missing.join('、')}：依赖它的用例会被阻塞。`),
        v('button', { class: 'btn sm', onClick: () => projectSettings(project.id) }, '去填写'))),
    error && sidebarMode === 'folders' && v('div', { class: 'card-body' }, v('div', { class: 'banner bad', role: 'alert' }, v(Glyph, { name: 'warn' }),
      `文件夹加载失败：${error.message}`, v('button', { class: 'btn sm', onClick: retry }, '重试文件夹'))),
    v('div', { class: error && sidebarMode === 'folders' ? '' : 'project-folders' },
      v('div', { class: 'sidebar-pane', style: 'display:flex;flex-direction:column;min-width:0' }, modeSwitcher, sidebarBody),
      v('div', { class: 'folder-content' }, sidebarMode === 'folders' && !error && (tree || folderId === ALL_FOLDERS) &&
        v(ProjectFolderTools, { project, tree, folderId, count: items.length, items }),
      v('div', { class: 'table-scroll', role: 'region', tabIndex: 0, 'aria-label': `${project.name}用例表格` },
        v(ProjectTable, { project, items, evidenceByCase, tree, update })))));
}

function ProjectFolderTools({ project, tree, folderId, count, items = [] }) {
  const folder = tree?.folders.find((item) => item.id === folderId);
  const runnable = items.filter((item) => !item.is_candidate);
  const version = JSON.stringify([folderId, runnable.map(keyOf)]);
  return v('div', { class: 'folder-toolbar row wrap' }, v('div', { class: 'grow' },
    v('h3', {}, folderId === ALL_FOLDERS ? '全部用例' : folderPath(tree, folderId)),
    v('p', { class: 'sub' }, `${count} 条用例`)),
  runnable.length > 0 && v(NativeRegion, { class: 'native-inline', version, build: () =>
    runButton(folder ? `运行此目录 (${runnable.length})` : `运行全部 (${runnable.length})`, () => targets(runnable, runTargetFor),
      { small: true, primary: true, title: folder ? `顺序运行「${folderPath(tree, folderId)}」下的 ${runnable.length} 条用例` : `运行当前列表中的 ${runnable.length} 条用例` }) }),
  folder && v('button', { class: 'btn sm', onClick: () => folderEditor(project, tree, folder.parent_id, folder) }, v(Glyph, { name: 'edit' }), '编辑文件夹'),
  v('button', { class: 'btn sm', disabled: !tree, onClick: () => folderEditor(project, tree, folderId === ALL_FOLDERS ? null : folderId) }, v(Glyph, { name: 'plus' }), '新建文件夹'));
}

function DeleteCases({ items }) {
  return v('button', { class: 'btn danger', onClick: (event) => deleteCases(items, event.currentTarget, true) },
    v(Glyph, { name: 'trash' }), '删除所选');
}

async function performCaseDeletions(_cands, library, bulk) {
  const out = { deleted: [], errors: [] };
  if (library.length) {
    const res = library.length > 1 || bulk
      ? await deleteSelection('/cases/delete', library, { method: 'POST', body: { items: library.map(({ project_id, case_id }) => ({ project_id, case_id })) } })
      : await deleteSelection(`/projects/${encodeURIComponent(library[0].project_id)}/cases/${encodeURIComponent(library[0].case_id)}`, library);
    if (!res) return null;
    out.deleted.push(...(res.deleted || []));
    out.errors.push(...(res.errors || []));
  }
  return out;
}

async function deleteCases(items, button, bulk) {
  const first = items[0];
  const agreed = await confirm({
    title: bulk ? `删除所选的 ${items.length} 条用例？` : '删除这条用例？',
    text: bulk ? `将删除所选的 ${items.length} 条用例定义。已有执行记录会保留。`
      : `将删除「${first.title || first.case_id}」（${first.case_id}）的用例定义。已有执行记录会保留。`,
    action: bulk ? '删除所选' : '删除用例',
    danger: true,
  });
  if (!agreed) return;
  const cands = items.filter((item) => item.is_candidate);
  const library = items.filter((item) => !item.is_candidate);
  const result = await attempt(() => performCaseDeletions(cands, library, bulk), button);
  if (!result) return;
  selected.clear();
  deletionErrors = result.errors || [];
  deletionWarnings = (result.deleted || []).flatMap((item) => (item.warnings || []).map((message) => ({ ...item, message })));
  const count = (result.deleted || []).length;
  const errSuffix = deletionErrors.length ? `，${deletionErrors.length} 条未删除` : '';
  toast(`已删除 ${count} 条用例${errSuffix}`, { bad: deletionErrors.length > 0 });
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

async function projectSettings(projectId, options = {}) {
  const source = location.hash;
  let project;
  let platformStore = null;
  let settingsMod;
  try {
    [settingsMod, project, platformStore] = await Promise.all([
      import('../project-settings.js'),
      api(`/projects/${projectId}`),
      api('/platform-accounts').catch(() => null),
    ]);
  } catch (error) { toast(error.message, { bad: true }); return; }
  if (location.hash !== source) return;
  const { runtimeFields, projectSettingsTabs, credentialControls } = settingsMod;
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
  const excelBtn = h('button', { class: 'btn', type: 'button' }, icon('table'), 'Excel 测试报告');
  excelBtn.addEventListener('click', () => attempt(() => downloadCases(projectId), excelBtn));
  const exportNode = h('details', { class: 'more' }, h('summary', {}, '导出'),
    h('div', { class: 'row wrap', style: 'margin-top:12px' },
      excelBtn));
  const tabs = projectSettingsTabs(project, { runtime, credentials, sessionNode, exportNode, platformStore, initialEnvId: options.envId, addEnv: options.addEnv });

  const save = h('button', { class: 'btn primary', type: 'button' }, '保存');
  save.addEventListener('click', async () => {
    const done = await attempt(async () => {
      const changes = { ...runtime.changes(), ...tabs.changes() };
      if (name.value.trim() !== project.name.trim()) changes.name = name.value.trim();
      await tabs.saveAccounts();
      return Object.keys(changes).length ? api(`/projects/${projectId}`, { method: 'PATCH', body: changes }) : true;
    }, save);
    if (done) { await refreshShell(); closeOverlay(); toast('已保存'); refresh(); }
  });

  drawer({
    title: '项目设置', subtitle: project.base_url || '未配置地址', wide: true,
    body: [h('div', { class: 'field' }, h('label', { for: 'ps-name' }, '项目名称'), name), tabs.node],
    foot: [h('button', { class: 'btn', type: 'button', onClick: () => closeOverlay() }, '取消'), save],
  });
}

const NAV_VERBS = new Set(['打开', '刷新页面', '新建标签页', '切换标签页', '关闭标签页', '跟随新窗口或关闭返回']);
const STEP_VERB_RE = /^(打开|刷新页面|点击|双击|悬停|输入|逐字输入|按键|勾选|取消勾选|选择|等待出现|等待消失|新建标签页|切换标签页|关闭标签页|跟随新窗口或关闭返回|识别验证码并填入)\s+(.*)$/;

function resolveStartUrl(projectId, rawUrl) {
  if (!rawUrl || /^https?:\/\//i.test(rawUrl) || rawUrl.includes('{{')) return rawUrl || '';
  const project = state.projects.find((item) => item.id === projectId) || state.allProjects.find((item) => item.id === projectId);
  const base = activeEnvOf(project)?.base_url || project?.base_url || '';
  if (!base) return rawUrl;
  try { return new URL(rawUrl, base).href; } catch { return rawUrl; }
}

function stepDisplay(step) {
  if (step.check || step.kind === 'check') {
    return { cls: 'accent', label: step.label || '断言', body: step.detail ?? step.text };
  }
  if (step.label) {
    return { cls: step.kind === 'nav' ? 'nav' : 'action', label: step.label, body: step.detail ?? step.text };
  }
  const match = STEP_VERB_RE.exec(step.text || '');
  if (match) {
    return { cls: NAV_VERBS.has(match[1]) ? 'nav' : 'action', label: match[1], body: match[2] };
  }
  return { cls: 'action', label: '操作', body: step.text || '' };
}

const NAMED_LOCATOR_RE = /^(?:[\w-]+「([\s\S]+)」|(?:标签|占位提示|文字) ([\s\S]+?))(?: 第\d+个)?$/;
const XPATH_TEXT_ATTR_RE = /(?:normalize-space\((?:[^()]+|\([^()]*\))*\)|text\(\)|@(?:aria-label|title|placeholder|alt|value))\s*(?:=|,\s*)(concat\((?:[^()]+|'[^']*'|"[^"]*")*\)|'[^']*'|"[^"]*")/g;
const CSS_TEXT_ATTR_RE = /(?:\[(?:aria-label|title|placeholder|alt|value)\s*=\s*('[^']*'|"[^"]*")\]|:has-text\(('[^']*'|"[^"]*")\))/g;

function unquoteLiteral(raw) {
  if (!raw) return '';
  if (raw.startsWith('concat(') && raw.endsWith(')')) {
    const parts = raw.slice(7, -1).match(/'[^']*'|"[^"]*"/g) || [];
    return parts.map((part) => part.slice(1, -1)).join('');
  }
  return (raw.startsWith('\'') && raw.endsWith('\'')) || (raw.startsWith('"') && raw.endsWith('"'))
    ? raw.slice(1, -1)
    : raw;
}

function extractLastRegexQuotedText(source, regex) {
  let last = '';
  for (const match of source.matchAll(regex)) {
    const text = unquoteLiteral(match[1] ?? match[2]).trim();
    if (text) last = text;
  }
  return last;
}

function locatorHumanText(locator) {
  const clean = String(locator || '').replace(/ 第\d+个$/, '').trim();
  if (clean.startsWith('XPath ')) {
    const rawExpr = clean.slice(6).trim();
    const business = /^\(([\s\S]+)\)\[count\([^)]*\)=1[^\]]*\]\s*\|\s*\(\/\)\[[^\]]+\]$/.exec(rawExpr);
    return extractLastRegexQuotedText(business ? business[1] : rawExpr, XPATH_TEXT_ATTR_RE);
  }
  if (clean.startsWith('选择器 ')) {
    return extractLastRegexQuotedText(clean.slice(4).trim(), CSS_TEXT_ATTR_RE);
  }
  return '';
}

function targetName(locators) {
  for (const locator of locators) {
    const match = NAMED_LOCATOR_RE.exec(locator);
    if (match) return match[1] ?? match[2];
  }
  for (const locator of locators) {
    const extracted = locatorHumanText(locator);
    if (extracted) return extracted;
  }
  return '';
}

function stepBody(step, label, body) {
  const text = String(body ?? '');
  const where = step.locators?.[0];
  const explicitName = typeof step.display_name === 'string' ? step.display_name.trim() : '';
  const at = where ? text.indexOf(where) : -1;
  if (at < 0) return explicitName && !text ? `「${explicitName}」` : (text || where || explicitName);
  let before = text.slice(0, at).trimEnd();
  let after = text.slice(at + where.length).trimStart();
  if (after.startsWith('明细累加等于汇总 ')) after = '明细累加等于汇总';
  const name = explicitName || targetName(step.locators);
  if (name) return `${before}「${name}」${after}`;
  if (before.endsWith('（') && after.startsWith('）')) [before, after] = [before.slice(0, -1), after.slice(1)];
  if (before === '在') before = '';
  const rest = `${before} ${after.replace(/^的/, '')}`.trim();
  const normalized = rest.startsWith(label) ? rest.slice(label.length).trimStart() : rest;
  return normalized || where || text;
}

function candidateDrawerBanner(item) {
  const cls = item.candidate_status === 'pending' ? 'banner info' : 'banner bad';
  const reason = item.unpublished_reason ? `：${item.unpublished_reason}` : '';
  return h('div', { class: cls }, icon('info'), h('span', {}, `待验真候选用例（通过冷启回放后自动转入正式用例库）${reason}`));
}

function stepItems(steps) {
  return steps.map((step) => {
    const badge = stepDisplay(step);
    return h('li', { class: step.check ? 'is-check' : '' },
      h('span', { class: 'step-text' }, h('span', { class: `tag ${badge.cls}` }, badge.label), ' ', stepBody(step, badge.label, badge.body)));
  });
}

const openItem = (url) => h('li', {}, h('span', { class: 'step-text' }, h('span', { class: 'tag nav' }, '打开'), ' ', url));

function sharedNodeActionLabel(action) {
  if (action === 'goto') return '打开';
  if (action === 'click') return '点击';
  return action || '步骤';
}

function sharedNodeStepItems(node) {
  const actions = Array.isArray(node?.entry_actions) ? node.entry_actions : [];
  const nodeLabel = node?.label || node?.node_id || '';
  if (!actions.length) {
    return [h('li', {}, h('span', { class: 'step-text' },
      h('span', { class: 'tag nav' }, node?.node_kind || 'page'),
      ' ', node?.label || node?.route_pattern || node?.node_id))];
  }
  return actions.map((act) => h('li', {}, h('span', { class: 'step-text' },
    h('span', { class: `tag ${act.action === 'goto' ? 'nav' : 'action'}` }, sharedNodeActionLabel(act.action)),
    ' ', act.display_name || act.locator || act.action || '',
    h('span', { class: 'sub' }, ` · ${nodeLabel}`))));
}

function sharedPathGroup(sharedNodes, count) {
  if (!sharedNodes.length) return null;
  const items = sharedNodes.flatMap(sharedNodeStepItems);
  if (!items.length) return null;
  return {
    count: items.length,
    nodes: [
      h('div', { class: 'sub' }, `共用路径（节点链 · ${sharedNodes.length} 个共享节点）`),
      h('ol', { class: 'steps', style: `counter-reset:step ${count}` }, items),
    ],
  };
}

function setupStageGroup(projectId, stage, count) {
  const id = String(stage?.case_id || '');
  const title = stage?.title || caseTitles.get(`${projectId}/${id}`) || '';
  const children = [stage?.start_url && openItem(resolveStartUrl(projectId, stage.start_url)), ...stepItems(stage?.steps || [])].filter(Boolean);
  return {
    count: children.length,
    nodes: [
      h('div', { class: 'sub' }, title ? `前置：${title}（${id}）` : `前置：${id}`),
      h('ol', { class: 'steps', style: `counter-reset:step ${count}` }, children),
    ],
  };
}

function uiStepGroups(projectId, item) {
  const groups = [];
  let count = 0;
  const sharedNodes = Array.isArray(item.shared_path_nodes) ? item.shared_path_nodes : [];
  const shared = sharedPathGroup(sharedNodes, count);
  if (shared) {
    groups.push(...shared.nodes);
    count += shared.count;
  }
  for (const stage of Array.isArray(item.setup_cases) ? item.setup_cases : []) {
    const built = setupStageGroup(projectId, stage, count);
    groups.push(...built.nodes);
    count += built.count;
  }
  const own = [!groups.length && openItem(resolveStartUrl(projectId, item.start_url)), ...stepItems(item.steps || [])].filter(Boolean);
  if (groups.length) groups.push(h('div', { class: 'sub' }, sharedNodes.length ? '独立操作（本条叶子）' : '本条步骤'));
  groups.push(h('ol', { class: 'steps', style: `counter-reset:step ${count}` }, own));
  return groups;
}

function uiDrawerSections(projectId, item, caseUrl, isCandidate) {
  const sections = [h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '回放步骤'), uiStepGroups(projectId, item))];
  if (!item.replayable) sections.push(h('div', { class: 'banner' }, icon('warn'), '这条用例没有可回放的步骤。'));
  else if (!isCandidate) {
    sections.push(h('div', { class: 'row wrap' }, h('span', { class: 'sub' }, '独立脚本（不依赖 autoSkill）：'),
      ['playwright', 'selenium'].map((engine) => h('a', { class: 'btn sm', download: '', href: apiUrl(`${caseUrl}/script?engine=${engine}`) },
        engine === 'playwright' ? 'Playwright .mjs' : 'Selenium .mjs'))));
  }
  return sections;
}

function apiDrawerSections(item) {
  const request = item.request;
  const sections = [h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '请求'),
    h('div', { class: 'req-line' }, h('span', { class: `method ${request.method.toLowerCase()}` }, request.method), h('span', { class: 'mono' }, request.path)),
    ['headers', 'params', 'json', 'form'].filter((part) => hasRequestValue(request[part])).map((part) => h('div', {},
      h('div', { class: 'sub', style: 'margin:6px 0 4px' }, { headers: '请求头', params: '查询参数', json: '请求体', form: '表单' }[part]),
      h('pre', { class: 'code' }, JSON.stringify(request[part], null, 2)))))];
  const rows = apiAssertionRows(item.assertions || {});
  if (rows.length) {
    sections.push(h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, '断言'),
      h('table', { class: 'table kv' }, h('tbody', {}, rows.map(([label, value]) => h('tr', {}, h('td', { class: 'sub' }, label), h('td', { class: 'mono' }, String(value))))))));
  }
  const extract = Object.entries(item.extract || {});
  if (extract.length) sections.push(h('p', { class: 'sub' }, `为后续用例提供变量：${extract.map(([name, pointer]) => `{{${name}}} ← ${pointer}`).join('，')}`));
  if (item.traffic === 'resource' || item.traffic === 'static') {
    sections.push(h('div', { class: 'banner info' }, icon('info'), '这是「页面资源或静态数据文件可访问」检查，不是业务接口测试。'));
  }
  return sections;
}

function buildCaseDrawerEvidenceBanner(evidence) {
  if (!evidence) return null;
  const replayText = evidence.cold_replay ? '冷启回放已通过' : '未冷启回放';
  const completeText = evidence.evidence_complete ? '证据完整' : (evidence.execution === 'unverified' ? '断言未验证' : '证据未完成');
  const cls = evidence.evidence_complete ? 'banner info' : 'banner';
  return h('div', { class: cls },
    icon(evidence.evidence_complete ? 'check' : 'info'),
    h('span', {}, `结构化证据（v${evidence.design_version}）：动作 ${evidence.actions_verified}/${evidence.actions_total} · 断言 ${evidence.assertions_passed}/${evidence.assertions_total} · ${replayText} · ${completeText}`));
}

function buildCaseDrawerHeaders(item, isCandidate, evidence) {
  const nodes = [];
  if (isCandidate) nodes.push(candidateDrawerBanner(item));
  const evBanner = !isCandidate ? buildCaseDrawerEvidenceBanner(evidence) : null;
  if (evBanner) nodes.push(evBanner);
  if (item.feature_id || item.scenario_id || isDeterministicCase(item)) {
    nodes.push(h('div', { class: 'row wrap', style: 'gap:6px' },
      item.feature_id && h('span', { class: 'tag' }, `功能：${item.feature_id}`),
      item.scenario_id && h('span', { class: 'tag' }, `场景：${item.scenario_id}`),
      isDeterministicCase(item) && h('span', { class: 'tag accent' }, '确定性场景')));
  }
  if (item.depends_on?.length) {
    nodes.push(h('div', { class: 'banner info' }, icon('link'), h('span', {}, `前置用例：${item.depends_on.join('、')}。运行这条用例时会自动先执行。`)));
  }
  if (item.sync?.file) {
    const syncTime = item.sync.synced_at ? `，同步于 ${fmtTime(item.sync.synced_at)}` : '';
    nodes.push(h('div', { class: 'banner info' }, icon('folder'), h('span', {}, `来自同步目录：${item.sync.file}${syncTime}`)));
  }
  return nodes;
}

async function caseDrawer(projectId, caseId, lastRunAt, candidateItem = null, evidence = null) {
  const source = location.hash;
  const isCandidate = Boolean(candidateItem?.is_candidate);
  const caseUrl = isCandidate
    ? `/candidates/${encodeURIComponent(candidateItem.candidate_id)}/cases/${encodeURIComponent(caseId)}`
    : `/projects/${encodeURIComponent(projectId)}/cases/${encodeURIComponent(caseId)}`;
  let item;
  try { item = await api(caseUrl); } catch (error) { toast(error.message, { bad: true }); return; }
  if (location.hash !== source) return;
  const body = [
    ...buildCaseDrawerHeaders(item, isCandidate, evidence),
    ...(item.kind === 'ui' ? uiDrawerSections(projectId, item, caseUrl, isCandidate) : apiDrawerSections(item)),
  ];
  const run = h('button', { class: 'btn primary' }, icon('play'), isCandidate ? '重新验真回放' : '运行这条用例');
  run.addEventListener('click', async () => {
    const started = await startRun([runTargetFor(projectId, [caseId])], run);
    if (started) closeOverlay();
  });
  const kindText = item.kind === 'ui' ? '页面用例' : '接口用例';
  const subtitle = `${item.id} · ${kindText} · 菜单名 ${item.module} · 第 ${item.revision} 版 · 最近执行 ${fmtTime(lastRunAt)}`;
  drawer({
    title: item.title,
    subtitle,
    body,
    wide: true,
    foot: [h('button', { class: 'btn', onClick: () => closeOverlay() }, '关闭'), (isCandidate || item.replayable) && run],
  });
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
  if (rules.max_ms) rows.push(['响应时间不超过', `${rules.max_ms} ms`]);
  return rows;
}
