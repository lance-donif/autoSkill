// Render a short task summary from the same immutable facts as the workbook.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CRUD_LABELS } from './control-playbooks.mjs';
import * as taskReportData from './task-report-data.mjs';

export const LABELS = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });

function htmlEscape(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function _text(value, limit = 160) {
  if (value === null || value === undefined || value === '') return '未记录';
  let text = String(value).replace(/\s+/g, ' ').trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  text = text.replace(/[\x00-\x1f\x7f]/g, '');
  if (text.length > limit) text = `${text.slice(0, limit)}…`;
  text = htmlEscape(text);
  return text.replace(/([\\`*_[\]|])/g, '\\$1');
}

/** A stored timestamp in the machine's local time; anything that is not a timestamp is returned as it is. */
export function localTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const two = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

export function _rounds(snapshot) {
  if (snapshot.kind === 'recording') return '录制定义，尚未回放';
  const roundSet = new Set();
  for (const item of snapshot.cases || []) {
    if (item.validation_round !== null && item.validation_round !== undefined) {
      roundSet.add(String(item.validation_round));
    }
  }
  const rounds = [...roundSet].sort();
  const values = [];
  if (snapshot.cycle_id) values.push(`周期 ${_text(snapshot.cycle_id)}`);
  if (rounds.length) values.push(`验证轮次 ${_text(rounds.join('、'))}`);
  return values.join('；') || '本次运行';
}

function formatCoveragePct(value) {
  if (value === null || value === undefined) return '未采集';
  return `${Math.round(value * 100)}%`;
}

function appendCoverageSection(lines, coverage) {
  if (!coverage?.measured) return;
  lines.push(
    '',
    '## 覆盖矩阵',
    '',
    `功能点覆盖 ${formatCoveragePct(coverage.feature_coverage)} ｜ 场景覆盖 ${formatCoveragePct(coverage.scenario_coverage)} ｜ 控件归属 ${formatCoveragePct(coverage.control_attribution)}`,
  );
  const matrix = Array.isArray(coverage.matrix) ? coverage.matrix : [];
  if (matrix.length) {
    lines.push('', '| 功能点 | 场景 | 用例 | 结果 |', '| --- | --- | --- | --- |');
    for (const row of matrix) {
      const feat = `${row.feature_id || ''} ${row.feature_name || ''}`.trim();
      const scen = `${row.scenario_id || ''} [${row.scenario_type || ''}] ${row.scenario_name || ''}`.trim();
      if (row.excluded) {
        lines.push(`| ${_text(feat, 60)} | ${_text(scen, 80)} | 范围外 | 范围外 |`);
      } else if (!Array.isArray(row.cases) || !row.cases.length) {
        lines.push(`| ${_text(feat, 60)} | ${_text(scen, 80)} | 未覆盖 | 未覆盖 |`);
      } else {
        const caseNames = row.cases.map((c) => c.id).join('、');
        const statuses = row.cases.map((c) => c.status || '未执行').join('、');
        lines.push(`| ${_text(feat, 60)} | ${_text(scen, 80)} | ${_text(caseNames, 60)} | ${_text(statuses, 40)} |`);
      }
    }
  }
  const outOfScope = Array.isArray(coverage.out_of_scope) ? coverage.out_of_scope : [];
  if (outOfScope.length) {
    lines.push('', '### 未纳入范围', '');
    for (const item of outOfScope) {
      lines.push(`- ${_text(item.target, 80)}：${_text(item.reason, 120)}`);
    }
  }
  const warnings = Array.isArray(coverage.warnings) ? coverage.warnings : [];
  if (warnings.length) {
    lines.push('', '### 覆盖提醒', '');
    for (const w of warnings) {
      lines.push(`- ${_text(w, 200)}`);
    }
  }
}

export function render(snapshot, { excelLink = null, excel_link = null } = {}) {
  const link = excelLink ?? excel_link ?? '';
  const summary = taskReportData.taskSummary(snapshot);
  const stats = summary.istqb;
  const metadata = snapshot.metadata || {};
  const project = snapshot.project || {};
  const started = metadata.started_at || metadata.created_at;
  const finished = metadata.finished_at || metadata.updated_at;
  const environment = summary.environment || [];
  const accountText = summary.account || '未指定/免登录';
  const lines = [
    '# 测试任务简报',
    '',
    `- 项目：${_text(project.name || snapshot.project_id)}`,
    `- 任务：${_text(snapshot.title)}（${_text(snapshot.task_id)}）`,
    `- 轮次：${_rounds(snapshot)}`,
    `- 时间：${_text(localTime(started))} → ${_text(localTime(finished))}`,
    `- 环境：${environment.length ? _text(environment.map((v) => String(v)).join('；'), 240) : '未记录'}`,
    `- 账号：${_text(accountText, 120)}`,
    `- 执行/流程状态：${_text(snapshot.status)}`,
    `- 结论：${_text(stats.conclusion, 120)}`,
    '',
    '## 结果汇总',
    '',
    `逻辑用例 ${summary.cases} 条；执行结果行 ${summary.execution_rows} 条。`,
    `总用例 ${stats.total} ｜ 本次执行 ${stats.executed} ｜ 通过 ${stats.passed} ｜ 失败 ${stats.failed} ｜ 受阻 ${stats.blocked} ｜ 未执行 ${stats.not_run}`,
    '',
    '| 结果 | 数量 |',
    '| --- | ---: |',
  ];
  // A blocked case is grouped under NotRun; the table names it the way the line above does.
  const blockedRows = Math.min(stats.blocked ?? 0, summary.counts.NotRun ?? 0);
  for (const [status, label] of Object.entries(LABELS)) {
    lines.push(`| ${label} | ${(summary.counts[status] ?? 0) - (status === 'NotRun' ? blockedRows : 0)} |`);
  }
  if (blockedRows) lines.push(`| 受阻 | ${blockedRows} |`);
  lines.push('', '## 主要问题', '');
  const issues = summary.issues || [];
  for (const issue of issues.slice(0, 5)) {
    let reason = String(issue.reason || '具体原因见 Excel').trim().split(/\r?\n/)[0] ?? '';
    if (reason.startsWith('{') || reason.startsWith('[')) reason = '原因明细见 Excel';
    lines.push(`- ${_text(issue.case_id)}：${issue.blocked ? '受阻' : _text(LABELS[issue.status] ?? issue.status)}；${_text(reason)}`);
  }
  if (issues.length > 5) {
    lines.push(`- 另有 ${issues.length - 5} 项问题，详见 Excel。`);
  }
  if (!issues.length) lines.push('本次汇总未发现主要问题。');
  const repairs = summary.repair_cases || [];
  if (repairs.length) {
    // A case that does not replay is a problem with the case, its data or the environment: it is listed here, never as a bug.
    lines.push('', '## 待修复用例（不是产品缺陷）', '', '| 用例 | 标题 | 状态 | 原因 |', '| --- | --- | --- | --- |');
    for (const row of repairs) {
      lines.push(`| ${_text(row.case_id)} | ${_text(row.title, 60)} | ${row.blocked ? '受阻' : '回放未通过'} | ${_text(row.reason, 200)} |`);
    }
  }
  const crudModules = Array.isArray(snapshot.crud?.modules) ? snapshot.crud.modules : [];
  if (crudModules.length || snapshot.crud?.reason) {
    const label = (ops) => (ops.length ? ops.map((op) => CRUD_LABELS[op] ?? op).join('、') : '无');
    lines.push('', '## 增删改查覆盖', '', '| 模块 | 已测 | 未测 |', '| --- | --- | --- |');
    for (const row of crudModules) lines.push(`| ${_text(row.module, 60)} | ${label(row.tested)} | ${label(row.missing)} |`);
    if (!crudModules.length) lines.push('| 全部模块 | 无 | 新增、查询、编辑、删除 |');
    if (snapshot.crud.reason) lines.push('', `未测说明：${_text(snapshot.crud.reason, 300)}`);
  }
  if (snapshot.blocker?.reason) {
    lines.push('', '## 环境阻塞', '', `- ${_text(snapshot.blocker.category || '环境')}：${_text(snapshot.blocker.reason, 300)}`);
  }
  appendCoverageSection(lines, summary.coverage);
  lines.push('', `[查看完整 Excel](${link})`, '');
  return [lines.join('\n'), summary];
}

export function writeText(destination, text) {
  const dest = String(destination);
  mkdirSync(dirname(dest), { recursive: true });
  const temporary = join(dirname(dest), `.${basename(dest)}.${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    const fd = openSync(temporary, 'w');
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readFileSync(temporary, 'utf8') !== text) {
      throw new Error('生成后的 Markdown 读回核验失败，未交付文件');
    }
    renameSync(temporary, dest);
    if (readFileSync(dest, 'utf8') !== text) {
      throw new Error('Markdown 保存后内容不一致，未交付文件');
    }
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
}

export function writeTask(snapshot, destination, options = {}) {
  const [text, summary] = render(snapshot, options);
  writeText(destination, text);
  return {
    markdown_validation: { markdown_readable: true },
    summary_counts: summary.counts,
    summary_cases: summary.cases,
    summary_execution_rows: summary.execution_rows,
  };
}

export const write_text = writeText;
export const write_task = writeTask;
