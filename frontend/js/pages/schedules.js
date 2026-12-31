// Schedules: run chosen cases at fixed times. Create, edit, pause, delete, run now.
import { Component, h as v } from '../../vendor/preact-10.29.1.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { projectIndex } from '../shell.js';
import { ensurePreferences } from '../preferences.js';
import { h, replace, api, scope, scopeQuery, go, href, route, attempt, toast, fmtTime, fmtUntil, ENGINE, refresh } from '../core.js';
import { drawer, closeOverlay, confirm, menuItem, moreMenu, preferredHeaded } from '../ui.js';

const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
const DEFAULT_TASK_LIMIT = 50;
let taskPagerScope = '';
let taskCursorStack = [];

function calendarZone(rule) {
  return rule && ['daily', 'weekly'].includes(rule.kind) ? rule.timezone || 'Asia/Shanghai' : null;
}

function readTaskNextCursor(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const raw = payload.next_cursor;
  if (raw && typeof raw === 'object') {
    const ms = raw.cursor_ms ?? payload.next_cursor_ms;
    const id = raw.cursor_id ?? payload.next_cursor_id ?? '';
    if (ms != null && ms !== '') return { cursor_ms: String(ms), cursor_id: String(id), after_id: null };
  }
  if (typeof raw === 'string' && raw) return { after_id: raw, cursor_ms: null, cursor_id: null };
  if (payload.next_cursor_id) {
    const ms = payload.next_cursor_ms;
    return ms != null && ms !== ''
      ? { cursor_ms: String(ms), cursor_id: String(payload.next_cursor_id), after_id: null }
      : { after_id: String(payload.next_cursor_id), cursor_ms: null, cursor_id: null };
  }
  return null;
}

export async function readView() {
  const { params } = route();
  const afterId = params.get('after_id') || '';
  const cursorMs = params.get('cursor_ms') || '';
  const cursorId = cursorMs ? (params.get('cursor_id') || '') : '';
  const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
  const limit = Math.max(1, Number(params.get('limit') || DEFAULT_TASK_LIMIT) || DEFAULT_TASK_LIMIT);
  const useCursor = Boolean(afterId || cursorMs);
  const query = scopeQuery({
    limit,
    ...(useCursor ? { after_id: afterId, cursor_ms: cursorMs, cursor_id: cursorId } : { offset: offset || '' }),
  });
  const emptyProject = scope().projects.length > 0;
  const requestedNew = params.has('new');
  const [taskPayload, projects] = await Promise.all([api('/tasks' + query), projectIndex()]);
  const tasks = Array.isArray(taskPayload) ? taskPayload : (Array.isArray(taskPayload?.items) ? taskPayload.items : []);
  const dataId = Array.isArray(taskPayload) ? '' : (taskPayload?.data_id || '');
  const total = typeof taskPayload?.total === 'number' ? taskPayload.total : tasks.length;
  const scopeKey = `${dataId}|${scope().projects.join(',')}|${limit}`;
  if (taskPagerScope !== scopeKey || (!useCursor && offset === 0)) {
    taskPagerScope = scopeKey;
    taskCursorStack = [];
  }
  const nextCursor = readTaskNextCursor(taskPayload);
  const cursorNow = useCursor ? { after_id: afterId || null, cursor_ms: cursorMs || null, cursor_id: cursorId || null } : null;
  const pagination = { limit, offset, total, useCursor, cursorNow, nextCursor, count: tasks.length, params: Object.fromEntries(params) };
  return { tasks: tasks.map(task => ({...task, data_id: dataId})), projects, emptyProject, requestedNew, pagination };
}

async function setEnabled(event, task) {
  event.stopPropagation();
  const body = { enabled: !task.enabled, expected_revision: task.revision };
  const done = await attempt(() => api('/tasks/' + task.id, { method: 'PATCH', body }), event.currentTarget);
  if (done) { toast(done.enabled ? `已启用，下次执行：${fmtUntil(done.next_due)}` : '已暂停'); refresh(); }
}

async function runNow(event, task) {
  event.stopPropagation();
  const run = await attempt(() => api(`/tasks/${task.id}/run`, { method: 'POST', body: {} }), event.currentTarget);
  if (run) go('runs/' + run.id);
}

async function removeTask(task) {
  if (!(await confirm({ title: `删除「${task.title}」？`, text: '任务会被删除，已经产生的执行记录会保留。', action: '删除', danger: true }))) return;
  if (await attempt(() => api('/tasks/' + task.id, {method:'DELETE', body:{expected_data_id:task.data_id, expected_revision:task.revision}}))) { toast('已删除'); refresh(); }
}

function TaskRow({ task, projects }) {
  const zone = calendarZone(task.rule);
  const edit = () => editor(task, refresh, projects);
  return v('tr', { onClick: edit },
    v('td', { style: 'width:56px' }, v('button', {
      type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(task.enabled),
      'aria-label': `${task.enabled ? '暂停' : '启用'}「${task.title}」`, onClick: (event) => setEnabled(event, task),
    })),
    v('td', null, v('button', { type: 'button', class: 'title case-title', 'aria-haspopup': 'dialog', onClick: (event) => { event.stopPropagation(); edit(); } }, task.title), v('div', { class: 'sub' }, taskDescription(task))),
    v('td', null, task.rule_text, zone && zone !== 'local' && zone !== ZONE && v('div', { class: 'sub' }, zone)),
    v('td', { class: 'sub num' }, task.enabled
      ? [fmtUntil(task.next_due), v('div', { class: 'muted' }, fmtTime(task.next_due))] : '已暂停'),
    v('td', null, task.last_status
      ? v(task.last_run_id ? 'a' : 'span', {href: task.last_run_id ? href('runs/' + task.last_run_id) : undefined, class:'stack'},
        ({passed:'通过', failed:'失败', blocked:'未能执行', running:'执行中'})[task.last_status] || task.last_status,
        task.last_finished && v('span', {class:'sub num'}, fmtTime(task.last_finished)))
      : v('span', { class: 'sub' }, '未执行')),
    v('td', { class: 'actions', onClick: (event) => event.stopPropagation() }, v('div', { class: 'row-action-controls' },
      v('button', { type: 'button', class: 'btn sm', title: '不等到计划时间，现在就执行一次', onClick: (event) => runNow(event, task) },
        v(Glyph, { name: 'play' }), '立即运行'),
      v(NativeRegion, { class: 'native-inline', version: JSON.stringify(task),
        build: () => moreMenu(`更多操作「${task.title}」`, (menu, close) => {
          menu.append(menuItem('编辑', { glyph: 'edit', onPick: () => { close(); edit(); } }));
          menu.append(menuItem('删除', { glyph: 'trash', onPick: () => { close(); removeTask(task); } }));
        }, true) }))));
}

function ScheduleTable({ tasks, projects }) {
  const columns = ['启用', '任务', '执行规则', '下次执行', '上次结果', ''];
  return v('div', { class: 'table-scroll' },
    v('table', { class: 'table' }, v('thead', null, v('tr', null, columns.map((title) =>
      v('th', { key: title, class: title ? '' : 'actions' }, title)))),
    v('tbody', null, tasks.map((task) => v(TaskRow, { key: task.id, task, projects })))));
}

function TaskPager({ pagination }) {
  if (!pagination) return null;
  const { limit, offset, total, useCursor, cursorNow, nextCursor, count, params } = pagination;
  const hasPrev = useCursor || offset > 0;
  const hasNext = Boolean(nextCursor) || (!useCursor && offset + limit < total);
  if (!hasPrev && !hasNext) return null;
  const goPrev = () => {
    if (useCursor) {
      const prev = taskCursorStack.pop() || {};
      go('schedules', { ...params, offset: null, after_id: prev.after_id || null, cursor_ms: prev.cursor_ms || null, cursor_id: prev.cursor_id || null });
      return;
    }
    const prevOffset = Math.max(0, offset - limit);
    go('schedules', { ...params, offset: prevOffset || null, after_id: null, cursor_ms: null, cursor_id: null });
  };
  const goNext = () => {
    if (nextCursor) {
      taskCursorStack.push(cursorNow || {});
      go('schedules', { ...params, offset: null, after_id: nextCursor.after_id || null, cursor_ms: nextCursor.cursor_ms || null, cursor_id: nextCursor.cursor_id || null });
      return;
    }
    go('schedules', { ...params, offset: offset + limit, after_id: null, cursor_ms: null, cursor_id: null });
  };
  const summary = useCursor ? `本页 ${count} 条 / 共 ${total} 条` : `${offset + 1}–${Math.min(offset + limit, total)} / ${total}`;
  return v('nav', { class: 'card-body row', 'aria-label': '定时任务分页', style: 'justify-content:flex-end;gap:8px' },
    v('span', { class: 'sub num' }, summary),
    v('button', { type: 'button', class: 'btn sm', disabled: !hasPrev, onClick: goPrev }, '上一页'),
    v('button', { type: 'button', class: 'btn sm', disabled: !hasNext, onClick: goNext }, '下一页'));
}

export class View extends Component {
  componentDidMount() { this.openRequestedEditor(); }

  componentDidUpdate(previous) {
    if (!previous.requestedNew || !previous.projects.length) this.openRequestedEditor();
  }

  openRequestedEditor() {
    if (this.props.requestedNew && this.props.projects.length) this.create();
  }

  create = () => editor(null, refresh, this.props.projects);

  render({ tasks, projects, emptyProject, pagination }) {
    const enabled = tasks.filter((task) => task.enabled).length;
    const create = () => v('button', { type: 'button', class: 'btn primary', disabled: !projects.length, onClick: this.create },
      v(Glyph, { name: 'plus' }), '新建定时任务');
    return [
      v('div', { class: 'page-head' }, v('div', { class: 'grow' }, v('h1', null, '定时任务'),
        tasks.length > 0 && v('p', { class: 'sub' }, `${enabled} 个启用 · ${tasks.length - enabled} 个暂停`)),
      tasks.length > 0 && create()),
      v('p', {class:'sub'}, '任务由正在运行的本机服务执行。关闭服务后，错过的多次执行将在重启后合并为一次。'),
      v('section', { class: 'card' }, tasks.length
        ? [v(ScheduleTable, { tasks, projects }), v(TaskPager, { pagination })]
        : v('div', { class: 'empty' }, v('div', { class: 'art' }, v(Glyph, { name: 'clock' })),
          v('h3', null, emptyProject ? '项目暂无定时任务' : '暂无定时任务'),
          v('div', { class: 'row wrap' }, projects.length ? create()
            : v('a', { class: 'btn', href: href('cases') }, '先创建一个项目')))),
    ];
  }
}

function taskDescription(task) {
  if (task.kind === 'maintenance') return `${task.project_name || task.project_id} · 旧工作流任务已停用`;
  const headed = task.headed ?? task.effective_headed ?? preferredHeaded();
  const context = [task.environment_name, task.account_label].filter(Boolean);
  const cids = Array.isArray(task.case_ids) ? task.case_ids : [];
  return [task.project_name || task.project_id, ...context, cids.length ? cids.length + ' 条用例' : '全部用例',
    ENGINE[task.engine] || 'playwright-cli', headed ? '显示浏览器窗口' : '隐藏浏览器窗口'].join(' · ');
}

function projectEnvs(project) {
  return Array.isArray(project?.environments) ? project.environments : [];
}

function envAccounts(project, env) {
  if (!env) return [];
  if (Array.isArray(env.accounts)) return env.accounts;
  const all = Array.isArray(project?.accounts) ? project.accounts : [];
  if (Array.isArray(env.account_ids) && env.account_ids.length) {
    return env.account_ids.map((id) => all.find((acc) => acc.id === id)).filter(Boolean);
  }
  return all;
}

function scheduleContextEditor(task, projectSelect, projects) {
  const envSelect = h('select', { class: 'select', id: 'tk-env', 'aria-label': '运行环境' });
  const envField = h('div', { class: 'field', hidden: true }, h('label', { for: 'tk-env' }, '运行环境'), envSelect);
  const accSelect = h('select', { class: 'select', id: 'tk-account', 'aria-label': '运行账号' });
  const accField = h('div', { class: 'field', hidden: true }, h('label', { for: 'tk-account' }, '运行账号'), accSelect);

  const selectedProject = () => projects.find((item) => item.id === projectSelect.value) || null;
  const selectedEnv = () => projectEnvs(selectedProject()).find((item) => item.id === envSelect.value) || null;

  function paintAccounts(preferredAccountId) {
    const proj = selectedProject();
    const env = selectedEnv();
    if (!env?.login_required) {
      accField.hidden = true;
      replace(accSelect);
      return;
    }
    accField.hidden = false;
    const accounts = envAccounts(proj, env);
    if (!accounts.length) {
      replace(accSelect, h('option', { value: '', disabled: true, selected: true }, '未配置账号'));
      return;
    }
    const wanted = preferredAccountId || env.default_account_id || accounts[0].id;
    replace(accSelect, accounts.map((acc) => h('option', { value: acc.id, selected: acc.id === wanted }, acc.label || acc.username || acc.id)));
  }

  function paintEnvs(initial = false) {
    const proj = selectedProject();
    const envs = projectEnvs(proj);
    if (!envs.length) {
      envField.hidden = true;
      accField.hidden = true;
      replace(envSelect);
      replace(accSelect);
      return;
    }
    envField.hidden = false;
    const fallback = envs.find((item) => item.is_default)?.id || proj.active_environment_id || envs[0].id;
    const wantedEnv = initial && task?.environment_id && envs.some((item) => item.id === task.environment_id) ? task.environment_id : fallback;
    replace(envSelect, envs.map((env) => h('option', { value: env.id, selected: env.id === wantedEnv }, env.name + (env.is_default ? '（默认）' : ''))));
    paintAccounts(initial && task?.environment_id === wantedEnv ? task.account_id : '');
  }

  envSelect.addEventListener('change', () => paintAccounts(''));
  paintEnvs(true);

  return {
    node: h('div', { class: 'stack' }, envField, accField),
    onProjectChange: () => paintEnvs(false),
    values() {
      const envs = projectEnvs(selectedProject());
      if (!envs.length && !task?.environment_id && !task?.account_id) return {};
      const env = selectedEnv();
      return {
        environment_id: env?.id || '',
        account_id: env?.login_required ? (accSelect.value || '') : '',
      };
    },
  };
}

function editor(task, done, projects) {
  if (!projects.length) { toast('先创建项目，再安排定时任务', { bad: true }); return; }
  const rule = task?.rule?.kind && task.rule.kind !== 'manual' ? task.rule : { kind: 'daily', time: '09:00' };
  const picked = new Set(Array.isArray(task?.case_ids) ? task.case_ids : []);
  let cases = [];
  let caseLoadVersion = 0;

  const title = h('input', { class: 'input', id: 'tk-title', value: task ? task.title : '', placeholder: '例如：每日回归', autofocus: !task });
  const project = h('select', { class: 'select', id: 'tk-project', disabled: !!task },
    projects.map((p) => h('option', { value: p.id, selected: task ? task.project_id === p.id : scope().projects[0] === p.id }, p.name)));
  const headed = h('input', { class: 'check', type: 'checkbox', id: 'tk-headed', checked: task ? (task.headed ?? task.effective_headed ?? preferredHeaded()) : preferredHeaded() });
  let headedTouched = false;
  headed.addEventListener('change', () => { headedTouched = true; });
  const kind = h('div', { class: 'seg', role: 'group', 'aria-label': '执行规则' });
  const detail = h('div', { class: 'stack', style: 'gap:12px' });
  const caseBox = h('div', { class: 'case-pick' });
  const allCases = h('input', { class: 'check', type: 'checkbox', checked: !picked.size, id: 'tk-all' });
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const current = { kind: rule.kind, time: rule.time || '09:00', days: new Set(rule.days || [0, 1, 2, 3, 4]), minutes: rule.minutes || 60,
    timezone: (task && calendarZone(task.rule)) || 'local',
    at: rule.at ? new Date(rule.at) : new Date(Date.now() + 3600000) };
  const initialRule = task && task.rule?.kind !== 'manual' ? JSON.stringify(scheduleRule(current)) : null;
  const contextEditor = scheduleContextEditor(task, project, projects);
  const replayFields = h('div', { class: 'stack' },
    contextEditor.node,
    h('div', { class: 'field' }, h('span', { class: 'label' }, '执行哪些用例'),
      h('label', { class: 'row', for: 'tk-all' }, allCases, '全部用例'), caseBox),
    h('div', { class: 'field' }, h('label', { class: 'row', for: 'tk-headed' }, headed, '显示浏览器窗口')));

  function paintRule() {
    replace(kind, [['daily', '每天'], ['weekly', '每周'], ['interval', '固定间隔'], ['at', '仅一次']].map(([value, label]) => h('button', {
      'aria-pressed': String(current.kind === value), onClick: () => { current.kind = value; paintRule(); },
    }, label)));
    const time = h('input', { class: 'input', type: 'time', value: current.time, style: 'width:140px', 'aria-label': '执行时间', onChange: (event) => { current.time = event.target.value; } });
    if (current.kind === 'daily') replace(detail, h('div', { class: 'row' }, '每天', time, '执行'));
    if (current.kind === 'weekly') {
      replace(detail, h('div', { class: 'row wrap' }, DAYS.map((label, index) => h('button', {
        class: 'btn sm' + (current.days.has(index) ? ' primary' : ''), 'aria-pressed': String(current.days.has(index)),
        onClick: () => { if (current.days.has(index)) current.days.delete(index); else current.days.add(index); paintRule(); },
      }, label))), h('div', { class: 'row' }, '在', time, '执行'));
    }
    if (current.kind === 'interval') {
      const options = [15, 30, 60, 120, 360, 720];
      if (rule.kind === 'interval' && !options.includes(rule.minutes)) options.push(rule.minutes);
      replace(detail, h('div', { class: 'row' }, '每隔', h('select', { class: 'select', style: 'width:160px', 'aria-label': '间隔', onChange: (event) => { current.minutes = Number(event.target.value); } },
        options.sort((a, b) => a - b).map((value) => h('option', { value, selected: current.minutes === value },
          value % 60 === 0 ? `${value / 60} 小时` : `${value} 分钟`))), '执行一次'));
    }
    if (current.kind === 'at') {
      const local = Number.isFinite(current.at.getTime())
        ? new Date(current.at.getTime() - current.at.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
      replace(detail, h('div', { class: 'row' }, '在', h('input', { class: 'input', type: 'datetime-local', value: local, style: 'width:230px', 'aria-label': '执行时间',
        onChange: (event) => { current.at = new Date(event.target.value); } }), '执行一次'));
    }
    if (current.kind !== 'interval') detail.append(h('span', { class: 'hint' }, `执行时区为 ${current.kind === 'at' || current.timezone === 'local' ? ZONE : current.timezone}`));
  }
  function paintCases() {
    caseBox.hidden = allCases.checked;
    replace(caseBox, cases.map((item) => {
      const box = h('input', { class: 'check', type: 'checkbox', checked: picked.has(item.case_id) });
      box.addEventListener('change', () => { if (box.checked) picked.add(item.case_id); else picked.delete(item.case_id); });
      return h('label', { class: 'row' }, box, h('span', { class: 'grow ellipsis' }, item.title), h('span', { class: 'sub mono' }, item.case_id));
    }));
  }
  async function loadCases() {
    const version = ++caseLoadVersion;
    try {
      const data = await api('/cases?projects=' + encodeURIComponent(project.value));
      if (version !== caseLoadVersion || !project.isConnected) return;
      cases = data.items.filter((item) => item.replayable);
      paintCases();
    } catch (problem) {
      if (version === caseLoadVersion && project.isConnected) toast(problem.message, { bad: true });
    }
  }
  project.addEventListener('change', () => {
    picked.clear();
    cases = [];
    paintCases();
    contextEditor.onProjectChange();
    void loadCases();
  });
  allCases.addEventListener('change', paintCases);

  function buildTaskBody() {
    return {
      title: title.value, project_id: project.value,
      case_ids: allCases.checked ? [] : [...picked],
      ...(!task || headedTouched ? { headed: headed.checked } : {}),
      ...contextEditor.values(),
      ...ruleChange(current, initialRule),
      ...(task ? { expected_revision: task.revision } : {}),
    };
  }

  const save = h('button', { class: 'btn primary' }, task ? '保存' : '创建任务');
  save.addEventListener('click', async () => {
    error.hidden = true;
    if (!allCases.checked && !picked.size) { error.textContent = '请至少选择一条用例，或勾选「全部用例」'; error.hidden = false; return; }
    try {
      const body = buildTaskBody();
      save.disabled = true;
      const saved = await api(task ? '/tasks/' + task.id : '/tasks', { method: task ? 'PATCH' : 'POST', body });
      closeOverlay();
      toast(`已保存，下次执行：${fmtUntil(saved.next_due)}`);
      if (route().params.get('new')) go('schedules', { new: null }); else done();
    } catch (problem) { error.textContent = problem.message; error.hidden = false; } finally { save.disabled = false; }
  });

  const deferred = h('div', { class: 'stack' });
  const panel = drawer({
    title: task ? '编辑定时任务' : '新建定时任务',
    body: [
      h('div', { class: 'field' }, h('label', { for: 'tk-title' }, '任务名称'), title),
      h('div', { class: 'field' }, h('label', { for: 'tk-project' }, '项目'), project),
      deferred,
    ],
    foot: [h('button', { class: 'btn', onClick: () => closeOverlay() }, '取消'), save],
  });
  setTimeout(() => {
    if (!panel?.isConnected) return;
    paintRule();
    deferred.append(
      h('div', { class: 'field' }, h('span', { class: 'label' }, '什么时候执行'), kind, detail),
      replayFields,
      error,
    );
    void ensurePreferences().then(() => {
      if (!task && !headedTouched && headed.isConnected) headed.checked = preferredHeaded();
    }).catch(() => undefined);
    void loadCases();
  }, 0);
}

function scheduleRule(current) {
  return current.kind === 'daily' ? { kind: 'daily', time: current.time, timezone: current.timezone }
    : current.kind === 'weekly' ? { kind: 'weekly', time: current.time, days: [...current.days].sort(), timezone: current.timezone }
      : current.kind === 'interval' ? { kind: 'interval', minutes: current.minutes }
        : { kind: 'at', at: current.at.toJSON() };
}

function ruleChange(current, initialRule) {
  const rule = scheduleRule(current);
  if (rule.kind === 'at' && !rule.at) throw new Error('请选择有效的执行时间');
  return JSON.stringify(rule) === initialRule ? {} : { rule };
}
