// Independent cross-language .xlsx differential verifier using read-only system Python openpyxl 3.1.5.
// Never delegates core testing workflows to Python; only reads/audits native autoSkill workbook artifacts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as reporting from '../../skills/autoskill/app/autoskill/reporting.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';
import * as taskWorkbook from '../../skills/autoskill/app/autoskill/task-workbook.mts';
import { startHttpServer } from '../support/http-harness.mts';

interface PythonProbeResult {
  readonly bin: string;
  readonly version: string;
}

const EXPECTED_SHEETS = ['概览', '功能测试用例'] as const;

function probePythonOpenpyxl(): PythonProbeResult | null {
  const candidates = process.platform === 'win32'
    ? ['C:\\Python39\\python.exe', 'python', 'python3']
    : ['python3', 'python'];
  for (const bin of candidates) {
    if (bin.includes('\\') && !existsSync(bin)) continue;
    const res = spawnSync(
      bin,
      ['-c', 'import openpyxl; print(openpyxl.__version__)'],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status === 0 && res.stdout.trim()) {
      return { bin, version: res.stdout.trim() };
    }
  }
  return null;
}

const PYTHON_ORACLE = probePythonOpenpyxl();

const OPENPYXL_AUDIT_SCRIPT = String.raw`
import re, json, sys, zipfile
import openpyxl

xlsx_path = sys.argv[1]
expect_path = sys.argv[2]
expect = json.loads(open(expect_path, encoding='utf-8').read())

errors = []
FORMULA_ERRORS = {'#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!'}
DANGLING_REF_RE = re.compile(r'全文见[「『]长文本[」』]|按[「『]测试数据[」』]')

with zipfile.ZipFile(xlsx_path, 'r') as zf:
    bad = zf.testzip()
    if bad is not None:
        errors.append(f'ZIP CRC failure on entry: {bad}')

wb = openpyxl.load_workbook(xlsx_path, data_only=False)
names = wb.sheetnames

expected_sheets = expect['expected_sheets']
if names != expected_sheets:
    errors.append(f'Workbook sheets mismatch: {names!r} != {expected_sheets!r}')
if wb.active.title != '概览':
    errors.append(f'Active sheet mismatch: {wb.active.title!r} != 概览')

# Check 宋体 font on every non-empty cell across every sheet, zero formula errors, and zero dangling companion-sheet pointers
for sname in names:
    ws = wb[sname]
    for row in ws.iter_rows():
        for cell in row:
            val = cell.value
            if val is not None and val != '':
                fname = cell.font.name if cell.font else None
                if fname != '宋体':
                    errors.append(f'Font mismatch at {sname}!{cell.coordinate}: {fname!r} != 宋体')
                if isinstance(val, str):
                    if val.strip() in FORMULA_ERRORS:
                        errors.append(f'Formula error at {sname}!{cell.coordinate}: {val}')
                    if DANGLING_REF_RE.search(val):
                        errors.append(f'Dangling companion-sheet pointer at {sname}!{cell.coordinate}: {val[:80]!r}')

# 14-column main sheet verification & 1:1 FT-* <-> case_id bijection via Col A comment / Col M remarks
main_conclusions = {}
main_actuals = {}
main_notes = {}
disp_to_orig = {}
orig_to_disp = {}
if '功能测试用例' in names:
    main = wb['功能测试用例']
    hdrs = [main.cell(1, c).value for c in range(1, 15)]
    if hdrs != expect['main_headers']:
        errors.append(f'Main headers mismatch: {hdrs!r} != {expect["main_headers"]!r}')
    if main.max_column != 14:
        errors.append(f'Main max_column={main.max_column} != 14')

    for row_idx in range(2, main.max_row + 1):
        disp_val = main.cell(row_idx, 1).value
        if disp_val is None or str(disp_val).strip() == '':
            continue
        disp = str(disp_val).strip()
        comment_text = main.cell(row_idx, 1).comment.text if main.cell(row_idx, 1).comment else ''
        remarks_text = '' if main.cell(row_idx, 13).value is None else str(main.cell(row_idx, 13).value)
        m_comment = re.search(r'原始用例标识：([^\r\n]+)', comment_text or '')
        m_remarks = re.search(r'原始标识：([^；;\r\n]+)', remarks_text)
        cid = m_comment.group(1).strip() if m_comment else (m_remarks.group(1).strip() if m_remarks else None)
        if not cid:
            continue
        if disp in disp_to_orig:
            errors.append(f'Duplicate display_id in 功能测试用例: {disp}')
        if cid in orig_to_disp:
            errors.append(f'Duplicate case_id in 功能测试用例: {cid}')
        disp_to_orig[disp] = cid
        orig_to_disp[cid] = disp
        main_actuals[cid] = '' if main.cell(row_idx, 9).value is None else str(main.cell(row_idx, 9).value)
        main_conclusions[cid] = '' if main.cell(row_idx, 10).value is None else str(main.cell(row_idx, 10).value)
        main_notes[cid] = remarks_text

for cid, exp in expect.get('case_checks', {}).items():
    actual_conc = main_conclusions.get(cid)
    if 'conclusion' in exp and actual_conc != exp['conclusion']:
        errors.append(f'{cid}: conclusion {actual_conc!r} != {exp["conclusion"]!r}')
    if exp.get('deviation'):
        if actual_conc == '通过':
            errors.append(f'{cid}: deviation case must never be 通过')
        if '[需求偏差:' not in main_actuals.get(cid, ''):
            errors.append(f'{cid}: Col 9 missing [需求偏差:...] prefix: {main_actuals.get(cid, "")!r}')
        if '需求偏差：是' not in main_notes.get(cid, ''):
            errors.append(f'{cid}: Col 13 missing 需求偏差：是 marker: {main_notes.get(cid, "")!r}')
    if 'contains_actual' in exp and exp['contains_actual'] not in main_actuals.get(cid, ''):
        errors.append(f'{cid}: inline actual missing {exp["contains_actual"]!r}')

print(json.dumps({
    'ok': len(errors) == 0,
    'openpyxl_version': openpyxl.__version__,
    'sheets': names,
    'errors': errors,
    'case_count': len(main_conclusions),
}, ensure_ascii=False))
sys.exit(0 if len(errors) == 0 else 1)
`;

function withTempWorkspace<T>(prefix: string, fn: (root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  db.init(root);
  return Promise.resolve()
    .then(() => paths.withWorkspace(root, () => fn(root)))
    .finally(() => {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
}

function runOpenpyxlAudit(xlsxPath: string, expected: Record<string, unknown>, workDir: string) {
  assert.ok(PYTHON_ORACLE, 'Python openpyxl 3.1.5 must be available for independent differential verification');
  const expectPath = join(workDir, 'expected-manifest.json');
  writeFileSync(expectPath, JSON.stringify(expected, null, 2), 'utf8');
  const proc = spawnSync(
    PYTHON_ORACLE.bin,
    ['-c', OPENPYXL_AUDIT_SCRIPT, xlsxPath, expectPath],
    { encoding: 'utf8', windowsHide: true },
  );
  const raw = (proc.stdout || '').trim();
  let parsed: { ok?: boolean; openpyxl_version?: string; errors?: string[]; sheets?: string[] } | null = null;
  try {
    parsed = raw ? JSON.parse(raw) as { ok?: boolean; openpyxl_version?: string; errors?: string[]; sheets?: string[] } : null;
  } catch {
    parsed = null;
  }
  assert.equal(
    proc.status,
    0,
    `openpyxl audit failed (exit=${proc.status}, stderr=${proc.stderr}): ${JSON.stringify(parsed?.errors ?? raw)}`,
  );
  assert.equal(parsed?.ok, true);
  assert.equal(parsed?.openpyxl_version, '3.1.5', `Expected openpyxl 3.1.5, got ${parsed?.openpyxl_version}`);
  return parsed;
}

void describe('Independent Python openpyxl 3.1.5 Differential Workbook Oracle (R1/R2)', () => {
  void (PYTHON_ORACLE ? it : it.skip)(
    'validates strictly 2 sheets (概览 + 功能测试用例), 宋体 fonts everywhere, 14-col deviation markers, inline long text, and 1:1 ID bijection via comments',
    async () => {
      await withTempWorkspace('as-xlsx-oracle-', async (root) => {
        const srv = await startHttpServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, items: ['ORD-1'] }));
        });
        try {
          const projectId = 'proj-xlsx-oracle';
          projects.createProject('XLSX Oracle Check', srv.url, 'web', projectId, root);

          const specialActual = '实测文本含引号"单引号\'尖括号<tag>&符号\n换行与中文';
          const passBuilt = builder.api_case(
            'TC-API-PASS',
            '正常查询订单接口',
            'GET',
            '/orders',
            { status: 200, body_contains: ['ORD-1'] },
            { module: '订单检索' },
          );
          const devBuilt = builder.ui_case(
            'TC-UI-DEV',
            'REQ-04 弹窗文案校验',
            {
              start_url: `${srv.url}/alerts.html`,
              actions: [{ action: 'click', locators: [{ by: 'css', value: '#alert' }] }],
              assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#alert' }], oracle: { source: 'explicit' } }],
            },
            { module: '原生弹窗' },
          );
          const notRunBuilt = builder.ui_case(
            'TC-UI-NOTRUN',
            '待执行表单重置用例',
            {
              start_url: `${srv.url}/form`,
              actions: [{ action: 'click', locators: [{ by: 'css', value: '#reset' }] }],
              assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#reset' }], oracle: { source: 'explicit' } }],
            },
            { module: '表单' },
          );
          const cases = [
            {
              ...passBuilt,
              priority: 'P1',
              requirement_ids: ['REQ-01'],
              preconditions: '服务已启动',
              steps: ['调用 GET /orders'],
              expected: '返回 200 且响应包含 ORD-1',
              extensions: { ...passBuilt.extensions, design_version: 1 },
            },
            {
              ...devBuilt,
              priority: 'P0',
              requirement_ids: ['REQ-04'],
              preconditions: '页面已打开 alerts.html',
              steps: ['打开 alerts.html', '点击 #alert'],
              expected: '弹窗显示 "Are you sure?"',
              extensions: {
                ...devBuilt.extensions,
                design_version: 1,
                requirement_deviation: {
                  flagged: true,
                  type: 'requirement_mismatch',
                  req_id: 'REQ-04',
                  requirement_expected: 'Are you sure?',
                  observed_actual: `cheese | ${specialActual}`,
                  evidence_ref: 'run-dev-001',
                  source: 'runtime_observation',
                  recorded_at: '2026-12-20T03:00:00Z',
                },
              },
            },
            {
              ...notRunBuilt,
              priority: 'P2',
              requirement_ids: ['REQ-01'],
              preconditions: '页面已打开',
              steps: ['点击重置'],
              expected: '表单清空',
              extensions: { ...notRunBuilt.extensions, design_version: 1 },
            },
          ];
          projects.saveCases(projectId, cases, {
            requirementRecords: [
              { id: 'REQ-01', module: '表单', title: 'Web form defaults & submission', source: 'requirement' },
              { id: 'REQ-04', module: '原生弹窗', title: 'Native JavaScript dialog copy', source: 'requirement' },
            ],
            root,
          });

          // Real cold-replay HTTP execution for TC-API-PASS
          const [realRun] = await queueFlow(projectId, ['TC-API-PASS'], 'playwright', { mode: 'api', headed: false });
          assert.ok(realRun);
          db.execute("UPDATE runs SET trigger = 'cold_replay' WHERE id = ?", [realRun.id], root);
          await runner.execute(realRun.id);

          // Record realistic Fail result for TC-UI-DEV with matching scope & input hash
          const savedDev = projects.cases(projectId, { activeOnly: false, root }).find((c) => c.id === 'TC-UI-DEV');
          assert.ok(savedDev);
          const [devRun] = await queueFlow(projectId, ['TC-UI-DEV'], 'playwright', { headed: false });
          assert.ok(devRun);
          const devScopeHash = executionInputs.capture(projectId, ['TC-UI-DEV'], 'playwright', { persist: false, root }).scope_hashes['TC-UI-DEV'];
          const devRunRow = db.one('SELECT input_hash FROM runs WHERE id = ?', [devRun.id], root);
          assert.ok(devRunRow);
          const now = db.now();
          db.execute(
            "UPDATE runs SET status = 'Fail', done = 1, failed = 1, started_at = ?, finished_at = ? WHERE id = ?",
            [now, now, devRun.id],
            root,
          );
          db.execute(
            `INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, actual, started_at, case_revision, case_content_hash, input_hash, detail)
             VALUES (?, ?, 'TC-UI-DEV', ?, 'ui', 'playwright', 'Fail', ?, ?, ?, ?, ?, ?)`,
            [
              devRun.id,
              projectId,
              savedDev.title,
              `cheese | ${specialActual}`,
              now,
              savedDev.revision ?? 1,
              executionInputs.contentHash(savedDev),
              devRunRow.input_hash,
              JSON.stringify({
                case_scope_hash: devScopeHash,
                assertions: [{ status: 'fail', expected: 'Are you sure?', actual: 'cheese' }],
              }),
            ],
            root,
          );

          const snapshot = taskReportData.projectDeliverySnapshot(projectId, { includeCandidates: false, root });
          const xlsxPath = join(root, 'independent-verify.xlsx');
          const receipt = reporting.writeTask(snapshot, xlsxPath);
          assert.equal(receipt.cases, 3);
          assert.equal('companion_sheets' in receipt.validation, false);
          assert.deepEqual([...taskWorkbook.EXPECTED_SHEET_NAMES], [...EXPECTED_SHEETS]);

          runOpenpyxlAudit(
            xlsxPath,
            {
              expected_sheets: [...EXPECTED_SHEETS],
              main_headers: [...taskWorkbook.HEADERS],
              case_checks: {
                'TC-API-PASS': { conclusion: '通过', contains_actual: '200' },
                'TC-UI-DEV': { deviation: true, contains_actual: 'cheese' },
                'TC-UI-NOTRUN': { conclusion: '未执行' },
              },
            },
            root,
          );
        } finally {
          await srv.close();
        }
      });
    },
  );
});
