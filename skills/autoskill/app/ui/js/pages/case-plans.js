// Inspect the saved case sheet, execution evidence and prior Excel versions.
import { Component, h as v, render as reconcile } from '../../vendor/preact-10.29.1.js';
import { h, replace, api, scope, route, go, href, refresh, attempt, fmtTime, statusAppearance, beforeRouteChange } from '../core.js';
import { drawer, closeOverlay, empty } from '../ui.js';
import { Glyph, NativeRegion } from '../ui-components.js';
import { projectIndex, runSettings } from '../shell.js';

const url = (project, session, suffix = '') => `/case-plans/${encodeURIComponent(project)}${suffix}?session=${encodeURIComponent(session)}`;
const readingPositions = new Map();
const sheetContexts = new WeakMap();
const DESIGN_FIELDS = ['id', 'module', 'title', 'type', 'priority', 'description', 'preconditions', 'steps', 'expected', 'source', 'business_path'];

beforeRouteChange(() => {
  const sheet = document.querySelector('#view .case-plan-groups');
  const context = sheetContexts.get(sheet);
  if (!context) return;
  const focused = document.activeElement;
  const row = sheet.contains(focused) && focused.closest('[data-case]');
  readingPositions.delete(context.address);
  readingPositions.set(context.address, { key: context.key, y: window.scrollY,
    optionsOpen: document.querySelector('#view .case-plan-options')?.open,
    closedBranches: [...sheet.querySelectorAll('.case-plan-tree:not([open])')].map((node) => node.dataset.branch),
    expanded: [...sheet.querySelectorAll('.case-plan-details[open]')].map((node) => node.closest('[data-case]').dataset.case),
    focus: row ? { case: row.dataset.case, identity: focused.dataset.readingId, tag: focused.tagName, href: focused.getAttribute('href') } : null });
  if (readingPositions.size > 16) readingPositions.delete(readingPositions.keys().next().value);
});

function restoreReadingPosition(sheet, { address, key }) {
  requestAnimationFrame(() => {
    if (!sheet.isConnected || location.hash !== address) return;
    const saved = readingPositions.get(address);
    readingPositions.delete(address);
    if (!saved || saved.key !== key) return;
    const options = sheet.closest('#view').querySelector('.case-plan-options');
    if (options) options.open = !!saved.optionsOpen;
    for (const branch of sheet.querySelectorAll('.case-plan-tree')) branch.open = !saved.closedBranches.includes(branch.dataset.branch);
    for (const details of sheet.querySelectorAll('.case-plan-details')) {
      details.open = saved.expanded.includes(details.closest('[data-case]').dataset.case);
    }
    if (saved.focus) {
      const row = sheet.querySelector(`[data-case="${CSS.escape(saved.focus.case)}"]`);
      const target = saved.focus.identity ? row?.querySelector(`[data-reading-id="${CSS.escape(saved.focus.identity)}"]`)
        : [...(row?.querySelectorAll(saved.focus.tag) || [])].find((node) => node.getAttribute('href') === saved.focus.href);
      target?.focus({ preventScroll: true });
    }
    window.scrollTo(0, saved.y);
  });
}

export async function readView() {
  const address = location.hash;
  const scoped = scope().projects;
  const { params } = route();
  const projects = await projectIndex();
  const projectId = projects.find((item) => item.id === params.get('project'))?.id
    || projects.find((item) => scoped.includes(item.id))?.id || projects[0]?.id;
  if (!projectId) return { projects, address };
  const session = params.get('session') || '';
  const data = await api(url(projectId, session));
  const key = JSON.stringify([data.project.id, data.session, data.task_id, data.version,
    data.rows.map((row) => DESIGN_FIELDS.map((field) => row[field]))]);
  return { data, projects, projectId, session: data.session ?? session, address, designKey: key };
}

function Status({ status }) {
  const [tone, text, glyph] = statusAppearance(status);
  return v('span', { class: 'status ' + tone }, v(Glyph, { name: glyph }), text);
}

function Heading({ data, newTask }) {
  const retained = data?.rows.some((row) => row.status === 'Fail' && row.evidence?.has_historical_failure && row.evidence.latest_execution?.status === 'Pass');
  return v('div', { class: 'page-head' }, v('div', { class: 'grow' }, v('h1', { tabIndex: -1 }, '测试用例表'),
    v('p', { class: 'sub' }, data ? `${data.project.name} · ${data.rows.length} 条用例 · ${data.summary?.Pass || 0} 通过 · ${data.summary?.Fail || 0} ${retained ? '曾失败（含后续复测）' : '失败'} · ${data.summary?.NotRun || 0} 未执行`
      : '先查看用例 Excel，再核对执行结果和问题证据。'),
    newTask && v('p', { class: 'sub', role: 'status' }, '已切换到新的用例表任务，以下显示本次设计与结果。')));
}

function SheetOptions({ data, projects, projectId, session }) {
  const project = v('select', { class: 'select', id: 'cp-project', 'aria-label': '用例表项目', value: projectId,
    onChange: (event) => go('case-plans', { project: event.currentTarget.value, projects: event.currentTarget.value }) },
  projects.map((item) => v('option', { key: item.id, value: item.id }, item.name)));
  const sheet = data.sessions?.length ? v('select', { class: 'select', id: 'cp-session', 'aria-label': '已有用例表', value: session,
    onChange: (event) => go('case-plans', { project: projectId, session: event.currentTarget.value }) },
  data.sessions.map((item) => v('option', { key: item.session, value: item.session },
    item.label || item.title || item.session || '默认用例表')))
    : v('span', { class: 'sub' }, '当前用例表：' + (session || '默认'));
  return v('details', { class: 'more case-plan-options' }, v('summary', null, '用例表选项'),
    v('div', { class: 'stack case-plan-options-panel' },
      v('div', { class: 'toolbar wrap case-plan-selectors' }, v('label', { for: 'cp-project' }, '项目'), project, sheet),
      v('div', { class: 'row wrap' },
        v('button', { class: 'btn', disabled: !data.history.length && !data.task_id, onClick: () => history(data) },
          v(Glyph, { name: 'clock' }), '历史版本'),
        v('button', { class: 'btn', onClick: refresh }, v(Glyph, { name: 'reset' }), '刷新结果'),
        v(NativeRegion, { class: 'native-inline', build: runSettings })),
      v('p', { class: 'sub' }, `版本 ${data.version}`),
      v('p', { class: 'sub' }, '在 DSH 对话中生成、执行和调整用例。结果按真实证据回填；测试内容改变后需重新执行。')));
}

export class View extends Component {
  state = { changedTask: null };

  componentDidMount() { this.rememberView(null); }

  componentDidUpdate(previous) { this.rememberView(previous); }

  rememberView(previous) {
    const { address, designKey: key, data } = this.props;
    const sheet = document.querySelector('#view .case-plan-groups');
    if (!sheet) return;
    sheetContexts.set(sheet, { address, key });
    if (previous?.address !== address) restoreReadingPosition(sheet, { address, key });
    if (!previous?.designKey || previous.designKey === key) return;
    if (previous.address === address && previous.data.task_id && data?.task_id && previous.data.task_id !== data.task_id) {
      this.setState({ changedTask: data.task_id });
    }
    if (previous.address === address || !document.activeElement?.closest('.case-plan-options')) {
      document.querySelector('#view h1').focus({ preventScroll: true });
    }
    window.scrollTo(0, 0);
  }

  render({ data, projects, projectId, session }, { changedTask }) {
    if (!data) return [v(Heading, {}), v('section', { class: 'card' }, v(NativeRegion, {
      build: () => empty({ title: '还没有用例 Excel', text: '在 DSH 对话中让 autoSkill 先生成用例 Excel，再按用例执行并更新结果。保存后可在这里查看。' }),
    }))];
    return [
      v(Heading, { data, newTask: !!data.task_id && changedTask === data.task_id }),
      v('div', { class: 'toolbar wrap case-plan-tools' },
        data.exists && v('a', { class: 'btn primary', href: '/api' + url(projectId, session, '/excel'), download: '' },
          v(Glyph, { name: 'table' }), '下载 14 列 Excel'),
        v(SheetOptions, { data, projects, projectId, session })),
      data.rows.length ? v(CaseGroups, { key: this.props.designKey, data })
        : v('section', { class: 'card' }, v(NativeRegion, { build: () => empty({ glyph: 'table', title: '这份用例表还没有设计用例',
          text: '请在原 DSH 对话中继续生成用例 Excel；已有链接会保留对应的用例表。' }) })),
    ];
  }
}

function CaseGroups({ data }) {
  const groups = new Map();
  for (const row of data.rows) {
    const path = Array.isArray(row.business_path) ? row.business_path.filter(Boolean) : [];
    if (path.length > 1 && path[0] === data.project.name) path.shift();
    if (!path.length) path.push(row.module || '未分组');
    let level = groups;
    let branch;
    for (const name of path) {
      if (!level.has(name)) level.set(name, { name, rows: [], children: new Map(), total: 0 });
      branch = level.get(name);
      branch.total += 1;
      level = branch.children;
    }
    branch.rows.push(row);
  }
  return v('div', { class: 'stack case-plan-groups' }, [...groups.values()].map((branch) => caseBranch(data, branch, [])));
}

function caseBranch(data, branch, ancestors) {
  const root = ancestors.length === 0;
  const path = [...ancestors, branch.name];
  const address = path.join(' / ');
  return v('section', { key: address, class: root ? 'card' : 'case-plan-branch', 'aria-label': (root ? '业务模块：' : '业务目录：') + address },
    v('details', { class: 'case-plan-tree', open: true, 'aria-label': '目录 ' + address, 'data-branch': JSON.stringify(path) },
      v('summary', { class: 'card-head case-plan-folder' }, v(Glyph, { name: 'right' }), v(root ? 'h2' : 'h3', { class: 'grow' }, branch.name),
        v('span', { class: 'sub' }, `${branch.total} 条用例`)),
      branch.rows.map((row) => caseRow(data, row)),
      branch.children.size > 0 && v('div', { class: 'case-plan-branches' },
        [...branch.children.values()].map((child) => caseBranch(data, child, path)))));
}

function sourceText(source) {
  if (!source) return '尚未记录来源';
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) return source.map(sourceText).join('\n');
  return [source.text, source.url, source.file].filter(Boolean).join('\n') || JSON.stringify(source, null, 2);
}

function caseRow(data, row) {
  const evidence = row.evidence || {};
  const latest = evidence.latest_execution;
  const executions = evidence.execution_history || [];
  const retested = latest && (executions.length > 1 || (evidence.has_historical_failure && latest.status === 'Pass'));
  const problem = row.status === 'Pass' ? null : evidence.reason || row.actual || null;
  const facts = [['preconditions', '前置条件'], ['steps', '测试步骤'], ['expected', '预期结果'], ['actual', '实际结果'], ['remarks', '备注']];
  const authors = [['author', '设计人'], ['executor', '执行人'], ['environment', '执行环境']]
    .filter(([key]) => row[key]).map(([key, label]) => `${label}：${row[key]}`).join(' · ');
  return v('article', { key: row.id, class: 'case-plan-row', 'data-case': row.id },
    caseOverview(data, row, evidence, problem, retested),
    v('details', { class: 'more case-plan-details' }, v('summary', {}, '查看步骤、预期与实际'),
      v('div', { class: 'case-plan-facts' }, facts.filter(([key]) => (key !== 'actual' || !retested) && (row[key] || ['steps', 'expected'].includes(key))).map(([key, label]) =>
        v('div', { key }, v('h3', { class: 'sub' }, label), v('p', { class: 'case-plan-text' }, row[key] || '尚未记录'))),
      row.source && v('div', {}, v('h3', { class: 'sub' }, '需求来源'), v('p', { class: 'case-plan-text' }, sourceText(row.source)))),
      retested && v('section', { class: 'stack', 'aria-label': '实际结果与复测记录' }, v('h3', {}, '实际结果与复测记录'),
        executions.map((entry, index) => v('div', { key: entry.run_id + '/' + entry.result_id },
          v('p', { class: 'row wrap' }, `第 ${index + 1} 次执行`, v(Status, { status: entry.status }), executionLink(entry, '查看本次执行', 'history')),
          v('p', { class: 'sub case-plan-text' }, entry.actual || entry.reason || '详见本次执行证据'),
          entry.reason && entry.actual && entry.reason !== entry.actual && v('p', { class: 'sub case-plan-text' }, entry.reason)))),
      (row.requirement_ids || []).map((identity) => {
        const requirement = data.requirements?.find((item) => item.id === identity);
        return v('p', { key: identity, class: 'sub' }, '关联需求：', requirement?.requirement_id || identity);
      }),
      authors && v('p', { class: 'sub' }, authors),
      evidence.materialized_case_id && v('p', { class: 'sub' }, '执行用例编号：' + evidence.materialized_case_id),
      (row.screenshots || []).map((source) => v('a', { key: source, class: 'card-link', href: source, target: '_blank', rel: 'noreferrer' }, '查看截图'))));
}

function caseOverview(data, row, evidence, problem, retested) {
  const latest = evidence.latest_execution;
  const stale = latest && row.status === 'NotRun' && evidence.current === false;
  const originalFailure = retested && evidence.execution_history.find((entry) => entry.status === 'Fail');
  const latestLabel = stale ? '查看历史执行' : retested ? '查看最新复测' : '查看真实执行证据';
  return v('div', { class: 'case-plan-overview' },
    v('div', {}, v('h3', {}, row.description || row.title || row.id), v('p', { class: 'sub mono' }, row.id)),
    caseOutcome(data, row, evidence, problem, retested, stale),
    v('div', { class: 'stack' }, originalFailure && executionLink(originalFailure, '查看原失败', 'original'),
      latest ? executionLink(latest, latestLabel)
        : evidence.run_id && executionLink(evidence, '查看真实执行证据')));
}

function caseOutcome(data, row, evidence, problem, retested, stale) {
  const latest = evidence.latest_execution;
  const conclusion = stale ? '当前定义尚未验证，需重新执行'
    : retested && evidence.has_historical_failure ? '本任务曾失败' : row.conclusion;
  return v('div', {}, v(Status, { status: row.status }), conclusion && v('span', { class: 'sub' }, ' ' + conclusion),
    (stale || !retested) && problem && v('p', { class: 'sub case-plan-problem' }, problem),
    (stale || retested) && v('p', { class: 'sub' }, stale ? '历史执行：' : '最新复测：', v(Status, { status: latest.status })),
    latest && publicationResult(latest, data.project.id, stale));
}

function executionLink(entry, label, identity = 'latest') {
  return entry.run_id && v('a', { class: 'card-link', 'data-reading-id': `${identity}:${entry.run_id}:${entry.result_id ?? ''}`, href: href('runs/' + entry.run_id,
    entry.result_id == null ? {} : { case: 'result:' + entry.result_id }) }, label);
}

function publicationResult(entry, projectId, historical = false) {
  const receipt = entry.publication;
  if (!receipt) return null;
  if (receipt.published_ids?.includes(entry.case_id)) return v('p', { class: 'sub' }, historical ? '该历史版本曾入库 · ' : '本次版本已入库 · ',
    v('a', { href: href('cases', { projects: projectId }) }, '查看测试用例'));
  if (!receipt.complete) return v('p', { class: 'sub' }, '入库结果待确认');
  const reason = receipt.unpublished?.[entry.case_id];
  return reason && v('p', { class: 'sub case-plan-problem' }, '未入库：' + reason);
}

function history(data) {
  let snapshotHost = null;
  const versions = h('section', { class: 'stack', 'aria-label': '设计历史版本' }, h('h3', {}, '设计历史版本'),
    !data.history.length && h('p', { class: 'sub' }, '尚无设计修改前的版本。'), data.history.map((item) => {
    const view = h('button', { class: 'btn sm' }, `查看版本 ${item.version}`);
    view.addEventListener('click', async () => {
      const snapshot = await attempt(() => api(url(data.project.id, data.session, '/history/' + item.version)), view);
      if (!snapshot || !versions.isConnected) return;
      if (snapshotHost) reconcile(null, snapshotHost);
      snapshotHost = h('div');
      replace(versions, h('p', {}, `历史版本 ${snapshot.version} · 保存于 ${fmtTime(snapshot.saved_at)}。这里保留当时的设计与证据，不代表当前设计验证。`), snapshotHost);
      reconcile(v(CaseGroups, { data: snapshot }), snapshotHost);
    });
    return h('div', { class: 'row wrap' }, h('span', { class: 'grow' }, `版本 ${item.version} · ${item.rows} 条 · ${fmtTime(item.saved_at)}`), view,
      h('a', { class: 'btn sm', href: '/api' + url(data.project.id, data.session, `/history/${item.version}/excel`), download: '' }, '下载历史 Excel'));
  }));
  const deliveries = h('section', { class: 'stack', 'aria-label': '以前任务交付' });
  const load = async () => {
    replace(deliveries, h('h3', {}, '以前任务交付'), h('p', { class: 'sub', role: 'status' }, '正在读取原任务报告…'));
    try {
      const result = await api(url(data.project.id, data.session, '/deliveries'));
      replace(deliveries, h('h3', {}, '以前任务交付'),
        !result.deliveries.length && h('p', { class: 'sub' }, '本会话尚无以前任务的报告。'),
        result.deliveries.map(previousDelivery));
    } catch (error) {
      replace(deliveries, h('h3', {}, '以前任务交付'), h('p', { class: 'error', role: 'status' }, '读取失败：' + error.message),
        h('button', { class: 'btn sm', onClick: load }, '重新读取'));
    }
  };
  const content = h('div', { class: 'stack' }, deliveries, versions);
  drawer({ title: '设计历史版本', subtitle: '修改前保存原设计与当时的真实证据；旧失败和旧预期不会被改写。', wide: true, body: content,
    foot: h('button', { class: 'btn', onClick: closeOverlay }, '关闭'),
    onClose: () => { if (snapshotHost) reconcile(null, snapshotHost); } });
  load();
}

function previousDelivery(item) {
  const report = item.report;
  const labels = [['NotRun', '未执行'], ['Pass', '通过'], ['Fail', '失败']];
  const legacySummary = Object.entries(report.summary_counts || {}).some(([key, count]) => count && !labels.some(([status]) => status === key));
  const counts = !legacySummary && labels.filter(([key]) => report.summary_counts?.[key]).map(([key, label]) => `${report.summary_counts[key]} ${label}`).join(' · ');
  const links = [['download_url', '下载原任务 Excel'], ['markdown_download_url', '下载原任务简报'], ['bugs_download_url', '下载原任务 Bug 清单']];
  return h('article', { class: 'card stack', dataset: { task: item.task_id } },
    item.title && h('h3', {}, item.title),
    h('p', { class: 'sub case-plan-text' }, item.task_id),
    report.generated_at && h('p', { class: 'sub' }, '报告生成于 ' + fmtTime(report.generated_at)),
    counts && h('p', {}, counts),
    report.status === 'ready' ? h('div', { class: 'row wrap' }, links.filter(([key]) => report[key]).map(([key, label]) =>
      h('a', { class: 'btn sm', href: report[key], download: '' }, label)))
      : h('p', { class: 'error', role: 'status' }, report.error || '原任务报告尚不可下载；文件状态不代表业务通过。'));
}
