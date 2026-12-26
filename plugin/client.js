// DeepSeek Harness client entry, loaded directly without a build step.
window.__ModuleLoader__.load({ id: 'dsh-plugin-autoskill', factory: (require) => {
  const module = { exports: {} };
  const exports = module.exports;
  const React = require('react');
  const h = React.createElement;
  let requestCount = 0;
  const ACTIVE = new Set(['Queued', 'Running', 'Cancelling', 'ready', 'running', 'active', 'leased', 'waiting_execution', 'recovering']);
  const LABELS = {
    Queued: '排队中', Running: '执行中', Cancelling: '正在取消', Pass: '通过', Fail: '失败', Blocked: '受阻', Cancelled: '已取消',
    pending: '待处理', ready: '就绪', running: '进行中', active: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消',
    satisfied: '符合预期', violated: '不符合预期', incomplete: '验证未完成', unknown: '尚未确认', leased: '处理中',
    waiting_execution: '等待执行', recovering: '恢复中', paused: '已暂停', waiting: '等待中', skipped: '已跳过',
    sources: '读取需求', requirements: '整理需求', design: '设计用例', coverage: '检查覆盖', completion: '补全遗漏',
    materialize: '生成可执行用例', execute: '执行测试', diagnose: '分析结果', maintain: '维护用例', knowledge: '沉淀知识', investigate: '核实操作结果',
    publishing: '发布中', done: '已完成', not_generated: '尚未生成', stale_cycle: '当前查看历史周期', reference_missing: '任务引用已不存在',
    mixed: '部分不符合预期', deleted: '执行记录已删除', missing: '未找到执行记录',
    queued: '排队中', awaiting_host: '等待宿主', settled: '已结束', blocked: '阻塞',
    pass: '通过', fail: '失败', not_run: '未执行', NotRun: '未执行', unverified: '未验证', not_applicable: '不适用',
    valid: '有效', invalid: '已失效', generating: '生成中', dispatching: '投递中', delivered: '已送达',
  };
  const STYLE = {
    card: { border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: 8, padding: '8px 12px', margin: '6px 0', fontSize: 'inherit', overflowWrap: 'anywhere' },
    row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
    button: { font: 'inherit', color: 'inherit', cursor: 'pointer', border: '1px solid currentColor', borderRadius: 7, padding: '4px 9px', background: 'transparent' },
    muted: { color: 'var(--dsw-alias-label-secondary, currentColor)', marginBlock: 4 },
    pre: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflow: 'auto', fontSize: 12 },
  };
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const label = (value) => LABELS[value] || value || '未记录';
  const list = (value) => Array.isArray(value) ? value : [];
  const message = (error) => error?.message || String(error);
  const button = (text, onClick, disabled = false) => h('button', { type: 'button', style: STYLE.button, onClick, disabled }, text);

  function routeUrl(name, query = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    return 'api/autoskill.' + name + (params.size ? '?' + params.toString() : '');
  }

  function requestId() {
    requestCount += 1;
    return 'ui-' + Date.now().toString(36) + '-' + requestCount.toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function actionKey(operation, payload) {
    return operation + ':' + (payload.run_id || payload.report_id || payload.binding_id || 'session');
  }

  const receiptKey = (id) => 'receipt:' + id;

  async function responseJson(response) {
    try { return await response.json(); }
    catch {
      throw new Error(response.ok ? 'autoSkill 返回了无法识别的响应' : 'autoSkill 服务暂不可用（HTTP ' + response.status + '），请检查插件是否已启用。');
    }
  }

  function dashboardOrigin(value, ok) {
    if (!ok) throw new Error(value?.error?.message || value?.error || '无法读取 autoSkill 服务地址');
    const origin = new URL(value.dashboard_origin);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.dashboard_origin) throw new Error('autoSkill 服务地址无效');
    return origin.origin;
  }

  function waitForHostRetry(signal) {
    return new Promise((resolve) => {
      if (signal.aborted) { resolve(); return; }
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      const timer = setTimeout(finish, 1000);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  function openBrowserTab(ctx, url) {
    try {
      ctx.sidebarRight.openTab('browser', { params: { url } });
      return null;
    } catch (error) {
      return message(error);
    }
  }

  function navigation(ctx) {
    const routes = new Map([['autoskill-dashboard', 'dashboard']]);
    const listeners = new Set();
    let host = { origin: null, loading: false, error: null };
    let request = null;
    let disposed = false;
    const emit = () => { for (const fn of listeners) fn(); };
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one retry loop that covers every host startup state
    async function loadHost(current) {
      const deadline = AbortSignal.timeout(125000);
      const signal = AbortSignal.any([current.controller.signal, deadline]);
      try {
        while (!signal.aborted) {
          const response = await fetch(routeUrl('host'), { credentials: 'same-origin', cache: 'no-store', signal });
          if (response.status !== 404) {
            const value = await responseJson(response);
            if (value?.code !== 'dashboard_starting' || response.status !== 503) {
              const origin = dashboardOrigin(value, response.ok);
              if (!disposed && !signal.aborted) host = { origin, loading: false, error: null };
              return;
            }
          }
          await waitForHostRetry(signal);
        }
      } catch (error) {
        if (!deadline.aborted && !disposed && !signal.aborted) host = { origin: null, loading: false, error: message(error) };
      } finally {
        if (deadline.aborted && !disposed && !current.controller.signal.aborted) {
          host = { origin: null, loading: false, error: '等待 autoSkill 仪表盘启动超时，请检查插件是否已启用。' };
        }
        if (request === current) { request = null; emit(); }
      }
    }
    function refreshHost() {
      if (disposed) return Promise.resolve();
      if (request) return request.promise;
      const current = { controller: new AbortController(), promise: null };
      request = current;
      host = { origin: null, loading: true, error: null };
      emit();
      current.promise = loadHost(current);
      return current.promise;
    }
    return {
      subscribe: (fn) => {
        listeners.add(fn);
        if (!host.origin && !host.error) void refreshHost();
        return () => listeners.delete(fn);
      },
      route: (key) => routes.get(key),
      getHostSnapshot: () => host,
      refreshHost,
      open: (page) => {
        routes.set('autoskill-dashboard', page);
        emit();
        const origin = host.origin;
        if (origin && !openBrowserTab(ctx, origin + '/#/' + page)) return;
        ctx.layout.selectPanel('autoskill-dashboard');
        if (!host.origin) void refreshHost();
      },
      reset: () => {
        request?.controller.abort();
        request = null;
        host = { origin: null, loading: false, error: null };
        emit();
        if (listeners.size > 0) void refreshHost();
      },
      dispose: () => { disposed = true; request?.controller.abort(); request = null; listeners.clear(); },
    };
  }

  function stateSummary(entity) {
    const state = entity?.state;
    if (!state) return null;
    if (state.scope?.case_id) {
      const verdict = state.current === false ? 'not_run' : state.outcome;
      return ['用例结果：' + label(verdict), state.reason].filter(Boolean).join('；');
    }
    const facts = [['当前阶段', state.phase || state.lifecycle], ['综合结果', state.outcome],
      ['业务验证', state.checks?.business], ['性能', state.checks?.performance], ['质量', state.checks?.quality],
      ['证据', state.evidence], ['报告', state.report], ['投递', state.delivery]];
    if (entity.state_counts) {
      facts.push(['用例结果', ['pass', 'fail', 'not_run'].map((key) => label(key) + ' ' + (entity.state_counts[key] || 0)).join(' · ')]);
    }
    if (state.scope?.historical) facts.push(['历史周期', state.scope.cycle_id], ['当前周期', state.scope.current_cycle_id]);
    return facts.map(([title, value]) => title + '：' + label(value)).join('；');
  }

  function sessionStore(sessionId, retain) {
    let snapshot = { actions: {}, reports: {} };
    const listeners = new Set();
    const requests = new Set();
    let generation = 0;
    let disposed = false;
    const updateRetention = () => retain(store, !disposed && (requests.size > 0
      || Object.values(snapshot.actions).some((item) => ['pending', 'unknown'].includes(item.state))));
    const publish = (patch) => {
      if (disposed) return;
      snapshot = { ...snapshot, ...patch };
      updateRetention();
      for (const fn of listeners) fn();
    };
    const currentGeneration = (value) => !disposed && value === generation;
    async function json(name, query, body, signal) {
      const response = await fetch(routeUrl(name, query), { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
        signal: body ? signal : AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
      const value = await responseJson(response);
      if (!response.ok) throw new Error(value?.error?.message || value?.error || value?.detail || 'autoSkill 请求失败（' + response.status + '）');
      if (!object(value)) throw new Error('autoSkill 返回了无法识别的响应');
      return value;
    }
    async function read(resource, query = {}) {
      const controller = new AbortController();
      requests.add(controller);
      updateRetention();
      try { return await json('read', { session_id: sessionId, resource, ...query }, undefined, controller.signal); }
      finally { requests.delete(controller); updateRetention(); }
    }
    function finishAction(key, action, result) {
      const state = result.request_state || 'unknown';
      const next = { ...action, state, result, error: result.error?.message || null };
      publish({ actions: { ...snapshot.actions, [key]: next } });
      if (state === 'completed' && action.operation === 'report.retry') publish({ reports: { ...snapshot.reports, [action.payload.report_id]: undefined } });
      return next;
    }
    async function command(operation, payload, bindingId) {
      if (disposed) return;
      const key = actionKey(operation, payload);
      const existing = snapshot.actions[key];
      if (existing && ['pending', 'unknown'].includes(existing.state)) return existing;
      const action = { key, operation, payload, binding_id: bindingId, request_id: requestId(), state: 'pending' };
      const controller = new AbortController();
      const startedGeneration = generation;
      requests.add(controller);
      publish({ actions: { ...snapshot.actions, [key]: action } });
      try {
        const result = await json('task', {}, { session_id: sessionId, binding_id: bindingId, operation, payload, request_id: action.request_id }, controller.signal);
        if (!currentGeneration(startedGeneration)) return action;
        return finishAction(key, action, result);
      } catch (error) {
        if (!currentGeneration(startedGeneration)) return action;
        return finishAction(key, action, { request_state: 'unknown', error: { message: message(error) } });
      } finally { requests.delete(controller); updateRetention(); }
    }
    async function queryAction(key) {
      const action = snapshot.actions[key];
      if (disposed || action?.state !== 'unknown' || action.querying) return;
      const startedGeneration = generation;
      publish({ actions: { ...snapshot.actions, [key]: { ...action, querying: true } } });
      try {
        const result = await read('operation', { request_id: action.request_id });
        if (!currentGeneration(startedGeneration)) return;
        if (result.request_state === 'completed' && result.data?.request_state) finishAction(key, action, result.data);
        else publish({ actions: { ...snapshot.actions, [key]: { ...action, error: result.error?.message || '仍未查到操作结果，请稍后再查询。' } } });
      } catch (error) {
        if (currentGeneration(startedGeneration)) publish({ actions: { ...snapshot.actions,
          [key]: { ...action, error: '查询失败：' + message(error) } } });
      }
    }
    async function verifyReport(reportId) {
      if (disposed) return;
      const startedGeneration = generation;
      publish({ reports: { ...snapshot.reports, [reportId]: { state: 'checking' } } });
      try {
        const result = await read('report', { report_id: reportId });
        if (!currentGeneration(startedGeneration)) return;
        const receipt = result.data;
        const ready = result.request_state === 'completed' && receipt?.status === 'ready' && receipt.report_id === reportId
          && receipt.excel && receipt.markdown && receipt.bugs && receipt.sha256 && receipt.markdown_sha256 && receipt.bugs_sha256;
        publish({ reports: { ...snapshot.reports, [reportId]: ready ? { state: 'ready', receipt }
          : { state: 'failed', error: receipt?.error || result.error?.message || '报告尚不可下载，请查看任务状态或重试导出。' } } });
      } catch (error) {
        if (currentGeneration(startedGeneration)) publish({ reports: { ...snapshot.reports, [reportId]: { state: 'failed', error: message(error) } } });
      }
    }
    const store = {
      sessionId, getSnapshot: () => snapshot,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      command, queryAction, verifyReport,
      queryRecorded: (record) => {
        const key = receiptKey(record.request_id);
        if (!snapshot.actions[key]) publish({ actions: { ...snapshot.actions, [key]: {
          key, operation: record.operation, request_id: record.request_id, payload: record, state: 'unknown',
        } } });
        return queryAction(key);
      },
      reset: () => {
        generation += 1;
        for (const request of requests) request.abort();
        requests.clear();
        const actions = {};
        for (const [key, action] of Object.entries(snapshot.actions)) {
          actions[key] = action.state === 'pending' || action.querying ? { ...action, state: 'unknown', querying: false } : action;
        }
        publish({ reports: {}, actions });
      },
      dispose: () => {
        disposed = true;
        generation += 1;
        for (const request of requests) request.abort();
        requests.clear();
        listeners.clear();
        updateRetention();
      },
    };
    return store;
  }

  function useSnapshot(store) {
    return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  }

  function actionNotice(store, action) {
    if (!action) return null;
    return h('div', { role: action.state === 'failed' || action.state === 'unknown' ? 'status' : undefined },
      action.state === 'pending' ? '正在处理…' : action.error || (action.state === 'completed' ? '已确认操作完成。' : '操作结果尚未确认。'),
      action.state === 'unknown' ? button(action.querying ? '正在查询…' : '查询操作结果', () => { void store.queryAction(action.key); }, action.querying) : null);
  }

  function reportLinks(store, reportId, receipt) {
    const formats = [['excel', '下载 Excel'], ['markdown', '下载 Markdown 汇总']];
    if (receipt.bugs && receipt.bugs_sha256) formats.push(['bugs', '下载 Bug 清单']);
    return formats.map(([format, text]) => h('a', {
      key: format, href: routeUrl('report', { session_id: store.sessionId, report_id: reportId, format }), download: '', style: STYLE.button,
    }, text));
  }

  function reportControls(store, snapshot, report, bindingId) {
    const reportId = report.report_id;
    if (!reportId) return null;
    const verified = snapshot.reports[reportId];
    const action = snapshot.actions[actionKey('report.retry', report)];
    return h('div', { key: reportId, style: { marginTop: 8 } },
      h('div', { style: STYLE.row }, h('span', {}, '测试报告：' + reportId),
        verified?.state === 'ready' ? reportLinks(store, reportId, verified.receipt)
          : button(verified?.state === 'checking' ? '正在校验报告…' : '校验并获取报告', () => { void store.verifyReport(reportId); }, verified?.state === 'checking'),
        report.receipt_status === 'failed' || verified?.state === 'failed'
          ? button('重试导出报告', () => { void store.command('report.retry', { report_id: reportId }, bindingId); }, ['pending', 'unknown'].includes(action?.state)) : null),
      verified?.error ? h('p', { role: 'status' }, verified.error) : null, actionNotice(store, action));
  }

  function identityControls(autoskill, snapshot, identity, run) {
    if (identity.host_session_id && identity.host_session_id !== autoskill.store.sessionId) return null;
    const action = snapshot.actions[actionKey('run.cancel', identity)];
    const canCancel = run ? run.can_cancel === true : Boolean(identity.run_id);
    return h('div', {}, h('div', { style: STYLE.row },
      identity.project_id ? button('打开项目', () => autoskill.navigation.open('cases?projects=' + encodeURIComponent(identity.project_id) + '&range=all')) : null,
      identity.run_id ? button('打开执行报告', () => autoskill.navigation.open('runs/' + encodeURIComponent(identity.run_id))) : null,
      identity.run_id && canCancel ? button('取消执行', () => { void autoskill.store.command('run.cancel', { run_id: identity.run_id }, identity.binding_id); },
        ['pending', 'unknown'].includes(action?.state)) : null), actionNotice(autoskill.store, action));
  }

  function parseResult(block) {
    for (const part of list(block?.content)) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      const raw = part.text;
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        // renderWithGate appends "\n[...]" status/gate trailers after the JSON envelope.
        const trailerIdx = raw.indexOf('\n[');
        if (trailerIdx <= 0) continue;
        try {
          value = JSON.parse(raw.slice(0, trailerIdx));
        } catch {
          continue;
        }
      }
      if (object(value) && value.version === 1 && object(value.identity)) {
        const receipt = value.data;
        if (value.operation === 'operation' && receipt?.version === 1 && object(receipt.identity)) return receipt;
        return value;
      }
    }
    return null;
  }

  function toolRecord(phase, block, snapshot) {
    const result = phase === 'result' ? parseResult(block) : null;
    const recorded = object(block?.meta?.autoskill) ? block.meta.autoskill : {};
    const id = result?.request_id || recorded.request_id;
    const lookup = id && snapshot.actions[receiptKey(id)];
    const current = ['completed', 'failed'].includes(lookup?.state) ? lookup.result : result;
    const identity = current?.identity || recorded;
    return { identity, state: current?.request_state || recorded.request_state,
      data: current?.data, error: lookup?.error || current?.error?.message, querying: lookup?.querying,
      operation: current?.operation || recorded.operation, request_id: id,
      raw: phase === 'result' ? list(block.content).map((part) => part.type === 'text' ? part.text : JSON.stringify(part)).join('\n') : block.argsRaw };
  }

  function toolState(phase, state) {
    if (phase === 'preparing') return '正在准备参数…';
    if (phase === 'start') return '工具操作进行中…';
    if (state === 'completed') return '工具操作已完成';
    return state === 'unknown' ? '操作结果尚未确认' : '工具操作未完成';
  }

  function recordedFacts(record, run, runUnavailable) {
    const { identity, data } = record;
    const facts = [];
    if (identity.task_session_id) facts.push('任务：' + identity.task_session_id);
    if (identity.workflow_id) facts.push('工作流：' + identity.workflow_id + (identity.cycle_id ? ' · ' + identity.cycle_id : ''));
    if (identity.run_id) facts.push('执行：' + identity.run_id);
    const entity = object(data?.state) ? data : run;
    if (object(entity?.state)) facts.push(stateSummary(entity));
    else if (run?.status || runUnavailable) facts.push('执行状态：' + label(run?.status || data.state));
    else if (data?.conclusion) facts.push('业务验证：' + label(data.conclusion));
    return facts.map((fact) => h('p', { key: fact, style: STYLE.muted }, fact));
  }

  function recordedRun(record) {
    const runId = record.identity.run_id;
    const data = record.data;
    const run = [data, data?.run, ...list(data?.runs?.items)].find((item) => runId && item?.id === runId && (item.status || object(item.state)));
    if (!run) return null;
    const canCancel = object(run.state) ? ['pending', 'active'].includes(run.state.lifecycle) : ACTIVE.has(run.status);
    return { ...run, can_cancel: run.can_cancel ?? canCancel };
  }

  function receiptControls(store, record) {
    const unknown = record.state === 'unknown';
    return h(React.Fragment, {},
      unknown && record.request_id ? button(record.querying ? '正在查询…' : '查询操作结果', () => {
        void store.queryRecorded({ ...record.identity, operation: record.operation, request_id: record.request_id });
      }, record.querying) : null,
      (unknown || record.state === 'failed') && record.error ? h('p', { role: 'status' }, record.error) : null);
  }

  function ToolCard({ phase, block, toolName, autoskill }) {
    const snapshot = useSnapshot(autoskill.store);
    const record = toolRecord(phase, block, snapshot);
    const { identity, state, raw } = record;
    const run = recordedRun(record);
    const runUnavailable = record.operation === 'run.start' && ['deleted', 'missing'].includes(record.data?.state);
    const target = runUnavailable ? { ...identity, run_id: null, report_id: null } : identity;
    return h('details', { style: STYLE.card, 'aria-label': 'autoSkill 工具结果' },
      h('summary', { style: { cursor: 'pointer' } },
        (toolName === 'autoskill_read' ? '查询' : '测试任务') + ' · ' + toolState(phase, state)),
      identity.project_id ? h('p', { style: STYLE.muted }, '项目：' + identity.project_id) : null,
      recordedFacts(record, run, runUnavailable),
      phase === 'result' ? identityControls(autoskill, snapshot, target, run) : null,
      receiptControls(autoskill.store, record),
      target.report_id ? reportControls(autoskill.store, snapshot, { report_id: target.report_id }, target.binding_id) : null,
      raw ? h('details', {}, h('summary', {}, '查看工具输入与结果'), h('pre', { style: STYLE.pre }, raw)) : null);
  }

  function ActivationStatus({ useConversation }) {
    const confirmation = useConversation(({ activeTargets, views }) => {
      // DSH hides command-only transcripts in an empty conversation.
      if (activeTargets.size > 0) return undefined;
      const chat = views.get('chat');
      if (!chat) return undefined;
      for (let index = chat.order.length - 1; index >= 0; index -= 1) {
        const node = chat.nodes.get(chat.order[index]);
        if (node?.kind !== 'command' || node.data.name !== 'autoskill-use') continue;
        const outcome = node.data.outcome;
        return outcome?.kind === 'success' ? outcome.text : undefined;
      }
      return undefined;
    });
    return confirmation ? h('span', {
      role: 'status', style: { ...STYLE.muted, fontSize: 13, maxInlineSize: '25vw', overflowWrap: 'anywhere' },
    }, confirmation) : null;
  }

  exports.inject = ['slots', 'layout', 'sidebarRight'];
  exports.apply = (ctx) => {
    const nav = navigation(ctx);
    const stores = new Map();
    const unsettled = new Map();
    const collect = new FinalizationRegistry(({ id, ref }) => {
      if (stores.get(id) === ref) stores.delete(id);
    });
    const inject = (sessionId) => {
      let store = stores.get(sessionId)?.deref();
      if (!store) {
        store = sessionStore(sessionId, (current, keep) => {
          if (keep) unsettled.set(sessionId, current);
          else if (unsettled.get(sessionId) === current) unsettled.delete(sessionId);
        });
        const ref = new WeakRef(store);
        stores.set(sessionId, ref);
        collect.register(store, { id: sessionId, ref });
      }
      return { autoskill: { store, navigation: nav } };
    };
    const panels = [['autoskill-dashboard', 'autoSkill 仪表盘', 'dashboard']];
    const openTab = (url) => openBrowserTab(ctx, url);
    for (const [key, title, page] of panels) {
      const Panel = () => {
        const destination = React.useSyncExternalStore(nav.subscribe, () => nav.route(key), () => nav.route(key));
        const host = React.useSyncExternalStore(nav.subscribe, nav.getHostSnapshot, nav.getHostSnapshot);
        if (!host.origin) return h('div', { style: STYLE.card, role: 'status' }, host.error || '正在连接 autoSkill 仪表盘…',
          host.error ? button('重试连接', () => { void nav.refreshHost(); }) : null);
        const target = host.origin + '/#/' + destination;
        return h('section', { style: { ...STYLE.card, padding: 16, margin: 16, maxWidth: 720 } },
          h('h2', { style: { margin: '0 0 8px', fontSize: 18 } }, title),
          h('p', { style: STYLE.muted }, '请在右侧栏的 DSH Browser 中查看仪表盘；若未打开，可使用下面的备用入口。'),
          h('div', { style: STYLE.row },
            h('a', {
              href: target, target: '_blank', rel: 'noopener noreferrer',
              style: { ...STYLE.button, textDecoration: 'none', display: 'inline-block' },
            }, '在浏览器新标签页打开'),
            button('重新检查连接', () => { void nav.refreshHost(); })),
          h('p', { style: STYLE.muted }, '地址：' + target));
      };
      const Icon = () => {
        const host = React.useSyncExternalStore(nav.subscribe, nav.getHostSnapshot, nav.getHostSnapshot);
        const iconRef = React.useRef(null);
        const hostRef = React.useRef(host);
        const [pending, setPending] = React.useState(false);
        hostRef.current = host;
        React.useEffect(() => {
          if (!pending) return;
          if (host.origin) {
            setPending(false);
            if (openTab(host.origin + '/#/' + page)) ctx.layout.selectPanel(key);
          } else if (host.error) {
            setPending(false);
            ctx.layout.selectPanel(key);
          }
        }, [pending, host.origin, host.error, key, page]);
        React.useLayoutEffect(() => {
          const button = iconRef.current?.closest('button');
          if (!button) return undefined;
          const onClick = (event) => {
            const current = hostRef.current;
            if (!current.origin) {
              if (current.error) return;
              event.preventDefault();
              event.stopPropagation();
              setPending(true);
              return;
            }
            if (openTab(current.origin + '/#/' + page)) return;
            event.preventDefault();
            event.stopPropagation();
          };
          button.addEventListener('click', onClick, true);
          return () => button.removeEventListener('click', onClick, true);
        }, [page]);
        return h('svg', {
          ref: iconRef,
          'aria-hidden': true, width: 18, height: 18, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        }, h('path', { d: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z' }));
      };
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key }, Panel)), 'autoskill: ' + key);
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: key, order: 30, label: () => title }, Icon)), 'autoskill: nav ' + key);
    }
    for (const key of ['autoskill_read', 'autoskill_task']) ctx.effect(() => ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key, inject }, ToolCard)), 'autoskill: ' + key);
    ctx.effect(() => ctx.slots.inject('conversation.hero.options', () =>
      ctx.slots.register({ name: 'conversation.hero.options', id: 'autoskill.activation-status' }, ActivationStatus)), 'autoskill: activation status');
    ctx.on('connection/reset', () => { nav.reset(); for (const ref of stores.values()) ref.deref()?.reset(); });
    ctx.effect(() => () => {
      for (const ref of stores.values()) ref.deref()?.dispose();
      unsettled.clear();
      stores.clear();
      nav.dispose();
    }, 'autoskill: client lifetime');
  };
  return module.exports;
} });
