import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as reporting from '../skills/autoskill/app/autoskill/reporting.mjs';
import * as taskWorkbook from '../skills/autoskill/app/autoskill/task-workbook.mjs';
import * as taskWorkbookData from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';

function definition(identity = 'TC-UI-001') {
  return {
    id: identity,
    kind: 'ui',
    title: '验证搜索历史返回已保存记录',
    module: '个人工作台',
    priority: 'P1',
    preconditions: '已保存两条搜索历史；访问已授权的测试账号。',
    steps: ['打开个人工作台', '点击搜索历史'],
    expected: '2. 展示已保存的两条历史记录。',
    extensions: {
      test_case_document: {
        business_path: ['1. 数智运营管理', '1.1 个人工作台', '1.1.1 智能助手', '1.1.1.300 搜索历史'],
        prefix: 'SSLS',
        author: '测试编制人甲',
      },
    },
  };
}

function observation(caseObj, status = 'Pass', run = 'run-a', { valid = true } = {}) {
  return {
    definition: caseObj,
    result: {
      case_id: caseObj.id,
      case_title: caseObj.title,
      run_id: run,
      status,
      reason: '',
      prerequisite: 0,
      actual: status === 'Pass' ? '返回 2 条已保存记录' : '返回 0 条记录',
      detail: { business_status: status },
      engine: 'playwright',
      duration_ms: 23,
      started_at: '2026-11-13T01:00:00Z',
    },
    run_id: run,
    evidence_valid: valid,
    environment: ['被测地址：http://synthetic.example.test'],
  };
}

function makeSnapshot(items) {
  return {
    kind: 'workflow',
    task_id: 'workflow-a',
    cycle_id: 'cycle-a',
    project_id: 'project-a',
    project: { name: '数智运营管理' },
    title: '合成来源搜索历史验证',
    status: 'violated',
    cases: items,
    run_ids: [...new Set(items.map((item) => item.run_id).filter(Boolean))],
    results: items.filter((item) => item.result).map((item) => item.result),
    sources: { source: 'synthetic requirement' },
    notes: [],
    metadata: {},
  };
}

function extractMainRows(book) {
  const sheet = book.getSheet('功能测试用例');
  const grouped = new Set();
  for (const m of sheet.merged_cells.ranges) {
    for (let r = m.min_row; r <= m.max_row; r += 1) grouped.add(r);
  }
  const rows = [];
  let rowNum = 2;
  for (const row of sheet.iter_rows({ min_row: 2, values_only: true })) {
    if (!grouped.has(rowNum) && row[0]) rows.push(row);
    rowNum += 1;
  }
  return rows;
}

test('overview chart sources, caches, and verification match frozen cases and module counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-wb-chart-'));
  try {
    const first = observation(definition(), 'Fail');
    const second = observation(definition(), 'Pass', 'retry');
    const other = definition('TC-UI-002');
    other.module = '报表';
    const never = definition('TC-UI-003');
    never.module = '报表';
    const snap = makeSnapshot([
      first,
      second,
      observation(other, 'Pass', 'another'),
      { definition: never, result: null, run_id: null, evidence_valid: false },
    ]);
    const file = join(dir, 'report.xlsx');
    const receipt = reporting.writeTask(snap, file);
    assert.equal(receipt.validation.structure.ok, true);
    assert.equal(receipt.template_id, 'test-cases-14-column-v1');

    const book = loadWorkbook(file);
    try {
      assert.deepEqual(book.sheetnames.slice(0, 2), ['概览', '功能测试用例']);
      assert.equal(book.active.title, '概览');
      const overview = book.active;
      assert.deepEqual(['A8', 'D8', 'G8', 'J8'].map((pos) => overview.getCell(pos).value), [3, 2, 0, 1]);
      assert.deepEqual([25, 26, 27].map((r) => overview.cell(r, 2).value), [1, 2, 0]);
      const [ring, bars] = overview._charts;
      assert.equal(ring.series[0].cat.strRef.f, "'概览'!$A$25:$A$27");
      assert.equal(ring.series[0].val.numRef.f, "'概览'!$B$25:$B$27");
      assert.deepEqual(ring.series[0].val.numRef.numCache.pt.map((p) => p.v), [1, 2, 0]);
      assert.deepEqual(bars.series[0].cat.strRef.strCache.pt.map((p) => p.v), ['报表', '个人工作台']);
      assert.deepEqual(
        bars.series.map((s) => s.val.numRef.f),
        ['H', 'I', 'J'].map((col) => `'概览'!$${col}$25:$${col}$26`),
      );
      assert.deepEqual(
        bars.series.map((s) => s.val.numRef.numCache.pt.map((p) => p.v)),
        [[1, 0], [1, 1], [0, 0]],
      );
      assert.deepEqual(bars.series.map((s) => s.tx.strRef.strCache.pt[0].v), ['未执行', '通过', '失败']);
      assert.ok(book.sheetnames.includes('任务概览'));

      ring.series[0].val.numRef.numCache.pt[0].v = 17;
      const [functionalRows] = taskWorkbookData.rows(snap);
      assert.throws(() => taskWorkbook.verify(book, functionalRows), /图表引用或缓存/);
    } finally {
      book.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('module chart limits only plot to top 8 and empty overview avoids fictitious chart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-wb-mod-'));
  try {
    const cases = [];
    for (let i = 0; i < 10; i += 1) {
      const c = definition(`TC-UI-${String(i).padStart(3, '0')}`);
      c.module = i === 0 ? '未分组' : `模块 ${String(i).padStart(2, '0')}`;
      cases.push({ definition: c, result: null, run_id: null, evidence_valid: false });
    }
    const snap = { ...makeSnapshot(cases), kind: 'design' };
    const file = join(dir, 'design.xlsx');
    reporting.writeTask(snap, file);
    const book = loadWorkbook(file);
    try {
      const sheet = book.active;
      assert.equal(sheet.getCell('A1').value, '测试用例设计概览');
      assert.ok(String(sheet.getCell('F10').value).includes('8'));
      assert.equal(sheet.getCell('F25').value, '1.1 个人工作台');
      assert.equal(sheet.getCell('F34').value, '模块 09');
      assert.equal(sheet._charts[1].series[0].cat.strRef.f, "'概览'!$F$25:$F$32");
    } finally {
      book.close();
    }

    const emptyFile = join(dir, 'empty.xlsx');
    const emptyReceipt = reporting.writeTask(makeSnapshot([]), emptyFile);
    assert.equal(emptyReceipt.cases, 0);
    assert.equal(emptyReceipt.validation.structure.rootCount, 1);
    const emptyBook = loadWorkbook(emptyFile);
    try {
      assert.equal(emptyBook.active.getCell('A8').value, 0);
      assert.equal(emptyBook.active.getCell('J8').value, '—');
      assert.equal(emptyBook.active.getCell('A14').value, '暂无测试用例');
      assert.equal(emptyBook.active._charts.length, 0);
      assert.ok(String(emptyBook.getSheet('功能测试用例').cell(2, 13).value).includes('尚未形成用例'));
    } finally {
      emptyBook.close();
    }

    const ctrlSnap = {
      ...makeSnapshot([]),
      project: { name: '项\x00目\x07名\x1f称' },
      title: '任\x01务\x08标\x1e题',
    };
    const ctrlFile = join(dir, 'ctrl.xlsx');
    reporting.writeTask(ctrlSnap, ctrlFile);
    const ctrlBook = loadWorkbook(ctrlFile);
    try {
      const projVal = String(ctrlBook.active.getCell('D2').value);
      const titleVal = String(ctrlBook.active.getCell('D3').value);
      assert.equal(projVal, '项目名称');
      assert.equal(titleVal, '任务标题');
    } finally {
      ctrlBook.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('14-column workbook preserves hierarchy, failure history, deterministic bytes, literal = formulas, and 1001 deep cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-wb-full-'));
  try {
    const c = definition();
    const first = observation(c, 'Fail');
    const final = observation(structuredClone(c), 'Pass', 'run-b');
    first.result.detail.attempts = [{
      status: 'Fail',
      receipt: '/synthetic/attempt-1.json',
      sha256: 'frozen-proof',
      screenshot: '/synthetic/failure.png',
    }];
    const snap = makeSnapshot([first, final]);
    const fileA = join(dir, 'a.xlsx');
    const fileB = join(dir, 'b.xlsx');
    const receiptA = reporting.writeTask(snap, fileA);
    reporting.writeTask(snap, fileB);
    // Deterministic _stable_workbook bytes across separate renders.
    const shaA = createHash('sha256').update(readFileSync(fileA)).digest('hex');
    const shaB = createHash('sha256').update(readFileSync(fileB)).digest('hex');
    assert.equal(shaA, shaB);
    assert.equal(receiptA.cases, 1);
    assert.equal(receiptA.execution_rows, 2);

    const book = loadWorkbook(fileA);
    try {
      const rows = extractMainRows(book);
      const row = rows[0];
      assert.equal(row[0], 'FT-SSLS-001');
      assert.equal(row[1], '数智运营管理-个人工作台-智能助手-搜索历史');
      assert.equal(row[2], '1.1.1.300 搜索历史');
      assert.equal(row[3], c.title);
      assert.equal(row[4], c.preconditions);
      assert.ok(row[5].includes('点击搜索历史'));
      assert.equal(row[6], c.expected);
      assert.equal(row[7], '测试编制人甲');
      assert.equal(row[9], '通过');
      assert.ok(row[12].includes('曾失败，后续通过'));
      assert.ok(row[8].includes('返回 0 条记录'));
      assert.ok(row[8].includes('返回 2 条已保存记录'));
      assert.ok(row[13].includes('/synthetic/failure.png'));
      assert.equal(book.getSheet('编号映射').cell(2, 2).value, 'TC-UI-001');
      assert.ok(String(book.getSheet('执行明细').cell(2, 6).value).includes('attempt-1.json'));
      const mainSheet = book.getSheet('功能测试用例');
      assert.deepEqual(
        mainSheet.merged_cells.ranges.map((m) => m.ref),
        ['A2:L2', 'A3:L3', 'A4:L4', 'A5:L5'],
      );
      assert.deepEqual(
        [2, 3, 4, 5].map((r) => mainSheet.cell(r, 1).fill.fgColor.rgb.slice(-6)),
        taskWorkbook.COLORS,
      );
      for (const sheet of book.worksheets) {
        for (const line of sheet.iter_rows()) {
          for (const cell of line) {
            if (cell.value !== null && cell.value !== undefined) {
              assert.equal(cell.font.name, '宋体');
            }
          }
        }
      }
    } finally {
      book.close();
    }

    // Large procedures + literal =SUM(1,2) text + 9-level 1001 cases.
    const bigCase = definition();
    bigCase.title = '=SUM(1,2)';
    bigCase.steps = Array.from({ length: 2000 }, (_, n) => `输入第 ${n} 项已声明测试数据并检查原始字段关系`);
    bigCase.expected = '2000. 最后一项符合独立判据。';
    const bigFile = join(dir, 'big.xlsx');
    reporting.writeTask(makeSnapshot([observation(bigCase)]), bigFile);
    const bigBook = loadWorkbook(bigFile);
    try {
      const rows = extractMainRows(bigBook);
      assert.ok(rows[0][5].includes('完整操作链'));
      assert.equal(bigBook.getSheet('功能测试用例').cell(6, 4).value, '=SUM(1,2)');
      assert.equal(bigBook.getSheet('功能测试用例').cell(6, 4).data_type, 's');
      const restored = [...bigBook.getSheet('测试数据').iter_rows({ min_row: 2, values_only: true })]
        .filter((r) => String(r[0]).endsWith('/完整步骤'))
        .map((r) => String(r[1]))
        .join('');
      assert.ok(restored.includes('2000. 输入第 1999 项'));
    } finally {
      bigBook.close();
    }

    const deepItems = [];
    for (let n = 0; n < 1001; n += 1) {
      const item = definition(`TC-${n}`);
      item.extensions.test_case_document.business_path = Array.from({ length: 9 }, (_, d) => `实际业务层级${d + 1}`);
      deepItems.push({ definition: item, result: null });
    }
    const deepFile = join(dir, 'deep.xlsx');
    const deepReceipt = reporting.writeTask(makeSnapshot(deepItems), deepFile);
    assert.equal(deepReceipt.cases, 1001);
    const deepBook = loadWorkbook(deepFile);
    try {
      const mainRows = extractMainRows(deepBook);
      assert.equal(mainRows.length, 1001);
      assert.equal(mainRows[1000][0], 'FT-SSLS-1001');
      assert.equal(deepBook.getSheet('功能测试用例').cell(10, 1).comment.text, 'autoskill:business-level=9');
      assert.equal(deepBook.getSheet('功能测试用例').cell(10, 1).fill.fgColor.rgb.slice(-6), 'BFBFBF');
    } finally {
      deepBook.close();
    }

    assert.equal(taskWorkbookData._button_names('点击搜索；点击提交按钮。'), '点击【搜索】；点击【提交】。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reporting.build and exportCases produce valid 14-column project workbooks with literal = text', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-wb-proj-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  try {
    paths.withWorkspace(root, () => {
      const pid = projects.create('=1+1', 'http://127.0.0.1:9', '', 'wb-proj', root).id;
      const c = builder.api_case('TC-API-001', '=2+2', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
      projects.saveCases(pid, [c], { root });
      const built = reporting.build(pid, null, { root });
      assert.equal(built.cases, 1);
      assert.equal(built.not_run, 1);
      assert.ok(existsSync(built.excel));
      assert.ok(existsSync(built.markdown));
      const book = loadWorkbook(built.excel);
      try {
        assert.equal(book.getSheet('概览').getCell('D2').value, '=1+1');
        assert.equal(book.getSheet('概览').getCell('D2').data_type, 's');
        assert.equal(book.getSheet('用例与结果').getCell('D2').value, '=2+2');
        assert.equal(book.getSheet('用例与结果').getCell('D2').data_type, 's');
      } finally {
        book.close();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
