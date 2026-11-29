// Native reports keep business quality, performance and each conversation turn visible.
import { Component, h as v } from '../../vendor/preact-10.29.1.js';
import { h, icon, replace, api, go, href, route, live, refresh, statusPill, fmtTime, fmtDuration, fmtPercent, fmtNumber } from '../core.js';
import { empty, errorState } from '../ui.js';
import { stateResults } from '../status-view.js';
import { downloadRunHtml } from './run-export.js';
import { Glyph, NativeRegion } from '../ui-components.js';

import { returnToRuns } from './run-actions.js';
import { reportControls, reportStats, reportVerdict } from './report-controls.js';

const expanded = new Map();
const evidenceFiles = new Map();
const show = (value) => value == null ? '—' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
const names = {
  planned_cases: '计划对话数', completed_cases: '完成对话数', quality_passed: '质量通过数', quality_pass_rate: '质量通过率',
  failed_cases: '失败对话数', not_run_cases: '未执行对话数', sent_turns: '已发送轮次',
  concurrency: '并发会话数', elapsed_ms: '总耗时（ms）', throughput_turns_per_second: '吞吐（轮/秒）',
  p50_ms: 'P50 耗时（ms）', p95_ms: 'P95 耗时（ms）', p99_ms: 'P99 耗时（ms）', samples: '采样数', failed_samples: '失败采样数',
  elapsed_seconds: '总耗时（秒）', throughput_per_second: '吞吐（采样/秒）', max_threads: '最大线程数', error_rate: '错误率',
};
const fileUrl = (id, path) => `/api/native-runs/${encodeURIComponent(id)}/files/${String(path).split('/').map(encodeURIComponent).join('/')}`;

function runIdentity(run) {
  return `${run.project_name || run.project_id} · ${fmtTime(run.created_at)}`;
}

function outcomeReason(run) {
  const reason = run.reason || run.outcome?.reason;
  return reason && h('div', { class: 'banner bad' }, icon('warn'), reason);
}

async function allSummaries(id) {
  const rows = [];
  let cursor = null;
  do {
    const page = await api(`/native-runs/${encodeURIComponent(id)}?limit=100${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
    rows.push(...page.results);
    cursor = page.page?.has_more ? page.page.next_cursor : null;
  } while (cursor);
  return rows;
}

async function focusedResult(id, focus) {
  try { return { data: await api(`/native-runs/${encodeURIComponent(id)}?case=${encodeURIComponent(focus)}`) }; }
  catch (error) {
    if (!focus.startsWith('result:') && error.message.includes('相同用例编号')) {
      try { return { error, matches: (await allSummaries(id)).filter((row) => row.case_id === focus) }; }
      catch (problem) { return { error: problem }; }
    }
    return { error };
  }
}

function focusedPanel(run, focus, target) {
  if (!target) return null;
  if (target.error) return h('section', { class: 'card card-body stack', role: 'status' },
    h('p', { class: 'error' }, target.error.message),
    target.matches?.map((row) => h('a', { class: 'btn', href: href('native-runs/' + run.id, { ...Object.fromEntries(route().params), case: 'result:' + row.id }) },
      `查看结果 ${row.id} · ${row.case_title}`, stateResults(row))));
  const row = target.data.results[0];
  const key = run.id + '/' + row.id;
  if (!expanded.has(key)) expanded.set(key, true);
  return h('section', { class: 'card', 'aria-label': '定位的执行结果' },
    h('div', { class: 'card-head' }, h('h2', {}, '定位的执行结果'),
      h('a', { class: 'btn sm', href: href('native-runs/' + run.id, Object.fromEntries([...route().params].filter(([key]) => key !== 'case'))) }, '返回本次结果列表')),
    caseRow(run, row, target.data.case), h('p', { class: 'sub mono' }, '结果标识：' + focus));
}

function nativeSummary(run, offline = false) {
  const metrics = run.outcome?.metrics || {};
  const elapsed = Date.parse(run.finished_at) - Date.parse(run.started_at);
  const duration = metrics.elapsed_ms ?? (metrics.elapsed_seconds != null ? Math.round(metrics.elapsed_seconds * 1000)
    : Number.isFinite(elapsed) ? Math.max(0, elapsed) : null);
  return h('section', { class: 'card card-body stack report-summary' },
    h('div', { class: 'row wrap' }, h('div', { class: 'grow report-heading' }, h('h1', {}, '执行报告'),
      h('p', { class: 'sub' }, runIdentity(run))), reportVerdict(run)),
    ['Running', 'Queued'].includes(run.status) && h('p', { class: 'sub' },
      `${run.done || 0} / ${run.planned_unknown ? '目标数待执行器发现' : run.total} 已记录`),
    outcomeReason(run), reportStats(run, duration),
    !offline && reportControls(() => downloadNativeReport(run.id)));
}

async function downloadNativeReport(id) {
  const run = await api('/native-runs/' + encodeURIComponent(id) + '?all=1');
  const rows = run.results;
  if (!Array.isArray(rows) || run.page?.has_more || rows.some((row) => !row.detail)) {
    throw new Error('未取回本次原生运行的完整结果，请重新下载报告');
  }
  const evidence = run.outcome?.evidence || [];
  const content = h('main', { class: 'view report-document', id: 'view' }, nativeSummary(run, true),
    h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, '用例与多轮结果')),
      rows.length ? h('div', { class: 'result-list' }, rows.map((row) => caseRow(run, row, row.detail, true)))
        : h('p', { class: 'card-body sub' }, '没有用例结果')),
    evidence.length > 0 && h('section', { class: 'card card-body' }, h('h2', {}, '证据附件'),
      h('ul', {}, evidence.map((entry) => h('li', { class: 'mono' }, entry.path, entry.sha256 && ' · SHA-256 ' + entry.sha256)))));
  return downloadRunHtml(run, content);
}

export async function readView({ id }) {
  if (!id) { go('runs'); return null; }
  const { params } = route();
  const cursor = params.get('cursor');
  const focus = params.get('case');
  const [run, target] = await Promise.all([api(`/native-runs/${encodeURIComponent(id)}?limit=50${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`),
    focus ? focusedResult(id, focus) : null]);
  if (['Queued', 'Running'].includes(run.status)) live.until = Date.now() + 8000;
  return { run, target, params, cursor, focus };
}

function NativeSummary({ run }) {
  const version = JSON.stringify([run.id, run.project_name, run.created_at, run.state, run.status, run.reason, run.done,
    run.total, run.passed, run.failed, run.blocked, run.not_run, run.executed, run.planned_unknown,
    run.started_at, run.finished_at, run.outcome?.reason, run.outcome?.metrics]);
  return v(NativeRegion, { class: 'native-inline', version, build: () => nativeSummary(run) });
}

export function View({ run, target, params, cursor, focus }) {
  if (!run) return null;
  const id = run.id;
  const running = ['Queued', 'Running'].includes(run.status);
  const rows = run.results || [];
  const emptyRows = () => empty({ glyph: running ? 'clock' : 'runs', title: running ? '等待执行器产生结果' : '没有用例结果' });
  return [
    v('a', { class: 'back', href: returnToRuns() }, v(Glyph, { name: 'right' }), '返回执行记录'),
    v(NativeSummary, { run }),
    target && v(NativeRegion, { class: 'native-inline', version: JSON.stringify([focus, target.data, target.error?.message, target.matches]),
      build: () => focusedPanel(run, focus, target) }),
    v('section', { class: 'card' },
      v('div', { class: 'card-head' }, v('div', { class: 'grow' }, v('h2', null, '用例与多轮结果'),
        v('p', { class: 'sub' }, '展开用例核对问题、实际回答、断言和耗时。'))),
      rows.length ? v('div', { class: 'result-list' }, rows.map((row) =>
        v(NativeCase, { key: id + '/' + row.id, runId: id, row })))
        : v(NativeRegion, { version: running, build: emptyRows }),
      run.page?.has_more && v('div', { class: 'card-body row' },
        v('a', { class: 'btn', href: href('native-runs/' + id, { ...Object.fromEntries(params), case: '', cursor: run.page.next_cursor }) }, '下一页')),
      cursor && v('div', { class: 'card-body' },
        v('a', { class: 'btn', href: href('native-runs/' + id, Object.fromEntries([...params].filter(([key]) => !['cursor', 'case'].includes(key)))) }, '回到第一页'))),
    v(NativeRegion, { class: 'native-inline', version: JSON.stringify([run.report?.available, evidenceFiles.get(id)]),
      build: () => evidencePanel(run) }),
  ];
}

function metricsTable(metrics) {
  const entries = Object.entries(metrics).filter(([, value]) => value == null || typeof value !== 'object');
  if (!entries.length) return h('p', { class: 'sub' }, '当前执行器尚未提供性能统计。');
  return h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, '指标'), h('th', {}, '实际值'))),
    h('tbody', {}, entries.map(([key, value]) => h('tr', {}, h('td', {}, names[key] || key),
      h('td', { class: 'num' }, key.endsWith('_rate') ? fmtPercent(value) : typeof value === 'number' ? fmtNumber(Math.round(value * 1000) / 1000) : show(value))))));
}

function checksTable(checks, title) {
  if (!checks?.length) return h('p', { class: 'sub' }, `${title}：没有独立断言`);
  return h('div', { class: 'stack', style: 'gap:8px' }, h('h3', {}, title), h('table', { class: 'table checks' },
    h('thead', {}, h('tr', {}, ['', '断言', '期望', '实际'].map((label) => h('th', {}, label)))),
    h('tbody', {}, checks.map((check) => h('tr', { class: check.passed ? '' : 'bad' },
      h('td', {}, statusPill(check.passed ? 'Pass' : 'Fail')),
      h('td', {}, check.name || check.label || check.kind || '原生断言'),
      h('td', { class: 'mono' }, show(check.expected)), h('td', { class: 'mono' }, show(check.actual)))))));
}

function turnBody(turn) {
  return h('section', { class: 'stack', style: 'gap:12px' },
    h('div', { class: 'row wrap' }, h('h3', {}, `第 ${turn.turn} 轮`), ['Pass', 'Fail', 'NotRun'].includes(turn.status) && statusPill(turn.status)),
    h('div', {}, h('div', { class: 'sub' }, '问题'), h('pre', { class: 'code' }, show(turn.question))),
    h('div', {}, h('div', { class: 'sub' }, '实际回答'), h('pre', { class: 'code' }, show(turn.answer))),
    turn.reason && h('p', { class: 'error' }, turn.reason),
    checksTable(turn.assertions, '业务断言'), checksTable(turn.performance_assertions, '性能目标'),
    turn.timings && h('details', { class: 'more' }, h('summary', {}, '响应与流式耗时'), metricsTable(turn.timings)),
    turn.judgement && h('details', { class: 'more', open: turn.business_status !== 'Pass' }, h('summary', {}, '宿主判定与事实依据'),
      h('pre', { class: 'code' }, show(turn.judgement))));
}

function caseDetailChecks(detail) {
  return [detail.reason && h('p', { class: 'error' }, detail.reason),
    detail.turns?.length ? detail.turns.map(turnBody) : checksTable(detail.assertions, '原生断言')];
}

function caseDetails(detail) {
  return [...caseDetailChecks(detail),
    h('details', { class: 'more' }, h('summary', {}, '完整用例结果'), h('pre', { class: 'code' }, show(detail)))];
}

function caseHeading(row, detail) {
  return [icon('right', 'icon-svg caret'),
    h('span', { class: 'grow' }, h('b', {}, row.case_title), h('span', { class: 'sub mono' }, '　' + row.case_id),
      stateResults(row), row.state?.outcome !== 'pass' && row.state?.reason && h('span', { class: 'sub' }, row.state.reason)),
    h('span', { class: 'sub' }, `${row.turn_count ?? detail?.turns?.length ?? 0} 轮 · ${fmtDuration(row.duration_ms)}`)];
}

class NativeCase extends Component {
  constructor(props) {
    super(props);
    this.key = props.runId + '/' + props.row.id;
    this.state = { open: !!expanded.get(this.key), saved: null, error: null };
  }

  componentDidMount() { if (this.state.open) void this.load(); }

  componentDidUpdate(previous, previousState) {
    const revision = this.props.row.detail_ref?.content_revision;
    if (!this.state.open) this.request?.abort();
    else if (!previousState.open || revision !== previous.row.detail_ref?.content_revision) void this.load();
  }

  componentWillUnmount() { this.request?.abort(); }

  load = async () => {
    const { runId, row } = this.props;
    const revision = row.detail_ref?.content_revision;
    if (this.state.saved && this.state.saved.revision === revision) return;
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    if (this.state.error) this.setState({ error: null });
    try {
      const { case: detail } = await api('/native-runs/' + encodeURIComponent(runId) + '?case=' + encodeURIComponent('result:' + row.id),
        { signal: request.signal });
      if (!request.signal.aborted) this.setState({ saved: { detail, revision }, error: null });
    } catch (error) {
      if (!request.signal.aborted) this.setState({ error });
    }
  };

  toggle = () => {
    const open = !this.state.open;
    expanded.set(this.key, open);
    this.setState({ open });
  };

  render({ row }, { open, saved, error }) {
    const detail = saved?.detail;
    return v('div', { class: 'result', 'data-result': String(row.id) },
      v('button', { class: 'result-head', 'aria-expanded': String(open), onClick: this.toggle },
        v(NativeRegion, { tag: 'span', class: 'native-inline', version: JSON.stringify(row), build: () => caseHeading(row, detail) })),
      v('div', { class: 'result-body', hidden: !open },
        error && v(NativeRegion, { version: error, build: () => errorState(error, this.load) }),
        open && !detail && !error && v('p', { class: 'sub' }, '正在读取完整结果…'),
        detail && [
          v(NativeRegion, { class: 'native-inline', version: saved.revision, build: () => caseDetailChecks(detail) }),
          v('details', { class: 'more' }, v('summary', null, '完整用例结果'), v('pre', { class: 'code' }, show(detail))),
        ]));
  }
}

function caseRow(run, row, initial = null, offline = false) {
  const key = run.id + '/' + row.id;
  const open = offline || !!expanded.get(key);
  const body = h('div', { class: 'result-body', hidden: !open }, initial && caseDetails(initial));
  let loaded = !!initial;
  async function load() {
    replace(body, h('p', { class: 'sub' }, '正在读取完整结果…'));
    try {
      const detail = (await api(`/native-runs/${encodeURIComponent(run.id)}?case=${encodeURIComponent('result:' + row.id)}`)).case;
      replace(body, caseDetails(detail));
      loaded = true;
    } catch (error) { replace(body, errorState(error, load)); }
  }
  const button = h('button', { class: 'result-head', 'aria-expanded': String(open), onClick: () => {
    const open = body.hidden;
    expanded.set(key, open);
    body.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open && !loaded) load();
  } }, caseHeading(row, initial));
  if (open && !loaded) void load();
  return h('div', { class: 'result', dataset: { result: String(row.id) } }, button, body);
}

function evidencePanel(run) {
  const current = evidenceFiles.get(run.id);
  const entries = current?.entries;
  const content = h('div', { class: 'stack', style: 'gap:8px' },
    current?.error && h('p', { class: 'error', role: 'status' }, current.error + '；可以再次读取附件。'),
    entries && (entries.length ? entries.map((entry) => h('div', { class: 'stack', style: 'gap:2px' },
      h('a', { class: 'card-link', href: fileUrl(run.id, entry.path), target: '_blank', rel: 'noreferrer' }, entry.path),
      h('span', { class: 'sub mono' }, `${entry.size ?? '—'} 字节 · SHA-256 ${entry.sha256 || '未提供'}`))) : h('p', { class: 'sub' }, '尚无可下载的执行证据。')));
  const load = h('button', { class: 'btn', 'aria-label': '列出报告与证据附件', disabled: !run.report?.available || current?.loading, onClick: async () => {
    if (evidenceFiles.get(run.id)?.loading) return;
    const reading = { entries: evidenceFiles.get(run.id)?.entries, loading: true };
    evidenceFiles.set(run.id, reading);
    refresh();
    try {
      const outcome = await api(`/native-runs/${encodeURIComponent(run.id)}/files/outcome.json`);
      reading.entries = (outcome.evidence || []).filter((entry) => typeof entry.path === 'string');
    } catch (error) { reading.error = error.message; }
    finally { reading.loading = false; refresh(); }
  } }, current?.loading ? '正在读取附件…' : '列出报告与证据附件');
  return h('section', { class: 'card card-body stack' }, h('h2', {}, '原生报告与证据'),
    h('p', { class: 'sub' }, 'JTL、HTML、日志和对话证据按本次运行绑定；文件缺失或校验失败会明确报错。'), load, content);
}
