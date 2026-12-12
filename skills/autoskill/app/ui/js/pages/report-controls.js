// Execution reports share the verdict, six ISTQB summary counts, HTML download, coverage export/toggle and error-pack ZIP.
import { api, h, icon, attempt, toast, fmtDuration, href } from '../core.js';
import { statePill } from '../status-view.js';

let includeCoverageSummary = true;

export function isCoverageReportEnabled() {
  return includeCoverageSummary;
}

export function setCoverageReportEnabled(enabled) {
  includeCoverageSummary = Boolean(enabled);
  return includeCoverageSummary;
}

export function reportVerdict(run) {
  const outcome = run.state?.outcome;
  if (run.status === 'Queued') return statePill('queued');
  if (run.status === 'Running') return statePill('running');
  if (outcome === 'fail' || run.status === 'Fail' || (run.failed || 0) > 0) return statePill('fail', '', '不通过');
  if (outcome === 'blocked' || run.status === 'Blocked' || (run.blocked || 0) > 0) return statePill('blocked', '', '受阻');
  if ((outcome === 'pass' || (!outcome && run.status === 'Pass')) && run.total > 0 && run.passed === run.total && !run.not_run) {
    return statePill('pass');
  }
  return statePill('not_run');
}

export function reportStats(run, duration) {
  const passed = run.passed || 0;
  const failed = run.failed || 0;
  const blocked = run.blocked || 0;
  const notRun = run.not_run || 0;
  const total = run.total ?? 0;
  const executed = run.executed ?? (passed + failed + blocked);
  const stat = (label, value, tone = '') => h('div', { class: 'stat ' + tone },
    h('span', { class: 'stat-value' }, String(value)), h('span', { class: 'stat-label' }, label));
  return h('div', { class: 'stats' },
    stat('总用例', total),
    stat('本次执行', executed),
    stat('通过', passed, 'pass'),
    stat('失败', failed, 'fail'),
    stat('受阻', blocked, 'blocked'),
    stat('未执行', notRun),
    stat('总耗时', fmtDuration(duration)));
}

export function reportDownloadNotice(result) {
  if (!result) return;
  const warnings = result.warnings.length;
  toast(warnings ? `HTML 已生成，${warnings} 张截图未能嵌入，原因已写入报告` : 'HTML 报告已生成，可离线查看全部明细',
    { bad: warnings > 0 });
}

export async function exportCoverageMatrix(projectId) {
  const data = await api(`/projects/${encodeURIComponent(projectId)}/coverage/matrix`);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: `coverage-matrix-${projectId}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('覆盖矩阵 JSON 已导出');
  return data;
}

export function coverageReportControls(projectId, { includeCoverage = includeCoverageSummary, onToggle } = {}) {
  if (!projectId) return null;
  const toggleBtn = h('button', {
    class: 'btn sm',
    type: 'button',
    role: 'switch',
    'aria-checked': String(Boolean(includeCoverage)),
    onClick: () => {
      const next = setCoverageReportEnabled(toggleBtn.getAttribute('aria-checked') !== 'true');
      toggleBtn.setAttribute('aria-checked', String(next));
      toggleBtn.textContent = next ? '已含覆盖摘要' : '不含覆盖摘要';
      onToggle?.(next);
    },
  }, includeCoverage ? '已含覆盖摘要' : '不含覆盖摘要');
  const exportBtn = h('button', {
    class: 'btn',
    type: 'button',
    onClick: () => attempt(() => exportCoverageMatrix(projectId), exportBtn),
  }, icon('table'), '导出覆盖矩阵');
  const viewLink = h('a', { class: 'btn ghost', href: href('coverage', { project: projectId }) }, icon('spark'), '查看覆盖矩阵');
  return h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' }, toggleBtn, exportBtn, viewLink);
}

export function reportControls(download, { errorPackUrl = '', projectId = '', includeCoverage = includeCoverageSummary, onToggleCoverage } = {}) {
  const button = h('button', { class: 'btn', onClick: async () => {
    const result = await attempt(download, button);
    reportDownloadNotice(result);
  } }, icon('globe'), '下载 HTML 报告');
  const errorPack = errorPackUrl ? h('a', { class: 'btn', href: errorPackUrl, download: '' }, icon('folder'), '下载错误包 ZIP') : null;
  const coverage = coverageReportControls(projectId, { includeCoverage, onToggle: onToggleCoverage });
  return h('section', { class: 'row wrap', 'aria-label': '本次报告' }, button, errorPack, coverage);
}
