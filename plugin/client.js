// DeepSeek Harness client entry, loaded directly without a build step.
// The panel shows autoSkill v3's real state: one data root, its case library, runs, schedules and browser sessions.
window.__ModuleLoader__.load({ id: 'dsh-plugin-autoskill', factory: (require) => {
  const module = { exports: {} };
  const exports = module.exports;
  const React = require('react');
  const h = React.createElement;

  const STYLE = {
    card: { border: '1px solid currentColor', borderRadius: 12, padding: 12, margin: '8px 0', fontSize: 13, overflowWrap: 'anywhere' },
    row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
    button: { font: 'inherit', color: 'inherit', cursor: 'pointer', border: '1px solid currentColor', borderRadius: 7, padding: '4px 9px', background: 'transparent' },
    muted: { opacity: 0.75 },
    pre: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflow: 'auto', fontSize: 12 },
    grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8, margin: '8px 0' },
    stat: { border: '1px solid currentColor', borderRadius: 10, padding: '8px 10px' },
  };
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const list = (value) => Array.isArray(value) ? value : [];
  const message = (error) => error?.message || String(error);
  const button = (text, onClick, disabled = false) => h('button', { type: 'button', style: STYLE.button, onClick, disabled }, text);
  const RUN_STATES = { queued: '排队中', running: '执行中', cancelling: '正在取消', completed: '已完成', cancelled: '已取消', failed: '失败', interrupted: '被中断' };

  function routeUrl(name, query = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    return 'api/autoskill.' + name + (params.size ? '?' + params.toString() : '');
  }

  async function responseJson(response) {
    try { return await response.json(); }
    catch { throw new Error(response.ok ? 'autoSkill 返回了无法识别的响应' : 'autoSkill 服务暂不可用（HTTP ' + response.status + '），请检查插件是否已启用。'); }
  }

  function dashboardOrigin(value, ok) {
    if (!ok) throw new Error(value?.error?.message || value?.error || '无法读取 autoSkill 服务地址');
    const origin = new URL(value.dashboard_origin);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.dashboard_origin) throw new Error('autoSkill 服务地址无效');
    return origin.origin;
  }

  /** Dashboard address plus the v3 tab it should open; the panel iframes it. */
  function navigation(ctx) {
    const routes = new Map([['autoskill-dashboard', 'cases'], ['autoskill-schedules', 'schedules']]);
    const listeners = new Set();
    let host = { origin: null, loading: false, error: null };
    let request = null;
    let disposed = false;
    const emit = () => { for (const fn of listeners) fn(); };
    async function loadHost(current) {
      try {
        const response = await fetch(routeUrl('host'), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([current.controller.signal, AbortSignal.timeout(15000)]) });
        const value = await responseJson(response);
        const origin = dashboardOrigin(value, response.ok);
        if (!disposed && !current.controller.signal.aborted) host = { origin, loading: false, error: null };
      } catch (error) {
        if (!disposed && !current.controller.signal.aborted) host = { origin: null, loading: false, error: message(error) };
      } finally {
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
      open: (tab) => {
        routes.set('autoskill-dashboard', tab);
        emit();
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

  /** One store for the whole panel: state snapshot, in-flight actions and their outcomes. */
  function appStore() {
    let snapshot = { state: null, loading: false, error: null, actions: {} };
    const listeners = new Set();
    const requests = new Set();
    let generation = 0;
    let disposed = false;
    const publish = (patch) => {
      if (disposed) return;
      snapshot = { ...snapshot, ...patch };
      for (const fn of listeners) fn();
    };
    const live = (value) => !disposed && value === generation;

    async function json(name, query, body, signal) {
      const response = await fetch(routeUrl(name, query), {
        method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: body ? signal : AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      });
      const value = await responseJson(response);
      if (!response.ok || value?.ok === false) throw new Error(value?.error?.message || value?.error || 'autoSkill 请求失败（' + response.status + '）');
      return value;
    }

    async function refresh() {
      if (disposed) return;
      const started = generation;
      const controller = new AbortController();
      requests.add(controller);
      publish({ loading: true });
      try {
        const state = await json('state', {}, undefined, controller.signal);
        if (live(started)) publish({ state, loading: false, error: null });
      } catch (error) {
        if (live(started)) publish({ loading: false, error: message(error) });
      } finally { requests.delete(controller); }
    }

    async function act(key, operation, payload) {
      if (disposed || snapshot.actions[key]?.pending) return;
      const started = generation;
      const controller = new AbortController();
      requests.add(controller);
      publish({ actions: { ...snapshot.actions, [key]: { pending: true, operation } } });
      try {
        const result = await json('task', {}, { operation, payload }, controller.signal);
        if (live(started)) publish({ actions: { ...snapshot.actions, [key]: { pending: false, operation, result } } });
      } catch (error) {
        if (live(started)) publish({ actions: { ...snapshot.actions, [key]: { pending: false, operation, error: message(error) } } });
      } finally {
        requests.delete(controller);
        if (live(started)) void refresh();
      }
    }

    return {
      subscribe: (fn) => { listeners.add(fn); void refresh(); return () => listeners.delete(fn); },
      getSnapshot: () => snapshot,
      refresh,
      act,
      reset: () => {
        generation += 1;
        for (const request of requests) request.abort();
        requests.clear();
        publish({ state: null, loading: false, error: null, actions: {} });
        void refresh();
      },
      dispose: () => {
        disposed = true;
        generation += 1;
        for (const request of requests) request.abort();
        requests.clear();
        listeners.clear();
      },
    };
  }

  function useStore(store) {
    return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  }

  function stat(title, value) {
    return h('div', { style: STYLE.stat }, h('div', { style: STYLE.muted }, title), h('div', { style: { fontSize: 18, fontWeight: 600 } }, String(value ?? '-')),);
  }

  function actionNotice(action) {
    if (!action) return null;
    if (action.pending) return h('p', { role: 'status' }, '正在处理…');
    if (action.error) return h('p', { role: 'status' }, action.error);
    const data = action.result || {};
    return h('p', { role: 'status', style: STYLE.muted }, data.run_id ? `已接受：${data.run_id}（${RUN_STATES[data.state] || data.state}）` : '已完成。');
  }

  function reportLinks(runId) {
    return ['excel', 'markdown', 'bugs'].map((format) => h('a', {
      key: format, href: routeUrl('report', { run_id: runId, format }), download: '', style: STYLE.button,
    }, format === 'excel' ? 'Excel' : format === 'markdown' ? '简报' : 'Bug 清单'));
  }

  function Overview({ store, snapshot, nav }) {
    const state = snapshot.state;
    if (!state) return h('div', { style: STYLE.card, role: 'status' }, snapshot.error || '正在读取 autoSkill 状态…',
      snapshot.error ? button('重试', () => { void store.refresh(); }) : null);
    const project = state.project;
    const runAction = snapshot.actions['run.start'];
    const inflight = list(state.inflight);
    return h('div', {},
      h('div', { style: STYLE.card },
        h('div', { style: STYLE.row }, h('strong', {}, project ? project.name : '尚未初始化项目'),
          h('span', { style: STYLE.muted }, state.workspace)),
        project ? h('p', { style: STYLE.muted }, '环境：' + list(project.environments).map((env) => env.name + ' → ' + env.ui_base_url).join('；')) : null,
        h('div', { style: STYLE.grid },
          stat('草稿用例', state.cases?.draft), stat('已验证用例', state.cases?.verified),
          stat('历史运行', state.runs?.total), stat('未关闭 Bug', state.bugs?.open),
          stat('定时巡检', list(state.schedules?.items).length), stat('浏览器会话', list(state.browser?.sessions).length)),
        h('div', { style: STYLE.row },
          button('运行全部用例', () => { void store.act('run.start', 'run.start', { scope: 'all' }); }, runAction?.pending || !state.initialized),
          button('刷新', () => { void store.refresh(); }, snapshot.loading),
          button('打开看板', () => nav.open('cases'))),
        !state.initialized ? h('p', { role: 'status' }, '数据目录里还没有 autoskill.yaml；用 autoskill_task(operation="project.init") 或 CLI 的 autoskill init 建立项目。') : null,
        actionNotice(runAction)),
      inflight.length ? h('div', { style: STYLE.card }, h('strong', {}, '进行中的运行'),
        inflight.map((run) => h('div', { key: run.run_id, style: STYLE.row },
          h('span', {}, `${run.run_id} · ${RUN_STATES[run.state] || run.state}`),
          button('取消', () => { void store.act('cancel:' + run.run_id, 'run.cancel', { run_id: run.run_id }); }, run.state === 'cancelling')))) : null,
      h('div', { style: STYLE.card }, h('strong', {}, '最近运行'),
        list(state.runs?.items).length ? list(state.runs.items).slice(0, 8).map((run) => h('div', { key: run.run_id, style: { marginTop: 8 } },
          h('div', { style: STYLE.row }, h('span', {}, run.run_id), h('span', { style: STYLE.muted },
            `${run.env_name} · 共 ${run.total_cases} · 通过 ${run.pass_count} · 失败 ${run.fail_count} · 受阻 ${run.blocked_count}`)),
          h('div', { style: STYLE.row }, reportLinks(run.run_id)))) : h('p', { style: STYLE.muted }, '还没有运行记录。')),
      h('div', { style: STYLE.card }, h('strong', {}, '定时巡检'),
        h('p', { style: STYLE.muted }, `调度器：${state.schedules?.scheduler?.running ? '运行中' : '未运行'}，每 ${state.schedules?.scheduler?.tick_seconds ?? '-'} 秒检查一次；到期由看板进程自己执行。`),
        list(state.schedules?.items).map((item) => h('div', { key: item.schedule_id, style: { ...STYLE.row, marginTop: 6 } },
          h('span', {}, `${item.env_name} · 每 ${item.interval_min} 分钟 · ${item.scope}`),
          h('span', { style: STYLE.muted }, `下次：${item.next_run_at || '未排期'}`),
          button(item.enabled ? '停用' : '启用', () => { void store.act('toggle:' + item.schedule_id, 'schedule.toggle', { schedule_id: item.schedule_id, enabled: !item.enabled }); }),
          button('删除', () => { void store.act('remove:' + item.schedule_id, 'schedule.remove', { schedule_id: item.schedule_id }); })))));
  }

  function parseEnvelope(block) {
    for (const part of list(block?.content)) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      try {
        const value = JSON.parse(part.text);
        if (object(value) && value.version === 1 && typeof value.operation === 'string') return value;
      } catch { /* text tool output need not be JSON */ }
    }
    return null;
  }

  function ToolCard({ phase, block, toolName }) {
    const result = phase === 'result' ? parseEnvelope(block) : null;
    const operation = result?.operation ?? (toolName === 'autoskill_browser' ? 'browser.' + (block?.args?.args?.[0] ?? 'raw') : undefined);
    const raw = phase === 'result'
      ? list(block.content).map((part) => part.type === 'text' ? part.text : JSON.stringify(part)).join('\n')
      : block?.argsRaw;
    const data = result?.data;
    const facts = [];
    if (object(data)) {
      if (data.run_id) facts.push('运行：' + data.run_id + (data.state ? ' · ' + (RUN_STATES[data.state] || data.state) : ''));
      if (typeof data.total_cases === 'number') facts.push(`共 ${data.total_cases} · 通过 ${data.pass_count} · 失败 ${data.fail_count} · 受阻 ${data.blocked_count}`);
      if (data.url) facts.push('页面：' + data.url);
      if (data.path) facts.push('文件：' + data.path);
      if (data.snapshot) facts.push('快照：' + String(data.snapshot).split('\n').slice(0, 6).join(' / '));
      if (data.schedule_id) facts.push('定时巡检：' + data.schedule_id);
      if (data.bundle) facts.push('导出包：' + data.bundle);
    }
    return h('details', { style: STYLE.card, 'aria-label': 'autoSkill 工具结果' },
      h('summary', {}, operation ? 'autoSkill：' + operation : 'autoSkill 工具结果'),
      h('p', {}, phase === 'preparing' ? '正在准备参数…' : phase === 'start' ? '工具操作进行中…'
        : result?.ok === false ? '未完成：' + (result.error?.message ?? '未知原因') : result ? '已完成' : '工具操作未完成'),
      facts.map((fact) => h('p', { key: fact, style: STYLE.muted }, fact)),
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
        if (node?.kind !== 'command' || node.data.name !== 'autoskill-v3') continue;
        return node.data.outcome?.kind === 'success' ? node.data.outcome.text : undefined;
      }
      return undefined;
    });
    return confirmation ? h('span', { role: 'status', style: { ...STYLE.muted, fontSize: 13, maxInlineSize: '25vw', overflowWrap: 'anywhere' } }, confirmation) : null;
  }

  exports.inject = ['slots', 'layout'];
  exports.apply = (ctx, config = {}) => {
    const port = config.port ?? 8787;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid autoSkill port');
    const loadId = Date.now().toString(36);
    const nav = navigation(ctx);
    const store = appStore();

    const Panel = ({ tab }) => {
      const destination = React.useSyncExternalStore(nav.subscribe, () => nav.route(tab === 'schedules' ? 'autoskill-schedules' : 'autoskill-dashboard'), () => nav.route(tab === 'schedules' ? 'autoskill-schedules' : 'autoskill-dashboard'));
      const host = React.useSyncExternalStore(nav.subscribe, nav.getHostSnapshot, nav.getHostSnapshot);
      const snapshot = useStore(store);
      if (!host.origin) return h('div', { style: STYLE.card, role: 'status' }, host.error || '正在连接 autoSkill 看板…',
        host.error ? button('重试连接', () => { void nav.refreshHost(); }) : null);
      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', gap: 8 } },
        h('div', { style: { flex: '0 0 auto', maxHeight: '45%', overflow: 'auto' } }, h(Overview, { store, snapshot, nav })),
        h('iframe', { src: `${host.origin}/?embed=1&tab=${encodeURIComponent(destination)}&activation=${loadId}`, title: 'autoSkill 看板',
          style: { flex: '1 1 auto', width: '100%', border: 0, display: 'block', minHeight: 320 } }));
    };

    const panels = [['autoskill-dashboard', 'autoSkill 看板', 'cases'], ['autoskill-schedules', 'autoSkill 定时巡检', 'schedules']];
    for (const [key, title, tab] of panels) {
      const Bound = () => h(Panel, { tab });
      const Icon = () => h('span', { 'aria-hidden': true, style: { fontSize: 15 } }, tab === 'schedules' ? '◷' : '▦');
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key }, Bound)), 'autoskill: ' + key);
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: key, order: 30, label: () => title }, Icon)), 'autoskill: nav ' + key);
    }
    for (const key of ['autoskill_read', 'autoskill_task', 'autoskill_browser']) {
      ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key }, ToolCard)), 'autoskill: ' + key);
    }
    ctx.effect(() => ctx.slots.inject('conversation.hero.options', () =>
      ctx.slots.register({ name: 'conversation.hero.options', id: 'autoskill.activation-status' }, ActivationStatus)), 'autoskill: activation status');
    ctx.on('connection/reset', () => { nav.reset(); store.reset(); });
    ctx.effect(() => () => { store.dispose(); nav.dispose(); }, 'autoskill: client lifetime');
  };
  return module.exports;
} });
