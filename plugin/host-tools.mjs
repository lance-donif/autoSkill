// Native and PTC executors consume these same public ToolDefinitions.
import { object, problem, READ_RESOURCES, TASK_OPERATIONS } from './host-operations.mjs';
import { hostSessionId } from './host-service.mjs';

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value) => JSON.parse(JSON.stringify(value));

function gateSource(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.can_stop !== undefined || value.gate !== undefined) return value;
  const data = value.data;
  if (!data || typeof data !== 'object') return null;
  return data.can_stop !== undefined || data.gate !== undefined ? data : (data.summary ?? null);
}

const MAX_TOOL_TEXT_CHARS = 120_000;

function capToolText(raw) {
  if (raw.length <= MAX_TOOL_TEXT_CHARS) return raw;
  return raw.slice(0, MAX_TOOL_TEXT_CHARS) + '\n[已截断：响应超过 120KB，避免撑爆对话上下文与内存]';
}

function nextActionHint(st, sum, design, published, executed, writes) {
  if (st?.required_next) return st.required_next;
  if (st?.unplanned_route) {
    return `检测到进入新子页(${st.unplanned_route})：若属当前目标功能的纵向子页(配置/详情/发布)，先调 ["discover"] 再调 autoskill_task(operation="plan.append") 追加本页用例测完闭环；若仅为跨页创建上游前置数据，启用并 case.submit 后直接回原目标页（严禁横向漫游其他无关一级菜单页面）`;
  }
  if (design === 0) return '先探页(snapshot -c/discover)，随后必须调 autoskill_task(operation="plan.write") 生成14列Excel计划表';
  if (writes > 0) return '执行一条用例就保存一次：加完本条业务断言(["assert",...])后立即调 autoskill_task(operation="case.submit") 保存到用例库，严禁连跑多条后补交';
  const hasRemaining = executed < design || sum.gate === 'PENDING_VERIFY';
  if (hasRemaining && published === 0 && design > 0) return '当前用例库仍为0条：请逐条执行计划用例，每执行完1条立即调 case.submit 保存到用例库（确认 published_ids 非空后再测下一条）';
  return hasRemaining ? '继续执行未测计划用例并逐条 case.submit 入库（每执行完1条立即保存）' : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
}

function formatStepStatusBar(value, extraStepStatus = null) {
  if (!value || typeof value !== 'object') return '';
  const st = extraStepStatus ?? value._step_status ?? value.step_status ?? value.data?.step_status ?? null;
  const sum = st || value.data?.summary || value.summary || null;
  if (!sum || typeof sum !== 'object') return '';
  const proj = st?.project_id ?? value.identity?.project_id ?? value.data?.binding?.project_id ?? '未绑定';
  const design = Number(sum.design_cases ?? 0);
  const executed = Number(sum.executed_cases ?? sum.published_cases ?? 0);
  const published = Number(sum.published_cases ?? 0);
  const writes = Number(sum.unverified_writes ?? value.draft_steps ?? 0);
  const browserOpen = st?.browser_open !== undefined ? (st.browser_open ? '开启' : '已关闭') : '就绪';
  const nextReq = nextActionHint(st, sum, design, published, executed, writes);
  return `\n[步骤状态] 项目:${proj} | Excel计划:${design}条 | 用例库:${published}条 | 未入库写操作:${writes} | 浏览器:${browserOpen} | 下一步:${nextReq}`;
}

function renderWithGate(value, extraStepStatus = null) {
  const base = capToolText(typeof value === 'string' ? value : JSON.stringify(value));
  const statusBar = formatStepStatusBar(value, extraStepStatus);
  const src = gateSource(value);
  if (src?.can_stop === false) {
    return [{ type: 'text', text: base + statusBar + '\n[未完成门禁] 存在未验真写操作或未闭环用例，禁止早停；请调用 autoskill_task(operation="case.submit") 冷启回放验真。' }];
  }
  if (src?.gate === 'BLOCKED') {
    return [{ type: 'text', text: base + statusBar + '\n[阻塞放行] 当前会话已记录真实阻塞，可如实说明阻塞范围并交付“未完成”。' }];
  }
  return [{ type: 'text', text: base + statusBar }];
}

function stepFingerprint(args, value) {
  try {
    const aPart = args && typeof args === 'object' ? JSON.stringify(args.args ?? args.operation ?? args.resource ?? null) : '';
    const vRaw = JSON.stringify(value);
    const vPart = vRaw.length <= 16_384 ? vRaw : `${vRaw.length}:${vRaw.slice(0, 512)}:${vRaw.slice(-512)}`;
    return `${aPart}|${vPart}`;
  } catch {
    return '';
  }
}

function rememberStepStatus(args, rawRes, cleanRes, store) {
  const rawStep = rawRes?._step_status;
  if (!rawStep || typeof rawStep !== 'object') return;
  const cleanStep = canonical(rawStep);
  if (args && typeof args === 'object') store.byArgs.set(args, cleanStep);
  if (cleanRes && typeof cleanRes === 'object') store.byResult.set(cleanRes, cleanStep);
  const fp = stepFingerprint(args, cleanRes);
  if (fp) {
    if (store.byFingerprint.size >= 32 && !store.byFingerprint.has(fp)) {
      store.byFingerprint.delete(store.byFingerprint.keys().next().value);
    }
    store.byFingerprint.set(fp, cleanStep);
  }
}

function lookupStepStatus(args, value, store) {
  if (args && typeof args === 'object' && store.byArgs.has(args)) return store.byArgs.get(args);
  if (value && typeof value === 'object' && store.byResult.has(value)) return store.byResult.get(value);
  const fp = stepFingerprint(args, value);
  return fp && store.byFingerprint.has(fp) ? store.byFingerprint.get(fp) : null;
}

function createTaskOutput(store) {
  return {
    schema: { type: 'object', properties: { version: { type: 'integer' }, request_state: { type: 'string' },
      operation: { type: 'string' }, identity: { type: 'object' } }, required: ['version', 'request_state', 'operation', 'identity'], additionalProperties: true },
    render: (args, value) => renderWithGate(value, lookupStepStatus(args, value, store)),
    presentationMeta: (_args, value) => ({ autoskill: { version: 1, ...value.identity, operation: value.operation,
      request_id: value.request_id, request_state: value.request_state } }),
  };
}

function createBrowserOutput(store) {
  return {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, data: {} }, required: ['ok'], additionalProperties: true },
    render: (args, value) => renderWithGate(value, lookupStepStatus(args, value, store)),
    presentationMeta: (args) => ({ autoskill: { version: 1, operation: 'browser.' + (args?.args?.[0] ?? 'raw') } }),
  };
}

function validate(args, field, values, keys) {
  object(args);
  if (!values.includes(args[field])) throw problem('validation_error', '请使用工具声明的' + field);
  if (Object.keys(args).some((key) => !keys.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
  if (args.binding_id !== undefined && typeof args.binding_id !== 'string') throw problem('validation_error', 'binding_id 需要是文字');
}

function presentation(args, result) {
  const meta = result?.meta?.autoskill;
  const operation = meta?.operation ?? args?.operation ?? args?.resource;
  if (typeof operation !== 'string') return undefined;
  const title = result ? (result.isError ? 'autoSkill 调用未完成：' : 'autoSkill 回执：') + operation : 'autoSkill：' + operation;
  return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput: { operation, binding_id: args.binding_id } }) };
}

function browserPresentation(args, result) {
  const op = 'browser.' + (args?.args?.[0] ?? 'raw');
  const title = result ? (result.isError ? 'autoSkill 浏览器未完成：' : 'autoSkill 浏览器：') + op : 'autoSkill：' + op;
  return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput: { args: args?.args, session: args?.session } }) };
}

function cancellationContent(exec, result, observed) {
  const code = result.error?.info?.code;
  if (code !== 'ABORTED' && code !== 'ABORTED_BEFORE_DISPATCH') return undefined;
  const requestId = exec.arguments?.request_id;
  return [...result.content, ...text({
    notice: code === 'ABORTED_BEFORE_DISPATCH' ? '本次工具未派发；业务状态未被改变为取消。'
      : '已停止本次宿主等待；这不代表业务已取消。已接受的运行仍由内核管理，不要换键重复提交。',
    request_id: requestId ?? null, observed_receipt: observed ?? null,
    recovery: requestId ? { tool: 'autoskill_read', resource: 'operation', query: { request_id: requestId } } : null,
  })];
}

export function toolDefinitions(service) {
  const observed = new WeakMap();
  const statusStore = {
    byArgs: new WeakMap(),
    byResult: new WeakMap(),
    byFingerprint: new Map(),
  };
  const output = createTaskOutput(statusStore);
  const browserOutput = createBrowserOutput(statusStore);
  return [{
    name: 'autoskill_read',
    description: '只读查询 context/run/report/operation；report 核验文件（delivery=initial 初版，默认终交三件套）供 present 交付。',
    parameters: { type: 'object', properties: { resource: { type: 'string', enum: READ_RESOURCES }, binding_id: { type: 'string' },
      query: { type: 'object', properties: { delivery: { type: 'string', enum: ['initial', 'final'] },
        task_id: { type: 'string', description: '原始任务编号，核对报告归属。' } }, additionalProperties: true } }, required: ['resource'], additionalProperties: false },
    output,
    async execute(args, exec) {
      validate(args, 'resource', READ_RESOURCES, ['resource', 'binding_id', 'query']);
      hostSessionId(exec.agent);
      const rawRes = await service.read(exec.agent, args, exec.signal);
      const cleanRes = canonical(rawRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    isConcurrencySafe: (args) => args?.resource === 'context',
    presentCall: (args) => presentation(args),
    presentResult: (args, result) => presentation(args, result),
  }, {
    name: 'autoskill_task',
    description: '建14列Excel计划表与逐条冷启验真入库（新 request_id 唯一，重试沿用）：探页后调 {operation:"plan.write",request_id:"p1",payload:{features:[{id:"F1",name:"...",kind:"action",scenarios:[{id:"S1",name:"...",type:"正常"},{id:"S2",name:"...",type:"异常"}]}],cases:[{id:"TC-001",module:"...",title:"...",preconditions:"已登录",covers:["S1"],steps:["1. ..."],expected:"1. ..."}],out_of_scope:[]}}；进目标功能纵向子页调 plan.append 增量补齐；登录成功立即调 {operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 输入凭据登录"],expected:"1. 登录成功"}}；每测完1条并断言后立即调 {operation:"case.submit",request_id:"s1",payload:{plan:"TC-001",title:"...",steps:["1. ..."],expected:"1. ..."}} 自动从会话草稿编译定位器并冷启入库（确认 published_ids 非空再测下一条，无需调 CLI qa batch 或 case submit --wait）。',
    parameters: { type: 'object', properties: { operation: { type: 'string', enum: TASK_OPERATIONS }, binding_id: { type: 'string' },
      request_id: { type: 'string' }, payload: { type: 'object', additionalProperties: true } }, required: ['operation', 'request_id'], additionalProperties: false },
    output,
    async execute(args, exec) {
      validate(args, 'operation', TASK_OPERATIONS, ['operation', 'binding_id', 'request_id', 'payload']);
      hostSessionId(exec.agent);
      const rawRes = await service.task(exec.agent, args, exec.signal);
      const result = canonical(rawRes);
      rememberStepStatus(args, rawRes, result, statusStore);
      observed.set(exec, result);
      return result;
    },
    finalizeContent(exec, result) {
      const value = observed.get(exec);
      observed.delete(exec);
      return cancellationContent(exec, result, value);
    },
    presentCall: (args) => presentation(args),
    presentResult: (args, result) => presentation(args, result),
  }, {
    name: 'autoskill_browser',
    description: 'DSH 原生纯文本探页、快速登录与记草稿（首步 ["open","<目标或登录URL>"] 自动建/绑项目，紧接 ["snapshot","-i"] 填表登录）：点击/悬停优先 @eN，若 snapshot 中无 @eN 编号（如 StaticText "项目开发"、el-menu/ant-menu/自定义 div 菜单或标签）直接传 ["click","text=项目开发"] 或 ["click","css=选择器"] 一步真鼠标点击并录制（严禁用 eval 手写 .click() 或退回 CLI）；支持 discover/hover/fill/press/wait/close、断言 ["assert","contains","@e8","预期"]、验证码 ["captcha","auto","@e14"]、跨源 ["auth-transfer","<URL>"]。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '省略时复用当前会话浏览器。' },
        args: { type: 'array', items: { type: 'string' }, description: '命令数组：如 ["open","<URL>"]、["snapshot","-i"]、["discover"]；无 @eN 的菜单或文字直接 ["click","text=目标文字"] 或用 discover 的 click_target（禁 eval .click()、禁 evaluate 与截图）。' },
        stdin: { type: 'string', description: 'eval --stdin 的完整 JS 表达式。' },
        headed: { type: 'boolean', description: '首次启动显隐，日常省略。' },
        timeout: { type: 'number' },
        insecure_tls: { type: 'boolean', description: '忽略证书校验，同会话保持。' },
        project_id: { type: 'string' },
      },
      required: ['args'],
      additionalProperties: false,
    },
    output: browserOutput,
    async execute(args, exec) {
      object(args);
      const allowed = ['session', 'args', 'stdin', 'headed', 'timeout', 'insecure_tls', 'project_id'];
      if (Object.keys(args).some((key) => !allowed.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
      if (!Array.isArray(args.args) || !args.args.length || !args.args.every((item) => typeof item === 'string')) {
        throw problem('validation_error', 'args 需要是非空字符串数组');
      }
      hostSessionId(exec.agent);
      const rawRes = await service.browser(exec.agent, args, exec.signal);
      // DSH snapshotJsonValue enforces Reflect.ownKeys enumerable-only lossless JSON; never attach non-enumerable properties to cleanRes.
      const cleanRes = canonical(rawRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    presentCall: (args) => browserPresentation(args),
    presentResult: (args, result) => browserPresentation(args, result),
  }];
}

export function registerTools(ctx, service) {
  for (const definition of toolDefinitions(service)) ctx.effect(() => ctx.tools.register(definition), 'autoskill: ' + definition.name);
}
