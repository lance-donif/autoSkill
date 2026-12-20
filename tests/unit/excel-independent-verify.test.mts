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

const REQUIRED_COMPANION_SHEETS = [
  '覆盖率矩阵',
  '未覆盖缺口',
  '执行证据',
  '需求偏差',
  '组件等价类边界',
] as const;

const DEVIATION_SHEET_HEADERS = [
  'case_id',
  'display_id',
  'req_id',
  'deviation_flag',
  'deviation_type',
  'requirement_expected',
  'observed_actual',
  'evidence_ref',
  'source',
  'resolution_status',
] as const;

const COMPONENT_SHEET_HEADERS = [
  'component_id',
  'page_url',
  'component_label',
  'control_kind',
  'dimension_type',
  'partition_or_bound_id',
  'expected_behavior',
  'case_id',
  'display_id',
  'execution_status',
  'evidence_complete',
] as const;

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
import json, sys, zipfile
import openpyxl

xlsx_path = sys.argv[1]
expect_path = sys.argv[2]
expect = json.loads(open(expect_path, encoding='utf-8').read())

errors = []
FORMULA_ERRORS = {'#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!'}

with zipfile.ZipFile(xlsx_path, 'r') as zf:
    bad = zf.testzip()
    if bad is not None:
        errors.append(f'ZIP CRC failure on entry: {bad}')

wb = openpyxl.load_workbook(xlsx_path, data_only=False)
names = wb.sheetnames

for req in expect['required_sheets']:
    if req not in names:
        errors.append(f'Missing required sheet: {req}')

# Check 宋体 font on every non-empty cell across every sheet & zero formula errors
for sname in names:
    ws = wb[sname]
    for row in ws.iter_rows():
        for cell in row:
            val = cell.value
            if val is not None and val != '':
                fname = cell.font.name if cell.font else None
                if fname != '宋体':
                    errors.append(f'Font mismatch at {sname}!{cell.coordinate}: {fname!r} != 宋体')
                if isinstance(val, str) and val.strip() in FORMULA_ERRORS:
                    errors.append(f'Formula error at {sname}!{cell.coordinate}: {val}')

# Dereference 长文本 helper
long_map = {}
if '长文本' in names:
    lt_ws = wb['长文本']
    for r in lt_ws.iter_rows(min_row=2, values_only=True):
        if r and r[0] is not None:
            long_map[str(r[0])] = '' if r[1] is None else str(r[1])

def deref(v):
    if v is None:
        return ''
    s = str(v)
    return long_map.get(s, s)

# 14-column main sheet verification
if '功能测试用例' in names:
    main = wb['功能测试用例']
    hdrs = [main.cell(1, c).value for c in range(1, 15)]
    if hdrs != expect['main_headers']:
        errors.append(f'Main headers mismatch: {hdrs!r} != {expect["main_headers"]!r}')
    if main.max_column != 14:
        errors.append(f'Main max_column={main.max_column} != 14')

# 1:1 FT-* <-> case_id bijection via 编号映射
disp_to_orig = {}
orig_to_disp = {}
if '编号映射' in names:
    mp = wb['编号映射']
    for r in mp.iter_rows(min_row=2, values_only=True):
        if not r or r[0] is None:
            continue
        d, o = str(r[0]), str(r[1])
        if d in disp_to_orig:
            errors.append(f'Duplicate display_id in 编号映射: {d}')
        if o in orig_to_disp:
            errors.append(f'Duplicate case_id in 编号映射: {o}')
        disp_to_orig[d] = o
        orig_to_disp[o] = d

# Main sheet conclusions & deviation markers
main_conclusions = {}
main_actuals = {}
main_notes = {}
if '功能测试用例' in names:
    main = wb['功能测试用例']
    for r in main.iter_rows(min_row=2, values_only=True):
        if not r or not r[0]:
            continue
        disp = str(r[0])
        if disp not in disp_to_orig:
            continue
        cid = disp_to_orig[disp]
        main_actuals[cid] = deref(r[8])
        main_conclusions[cid] = str(r[9] or '')
        main_notes[cid] = deref(r[12])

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
        errors.append(f'{cid}: deref actual missing {exp["contains_actual"]!r}')

# Check 需求偏差 10-col header & count
if '需求偏差' in names:
    dv = wb['需求偏差']
    dv_hdrs = [dv.cell(1, c).value for c in range(1, 11)]
    if dv_hdrs != expect['deviation_headers']:
        errors.append(f'需求偏差 headers mismatch: {dv_hdrs!r}')
    dv_rows = [r for r in dv.iter_rows(min_row=2, values_only=True) if r and any(x is not None and x != '' for x in r)]
    if 'deviation_rows' in expect and len(dv_rows) != expect['deviation_rows']:
        errors.append(f'需求偏差 rows={len(dv_rows)} != {expect["deviation_rows"]}')

# Check 组件等价类边界 11-col header & empty-inventory honesty
if '组件等价类边界' in names:
    cp = wb['组件等价类边界']
    cp_hdrs = [cp.cell(1, c).value for c in range(1, 12)]
    if cp_hdrs != expect['component_headers']:
        errors.append(f'组件等价类边界 headers mismatch: {cp_hdrs!r}')
    cp_rows = [r for r in cp.iter_rows(min_row=2, values_only=True) if r and any(x is not None and x != '' for x in r)]
    if expect.get('expect_empty_components') and len(cp_rows) != 0:
        errors.append(f'组件等价类边界 must be header-only when 0 inventory pages, got {len(cp_rows)} rows')

# Check 覆盖率矩阵 zero-denominator honesty
if '覆盖率矩阵' in names:
    mx = wb['覆盖率矩阵']
    for r in mx.iter_rows(min_row=2, values_only=True):
        if r and r[1] == 'boundary_coverage' and expect.get('expect_unknown_boundary'):
            if str(r[5]) != '未知':
                errors.append(f'boundary_coverage must be 未知 on 0 denom, got {r[5]!r}')

# Check 执行证据 9-col header & row parity
if '执行证据' in names:
    ev = wb['执行证据']
    ev_hdrs = [ev.cell(1, c).value for c in range(1, 10)]
    if ev_hdrs != expect['evidence_headers']:
        errors.append(f'执行证据 headers mismatch: {ev_hdrs!r}')
    ev_rows = [r for r in ev.iter_rows(min_row=2, values_only=True) if r and r[0]]
    if len(ev_rows) != len(main_conclusions):
        errors.append(f'执行证据 count={len(ev_rows)} != main count={len(main_conclusions)}')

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

describe('Independent Python openpyxl 3.1.5 Differential Workbook Oracle (R1/R2)', () => {
  (PYTHON_ORACLE ? it : it.skip)(
    'validates 5 companion sheets, 宋体 fonts everywhere, 14-col deviation markers, 1:1 ID bijection, and zero-denom honesty',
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
          assert.deepEqual(
            receipt.validation.companion_sheets,
            [...REQUIRED_COMPANION_SHEETS],
            'verify().companion_sheets must include all 5 companion sheets (SPEC.md Q3)',
          );

          runOpenpyxlAudit(
            xlsxPath,
            {
              required_sheets: ['概览', '功能测试用例', '编号映射', ...REQUIRED_COMPANION_SHEETS],
              main_headers: [...taskWorkbook.HEADERS],
              evidence_headers: [...taskWorkbook.EVIDENCE_COLUMNS.map(([, label]) => label)],
              deviation_headers: [...DEVIATION_SHEET_HEADERS],
              component_headers: [...COMPONENT_SHEET_HEADERS],
              deviation_rows: 1,
              expect_empty_components: true,
              expect_unknown_boundary: true,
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
