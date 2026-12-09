// Native and PTC executors consume these same public ToolDefinitions.
import { MODEL_TASK_OPERATIONS, object, problem, READ_RESOURCES, TASK_OPERATIONS } from './host-operations.mjs';
import { hostSessionId } from './host-service.mjs';

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value) => JSON.parse(JSON.stringify(value));

function gateSource(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.can_stop !== undefined || value.gate !== undefined) return value;
  const data = value.data;
  if (!data || typeof data !== 'object') return null;
  // Task receipts carry the gate inside step_status; without it the stop notice vanished right after case.submit.
  return data.can_stop !== undefined || data.gate !== undefined ? data : (data.step_status ?? data.summary ?? null);
}

const MAX_TOOL_TEXT_CHARS = 120_000;

function capToolText(raw, limit = MAX_TOOL_TEXT_CHARS) {
  if (raw.length <= limit) return raw;
  if (limit < MAX_TOOL_TEXT_CHARS) return raw.slice(0, limit) + '\n[已截断：返回共 ' + raw.length + ' 字符，仅显示前 ' + limit + '；缩小范围后重试]';
  return raw.slice(0, MAX_TOOL_TEXT_CHARS) + '\n[已截断：响应超过 120KB，避免撑爆对话上下文与内存]';
}

// DSH compacts once the request passes min(0.8 * window, window - output reserve - 65,536 headroom) tokens, which is
// only ~29K on a 127K model; its pruner then cuts any tool result over 8,192 chars to head 4,096 + tail 1,024.
// Small page views reach that threshold later and are never cut in the middle.
const PAGE_VIEW_CHARS = 3600;

function slimSnapshotLine(line) {
  const bare = line.replace(/ clickable \[[^\]]*\]\s*$/, '');
  const named = /^(\s*- \S+ ")((?:[^"\\]|\\.)*)(".*)$/.exec(bare);
  if (!named) return bare;
  const name = named[2].length > 40 ? named[2].slice(0, 40) + '…' : named[2];
  return named[1] + name + (name ? named[3].replace(/ hint="[^"]*"/, '') : named[3]);
}

function fitRows(rows, budget, hint) {
  const kept = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 1 > budget) break;
    kept.push(row);
    used += row.length + 1;
  }
  if (kept.length < rows.length) kept.push('… 其余 ' + (rows.length - kept.length) + ' 项已省略：' + hint);
  return kept;
}

/** Page views as the model reads them: same JSON envelope, without the fields that only cost context. */
function slimPageView(value) {
  const data = value?.data;
  if (!data || typeof data !== 'object') return value;
  if (typeof data.snapshot === 'string') {
    const { removedRefs: _removed, removed_refs: _removedAlt, snapshot, ...rest } = data;
    const rows = fitRows(snapshot.split('\n').map(slimSnapshotLine), PAGE_VIEW_CHARS,
      '用 ["snapshot","-i","-s","<容器选择器>"] 只看局部');
    return { ...value, data: { ...rest, snapshot: rows.join('\n') } };
  }
  if (Array.isArray(data.visible_controls)) {
    const row = (item) => (item.role || item.tag || '') + ' "' + String(item.label ?? '').slice(0, 30) + '" → ' + (item.click_target || item.selector || '');
    const main = data.visible_controls.filter((item) => item?.in_global_nav !== true).map(row);
    const nav = data.visible_controls.filter((item) => item?.in_global_nav === true).map(row);
    const revealed = (data.hover_revealed ?? []).map((item) => '[悬停 ' + String(item.container ?? '').slice(0, 20) + '] ' + row(item));
    const controls = fitRows([...main, ...revealed, ...nav.map((text) => '[导航] ' + text)], PAGE_VIEW_CHARS - 600,
      '用 ["snapshot","-i"] 取可点的 @eN 编号');
    return { ...value, data: { url: data.url, controls,
      ...(data.file_inputs?.length ? { file_inputs: data.file_inputs } : {}),
      ...(data.dialogs?.length ? { dialogs: data.dialogs } : {}),
      ...(data.required_playbooks?.length ? { required_playbooks: data.required_playbooks.slice(0, 4).map((book) => String(book.id ?? '') + '：'
        + (book.required_scenarios ?? []).map((scenario) => scenario.name).join('；')) } : {}),
      summary: data.summary } };
  }
  return value;
}

const FIX_EXAMPLES = {
  'case.submit': '{"operation":"case.submit","request_id":"s1","payload":{"module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}（DSH 下禁传 actions/assertions，先调 autoskill_browser(["assert","contains","@eN","预期"]) 记草稿再提交）',
  'report.build': '{"operation":"report.build","request_id":"r1","payload":{}}',
  'run.start': '{"operation":"run.start","request_id":"r1","payload":{"request":{"family":"replay","headed":true}}}',
};

function fixExampleFor(operation) {
  return typeof operation === 'string' ? (FIX_EXAMPLES[operation] ?? null) : null;
}

function nextActionHint(st, sum, design, published, executed, writes, staged = 0) {
  if (st?.required_next) return st.required_next;
  if (writes > 0) {
    return design > 0
      ? '执行一条用例就保存一次：加完本条业务断言(["assert",...])后立即调 autoskill_task(operation="case.submit") 保存到用例库 示例：{"operation":"case.submit","request_id":"s1","payload":{"plan":"FT-MOD-001","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}'
      : '执行一条用例就保存一次：加完本条业务断言(["assert",...])后立即调 autoskill_task(operation="case.submit") 暂存并清理草稿 示例：{"operation":"case.submit","request_id":"s1","payload":{"module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}';
  }
  if (design > 0) {
    const hasRemaining = executed < design || sum.gate === 'PENDING_VERIFY';
    if (hasRemaining && published === 0) return '当前用例库仍为0条：请逐条执行计划用例，每执行完1条立即调 case.submit 保存到用例库';
    return hasRemaining ? '继续执行未测计划用例并逐条 case.submit 入库（每执行完1条立即保存）' : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
  }
  const gaps = Array.isArray(st?.crud_gaps) ? st.crud_gaps : [];
  if (staged > 0 && gaps.length) {
    return `增删改查还没测完（${gaps.map((row) => `${row.module} 未测 ${row.missing.join('、')}`).join('；')}）：继续按 新增→查询→编辑→删除 实测并逐条 case.submit（module 沿用同一名称）；全部测完后调 autoskill_task(operation="report.build") 出报告`;
  }
  if (staged > 0) {
    return '继续按上下文实测下一条功能并逐条 case.submit；全部测完后调 autoskill_task(operation="report.build",request_id="r1",payload={}) 完成整批冷启验真并交付 Excel/测试报告/Bug清单';
  }
  if (published > 0 && sum.gate !== 'PENDING_VERIFY') {
    return '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
  }
  return '直接使用 autoskill_browser 按页面上下文实测（无需先写计划）：登录成功调 case.submit(as_login:true)，每测完 1 条功能并 ["assert",...] 后立即 case.submit；全部测完调 report.build 出三件套报告';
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
  const staged = Number(sum.staged_cases ?? 0);
  const writes = Number(sum.unverified_writes ?? value.draft_steps ?? 0);
  const browserOpen = st?.browser_open !== undefined ? (st.browser_open ? '开启' : '已关闭') : '就绪';
  const nextReq = nextActionHint(st, sum, design, published, executed, writes, staged);
  const progressCol = design > 0 ? `Excel计划:${design}条` : `暂存:${staged}条`;
  return `\n[步骤状态] 项目:${proj} | ${progressCol} | 用例库:${published}条 | 未入库写操作:${writes} | 浏览器:${browserOpen} | 下一步:${nextReq}`;
}

function firstRunFailureReason(runs) {
  if (!Array.isArray(runs)) return '';
  for (const run of runs) {
    const failedCases = Array.isArray(run?.failed_cases) ? run.failed_cases : [];
    for (const fc of failedCases) {
      const text = [fc?.status, fc?.reason || fc?.actual].filter(Boolean).join(': ');
      if (text) return text;
    }
    if (run?.reason) return `${run.status || 'Blocked'}: ${run.reason}`;
  }
  return '';
}

function firstUnpublishedReason(unpublished) {
  if (!unpublished || typeof unpublished !== 'object') return '';
  for (const [cid, info] of Object.entries(unpublished)) {
    const msg = typeof info === 'string' ? info : (info?.reason || info?.status || JSON.stringify(info));
    if (msg) return `${cid}: ${msg}`;
  }
  return '';
}

function unpublishedSubmitWarning(value) {
  if (value?.operation !== 'case.submit' || value?.request_state !== 'completed') return '';
  const data = value?.data;
  if (!data || data.deferred_verify === true || data.reused_login === true) return '';
  if (!Array.isArray(data.published_ids) || data.published_ids.length > 0) return '';
  const detail = firstRunFailureReason(data.runs) || firstUnpublishedReason(data.unpublished)
    || '冷启回放未通过，请查看运行日志修复后重试';
  return `\n[未入库告警] 本次 case.submit 冷启验真未通过（published_ids 为空，用例库未新增）：${detail}`;
}

function gateStopNotice(value, extraStepStatus) {
  const st = extraStepStatus ?? value?._step_status ?? value?.step_status ?? value?.data?.step_status ?? value?.data?.summary ?? value?.summary ?? null;
  const writes = Number(st?.unverified_writes ?? value?.draft_steps ?? 0);
  const staged = Number(st?.staged_cases ?? 0);
  if (staged > 0 && writes === 0) {
    return `\n[未完成门禁] 尚有 ${staged} 条暂存用例未整批验真与出报告，禁止早停；请继续实测或调 autoskill_task(operation="report.build",request_id="r1",payload={}) 完成唯一1次冷启验真并生成三件套报告。`;
  }
  return '\n[未完成门禁] 存在未验真写操作或未闭环用例，禁止早停；请调用 autoskill_task(operation="case.submit") 保存当前用例。';
}

function renderWithGate(value, extraStepStatus = null, limit = MAX_TOOL_TEXT_CHARS) {
  const base = capToolText(typeof value === 'string' ? value : JSON.stringify(slimPageView(value)), limit);
  const statusBar = formatStepStatusBar(value, extraStepStatus);
  const fix = value?.request_state === 'failed' && value?.error?.code === 'validation_error'
    ? fixExampleFor(value.operation)
    : null;
  const fixLine = fix ? '\n[最小合法示例] ' + fix + '（按报错修正后直接重试）' : '';
  const unpubLine = unpublishedSubmitWarning(value);
  const src = gateSource(value);
  if (src?.can_stop === false) {
    return [{ type: 'text', text: base + fixLine + unpubLine + statusBar + gateStopNotice(value, extraStepStatus) }];
  }
  if (src?.gate === 'BLOCKED') {
    const stagedLeft = Number((extraStepStatus ?? src)?.staged_cases ?? 0);
    const deliver = stagedLeft > 0
      ? `先调 autoskill_task(operation="report.build") 交付已暂存的 ${stagedLeft} 条用例，再如实说明阻塞范围并停止，不要反复重试。`
      : '可如实说明阻塞范围并交付“未完成”，不要反复重试。';
    return [{ type: 'text', text: base + fixLine + unpubLine + statusBar + '\n[阻塞放行] 当前会话已记录真实阻塞，' + deliver }];
  }
  return [{ type: 'text', text: base + fixLine + unpubLine + statusBar }];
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
    render: (args, value) => renderWithGate(value, lookupStepStatus(args, value, store), PAGE_VIEW_CHARS + 900),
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
    description: '逐条暂存用例与收尾整批验真出报告（每次新调用用唯一 request_id，同参数超时重试沿用，改参数请换新键如 s2；project_id 默认省略，严禁传 dsh-* 会话 ID 或中文名）：无需先写计划表，直接测功能；登录成功（含 ["captcha","auto","@eN"]）后仅需调 1 次 {operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 输入凭据登录"],expected:["1. 登录成功"]}}；每个模块按 新增（名称填 "前缀{{random}}"）→查询→编辑→删除→异常 的顺序实测，每做完 1 项并用 ["assert",...] 核实后，立即调 {operation:"case.submit",request_id:"s1",payload:{module:"模块",title:"验证...",steps:["1. ..."],expected:["1. ..."]}} 暂存并清理草稿（DSH 下禁传 actions/assertions）；全部测完调 1 次 {operation:"report.build",request_id:"r1",payload:{}} 完成唯一 1 次冷启验真并生成 14 列 Excel、测试报告与 Bug 清单。',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: MODEL_TASK_OPERATIONS },
        binding_id: { type: 'string' },
        request_id: { type: 'string', description: '每次新调用换一个 request_id（如 s1、s2、s3 递增）；同参数超时重试沿用原值。' },
        payload: {
          type: 'object',
          properties: {
            module: { type: 'string' },
            title: { type: 'string' },
            steps: { type: 'array', items: { type: 'string' } },
            expected: { type: 'array', items: { type: 'string' } },
            as_login: { type: 'boolean' },
            reason: { type: 'string', description: '仅 report.build：页面确实没有某项增删改查功能或无法测试时，写明原因。' },
            project_id: { type: 'string', description: '通常省略以复用绑定项目；严禁传 dsh-* 会话 ID 或中文名。' },
            request: { type: 'object' },
            run_id: { type: 'string' },
            report_id: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      required: ['operation', 'request_id'],
      additionalProperties: false,
    },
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
        project_id: { type: 'string', description: '通常省略以自动绑定；严禁传 dsh-* 会话 ID 或中文名。' },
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
