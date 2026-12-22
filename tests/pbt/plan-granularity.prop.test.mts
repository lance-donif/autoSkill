import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { evaluate, evaluateCoverageEngine } from '../../skills/autoskill/app/autoskill/coverage.mts';
import { detectCrudLifecycleBundle } from '../../skills/autoskill/app/autoskill/coverage/gate.mts';

type ActionKind = 'create' | 'read' | 'update' | 'delete' | 'filter' | 'toggle';

const ACTION_KINDS: readonly ActionKind[] = ['create', 'read', 'update', 'delete', 'filter', 'toggle'];

const STEP_LEXICON: Readonly<Record<ActionKind, readonly string[]>> = {
  create: ['点击【新增】提交记录', '点击【添加】创建测试项', '填写表单并发布新条目'],
  read: ['刷新页面核对列表记录', '查看详情页字段展示', '打开列表检查默认排序'],
  update: ['点击【编辑】保存文案', '点击【修改】改名后确定', '点击【更新】提交新数值'],
  delete: ['点击【删除】并确认移除', '将测试数据移至回收站', '二次点击【彻底删除】清理'],
  filter: ['输入关键词筛选结果', '切换时间范围过滤列表', '按分类下拉条件查询'],
  toggle: ['切换状态开关为禁用', '点击行内开关启停选项', '切换列表页签查看分布'],
};

const TITLE_LEXICON: Readonly<Record<ActionKind, readonly string[]>> = {
  create: ['新增验证', '创建记录', '添加数据'],
  read: ['查看列表', '刷新核对', '详情展示'],
  update: ['编辑保存', '修改信息', '更新字段'],
  delete: ['删除清理', '彻底删除', '移至回收站'],
  filter: ['关键词筛选', '条件过滤', '列表查询'],
  toggle: ['状态切换', '开关启停', '页签切换'],
};

void describe('Layer 2 PBT — CRUD lifecycle bundle detector exact equivalence invariant', () => {
  propTest(
    'isBlocked <=> (stepCount >= 3 && hasCreate && hasUpdate && hasDelete) across randomized action sequences and titles',
    property(
      gen.array(
        gen.record({
          kind: gen.constantFrom(...ACTION_KINDS),
          phraseIdx: gen.int({ min: 0, max: 2 }),
        }),
        { minLength: 0, maxLength: 7 },
      ),
      gen.array(
        gen.record({
          kind: gen.constantFrom(...ACTION_KINDS),
          phraseIdx: gen.int({ min: 0, max: 2 }),
        }),
        { minLength: 0, maxLength: 3 },
      ),
      gen.int({ min: 0, max: 2 }),
      gen.array(
        gen.record({
          kind: gen.constantFrom(...ACTION_KINDS),
          phraseIdx: gen.int({ min: 0, max: 2 }),
        }),
        { minLength: 0, maxLength: 2 },
      ),
      (stepTokens, titleTokens, scenarioArity, scenarioTokens, cx) => {
        const steps = stepTokens.map((t, i) => `${i + 1}. ${STEP_LEXICON[t.kind][t.phraseIdx]}`);
        const title = titleTokens.map((t) => TITLE_LEXICON[t.kind][t.phraseIdx]).join('并');
        const singleScenario = scenarioTokens.map((t) => TITLE_LEXICON[t.kind][t.phraseIdx]).join('、');
        const scenarioNames: readonly string[] | undefined = scenarioArity === 0
          ? undefined
          : scenarioArity === 1
            ? [singleScenario]
            : ['多场景A-创建', '多场景B-修改与删除'];

        const countedKinds = new Set<ActionKind>([
          ...stepTokens.map((t) => t.kind),
          ...titleTokens.map((t) => t.kind),
          ...(scenarioArity === 1 ? scenarioTokens.map((t) => t.kind) : []),
        ]);

        const stepCount = steps.length;
        const hasCreate = countedKinds.has('create');
        const hasUpdate = countedKinds.has('update');
        const hasDelete = countedKinds.has('delete');
        const expectedBlocked = stepCount >= 3 && hasCreate && hasUpdate && hasDelete;

        cx.collect(
          expectedBlocked
            ? 'blocked-crud-bundle'
            : stepCount < 3
              ? 'short-case-under-3-steps'
              : hasCreate && hasDelete && !hasUpdate
                ? 'create-delete-cleanup-only'
                : 'non-bundled-other',
        );

        const actual = detectCrudLifecycleBundle({ id: 'TC-PBT', title, steps }, scenarioNames);
        const isBlocked = actual !== null;
        assert.equal(
          isBlocked,
          expectedBlocked,
          `invariant violated: stepCount=${stepCount} hasCreate=${hasCreate} hasUpdate=${hasUpdate} hasDelete=${hasDelete} scenarioArity=${scenarioArity} title=${JSON.stringify(title)} steps=${JSON.stringify(steps)} scenarioNames=${JSON.stringify(scenarioNames)} actual=${JSON.stringify(actual)}`,
        );
        if (actual !== null) {
          assert.match(actual, /^CRUD_LIFECYCLE_BUNDLED:/);
          assert.ok(actual.includes('TC-PBT'));
        }
      },
    ).withOptions({ maxRuns: 300 }),
  );

  propTest(
    'CREATE+DELETE cleanup cases without UPDATE are never flagged regardless of step count',
    property(
      gen.array(gen.constantFrom<ActionKind>('create', 'read', 'delete', 'filter', 'toggle'), { minLength: 1, maxLength: 8 }),
      gen.int({ min: 0, max: 2 }),
      (kinds, phraseIdx) => {
        const steps = kinds.map((k, i) => `${i + 1}. ${STEP_LEXICON[k][phraseIdx]}`);
        const res = detectCrudLifecycleBundle(
          { id: 'TC-CLEANUP', title: '新增测试记录并刷新核验后删除清理', steps },
          ['新增并删除清理'],
        );
        assert.equal(res, null);
      },
    ).withOptions({ maxRuns: 200 }),
  );
});

const REAL_WRITE_EXPECTED_POOL = [
  ['1. 弹出弹窗', '2. 提示保存成功', '3. 刷新后新记录仍存在'],
  ['1. 打开编辑弹窗', '2. 提示修改成功并更新为新值', '3. 刷新后仍显示新值'],
  ['1. 弹出确认框', '2. 提示删除成功并从列表移除', '3. 刷新后不再存在'],
  ['1. 点击切换状态', '2. 状态切换为隐藏', '3. 刷新后仍保持隐藏'],
  ['1. 弹出回复框', '2. 提示回复成功', '3. 列表状态变更为已回复'],
] as const;

const CANCEL_OR_PREVIEW_POOL = [
  { title: '打开编辑弹窗核对回显并取消关闭', steps: ['1. 点击【编辑】', '2. 核对回显', '3. 点击【取消】'], expected: ['1. 弹出编辑窗', '2. 回显正确', '3. 弹窗关闭且原商品数据未被修改'] },
  { title: '点击移至回收站并取消保留原记录', steps: ['1. 点击【移至回收站】', '2. 点取消'], expected: ['1. 弹出确认框', '2. 原记录未被移走'] },
  { title: '打开待回复弹窗核对输入区并取消关闭', steps: ['1. 点击【待回复】', '2. 核对输入框', '3. 点击【取消】'], expected: ['1. 弹出回复窗', '2. 显示输入框', '3. 仍保持“待回复”状态'] },
  { title: '点击删除并取消保留原记录', steps: ['1. 点击【删除】', '2. 在确认弹窗点击【取消】'], expected: ['1. 弹出确认框', '2. 首行记录未被删除'] },
  { title: '仅预览新增弹窗表单字段', steps: ['1. 点击【新增】', '2. 查看字段'], expected: ['1. 弹窗打开并显示表单项', '2. 显示必填星号'] },
] as const;

void describe('Layer 2 Backtest & PBT — write-feature semantic guards (WRITE_FEATURE_ENUM_DOWNGRADE & PSEUDO_POSITIVE_WRITE_SCENARIO)', () => {
  void test('isomorphic likeshop 17-feature backtest: blocks F04/F05/F14 exactly with 0 false positives on the other 14 features', () => {
    const design = {
      features: [
        { id: 'F01', name: '商品状态Tab切换', module: '商品管理', kind: 'enum', controls: ['销售中商品', '仓库中商品'], scenarios: [{ id: 'S01', type: '选项', option: '销售中商品', name: '切销售中' }, { id: 'S02', type: '选项', option: '仓库中商品', name: '切仓库中' }] },
        { id: 'F02', name: '商品查询与清空', module: '商品管理', kind: 'action', controls: ['请输入关键词', '查询', '清空查询'], scenarios: [{ id: 'S05', type: '成功', name: '关键词查询' }, { id: 'S07', type: '失败', name: '空结果' }] },
        { id: 'F03', name: '商品列表分页', module: '商品管理', kind: 'action', controls: ['2', '1', '确定'], scenarios: [{ id: 'S08', type: '成功', name: '翻页' }, { id: 'S08b', type: '失败', name: '越界999' }] },
        { id: 'F04', name: '发布商品弹窗表单与校验', module: '商品管理', kind: 'enum', controls: ['发布商品', '基础设置', '价格库存', '商品详情', '销售设置', '保存'], scenarios: [{ id: 'S09', type: '选项', option: '基础设置', name: '查看基础设置' }, { id: 'S13', type: '失败', name: '留空保存被拦截' }] },
        { id: 'F05', name: '商品编辑预览与下架及取消回收站', module: '商品管理', kind: 'action', controls: ['编辑', '下架', '移至回收站', '取消'], scenarios: [{ id: 'S14', type: '成功', name: '编辑回显取消' }, { id: 'S15', type: '成功', name: '移至回收站取消' }, { id: 'S15b', type: '失败', name: '未勾选下架拦截' }] },
        { id: 'F06', name: '分类树展开折叠与搜索', module: '分类管理', kind: 'action', controls: ['全部展开', '全部折叠', '搜索'], scenarios: [{ id: 'S16', type: '成功', name: '展开折叠' }, { id: 'S17b', type: '失败', name: '无匹配' }] },
        { id: 'F07', name: '商品分类写生命周期管理', module: '分类管理', kind: 'action', controls: ['添加', '修改', '删除', '确定', '取消'], scenarios: [{ id: 'S18', type: '失败', name: '留空拦截' }, { id: 'S19', type: '成功', name: '新增持久化' }, { id: 'S21', type: '成功', name: '取消删除' }, { id: 'S22', type: '成功', name: '确删清除' }] },
        { id: 'F08', name: '品牌查询与清空', module: '品牌管理', kind: 'action', controls: ['查询', '清空查询'], scenarios: [{ id: 'S23', type: '成功', name: '查询清空' }, { id: 'S23b', type: '失败', name: '无数据' }] },
        { id: 'F09', name: '品牌写生命周期与显示开关', module: '品牌管理', kind: 'action', controls: ['添加品牌', '编辑', '显示', '删除', '确定', '取消'], scenarios: [{ id: 'S24', type: '失败', name: '留空拦截' }, { id: 'S25', type: '成功', name: '新增持久化' }, { id: 'S28', type: '成功', name: '取消删除' }, { id: 'S29', type: '成功', name: '确删清除' }] },
        { id: 'F10', name: '供货商查询与清空', module: '供货商', kind: 'action', controls: ['查询', '清空查询'], scenarios: [{ id: 'S30', type: '成功', name: '查询清空' }, { id: 'S30b', type: '失败', name: '无数据' }] },
        { id: 'F11', name: '供货商写生命周期管理', module: '供货商', kind: 'action', controls: ['新增供货商', '修改', '删除', '确定', '取消'], scenarios: [{ id: 'S31', type: '失败', name: '留空拦截' }, { id: 'S32', type: '成功', name: '新增持久化' }, { id: 'S34', type: '成功', name: '取消删除' }, { id: 'S35', type: '成功', name: '确删清除' }] },
        { id: 'F12', name: '商品评价状态Tab切换', module: '商品评价', kind: 'enum', controls: ['全部评论', '待回复评论'], scenarios: [{ id: 'S36', type: '选项', option: '全部评论', name: '切全部' }, { id: 'S37', type: '选项', option: '待回复评论', name: '切待回复' }] },
        { id: 'F13', name: '商品评价查询与空选拦截及分页', module: '商品评价', kind: 'action', controls: ['请输入关键词', '查询', '清空查询', '删除所选'], scenarios: [{ id: 'S38', type: '成功', name: '查询清空' }, { id: 'S39', type: '失败', name: '空选删除所选拦截' }, { id: 'S40', type: '成功', name: '翻页' }] },
        { id: 'F14', name: '商品评价回复弹窗与取消删除', module: '商品评价', kind: 'action', controls: ['待回复', '删除', '确定', '取消'], scenarios: [{ id: 'S41', type: '成功', name: '打开待回复取消' }, { id: 'S41b', type: '失败', name: '留空回复拦截' }, { id: 'S42', type: '成功', name: '删除取消' }] },
        { id: 'F15', name: '商品评价数据完整性展示', module: '商品评价', kind: 'display', controls: ['会员信息', '商品信息'], scenarios: [{ id: 'S43', type: '正常', name: '不出现null' }] },
        { id: 'F16', name: '保障服务写生命周期管理', module: '保障服务', kind: 'action', controls: ['新增保障', '修改', '删除', '确定', '取消'], scenarios: [{ id: 'S44', type: '失败', name: '留空拦截' }, { id: 'S45', type: '成功', name: '新增持久化' }, { id: 'S47', type: '成功', name: '取消删除' }, { id: 'S48', type: '成功', name: '确删清除' }] },
        { id: 'F17', name: '保障服务操作提示文案准确性', module: '保障服务', kind: 'display', controls: ['操作提示'], scenarios: [{ id: 'S49', type: '正常', name: '无错别字' }] },
      ],
      cases: [
        { id: 'TC-G01', covers: ['S01', 'S02'], title: '切Tab', steps: ['1. 切销售中', '2. 切仓库中'], expected: ['1. 在售', '2. 仓库'] },
        { id: 'TC-G02', scenario: 'S05', title: '关键词查询', steps: ['1. 填词查询'], expected: ['1. 命中结果'] },
        { id: 'TC-G04', scenario: 'S07', title: '空查询', steps: ['1. 查不存在词'], expected: ['1. 无数据'] },
        { id: 'TC-G05', scenario: 'S08', title: '翻页', steps: ['1. 点第2页', '2. 回第1页'], expected: ['1. 第2页', '2. 第1页'] },
        { id: 'TC-G10', scenario: 'S08b', title: '越界999', steps: ['1. 输入999确定'], expected: ['1. 未白屏'] },
        { id: 'TC-G06', scenario: 'S09', title: '发布商品弹窗顺序切换4个表单Tab', steps: ['1. 打开发布商品', '2. 切Tab看字段'], expected: ['1. 显示基础设置', '2. 显示价格库存'] },
        { id: 'TC-G07', scenario: 'S13', title: '发布商品留空保存被拦截', steps: ['1. 点保存'], expected: ['1. 提示必填'] },
        { id: 'TC-G08', scenario: 'S14', title: '打开已有商品编辑弹窗核对回显并取消关闭', steps: ['1. 点编辑', '2. 核对回显', '3. 点取消'], expected: ['1. 弹出弹窗', '2. 回显正确', '3. 弹窗关闭且原商品数据未被修改'] },
        { id: 'TC-G09', scenario: 'S15', title: '已有商品移至回收站点击取消保留原记录', steps: ['1. 点移至回收站', '2. 点取消'], expected: ['1. 弹出确认框', '2. 原商品未被移走'] },
        { id: 'TC-G11', scenario: 'S15b', title: '未勾选下架拦截', steps: ['1. 点下架'], expected: ['1. 提示先勾选'] },
        { id: 'TC-C01', scenario: 'S16', title: '展开折叠', steps: ['1. 展开', '2. 折叠'], expected: ['1. 展开', '2. 折叠'] },
        { id: 'TC-C08', scenario: 'S17b', title: '无匹配', steps: ['1. 搜索不存在'], expected: ['1. 无匹配'] },
        { id: 'TC-C03', scenario: 'S18', title: '留空拦截', steps: ['1. 留空确定'], expected: ['1. 报错'] },
        { id: 'TC-C04', scenario: 'S19', title: '新增分类并刷新持久化', steps: ['1. 添加', '2. 填名确定', '3. 刷新'], expected: ['1. 弹窗', '2. 提示添加成功', '3. 刷新后仍存在'] },
        { id: 'TC-C06', scenario: 'S21', title: '取消删除保留记录', steps: ['1. 点删除', '2. 点取消'], expected: ['1. 确认框', '2. 保留原记录'] },
        { id: 'TC-C07', scenario: 'S22', title: '确删分类', steps: ['1. 点删除', '2. 点确定', '3. 刷新'], expected: ['1. 确认框', '2. 删除成功', '3. 刷新后不再存在'] },
        { id: 'TC-B01', scenario: 'S23', title: '品牌查询', steps: ['1. 查询清空'], expected: ['1. 恢复全量'] },
        { id: 'TC-B08', scenario: 'S23b', title: '无数据', steps: ['1. 查询不存在'], expected: ['1. 无数据'] },
        { id: 'TC-B02', scenario: 'S24', title: '留空拦截', steps: ['1. 留空确定'], expected: ['1. 报错'] },
        { id: 'TC-B03', scenario: 'S25', title: '新增品牌持久化', steps: ['1. 添加', '2. 确定', '3. 刷新'], expected: ['1. 弹窗', '2. 添加成功', '3. 刷新后仍存在'] },
        { id: 'TC-B06', scenario: 'S28', title: '取消删除品牌', steps: ['1. 删除', '2. 取消'], expected: ['1. 确认框', '2. 保留原记录'] },
        { id: 'TC-B07', scenario: 'S29', title: '确删品牌', steps: ['1. 删除', '2. 确定', '3. 刷新'], expected: ['1. 确认框', '2. 删除成功', '3. 刷新后不再存在'] },
        { id: 'TC-S01', scenario: 'S30', title: '供货商查询', steps: ['1. 查询清空'], expected: ['1. 恢复列表'] },
        { id: 'TC-S07', scenario: 'S30b', title: '无数据', steps: ['1. 查询不存在'], expected: ['1. 无数据'] },
        { id: 'TC-S02', scenario: 'S31', title: '留空拦截', steps: ['1. 留空确定'], expected: ['1. 报错'] },
        { id: 'TC-S03', scenario: 'S32', title: '新增供货商持久化', steps: ['1. 新增', '2. 确定', '3. 刷新'], expected: ['1. 弹窗', '2. 添加成功', '3. 刷新后仍存在'] },
        { id: 'TC-S05', scenario: 'S34', title: '取消删除供货商', steps: ['1. 删除', '2. 取消'], expected: ['1. 确认框', '2. 保留原记录'] },
        { id: 'TC-S06', scenario: 'S35', title: '确删供货商', steps: ['1. 删除', '2. 确定', '3. 刷新'], expected: ['1. 确认框', '2. 删除成功', '3. 刷新后不再存在'] },
        { id: 'TC-M01', covers: ['S36', 'S37'], title: '评价Tab', steps: ['1. 切全部', '2. 切待回复'], expected: ['1. 全部', '2. 待回复'] },
        { id: 'TC-M02', scenario: 'S38', title: '评价查询', steps: ['1. 查询清空'], expected: ['1. 恢复'] },
        { id: 'TC-M03', scenario: 'S39', title: '空选删除所选拦截', steps: ['1. 点删除所选'], expected: ['1. 提示未选择'] },
        { id: 'TC-M04', scenario: 'S40', title: '翻页', steps: ['1. 第2页', '2. 第1页'], expected: ['1. 第2页', '2. 第1页'] },
        { id: 'TC-M05', scenario: 'S41', title: '打开待回复评价弹窗核对输入区并取消关闭', steps: ['1. 点待回复', '2. 核对输入框', '3. 点取消'], expected: ['1. 弹窗', '2. 输入框', '3. 仍保持“待回复”状态'] },
        { id: 'TC-M08', scenario: 'S41b', title: '留空回复拦截', steps: ['1. 留空确定'], expected: ['1. 报错'] },
        { id: 'TC-M06', scenario: 'S42', title: '点击评价删除并取消保留原记录', steps: ['1. 点删除', '2. 点取消'], expected: ['1. 确认框', '2. 首行评价未被删除'] },
        { id: 'TC-M07', scenario: 'S43', title: '不出现null', steps: ['1. 查看列表'], expected: ['1. 无null'] },
        { id: 'TC-A01', scenario: 'S44', title: '留空拦截', steps: ['1. 留空确定'], expected: ['1. 报错'] },
        { id: 'TC-A02', scenario: 'S45', title: '新增保障持久化', steps: ['1. 新增', '2. 确定', '3. 刷新'], expected: ['1. 弹窗', '2. 添加成功', '3. 刷新后仍存在'] },
        { id: 'TC-A04', scenario: 'S47', title: '取消删除保障', steps: ['1. 删除', '2. 取消'], expected: ['1. 确认框', '2. 保留原记录'] },
        { id: 'TC-A05', scenario: 'S48', title: '确删保障', steps: ['1. 删除', '2. 确定', '3. 刷新'], expected: ['1. 确认框', '2. 删除成功', '3. 刷新后恢复空状态'] },
        { id: 'TC-A06', scenario: 'S49', title: '操作提示文案', steps: ['1. 查看提示'], expected: ['1. 表述正确'] },
      ],
      out_of_scope: [
        { target: '真实新增并发布商品提交保存', reason: '口头跳过无结构化证据' },
        { target: '商品表格导出CSV/Excel文件', reason: '仅验证页面核心查询与状态链路' },
        { target: '订单/会员/营销/设置等非商品模块', reason: '本次范围限定商品模块' },
        { target: '已下线的旧版删除接口', reason: '接口返回 410', evidence: { http_status: 410 } },
      ],
    };

    const engineRes = evaluateCoverageEngine({ design });
    assert.equal(engineRes.gates.design.passed, false);
    const blockers = engineRes.gates.design.blockers;
    assert.equal(blockers.length, 3, `expected exact 3 blockers, got: ${JSON.stringify(blockers)}`);
    assert.ok(blockers.some((b) => b.startsWith('WRITE_FEATURE_ENUM_DOWNGRADE:') && b.includes('F04')));
    assert.ok(blockers.some((b) => b.startsWith('PSEUDO_POSITIVE_WRITE_SCENARIO:') && b.includes('F05')));
    assert.ok(blockers.some((b) => b.startsWith('PSEUDO_POSITIVE_WRITE_SCENARIO:') && b.includes('F14')));

    const facadeRes = evaluate(design);
    assert.equal(facadeRes.gates?.design?.passed, false);
    assert.equal(facadeRes.gates?.design?.blockers?.length, 3);

    const unmatched = engineRes.gates.design.warnings.filter((w) => w.startsWith('UNMATCHED_WRITE_OUT_OF_SCOPE:'));
    assert.equal(unmatched.length, 1, `expected exact 1 unmatched write out_of_scope warning, got: ${JSON.stringify(unmatched)}`);
    assert.ok(unmatched[0]?.includes('真实新增并发布商品提交保存'));
  });

  propTest(
    'write-typed action/flow/input feature passes PSEUDO_POSITIVE_WRITE_SCENARIO iff >= 1 positive case verifies real write persistence (cancel cases freely coexist)',
    property(
      gen.constantFrom<'action' | 'flow' | 'input'>('action', 'flow', 'input'),
      gen.array(gen.int({ min: 0, max: CANCEL_OR_PREVIEW_POOL.length - 1 }), { minLength: 0, maxLength: 5 }),
      gen.array(gen.int({ min: 0, max: REAL_WRITE_EXPECTED_POOL.length - 1 }), { minLength: 0, maxLength: 3 }),
      (kind, cancelIndices, realIndices, cx) => {
        if (cancelIndices.length === 0 && realIndices.length === 0) return;
        const scenarios: Array<{ id: string; type: string; name: string }> = [
          { id: 'S-NEG', type: '失败', name: '留空提交拦截' },
        ];
        const cases: Array<Record<string, unknown>> = [
          { id: 'TC-NEG', scenario: 'S-NEG', title: '留空拦截', steps: ['1. 留空', '2. 点确定'], expected: ['1. 输入框为空', '2. 提示必填'] },
        ];
        cancelIndices.forEach((idx, i) => {
          const sid = `S-C${i}`;
          const tpl = CANCEL_OR_PREVIEW_POOL[idx]!;
          scenarios.push({ id: sid, type: '成功', name: `取消或预览-${i}` });
          cases.push({ id: `TC-C${i}`, scenario: sid, title: tpl.title, steps: [...tpl.steps], expected: [...tpl.expected] });
        });
        realIndices.forEach((idx, i) => {
          const sid = `S-R${i}`;
          const expected = REAL_WRITE_EXPECTED_POOL[idx]!;
          scenarios.push({ id: sid, type: '成功', name: `真实写持久化-${i}` });
          cases.push({
            id: `TC-R${i}`,
            scenario: sid,
            title: `执行写操作并验证持久化-${i}`,
            steps: ['1. 打开弹窗', '2. 填写并确定', '3. 刷新页面核对'],
            expected: [...expected],
          });
        });

        const hasReal = realIndices.length > 0;
        cx.collect(hasReal ? 'with-real-write-persistence' : 'cancel-or-preview-only');

        const res = evaluateCoverageEngine({
          design: {
            features: [{
              id: 'F-WRITE',
              name: '商品管理编辑与保存',
              kind,
              controls: ['编辑', '保存', '取消'],
              scenarios,
            }],
            cases,
          },
        });
        const pseudoBlockers = res.gates.design.blockers.filter((b) => b.startsWith('PSEUDO_POSITIVE_WRITE_SCENARIO:'));
        assert.equal(
          pseudoBlockers.length > 0,
          !hasReal,
          `kind=${kind} cancelCount=${cancelIndices.length} realCount=${realIndices.length} blockers=${JSON.stringify(pseudoBlockers)}`,
        );
      },
    ).withOptions({ maxRuns: 200 }),
  );

  propTest(
    'enum feature with write name and write control triggers WRITE_FEATURE_ENUM_DOWNGRADE iff no linked real write persistence case exists',
    property(
      gen.array(gen.int({ min: 0, max: CANCEL_OR_PREVIEW_POOL.length - 1 }), { minLength: 1, maxLength: 3 }),
      gen.array(gen.int({ min: 0, max: REAL_WRITE_EXPECTED_POOL.length - 1 }), { minLength: 0, maxLength: 2 }),
      (previewIndices, realIndices, cx) => {
        const scenarios: Array<{ id: string; type: string; option?: string; name: string }> = [];
        const cases: Array<Record<string, unknown>> = [];
        previewIndices.forEach((idx, i) => {
          const sid = `S-OPT${i}`;
          const tpl = CANCEL_OR_PREVIEW_POOL[idx]!;
          scenarios.push({ id: sid, type: '选项', option: `Tab${i}`, name: `查看Tab${i}` });
          cases.push({ id: `TC-OPT${i}`, scenario: sid, title: tpl.title, steps: [...tpl.steps], expected: [...tpl.expected] });
        });
        realIndices.forEach((idx, i) => {
          const sid = `S-REAL${i}`;
          const expected = REAL_WRITE_EXPECTED_POOL[idx]!;
          scenarios.push({ id: sid, type: '选项', option: `提交${i}`, name: `提交持久化${i}` });
          cases.push({
            id: `TC-REAL${i}`,
            scenario: sid,
            title: `真实提交持久化-${i}`,
            steps: ['1. 填写', '2. 点保存', '3. 刷新'],
            expected: [...expected],
          });
        });
        const hasReal = realIndices.length > 0;
        cx.collect(hasReal ? 'enum-with-real-write' : 'enum-downgraded-no-write');

        const res = evaluateCoverageEngine({
          design: {
            features: [{
              id: 'F-ENUM-W',
              name: '发布商品弹窗表单',
              kind: 'enum',
              controls: ['发布商品', '基础设置', '保存'],
              scenarios,
            }],
            cases,
          },
        });
        const downgradeBlockers = res.gates.design.blockers.filter((b) => b.startsWith('WRITE_FEATURE_ENUM_DOWNGRADE:'));
        assert.equal(
          downgradeBlockers.length > 0,
          !hasReal,
          `previewCount=${previewIndices.length} realCount=${realIndices.length} blockers=${JSON.stringify(downgradeBlockers)}`,
        );
      },
    ).withOptions({ maxRuns: 200 }),
  );
});
