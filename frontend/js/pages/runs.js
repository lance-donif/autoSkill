// Run history and the run report: what ran, structured evidence completeness, 8-dimension coverage, and why something failed.
import { Component, h as v } from '../../vendor/preact-10.29.1.js';
import { splitBar } from '../charts.js';
import {
  api,
  apiUrl,
  attempt,
  CATEGORY,
  deleteSelection,
  fmtDuration,
  fmtTime,
  go,
  h,
  href,
  icon,
  live,
  refresh,
  resolveRunScreenshot,
  route,
  scopeQuery,
  setRunScreenshotResolver,
  toast,
} from '../core.js';
import { SectionNav } from '../navigation.js';
import { refreshShell } from '../shell.js';
import { primaryState, stateLabel, statePill, stateResults } from '../status-view.js';
import { confirm, empty, menuItem, moreMenu } from '../ui.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { UiFlow } from '../ui-flow.js';
import {
  coverageReportControls,
  isCoverageReportEnabled,
  renderCoverageMiniStrip,
  reportDownloadNotice,
  reportStats,
  reportVerdict,
} from './report-controls.js';
import { recoveryActions, rerunCaseButton, returnToRuns, runActionFeedback, runActionVersion } from './run-actions.js';
import { downloadRunHtml } from './run-export.js';

const PAGE = 50;
const HISTORY_STATUSES = { NotRun: 'not_run', Pass: 'pass', Fail: 'fail' };
const COLD_REPLAY_TRIGGERS = new Set(['cold_replay', 'candidate_verify', 'verify', 'regression', 'schedule']);
const isHistoryStatus = (value) => Object.hasOwn(HISTORY_STATUSES, value);
const kindTag = (value) => value && h('span', { class: 'tag' }, icon(value === 'ui' ? 'globe' : 'api'), value === 'ui' ? '页面' : '接口');
const active = (run) => ['Queued', 'Running'].includes(run.status);
const selected = new Map();
const pendingDeletions = new Map();
let selectionScope = '';
let deletionErrors = [];
let deletionTimer = null;
let checkingDeletions = false;
let historyPagerScope = '';
let historyCursorStack = [];
const deleting = (run) => !!run.delete_requested && !run.deletion_error;
const changeHistory = (patch) => {
  historyCursorStack = [];
  go('runs', { ...Object.fromEntries(route().params), ...patch, offset: null, after_id: null, cursor_ms: null, cursor_id: null });
};
const stateAxes = {
  phase: '执行阶段',
  outcome: '综合结果',
  business: '业务验证',
  performance: '性能目标',
  quality: '质量',
  evidence: '证据',
  report: '报告交付',
  delivery: '投递',
};
const historyPositions = new Map();

function HistoryLink({ label, destination, identity }) {
  return v('a', { class: 'title card-link', href: destination, 'data-history-id': identity, onClick: (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    historyPositions.delete(location.hash);
    historyPositions.set(location.hash, { y: window.scrollY, identity });
    if (historyPositions.size > 16) historyPositions.delete(historyPositions.keys().next().value);
  } }, label);
}

function restoreHistoryPosition() {
  const saved = historyPositions.get(location.hash);
  if (!saved) return;
  historyPositions.delete(location.hash);
  requestAnimationFrame(() => {
    document.querySelector(`[data-history-id="${CSS.escape(saved.identity)}"]`)?.focus({ preventScroll: true });
    window.scrollTo(0, saved.y);
  });
}

async function readRun(id, params, isCurrent) {
  let run;
  try { run = await api(`/runs/${encodeURIComponent(id)}`); }
  catch (error) {
    if (pendingDeletions.has(id)) return { deletingReport: true };
    throw error;
  }
  if (!isCurrent()) return null;
  if (run.family === 'load') { go(`load-tests/${id}`, Object.fromEntries(params)); return null; }
  if (!Array.isArray(run.results)) run = { ...run, results: [] };
  if (run.flow) return { run };
  const coverage = run.project_id
    ? await api(`/projects/${encodeURIComponent(run.project_id)}/coverage/matrix?summary_only=1`).catch(() => null)
    : null;
  if (!isCurrent()) return null;
  watchDeletion(run);
  if (active(run)) live.until = Date.now() + 8000;
  return { run, coverage, focus: params.get('case') };
}

function nextHistoryCursor(data) {
  const nc = data?.next_cursor;
  if (nc && typeof nc === 'object') {
    const ms = nc.cursor_ms ?? data?.next_cursor_ms;
    const id = nc.cursor_id ?? data?.next_cursor_id ?? '';
    return ms != null && ms !== '' ? { cursor_ms: String(ms), cursor_id: String(id) } : null;
  }
  if (typeof nc === 'string' && nc) return { after_id: nc };
  if (data?.next_cursor_id) {
    return data.next_cursor_ms != null && data.next_cursor_ms !== ''
      ? { cursor_ms: String(data.next_cursor_ms), cursor_id: String(data.next_cursor_id) }
      : { after_id: String(data.next_cursor_id) };
  }
  return null;
}

export async function readView({ id, isCurrent }) {
  const { params } = route();
  if (id) return readRun(id, params, isCurrent);
  const mode = params.get('view') === 'results' ? 'results' : 'runs';
  const bookmarked = params.get('status');
  const status = bookmarked === 'NotPassed' ? 'Fail' : bookmarked || '';
  const filters = Object.fromEntries(Object.keys(stateAxes).filter((key) => params.get(key)).map((key) => [key, params.get(key)]));
  const limit = Math.max(1, Number(params.get('limit') || PAGE) || PAGE);
  const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
  const afterId = params.get('after_id') || '';
  const cursorMs = params.get('cursor_ms') || '';
  const cursorId = cursorMs ? (params.get('cursor_id') || '') : '';
  const useCursor = Boolean(afterId || cursorMs);
  const endpoint = mode === 'results' ? '/results' : '/runs';
  const paging = useCursor
    ? { limit, after_id: afterId, cursor_ms: cursorMs, cursor_id: cursorId }
    : { limit, offset };
  const data = await api(`${endpoint}${scopeQuery({ status, cycle: params.get('cycle'), ...filters, ...paging })}`);
  if (!isCurrent()) return null;
  if (!useCursor && offset > 0 && offset >= data.total) {
    go('runs', { ...Object.fromEntries(params), offset: Math.max(0, Math.floor((data.total - 1) / limit) * limit) || null });
    return null;
  }
  const scopeKey = JSON.stringify([data.workspace_identity || '', mode, status, params.get('cycle') || '', filters, limit, scope().projects, scope().range]);
  if (historyPagerScope !== scopeKey || (!useCursor && offset === 0)) {
    historyPagerScope = scopeKey;
    historyCursorStack = [];
  }
  const nextCursor = nextHistoryCursor(data);
  const currentCursor = useCursor ? { after_id: afterId || null, cursor_ms: cursorMs || null, cursor_id: cursorId || null } : null;
  updateSelection(data, params, mode);
  return { data, params, mode, status, filters, offset, limit, useCursor, currentCursor, nextCursor };
}

function DeletionNotices() {
  const version = JSON.stringify([[...pendingDeletions], deletionErrors]);
  return v(NativeRegion, { class: 'native-inline', version, build: deletionNotice });
}

function removeFilter(event, name) {
  const target = event.currentTarget;
  const fallback = target.nextElementSibling || target.previousElementSibling || document.querySelector('[data-history-status]');
  fallback?.focus({ preventScroll: true });
  changeHistory({ [name]: null });
}

function HistoryFilters({ filters, status }) {
  const chips = Object.entries(filters).map(([key, value]) => [key, `${stateAxes[key]}：${stateLabel(value)}`]);
  if (status && !isHistoryStatus(status)) chips.push(['status', `状态：${stateLabel(status.toLowerCase())}`]);
  return chips.length > 0 && v('div', { class: 'folder-toolbar row wrap', role: 'group', 'aria-label': '已应用的筛选' },
    chips.map(([key, label]) => v('button', {
      key,
      class: 'btn sm',
      'aria-label': `清除${label}`,
      onClick: (event) => removeFilter(event, key),
    }, label, v(Glyph, { name: 'x' }))));
}

class HistoryView extends Component {
  componentDidMount() { restoreHistoryPosition(); }
  componentDidUpdate(previous) {
    if (previous.params.toString() !== this.props.params.toString()) restoreHistoryPosition();
  }

  selectionChanged = () => this.forceUpdate();

  render({ data, params, mode, status, filters, offset, limit = PAGE, useCursor, currentCursor, nextCursor }) {
    const filtered = !!(status || Object.keys(filters).length);
    const regular = mode === 'runs';
    const baseParams = Object.fromEntries(params);
    const moveOffset = (page) => go('runs', { ...baseParams, offset: page || null, after_id: null, cursor_ms: null, cursor_id: null });
    const movePrevCursor = () => {
      const prev = historyCursorStack.pop() || {};
      go('runs', { ...baseParams, offset: null, after_id: prev.after_id || null, cursor_ms: prev.cursor_ms || null, cursor_id: prev.cursor_id || null });
    };
    const moveNextCursor = () => {
      historyCursorStack.push(currentCursor || {});
      go('runs', { ...baseParams, offset: null, after_id: nextCursor.after_id || null, cursor_ms: nextCursor.cursor_ms || null, cursor_id: nextCursor.cursor_id || null });
    };
    const showCursorNav = useCursor || Boolean(nextCursor);
    const chosen = [...selected.values()];
    return [
      v('div', { class: 'page-head' },
        v('div', { class: 'page-heading' }, v('h1', null, '执行记录'),
          v('span', { class: 'tag', 'aria-live': 'polite', 'data-history-count': '' }, data.total),
          v(SectionNav, { page: 'runs' })),
        v(HistoryToolbar, { mode, status })),
      v('div', { 'data-history-region': 'notices' }, v(DeletionNotices)),
      v('section', { class: 'card', 'data-history-region': 'content' },
        v('div', { 'data-history-region': 'filters' }, v(HistoryFilters, { filters, status })),
        v('div', { class: 'table-scroll', role: 'region', tabIndex: 0, 'aria-label': '执行记录表格' },
          data.items.length > 0
            ? (regular ? v(RunTable, { items: data.items, params, update: this.selectionChanged }) : v(ResultTable, { items: data.items, params }))
            : v(NativeRegion, { version: filtered, build: () => emptyHistory(filtered) })),
        showCursorNav && v('nav', { class: 'card-body row', 'aria-label': '执行记录分页', style: 'justify-content:flex-end;gap:8px' },
          v('span', { class: 'sub num' }, `本页 ${data.items.length} 条 / 共 ${data.total} 条`),
          v('button', { type: 'button', class: 'btn sm', disabled: !useCursor, onClick: movePrevCursor }, '上一页'),
          v('button', { type: 'button', class: 'btn sm', disabled: !nextCursor, onClick: moveNextCursor }, '下一页')),
        !showCursorNav && data.total > limit && v('nav', { class: 'card-body row', 'aria-label': '执行记录分页', style: 'justify-content:flex-end;gap:8px' },
          v('span', { class: 'sub num' }, `${offset + 1}–${Math.min(offset + limit, data.total)} / ${data.total}`),
          v('button', { type: 'button', class: 'btn sm', disabled: offset === 0, onClick: () => moveOffset(Math.max(0, offset - limit)) }, '上一页'),
          v('button', { type: 'button', class: 'btn sm', disabled: offset + limit >= data.total, onClick: () => moveOffset(offset + limit) }, '下一页'))),
      v('div', { 'data-history-region': 'selection' }, chosen.length > 0 && v('div', { class: 'select-bar' },
        v('b', { class: 'grow' }, `已选 ${chosen.length} 次运行`),
        v('button', { class: 'btn ghost', onClick: () => { selected.clear(); this.selectionChanged(); } }, '清除'),
        v(DeleteRun, { runs: chosen, bulk: true }))),
    ];
  }
}

function emptyHistory(filtered) {
  return empty({
    glyph: 'runs',
    title: filtered ? '暂无匹配记录' : '暂无执行记录',
    actions: h('a', { class: 'btn', href: href('cases') }, '查看测试用例'),
  });
}

function historyVerdict(item) {
  const verdict = String(item.verdict || '').toLowerCase();
  const evidenceStatus = String(item.evidence_status || '').toLowerCase();
  if (verdict === 'blocked' || item.status === 'Blocked' || item.state?.outcome === 'blocked') {
    return statePill('blocked', '', '受阻');
  }
  if (verdict === 'stale_evidence' || evidenceStatus === 'stale_evidence' || item.stale_evidence) {
    return statePill('unverified', '', '证据过期');
  }
  if (verdict === 'unverified' || evidenceStatus === 'unverified' || item.status === 'Unverified' || item.state?.checks?.business === 'unverified') {
    return statePill('unverified', '', '未验证');
  }
  if (verdict === 'pass' || verdict === 'passed' || verdict === 'fail' || verdict === 'failed' || verdict === 'not_run') {
    const normalized = verdict === 'passed' ? 'pass' : (verdict === 'failed' ? 'fail' : verdict);
    const pill = statePill(normalized);
    if (item.state?.scope?.historical) pill.title = `历史执行 · ${pill.title}`;
    return pill;
  }
  const value = HISTORY_STATUSES[item.history_status] || item.state?.outcome || 'not_run';
  const pill = statePill(value);
  if (item.state?.scope?.historical) pill.title = `历史执行 · ${pill.title}`;
  return pill;
}

function resultDestination(item, params) {
  const focus = String(item.id).startsWith('planned:') ? item.case_id : `result:${item.id}`;
  return href(`runs/${item.run_id}`, { ...Object.fromEntries(params), case: focus, return: location.hash });
}

function ResultTable({ items, params }) {
  return v('table', { class: 'table' },
    v('thead', {}, v('tr', {}, ['结果', '用例', '类型', '项目', '原因', '时间', '耗时'].map((t) => v('th', {}, t)))),
    v('tbody', {}, items.map((item) => v('tr', { key: item.id, 'data-history-verdict': item.history_status || '', 'data-history-raw-status': item.status },
      v('td', {}, v(NativeRegion, { class: 'native-inline', version: JSON.stringify([item.history_status, item.status, item.state]), build: () => historyVerdict(item) })),
      v('td', {}, v(HistoryLink, { label: item.case_title, destination: resultDestination(item, params), identity: `result:${item.id}` }), v('div', { class: 'sub mono' }, item.case_id)),
      v('td', {}, v(NativeRegion, { class: 'native-inline', version: item.kind, build: () => kindTag(item.kind) })),
      v('td', { class: 'sub' }, item.project_name),
      v('td', { class: 'sub', style: 'max-width:340px' }, item.state?.outcome === 'pass' || (!item.category && !item.reason) ? '—'
        : v('div', { class: 'ellipsis', title: item.reason }, v('b', {}, categoryText(item.category, '未分类')), item.reason ? `：${item.reason}` : '')),
      v('td', { class: 'sub num' }, fmtTime(item.started_at)),
      v('td', { class: 'sub num' }, fmtDuration(item.duration_ms))))));
}

function HistoryToolbar({ mode, status }) {
  const tabs = v('div', { class: 'seg', role: 'group', 'aria-label': '查看方式' },
    [['runs', '按运行'], ['results', '按用例结果']].map(([value, label]) => v('button', {
      key: value, 'data-history-view': value, 'aria-pressed': String(mode === value),
      onClick: () => changeHistory({ view: value === 'runs' ? null : value }),
    }, label)));
  const label = mode === 'runs' ? '运行状态' : '用例结果';
  const choices = v('div', { class: 'seg', role: 'group', 'aria-label': label }, Object.entries(HISTORY_STATUSES).map(([value, outcome]) => v('button', {
    key: value, 'data-history-status': value, 'aria-pressed': String(status === value), title: '再次点击可清除筛选',
    onClick: (event) => changeHistory({ status: event.currentTarget.getAttribute('aria-pressed') === 'true' ? null : value }),
  }, stateLabel(outcome))));
  return v('div', { class: 'toolbar page-actions', 'data-history-region': 'toolbar', 'data-history-mode': mode, 'data-selected-status': status },
    tabs, choices);
}

function updateSelection({ items, workspace_identity }, params, mode) {
  const currentScope = JSON.stringify([workspace_identity, params.toString()]);
  if (selectionScope !== currentScope || mode !== 'runs') selected.clear();
  selectionScope = currentScope;
  const available = new Map(items.filter((run) => !deleting(run)).map((run) => [run.id, run]));
  for (const id of selected.keys()) {
    if (available.has(id)) selected.set(id, available.get(id));
    else selected.delete(id);
  }
  if (mode === 'runs') {
    for (const run of items) {
      run.workspace_identity = workspace_identity;
      watchDeletion(run);
    }
  }
}

function RunTable({ items, params, update }) {
  const eligible = items.filter((run) => !deleting(run));
  const all = eligible.length > 0 && eligible.every((run) => selected.has(run.id));
  const toggle = (event) => {
    for (const run of eligible) {
      if (event.currentTarget.checked) selected.set(run.id, run);
      else selected.delete(run.id);
    }
    update();
  };
  return v('table', { class: 'table' },
    v('thead', null, v('tr', null, v('th', { style: 'width:36px' }, v('input', {
      class: 'check', type: 'checkbox', checked: all, disabled: !eligible.length,
      indeterminate: !all && eligible.some((run) => selected.has(run.id)), 'aria-label': '选择本页全部运行', onChange: toggle,
    })), ['状态', '项目', '结果', '开始时间', '耗时'].map((text) => v('th', { key: text }, text)), v('th', { class: 'actions' }))),
    v('tbody', null, items.map((run) => v(HistoryRow, { key: run.id, run, params, update }))));
}

function hasErrorPack() {
  return false;
}

const REPLAY_MODE_LABELS = {
  failed_first: '失败优先回归',
  smoke: '冒烟回归',
  full: '全量回归',
  selected: '按所选用例',
  targeted: '定向回归',
  deterministic: '确定性回放',
  ui: '纯 UI',
  api: '纯接口',
  mixed: '混合流程',
};

function replayModeInfo(run) {
  const rawMode = String(run.replay_mode || run.execution_mode || run.mode || '').toLowerCase();
  const failedFirst = Boolean(run.failed_first || run.regression_mode === 'failed_first' || run.strategy === 'failed_first' || rawMode === 'failed_first');
  const modeLabel = rawMode && rawMode !== 'failed_first' ? (REPLAY_MODE_LABELS[rawMode] || rawMode) : '';
  return { failedFirst, modeLabel };
}

function runContextTags(run) {
  const envLabel = run.environment_name || run.environment?.name || run.environment_id || '';
  const accLabel = run.account_label || run.account?.label || run.account?.username || run.account_id || '';
  const { failedFirst, modeLabel } = replayModeInfo(run);
  if (!envLabel && !accLabel && !failedFirst && !modeLabel) return null;
  return h('div', { class: 'row wrap run-context-tags' },
    failedFirst && h('span', { class: 'tag accent', title: '优先回放历史失败用例' }, icon('spark'), '失败优先回归'),
    modeLabel && h('span', { class: 'tag', title: '回放模式' }, `回放：${modeLabel}`),
    envLabel && h('span', { class: 'tag' }, icon('globe'), envLabel),
    accLabel && h('span', { class: 'tag' }, icon('lock'), accLabel));
}

function caseAccountTag(row) {
  const acc = row.detail?.account;
  if (!acc || typeof acc !== 'object') return null;
  if (acc.mode === 'none') return h('span', { class: 'tag', style: 'margin-left:6px' }, '不登录');
  const label = acc.label || acc.username || acc.account_id || '';
  return label ? h('span', { class: 'tag', style: 'margin-left:6px' }, icon('lock'), label) : null;
}

function categoryText(category, fallback) {
  if (category === 'entry_not_found') return '找不到项目入口';
  return CATEGORY[category] || fallback;
}

function runProgress(run) {
  if (active(run)) {
    const width = run.total ? (run.done / run.total) * 100 : 0;
    return h('div', { class: 'stack', style: 'gap:4px' }, h('div', { class: 'progress' }, h('i', { style: `width:${width}%` })),
      h('span', { class: 'sub num' }, `${run.done}/${run.total}`));
  }
  const passed = run.passed ?? 0;
  const failed = run.failed ?? 0;
  const blocked = run.blocked ?? 0;
  const unverified = typeof run.unverified_count === 'number' ? run.unverified_count : (run.unverified ?? 0);
  const notRun = run.not_run ?? 0;
  const total = run.total ?? 0;
  const executed = run.executed ?? (passed + failed + blocked + unverified);
  const unverifiedPart = unverified > 0 ? ` · ${unverified} 未验证` : '';
  return h('div', { class: 'stack', style: 'gap:4px' }, splitBar(run),
    h('span', { class: 'sub num' }, `总 ${total} · 执行 ${executed} · ${notRun} 未执行 · ${passed} 通过 · ${failed} 失败 · ${blocked} 受阻${unverifiedPart}`));
}

function HistoryRow({ run, params, update }) {
  const checked = selected.has(run.id);
  const toggle = (event) => {
    if (event.currentTarget.checked) selected.set(run.id, run);
    else selected.delete(run.id);
    update();
  };
  const note = run.deletion_error || (active(run) ? (run.current || '准备中') : `${run.total} 条用例`);
  const page = run.family === 'load' ? 'load-tests' : 'runs';
  const destination = href(`${page}/${run.id}`, { ...Object.fromEntries(params), return: location.hash });
  const label = [run.project_name, run.family === 'load' && v('span', { class: 'tag' }, '压测')];
  return v('tr', {
    class: checked ? 'selected' : '', 'data-history-verdict': run.history_status || '', 'data-history-raw-status': run.status,
  },
  v('td', null, v('input', { class: 'check', type: 'checkbox', checked, disabled: deleting(run),
    'aria-label': `选择运行 ${run.id}`, onChange: toggle })),
  v('td', null, v(NativeRegion, { class: 'native-inline', version: JSON.stringify([run.status, run.state, run.delete_requested, run.history_status]),
    build: () => (active(run) ? primaryState(run) : historyVerdict(run)) })),
  v('td', null, v(HistoryLink, { label, destination, identity: `run:${run.id}` }),
    v(NativeRegion, { class: 'native-inline', version: JSON.stringify([run.environment_name, run.account_label, run.environment, run.account, run.environment_id, run.account_id, run.replay_mode, run.failed_first, run.regression_mode]),
      build: () => runContextTags(run) }),
    v('div', { class: 'sub ellipsis', style: 'max-width:360px', title: note }, note)),
  v('td', { style: 'min-width:170px' }, v(NativeRegion, {
    class: 'native-inline', version: JSON.stringify([run.status, run.done, run.executed, run.total, run.not_run, run.passed, run.failed, run.blocked, run.unverified]),
    build: () => runProgress(run),
  })),
  v('td', { class: 'sub num' }, fmtTime(run.created_at)),
  v('td', { class: 'sub num' }, run.finished_at && run.started_at ? fmtDuration(new Date(run.finished_at) - new Date(run.started_at)) : '—'),
  v('td', { class: 'actions' }, v(DeleteRun, { runs: [run], small: true })));
}

function deleteRunLabel(runs, bulk) {
  const first = runs[0];
  let label = bulk ? '删除所选' : '删除运行';
  if (runs.some(active)) label = bulk ? '取消并删除所选' : '取消并删除';
  if (!bulk && first?.deletion_error) label = '重试删除';
  if (!bulk && first && deleting(first)) label = '正在取消并删除';
  return label;
}

function DeleteRun({ runs, bulk, small }) {
  const first = runs[0];
  const label = deleteRunLabel(runs, bulk);
  return v('button', {
    class: `btn danger${small ? ' sm' : ''}`,
    disabled: !runs.length || (!bulk && deleting(first)),
    title: label,
    'aria-label': small ? `${label} ${first.id}` : label,
    onClick: (event) => deleteRuns(runs, event.currentTarget, bulk),
  }, v(Glyph, { name: 'trash' }), label);
}

function applyRunDeletionReceipt(result) {
  selected.clear();
  deletionErrors = result.errors || [];
  const deleted = result.deleted || [];
  const pending = result.pending || [];
  for (const runId of deleted) pendingDeletions.delete(runId);
  for (const item of pending) pendingDeletions.set(item.run_id, { message: item.message || '等待执行器退出及清理完成' });
  const messages = [];
  if (deleted.length) messages.push(`已删除 ${deleted.length} 次运行`);
  if (pending.length) messages.push(`${pending.length} 次正在取消并删除`);
  if (deletionErrors.length) messages.push(`${deletionErrors.length} 次未删除`);
  toast(messages.join('，') || '没有运行被删除', { bad: deletionErrors.length > 0 });
  return deleted;
}

async function deleteRuns(runs, button, bulk) {
  const cancelling = runs.some(active);
  const action = cancelling ? '取消并删除' : '删除运行';
  const scopeWord = bulk ? `所选的 ${runs.length} 次` : '这次';
  const cancelNote = cancelling ? '正在执行的运行会先取消，待执行器退出并完成清理后删除。' : '';
  const confirmed = await confirm({
    title: bulk ? `删除所选的 ${runs.length} 次运行？` : '删除这次运行？',
    text: `将删除${scopeWord}运行记录、结果和附件。${cancelNote}`,
    action,
    danger: true,
  });
  if (!confirmed) return;
  const result = await attempt(() => (bulk
    ? deleteSelection('/runs/delete', runs, { method: 'POST', body: { run_ids: runs.map((run) => run.id) } })
    : deleteSelection(`/runs/${encodeURIComponent(runs[0].id)}`, runs)), button);
  if (!result) return;
  const deleted = applyRunDeletionReceipt(result);
  scheduleDeletionCheck();
  returnToHistory(deleted);
  await refreshShell();
  refresh();
}

function returnToHistory(deletedIds) {
  const current = route();
  if (current.page === 'runs' && deletedIds.includes(current.id)) {
    location.hash = returnToRuns();
  }
}

function watchDeletion(run) {
  if (!deleting(run)) return;
  if (!pendingDeletions.has(run.id)) pendingDeletions.set(run.id, { message: '等待执行器退出及清理完成' });
  live.until = Date.now() + 8000;
  scheduleDeletionCheck();
}

function scheduleDeletionCheck() {
  if (pendingDeletions.size && !deletionTimer && !checkingDeletions) deletionTimer = setTimeout(checkDeletions, 1200);
}

async function deletionState(id) {
  try {
    const response = await fetch(apiUrl(`/runs/${encodeURIComponent(id)}`), { cache: 'no-store' });
    if (response.status === 404) return { id, deleted: true };
    if (response.ok) return { id, run: await response.json() };
  } catch { /* Keep the request pending until the service answers. */ }
  return { id, connectionError: '暂时无法确认删除结果，将自动重试连接。' };
}

async function checkDeletions() {
  deletionTimer = null;
  checkingDeletions = true;
  const results = await Promise.all([...pendingDeletions.keys()].map(deletionState));
  const deleted = [];
  let changed = false;
  for (const result of results) {
    if (!pendingDeletions.has(result.id)) continue;
    if (result.deleted) {
      deleted.push(result.id);
      pendingDeletions.delete(result.id);
      changed = true;
    } else if (result.run?.deletion_error) {
      deletionErrors = [...deletionErrors.filter((error) => error.run_id !== result.id), { run_id: result.id, message: result.run.deletion_error }];
      pendingDeletions.delete(result.id);
      changed = true;
    } else {
      const item = pendingDeletions.get(result.id);
      changed ||= item.connectionError !== result.connectionError;
      item.connectionError = result.connectionError;
    }
  }
  if (deleted.length) {
    toast(`已删除 ${deleted.length} 次运行`);
    returnToHistory(deleted);
  }
  if (changed) { await refreshShell(); refresh(); }
  checkingDeletions = false;
  scheduleDeletionCheck();
}

function deletionNotice() {
  return [pendingDeletions.size > 0 && h('div', { class: 'banner info', role: 'status' }, h('i', { class: 'spin' }),
    h('div', {}, h('b', {}, `${pendingDeletions.size} 次运行正在取消并删除`),
      [...pendingDeletions].map(([id, item]) => h('p', {}, `${id}：${item.connectionError || item.message}`)))),
  deletionErrors.length > 0 && h('div', { class: 'banner bad', role: 'alert' }, icon('warn'),
    h('div', { class: 'grow' }, h('b', {}, '部分运行未删除'),
      deletionErrors.map((error) => h('p', {}, `${error.run_id || ''}：${error.message}`))),
    h('button', { class: 'btn sm icon', 'aria-label': '关闭删除提示', onClick: () => { deletionErrors = []; refresh(); } }, icon('x')))];
}

// ---- one run ----
function focusRunResult(run, focus) {
  if (!focus) return false;
  const byResult = focus.startsWith('result:');
  const id = focus.replace(/^result:/, '');
  const results = Array.isArray(run.results) ? run.results : [];
  const matches = results.filter((row) => (byResult ? resultKey(row) : row.case_id) === id);
  if (matches.length !== 1) return false;
  requestAnimationFrame(() => {
    const current = route();
    if (current.id !== run.id || current.params.get('case') !== focus) return;
    const attribute = byResult ? 'result' : 'case';
    const target = document.querySelector(`#view [data-${attribute}="${CSS.escape(id)}"]`);
    target?.querySelector('.result-head')?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  });
  return true;
}

class RunView extends Component {
  componentDidMount() { this.focusSelection(); }
  componentDidUpdate(previous) {
    if (previous.focus !== this.props.focus) this.focused = null;
    this.focusSelection();
  }

  focusSelection() {
    const { run, focus } = this.props;
    if (focus && this.focused !== focus && focusRunResult(run, focus)) this.focused = focus;
  }

  render({ run, coverage, focus }) {
    const running = active(run);
    const results = Array.isArray(run.results) ? run.results : [];
    const firstExpanded = results.findIndex((row) => {
      const key = resultKey(row);
      const isSelected = focus === (focus?.startsWith('result:') ? `result:${key}` : row.case_id);
      return focus ? isSelected : !row.prerequisite && row.state?.outcome !== 'pass';
    });
    return [
      v('a', { class: 'back', href: returnToRuns() }, v(Glyph, { name: 'right' }), '返回执行记录'),
      v(DeletionNotices),
      run.deletion_error && !deletionErrors.some((error) => error.run_id === run.id) &&
        v('div', { class: 'banner bad', role: 'alert' }, v(Glyph, { name: 'warn' }), `删除未完成：${run.deletion_error}。可以重试删除。`),
      v(Summary, { run, coverage }),
      v(NativeRegion, { class: 'native-inline', version: runActionVersion(run.id), build: () => runActionFeedback(run) }),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify([focus, results.map((row) => [row.id, row.case_id, row.state?.outcome])]),
        build: () => focusNotice(run, focus) }),
      v('section', { class: 'card' },
        v('div', { class: 'card-head' }, v('div', { class: 'grow' }, v('h2', null, '用例结果'),
          results.some((row) => row.prerequisite) && v('p', { class: 'sub' }, '自动执行的前置用例不计入统计。'))),
        results.length ? v('div', { class: 'result-list' }, results.map((row, index) =>
          v(Result, { key: `${resultKey(row)}/${focus}`, run, row, focus, eager: index === firstExpanded })))
          : v(NativeRegion, { version: running, build: () => empty({ glyph: 'clock', title: running ? '正在准备' : '没有结果' }) })),
    ];
  }
}

class Summary extends Component {
  state = { exporting: false, includeCoverage: isCoverageReportEnabled() };

  export = async () => {
    if (this.state.exporting) return;
    const { run, coverage } = this.props;
    this.setState({ exporting: true });
    try { reportDownloadNotice(await attempt(() => downloadRunHtml(run, offlineReport(run, coverage)))); }
    finally { this.setState({ exporting: false }); }
  };

  toggleCoverage = (next) => {
    this.setState({ includeCoverage: next });
  };

  render({ run, coverage }, { exporting, includeCoverage }) {
    const { spent, meta } = summaryFacts(run);
    const statsVersion = JSON.stringify([spent, run.total, run.done, run.executed, run.passed, run.failed, run.blocked, run.unverified, run.not_run]);
    const coverageVersion = JSON.stringify([includeCoverage, coverage?.summary]);
    return v('section', { class: 'card run-summary' },
      v('div', { class: 'card-body stack report-summary' },
        v('div', { class: 'row wrap', style: 'gap:16px' },
          v('div', { class: 'grow report-heading' }, v('h1', null, run.project_name), v('p', { class: 'sub' }, meta),
            v(NativeRegion, { class: 'native-inline', version: JSON.stringify([run.replay_mode, run.failed_first, run.regression_mode]),
              build: () => runContextTags({ replay_mode: run.replay_mode, execution_mode: run.execution_mode, mode: run.mode, strategy: run.strategy, failed_first: run.failed_first, regression_mode: run.regression_mode }) })),
          v(NativeRegion, { class: 'native-inline', version: `${statsVersion}:${run.status}:${run.state?.outcome}`, build: () => reportVerdict(run) })),
        v(NativeRegion, { class: 'native-inline', version: JSON.stringify(run.publication), build: () => publicationSummary(run, false) }),
        active(run) && v('div', { class: 'stack', style: 'gap:8px' },
          v('div', { class: 'progress' }, v('i', { style: `width:${run.total ? (run.done / run.total) * 100 : 0}%` })),
          v('div', { class: 'row sub' }, v('i', { class: 'spin' }), run.status === 'Queued' ? '排队中，等待前一个运行结束' : run.current && `正在执行：${run.current}`,
            v('span', { class: 'grow' }), v('span', { class: 'num' }, `${run.done} / ${run.total}`))),
        run.reason && v('div', { class: 'banner bad' }, v(Glyph, { name: 'warn' }), run.reason),
        v(NativeRegion, { class: 'native-inline', version: statsVersion, build: () => reportStats(run, spent) }),
        includeCoverage && coverage && v(NativeRegion, { class: 'native-inline', version: coverageVersion, build: () => renderCoverageMiniStrip(coverage) }),
        v('section', { class: 'row wrap', 'aria-label': '本次报告' },
          v('button', { class: 'btn', disabled: exporting, onClick: this.export }, v(Glyph, { name: 'globe' }), '下载 HTML 报告'),
          v(NativeRegion, {
            class: 'native-inline',
            version: `${run.project_id || ''}:${includeCoverage}`,
            build: () => coverageReportControls(run.project_id, { includeCoverage, onToggle: this.toggleCoverage }),
          }))));
  }
}

class Result extends Component {
  state = { expanded: null };

  render({ run, row, focus, eager }, { expanded }) {
    const key = resultKey(row);
    const isSelected = focus === (focus?.startsWith('result:') ? `result:${key}` : row.case_id);
    const open = expanded ?? (focus ? isSelected : !row.prerequisite && row.state?.outcome !== 'pass');
    const summaryVersion = JSON.stringify([row.case_title, row.case_id, row.status, row.prerequisite, row.detail?.reused,
      row.detail?.relogin, row.detail?.fallbacks, row.detail?.account, row.detail?.assertions, row.detail?.cold_replay, row.state, row.kind, row.duration_ms]);
    const detailVersion = JSON.stringify([row, runActionVersion(run.id, row.case_id), !!eager]);
    return v('div', { class: `result${open ? ' open' : ''}`, 'data-case': row.case_id, 'data-result': key },
      v('button', { class: 'result-head', 'aria-expanded': String(open), onClick: () => this.setState({ expanded: !open }) },
        v(NativeRegion, { tag: 'span', class: 'native-inline', version: summaryVersion, build: () => resultHeading(row, run) })),
      open && v(NativeRegion, { class: 'native-inline', version: detailVersion, build: () => resultBody(run, row, false, !!eager) }));
  }
}

export function View(props) {
  if (!props) return null;
  if (props.deletingReport) return v(DeletionNotices);
  if (props.run?.flow) return [
    v('a', { class: 'back', href: returnToRuns() }, v(Glyph, { name: 'right' }), '返回执行记录'),
    v(UiFlow, { flow: props.run.flow, detail: true }),
    props.run.reason && v('p', { class: 'banner bad' }, props.run.reason),
  ];
  return props.run ? v(RunView, props) : v(HistoryView, props);
}

function reportRows(run, offline = false, focus = null) {
  const running = active(run);
  const results = Array.isArray(run.results) ? run.results : [];
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('div', { class: 'grow' }, h('h2', {}, '用例结果'),
      results.some((row) => row.prerequisite) && h('p', { class: 'sub' }, '自动执行的前置用例不计入统计。'))),
    results.length
      ? h('div', { class: 'result-list' }, results.map((row) => resultRow(run, row, offline, focus)))
      : empty({ glyph: 'clock', title: running ? '正在准备' : '没有结果' }));
}

const resultKey = (row) => String(row.id ?? row.case_id);

function focusNotice(run, focus) {
  if (!focus) return null;
  const results = Array.isArray(run.results) ? run.results : [];
  if (focus.startsWith('result:')) {
    return results.some((row) => String(row.id) === focus.slice(7))
      ? null
      : h('div', { class: 'banner', role: 'status' }, '本次运行没有该结果记录，请在下方选择实际结果。');
  }
  const matches = results.filter((row) => row.case_id === focus);
  if (matches.length < 2) return null;
  return h('div', { class: 'banner', role: 'status' }, '此用例编号有多条执行结果，请选择要查看的记录：',
    matches.map((row) => h('a', { class: 'btn sm', href: href(`runs/${run.id}`, { ...Object.fromEntries(route().params), case: `result:${row.id}` }) },
      `结果 ${row.id} · ${stateLabel(row.state?.outcome)}`)));
}

function offlineReport(run, coverage = null) {
  return h('main', { class: 'view report-document', id: 'view' }, runSummary(run, true, coverage), reportRows(run, true));
}

function summaryFacts(run) {
  const results = Array.isArray(run.results) ? run.results : [];
  const spent = results.reduce((sum, row) => sum + (row.duration_ms || 0), 0);
  const envLabel = run.environment_name || run.environment?.name || run.environment_id || '';
  const accLabel = run.account_label || run.account?.label || run.account?.username || run.account_id || '';
  const meta = [fmtTime(run.created_at), envLabel && `环境：${envLabel}`, accLabel && `账号：${accLabel}`, `${run.total} 条用例`].filter(Boolean).join(' · ');
  return { spent, meta };
}

function runSummary(run, offline, coverage = null) {
  const { spent, meta } = summaryFacts(run);
  return h('section', { class: 'card run-summary' },
    h('div', { class: 'card-body stack report-summary' },
      h('div', { class: 'row wrap', style: 'gap:16px' },
        h('div', { class: 'grow report-heading' }, h('h1', {}, run.project_name),
          h('p', { class: 'sub' }, meta)), reportVerdict(run)),
      publicationSummary(run, offline),
      active(run) && h('div', { class: 'stack', style: 'gap:8px' },
        h('div', { class: 'progress' }, h('i', { style: `width:${run.total ? (run.done / run.total) * 100 : 0}%` })),
        h('div', { class: 'row sub' }, h('i', { class: 'spin' }), run.status === 'Queued' ? '排队中，等待前一个运行结束' : run.current && `正在执行：${run.current}`,
          h('span', { class: 'grow' }), h('span', { class: 'num' }, `${run.done} / ${run.total}`))),
      run.reason && h('div', { class: 'banner bad' }, icon('warn'), run.reason),
      reportStats(run, spent),
      coverage && renderCoverageMiniStrip(coverage)));
}

function publicationSummary(run, offline) {
  const receipt = run.publication;
  if (!receipt) return null;
  const published = receipt.published_ids || [];
  const unpublished = Object.entries(receipt.unpublished || {});
  return h('div', { class: 'stack', 'aria-label': '本批候选入库结果' },
    h('p', { class: 'sub' }, receipt.complete ? `本批候选已入库 ${published.length} 条` : '候选入库结果待确认',
      published.length > 0 && `：${published.join('、')}`,
      unpublished.length > 0 && `；${unpublished.length} 条未入库`,
      !offline && published.length > 0 && [' · ', h('a', { href: href('cases', { projects: run.project_id }) }, '查看本项目测试用例')]),
    unpublished.length > 0 && h('details', { class: 'more' }, h('summary', {}, '查看未入库原因'),
      unpublished.map(([id, reason]) => h('p', { class: 'sub' }, `${id}：${reason}`))));
}

function deriveRowEvidenceSummary(row, run) {
  const detail = row.detail || {};
  const rawStatus = String(row.status || '').toLowerCase();
  const verdict = String(row.verdict || '').toLowerCase();
  const evidenceStatus = String(row.evidence_status || detail.evidence_status || '').toLowerCase();
  const isNotRun = verdict === 'not_run' || (!verdict && (!rawStatus || rawStatus === 'notrun' || rawStatus === 'not_run'));
  const checks = Array.isArray(detail.assertions) ? detail.assertions.filter((c) => c && typeof c.passed === 'boolean') : [];
  const assertionsTotal = typeof detail.assertions_total === 'number' ? detail.assertions_total : checks.length;
  const assertionsPassed = typeof detail.assertions_passed === 'number'
    ? detail.assertions_passed
    : checks.filter((c) => c.passed === true).length;
  const staleEvidence = Boolean(row.stale_evidence || detail.stale_evidence || evidenceStatus === 'stale_evidence' || verdict === 'stale_evidence');
  const recordingId = row.recording_id ?? detail.recording_id ?? run?.recording_id ?? '';
  const isBlocked = verdict === 'blocked' || rawStatus === 'blocked' || row.state?.outcome === 'blocked';
  const isFail = verdict === 'fail' || verdict === 'failed' || rawStatus === 'fail' || row.state?.outcome === 'fail';
  const isUnverified = !isNotRun && !isBlocked && !isFail && (
    staleEvidence
    || verdict === 'unverified'
    || evidenceStatus === 'unverified'
    || row.state?.checks?.business === 'unverified'
  );
  const coldReplay = !staleEvidence && (detail.cold_replay === true || evidenceStatus === 'cold_replayed' || evidenceStatus === 'verified');
  const evidenceComplete = !isNotRun && !isBlocked && !isFail && !isUnverified && !staleEvidence && (
    evidenceStatus === 'complete' || evidenceStatus === 'verified' || detail.evidence_complete === true
  );
  return { isNotRun, isBlocked, isUnverified, staleEvidence, recordingId, assertionsTotal, assertionsPassed, coldReplay, evidenceComplete };
}

function renderRowEvidenceTags(ev) {
  if (ev.isNotRun) return null;
  return [
    h('span', { class: 'tag', style: 'margin-left:6px', title: '独立断言核验计数' }, `断言 ${ev.assertionsPassed}/${ev.assertionsTotal}`),
    ev.staleEvidence ? h('span', { class: 'tag', style: 'margin-left:6px', title: '录制版本已变更或 recording_id 不匹配，旧证据失效' }, '证据过期') : null,
    ev.coldReplay ? h('span', { class: 'tag accent', style: 'margin-left:6px' }, '冷启回放') : null,
    ev.evidenceComplete ? h('span', { class: 'tag accent', style: 'margin-left:6px' }, '证据完整') : null,
  ];
}

function renderRowVerdictPill(row, ev) {
  if (ev.isBlocked) return statePill('blocked', '', '受阻');
  if (ev.staleEvidence) return statePill('unverified', '', '证据过期');
  if (ev.isUnverified) return statePill('unverified', '', '未验证');
  const verdict = String(row.verdict || '').toLowerCase();
  if (verdict === 'pass' || verdict === 'passed') return statePill('pass');
  if (verdict === 'fail' || verdict === 'failed') return statePill('fail');
  if (verdict === 'not_run') return statePill('not_run');
  return stateResults(row);
}

function resultHeading(row, run = null) {
  const detail = row.detail || {};
  const ev = deriveRowEvidenceSummary(row, run);
  return [icon('right', 'icon-svg caret'),
    h('span', { class: 'grow' }, h('span', { class: 'title' }, row.case_title),
      h('span', { class: 'sub' }, `　${row.case_id}`),
      row.prerequisite ? h('span', { class: 'tag accent', style: 'margin-left:8px' }, '前置') : null,
      (detail.failed_first_priority || row.failed_first) ? h('span', { class: 'tag accent', style: 'margin-left:6px' }, '失败优先') : null,
      detail.reused ? h('span', { class: 'tag', style: 'margin-left:6px' }, '复用登录态') : null,
      detail.relogin ? h('span', { class: 'tag', style: 'margin-left:6px' }, '已自动重新登录') : null,
      detail.fallbacks ? h('span', { class: 'tag', style: 'margin-left:6px', title: '首选定位没有匹配，用了备选定位' }, '定位已降级') : null,
      caseAccountTag(row),
      renderRowEvidenceTags(ev),
      renderRowVerdictPill(row, ev)),
    kindTag(row.kind), h('span', { class: 'sub num', style: 'min-width:72px;text-align:right' }, fmtDuration(row.duration_ms))];
}

function resultRow(run, row, offline) {
  const head = h('button', { class: 'result-head', 'aria-expanded': 'true' }, resultHeading(row, run));
  return h('div', { class: 'result open', dataset: { case: row.case_id, result: resultKey(row) } }, head, resultBody(run, row, offline));
}

function renderResultStatusBanner(row, ev) {
  if (ev.staleEvidence) {
    return h('div', { class: 'banner' }, icon('warn'),
      h('span', {}, h('b', {}, '证据已过期'), '：recording_id 不匹配或录制版本已更新，不计入通过率与覆盖率。'));
  }
  if (ev.isUnverified) {
    return h('div', { class: 'banner' }, icon('warn'),
      h('span', {}, h('b', {}, '断言未验证'), '：缺少独立断言执行通过记录，不计入断言覆盖率与通过率。'));
  }
  const outcome = row.state?.outcome;
  if (outcome !== 'pass' && (outcome === 'fail' || row.category || row.reason)) {
    const isFail = outcome === 'fail';
    return h('div', { class: isFail ? 'banner bad' : 'banner' }, icon(isFail ? 'x' : 'warn'),
      h('span', {}, h('b', {}, categoryText(row.category, stateLabel(outcome))), row.reason ? `：${row.reason}` : ''));
  }
  return row.actual ? h('p', { class: 'sub' }, row.actual) : null;
}

function resultBody(run, row, offline = false, eager = false) {
  const d = row.detail || {};
  const ev = deriveRowEvidenceSummary(row, run);
  const parts = [attemptHistory(d)];
  if (!offline) parts.push(recoveryActions(run, row));
  parts.push(renderResultStatusBanner(row, ev));
  const exchanges = httpExchanges(d, row.duration_ms);
  parts.push(exchanges.map(({ label, line }) => line.length > 0 && h('div', { class: 'req-line' },
    label && h('b', {}, label), line)));
  const sections = uiAttemptSections(run, row, eager);
  if (sections) {
    parts.push(sections, httpDetails(exchanges, row));
  } else {
    appendAssertionResults(parts, d);
    parts.push(stepTimelines(d), httpDetails(exchanges, row));
    appendScreenshots(parts, d, run, row, '', eager);
  }
  if (!offline) parts.push(caseRetryControl(run, row));
  return h('div', { class: 'result-body' }, parts);
}

function caseRetryControl(run, row) {
  if (row.state?.outcome === 'pass' || row.prerequisite) return null;
  if (run.publication?.candidate_id) return null;
  return h('div', { class: 'row' }, rerunCaseButton(run, row.case_id));
}

function attemptHistory(detail) {
  const attempts = detail.attempts || [];
  if (!attempts.length) return null;
  return h('ol', { class: 'steps timeline', 'aria-label': '尝试历史' }, attempts.map((entry, index) =>
    h('li', {}, h('span', { class: 'step-text' }, `第 ${index + 1} 次`, entry.outcome && statePill(entry.outcome)))));
}

function buildUiAttemptSection(label, evidence, run, row, number, isEager) {
  const contents = [];
  appendAssertionResults(contents, evidence);
  contents.push(stepTimelines(evidence));
  appendScreenshots(contents, evidence, run, row, number ? label : '', isEager);
  return h('section', { class: 'stack', 'aria-label': label, dataset: number ? { attempt: number } : {} },
    h('b', {}, label), contents);
}

function buildUnattributedAttemptSummary(detail, captures, attributed) {
  const summary = { screenshots: (detail.screenshots || []).filter((name) => !attributed.has(name)) };
  if (captures.some((entry) => entry.kind !== 'login_probe' && !entry.ui?.steps)) {
    Object.assign(summary, { steps: detail.steps, pending_steps: detail.pending_steps, definition_steps: detail.definition_steps });
  }
  if (captures.some((entry) => !entry.ui?.assertions)) summary.assertions = detail.assertions;
  const hasFacts = ['steps', 'pending_steps', 'definition_steps', 'assertions', 'screenshots'].some((k) => summary[k]?.length);
  return hasFacts ? summary : null;
}

function uiAttemptSections(run, row, eager = false) {
  const detail = row.detail || {};
  if (row.kind !== 'ui' || !Array.isArray(detail.attempts)) return null;
  const captures = detail.attempts.filter((entry) => entry.kind !== 'postcondition');
  if (captures.length < 2) return null;
  const sections = [];
  const attributed = new Set();
  for (const [index, entry] of detail.attempts.entries()) {
    if (!entry.ui || entry.kind === 'postcondition') continue;
    for (const name of entry.ui.screenshots || []) attributed.add(name);
    sections.push(buildUiAttemptSection(`第 ${index + 1} 次`, entry.ui, run, row, index + 1, eager && sections.length === 0));
  }
  const summary = buildUnattributedAttemptSummary(detail, captures, attributed);
  if (summary) sections.push(buildUiAttemptSection('用例结果', summary, run, row, 0, eager && sections.length === 0));
  return sections;
}

const stepStates = { done: '已完成', pass: '已完成', passed: '已完成', failed: '失败', fail: '失败', blocked: '受阻', skipped: '跳过', cancelled: '已取消', running: '执行中', queued: '排队中', not_run: '未执行' };
const NAV_STEP_VERBS = new Set(['打开', '刷新页面', '新建标签页', '切换标签页', '关闭标签页', '跟随新窗口或关闭返回']);
const RUN_STEP_VERB_RE = /^(打开|刷新页面|点击|双击|悬停|输入|逐字输入|按键|勾选|取消勾选|选择|等待出现|等待消失|新建标签页|切换标签页|关闭标签页|跟随新窗口或关闭返回|识别验证码并填入)\s+(.*)$/;

function runStepBadge(step) {
  if (step.check) return { cls: 'accent', label: '断言', body: step.text };
  const match = RUN_STEP_VERB_RE.exec(step.text || '');
  if (match) return { cls: NAV_STEP_VERBS.has(match[1]) ? 'nav' : 'action', label: match[1], body: match[2] };
  return { cls: null, label: '', body: step.text };
}

function stepTimeline(steps, definition = false) {
  if (!steps.length) return null;
  return h('ol', { class: 'steps timeline', 'aria-label': definition ? '用例定义步骤' : '操作步骤' }, steps.map((step) => {
    const stepState = definition ? null : step.status;
    const observed = !definition && stepState !== 'not_run';
    const elapsed = observed && step.ms != null && !(step.error && step.ms === 0) ? fmtDuration(step.ms) : '';
    const first = observed && step.wait?.first_ms != null ? `首段回复 ${fmtDuration(step.wait.first_ms)}` : '';
    const facts = [stepStates[stepState], first, elapsed, observed && step.error].filter(Boolean);
    const badge = runStepBadge(step);
    return h('li', { class: stepState || '' },
      h('span', { class: 'step-text' }, badge.cls && [h('span', { class: `tag ${badge.cls}` }, badge.label), ' '], badge.body,
        observed && step.fallback && h('span', { class: 'tag' }, '备选定位')),
      facts.length > 0 && h('span', { class: 'step-sub' }, facts.join(' · ')));
  }));
}

function stepTimelines(detail) {
  const steps = detail.steps || [];
  const definitions = [...steps.filter((step) => step.status === 'definition_only'), ...(detail.definition_steps || [])];
  const actual = steps.filter((step) => step.status !== 'definition_only');
  const pending = (detail.pending_steps || []).map((step) => ({ ...step, status: 'not_run' }));
  return [stepTimeline([...actual, ...pending]), definitions.length > 0 && h('section', { class: 'stack' },
    h('h3', {}, '用例定义步骤'), stepTimeline(definitions, true))];
}

function assertionMark(check) {
  if (typeof check.passed !== 'boolean') return check.status === 'not_run' ? '未执行' : '—';
  return h('span', { class: `mark ${check.passed ? 'ok' : 'no'}`, 'aria-label': check.passed ? '通过' : '失败' },
    icon(check.passed ? 'check' : 'x'));
}

function appendAssertionResults(parts, d) {
  if (d.assertions?.length) {
    parts.push(h('table', { class: 'table checks' },
      h('thead', {}, h('tr', {}, ['', '断言', '期望', '实际'].map((t) => h('th', {}, t)))),
      h('tbody', {}, d.assertions.map((check) => h('tr', { class: check.passed === false ? 'bad' : '' },
        h('td', { style: 'width:28px' }, assertionMark(check)),
        h('td', {}, check.name, check.fallback && h('span', { class: 'tag' }, '备选定位'),
          check.elapsed_ms != null && h('div', { class: 'sub num' }, fmtDuration(check.elapsed_ms))),
        h('td', { class: 'mono' }, show(check.expected)),
        h('td', { class: 'mono' }, check.actual_excerpt && h('span', { class: 'tag' }, '摘录'), show(check.actual)))))));
  }
}

function httpFields(fields) {
  const items = fields.filter(([, value]) => value != null && value !== '');
  if (!items.length) return null;
  return h('div', {}, items.map(([label, value]) => [
    h('div', { class: 'sub io-label' }, label),
    h('pre', { class: 'code' }, typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
  ]));
}

function httpExchange(entry) {
  const { request, response } = entry;
  const method = request?.method;
  const nonempty = (value) => (value && Object.keys(value).length ? value : null);
  const line = [
    method && h('span', { class: `method ${method.toLowerCase()}` }, method),
    request?.url && h('span', { class: 'mono request-url' }, request.url),
    response?.status != null && h('span', { class: `tag${response.status < 400 ? ' accent' : ''}` }, `HTTP ${response.status}`),
  ].filter(Boolean);
  const body = response?.body === '' || (response?.body == null && response?.bytes === 0) ? '（空）' : response?.body;
  const fields = [
    httpFields([['请求头', nonempty(request?.headers)], ['查询参数', nonempty(request?.params)],
      ['请求体', request?.json ?? request?.body], ['表单', request?.form]]),
    httpFields([['响应头', nonempty(response?.headers)], ['响应体', body]]),
  ].filter(Boolean);
  if (!fields.length && response?.status != null) fields.push(httpFields([['响应状态', `HTTP ${response.status}`]]));
  if (!line.length && !fields.length && response?.bytes == null) return null;
  if (entry.duration_ms != null) line.push(h('span', { class: 'sub num' }, fmtDuration(entry.duration_ms)));
  if (response?.bytes != null) line.push(h('span', { class: 'sub num' }, `${response.bytes} B`));
  return { line, fields };
}

function httpExchanges(detail, duration) {
  const attempts = (detail.attempts || []).map((entry, index) => ({ entry, number: index + 1 }))
    .filter(({ entry }) => entry.kind !== 'postcondition');
  const records = attempts.map(({ entry, number }) => ({
    number,
    exchange: httpExchange({ ...entry, duration_ms: entry.duration_ms ?? (attempts.length === 1 ? duration : null) }),
  }));
  if (!records.at(-1)?.exchange) {
    records.push({ exchange: httpExchange({ ...detail, duration_ms: attempts.length <= 1 ? duration : null }) });
  }
  const captured = records.filter(({ exchange }) => exchange);
  return captured.map(({ number, exchange }) => ({
    ...exchange,
    label: attempts.length > 1 ? (number ? `第 ${number} 次` : '用例结果') : '',
  }));
}

function httpDetails(exchanges, row) {
  const records = exchanges.filter(({ fields }) => fields.length);
  if (!records.length) return null;
  return h('details', { class: 'more', open: row.state?.outcome === 'fail' || row.status === 'Fail' },
    h('summary', {}, '请求与响应详情'), records.map(({ label, fields }) => h('div', { class: 'stack' },
      label && h('b', {}, label), h('div', { class: 'io' }, fields))));
}

export { setRunScreenshotResolver };

function appendScreenshots(parts, d, run, row, attemptLabel = '', eager = false) {
  const shots = d.screenshots || [];
  for (const [index, name] of shots.entries()) {
    const url = resolveRunScreenshot(run, row, name);
    if (!url) continue;
    const isPrimary = eager && index === 0;
    const check = attemptLabel && d.assertions?.find((entry) => entry.passed === false && entry.screenshot === name);
    const prefix = attemptLabel ? `${attemptLabel} · ` : '';
    const desc = check ? `断言「${check.name}」失败时的截图` : '结束时的页面截图';
    const caption = `${prefix}${desc}`;
    parts.push(h('a', { class: 'shot', href: url, target: '_blank', rel: 'noreferrer', title: '在新标签页查看原图' },
      h('img', {
        src: url,
        alt: `${row.case_title} ${caption}`,
        loading: isPrimary ? 'eager' : 'lazy',
        decoding: 'async',
        fetchpriority: isPrimary ? 'high' : undefined,
      }),
      h('span', { class: 'sub' }, icon('image'), `${caption}（密码输入框已遮盖）`)));
  }
}

function show(value) {
  if (value === true) return '是';
  if (value === false) return '否';
  if (value === null || value === undefined) return '—';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > 160 ? h('details', { class: 'more' }, h('summary', {}, `${text.slice(0, 160)}…`), h('pre', { class: 'code' }, text)) : text;
}
