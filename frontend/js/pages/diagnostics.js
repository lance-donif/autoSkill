// Run actual local diagnostics and show unavailable dependencies without treating them as successful tests.
import { apiUrl, h, icon, replace, api, fmtTime } from '../core.js';

let generation = 0;
const show = (value) => value == null || value === '' ? '—' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
const flag = (ok, yes = '可用', no = '不可用') => h('span', { class: 'status ' + (ok ? 'pass' : 'blocked') }, icon(ok ? 'check' : 'warn'), ok ? yes : no);

function properties(values) {
  return h('dl', { class: 'stack', style: 'gap:8px' }, Object.entries(values).map(([name, value]) => h('div', { class: 'field', style: 'gap:4px' },
    h('dt', { class: 'sub' }, name), h('dd', { class: 'mono', style: 'margin:0;overflow-wrap:anywhere' }, show(value)))));
}

function doctorResult(report) {
  return h('div', { class: 'stack', role: 'status' },
    h('div', { class: 'row wrap' }, flag(report.ok, '运行环境完整', '运行环境缺少组件'), h('span', { class: 'sub' }, report.bundled_runtime ? '随包运行时' : '开发环境')),
    report.missing?.length > 0 && h('div', { class: 'banner', role: 'alert' }, icon('warn'), '缺少或检查未通过：' + report.missing.join('、')),
    properties({ 'Node.js': report.node ?? report.python, 平台: report.platform, 浏览器: report.chrome,
      页面录制器: report.recorder, 数据目录: report.workspace }),
    h('table', { class: 'table', 'aria-label': 'Node.js 运行时状态' },
      h('thead', {}, h('tr', {}, h('th', {}, '依赖'), h('th', {}, '状态'))),
      h('tbody', {}, Object.entries(report.modules || {}).map(([name, ok]) => h('tr', {}, h('td', { class: 'mono' }, name), h('td', {}, flag(ok)))))),
    report.browser_launch && h('div', { class: 'stack' }, h('h3', {}, '真实浏览器启动结果'), properties(report.browser_launch)),
    report.browser_versions && h('details', { class: 'more' }, h('summary', {}, '浏览器版本'), h('pre', { class: 'code' }, show(report.browser_versions))),
    report.hint && h('p', { class: 'hint' }, report.hint));
}

function verifyResult(report) {
  return h('div', { class: 'stack', role: 'status' }, flag(report.ok, '随包文件校验通过', '随包文件校验未通过'),
    h('p', { class: 'sub' }, `已按清单检查 ${report.files || 0} 个文件的 SHA-256。`),
    report.missing?.length > 0 && h('div', {}, h('h3', {}, '缺少文件'), h('pre', { class: 'code' }, report.missing.join('\n'))),
    report.changed?.length > 0 && h('div', {}, h('h3', {}, '内容发生变化'), h('pre', { class: 'code' }, report.changed.join('\n'))));
}

async function completedTask(initial, mine) {
  let task = initial;
  while (task.status === 'Running') {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (mine !== generation) return null;
    task = await api('/diagnostics/' + encodeURIComponent(task.id));
  }
  if (task.status !== 'Completed') throw new Error(task.error || '检查没有完成，请重试');
  return task;
}

function checkCard({ title, busy, actions, renderResult, mine }) {
  const result = h('div', { class: 'stack', 'aria-live': 'polite' });
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const progress = h('p', { class: 'sub', role: 'status', hidden: true });
  const buttons = actions.map(({ label, specification }) => h('button', { class: 'btn', onClick: async () => {
    for (const button of buttons) button.disabled = true;
    error.hidden = true;
    progress.hidden = false;
    progress.textContent = busy;
    try {
      const started = await api('/diagnostics', { method: 'POST', body: specification() });
      const task = await completedTask(started, mine);
      if (!task) return;
      replace(result, h('p', { class: 'sub' }, '检查时间：' + fmtTime(task.created_at)), renderResult(task.result));
    } catch (problem) { error.textContent = problem.message; error.hidden = false; }
    finally {
      progress.hidden = true;
      for (const button of buttons) button.disabled = false;
    }
  } }, icon('play'), label));
  return h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, title)),
    h('div', { class: 'card-body stack' }, h('div', { class: 'row wrap' }, buttons), progress, error, result));
}

export function render(view) {
  const mine = ++generation;
  replace(view, h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', {}, '运行诊断')),
    h('a', { class: 'btn', href: apiUrl('/diagnostics/logs/download'), download: 'autoskill-runtime-logs.jsonl' }, '导出运行日志')),
  checkCard({ title: '运行环境', busy: '正在检查运行环境…', mine,
    actions: [{ label: '检查运行环境', specification: () => ({ kind: 'doctor' }) },
      { label: '检查并启动浏览器', specification: () => ({ kind: 'doctor', launch: true }) }], renderResult: doctorResult }),
  checkCard({ title: '离线包文件', busy: '正在校验离线包文件…', mine,
    actions: [{ label: '校验离线包文件', specification: () => ({ kind: 'verify' }) }], renderResult: verifyResult }));
}
