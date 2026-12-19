// Heterogeneous business archetype catalog (12 archetypes / 37 controllable defects / 30-system fleet specs).

export const ROLES = Object.freeze(['buyer', 'operator', 'auditor', 'admin'] as const);
export type Role = (typeof ROLES)[number];

export const ENV_NAMES = Object.freeze(['dev', 'test', 'staging'] as const);
export type EnvName = (typeof ENV_NAMES)[number];

const ROLE_LABELS: Readonly<Record<Role, string>> = Object.freeze({
  buyer: '业务申请人/买家',
  operator: '业务经办/运营',
  auditor: '合规审计员',
  admin: '系统管理员',
});

const VARIANT_SUFFIXES = Object.freeze(['标准版', '旗舰版', '政企专版', '国际版'] as const);

export interface ArchetypeBug {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly trigger: string;
}

export interface TransitionRule {
  readonly from: readonly string[];
  readonly to: string;
  readonly minRole: Role;
}

export interface ArchetypeInputSpec {
  readonly id: string;
  readonly shortCode: string;
  readonly fleetQuota: number;
  readonly baseName: string;
  readonly domainLabel: string;
  readonly entityPrefix: string;
  readonly entityLabel: string;
  readonly defaultAction: string;
  readonly statuses: readonly string[];
  readonly categories: readonly string[];
  readonly sampleTitles: readonly string[];
  readonly transitions: Readonly<Record<string, { readonly from: readonly string[]; readonly to: string; readonly minRole?: Role }>>;
  readonly bugs: readonly ArchetypeBug[];
  readonly [key: string]: unknown;
}

export interface ArchetypeSpec extends ArchetypeInputSpec {
  readonly transitions: Readonly<Record<string, TransitionRule>>;
  readonly availableBugs: readonly string[];
}

export interface SystemAccount {
  readonly id: string;
  readonly username: string;
  readonly password: string;
  readonly email: string;
  readonly token: string;
  readonly role: Role;
  readonly roleLabel: string;
  readonly displayName: string;
  readonly tenantId: string;
}

export type SystemAccountList = readonly SystemAccount[] & Readonly<Record<Role, SystemAccount>>;

function freezeBug(id: string, title: string, description: string, trigger: string): ArchetypeBug {
  return Object.freeze({ id, title, description, trigger });
}

function defineArchetype(spec: ArchetypeInputSpec): ArchetypeSpec {
  const bugs = Object.freeze(spec.bugs.map((b) => freezeBug(b.id, b.title, b.description, b.trigger)));
  const availableBugs = Object.freeze(bugs.map((b) => b.id));
  return Object.freeze({
    ...spec,
    statuses: Object.freeze([...spec.statuses]),
    categories: Object.freeze([...spec.categories]),
    transitions: Object.freeze(
      Object.fromEntries(
        Object.entries(spec.transitions).map(([action, rule]) => [
          action,
          Object.freeze({
            from: Object.freeze([...rule.from]),
            to: rule.to,
            minRole: rule.minRole || 'buyer',
          }),
        ]),
      ),
    ),
    sampleTitles: Object.freeze([...spec.sampleTitles]),
    bugs,
    availableBugs,
  });
}

const RAW_ARCHETYPES = [
  defineArchetype({
    id: 'ecommerce',
    shortCode: 'ecom',
    fleetQuota: 3,
    baseName: '星选电商订单支付中心',
    domainLabel: '电商订单支付',
    entityPrefix: 'ORD',
    entityLabel: '商城订单',
    defaultAction: 'pay',
    statuses: ['pending', 'paid', 'shipped', 'completed', 'cancelled'],
    categories: ['数码外设', '智能家居', '服饰箱包', '办公文创'],
    sampleTitles: [
      '热插拔机械键盘订单',
      '主动降噪蓝牙耳机订单',
      '护眼智能桌面台灯订单',
      '真空保温咖啡随行杯订单',
      '重磅纯棉连帽卫衣订单',
      '人体工学升降支架订单',
    ],
    transitions: {
      pay: { from: ['pending'], to: 'paid', minRole: 'buyer' },
      ship: { from: ['paid'], to: 'shipped', minRole: 'operator' },
      complete: { from: ['shipped'], to: 'completed', minRole: 'buyer' },
      cancel: { from: ['pending'], to: 'cancelled', minRole: 'buyer' },
    },
    bugs: [
      {
        id: 'stock_not_deducted',
        title: '下单未扣减商品库存',
        description: '创建订单落库后漏执行库存扣减与库存流水冲减，导致账实库存偏高',
        trigger: 'POST /api/items',
      },
      {
        id: 'coupon_math_wrong',
        title: '满减优惠券金额算反',
        description: '订单满足满减或使用优惠券时将减免额反向叠加到应付金额',
        trigger: 'POST /api/items',
      },
      {
        id: 'duplicate_order_on_retry',
        title: '下单重试幂等键失效',
        description: '携带相同幂等键重试下单时未命中幂等缓存，重复生成订单并重复扣减库存',
        trigger: 'POST /api/items (x-idempotency-key)',
      },
      {
        id: 'soft_200_error',
        title: '接口假成功返回200但未落库',
        description: '创建订单返回 HTTP 200 表面成功载荷，但实际跳过 SQLite 事务写入',
        trigger: 'POST /api/items',
      },
    ],
  }),

  defineArchetype({
    id: 'erp-wms',
    shortCode: 'wms',
    fleetQuota: 3,
    baseName: '云仓供应链仓储管理系统',
    domainLabel: '仓储供应链',
    entityPrefix: 'WMS',
    entityLabel: '仓储作业单',
    defaultAction: 'transfer',
    statuses: ['draft', 'allocated', 'transferred', 'stocked', 'cancelled'],
    categories: ['冷链批次', '标准托盘', '高值电子件', '快消周转箱'],
    sampleTitles: [
      '华东一号仓入库批次单',
      '跨区干线库位调拨单',
      '安全库存补货申请单',
      '保税分拣仓移库作业单',
      '季度盘点差异调整单',
      '自动化立体库出库单',
    ],
    transitions: {
      allocate: { from: ['draft'], to: 'allocated', minRole: 'operator' },
      transfer: { from: ['draft', 'allocated'], to: 'transferred', minRole: 'operator' },
      confirm: { from: ['transferred'], to: 'stocked', minRole: 'operator' },
      cancel: { from: ['draft', 'allocated'], to: 'cancelled', minRole: 'operator' },
    },
    bugs: [
      {
        id: 'transfer_balance_drift',
        title: '批次调拨出入库守恒漂移',
        description: '调拨执行时调出仓已扣减库存但调入仓漏增库存，导致全局总库存净流失',
        trigger: 'POST /api/items/:id/transition (transfer)',
      },
      {
        id: 'negative_stock_allowed',
        title: '超额出库放行产生负库存',
        description: '出库或扣减数量大于可用库存时未拦截，导致数据库产生负数库存',
        trigger: 'POST /api/items | POST /api/items/:id/transition',
      },
      {
        id: 'edit_not_persisted',
        title: '编辑保存表面成功但未持久化',
        description: 'PATCH 修改单据返回更新后 JSON，但未写入底层 SQLite 存储',
        trigger: 'PATCH /api/items/:id',
      },
    ],
  }),

  defineArchetype({
    id: 'crm-sales',
    shortCode: 'crm',
    fleetQuota: 2,
    baseName: '领航客户关系与商机平台',
    domainLabel: '客户与商机',
    entityPrefix: 'CRM',
    entityLabel: '销售商机单',
    defaultAction: 'qualify',
    statuses: ['lead', 'qualified', 'proposal', 'won', 'lost'],
    categories: ['企业直签', '渠道分销', '年度续约', '战略增购'],
    sampleTitles: [
      '智能制造集团数字化商机',
      '区域连锁零售年度增购案',
      '物流园区自动化改造合同',
      '新能源供应链协同采购案',
      '跨境贸易结算套件订阅单',
      '智慧园区私有化部署商机',
    ],
    transitions: {
      qualify: { from: ['lead'], to: 'qualified', minRole: 'operator' },
      propose: { from: ['qualified'], to: 'proposal', minRole: 'operator' },
      win: { from: ['proposal'], to: 'won', minRole: 'operator' },
      lose: { from: ['lead', 'qualified', 'proposal'], to: 'lost', minRole: 'operator' },
    },
    bugs: [
      {
        id: 'stage_skip_guard_broken',
        title: '商机阶段守卫失效允许越级签单',
        description: '未经过立项评估与报价阶段，允许从线索态直接越级流转为赢单签单',
        trigger: 'POST /api/items/:id/transition (win)',
      },
      {
        id: 'amount_truncated',
        title: '合同金额精度截断丢失',
        description: '保存或修改合同金额时小数与尾数精度被强制截断，造成签约额缩水',
        trigger: 'POST /api/items | PATCH /api/items/:id',
      },
      {
        id: 'delete_noop',
        title: '删除接口假执行未清理记录',
        description: 'DELETE 接口返回成功标记但实际未从业务表中移除目标商机记录',
        trigger: 'DELETE /api/items/:id',
      },
    ],
  }),

  defineArchetype({
    id: 'oa-approval',
    shortCode: 'oa',
    fleetQuota: 3,
    baseName: '协同办公多级审批中心',
    domainLabel: 'OA多级审批',
    entityPrefix: 'OA',
    entityLabel: '行政审批单',
    defaultAction: 'approve_l1',
    statuses: ['submitted', 'manager_approved', 'director_approved', 'rejected', 'paid'],
    categories: ['差旅报销', '采购立项', '专项费用', '加班调休'],
    sampleTitles: [
      '华南客户现场交付差旅报销',
      '研发测试服务器扩容采购单',
      '季度技术峰会展位专项申请',
      '项目上线夜间值守补贴审批',
      '部门年度培训教材采购报销',
      '跨城市驻场交通住宿核销单',
    ],
    transitions: {
      approve_l1: { from: ['submitted'], to: 'manager_approved', minRole: 'operator' },
      approve_l2: { from: ['manager_approved'], to: 'director_approved', minRole: 'admin' },
      reject: { from: ['submitted', 'manager_approved'], to: 'rejected', minRole: 'operator' },
      resubmit: { from: ['rejected'], to: 'submitted', minRole: 'buyer' },
      payout: { from: ['director_approved'], to: 'paid', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'unauthorized_approve',
        title: '普通员工越权执行主管终审',
        description: '审批角色鉴权缺失，允许普通申请人角色直接审批通过多级审批单',
        trigger: 'POST /api/items/:id/transition (approve_l1/approve_l2)',
      },
      {
        id: 'rejected_still_payable',
        title: '已驳回申请单仍保留可打款状态',
        description: '报销单被驳回后未清零待付金额且允许继续流转至财务打款完成态',
        trigger: 'POST /api/items/:id/transition (reject/payout)',
      },
      {
        id: 'audit_log_missing',
        title: '审批与变更操作漏记审计日志',
        description: '执行创建或审批状态变更时未向 write_log 审计追踪表写入留痕记录',
        trigger: 'POST /api/items | POST /api/items/:id/transition',
      },
    ],
  }),

  defineArchetype({
    id: 'ticket-aftersales',
    shortCode: 'tkt',
    fleetQuota: 2,
    baseName: '智服工单与售后响应平台',
    domainLabel: '工单售后',
    entityPrefix: 'TKT',
    entityLabel: '售后工单',
    defaultAction: 'assign',
    statuses: ['open', 'assigned', 'resolved', 'closed'],
    categories: ['退换货争议', '物流异常', '设备故障', '账单咨询'],
    sampleTitles: [
      '冷链包裹签收破损理赔工单',
      '设备固件升级异常报修单',
      '批次配件漏发补寄售后单',
      '企业发票抬头变更重开工单',
      '门店终端联网超时排查工单',
      '会员积分抵扣异常核实工单',
    ],
    transitions: {
      assign: { from: ['open'], to: 'assigned', minRole: 'operator' },
      resolve: { from: ['open', 'assigned'], to: 'resolved', minRole: 'operator' },
      close: { from: ['open', 'assigned', 'resolved'], to: 'closed', minRole: 'operator' },
      reopen: { from: ['resolved', 'closed'], to: 'open', minRole: 'buyer' },
    },
    bugs: [
      {
        id: 'priority_inverted',
        title: '紧急工单P0与低优P2等级反置',
        description: '工单落库与更新时将 P0 与 P2 映射颠倒，导致最高优故障降级为低优',
        trigger: 'POST /api/items | PATCH /api/items/:id',
      },
      {
        id: 'close_without_resolution',
        title: '空处理意见允许直接关单',
        description: '工单解决或关闭时跳过 resolution 非空校验，允许空白结论直接完结',
        trigger: 'POST /api/items/:id/transition (resolve/close)',
      },
      {
        id: 'status_stuck_open',
        title: '工单流转成功响应但状态卡在open',
        description: '状态推进接口返回 200，但数据库工单状态始终停留在 open 未流转',
        trigger: 'POST /api/items/:id/transition',
      },
    ],
  }),

  defineArchetype({
    id: 'finance-settlement',
    shortCode: 'fin',
    fleetQuota: 2,
    baseName: '清结算财务对账核算中心',
    domainLabel: '财务对账结算',
    entityPrefix: 'FIN',
    entityLabel: '结算账单',
    defaultAction: 'reconcile',
    statuses: ['unsettled', 'reconciled', 'settled', 'refunded'],
    categories: ['商户日结', '跨境清分', '渠道返佣', '退款冲正'],
    sampleTitles: [
      '华东大区商户T加1清分账单',
      '平台技术服务费月度结算单',
      '联营门店收单通道对账批次',
      '大宗供应链保理应收核销单',
      '季度渠道激励返利核算单',
      '异常交易原路退汇冲正账单',
    ],
    transitions: {
      reconcile: { from: ['unsettled'], to: 'reconciled', minRole: 'operator' },
      settle: { from: ['reconciled'], to: 'settled', minRole: 'admin' },
      refund: { from: ['settled', 'reconciled'], to: 'refunded', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'ledger_imbalance',
        title: '复式记账借贷流水失衡',
        description: '账单入账或核销时仅写入借方分录漏写贷方分录，导致总账借贷不平',
        trigger: 'POST /api/items | POST /api/items/:id/transition',
      },
      {
        id: 'double_refund',
        title: '重复退款冲正未拦截',
        description: '对已处于 refunded 状态的账单再次发起退款未做状态互斥，重复冲减资金池',
        trigger: 'POST /api/items/:id/transition (refund)',
      },
      {
        id: 'fee_sign_flipped',
        title: '结算手续费正负方向反置',
        description: '计算实付结算净额时将应扣除的手续费误作正项相加，导致多付资金',
        trigger: 'POST /api/items | PATCH /api/items/:id',
      },
    ],
  }),

  defineArchetype({
    id: 'cms-publishing',
    shortCode: 'cms',
    fleetQuota: 2,
    baseName: '星媒内容审核与发布工作台',
    domainLabel: '内容发布',
    entityPrefix: 'CMS',
    entityLabel: '内容稿件',
    defaultAction: 'publish',
    statuses: ['draft', 'reviewing', 'published', 'unpublished'],
    categories: ['产品公告', '技术专栏', '活动专题', '合规声明'],
    sampleTitles: [
      '冬季新品发布会官方主视觉专题',
      '企业级数据安全白皮书摘要稿',
      '开发者生态沙龙报名指南公告',
      '年度服务等级协议升级说明',
      '供应链绿色低碳实践案例长文',
      '客户成功最佳实践访谈特辑',
    ],
    transitions: {
      submit_review: { from: ['draft'], to: 'reviewing', minRole: 'operator' },
      publish: { from: ['draft', 'reviewing'], to: 'published', minRole: 'operator' },
      unpublish: { from: ['published'], to: 'unpublished', minRole: 'operator' },
    },
    bugs: [
      {
        id: 'draft_leaked_public',
        title: '未发布草稿在前台公开列表泄露',
        description: '公开读者查询接口漏加已发布状态过滤条件，导致 draft 草稿对外可见',
        trigger: 'GET /api/items?visibility=public',
      },
      {
        id: 'unpublish_stale_cache',
        title: '稿件下架后列表仍返回旧已发布缓存',
        description: '执行下架操作后未失效读缓存，列表查询依旧展示为 published 状态',
        trigger: 'POST /api/items/:id/transition (unpublish) -> GET /api/items',
      },
      {
        id: 'title_xss_unescaped',
        title: '稿件标题危险HTML标签未转义',
        description: '保存包含尖括号脚本标记的标题时跳过转义净化，直接原样落库输出',
        trigger: 'POST /api/items | PATCH /api/items/:id',
      },
    ],
  }),

  defineArchetype({
    id: 'ai-chat-async',
    shortCode: 'aic',
    fleetQuota: 3,
    baseName: '智语AI流式对话与异步导出台',
    domainLabel: 'AI流式对话与异步任务',
    entityPrefix: 'AIC',
    entityLabel: '对话与导出记录',
    defaultAction: 'complete',
    statuses: ['queued', 'streaming', 'completed', 'failed'],
    categories: ['流式问答', '知识库检索', '批量报告导出', '质检摘要'],
    sampleTitles: [
      '季度经营异常根因归因对话',
      '仓储周转率优化策略推演会话',
      '多维客服质检全量异步导出任务',
      '合同条款合规风险比对会话',
      '供应链排产仿真报告导出任务',
      '售后工单聚类分析问答记录',
    ],
    transitions: {
      start: { from: ['queued'], to: 'streaming', minRole: 'buyer' },
      complete: { from: ['queued', 'streaming'], to: 'completed', minRole: 'buyer' },
      fail: { from: ['queued', 'streaming'], to: 'failed', minRole: 'operator' },
    },
    bugs: [
      {
        id: 'stream_truncated_no_complete',
        title: 'AI流式回复中途截断未置完成态',
        description: '流式输出第2分片后提前终止，DOM持续残留 aria-busy 与 streaming 状态',
        trigger: 'POST /api/chat/send -> GET /api/chat/stream',
      },
      {
        id: 'wrong_turn_answer',
        title: '多轮对话串轮返回错误轮次结论',
        description: '新提问生成答复时错绑历史轮次缓存文本，造成问答内容张冠李戴',
        trigger: 'POST /api/chat/send',
      },
      {
        id: 'export_job_stuck',
        title: '异步导出任务卡在运行中永不完结',
        description: '提交异步导出任务后进度恒定停留在45% running态，无法产出下载文件',
        trigger: 'POST /api/exports',
      },
    ],
  }),

  defineArchetype({
    id: 'bi-analytics',
    shortCode: 'bi',
    fleetQuota: 2,
    baseName: '洞察多维经营分析数据看板',
    domainLabel: '数据报表看板',
    entityPrefix: 'BI',
    entityLabel: '分析指标明细',
    defaultAction: 'verify',
    statuses: ['recorded', 'verified', 'archived'],
    categories: ['营收看板', '履约时效', '渠道ROI', '留存队列'],
    sampleTitles: [
      '华东区核心品类GMV日度切片',
      '全渠道获客成本与转化率快照',
      '干线仓配准时妥投率统计明细',
      '企业客户年度净留存收入指标',
      '大促活动优惠核销贡献度报表',
      '售后平均首次响应时长分布',
    ],
    transitions: {
      verify: { from: ['recorded'], to: 'verified', minRole: 'operator' },
      archive: { from: ['verified'], to: 'archived', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'kpi_sum_mismatch',
        title: '顶部KPI汇总与明细真实求和不一致',
        description: '报表汇总指标附加了错误偏移量，导致顶部总金额与列表明细求和不相等',
        trigger: 'GET /api/items',
      },
      {
        id: 'page_2_duplicates_page_1',
        title: '翻页游标偏移错误导致第二页重复第一页',
        description: '分页查询计算 SQL OFFSET 归零，请求第2页或游标下一页时重复返回首屏记录',
        trigger: 'GET /api/items?page=2',
      },
      {
        id: 'filter_ignored',
        title: '多维状态与关键字筛选条件失效',
        description: '查询列表时忽略 status/category/q 过滤参数，直接返回未筛选全集',
        trigger: 'GET /api/items?status=...&q=...',
      },
    ],
  }),

  defineArchetype({
    id: 'microservice-gateway',
    shortCode: 'gw',
    fleetQuota: 3,
    baseName: '星枢纯API交易微服务网关',
    domainLabel: '纯API微服务网关',
    entityPrefix: 'GW',
    entityLabel: '网关事务单',
    defaultAction: 'commit',
    statuses: ['created', 'committed', 'compensated', 'failed'],
    categories: ['扣款建单', '库存预占', '清分路由', '冲正补偿'],
    sampleTitles: [
      '跨服务组合扣款与建单指令',
      '分布式库存锁定与账单联动单',
      '实时清分网关路由指令流水',
      '高并发秒杀预占额度网关单',
      '商户余额冻结与履约派发单',
      '跨中心异步对账补偿指令单',
    ],
    transitions: {
      commit: { from: ['created'], to: 'committed', minRole: 'operator' },
      compensate: { from: ['created', 'committed'], to: 'compensated', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'idempotency_key_ignored',
        title: '网关忽略Idempotency-Key重复扣款建单',
        description: '未校验请求头 Idempotency-Key，重放请求时重复扣减额度并落库多笔记录',
        trigger: 'POST /api/items (Idempotency-Key)',
      },
      {
        id: 'downstream_partial_commit',
        title: '上游扣款已提交但下游建单失败未回滚',
        description: '分布式调用中先提交了 ledger 资金库存扣减，下游 entities 建单异常却未补偿回滚',
        trigger: 'POST /api/items',
      },
      {
        id: 'http_200_soft_500',
        title: '网关下游故障返回HTTP200包裹500错误体',
        description: '传输层状态码误返 200 OK，但响应 JSON 为 { ok: false, code: 500 } 且数据未落库',
        trigger: 'POST /api/items | POST /api/items/:id/transition',
      },
    ],
  }),

  defineArchetype({
    id: 'multitenant-saas',
    shortCode: 'saas',
    fleetQuota: 2,
    baseName: '星云多租户企业SaaS控制台',
    domainLabel: '多租户SaaS',
    entityPrefix: 'SAAS',
    entityLabel: '租户订阅资源',
    defaultAction: 'upgrade',
    statuses: ['active', 'suspended', 'upgraded', 'archived'],
    categories: ['标准席位包', '算力资源池', '审计合规包', '专属存储卷'],
    sampleTitles: [
      '租户研发协同席位年度授权',
      '高可用独享推理算力实例包',
      '数据安全与操作审计增强模块',
      '多地域自动备份对象存储卷',
      '企业单点登录集成连接器订阅',
      '自动化流水线并发构建资源包',
    ],
    transitions: {
      suspend: { from: ['active', 'upgraded'], to: 'suspended', minRole: 'operator' },
      upgrade: { from: ['active', 'suspended'], to: 'upgraded', minRole: 'operator' },
      archive: { from: ['suspended'], to: 'archived', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'cross_tenant_leak',
        title: '多租户查询漏加tenant_id泄露他租户数据',
        description: '查询语句缺失租户隔离谓词，导致 tenant_alpha 会话可读取 tenant_beta 敏感记录',
        trigger: 'GET /api/items',
      },
      {
        id: 'readonly_role_can_write',
        title: '只读审计员角色越权执行写操作',
        description: 'RBAC 写保护开关失效，允许只读 auditor 角色执行新增、编辑与状态变更',
        trigger: 'POST /api/items | PATCH /api/items/:id',
      },
      {
        id: 'session_tenant_confused',
        title: '会话上下文串租户错绑另一租户空间',
        description: '会话解析时将当前用户租户标识错位映射到另一租户，导致读写落入错误租户',
        trigger: 'GET /api/items | POST /api/items',
      },
    ],
  }),

  defineArchetype({
    id: 'browser-complex-ui',
    shortCode: 'cui',
    fleetQuota: 3,
    baseName: '复合交互业务审核作业台',
    domainLabel: '特殊浏览器复杂交互',
    entityPrefix: 'SO',
    entityLabel: '复合审核单',
    defaultAction: 'review',
    statuses: ['pending_review', 'approved', 'flagged', 'archived'],
    categories: ['内嵌录单', '双人复核', '高风险核验', '特批放行'],
    sampleTitles: [
      '华东大宗设备出库复核单',
      '跨境供应链保函人工审核单',
      '高额授信额度调整确认单',
      '紧急备件绿色通道放行单',
      '战略客户定制合同联审单',
      '季度特殊返利兑付复核单',
    ],
    transitions: {
      review: { from: ['pending_review', 'flagged'], to: 'approved', minRole: 'operator' },
      flag: { from: ['pending_review'], to: 'flagged', minRole: 'operator' },
      archive: { from: ['approved'], to: 'archived', minRole: 'admin' },
    },
    bugs: [
      {
        id: 'modal_confirm_noop',
        title: '二级确认弹窗点击确认空转不生效',
        description: '弹窗点击确认执行仅返回表面成功并关闭弹窗，后台未提交状态流转',
        trigger: 'Modal 确认执行 -> POST /api/items/:id/transition',
      },
      {
        id: 'iframe_submit_lost',
        title: '同源iframe内嵌表单提交数据丢失',
        description: '在 /embed-frame 内嵌表单提交单据后返回成功提示，但主业务表未落库',
        trigger: 'POST /api/iframe-submit',
      },
      {
        id: 'row_action_wrong_id',
        title: '同名按钮行操作索引错位改错首行记录',
        description: '点击表格第2行及后续行的审核或编辑操作时，错误定位并修改了第1行记录',
        trigger: 'POST /api/items/:id/transition | PATCH /api/items/:id',
      },
    ],
  }),
];

export const ARCHETYPE_IDS = Object.freeze(RAW_ARCHETYPES.map((a) => a.id));

export interface SystemSpec {
  readonly index: number;
  readonly systemId: string;
  readonly name: string;
  readonly version: string;
  readonly archetype: string;
  readonly shortCode: string;
  readonly domainLabel: string;
  readonly envName: EnvName;
  readonly entityPrefix: string;
  readonly entityLabel: string;
  readonly defaultAction: string;
  readonly statuses: readonly string[];
  readonly categories: readonly string[];
  readonly transitions: Readonly<Record<string, TransitionRule>>;
  readonly sampleTitles: readonly string[];
  readonly accounts: SystemAccountList;
  readonly bugs: readonly ArchetypeBug[];
  readonly availableBugs: readonly string[];
  readonly defaultBugState: Readonly<Record<string, boolean>>;
  readonly multiTenant: boolean;
  readonly seedCount: number;
}

const archetypeMap: Record<string, ArchetypeSpec> = Object.fromEntries(RAW_ARCHETYPES.map((a) => [a.id, a]));
Object.defineProperty(archetypeMap, Symbol.iterator, {
  enumerable: false,
  value: () => RAW_ARCHETYPES[Symbol.iterator](),
});

export const ARCHETYPES = Object.freeze(archetypeMap) as Readonly<Record<string, ArchetypeSpec>> & Iterable<ArchetypeSpec>;

export const TOTAL_ARCHETYPE_BUGS = RAW_ARCHETYPES.reduce((sum, item) => sum + item.availableBugs.length, 0);

export function getArchetype(archetypeId: string): ArchetypeSpec {
  const found = ARCHETYPES[archetypeId];
  if (!found) {
    throw new Error(`未知业务原型 archetype: ${String(archetypeId)}`);
  }
  return found;
}

export function buildAccountsForSystem(shortCode: string, seqTag: string): SystemAccountList {
  const list = ROLES.map((role, idx): SystemAccount =>
    Object.freeze({
      id: `USR-${shortCode.toUpperCase()}-${seqTag}-${idx + 1}`,
      username: `mock_${role}_${seqTag}`,
      password: `mock-pass-${shortCode}-${role}-${seqTag}`,
      email: `mock_${role}_${seqTag}@${shortCode}.example.test`,
      token: `mock-token-${shortCode}-${role}-${seqTag}`,
      role,
      roleLabel: ROLE_LABELS[role],
      displayName: `${ROLE_LABELS[role]}(${seqTag})`,
      tenantId: 'tenant_alpha',
    }),
  );
  const byRole = list as SystemAccount[] & Record<Role, SystemAccount>;
  for (const acc of list) {
    byRole[acc.role] = acc;
  }
  return Object.freeze(byRole) as SystemAccountList;
}

function expandQuotaPlan(count: number): Array<{ arch: ArchetypeSpec; variantIdx: number }> {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`集群规模 count 必须为正整数，当前值: ${String(count)}`);
  }
  if (count === 12) {
    return RAW_ARCHETYPES.map((arch) => ({ arch, variantIdx: 0 }));
  }
  const quotaExpanded: Array<{ arch: ArchetypeSpec; variantIdx: number }> = [];
  for (const arch of RAW_ARCHETYPES) {
    for (let v = 0; v < arch.fleetQuota; v += 1) {
      quotaExpanded.push({ arch, variantIdx: v });
    }
  }
  if (count === quotaExpanded.length) {
    return quotaExpanded;
  }
  const planned: Array<{ arch: ArchetypeSpec; variantIdx: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const base = quotaExpanded[i % quotaExpanded.length]!;
    const cycle = Math.floor(i / quotaExpanded.length);
    planned.push({ arch: base.arch, variantIdx: base.variantIdx + cycle * 3 });
  }
  return planned;
}

export function createSystemSpec(arch: ArchetypeSpec, globalIndex: number, variantIdx = 0): SystemSpec {
  const seqTag = String(globalIndex).padStart(2, '0');
  const envName = ENV_NAMES[(globalIndex - 1) % ENV_NAMES.length]!;
  const suffix = VARIANT_SUFFIXES[variantIdx % VARIANT_SUFFIXES.length]!;
  const systemId = `${arch.id}-${seqTag}`;
  const accounts = buildAccountsForSystem(arch.shortCode, seqTag);
  const bugTable = Object.freeze(
    Object.fromEntries(arch.availableBugs.map((bugId) => [bugId, false])),
  );
  return Object.freeze({
    index: globalIndex,
    systemId,
    name: `${arch.baseName}（${suffix}）`,
    version: 'v1.0',
    archetype: arch.id,
    shortCode: arch.shortCode,
    domainLabel: arch.domainLabel,
    envName,
    entityPrefix: arch.entityPrefix,
    entityLabel: arch.entityLabel,
    defaultAction: arch.defaultAction,
    statuses: arch.statuses,
    categories: arch.categories,
    transitions: arch.transitions,
    sampleTitles: arch.sampleTitles,
    accounts,
    bugs: arch.bugs,
    availableBugs: arch.availableBugs,
    defaultBugState: bugTable,
    multiTenant: arch.id === 'multitenant-saas',
    seedCount: 60,
  });
}

export function buildFleetSpecs(count = 30): readonly SystemSpec[] {
  const plan = expandQuotaPlan(count);
  return Object.freeze(
    plan.map((entry, idx) => createSystemSpec(entry.arch, idx + 1, entry.variantIdx)),
  );
}
