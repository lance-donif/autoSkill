import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as candidatePublication from '../../skills/autoskill/app/autoskill/candidate-publication.mts';
import * as coverage from '../../skills/autoskill/app/autoskill/coverage.mts';
import { detectCrudLifecycleBundle } from '../../skills/autoskill/app/autoskill/coverage/gate.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as plan from '../../skills/autoskill/app/autoskill/plan.mts';
import * as planExecution from '../../skills/autoskill/app/autoskill/plan-execution.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { settleRuns } from '../../skills/autoskill/app/autoskill/run-settlement.mts';
import * as taskContext from '../../skills/autoskill/app/autoskill/task-context.mts';
import { evaluateEffectiveUiCase } from '../../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import { SKILL_TEMPLATE, deliveryNextMessage } from '../../skills/autoskill/app/autoskill/plan-schema.mts';
import { runRecordedCommand } from '../../skills/autoskill/app/autoskill/recorder/session-commands.mts';
import type { ProjectConfig, RecordingState } from '../../skills/autoskill/app/autoskill/recorder/session-state.mts';

interface ValidateTestCasesModule {
  HEADERS: readonly string[];
  validateSheet: (sheet: unknown) => { ok: boolean; errors: string[]; warnings: string[] };
}

const VALIDATOR_URL = new URL('../../skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs', import.meta.url).href;
const { HEADERS, validateSheet } = (await import(VALIDATOR_URL)) as ValidateTestCasesModule;

const execFileAsync = promisify(execFile);

const V2_BUNDLED_DESIGN = {
  features: [
    {
      id: 'F09',
      name: '分类管理新增必填校验与CRUD闭环',
      module: '分类管理',
      kind: 'action',
      scenarios: [
        { id: 'S09-1', type: '失败', name: '分类名称为空提交被拦截' },
        { id: 'S09-2', type: '成功', name: '新增测试分类、刷新持久化、修改名称、切换显示状态后删除清理' },
      ],
    },
    {
      id: 'F11',
      name: '品牌管理新增必填校验与CRUD闭环',
      module: '品牌管理',
      kind: 'action',
      scenarios: [
        { id: 'S11-1', type: '失败', name: '品牌名称为空提交被拦截' },
        { id: 'S11-2', type: '成功', name: '新增测试品牌、刷新持久化、编辑修改、取消删除与确认删除清理' },
      ],
    },
    {
      id: 'F13',
      name: '供货商新增必填校验与CRUD闭环',
      module: '供货商',
      kind: 'action',
      scenarios: [
        { id: 'S13-1', type: '失败', name: '供货商必填项为空提交被拦截' },
        { id: 'S13-2', type: '成功', name: '新增测试供货商、刷新持久化、修改信息、取消删除与确认删除清理' },
      ],
    },
    {
      id: 'F18',
      name: '保障服务新增必填校验与CRUD闭环',
      module: '保障服务',
      kind: 'action',
      scenarios: [
        { id: 'S18-1', type: '失败', name: '保障服务名称为空提交被拦截' },
        { id: 'S18-2', type: '成功', name: '新增测试保障服务、刷新持久化、修改内容、取消删除与确认删除清理' },
      ],
    },
  ],
  cases: [
    {
      id: 'TC-G22',
      scenario: 'S09-1',
      module: '分类管理',
      title: '分类名称为空提交被拦截',
      preconditions: '位于分类管理页',
      steps: ['1. 点击【添加】保持分类名称为空', '2. 点击【确定】'],
      expected: ['2. 提示分类名称不能为空且未新增记录'],
    },
    {
      id: 'TC-G23',
      scenario: 'S09-2',
      module: '分类管理',
      title: '分类新增编辑刷新持久化并删除清理',
      preconditions: '位于分类管理页',
      steps: [
        '1. 点击【添加】填入测试分类名提交',
        '2. 刷新页面确认测试分类存在',
        '3. 点击【修改】更新名称并保存',
        '4. 点击【删除】先取消确认保留',
        '5. 再次点击【删除】确认删除并刷新核实已清除',
      ],
      expected: ['5. 测试分类增改查删全链路持久化且已清理'],
    },
    {
      id: 'TC-G26',
      scenario: 'S11-1',
      module: '品牌管理',
      title: '品牌名称为空提交被拦截',
      preconditions: '位于品牌管理页',
      steps: ['1. 点击【添加品牌】留空提交'],
      expected: ['1. 提示品牌名称不能为空'],
    },
    {
      id: 'TC-G27',
      scenario: 'S11-2',
      module: '品牌管理',
      title: '品牌新增编辑刷新持久化并删除清理',
      preconditions: '位于品牌管理页',
      steps: [
        '1. 点击【添加品牌】填入测试品牌提交',
        '2. 刷新页面确认存在并核对首字母默认行为',
        '3. 点击【编辑】修改描述保存',
        '4. 点击【删除】先取消再确认删除清理',
      ],
      expected: ['4. 测试品牌增改查删持久化且已清理'],
    },
    {
      id: 'TC-G30',
      scenario: 'S13-1',
      module: '供货商',
      title: '供货商必填项为空提交被拦截',
      preconditions: '位于供货商页',
      steps: ['1. 点击【新增供货商】留空提交'],
      expected: ['1. 提示必填项不能为空'],
    },
    {
      id: 'TC-G31',
      scenario: 'S13-2',
      module: '供货商',
      title: '供货商新增编辑刷新持久化并删除清理',
      preconditions: '位于供货商页',
      steps: [
        '1. 点击【新增供货商】填入名称/联系人/电话/地址提交',
        '2. 刷新页面确认持久化',
        '3. 点击【修改】更新备注保存',
        '4. 点击【删除】先取消再确认删除清理',
      ],
      expected: ['4. 测试供货商增改查删持久化且已清理'],
    },
    {
      id: 'TC-G39',
      scenario: 'S18-1',
      module: '保障服务',
      title: '保障服务名称为空提交被拦截',
      preconditions: '位于保障服务页',
      steps: ['1. 点击【新增保障】留空提交'],
      expected: ['1. 提示保障服务名称不能为空'],
    },
    {
      id: 'TC-G40',
      scenario: 'S18-2',
      module: '保障服务',
      title: '保障服务新增编辑刷新持久化并删除清理',
      preconditions: '位于保障服务页',
      steps: [
        '1. 点击【新增保障】填写测试服务提交',
        '2. 刷新页面确认持久化',
        '3. 点击【编辑】修改说明保存',
        '4. 点击【删除】先取消再确认删除清理',
      ],
      expected: ['4. 测试保障服务增改查删持久化且已清理'],
    },
  ],
  out_of_scope: [],
};

interface CoverageEvalShape {
  gates?: {
    design?: {
      passed?: boolean;
      blockers?: unknown[];
    };
  };
}

interface FakeCell {
  value: string | null;
  coordinate: string;
  isMerged: boolean;
  font: { name: string };
  fill: { fill_type: string; fgColor: { type: string; rgb: string } };
  comment?: { text: string };
}

function colLetter(col: number): string {
  return String.fromCharCode(64 + col);
}

function buildMinimalSheet(stepsText: string, expectedText: string) {
  const rows: string[][] = [
    [...HEADERS],
    ['商品管理', '', '', '', '', '', '', '', '', '', '', '', '', ''],
    ['标签管理', '', '', '', '', '', '', '', '', '', '', '', '', ''],
    [
      'FT-TAG-001',
      '商品管理-标签管理',
      '标签管理',
      '验证标签持久化',
      '已进入标签页',
      stepsText,
      expectedText,
      'QA',
      '',
      '',
      '',
      '',
      '',
      '',
    ],
  ];
  const merges = [
    { min_row: 2, max_row: 2, min_col: 1, max_col: 12 },
    { min_row: 3, max_row: 3, min_col: 1, max_col: 12 },
  ];
  return {
    title: '功能测试用例',
    max_row: rows.length,
    max_column: HEADERS.length,
    merged_cells: { ranges: merges },
    cell(row: number, col: number): FakeCell {
      const value = rows[row - 1]?.[col - 1] ?? '';
      let fillRgb = 'FFFFFF';
      if (row === 1) fillRgb = 'BFBFBF';
      else if (row === 2) fillRgb = 'FFD966';
      else if (row === 3) fillRgb = 'A9D18E';
      const isMerged = (row === 2 || row === 3) && col > 1 && col <= 12;
      return {
        value: isMerged ? null : value,
        coordinate: `${colLetter(col)}${row}`,
        isMerged,
        font: { name: '宋体' },
        fill: { fill_type: 'solid', fgColor: { type: 'rgb', rgb: fillRgb } },
      };
    },
  };
}

function extractErrorCodeAndText(err: unknown): { code: string; text: string } {
  const rec = err as { code?: unknown; message?: unknown; stdout?: unknown; stderr?: unknown } | null;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  const text = `${String(rec?.message ?? '')}${String(rec?.stdout ?? '')}${String(rec?.stderr ?? '')}`;
  return { code, text };
}

function makeRecordingState(overrides: Partial<RecordingState> = {}): RecordingState {
  return {
    project_id: 'shop',
    session_id: 'bind-check',
    steps: [],
    refs: {},
    ...overrides,
  };
}

const TEST_PROJECT_CONFIG: ProjectConfig = {
  base_url: 'https://example.test',
  allowed_origins: ['https://example.test'],
};

function runCli(root: string, session: string, args: string[]) {
  return execFileAsync(
    process.execPath,
    ['skills/autoskill/app/autoskill/main.mts', '--session', session, ...args],
    {
      timeout: 30000,
      env: {
        ...process.env,
        AUTOSKILL_WORKSPACE: root,
        AUTOSKILL_DELIVERY_DIR: join(root, 'delivery'),
        AUTOSKILL_BRIDGE: 'off',
      },
    },
  );
}

async function withTempWorkspace(prefix: string, fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  }
}

void describe('Plan granularity guard, binding guidance, and pre-bound write gate', () => {
  void test('detects all 4 V2 bundled CRUD cases (TC-G23/G27/G31/G40) and rejects plan.write', async () => {
    const report = coverage.evaluate(V2_BUNDLED_DESIGN) as CoverageEvalShape;
    assert.equal(report.gates?.design?.passed, false);
    const blockers = (report.gates?.design?.blockers ?? []).map((b) => String(b));
    for (const id of ['TC-G23', 'TC-G27', 'TC-G31', 'TC-G40']) {
      assert.ok(
        blockers.some((msg) => msg.includes('CRUD_LIFECYCLE_BUNDLED') && msg.includes(id)),
        `expected CRUD_LIFECYCLE_BUNDLED blocker for ${id}, got: ${JSON.stringify(blockers)}`,
      );
    }

    await withTempWorkspace('as-crud-reject-', async (root) => {
      const designFile = join(root, 'v2-bundled.json');
      writeFileSync(designFile, JSON.stringify(V2_BUNDLED_DESIGN), 'utf8');
      await runCli(root, 'crud-reject', ['project', 'create', '--name', 'shop', '--url', 'https://example.test']);
      assert.throws(
        () => plan.write('shop', designFile, { root, session: 'crud-reject', strictStructure: true, delivery: false }),
        (err: unknown) => {
          const { text } = extractErrorCodeAndText(err);
          return ['TC-G23', 'TC-G27', 'TC-G31', 'TC-G40'].every(
            (id) => text.includes('CRUD_LIFECYCLE_BUNDLED') && text.includes(id),
          );
        },
      );
    });
  });

  void test('allows CREATE+DELETE cleanup cases and 1-2 step short cases with zero CRUD_LIFECYCLE_BUNDLED blockers', () => {
    const design = {
      features: [
        {
          id: 'F1',
          name: '新建标签并清理',
          module: '商品',
          kind: 'action',
          scenarios: [
            { id: 'S1', type: '成功', name: '新增标签后刷新核验并删除清理' },
            { id: 'S2', type: '失败', name: '空名称提交被拦截' },
          ],
        },
        {
          id: 'F2',
          name: '列表表头展示',
          module: '商品',
          kind: 'display',
          scenarios: [{ id: 'S3', type: '正常', name: '列表默认展示关键列' }],
        },
      ],
      cases: [
        {
          id: 'TC-001',
          scenario: 'S1',
          module: '商品',
          title: '新增测试标签并刷新核验后删除清理',
          steps: [
            '1. 点击【新增】填入测试标签并提交',
            '2. 刷新页面确认测试标签存在',
            '3. 点击【删除】并确认移除测试标签',
          ],
          expected: ['1. 提示新增成功', '2. 刷新后存在', '3. 删除后列表无该记录'],
        },
        {
          id: 'TC-002',
          scenario: 'S2',
          module: '商品',
          title: '新增标签空名拦截',
          steps: ['1. 点击【新增】保持为空', '2. 点击【确定】'],
          expected: ['1. 弹窗打开', '2. 提示必填且未保存'],
        },
        {
          id: 'TC-003',
          scenario: 'S3',
          module: '商品',
          title: '标签列表关键列展示',
          steps: ['1. 查看标签列表表头'],
          expected: ['1. 显示名称、状态、操作列'],
        },
      ],
      out_of_scope: [],
    };
    for (const item of design.cases) {
      assert.equal(detectCrudLifecycleBundle(item), null, `${item.id} should not be flagged`);
    }
    const report = coverage.evaluate(design) as CoverageEvalShape;
    assert.equal(report.gates?.design?.passed, true);
    const bundled = (report.gates?.design?.blockers ?? []).filter((b) => String(b).includes('CRUD_LIFECYCLE_BUNDLED'));
    assert.deepEqual(bundled, []);
  });

  void test('deliveryNextMessage and SKILL_TEMPLATE instruct binding --plan at record start, never at record stop', () => {
    const readyMsg = deliveryNextMessage({ status: 'ready', report_id: 'R1' });
    assert.ok(!readyMsg.includes('录制结束时加 --plan'), 'deliveryNextMessage must not tell users to bind --plan at stop');
    assert.ok(!readyMsg.includes('record stop --title <用例标题> --plan'));
    assert.match(readyMsg, /record start\s+<[^>]+>\s+--plan/);

    assert.ok(!SKILL_TEMPLATE.includes('录制结束时加 --plan'));
    assert.ok(!SKILL_TEMPLATE.includes('record stop --title <用例标题> --plan'));
    assert.match(SKILL_TEMPLATE, /record start\s+<[^>]+>\s+--plan/);
  });

  void test('CLI plan write returns case_ids and next_command containing record start and --plan', async () => {
    await withTempWorkspace('as-plan-receipt-', async (root) => {
      const designFile = join(root, 'valid-design.json');
      writeFileSync(designFile, JSON.stringify({
        features: [{
          id: 'F1',
          name: '标签查询',
          module: '商品',
          kind: 'action',
          scenarios: [
            { id: 'S1', type: '成功', name: '输入关键词查询命中' },
            { id: 'S2', type: '失败', name: '输入不存在关键词提示无数据' },
          ],
        }],
        cases: [
          {
            id: 'TC-001',
            scenario: 'S1',
            module: '商品',
            title: '标签关键词查询命中',
            preconditions: '位于标签列表页',
            steps: ['1. 输入热销', '2. 点击【搜索】'],
            expected: ['1. 输入框回显热销', '2. 列表仅显示热销标签'],
          },
          {
            id: 'TC-002',
            scenario: 'S2',
            module: '商品',
            title: '标签无匹配关键词查询',
            preconditions: '位于标签列表页',
            steps: ['1. 输入不存在标签', '2. 点击【搜索】'],
            expected: ['1. 输入框回显关键词', '2. 列表显示空状态'],
          },
        ],
        out_of_scope: [],
      }), 'utf8');

      await runCli(root, 'receipt-sess', ['project', 'create', '--name', 'shop', '--url', 'https://example.test']);
      const { stdout } = await runCli(root, 'receipt-sess', ['plan', 'write', 'shop', '--file', designFile]);
      const receipt = JSON.parse(stdout) as { case_ids?: string[]; next_command?: string };
      assert.deepEqual(receipt.case_ids, ['TC-001', 'TC-002']);
      assert.equal(typeof receipt.next_command, 'string');
      assert.match(String(receipt.next_command), /record start\s+shop\s+--plan\s+TC-001/);
    });
  });

  void test('runRecordedCommand rejects unbound fill with MISSING_DESIGN_BINDING when plan is frozen and allows exempt/no-plan cases', async () => {
    const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    const prevSession = process.env.AUTOSKILL_SESSION;
    const prevBridge = process.env.AUTOSKILL_BRIDGE;
    const prevDelivery = process.env.AUTOSKILL_DELIVERY_DIR;

    await withTempWorkspace('as-write-gate-', async (root) => {
      try {
        process.env.AUTOSKILL_WORKSPACE = root;
        process.env.AUTOSKILL_SESSION = 'gate-sess';
        process.env.AUTOSKILL_BRIDGE = 'off';
        process.env.AUTOSKILL_DELIVERY_DIR = join(root, 'delivery');

        // 1. No frozen plan -> unbound fill must NOT throw MISSING_DESIGN_BINDING.
        await assert.rejects(
          runRecordedCommand(makeRecordingState({ session_id: 'gate-sess' }), ['fill', '#name', '热销'], TEST_PROJECT_CONFIG),
          (err: unknown) => extractErrorCodeAndText(err).code !== 'MISSING_DESIGN_BINDING',
        );

        // Freeze a plan for project "shop".
        const designFile = join(root, 'frozen.json');
        writeFileSync(designFile, JSON.stringify({
          features: [{
            id: 'F1',
            name: '新建标签',
            module: '商品',
            kind: 'action',
            scenarios: [
              { id: 'S1', type: '成功', name: '新增保存成功' },
              { id: 'S2', type: '失败', name: '空名拦截' },
            ],
          }],
          cases: [
            {
              id: 'TC-001',
              scenario: 'S1',
              module: '商品',
              title: '新增标签并刷新核对',
              steps: ['1. 点击【新增】打开弹窗', '2. 输入名称保存并刷新'],
              expected: ['1. 弹窗打开', '2. 刷新后存在'],
            },
            {
              id: 'TC-002',
              scenario: 'S2',
              module: '商品',
              title: '新增标签空名拦截',
              steps: ['1. 点击【新增】留空提交'],
              expected: ['1. 提示名称必填'],
            },
          ],
          out_of_scope: [],
        }), 'utf8');
        await runCli(root, 'gate-sess', ['project', 'create', '--name', 'shop', '--url', 'https://example.test']);
        await runCli(root, 'gate-sess', ['plan', 'write', 'shop', '--file', designFile]);

        // 2. Frozen plan + unbound fill -> throws MISSING_DESIGN_BINDING.
        await assert.rejects(
          runRecordedCommand(makeRecordingState({ session_id: 'gate-sess' }), ['fill', '#name', '热销'], TEST_PROJECT_CONFIG),
          (err: unknown) => {
            const { code, text } = extractErrorCodeAndText(err);
            return code === 'MISSING_DESIGN_BINDING' && /MISSING_DESIGN_BINDING|未绑定 --plan/.test(text);
          },
        );

        // 3. Frozen plan + --plan bound -> NOT blocked by MISSING_DESIGN_BINDING.
        await assert.rejects(
          runRecordedCommand(
            makeRecordingState({ session_id: 'gate-sess', plan_case_id: 'TC-001', planned_case: 'TC-001' }),
            ['fill', '#name', '热销'],
            TEST_PROJECT_CONFIG,
          ),
          (err: unknown) => extractErrorCodeAndText(err).code !== 'MISSING_DESIGN_BINDING',
        );

        // 4. Frozen plan + explore: true -> NOT blocked by MISSING_DESIGN_BINDING.
        await assert.rejects(
          runRecordedCommand(
            makeRecordingState({ session_id: 'gate-sess', explore: true }),
            ['fill', '#name', '热销'],
            TEST_PROJECT_CONFIG,
          ),
          (err: unknown) => extractErrorCodeAndText(err).code !== 'MISSING_DESIGN_BINDING',
        );
      } finally {
        if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
        else {
          process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
        }
        if (prevSession === undefined) delete process.env.AUTOSKILL_SESSION;
        else {
          process.env.AUTOSKILL_SESSION = prevSession;
        }
        if (prevBridge === undefined) delete process.env.AUTOSKILL_BRIDGE;
        else {
          process.env.AUTOSKILL_BRIDGE = prevBridge;
        }
        if (prevDelivery === undefined) delete process.env.AUTOSKILL_DELIVERY_DIR;
        else {
          process.env.AUTOSKILL_DELIVERY_DIR = prevDelivery;
        }
      }
    });
  });

  void test('validateSheet emits a warning (not an error) when steps.length >= 3 and expected.length === 1', () => {
    const sheet = buildMinimalSheet(
      '1. 点击【添加】打开弹窗\n2. 输入名称并保存\n3. 刷新列表确认记录',
      '3. 列表存在该记录',
    );
    const result = validateSheet(sheet) as { ok: boolean; errors: string[]; warnings: string[] };
    assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
    assert.deepEqual(result.errors, []);
    assert.ok(
      result.warnings.some((w) => w.includes('FT-TAG-001') && w.includes('3 个步骤') && w.includes('1 条预期')),
      `expected soft warning for 3 steps / 1 expected, got: ${JSON.stringify(result.warnings)}`,
    );
  });

  void test('caseSubmission.submit defers pre-run plan.sync when waitSeconds > 0 and flushes sync post-run/timeout', async () => {
    const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    const prevSession = process.env.AUTOSKILL_SESSION;
    const prevBridge = process.env.AUTOSKILL_BRIDGE;
    const prevDelivery = process.env.AUTOSKILL_DELIVERY_DIR;

    await withTempWorkspace('as-defer-sync-', async (root) => {
      try {
        process.env.AUTOSKILL_WORKSPACE = root;
        process.env.AUTOSKILL_SESSION = 'defer-sync-sess';
        process.env.AUTOSKILL_BRIDGE = 'off';
        process.env.AUTOSKILL_DELIVERY_DIR = join(root, 'delivery');

        await paths.withWorkspace(root, () => taskContext.withSession('defer-sync-sess', async () => {
          database.init(root);
          const proj = projects.create('defer-shop', 'https://example.test', 'shop', null, root) as { id: string };
          plan.write(proj.id, {
            features: [{
              id: 'F1',
              name: '标签查询接口',
              module: '商品',
              kind: 'api',
              scenarios: [
                { id: 'S1', type: '成功', name: '查询列表正常返回' },
                { id: 'S2', type: '失败', name: '非法参数返回错误' },
              ],
            }],
            cases: [
              {
                id: 'TC-001',
                scenario: 'S1',
                module: '商品',
                title: '查询标签列表',
                preconditions: '服务可访问',
                steps: ['1. 调用标签列表接口'],
                expected: ['1. 返回 200'],
              },
              {
                id: 'TC-002',
                scenario: 'S2',
                module: '商品',
                title: '查询标签详情',
                preconditions: '服务可访问',
                steps: ['1. 调用标签详情接口'],
                expected: ['1. 返回 200'],
              },
            ],
            out_of_scope: [],
          }, { delivery: false, strictStructure: true });
          const rawCases = (plan.show({ recording: true }).cases ?? []) as Array<{ id?: string }>;
          const hashById = new Map<string, string>(
            rawCases.map((row) => [String(row.id ?? ''), String(planExecution._design_hash(row))]),
          );
          let activeSheetHash = hashById.get('TC-001') ?? '';

          const events: string[] = [];
          const spyPlan = {
            ...plan,
            show(opts?: Parameters<typeof plan.show>[0]) {
              const shown = plan.show(opts);
              return shown.design_hash || !activeSheetHash ? shown : { ...shown, design_hash: activeSheetHash };
            },
            sync(opts?: Parameters<typeof plan.sync>[0]) {
              const runId = opts && typeof opts === 'object' ? String(opts.runId ?? 'none') : 'none';
              events.push(`plan.sync:${runId}`);
              return plan.sync(opts);
            },
          };
          const fakeJobs = {
            ensureWorker() {
              events.push('worker.start');
              return { status: 'running' };
            },
            wakeWorkers() {
              events.push('worker.wake');
            },
          };

          // Case A: waitSeconds > 0 -> queue receives deferPlanSync: true (no plan.sync before worker.start),
          // and readPlanProgressSafe flushes plan.sync after awaitCandidateRuns finishes or times out.
          const waited = await caseSubmission.submit(
            proj.id,
            {
              kind: 'api',
              no_login: true,
              title: '查询标签列表',
              module: '商品',
              method: 'GET',
              path: '/api/tags',
              preconditions: '服务可访问',
              steps: ['1. 调用标签列表接口'],
              expected: ['1. 返回 200'],
              assertions: { status: 200 },
            },
            {
              planCase: 'TC-001',
              waitSeconds: 0.25,
              allowInProcessFallback: false,
              jobs: fakeJobs,
              planMod: spyPlan as unknown as Parameters<typeof caseSubmission.submit>[2] extends infer O
                ? O extends { planMod?: infer P } ? P : never
                : never,
              root,
            },
          );
          assert.equal(waited.timed_out, true);
          const workerStartIdxA = events.indexOf('worker.start');
          assert.ok(workerStartIdxA >= 0, `expected worker.start event, got: ${JSON.stringify(events)}`);
          const preRunSyncsA = events.slice(0, workerStartIdxA).filter((e) => e.startsWith('plan.sync:'));
          const postRunSyncsA = events.slice(workerStartIdxA + 1).filter((e) => e.startsWith('plan.sync:'));
          assert.deepEqual(preRunSyncsA, [], `expected no pre-run plan.sync when waitSeconds > 0, got: ${JSON.stringify(events)}`);
          assert.ok(postRunSyncsA.length >= 1, `expected post-run/timeout plan.sync flush, got: ${JSON.stringify(events)}`);

          // Case B: waitSeconds = 0 -> deferPlanSync: false, so queue calls plan.sync before worker.start.
          events.length = 0;
          activeSheetHash = hashById.get('TC-002') ?? '';
          await caseSubmission.submit(
            proj.id,
            {
              kind: 'api',
              no_login: true,
              title: '查询标签详情',
              module: '商品',
              method: 'GET',
              path: '/api/tags/1',
              preconditions: '服务可访问',
              steps: ['1. 调用标签详情接口'],
              expected: ['1. 返回 200'],
              assertions: { status: 200 },
            },
            {
              planCase: 'TC-002',
              waitSeconds: 0,
              allowInProcessFallback: false,
              jobs: fakeJobs,
              planMod: spyPlan as unknown as Parameters<typeof caseSubmission.submit>[2] extends infer O
                ? O extends { planMod?: infer P } ? P : never
                : never,
              root,
            },
          );
          const workerStartIdxB = events.indexOf('worker.start');
          assert.ok(workerStartIdxB >= 0, `expected worker.start event, got: ${JSON.stringify(events)}`);
          const preRunSyncsB = events.slice(0, workerStartIdxB).filter((e) => e.startsWith('plan.sync:'));
          assert.ok(preRunSyncsB.length >= 1, `expected pre-run plan.sync when waitSeconds === 0, got: ${JSON.stringify(events)}`);
        }));
      } finally {
        if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
        else {
          process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
        }
        if (prevSession === undefined) delete process.env.AUTOSKILL_SESSION;
        else {
          process.env.AUTOSKILL_SESSION = prevSession;
        }
        if (prevBridge === undefined) delete process.env.AUTOSKILL_BRIDGE;
        else {
          process.env.AUTOSKILL_BRIDGE = prevBridge;
        }
        if (prevDelivery === undefined) delete process.env.AUTOSKILL_DELIVERY_DIR;
        else {
          process.env.AUTOSKILL_DELIVERY_DIR = prevDelivery;
        }
      }
    });
  });

  void test('evaluateEffectiveUiCase allows valid 2-step negative UI cases while blocking empty steps, zero actions, and style-only assertions', () => {
    const interactiveProfile = {
      route_pattern: '/admin/supplier/lists.html',
      interaction_profile: 'form_workflow',
      controls: [
        { role: 'button', name: '新增供货商', selector: 'role=button:新增供货商', control_kind: 'action', in_global_nav: false },
        { role: 'button', name: '确定', selector: 'role=button:确定', control_kind: 'submit', in_global_nav: false },
      ],
    };
    const makeUiCase = (overrides: {
      steps: string[];
      expected: string[];
      actions: Array<Record<string, unknown>>;
      assertions: Array<Record<string, unknown>>;
    }) => ({
      id: 'TC-NEG-2STEP',
      kind: 'ui',
      title: '供货商必填项为空提交被拦截',
      extensions: {
        test_case_document: {
          steps: overrides.steps,
          expected: overrides.expected,
        },
        automation: {
          start_url: 'https://example.test/admin/supplier/lists.html',
          actions: overrides.actions,
          assertions: overrides.assertions,
        },
      },
    });

    // 1. Valid 2-step negative UI case (2 design steps + 2 real actions + 2 functional assertions) passes.
    const validTwoStep = evaluateEffectiveUiCase(
      'shop',
      makeUiCase({
        steps: ['1. 点击【新增供货商】打开弹窗', '2. 留空必填项直接点击【确定】'],
        expected: ['1. 弹窗内展示供货商名称必填输入项', '2. 页面提示“供货商名称不能为空”且未新增记录'],
        actions: [
          { action: 'click', target: 'role=button:新增供货商' },
          { action: 'click', target: 'role=button:确定' },
        ],
        assertions: [
          { assertion: 'visible', target: 'css=.layui-layer-iframe' },
          { assertion: 'contains', target: 'css=.layui-layer-msg', expected: '供货商名称不能为空' },
        ],
      }),
      { pageProfile: interactiveProfile },
    );
    assert.equal(validTwoStep.ok, true, `expected 2-step negative case to pass, got: ${JSON.stringify(validTwoStep.error)}`);

    // 2. 0-step case is still rejected.
    const emptySteps = evaluateEffectiveUiCase(
      'shop',
      makeUiCase({
        steps: [],
        expected: ['页面提示不能为空'],
        actions: [
          { action: 'click', target: 'role=button:新增供货商' },
          { action: 'click', target: 'role=button:确定' },
        ],
        assertions: [
          { assertion: 'contains', target: 'css=.layui-layer-msg', expected: '不能为空' },
        ],
      }),
      { pageProfile: interactiveProfile },
    );
    assert.equal(emptySteps.ok, false);
    assert.equal(emptySteps.error?.code, 'MISSING_CASE_STEPS');

    // 3. Zero-action case on interactive page is still rejected.
    const zeroActions = evaluateEffectiveUiCase(
      'shop',
      makeUiCase({
        steps: ['1. 打开供货商列表', '2. 核对页面提示'],
        expected: ['1. 列表正常打开', '2. 提示正常显示'],
        actions: [],
        assertions: [
          { assertion: 'contains', target: 'css=.table-title', expected: '供货商列表' },
        ],
      }),
      { pageProfile: interactiveProfile },
    );
    assert.equal(zeroActions.ok, false);
    assert.equal(zeroActions.error?.code, 'INTERACTIVE_PAGE_REQUIRES_ACTIONS');

    // 4. Style-only assertion case is still rejected.
    const styleOnly = evaluateEffectiveUiCase(
      'shop',
      makeUiCase({
        steps: ['1. 点击【新增供货商】', '2. 点击【确定】'],
        expected: ['1. 弹窗打开', '2. 按钮样式变红'],
        actions: [
          { action: 'click', target: 'role=button:新增供货商' },
          { action: 'click', target: 'role=button:确定' },
        ],
        assertions: [
          { assertion: 'attribute', target: 'role=button:确定', attribute: 'style', expected: 'color: red' },
        ],
      }),
      { pageProfile: interactiveProfile },
    );
    assert.equal(styleOnly.ok, false);
    assert.equal(styleOnly.error?.code, 'STYLE_ONLY_ASSERTION');
  });

  void test('caseSubmission.submit skips pre-run plan.sync when deferPlanSync is true and settleRuns deduplicates same-folder plan.sync to once per run', async () => {
    const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    const prevSession = process.env.AUTOSKILL_SESSION;
    const prevBridge = process.env.AUTOSKILL_BRIDGE;
    const prevDelivery = process.env.AUTOSKILL_DELIVERY_DIR;

    await withTempWorkspace('as-dedup-sync-', async (root) => {
      try {
        process.env.AUTOSKILL_WORKSPACE = root;
        process.env.AUTOSKILL_SESSION = 'dedup-sync-sess';
        process.env.AUTOSKILL_BRIDGE = 'off';
        process.env.AUTOSKILL_DELIVERY_DIR = join(root, 'delivery');

        await paths.withWorkspace(root, () => taskContext.withSession('dedup-sync-sess', async () => {
          database.init(root);
          const proj = projects.create('dedup-shop', 'https://example.test', 'shop', null, root) as { id: string };
          plan.write(proj.id, {
            features: [{
              id: 'F1',
              name: '标签查询接口',
              module: '商品',
              kind: 'api',
              scenarios: [
                { id: 'S1', type: '成功', name: '查询列表正常返回' },
                { id: 'S2', type: '失败', name: '非法参数返回错误' },
              ],
            }],
            cases: [
              {
                id: 'TC-001',
                scenario: 'S1',
                module: '商品',
                title: '查询标签列表',
                preconditions: '服务可访问',
                steps: ['1. 调用标签列表接口'],
                expected: ['1. 返回 200'],
              },
              {
                id: 'TC-002',
                scenario: 'S2',
                module: '商品',
                title: '查询标签非法参数',
                preconditions: '服务可访问',
                steps: ['1. 调用标签接口传非法参数'],
                expected: ['1. 返回 400'],
              },
            ],
            out_of_scope: [],
          }, { delivery: false, strictStructure: true });

          const rawCases = (plan.show({ recording: true }).cases ?? []) as Array<{ id?: string }>;
          const sheetHash = String(planExecution._design_hash(rawCases[0] ?? {}));
          const events: string[] = [];
          const spyPlan = {
            ...plan,
            show(opts?: Parameters<typeof plan.show>[0]) {
              const shown = plan.show(opts);
              return shown.design_hash || !sheetHash ? shown : { ...shown, design_hash: sheetHash };
            },
            sync(opts?: Parameters<typeof plan.sync>[0]) {
              const runId = opts && typeof opts === 'object' ? String(opts.runId ?? 'none') : 'none';
              events.push(`plan.sync:${runId}`);
              return plan.sync(opts);
            },
          };
          const fakeJobs = {
            ensureWorker() {
              events.push('worker.start');
              return { status: 'running' };
            },
            wakeWorkers() {
              events.push('worker.wake');
            },
          };

          // 1. deferPlanSync: true with waitSeconds: null must skip pre-run plan.sync completely.
          const batchRes = await caseSubmission.submit(
            proj.id,
            [
              {
                plan: 'TC-001',
                kind: 'api',
                no_login: true,
                title: '查询标签列表',
                module: '商品',
                method: 'GET',
                path: '/api/tags',
                preconditions: '服务可访问',
                steps: ['1. 调用标签列表接口'],
                expected: ['1. 返回 200'],
                assertions: { status: 200 },
              },
              {
                plan: 'TC-002',
                kind: 'api',
                no_login: true,
                title: '查询标签非法参数',
                module: '商品',
                method: 'GET',
                path: '/api/tags?bad=1',
                preconditions: '服务可访问',
                steps: ['1. 调用标签接口传非法参数'],
                expected: ['1. 返回 400'],
                assertions: { status: 400 },
              },
            ],
            {
              waitSeconds: null,
              deferPlanSync: true,
              allowInProcessFallback: false,
              jobs: fakeJobs,
              planMod: spyPlan as unknown as Parameters<typeof caseSubmission.submit>[2] extends infer O
                ? O extends { planMod?: infer P } ? P : never
                : never,
              root,
            },
          );
          assert.ok(events.includes('worker.start'), `expected worker.start, got: ${JSON.stringify(events)}`);
          assert.deepEqual(
            events.filter((e) => e.startsWith('plan.sync:')),
            [],
            `expected zero plan.sync calls when deferPlanSync: true and waitSeconds: null, got: ${JSON.stringify(events)}`,
          );

          const runId = String((batchRes.run_ids as string[])[0] ?? '');
          const candidateId = String(batchRes.candidate_id ?? '');
          assert.ok(runId && candidateId);

          // Mark the queued batch run finished and candidate publication complete so settleRuns exits immediately.
          database.execute("UPDATE runs SET status = 'Pass', finished_at = ? WHERE id = ?", [database.now(), runId], root);
          const task = candidatePublication.read(candidateId, root);
          const lastBatch = task.batches.at(-1);
          assert.ok(lastBatch);
          lastBatch.publication = { status: 'complete', complete: true, published_ids: [], unpublished: {} };
          executionInputs.writeJson(candidatePublication.candidateFile(candidateId, root), task);

          // Confirm the fixture run truly has >= 2 designBindings targeting the exact same folder.
          const runRow = database.one('SELECT * FROM runs WHERE id = ?', [runId], root) as Record<string, unknown>;
          const bindings = candidatePublication.designBindings(runRow, null, { root });
          const boundFolders = new Set(bindings.map(([, , folder]) => String(folder)));
          assert.ok(bindings.length >= 2, `expected >= 2 designBindings for batch run, got ${bindings.length}`);
          assert.equal(boundFolders.size, 1, `expected all bindings in 1 folder, got: ${JSON.stringify([...boundFolders])}`);
          const sharedFolder = String(bindings[0]?.[2] ?? '');
          // Attach runId onto plan-execution bindings so plan.sync executes its full publish + runtimeLog path.
          plan.useFolder(sharedFolder, () => {
            const execFile = String(planExecution._file(root));
            const execData = JSON.parse(readFileSync(execFile, 'utf8')) as {
              bindings?: Array<{ run_id?: string | null }>;
            };
            for (const b of execData.bindings ?? []) {
              b.run_id = runId;
            }
            writeFileSync(execFile, JSON.stringify(execData), 'utf8');
          });

          const logFile = join(root, '.local', 'logs', 'runtime.jsonl');
          const readSyncCount = (): number => {
            if (!existsSync(logFile)) return 0;
            return readFileSync(logFile, 'utf8')
              .split('\n')
              .filter((line) => line.trim())
              .map((line) => JSON.parse(line) as { ev?: string; run_id?: string })
              .filter((entry) => entry.ev === 'plan.sync' && entry.run_id === runId)
              .length;
          };
          const beforeCount = readSyncCount();

          // 2. settleRuns must invoke plan.sync exactly ONCE for the shared folder.
          await settleRuns({ run_ids: [runId] }, 5);
          const afterCount = readSyncCount();
          assert.equal(
            afterCount - beforeCount,
            1,
            `expected settleRuns to call plan.sync exactly once for ${bindings.length} same-folder bindings, got ${afterCount - beforeCount}`,
          );
        }));
      } finally {
        if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
        else {
          process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
        }
        if (prevSession === undefined) delete process.env.AUTOSKILL_SESSION;
        else {
          process.env.AUTOSKILL_SESSION = prevSession;
        }
        if (prevBridge === undefined) delete process.env.AUTOSKILL_BRIDGE;
        else {
          process.env.AUTOSKILL_BRIDGE = prevBridge;
        }
        if (prevDelivery === undefined) delete process.env.AUTOSKILL_DELIVERY_DIR;
        else {
          process.env.AUTOSKILL_DELIVERY_DIR = prevDelivery;
        }
      }
    });
  });
});
