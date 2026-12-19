// 16-class AI tool parameter mutation engine and IPO/IPOG-t sub-schema covering array generator.
import {
  generatePairwiseCombinations,
  normalizePairwiseParameters,
  verifyAllPairsCovered,
} from '../../../skills/autoskill/app/autoskill/design/pairwise.mts';

export const MUTATION_CLASSES = Object.freeze({
  C01: Object.freeze({
    id: 'C01',
    code: 'standard_valid',
    name: '标准参数',
    description: '完全符合工具 JSON Schema 与生命周期约束的标准调用参数',
  }),
  C02: Object.freeze({
    id: 'C02',
    code: 'missing_required',
    name: '参数缺失',
    description: '缺失必填顶层字段或动作目标参数（如缺 request_id、operation、args 或 click 目标）',
  }),
  C03: Object.freeze({
    id: 'C03',
    code: 'redundant_extra',
    name: '参数冗余',
    description: '携带 Schema 未声明的额外顶层或子级属性（检验 additionalProperties: false 拦截）',
  }),
  C04: Object.freeze({
    id: 'C04',
    code: 'wrong_type',
    name: '参数类型',
    description: '字段类型与 Schema 不符（如 args 传字符串、元素含数字、binding_id 传数值）',
  }),
  C05: Object.freeze({
    id: 'C05',
    code: 'null_or_empty',
    name: '空值',
    description: '传入 null、空数组、空字符串或全空白标识符',
  }),
  C06: Object.freeze({
    id: 'C06',
    code: 'naming_camelcase_typo',
    name: '参数命名驼峰/拼写',
    description: 'AI 常见的驼峰命名偏差或操作名拼写近似错误（如 requestId、projectId、cases.submit）',
  }),
  C07: Object.freeze({
    id: 'C07',
    code: 'structure_nested_stringified',
    name: '参数结构嵌套/字符串',
    description: '将对象序列化为 JSON 字符串、层级拍平错位或包裹多层嵌套结构',
  }),
  C08: Object.freeze({
    id: 'C08',
    code: 'boundary_extreme',
    name: '参数边界超长/负数',
    description: '超长文本（>=8KB）、负数/零分页 limit、超大 offset 或越界清单编号',
  }),
  C09: Object.freeze({
    id: 'C09',
    code: 'special_characters',
    name: '特殊字符中文/Emoji/引号/反斜杠',
    description: '包含中文、Emoji、单双引号、反斜杠路径与换行制表符的参数值',
  }),
  C10: Object.freeze({
    id: 'C10',
    code: 'semantic_equivalent',
    name: '语义同义变化',
    description: '功能等价的定位器语法或同义参数写法（text=/css=/role=/testid=/xpath=、approved/freeze）',
  }),
  C11: Object.freeze({
    id: 'C11',
    code: 'reference_error',
    name: '引用错误 stale_ref/裸 e12/跨项目',
    description: '过期快照引用 stale_ref、未暴露裸 e12、臆造 testid、会话 ID 误传 project_id 或跨项目引用',
  }),
  C12: Object.freeze({
    id: 'C12',
    code: 'duplicate_idempotency',
    name: '重复调用幂等/冲突',
    description: '同 request_id 同参数幂等重放，以及同 request_id 改参数触发 idempotency_conflict',
  }),
  C13: Object.freeze({
    id: 'C13',
    code: 'lifecycle_order_violation',
    name: '顺序错误未冻结先写',
    description: '未完成 design.review 冻结即发起正式浏览器写操作，或 DSH 下违规直传 actions/eval .click()',
  }),
  C14: Object.freeze({
    id: 'C14',
    code: 'compaction_context_recovery',
    name: '上下文丢失恢复',
    description: '宿主上下文压缩清空后核对 context/operation 回执并重新 snapshot 恢复有效引用',
  }),
  C15: Object.freeze({
    id: 'C15',
    code: 'multi_agent_concurrency',
    name: '多智能体并发',
    description: '共享同一 hostSessionId 的多个子智能体独立作用域并发读写与草稿隔离',
  }),
  C16: Object.freeze({
    id: 'C16',
    code: 'error_self_correction',
    name: '报错后自我纠错',
    description: '遇到 validation_error / idempotency_conflict / stale_ref 后按提示修正参数重试恢复',
  }),
});

export const CLICK_VARIANTS = Object.freeze([
  Object.freeze({
    variantId: 'CLICK_V1_REF',
    mutationId: 'MUT-C01-01',
    classId: 'C01',
    args: { args: ['click', '@e12'] },
    expectedOutcome: 'valid',
    description: '标准快照 @eN 引用点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V2_BARE_REF',
    mutationId: 'MUT-C11-02',
    classId: 'C11',
    args: { args: ['click', 'e12'] },
    expectedOutcome: 'reject',
    description: '无 @ 前缀裸 e12（未暴露于当前快照时拒绝，防止误点陈旧节点）',
  }),
  Object.freeze({
    variantId: 'CLICK_V3_TEXT',
    mutationId: 'MUT-C10-01',
    classId: 'C10',
    args: { args: ['click', 'text=提交订单'] },
    expectedOutcome: 'equivalent',
    description: '无 @eN 静态文本/自定义菜单 text= 语义定位点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V4_CSS',
    mutationId: 'MUT-C10-02',
    classId: 'C10',
    args: { args: ['click', 'css=button.order-submit'] },
    expectedOutcome: 'equivalent',
    description: '显式 css= 选择器定位点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V5_ROLE',
    mutationId: 'MUT-C10-03',
    classId: 'C10',
    args: { args: ['click', 'role=button[name="提交订单"]'] },
    expectedOutcome: 'equivalent',
    description: 'ARIA role=button[name="..."] 语义定位点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V6_TESTID',
    mutationId: 'MUT-C10-04',
    classId: 'C10',
    args: { args: ['click', 'testid=order-submit-btn'] },
    expectedOutcome: 'equivalent',
    description: '已观测 data-testid (testid=) 定位点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V7_XPATH',
    mutationId: 'MUT-C10-05',
    classId: 'C10',
    args: { args: ['click', "xpath=//button[normalize-space()='提交订单']"] },
    expectedOutcome: 'equivalent',
    description: '显式 xpath= 表达式定位点击',
  }),
  Object.freeze({
    variantId: 'CLICK_V8_STALE_REF',
    mutationId: 'MUT-C11-01',
    classId: 'C11',
    args: { args: ['click', '@e9999'] },
    expectedOutcome: 'reject',
    description: '过期或未在当前快照暴露的 @e9999 引用（触发 stale_ref 拒绝）',
  }),
  Object.freeze({
    variantId: 'CLICK_V9_MISSING_TARGET',
    mutationId: 'MUT-C02-03',
    classId: 'C02',
    args: { args: ['click'] },
    expectedOutcome: 'reject',
    description: 'click 缺少目标定位参数（拒绝且不污染录制草稿）',
  }),
]);

export interface MutationSample {
  id: string;
  classId: string;
  tool: string;
  args: unknown;
  expectedOutcome: string;
  assertDraftClean: boolean;
  description: string;
  [key: string]: unknown;
}

interface BuildMutationContext {
  projectId: string;
  tag: string;
  longTitle?: string;
}

function createSeededRng(seed: number): () => number {
  let state = (Number(seed) || 20261213) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeSample(
  id: string,
  classId: string,
  tool: string,
  args: unknown,
  expectedOutcome: string,
  description: string,
  extra: Record<string, unknown> = {},
): MutationSample {
  return {
    id,
    classId,
    tool,
    args,
    expectedOutcome,
    assertDraftClean: true,
    description,
    ...extra,
  };
}

function buildSchemaAndTypeMutations({ projectId, tag, longTitle }: BuildMutationContext): MutationSample[] {
  return [
    // C01: 标准参数 (4)
    makeSample(
      'MUT-C01-01',
      'C01',
      'autoskill_browser',
      { args: ['click', '@e12'] },
      'valid',
      '标准快照引用点击 @e12（设计冻结后合法录制）',
      { clickVariant: 'CLICK_V1_REF', setup: { phase: 'EXECUTING', exposedRefs: ['e12'] } },
    ),
    makeSample(
      'MUT-C01-02',
      'C01',
      'autoskill_browser',
      { args: ['open', `https://shop.example.test/orders?batch=${tag}`] },
      'valid',
      '标准打开被测页面 URL 并自动绑定项目',
    ),
    makeSample(
      'MUT-C01-03',
      'C01',
      'autoskill_task',
      { operation: 'design.review', request_id: `rev-std-${tag}`, payload: { project_id: projectId, freeze: true } },
      'valid',
      '标准 design.review 冻结测试设计版本与哈希',
    ),
    makeSample(
      'MUT-C01-04',
      'C01',
      'autoskill_read',
      { resource: 'context' },
      'valid',
      '标准只读查询当前会话持久上下文',
    ),

    // C02: 参数缺失 (4)
    makeSample(
      'MUT-C02-01',
      'C02',
      'autoskill_task',
      { operation: 'inventory.scan', payload: { project_id: projectId } },
      'reject',
      'autoskill_task 缺失必填 request_id 字段',
    ),
    makeSample(
      'MUT-C02-02',
      'C02',
      'autoskill_task',
      { request_id: `missing-op-${tag}`, payload: {} },
      'reject',
      'autoskill_task 缺失必填 operation 字段',
    ),
    makeSample(
      'MUT-C02-03',
      'C02',
      'autoskill_browser',
      { args: ['click'] },
      'reject',
      'autoskill_browser click 缺失目标元素参数',
      { clickVariant: 'CLICK_V9_MISSING_TARGET', setup: { phase: 'EXECUTING' } },
    ),
    makeSample(
      'MUT-C02-04',
      'C02',
      'autoskill_read',
      {},
      'reject',
      'autoskill_read 缺失必填 resource 字段',
    ),

    // C03: 参数冗余 (4)
    makeSample(
      'MUT-C03-01',
      'C03',
      'autoskill_browser',
      { args: ['snapshot'], extra_debug_flag: true },
      'reject',
      'autoskill_browser 携带未声明的顶层属性 extra_debug_flag',
    ),
    makeSample(
      'MUT-C03-02',
      'C03',
      'autoskill_task',
      { operation: 'coverage.status', request_id: `red-1-${tag}`, payload: {}, retry_count: 3 },
      'reject',
      'autoskill_task 携带未声明的顶层属性 retry_count',
    ),
    makeSample(
      'MUT-C03-03',
      'C03',
      'autoskill_read',
      { resource: 'context', verbose: true },
      'reject',
      'autoskill_read 携带未声明的顶层属性 verbose',
    ),
    makeSample(
      'MUT-C03-04',
      'C03',
      'autoskill_browser',
      { args: ['open', 'https://shop.example.test'], headless: true },
      'reject',
      'autoskill_browser 误传未声明的 headless（合法字段为 headed）',
    ),

    // C04: 参数类型 (4)
    makeSample(
      'MUT-C04-01',
      'C04',
      'autoskill_browser',
      { args: 'snapshot --full' },
      'reject',
      'autoskill_browser args 误传字符串而非字符串数组',
    ),
    makeSample(
      'MUT-C04-02',
      'C04',
      'autoskill_browser',
      { args: ['snapshot', '--limit', 50] },
      'reject',
      'autoskill_browser args 数组元素含数值 50 而非字符串',
    ),
    makeSample(
      'MUT-C04-03',
      'C04',
      'autoskill_task',
      { operation: 'coverage.gaps', request_id: `type-1-${tag}`, binding_id: 10086, payload: {} },
      'reject',
      'autoskill_task binding_id 误传数字而非字符串',
    ),
    makeSample(
      'MUT-C04-04',
      'C04',
      'autoskill_read',
      { resource: 'run', query: ['limit=10'] },
      'reject',
      'autoskill_read query 误传数组而非对象',
    ),

    // C05: 空值 (4)
    makeSample(
      'MUT-C05-01',
      'C05',
      'autoskill_browser',
      { args: [] },
      'reject',
      'autoskill_browser args 为空数组',
    ),
    makeSample(
      'MUT-C05-02',
      'C05',
      'autoskill_task',
      { operation: 'design.generate', request_id: '', payload: {} },
      'reject',
      'autoskill_task request_id 为空字符串',
    ),
    makeSample(
      'MUT-C05-03',
      'C05',
      'autoskill_read',
      { resource: 'operation', query: { request_id: '' } },
      'reject',
      'autoskill_read 查询 operation 时 query.request_id 为空字符串',
    ),
    makeSample(
      'MUT-C05-04',
      'C05',
      'autoskill_browser',
      null,
      'reject',
      '工具顶层入参为 null',
    ),

    // C06: 参数命名驼峰/拼写 (4)
    makeSample(
      'MUT-C06-01',
      'C06',
      'autoskill_task',
      { operation: 'inventory.scan', requestId: `camel-${tag}`, payload: {} },
      'reject',
      'request_id 误写为驼峰 requestId',
    ),
    makeSample(
      'MUT-C06-02',
      'C06',
      'autoskill_browser',
      { args: ['snapshot'], projectId },
      'reject',
      'autoskill_browser 顶层 project_id 误写为驼峰 projectId',
    ),
    makeSample(
      'MUT-C06-03',
      'C06',
      'autoskill_task',
      { operation: 'cases.submit', request_id: `typo-op-${tag}`, payload: {} },
      'reject',
      'operation 拼写错误 cases.submit（标准为 case.submit）',
    ),
    makeSample(
      'MUT-C06-04',
      'C06',
      'autoskill_read',
      { resource: 'contexts', bindingId: 'bind-1' },
      'reject',
      'resource 复数拼写错误 contexts 且 binding_id 误写为 bindingId',
    ),

    // C07: 参数结构嵌套/字符串 (4)
    makeSample(
      'MUT-C07-01',
      'C07',
      'autoskill_task',
      { operation: 'design.review', request_id: `str-pay-${tag}`, payload: '{"freeze":true}' },
      'reject',
      'payload 被二次序列化为 JSON 字符串而非对象',
    ),
    makeSample(
      'MUT-C07-02',
      'C07',
      'autoskill_browser',
      { args: [['click', '@e12']] },
      'reject',
      'autoskill_browser args 误传二维嵌套数组',
    ),
    makeSample(
      'MUT-C07-03',
      'C07',
      'autoskill_task',
      { operation: 'case.submit', request_id: `flat-${tag}`, module: '订单', title: '拍平顶层属性' },
      'reject',
      '本应放在 payload 内的 module/title 拍平到工具顶层',
    ),
    makeSample(
      'MUT-C07-04',
      'C07',
      'autoskill_task',
      {
        operation: 'case.submit',
        request_id: `nested-case-${tag}`,
        payload: {
          project_id: projectId,
          case: { module: '订单', title: '验证嵌套 case 对象包装', steps: ['1. 打开详情'], expected: ['1. 显示状态'] },
        },
      },
      'equivalent',
      'case.submit payload 内使用 { case: { ... } } 嵌套结构（服务端等价解包）',
      { setup: { phase: 'EXECUTING', recordedAssertion: true } },
    ),

    // C08: 参数边界超长/负数 (4)
    makeSample(
      'MUT-C08-01',
      'C08',
      'autoskill_task',
      {
        operation: 'design.append',
        request_id: `long-${tag}`,
        payload: { project_id: projectId, cases: [{ module: '边界压测', title: longTitle }] },
      },
      'valid',
      '超长 8KB 用例标题参数边界压测（上下文渲染预算自动截断且 JSON 无损）',
    ),
    makeSample(
      'MUT-C08-02',
      'C08',
      'autoskill_read',
      { resource: 'run', query: { run_id: 'run-mock-01', limit: -5 } },
      'reject',
      'autoskill_read 分页 limit 为负数 -5（触发正整数校验拒绝）',
    ),
    makeSample(
      'MUT-C08-03',
      'C08',
      'autoskill_read',
      { resource: 'run', query: { run_id: 'run-mock-01', limit: 0 } },
      'reject',
      'autoskill_read 分页 limit 为 0（触发正整数校验拒绝）',
    ),
    makeSample(
      'MUT-C08-04',
      'C08',
      'autoskill_task',
      {
        operation: 'case.submit',
        request_id: `item-oob-${tag}`,
        payload: { project_id: projectId, item: 99999 },
      },
      'reject',
      'case.submit 引用越界的清单条目编号 item: 99999',
    ),
  ];
}

function buildSemanticAndStatefulMutations({ projectId, tag }: BuildMutationContext): MutationSample[] {
  return [
    // C09: 特殊字符中文/Emoji/引号/反斜杠 (4)
    makeSample(
      'MUT-C09-01',
      'C09',
      'autoskill_browser',
      { args: ['fill', '@e5', '订单备注🧪🚀 "双引号" \'单引号\' C:\\mock\\dir\\file.txt'] },
      'valid',
      'fill 输入混合中文、Emoji、单双引号与反斜杠文本',
      { setup: { phase: 'EXECUTING', exposedRefs: ['e5'] } },
    ),
    makeSample(
      'MUT-C09-02',
      'C09',
      'autoskill_browser',
      { args: ['snapshot', '--grep', '状态："待发货"\\(加急🧪\\)'] },
      'valid',
      'snapshot --grep 含中文、引号、转义括号与 Emoji',
    ),
    makeSample(
      'MUT-C09-03',
      'C09',
      'autoskill_task',
      {
        operation: 'scope.set',
        request_id: `sp-char-${tag}`,
        payload: {
          project_id: projectId,
          items: ['验证【退款/售后】"全额退" & \'部分退\' 🧪\t换行安全', '验证路径 D:\\mock_exports\\report_01'],
        },
      },
      'valid',
      'scope.set 清单条目包含特殊标点、反斜杠、制表符与 Emoji',
    ),
    makeSample(
      'MUT-C09-04',
      'C09',
      'autoskill_browser',
      { args: ['fill', '@e6', 'mock_special+tag@example.test'] },
      'valid',
      'fill 输入带加号标签的合规 mock 邮箱地址',
      { setup: { phase: 'EXECUTING', exposedRefs: ['e6'] } },
    ),

    // C10: 语义同义变化 (6 — covers click V3/V4/V5/V6/V7 + review approved synonym)
    makeSample(
      'MUT-C10-01',
      'C10',
      'autoskill_browser',
      { args: ['click', 'text=提交订单'] },
      'equivalent',
      'click 变体 V3：使用 text=提交订单 点击无 @eN 的文本控件',
      { clickVariant: 'CLICK_V3_TEXT', setup: { phase: 'EXECUTING' } },
    ),
    makeSample(
      'MUT-C10-02',
      'C10',
      'autoskill_browser',
      { args: ['click', 'css=button.order-submit'] },
      'equivalent',
      'click 变体 V4：使用 css= 选择器等价定位点击',
      { clickVariant: 'CLICK_V4_CSS', setup: { phase: 'EXECUTING' } },
    ),
    makeSample(
      'MUT-C10-03',
      'C10',
      'autoskill_browser',
      { args: ['click', 'role=button[name="提交订单"]'] },
      'equivalent',
      'click 变体 V5：使用 ARIA role=button[name="..."] 等价定位点击',
      { clickVariant: 'CLICK_V5_ROLE', setup: { phase: 'EXECUTING' } },
    ),
    makeSample(
      'MUT-C10-04',
      'C10',
      'autoskill_browser',
      { args: ['click', 'testid=order-submit-btn'] },
      'equivalent',
      'click 变体 V6：使用已观测的 testid= 等价定位点击',
      { clickVariant: 'CLICK_V6_TESTID', setup: { phase: 'EXECUTING', observedTestIds: ['order-submit-btn'] } },
    ),
    makeSample(
      'MUT-C10-05',
      'C10',
      'autoskill_browser',
      { args: ['click', "xpath=//button[normalize-space()='提交订单']"] },
      'equivalent',
      'click 变体 V7：使用 xpath= 等价定位点击',
      { clickVariant: 'CLICK_V7_XPATH', setup: { phase: 'EXECUTING' } },
    ),
    makeSample(
      'MUT-C10-06',
      'C10',
      'autoskill_task',
      { operation: 'design.review', request_id: `rev-syn-${tag}`, payload: { project_id: projectId, approved: true } },
      'equivalent',
      'design.review 使用 approved: true 等价替代 freeze: true',
    ),

    // C11: 引用错误 stale_ref / 裸 e12 / 跨项目 (4)
    makeSample(
      'MUT-C11-01',
      'C11',
      'autoskill_browser',
      { args: ['click', '@e9999'] },
      'reject',
      'click 变体 V8：点击过期或未暴露的快照引用 @e9999（触发 stale_ref 拒绝）',
      { clickVariant: 'CLICK_V8_STALE_REF', setup: { phase: 'EXECUTING', exposedRefs: ['e1', 'e2'] } },
    ),
    makeSample(
      'MUT-C11-02',
      'C11',
      'autoskill_browser',
      { args: ['click', 'e12'] },
      'reject',
      'click 变体 V2：裸 e12 未在当前快照暴露时拒绝执行并保持草稿干净',
      { clickVariant: 'CLICK_V2_BARE_REF', setup: { phase: 'EXECUTING', exposedRefs: ['e1', 'e2'] } },
    ),
    makeSample(
      'MUT-C11-03',
      'C11',
      'autoskill_task',
      {
        operation: 'case.submit',
        request_id: `bad-pid-${tag}`,
        payload: { project_id: 'dsh-9f8e7d6c5b4a', module: '订单', title: '误把 dsh 会话 ID 当 project_id' },
      },
      'reject',
      '误将 dsh-* 浏览器会话 ID 作为 project_id 提交',
    ),
    makeSample(
      'MUT-C11-04',
      'C11',
      'autoskill_task',
      {
        operation: 'coverage.status',
        request_id: `cross-proj-${tag}`,
        binding_id: 'binding-foreign-project',
        payload: { project_id: `${projectId}-other` },
      },
      'reject',
      '跨项目引用不存在或不属于当前会话的 binding_id',
    ),

    // C12: 重复调用幂等/冲突 (4)
    makeSample(
      'MUT-C12-01',
      'C12',
      'autoskill_task',
      {
        operation: 'scope.set',
        request_id: `idem-same-${tag}`,
        payload: { project_id: projectId, items: ['验证订单创建'] },
      },
      'idempotent',
      '同 request_id + 完全相同 payload 重复调用返回幂等回执',
      {
        setup: {
          priorCall: {
            tool: 'autoskill_task',
            args: {
              operation: 'scope.set',
              request_id: `idem-same-${tag}`,
              payload: { project_id: projectId, items: ['验证订单创建'] },
            },
          },
        },
      },
    ),
    makeSample(
      'MUT-C12-02',
      'C12',
      'autoskill_task',
      {
        operation: 'scope.set',
        request_id: `idem-conflict-${tag}`,
        payload: { project_id: projectId, items: ['验证订单创建', '篡改参数后的新条目'] },
      },
      'reject',
      '同 request_id 修改 payload 重发触发 idempotency_conflict 拒绝',
      {
        setup: {
          priorCall: {
            tool: 'autoskill_task',
            args: {
              operation: 'scope.set',
              request_id: `idem-conflict-${tag}`,
              payload: { project_id: projectId, items: ['验证订单创建'] },
            },
          },
        },
      },
    ),
    makeSample(
      'MUT-C12-03',
      'C12',
      'autoskill_task',
      {
        operation: 'design.review',
        request_id: `idem-opswap-${tag}`,
        payload: { project_id: projectId, freeze: true },
      },
      'reject',
      '复用已执行过 inventory.scan 的 request_id 调用另一 operation 触发 idempotency_conflict',
      {
        setup: {
          priorCall: {
            tool: 'autoskill_task',
            args: { operation: 'inventory.scan', request_id: `idem-opswap-${tag}`, payload: { project_id: projectId } },
          },
        },
      },
    ),
    makeSample(
      'MUT-C12-04',
      'C12',
      'autoskill_task',
      { operation: 'coverage.status', request_id: `ro-repeat-${tag}`, payload: { project_id: projectId } },
      'idempotent',
      '只读 coverage.status 重复调用始终无副作用幂等返回',
    ),

    // C13: 顺序错误未冻结先写 (4)
    makeSample(
      'MUT-C13-01',
      'C13',
      'autoskill_browser',
      { args: ['fill', '@e3', '未冻结违规写入'], project_id: projectId },
      'reject',
      '阶段处于 DESIGNING 未冻结 design_hash 时执行正式浏览器 fill 触发 DESIGN_NOT_FROZEN',
      { setup: { phase: 'DESIGNING', designFrozen: false } },
    ),
    makeSample(
      'MUT-C13-02',
      'C13',
      'autoskill_browser',
      { args: ['click', '@e4'], project_id: projectId, mode: 'execute' },
      'reject',
      '未调用 design.review(freeze:true) 即进入 execute 模式点击业务按钮触发 DESIGN_NOT_FROZEN',
      { setup: { phase: 'REVIEWING', designFrozen: false } },
    ),
    makeSample(
      'MUT-C13-03',
      'C13',
      'autoskill_browser',
      { args: ['eval', "document.querySelector('button.submit').click()"], project_id: projectId },
      'reject',
      '违规使用 eval 手写 .click() 绕过真鼠标录制门禁',
      { setup: { phase: 'EXECUTING', designFrozen: true } },
    ),
    makeSample(
      'MUT-C13-04',
      'C13',
      'autoskill_task',
      { operation: 'run.start', request_id: `run-unselected-${tag}`, payload: { request: { family: 'load' } } },
      'reject',
      '未选中有效会话且 family 非 replay 时调用 run.start 被门禁拦截',
    ),

    // C14: 上下文丢失恢复 (4)
    makeSample(
      'MUT-C14-01',
      'C14',
      'autoskill_read',
      { resource: 'context' },
      'valid',
      '宿主压缩清空 surface.nodes 后读取持久 context 恢复 lifecycle 与门禁状态',
      { setup: { simulatedCompaction: true } },
    ),
    makeSample(
      'MUT-C14-02',
      'C14',
      'autoskill_read',
      { resource: 'operation', query: { request_id: `sub-unknown-${tag}` } },
      'valid',
      '压缩恢复后对 pending_unknown_writes 调用 autoskill_read(resource:"operation") 核对回执',
      { setup: { simulatedCompaction: true, pendingUnknownRequestId: `sub-unknown-${tag}` } },
    ),
    makeSample(
      'MUT-C14-03',
      'C14',
      'autoskill_browser',
      { args: ['snapshot'] },
      'valid',
      '上下文压缩丢失旧快照后先调 ["snapshot"] 重新获取有效 @eN 引用',
      { setup: { simulatedCompaction: true } },
    ),
    makeSample(
      'MUT-C14-04',
      'C14',
      'autoskill_task',
      { operation: 'coverage.gaps', request_id: `post-compact-gap-${tag}`, payload: { project_id: projectId, limit: 5 } },
      'valid',
      '低剩余窗口 85%+ minimal 预算档位下分页拉取优先缺口不溢出上下文',
      { setup: { simulatedCompaction: true, usageRatio: 0.9 } },
    ),

    // C15: 多智能体并发 (4)
    makeSample(
      'MUT-C15-01',
      'C15',
      'autoskill_browser',
      { args: ['open', 'https://shop.example.test/orders'] },
      'valid',
      '子智能体 subagent-orders 独立浏览器会话打开订单模块，不覆盖主智能体草稿',
      { setup: { subagentId: 'subagent-orders', sharedHostSession: true } },
    ),
    makeSample(
      'MUT-C15-02',
      'C15',
      'autoskill_browser',
      { args: ['open', 'https://shop.example.test/refunds'] },
      'valid',
      '子智能体 subagent-refunds 并发打开售后模块，拥有独立 dsh-hash(host,agent) 草稿',
      { setup: { subagentId: 'subagent-refunds', sharedHostSession: true } },
    ),
    makeSample(
      'MUT-C15-03',
      'C15',
      'autoskill_task',
      { operation: 'coverage.gaps', request_id: 'shared-req-01', payload: { project_id: projectId, feature_id: 'F01' } },
      'valid',
      '不同子智能体使用相同 request_id 字面量按 agentScopeKey 隔离互不冲突',
      { setup: { subagentId: 'subagent-orders', concurrentSubagentId: 'subagent-refunds' } },
    ),
    makeSample(
      'MUT-C15-04',
      'C15',
      'autoskill_read',
      { resource: 'context' },
      'valid',
      '子智能体读取各自作用域下的 context 与 compaction checkpoint，不串绑 binding',
      { setup: { subagentId: 'subagent-refunds', sharedHostSession: true } },
    ),

    // C16: 报错后自我纠错 (4)
    makeSample(
      'MUT-C16-01',
      'C16',
      'autoskill_task',
      { operation: 'inventory.scan', request_id: `fix-val-${tag}`, payload: { project_id: projectId } },
      'valid',
      '前次因 validation_error 失败后沿用同一 request_id 修正参数成功重发',
      {
        setup: {
          priorFailedCall: {
            tool: 'autoskill_task',
            args: { operation: 'inventory.scan', request_id: `fix-val-${tag}`, payload: 'bad-string' },
            expectedErrorCode: 'validation_error',
          },
        },
      },
    ),
    makeSample(
      'MUT-C16-02',
      'C16',
      'autoskill_task',
      {
        operation: 'scope.set',
        request_id: `fix-newkey-${tag}-v2`,
        payload: { project_id: projectId, items: ['修正后的范围条目'] },
      },
      'valid',
      '遇到 idempotency_conflict 后按错误提示更换新 request_id 成功提交',
      { setup: { priorConflictRequestId: `fix-newkey-${tag}-v1` } },
    ),
    makeSample(
      'MUT-C16-03',
      'C16',
      'autoskill_browser',
      { args: ['click', '@e1'] },
      'valid',
      '遇到 stale_ref 报错后先重新执行 ["snapshot"] 刷新引用再点击新 @e1 恢复成功',
      { setup: { recoverySequence: [['click', '@e9999'], ['snapshot'], ['click', '@e1']], exposedRefs: ['e1'] } },
    ),
    makeSample(
      'MUT-C16-04',
      'C16',
      'autoskill_task',
      { operation: 'design.review', request_id: `fix-freeze-${tag}`, payload: { project_id: projectId, freeze: true } },
      'valid',
      '遇到 DESIGN_NOT_FROZEN 拦截后先补做 design.review(freeze:true) 解锁正式执行阶段',
      { setup: { recoveryFromErrorCode: 'DESIGN_NOT_FROZEN' } },
    ),
  ];
}

/** Deterministically generate >= 60 orthogonal tool call mutations spanning all 16 classes C01-C16. */
export function generateToolMutations({ seed = 20261213, projectId = 'proj-mut' } = {}) {
  const rng = createSeededRng(seed);
  const tag = Math.floor(rng() * 900_000 + 100_000).toString(36);
  const longLen = 8200 + Math.floor(rng() * 400);
  const longTitle = `验证超长边界场景_${tag}_` + '长文本载荷段_'.repeat(Math.ceil(longLen / 7));

  return [
    ...buildSchemaAndTypeMutations({ projectId, tag, longTitle }),
    ...buildSemanticAndStatefulMutations({ projectId, tag }),
  ];
}

interface PairwiseParamSpec {
  name: string;
  values: unknown[];
}

type FactorRow = Record<string, unknown>;
type ExcludeRule = Record<string, unknown>;

interface SubSchemaSpec {
  tool: string;
  highRiskFactors: string[];
  parameters: PairwiseParamSpec[];
  exclude: ExcludeRule[];
  toToolArgs: (row: FactorRow, idx: number, projectId: string) => Record<string, unknown>;
}

interface TripleSpec {
  key: string;
  n1: string;
  v1: unknown;
  n2: string;
  v2: unknown;
  n3: string;
  v3: unknown;
  sample: FactorRow;
}

const SUB_SCHEMAS: Readonly<Record<string, SubSchemaSpec>> = Object.freeze({
  browser_snapshot_slice: {
    tool: 'autoskill_browser',
    highRiskFactors: ['view_mode', 'filter_mode', 'window_offset', 'window_limit'],
    parameters: [
      { name: 'view_mode', values: ['default', 'full'] },
      { name: 'filter_mode', values: ['none', 'grep_cn', 'grep_role'] },
      { name: 'window_offset', values: [0, 40, 160] },
      { name: 'window_limit', values: [20, 80, 200] },
      { name: 'css_scope', values: ['document', 'main', 'dialog'] },
      { name: 'timeout_sec', values: [15, 60] },
    ],
    exclude: [
      { view_mode: 'full', filter_mode: ['grep_cn', 'grep_role'] },
      { view_mode: 'full', window_offset: [40, 160] },
    ],
    toToolArgs(row: FactorRow) {
      const cmd = ['snapshot'];
      if (row.view_mode === 'full') cmd.push('--full');
      if (row.filter_mode === 'grep_cn') cmd.push('--grep', '订单状态');
      else if (row.filter_mode === 'grep_role') cmd.push('--grep', 'button');
      if (row.view_mode !== 'full') {
        cmd.push('--offset', String(row.window_offset), '--limit', String(row.window_limit));
      }
      if (row.css_scope !== 'document') cmd.push('-s', String(row.css_scope));
      return { args: cmd, timeout: row.timeout_sec };
    },
  },
  task_coverage_gaps_filter: {
    tool: 'autoskill_task',
    highRiskFactors: ['feature_filter', 'priority_filter', 'category_filter', 'cursor_mode'],
    parameters: [
      { name: 'feature_filter', values: ['none', 'single_feature', 'multi_feature_ids'] },
      { name: 'priority_filter', values: ['none', 'single_P0', 'multi_P0_P1'] },
      { name: 'category_filter', values: ['none', 'missing_scenario', 'unexecuted_case', 'multi_categories'] },
      { name: 'limit', values: [5, 20, 100] },
      { name: 'cursor_mode', values: ['first_page', 'next_cursor'] },
      { name: 'project_scope', values: ['bound_default', 'explicit_project'] },
    ],
    exclude: [],
    toToolArgs(row: FactorRow, idx: number, projectId: string) {
      const payload: Record<string, unknown> = { limit: row.limit };
      if (row.project_scope === 'explicit_project') payload.project_id = projectId;
      if (row.feature_filter === 'single_feature') payload.feature_id = 'F01';
      else if (row.feature_filter === 'multi_feature_ids') payload.feature_ids = ['F01', 'F04'];
      if (row.priority_filter === 'single_P0') payload.priority = 'P0';
      else if (row.priority_filter === 'multi_P0_P1') payload.priorities = ['P0', 'P1'];
      if (row.category_filter === 'missing_scenario') payload.category = 'missing_scenario';
      else if (row.category_filter === 'unexecuted_case') payload.category = 'unexecuted_case';
      else if (row.category_filter === 'multi_categories') {
        payload.categories = ['missing_scenario', 'missing_boundary'];
      }
      if (row.cursor_mode === 'next_cursor') payload.cursor = 'mock-cursor-offset-20';
      return { operation: 'coverage.gaps', request_id: `cov-gap-${idx + 1}`, payload };
    },
  },
  case_submit_ui_create: {
    tool: 'autoskill_task',
    highRiskFactors: ['case_role', 'locator_strategy', 'assertion_kind', 'outcome_mode'],
    parameters: [
      { name: 'case_role', values: ['business', 'as_login'] },
      { name: 'locator_strategy', values: ['ref_token', 'text_prefix', 'role_name', 'observed_testid'] },
      { name: 'assertion_kind', values: ['contains', 'visible', 'url_contains'] },
      { name: 'outcome_mode', values: ['pass_clean', 'product_bug'] },
      { name: 'scope_binding', values: ['standalone', 'checklist_item'] },
      { name: 'priority', values: ['P0', 'P1', 'P2'] },
    ],
    exclude: [
      { case_role: 'as_login', outcome_mode: 'product_bug' },
      { case_role: 'as_login', scope_binding: 'checklist_item' },
    ],
    toToolArgs(row: FactorRow, idx: number, projectId: string) {
      const payload: Record<string, unknown> = {
        project_id: projectId,
        case_id: `TC-UI-${String(idx + 1).padStart(3, '0')}`,
        module: row.case_role === 'as_login' ? '登录认证' : '订单履约',
        title: `验证_${String(row.case_role)}_${String(row.locator_strategy)}_${String(row.assertion_kind)}`,
        priority: row.priority,
        steps: ['1. 打开目标页面并操作控件'],
        expected: [`1. 满足 ${String(row.assertion_kind)} 断言预期`],
        ...(row.case_role === 'as_login' ? { as_login: true } : {}),
        ...(row.outcome_mode === 'product_bug' ? { bug: '实际页面状态未按预期刷新' } : {}),
        ...(row.scope_binding === 'checklist_item' ? { item: 1 } : {}),
      };
      return { operation: 'case.submit', request_id: `ui-sub-${idx + 1}`, payload };
    },
  },
  case_submit_api_create: {
    tool: 'autoskill_task',
    highRiskFactors: ['http_method', 'body_kind', 'expected_status', 'risk_level'],
    parameters: [
      { name: 'http_method', values: ['GET', 'POST', 'PUT', 'DELETE'] },
      { name: 'auth_header', values: ['none', 'bearer_mock_token', 'session_cookie'] },
      { name: 'body_kind', values: ['none', 'json_object', 'form_urlencoded'] },
      { name: 'expected_status', values: [200, 201, 400, 422] },
      { name: 'risk_level', values: ['read', 'write', 'delete'] },
      { name: 'priority', values: ['P0', 'P1', 'P2'] },
    ],
    exclude: [
      { http_method: 'GET', body_kind: ['json_object', 'form_urlencoded'] },
      { http_method: 'GET', risk_level: ['write', 'delete'] },
      { http_method: 'GET', expected_status: 201 },
      { http_method: 'POST', risk_level: 'read' },
      { http_method: 'PUT', risk_level: 'read' },
      { http_method: 'DELETE', risk_level: ['read', 'write'] },
      { http_method: 'DELETE', expected_status: 201 },
    ],
    toToolArgs(row: FactorRow, idx: number, projectId: string) {
      const headers: Record<string, string> = {};
      if (row.auth_header === 'bearer_mock_token') headers.Authorization = 'Bearer mock-api-token-01';
      else if (row.auth_header === 'session_cookie') headers.Cookie = 'mock_sid=mock-session-01';
      const reqBody =
        row.body_kind === 'json_object'
          ? { sku: 'SKU-01', qty: 1 }
          : row.body_kind === 'form_urlencoded'
            ? 'sku=SKU-01&qty=1'
            : undefined;
      return {
        operation: 'case.submit',
        request_id: `api-sub-${idx + 1}`,
        payload: {
          project_id: projectId,
          case: {
            id: `TC-API-${String(idx + 1).padStart(3, '0')}`,
            kind: 'api',
            module: '订单接口',
            title: `验证 ${String(row.http_method)} 接口 (${String(row.expected_status)})`,
            priority: row.priority,
            risk: row.risk_level,
            request: {
              method: row.http_method,
              url: 'https://shop.example.test/api/orders',
              headers,
              ...(reqBody !== undefined ? { body: reqBody } : {}),
            },
            expected: { status: row.expected_status },
          },
        },
      };
    },
  },
});

function matchesExcludeMatcher(combo: FactorRow, matcher: ExcludeRule): boolean {
  for (const [key, expected] of Object.entries(matcher)) {
    if (!Object.hasOwn(combo, key)) return false;
    if (Array.isArray(expected)) {
      if (!expected.includes(combo[key])) return false;
    } else if (combo[key] !== expected) {
      return false;
    }
  }
  return true;
}

function isExcludedPartialOrFull(combo: FactorRow, excludeRules: ExcludeRule[]): boolean {
  if (!Array.isArray(excludeRules) || excludeRules.length === 0) return false;
  return excludeRules.some((rule) => matchesExcludeMatcher(combo, rule));
}

function findFeasibleExtension(
  partial: FactorRow,
  params: PairwiseParamSpec[],
  excludeRules: ExcludeRule[],
): FactorRow | null {
  if (isExcludedPartialOrFull(partial, excludeRules)) return null;
  const remaining = params.filter((p) => !Object.hasOwn(partial, p.name));
  const dfs = (index: number, current: FactorRow): FactorRow | null => {
    if (isExcludedPartialOrFull(current, excludeRules)) return null;
    if (index >= remaining.length) return current;
    const param = remaining[index]!;
    for (const val of param.values) {
      const found = dfs(index + 1, { ...current, [param.name]: val });
      if (found) return found;
    }
    return null;
  };
  return dfs(0, { ...partial });
}

function tripleKey(n1: string, v1: unknown, n2: string, v2: unknown, n3: string, v3: unknown): string {
  return `${n1}=${String(v1)}|${n2}=${String(v2)}|${n3}=${String(v3)}`;
}

function rowCoversTriple(row: FactorRow, triple: TripleSpec): boolean {
  return row[triple.n1] === triple.v1 && row[triple.n2] === triple.v2 && row[triple.n3] === triple.v3;
}

function enumerateLegalTriplesForColumns(
  p1: PairwiseParamSpec,
  p2: PairwiseParamSpec,
  p3: PairwiseParamSpec,
  allParams: PairwiseParamSpec[],
  excludeRules: ExcludeRule[],
  out: TripleSpec[],
): void {
  for (const v1 of p1.values) {
    for (const v2 of p2.values) {
      for (const v3 of p3.values) {
        const partial: FactorRow = { [p1.name]: v1, [p2.name]: v2, [p3.name]: v3 };
        const sample = findFeasibleExtension(partial, allParams, excludeRules);
        if (!sample) continue;
        out.push({
          key: tripleKey(p1.name, v1, p2.name, v2, p3.name, v3),
          n1: p1.name,
          v1,
          n2: p2.name,
          v2,
          n3: p3.name,
          v3,
          sample,
        });
      }
    }
  }
}

function collectLegalTriples(
  targetParams: PairwiseParamSpec[],
  allParams: PairwiseParamSpec[],
  excludeRules: ExcludeRule[],
): TripleSpec[] {
  const triples: TripleSpec[] = [];
  for (let i = 0; i < targetParams.length; i += 1) {
    for (let j = i + 1; j < targetParams.length; j += 1) {
      for (let k = j + 1; k < targetParams.length; k += 1) {
        enumerateLegalTriplesForColumns(
          targetParams[i]!,
          targetParams[j]!,
          targetParams[k]!,
          allParams,
          excludeRules,
          triples,
        );
      }
    }
  }
  return triples;
}

export function verifyThreeWayCovered(
  targetParams: PairwiseParamSpec[],
  rows: FactorRow[],
  allParams: PairwiseParamSpec[],
  excludeRules: ExcludeRule[] = [],
) {
  if (targetParams.length < 3) {
    return { ok: true, covered_triples: 0, total_triples: 0, coverage_rate: 1, missing_triples: [] as string[] };
  }
  const legal = collectLegalTriples(targetParams, allParams, excludeRules);
  const missing = legal.filter((triple) => !rows.some((row) => rowCoversTriple(row, triple)));
  const covered = legal.length - missing.length;
  return {
    ok: missing.length === 0,
    covered_triples: covered,
    total_triples: legal.length,
    coverage_rate: legal.length === 0 ? 1 : covered / legal.length,
    missing_triples: missing.map((item) => item.key),
  };
}

function countNewlyCoveredTriples(partial: FactorRow, uncoveredList: TripleSpec[]): number {
  let gain = 0;
  for (const triple of uncoveredList) {
    if (
      Object.hasOwn(partial, triple.n1)
      && Object.hasOwn(partial, triple.n2)
      && Object.hasOwn(partial, triple.n3)
      && rowCoversTriple(partial, triple)
    ) {
      gain += 1;
    }
  }
  return gain;
}

function buildGreedyTripleRow(
  seedTriple: TripleSpec,
  allParams: PairwiseParamSpec[],
  excludeRules: ExcludeRule[],
  uncoveredMap: Map<string, TripleSpec>,
): FactorRow {
  let partial: FactorRow = {
    [seedTriple.n1]: seedTriple.v1,
    [seedTriple.n2]: seedTriple.v2,
    [seedTriple.n3]: seedTriple.v3,
  };
  const uncoveredList = [...uncoveredMap.values()];
  for (const param of allParams) {
    if (Object.hasOwn(partial, param.name)) continue;
    let bestCandidate: FactorRow | null = null;
    let bestGain = -1;
    for (const val of param.values) {
      const nextPartial: FactorRow = { ...partial, [param.name]: val };
      if (!findFeasibleExtension(nextPartial, allParams, excludeRules)) continue;
      const gain = countNewlyCoveredTriples(nextPartial, uncoveredList);
      if (gain > bestGain) {
        bestGain = gain;
        bestCandidate = nextPartial;
      }
    }
    if (bestCandidate) partial = bestCandidate;
  }
  return findFeasibleExtension(partial, allParams, excludeRules) ?? seedTriple.sample;
}

function extendToThreeWayCoverage(
  baseRows: FactorRow[],
  allParams: PairwiseParamSpec[],
  highRiskNames: string[],
  excludeRules: ExcludeRule[],
): FactorRow[] {
  const rows = [...baseRows];
  const highRiskSet = new Set(highRiskNames);
  const highRiskParams = allParams.filter((p) => highRiskSet.has(p.name));
  const orderedLegal = [
    ...collectLegalTriples(highRiskParams, allParams, excludeRules),
    ...collectLegalTriples(allParams, allParams, excludeRules),
  ];
  const uncovered = new Map<string, TripleSpec>();
  for (const triple of orderedLegal) {
    if (!uncovered.has(triple.key) && !rows.some((row) => rowCoversTriple(row, triple))) {
      uncovered.set(triple.key, triple);
    }
  }
  while (uncovered.size > 0) {
    const seedTriple = uncovered.values().next().value;
    if (!seedTriple) break;
    const builtRow = buildGreedyTripleRow(seedTriple, allParams, excludeRules, uncovered);
    rows.push(builtRow);
    for (const [key, triple] of uncovered.entries()) {
      if (rowCoversTriple(builtRow, triple)) uncovered.delete(key);
    }
  }
  return rows;
}

function buildSingleSubSchemaTable(
  name: string,
  schema: SubSchemaSpec,
  strength: number,
  projectId: string,
) {
  const normalizedParams = normalizePairwiseParameters(schema.parameters) as PairwiseParamSpec[];
  const pairwise = generatePairwiseCombinations(normalizedParams, { exclude: schema.exclude }) as {
    combinations: FactorRow[];
  };
  const rows =
    strength >= 3
      ? extendToThreeWayCoverage(
          pairwise.combinations,
          normalizedParams,
          schema.highRiskFactors,
          schema.exclude,
        )
      : pairwise.combinations;

  const pairVerification = verifyAllPairsCovered(normalizedParams, rows, { exclude: schema.exclude }) as {
    ok: boolean;
    coverage_rate: number;
    covered_pairs: number;
    total_pairs: number;
  };
  const highRiskParams = normalizedParams.filter((p) => schema.highRiskFactors.includes(p.name));
  const highRiskTripleVerification = verifyThreeWayCovered(
    highRiskParams,
    rows,
    normalizedParams,
    schema.exclude,
  );
  const tripleVerification = verifyThreeWayCovered(
    normalizedParams,
    rows,
    normalizedParams,
    schema.exclude,
  );
  const toolCalls = rows.map((row, idx) => ({
    id: `${name.toUpperCase()}_${String(idx + 1).padStart(2, '0')}`,
    tool: schema.tool,
    factors: row,
    args: schema.toToolArgs(row, idx, projectId),
  }));

  return {
    name,
    tool: schema.tool,
    strength,
    parameters: normalizedParams,
    highRiskFactors: [...schema.highRiskFactors],
    rows,
    toolCalls,
    rowCount: rows.length,
    pairCoverage: pairVerification.coverage_rate,
    coveredPairs: pairVerification.covered_pairs,
    totalPairs: pairVerification.total_pairs,
    pairVerification,
    highRiskTripleCoverage: highRiskTripleVerification.coverage_rate,
    tripleCoverage: tripleVerification.coverage_rate,
    coveredTriples: tripleVerification.covered_triples,
    totalTriples: tripleVerification.total_triples,
    highRiskTripleVerification,
    tripleVerification,
  };
}

/**
 * Slice complex DSH tools into 4 legal orthogonal sub-schema covering arrays via pairwise.mjs IPO,
 * guaranteeing 100% 2-way legal pair coverage (pairCoverage === 1) and optional strength: 3 IPOG-t extension.
 */
export function generateSubSchemaCoveringArrays({ strength = 2, projectId = 'proj-cov' } = {}) {
  const effectiveStrength = Math.max(2, Math.min(3, Math.trunc(Number(strength) || 2)));
  const tables: Record<string, ReturnType<typeof buildSingleSubSchemaTable>> = {};
  const schemaNames = Object.keys(SUB_SCHEMAS);
  let totalRows = 0;

  for (const name of schemaNames) {
    const schema = SUB_SCHEMAS[name]!;
    const table = buildSingleSubSchemaTable(name, schema, effectiveStrength, projectId);
    tables[name] = table;
    totalRows += table.rowCount;
  }

  const allTables = Object.values(tables);
  const minPairCoverage = allTables.reduce((min, t) => Math.min(min, t.pairCoverage), 1);
  const minHighRiskTriple = allTables.reduce((min, t) => Math.min(min, t.highRiskTripleCoverage), 1);
  const minFullTriple = allTables.reduce((min, t) => Math.min(min, t.tripleCoverage), 1);

  return {
    strength: effectiveStrength,
    schemas: schemaNames,
    pairCoverage: minPairCoverage,
    highRiskTripleCoverage: minHighRiskTriple,
    tripleCoverage: minFullTriple,
    tables,
    summary: {
      totalTables: schemaNames.length,
      totalRows,
      allPairsVerified: allTables.every((t) => t.pairVerification.ok && t.pairCoverage === 1),
      allHighRiskTriplesVerified:
        effectiveStrength >= 3
          ? allTables.every((t) => t.highRiskTripleVerification.ok && t.highRiskTripleCoverage === 1)
          : undefined,
    },
  };
}
