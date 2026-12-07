import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { Comment, Font, PatternFill, Workbook, loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import * as validator from '../skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs';

const VALIDATOR_SCRIPT = resolve('skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs');

function makeWorkbook({ depth = 4, count = 1, marked = false } = {}) {
  const book = new Workbook();
  const sheet = book.active;
  sheet.title = '功能测试用例';
  sheet.append(validator.HEADERS);
  for (const cell of sheet.row(1)) {
    cell.fill = new PatternFill('solid', 'BFBFBF');
  }
  const names = [
    '1 系统', '2 模块', '3 子模块', '4 功能项',
    ...Array.from({ length: Math.max(0, depth - 4) }, (_, idx) => `${idx + 5} 深层功能`),
  ].slice(0, depth);
  const colors = Object.keys(validator.LEVEL_COLORS);
  names.forEach((name, idx) => {
    const level = idx + 1;
    const row = sheet.max_row + 1;
    sheet.cell(row, 1, name);
    sheet.merge_cells({ start_row: row, end_row: row, start_column: 1, end_column: 12 });
    sheet.cell(row, 1).fill = new PatternFill('solid', colors[Math.min(level, 4) - 1]);
    if (marked) {
      sheet.cell(row, 1).comment = new Comment(`原业务批注\n${validator.GROUP_LEVEL_MARKER}${level}`, 'fixture');
    }
  });
  for (let n = 1; n <= count; n += 1) {
    sheet.append([
      `FT-GNX-${String(n).padStart(3, '0')}`,
      names.map((name) => validator.stripChapter(name)).join('-'),
      names[names.length - 1],
      '验证来源指定的功能',
      '【待确认：测试账号与必要条件】',
      '1. 进入已知页面\n2. 点击【搜索】\n3. 查看结果',
      '2. 【待确认：返回内容的独立依据】\n3. 【待确认：业务状态的独立依据】',
      '【待确认：用例编制人】',
      null, null, null, null, '原备注', null,
    ]);
  }
  for (const row of sheet.iter_rows()) {
    for (const cell of row) {
      cell.font = new Font({ name: '宋体' });
    }
  }
  return [book, sheet];
}

test('four-level rules preserve blank result marks, comments, and extra columns on round-trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-val-4-'));
  try {
    const [book, sheet] = makeWorkbook();
    const row = sheet.max_row;
    sheet.cell(row, 10).fill = new PatternFill('solid', 'FF0000');
    sheet.cell(row, 14).comment = new Comment('截图原批注', 'fixture');
    sheet.cell(1, 15, '原执行日期').font = new Font({ name: '宋体' });
    sheet.cell(row, 15, '2026-11-13').font = new Font({ name: '宋体' });

    const file = join(dir, '已有记录.xlsx');
    book.save(file);
    book.close();

    const check = loadWorkbook(file);
    try {
      const report = validator.validateSheet(check.active, { expectedItems: 1, expectedCases: 1 });
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.deepEqual(report.caseGroupDepths, { 4: 1 });
      assert.equal(check.active.cell(row, 10).value, null);
      assert.equal(validator.rgb(check.active.cell(row, 10)), 'FF0000');
      assert.equal(check.active.cell(row, 14).comment.text, '截图原批注');
      assert.equal(check.active.cell(row, 15).value, '2026-11-13');
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supports more than 999 cases and 9 real business levels without comment loss', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-val-deep-'));
  try {
    const [bigBook, bigSheet] = makeWorkbook({ count: 1001 });
    const bigReport = validator.validateSheet(bigSheet, { expectedItems: 1, expectedCases: 1001 });
    assert.equal(bigReport.ok, true, JSON.stringify(bigReport));
    assert.equal(bigReport.uniqueIdCount, 1001);
    assert.equal(bigSheet.cell(bigSheet.max_row, 1).value, 'FT-GNX-1001');
    bigBook.close();

    const [deepBook, deepSheet] = makeWorkbook({ depth: 9, marked: true });
    const pathBefore = deepSheet.cell(deepSheet.max_row, 2).value;
    const file = join(dir, '深层业务.xlsx');
    deepBook.save(file);
    deepBook.close();

    const check = loadWorkbook(file);
    try {
      const report = validator.validateSheet(check.active, { expectedItems: 1, expectedCases: 1 });
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.deepEqual(report.caseGroupDepths, { 9: 1 });
      assert.equal(check.active.cell(check.active.max_row, 2).value, pathBefore);
      assert.equal(report.functionItems[0].path.length, 9);
      assert.equal(check.active.cell(10, 1).comment.text, '原业务批注\nautoskill:business-level=9');
      check.active.cell(10, 1).comment.text += '\nautoskill:business-level=8';
      assert.equal(validator.validateSheet(check.active).ok, false);
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only explicit zero-case scope accepts an empty root and FT-prefixed groups require marker plus A:L merge', () => {
  const [emptyBook, emptySheet] = makeWorkbook({ depth: 1, count: 0 });
  const emptyReport = validator.validateSheet(emptySheet, { expectedItems: 0, expectedCases: 0 });
  assert.equal(emptyReport.ok, true);
  assert.ok(emptyReport.warnings[0].includes('不表示'));
  assert.equal(validator.validateSheet(emptySheet).ok, false);
  assert.equal(validator.validateSheet(emptySheet, { expectedCases: 1 }).ok, false);
  emptyBook.close();

  const [twoLevelEmpty, twoLevelSheet] = makeWorkbook({ depth: 2, count: 0 });
  assert.equal(validator.validateSheet(twoLevelSheet, { expectedCases: 0 }).ok, false);
  twoLevelEmpty.close();

  for (const [marked, merged] of [[true, true], [false, true], [true, false]]) {
    const [book, sheet] = makeWorkbook({ depth: 1, marked });
    const name = 'FT-真实业务系统';
    sheet.cell(2, 1, name);
    sheet.cell(3, 2, name);
    sheet.cell(3, 3, name);
    if (!merged) {
      sheet.merged_cells.ranges = [];
      sheet.merge_cells('A2:K2');
    }
    const report = validator.validateSheet(sheet, { expectedItems: 1, expectedCases: 1 });
    assert.equal(report.ok, marked && merged, JSON.stringify(report));
    book.close();
  }
});

test('catches duplicate IDs, non-sequential numbers, invalid steps, shared prefixes, and unquoted buttons', () => {
  const [book, sheet] = makeWorkbook({ count: 2 });
  const row = sheet.max_row;
  sheet.cell(row, 1, 'FT-GNX-001');
  sheet.cell(row, 2, '错误路径');
  sheet.cell(row, 3, '错误功能项');
  sheet.cell(row, 7, '4. 不存在的步骤');
  const report = validator.validateSheet(sheet);
  assert.equal(report.ok, false);
  for (const frag of ['用例标识重复', '编号不连续', '用例名称应为', '功能需求追踪应为', '预期编号在步骤中不存在']) {
    assert.ok(report.errors.some((e) => e.includes(frag)), JSON.stringify(report.errors));
  }
  book.close();

  const [b2, s2] = makeWorkbook();
  const groupRow = s2.max_row + 1;
  s2.cell(groupRow, 1, '4 另一功能项').fill = new PatternFill('solid', 'BFBFBF');
  s2.cell(groupRow, 1).font = new Font({ name: '宋体' });
  s2.merge_cells({ start_row: groupRow, end_row: groupRow, start_column: 1, end_column: 12 });
  const copyRow = s2.row(s2.max_row - 1).map((c) => c.value);
  copyRow[0] = 'FT-GNX-002';
  copyRow[1] = '系统-模块-子模块-另一功能项';
  copyRow[2] = '4 另一功能项';
  s2.append(copyRow);
  for (const c of s2.row(s2.max_row)) c.font = new Font({ name: '宋体' });
  const rep2 = validator.validateSheet(s2);
  assert.ok(rep2.errors.some((e) => e.includes('不同功能项共用前缀')));
  b2.close();

  const [b3, s3] = makeWorkbook();
  const r3 = s3.max_row;
  for (const action of ['点击搜索历史', '点击提交审批']) {
    s3.cell(r3, 6, `1. 进入已知页面\n2. ${action}\n3. 查看结果`);
    assert.equal(validator.validateSheet(s3).ok, true);
  }
  s3.cell(r3, 6, '1. 进入已知页面\n2. 点击搜索\n3. 查看结果');
  assert.ok(validator.validateSheet(s3).errors.some((e) => e.includes('已知按钮名称')));
  b3.close();
});

test('CLI validates xlsx and json files and returns single JSON with proper exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-val-cli-'));
  try {
    const file = join(dir, '用例.xlsx');
    const [book] = makeWorkbook({ depth: 2 });
    book.save(file);
    book.close();

    const goodOut = execFileSync(process.execPath, [VALIDATOR_SCRIPT, file, '--expected-cases', '1'], { encoding: 'utf8' });
    assert.equal(JSON.parse(goodOut).ok, true);

    const jsonFile = join(dir, 'cases.json');
    writeFileSync(jsonFile, JSON.stringify([{ id: 'TC-001', title: '登录验证' }]), 'utf8');
    const jsonOut = execFileSync(process.execPath, [VALIDATOR_SCRIPT, jsonFile, '--expected-cases', '1'], { encoding: 'utf8' });
    assert.equal(JSON.parse(jsonOut).ok, true);

    writeFileSync(file, 'not an xlsx archive', 'utf8');
    let badExit = 0;
    let badOut = '';
    try {
      execFileSync(process.execPath, [VALIDATOR_SCRIPT, file, '--expected-cases', '1'], { encoding: 'utf8' });
    } catch (error) {
      badExit = error.status;
      badOut = error.stdout;
    }
    assert.equal(badExit, 1);
    assert.equal(JSON.parse(badOut).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
