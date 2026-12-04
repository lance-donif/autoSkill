// Native and PTC executors consume these same public ToolDefinitions.
import { object, problem, READ_RESOURCES, TASK_OPERATIONS } from './host-operations.mjs';
import { hostSessionId } from './host-service.mjs';

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value) => JSON.parse(JSON.stringify(value));
const output = {
  schema: { type: 'object', properties: { version: { type: 'integer' }, request_state: { type: 'string' },
    operation: { type: 'string' }, identity: { type: 'object' } }, required: ['version', 'request_state', 'operation', 'identity'], additionalProperties: true },
  render: (_args, value) => text(value),
  presentationMeta: (_args, value) => ({ autoskill: { version: 1, ...value.identity, operation: value.operation,
    request_id: value.request_id, request_state: value.request_state } }),
};
const browserOutput = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' }, data: {} }, required: ['ok'], additionalProperties: true },
  render: (_args, value) => text(value),
  presentationMeta: (args) => ({ autoskill: { version: 1, operation: 'browser.' + (args?.args?.[0] ?? 'raw') } }),
};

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
  return [{
    name: 'autoskill_read',
    description: '读取 autoSkill 当前任务、工作流、判定、运行或报告。context 用于只读恢复，正文按 cursor/head 分页。report 按 report_id 核验宿主文件，query.delivery=initial 准备首次设计 Excel，默认准备最终三份原件。实际交付由当前会话调用 present。',
    parameters: { type: 'object', properties: { resource: { type: 'string', enum: READ_RESOURCES }, binding_id: { type: 'string' },
      query: { type: 'object', properties: { delivery: { type: 'string', enum: ['initial', 'final'] },
        task_id: { type: 'string', description: '报告所属的原始任务编号，可与回执核对。' } }, additionalProperties: true } }, required: ['resource'], additionalProperties: false },
    output,
    async execute(args, exec) {
      validate(args, 'resource', READ_RESOURCES, ['resource', 'binding_id', 'query']);
      hostSessionId(exec.agent);
      return canonical(await service.read(exec.agent, args, exec.signal));
    },
    isConcurrencySafe: (args) => args?.resource === 'context',
    presentCall: (args) => presentation(args),
    presentResult: (args, result) => presentation(args, result),
  }, {
    name: 'autoskill_task',
    description: '通过现有内核操作 autoSkill：binding.put/select 明确当前任务；run.start 异步入队，run.cancel 显式取消；report.retry 只重试报告。request_id 每次新操作唯一，重试沿用原值。payload 保持对应 HTTP/CLI 合同，其他能力继续使用 autoSkill CLI。',
    parameters: { type: 'object', properties: { operation: { type: 'string', enum: TASK_OPERATIONS }, binding_id: { type: 'string' },
      request_id: { type: 'string' }, payload: { type: 'object', additionalProperties: true } }, required: ['operation', 'request_id'], additionalProperties: false },
    output,
    async execute(args, exec) {
      validate(args, 'operation', TASK_OPERATIONS, ['operation', 'binding_id', 'request_id', 'payload']);
      hostSessionId(exec.agent);
      const result = canonical(await service.task(exec.agent, args, exec.signal));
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
    description: '直通本地 agent-browser：open/navigate、snapshot -i/-c、click、fill、press、wait、eval（不是 evaluate）、tab list、close。禁止用 screenshot + read_image 看页面或读验证码；看页面用 snapshot，文字验证码直接用 ["captcha", "auto", "<输入框@ref>"] 调用本地 ONNX 识别填入，也可指定图片目标。支持 ["auth-transfer", "<目标地址B>"] 跨源注入 cookies/localStorage/sessionStorage。headed 仅首次启动生效，日常省略；insecure_tls:true 同会话自动保持。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '同一任务保持原会话，省略时自动复用当前 DSH 会话对应的浏览器；不要逐次生成新名称。' },
        args: { type: 'array', items: { type: 'string' }, description: '原生命令数组，如 ["snapshot", "-i"]、["eval", "--stdin"]、["captcha", "auto", "@e14"]；不使用 evaluate 或 screenshot + read_image。' },
        stdin: { type: 'string', description: 'eval --stdin 的完整 JavaScript 表达式；多语句使用 (() => { ... })()。' },
        headed: { type: 'boolean', description: '仅首次启动时决定是否显示浏览器，日常命令省略，活跃会话保持原窗口。' },
        timeout: { type: 'number' },
        insecure_tls: { type: 'boolean', description: '内网地址默认忽略证书校验，匹配项目显式设置优先；开启后同会话自动保持，无需逐次传入。' },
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
      return canonical(await service.browser(exec.agent, args, exec.signal));
    },
    presentCall: (args) => browserPresentation(args),
    presentResult: (args, result) => browserPresentation(args, result),
  }];
}

export function registerTools(ctx, service) {
  for (const definition of toolDefinitions(service)) ctx.effect(() => ctx.tools.register(definition), 'autoskill: ' + definition.name);
}
