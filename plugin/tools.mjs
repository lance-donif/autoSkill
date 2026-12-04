// The three host tools, expressed in autoSkill v3's own model: read state, change state, drive a browser.
// Every result is a small envelope so the host can render one card per call without guessing.
import { BROWSER_KEYS, hostSessionId, object, problem } from './service.mjs';

export const READ_RESOURCES = ['state', 'cases', 'case_states', 'specs', 'run', 'report', 'bugs', 'schedules', 'load_tests'];
export const TASK_OPERATIONS = ['project.init', 'spec.write', 'run.start', 'run.cancel', 'schedule.add', 'schedule.toggle', 'schedule.remove', 'sync.export'];

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value) => JSON.parse(JSON.stringify(value));

const envelopeSchema = {
  type: 'object',
  properties: {
    version: { type: 'integer' },
    operation: { type: 'string' },
    ok: { type: 'boolean' },
    data: {},
    error: { type: 'object' },
  },
  required: ['version', 'operation', 'ok'],
  additionalProperties: true,
};

const browserSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, data: {} },
  required: ['ok'],
  additionalProperties: true,
};

function envelope(operation, data) {
  return { version: 1, operation, ok: true, data: canonical(data) };
}

/** Business failures are returned, not thrown: the host shows the reason instead of a transport error. */
function failure(operation, error) {
  return { version: 1, operation, ok: false, error: { code: error?.code ?? 'host_error', message: String(error?.message ?? error) } };
}

function declared(args, allowed, label) {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length) throw problem('validation_error', `${label}包含未声明的参数：${extra.join('、')}`);
}

function presentation(operation) {
  return (args, result) => {
    const name = typeof operation === 'function' ? operation(args) : operation;
    const title = result
      ? (result.isError || result.ok === false ? 'autoSkill 未完成：' : 'autoSkill：') + name
      : 'autoSkill：' + name;
    return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput: args }) };
  };
}

export function toolDefinitions(service) {
  return [{
    name: 'autoskill_read',
    description: '读取 autoSkill v3 数据目录的真实状态：state（项目/用例/运行/定时巡检/浏览器会话/交付物快照）、cases（用例清单与 AST 门禁结果）、specs、run（按 run_id 看结果明细）、report（按 run_id 看三份交付物与校验值）、bugs、schedules、load_tests。只读，不改变任何状态。',
    parameters: {
      type: 'object',
      properties: {
        resource: { type: 'string', enum: READ_RESOURCES, description: '要读取的资源；run 与 report 需要 run_id。' },
        run_id: { type: 'string', description: 'run.start 回执里的运行编号。' },
        scope: { type: 'string', enum: ['all', 'draft', 'verified'], description: '仅 cases 使用。' },
        status: { type: 'string', description: '仅 bugs 使用，例如 open。' },
        limit: { type: 'number', description: 'bugs / load_tests / runs 的返回条数。' },
      },
      required: ['resource'],
      additionalProperties: false,
    },
    output: { schema: envelopeSchema, render: (_args, value) => text(value) },
    presentationMeta: (_args, value) => ({ autoskill: { version: 1, kind: 'read', operation: value?.operation, ok: value?.ok } }),
    async execute(args, exec) {
      object(args);
      declared(args, ['resource', 'run_id', 'scope', 'status', 'limit'], '工具');
      if (!READ_RESOURCES.includes(args.resource)) throw problem('validation_error', '请使用工具声明的 resource');
      const operation = 'read.' + args.resource;
      try {
        const data = await readResource(service, args, exec.signal);
        return envelope(operation, data);
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return failure(operation, error);
      }
    },
    isConcurrencySafe: () => true,
    presentCall: presentation((args) => 'read.' + args.resource),
    presentResult: presentation((args) => 'read.' + args.resource),
  }, {
    name: 'autoskill_task',
    description: '改变 autoSkill v3 数据目录的状态：project.init 写 autoskill.yaml；spec.write 生成 Spec 与 14 列 Excel；run.start 冷启执行 cases/draft 与 cases/verified（通过即晋级）；run.cancel 协作式取消；schedule.add/toggle/remove 管理定时巡检；sync.export 导出单 ZIP。run.start 可带 request_id 防止重复提交。',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: TASK_OPERATIONS },
        payload: { type: 'object', additionalProperties: true, description: '对应操作的参数；run.start: {env?, scope?, case?, headed?, promote?, request_id?}；run.cancel: {run_id}；schedule.add: {env_name?, interval_min, scope?}；schedule.toggle: {schedule_id, enabled}；schedule.remove: {schedule_id}；project.init: {name, url, api_url?, insecure_tls?}；spec.write: {spec, strict?}；sync.export: {output?}。' },
      },
      required: ['operation', 'payload'],
      additionalProperties: false,
    },
    output: { schema: envelopeSchema, render: (_args, value) => text(value) },
    presentationMeta: (_args, value) => ({ autoskill: { version: 1, kind: 'task', operation: value?.operation, ok: value?.ok } }),
    async execute(args, exec) {
      object(args);
      declared(args, ['operation', 'payload'], '工具');
      if (!TASK_OPERATIONS.includes(args.operation)) throw problem('validation_error', '请使用工具声明的 operation');
      const payload = object(args.payload, 'payload');
      hostSessionId(exec.agent);
      try {
        const data = await runOperation(service, args.operation, payload, exec);
        return envelope(args.operation, data);
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return failure(args.operation, error);
      }
    },
    isConcurrencySafe: (args) => args?.operation !== 'run.start',
    presentCall: presentation((args) => args.operation),
    presentResult: presentation((args) => args.operation),
  }, {
    name: 'autoskill_browser',
    description: '直通本机 Playwright 浏览器会话：open/navigate、snapshot -i/-c、click、fill、press、wait、eval（不是 evaluate）、get url/title/text、screenshot、tab list/new/select/close、close、captcha auto <输入框@ref>、auth-transfer <地址B>。看页面用 snapshot，不要用截图读页面或读验证码。同一任务保持同一 session，不要逐次生成新名称。',
    parameters: {
      type: 'object',
      properties: {
        args: { type: 'array', items: { type: 'string' }, description: '原生命令数组，如 ["snapshot", "-i"]、["eval", "--stdin"]、["screenshot", "--ref", "@e12", "--path", "D:/shot.png"]。' },
        session: { type: 'string', description: '省略时复用当前 DSH 会话对应的浏览器会话。' },
        stdin: { type: 'string', description: 'eval --stdin 的完整 JavaScript 表达式；多语句写成 (() => { ... })()。' },
        headed: { type: 'boolean', description: '仅首次启动该会话时生效。' },
        timeout: { type: 'number', description: '本次命令超时，秒（>1000 视为毫秒）。' },
        insecure_tls: { type: 'boolean', description: '忽略证书校验；变更会重建该会话。' },
      },
      required: ['args'],
      additionalProperties: false,
    },
    output: { schema: browserSchema, render: (_args, value) => text(value) },
    presentationMeta: (args) => ({ autoskill: { version: 1, kind: 'browser', operation: 'browser.' + (args?.args?.[0] ?? 'raw') } }),
    async execute(args, exec) {
      object(args);
      declared(args, BROWSER_KEYS, '工具');
      if (!Array.isArray(args.args) || !args.args.length || !args.args.every((item) => typeof item === 'string')) {
        throw problem('validation_error', 'args 需要是非空字符串数组');
      }
      hostSessionId(exec.agent);
      return canonical(await service.browser(exec.agent, args, exec.signal));
    },
    presentCall: presentation((args) => 'browser.' + (args?.args?.[0] ?? 'raw')),
    presentResult: presentation((args) => 'browser.' + (args?.args?.[0] ?? 'raw')),
  }];
}

async function readResource(service, args, signal) {
  switch (args.resource) {
    case 'state': return service.state(signal);
    case 'cases': return service.cases(args.scope ?? 'all', signal);
    case 'case_states': return service.caseStates({ status: args.status, limit: args.limit }, signal);
    case 'specs': return service.specs(signal);
    case 'run': return service.run(args.run_id, signal);
    case 'report': return service.report(args.run_id, signal);
    case 'bugs': return service.bugs({ status: args.status, limit: args.limit }, signal);
    case 'schedules': return service.schedules(signal);
    case 'load_tests': return service.loadTests({ limit: args.limit }, signal);
    default: throw problem('validation_error', '没有这个读取资源');
  }
}

async function runOperation(service, operation, payload, exec) {
  switch (operation) {
    case 'project.init': return service.initProject(payload, exec.signal);
    case 'spec.write': return service.writeSpec(payload, exec.signal);
    case 'run.start': return service.startRun(payload, exec.agent, exec.signal);
    case 'run.cancel': return service.cancelRun(payload.run_id, exec.signal);
    case 'schedule.add': return service.addSchedule(payload, exec.signal);
    case 'schedule.toggle': return service.toggleSchedule(payload.schedule_id, payload.enabled, exec.signal);
    case 'schedule.remove': return service.removeSchedule(payload.schedule_id, exec.signal);
    case 'sync.export': return service.exportBundle(payload, exec.signal);
    default: throw problem('validation_error', '没有这个任务操作');
  }
}

export function registerTools(ctx, service) {
  for (const definition of toolDefinitions(service)) {
    ctx.effect(() => ctx.tools.register(definition), 'autoskill: ' + definition.name);
  }
}
