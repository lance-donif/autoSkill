import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  Alignment,
  BarChart,
  Border,
  Comment,
  DoughnutChart,
  Font,
  PatternFill,
  Reference,
  Side,
  Workbook,
  columnIndexFromString,
  getColumnLetter,
  loadWorkbook,
  parseCellRef,
  parseRangeRef,
  sameWorkbook,
  stableWorkbookBytes,
} from '../skills/autoskill/app/autoskill/xlsx.mjs';
import {
  BadZipError,
  METHOD_DEFLATED,
  METHOD_STORED,
  normalizeZipPath,
  openZip,
  packZip,
  readZipEntries,
} from '../skills/autoskill/app/autoskill/zip.mjs';

test('zip packs STORED, DEFLATED, and Zip64 entries deterministically and verifies CRC32', () => {
  const entries = [
    { name: 'a/hello.txt', data: Buffer.from('hello autoskill', 'utf8'), method: METHOD_STORED },
    { name: 'b/repeat.txt', data: Buffer.from('repeat-line\n'.repeat(120), 'utf8'), method: METHOD_DEFLATED },
  ];
  const first = packZip(entries, { deterministic: true });
  const second = packZip(entries, { deterministic: true });
  assert.equal(
    createHash('sha256').update(first).digest('hex'),
    createHash('sha256').update(second).digest('hex'),
  );

  const zip64 = packZip(entries, { deterministic: true, useZip64: true });
  const unpacked = readZipEntries(zip64);
  assert.equal(unpacked.get('a/hello.txt').toString('utf8'), 'hello autoskill');
  assert.equal(unpacked.get('b/repeat.txt').toString('utf8'), 'repeat-line\n'.repeat(120));

  const reader = openZip(first);
  try {
    assert.deepEqual(reader.namelist(), ['a/hello.txt', 'b/repeat.txt']);
    assert.equal(reader.testZip(), null);
    assert.equal(reader.getInfo('a/hello.txt').dosTime, 0);
    assert.equal(reader.getInfo('a/hello.txt').dosDate, 0x0021);
  } finally {
    reader.close();
  }
});

test('zip rejects path traversal and corrupt CRC32 archives', () => {
  assert.throws(() => normalizeZipPath('../escape.txt'), BadZipError);
  assert.throws(() => normalizeZipPath('/abs/path.txt'), BadZipError);
  assert.throws(() => normalizeZipPath('C:\\win\\path.txt'), BadZipError);
  assert.throws(() => normalizeZipPath('bad\0name.txt'), BadZipError);

  const valid = Buffer.from(packZip([{ name: 'doc.txt', data: 'checksum-test', method: METHOD_STORED }]));
  const corrupted = Buffer.from(valid);
  // Flip one byte in the stored payload so CRC32 fails on extract.
  const payloadOffset = corrupted.indexOf(Buffer.from('checksum-test'));
  assert.ok(payloadOffset > 0);
  corrupted[payloadOffset] ^= 0xff;
  assert.throws(() => readZipEntries(corrupted), BadZipError);
  assert.throws(() => openZip(Buffer.from('not-a-zip')), BadZipError);
});

test('xlsx cell/column helpers handle A1 and R1C1-independent coordinate math', () => {
  assert.equal(getColumnLetter(1), 'A');
  assert.equal(getColumnLetter(26), 'Z');
  assert.equal(getColumnLetter(27), 'AA');
  assert.equal(columnIndexFromString('AA'), 27);
  assert.deepEqual(parseCellRef('$B$14'), { col: 2, row: 14 });
  const range = parseRangeRef('Sheet1!$A$1:$N$20');
  assert.equal(range.sheet, 'Sheet1');
  assert.equal(range.minCol, 1);
  assert.equal(range.minRow, 1);
  assert.equal(range.maxCol, 14);
  assert.equal(range.maxRow, 20);
});

test('xlsx builds and round-trips multi-sheet OOXML with charts, comments, styles, merges, and print setup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-xlsx-'));
  try {
    const wb = new Workbook();
    const overview = wb.active;
    overview.title = '概览';
    overview.views.sheetView[0].zoomScale = 90;
    overview.page_setup.paperSize = 8; // A3
    overview.page_setup.orientation = 'landscape';
    overview.sheet_properties.pageSetUpPr.fitToPage = true;
    overview.page_setup.fitToWidth = 1;
    overview.page_setup.fitToHeight = 0;

    overview.cell(1, 1, '状态');
    overview.cell(1, 2, '数量');
    overview.cell(2, 1, '通过');
    overview.cell(2, 2, 8);
    overview.cell(3, 1, '失败');
    overview.cell(3, 2, 2);
    overview.cell(4, 1, '总计');
    overview.cell(4, 2, '=SUM(B2:B3)', { cachedValue: 10 });

    const headerFont = new Font({ name: '宋体', size: 11, bold: true, color: 'FFFFFF' });
    const headerFill = new PatternFill({ fillType: 'solid', startColor: '1F4E78' });
    const thinBorder = new Border({
      left: new Side({ style: 'thin', color: 'D9D9D9' }),
      right: new Side({ style: 'thin', color: 'D9D9D9' }),
      top: new Side({ style: 'thin', color: 'D9D9D9' }),
      bottom: new Side({ style: 'thin', color: 'D9D9D9' }),
    });
    for (let col = 1; col <= 2; col += 1) {
      const cell = overview.cell(1, col);
      cell.font = headerFont;
      cell.fill = headerFill;
      cell.border = thinBorder;
      cell.alignment = new Alignment({ horizontal: 'center', vertical: 'center', wrapText: true });
    }
    overview.cell(2, 1).comment = new Comment('已通过冷启验证', 'autoSkill');

    const doughnut = new DoughnutChart();
    doughnut.title = '结果分布';
    doughnut.add_data(new Reference(overview, { minCol: 2, minRow: 1, maxRow: 3 }), { titlesFromData: true });
    doughnut.set_categories(new Reference(overview, { minCol: 1, minRow: 2, maxRow: 3 }));
    overview.add_chart(doughnut, 'D2');

    const bar = new BarChart();
    bar.type = 'bar';
    bar.grouping = 'stacked';
    bar.title = '模块状态堆叠';
    bar.add_data(new Reference(overview, { minCol: 2, minRow: 1, maxRow: 3 }), { titlesFromData: true });
    bar.set_categories(new Reference(overview, { minCol: 1, minRow: 2, maxRow: 3 }));
    overview.add_chart(bar, 'D18');

    const casesSheet = wb.create_sheet('测试用例');
    const headers = [
      '用例编号', '模块', '用例标题', '优先级', '前置条件', '测试步骤', '测试数据',
      '预期结果', '类型', '来源', '状态', '实际结果', '备注', '标签',
    ];
    casesSheet.append(headers);
    casesSheet.append([
      'TC-001', '登录', '正常登录验证', 'P0', '账号存在', '1. 输入账号密码\n2. 点击登录',
      'username=tester', '1. 成功跳转到首页', 'ui', 'PRD-1', 'Pass', '通过', '', 'smoke',
    ]);
    casesSheet.merge_cells('A4:N4');
    casesSheet.cell(4, 1, '合并提示行').alignment = new Alignment({ shrinkToFit: true });
    casesSheet.freeze_panes = 'A2';
    casesSheet.auto_filter.ref = 'A1:N2';
    casesSheet.print_area = 'A1:N4';
    casesSheet.print_title_rows = '1:1';
    casesSheet.row_dimensions[1].height = 24;
    casesSheet.column_dimensions.C.width = 28;

    const outFile = join(dir, 'deliverable.xlsx');
    wb.save(outFile);

    const bytesA = stableWorkbookBytes(wb);
    const bytesB = stableWorkbookBytes(wb);
    assert.equal(Buffer.compare(bytesA, bytesB), 0);

    const loaded = loadWorkbook(outFile);
    assert.deepEqual(loaded.sheetnames, ['概览', '测试用例']);
    const loadedOverview = loaded.getSheet('概览');
    assert.equal(loadedOverview.cell(2, 1).value, '通过');
    assert.equal(loadedOverview.cell(2, 2).value, 8);
    assert.equal(loadedOverview.cell(4, 2).value, '=SUM(B2:B3)');
    assert.equal(loadedOverview.cell(4, 2).cachedValue, 10);
    assert.equal(loadedOverview.cell(2, 1).comment?.text, '已通过冷启验证');
    assert.equal(loadedOverview.cell(1, 1).font?.name, '宋体');
    assert.equal(loadedOverview.cell(1, 1).fill?.startColor, '1F4E78');

    const loadedCases = loaded.getSheet('测试用例');
    assert.equal(loadedCases.cell(1, 14).value, '标签');
    assert.equal(loadedCases.cell(2, 1).value, 'TC-001');
    assert.ok(loadedCases.merged_cells.ranges.length >= 1);
    assert.equal(loadedCases.freeze_panes, 'A2');

    // Verify chart XML and comment VML are packaged in the XLSX archive.
    const zipEntries = readZipEntries(outFile);
    assert.ok(zipEntries.has('xl/charts/chart1.xml'));
    assert.ok(zipEntries.has('xl/charts/chart2.xml'));
    assert.ok(zipEntries.has('xl/comments1.xml'));
    assert.ok(zipEntries.has('xl/drawings/comments1.vml'));
    const chart1Xml = zipEntries.get('xl/charts/chart1.xml').toString('utf8');
    assert.match(chart1Xml, /doughnutChart/);
    assert.match(chart1Xml, /strCache/);
    assert.match(chart1Xml, /numCache/);
    const chart2Xml = zipEntries.get('xl/charts/chart2.xml').toString('utf8');
    assert.match(chart2Xml, /barChart/);
    assert.match(chart2Xml, /stacked/);

    assert.equal(sameWorkbook(wb, loaded), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('xlsx distinguishes formula strings from literal "="-prefixed strings across write and read', () => {
  const wb = new Workbook();
  const ws = wb.active;
  ws.title = '公式与文本';
  ws.cell(1, 1, '标签');
  ws.cell(2, 1, 10);
  ws.cell(3, 1, 20);
  const formulaCell = ws.cell(4, 1, '=SUM(A2:A3)', { cachedValue: 30 });
  assert.equal(formulaCell.data_type, 'f');

  const literalCell = ws.cell(5, 1, '=1+1');
  assert.equal(literalCell.data_type, 'f');
  literalCell.data_type = 's';

  const flagCell = ws.cell(6, 1, '=literal-flag');
  flagCell.literalString = true;

  const bytes = stableWorkbookBytes(wb);
  const entries = readZipEntries(bytes);
  const sheetXml = entries.get('xl/worksheets/sheet1.xml').toString('utf8');
  assert.match(sheetXml, /<f>SUM\(A2:A3\)<\/f>/);
  assert.match(sheetXml, /t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t><\/is>/);
  assert.match(sheetXml, /t="inlineStr"><is><t xml:space="preserve">=literal-flag<\/t><\/is>/);

  const loaded = loadWorkbook(bytes);
  const loadedWs = loaded.getSheet('公式与文本');
  assert.equal(loadedWs.cell(4, 1).value, '=SUM(A2:A3)');
  assert.equal(loadedWs.cell(4, 1).data_type, 'f');
  assert.equal(loadedWs.cell(4, 1).cachedValue, 30);
  assert.equal(loadedWs.cell(5, 1).value, '=1+1');
  assert.equal(loadedWs.cell(5, 1).data_type, 's');
  assert.equal(loadedWs.cell(6, 1).value, '=literal-flag');
  assert.equal(loadedWs.cell(6, 1).data_type, 's');
  assert.equal(sameWorkbook(wb, loaded), true);
});

test('zip packZip, openZip, and readZipEntries reject path traversal entries with BadZipError', () => {
  assert.throws(() => packZip([{ name: '../evil.txt', data: 'x' }]), BadZipError);
  assert.throws(() => packZip([{ name: '/abs/evil.txt', data: 'x' }]), BadZipError);

  const safeZip = Buffer.from(packZip([{ name: 'safe/evil.txt', data: 'payload', method: METHOD_STORED }]));
  const crafted = Buffer.from(safeZip);
  const needle = Buffer.from('safe/evil.txt');
  const replacement = Buffer.from('.././evil.txt');
  assert.equal(needle.length, replacement.length);
  let pos = crafted.indexOf(needle);
  assert.ok(pos !== -1);
  while (pos !== -1) {
    replacement.copy(crafted, pos);
    pos = crafted.indexOf(needle, pos + needle.length);
  }
  assert.throws(() => openZip(crafted), BadZipError);
  assert.throws(() => readZipEntries(crafted), BadZipError);
});

test('zip supports forceZip64 and >65535 entries Zip64 EOCD round-trip', () => {
  const forced = packZip([{ name: 'z64.txt', data: 'zip64-data', forceZip64: true }], { deterministic: true });
  assert.equal(readZipEntries(forced).get('z64.txt')?.toString('utf8'), 'zip64-data');

  const entries = [];
  for (let i = 0; i < 65537; i += 1) {
    entries.push({ name: `f${i}.txt`, data: '', method: METHOD_STORED });
  }
  const big = packZip(entries, { deterministic: true });
  const reader = openZip(big);
  try {
    assert.equal(reader.entries().length, 65537);
    assert.equal(reader.readText('f65536.txt'), '');
  } finally {
    reader.close();
  }
});

test('xlsx preserves chart data_points, series fills, and special XML/control chars across loadWorkbook round-trip', () => {
  const wb = new Workbook();
  const ws = wb.active;
  ws.title = '概览 & <测试>';
  ws.cell(1, 1, '状态');
  ws.cell(1, 2, '数量');
  ws.cell(2, 1, '通过 & <OK>');
  ws.cell(2, 2, 5);
  ws.cell(3, 1, '失败 "q"');
  ws.cell(3, 2, 2);
  ws.cell(4, 1, 'A&B <tag> "q" \'s\' ]]>');
  ws.cell(4, 2, 'ctrl:\x00\x01\x08\x0b\x0c\x1fend');
  ws.cell(2, 1).comment = new Comment('autoskill:business-level=1\n批注 <&> "引号"', '作者<&>');

  const ring = new DoughnutChart();
  ring.add_data(new Reference(ws, { minCol: 2, minRow: 1, maxRow: 3 }), { titlesFromData: true });
  ring.set_categories(new Reference(ws, { minCol: 1, minRow: 2, maxRow: 3 }));
  ring.series[0].data_points = [
    { idx: 0, graphicalProperties: { solidFill: '94C973', line: { solidFill: 'FFFFFF' } } },
    { idx: 1, graphicalProperties: { solidFill: 'D86B6B', line: { solidFill: 'FFFFFF' } } },
  ];
  ws.add_chart(ring, 'D2');

  const bars = new BarChart();
  bars.add_data(new Reference(ws, { minCol: 2, minRow: 1, maxRow: 3 }), { titlesFromData: true });
  bars.set_categories(new Reference(ws, { minCol: 1, minRow: 2, maxRow: 3 }));
  bars.series[0].graphicalProperties.solidFill = '1F4E78';
  ws.add_chart(bars, 'D18');

  const buf1 = wb.toBuffer({ deterministic: true });
  const loaded = loadWorkbook(buf1);
  const loadedWs = loaded.getSheet('概览 & <测试>');
  assert.equal(loadedWs.cell(4, 1).value, 'A&B <tag> "q" \'s\' ]]>');
  assert.equal(loadedWs.cell(4, 2).value, 'ctrl:end');
  assert.equal(loadedWs.cell(2, 1).comment?.text, 'autoskill:business-level=1\n批注 <&> "引号"');

  const buf2 = loaded.toBuffer({ deterministic: true });
  assert.equal(sameWorkbook(buf1, buf2), true);
});
