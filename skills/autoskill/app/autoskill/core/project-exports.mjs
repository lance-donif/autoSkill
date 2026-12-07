// Render the standalone project workbook and Markdown report.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Alignment, Font, loadWorkbook, PatternFill, Workbook } from '../xlsx.mjs';
import {
  API_COLS, cellText, COMMON, coverage, merged, now, read, requireValid, RESULT_COLS, STATES, summary, VERSION, write,
} from './store.mjs';

const STATUS_COLORS = { Pass: 'E2F0D9', Fail: 'FCE4D6', Blocked: 'FFF2CC', 'Not Run': 'E7E6E6' };

function appendSheet(wb, name, cols, data) {
  const ws = wb.create_sheet(name);
  ws.append(cols.map(([, label]) => label));
  ws.freeze_panes = 'A2';
  for (const obj of data) {
    ws.append(cols.map(([key]) => cellText(obj[key] ?? '')));
    for (const cell of ws.row(ws.max_row)) {
      cell.data_type = 's';
    }
  }
  ws.auto_filter.ref = ws.dimensions;
  cols.forEach(([key], idx) => {
    const colIdx = idx + 1;
    const width = ['steps', 'expected', 'actual', 'extensions', 'json', 'assertions'].includes(key) ? 46 : 24;
    ws.column_dimensions[ws.cell(1, colIdx).column_letter].width = width;
    const hdr = ws.cell(1, colIdx);
    hdr.font = new Font({ color: 'FFFFFF', bold: true });
    hdr.fill = new PatternFill('solid', '214A66');
  });
  const statusIdx = cols.findIndex(([key]) => key === 'status');
  for (let r = 2; r <= ws.max_row; r += 1) {
    const rowCells = ws.row(r);
    for (const cell of rowCells) {
      cell.alignment = new Alignment({ vertical: 'top', wrap_text: true });
    }
    if (statusIdx !== -1) {
      const val = rowCells[statusIdx].value;
      rowCells[statusIdx].fill = new PatternFill('solid', STATUS_COLORS[val] ?? 'FFFFFF');
    }
  }
  return ws;
}

export function exportProject(projectDir) {
  const p = String(projectDir);
  requireValid(p);
  const cov = coverage(p);
  const rows = merged(p);
  const artifacts = [];
  const mappings = {};

  for (const [kind, title] of [['ui', '功能测试用例'], ['api', '接口测试用例']]) {
    const selected = rows.filter((r) => r.kind === kind);
    const wb = new Workbook();
    wb.remove(wb.active);
    const cols = [...COMMON, ...(kind === 'api' ? API_COLS : []), ...RESULT_COLS];
    appendSheet(wb, '测试用例', cols, selected);
    appendSheet(
      wb,
      '需求覆盖',
      [
        ['requirement_id', '需求编号'],
        ['module', '模块'],
        ['title', '需求'],
        ['case_ids', '关联用例'],
        ['covered', '已关联用例'],
      ],
      cov.rows,
    );
    appendSheet(
      wb,
      '执行统计',
      [['status', '状态'], ['count', '数量']],
      Object.entries(summary(selected)).map(([status, count]) => ({ status, count })),
    );
    const file = join(p, 'output', `${title}.xlsx`);
    wb.save(file);
    const check = loadWorkbook(file);
    try {
      if (check.getSheet('测试用例').max_row !== selected.length + 1) {
        throw new Error('导出用例数量不一致');
      }
    } finally {
      check.close();
    }
    artifacts.push(`output/${title}.xlsx`);
    mappings[kind] = Object.fromEntries(cols);
  }

  const wb = new Workbook();
  wb.remove(wb.active);
  appendSheet(
    wb,
    '需求追踪矩阵',
    [
      ['requirement_id', '需求编号'],
      ['module', '模块'],
      ['title', '需求'],
      ['case_ids', '关联用例'],
      ['covered', '已关联用例'],
    ],
    cov.rows,
  );
  wb.save(join(p, 'analysis/traceability-matrix.xlsx'));
  artifacts.push('analysis/traceability-matrix.xlsx');

  const sources = [
    'project.json',
    'analysis/requirements.json',
    'testcases/functional-cases.json',
    'testcases/api-cases.json',
    'execution/ui-results.json',
    'execution/api-results.json',
  ];
  const sourceSha256 = {};
  for (const rel of sources) {
    sourceSha256[rel] = createHash('sha256').update(readFileSync(join(p, rel))).digest('hex');
  }
  const manifest = {
    schema_version: VERSION,
    mapping_version: VERSION,
    generated_at: now(),
    source_sha256: sourceSha256,
    artifacts,
    columns: mappings,
    limitations: [
      'Excel 单元格长度受限，JSON 为权威源',
      '敏感凭据不得写入源 JSON；导出前由操作者核查',
    ],
  };
  write(join(p, 'output/export-manifest.json'), manifest);
  return manifest;
}

export function reportProject(projectDir) {
  const p = String(projectDir);
  requireValid(p);
  const cov = coverage(p);
  const rows = merged(p);
  const stats = summary(rows);
  const md = (s) => String(s ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');

  const text = [
    '# 测试执行报告',
    '',
    `生成时间：${now()}`,
    '',
    `用例格式版本：${VERSION}`,
    '',
    '需求关联覆盖：' + (cov.requirements ? `${cov.covered}/${cov.requirements}` : '无需求，无法计算；不是 100%'),
    '需求关联不代表场景充分或测试通过。',
    '',
    '| 状态 | 数量 |',
    '| --- | --- |',
    ...STATES.map((s) => `| ${s} | ${stats[s]} |`),
    '',
    '| 用例 | 修订 | 状态 | 实际结果/原因 | 证据 |',
    '| --- | --- | --- | --- | --- |',
    ...rows.filter((r) => r.lifecycle === 'active').map((r) => (
      '| ' + [
        r.id,
        r.revision,
        r.status ?? 'Not Run',
        r.reason || r.actual || '尚未执行',
        (r.evidence ?? []).join(', '),
      ].map(md).join(' | ') + ' |'
    )),
    '',
    '## 未覆盖需求',
    ...cov.rows.filter((r) => !r.covered).map((r) => `- ${r.requirement_id}：${r.title}`),
  ];
  if (cov.rows.every((r) => r.covered)) {
    text.push('无已登记的未关联需求。文档遗漏与场景充分性仍需分析核对。');
  }
  text.push(
    '',
    '## 缺陷与限制',
    '逐项失败见上表；没有实际执行证据的用例不得视为通过。',
    '本引擎不自动实施项目数据初始化与清理；业务场景需项目适配。',
    '',
    '## 测试数据清理',
    read(join(p, 'qa-config.json')).cleanup_status ?? '未提供清理状态',
  );
  const reportText = text.join('\n') + '\n';
  writeFileSync(join(p, 'output/测试执行报告.md'), reportText, 'utf8');
  return reportText;
}

export { exportProject as export, reportProject as report };
