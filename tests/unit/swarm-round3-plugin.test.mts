import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { attachContext } from '../../plugin/host-context.mts';
import { mergeLifecycleState } from '../../plugin/host-journal.mts';
import { HostService } from '../../plugin/host-service.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import { resetPluginTelemetryStateForTest } from '../../plugin/telemetry.mts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function isVNode(value: unknown): value is VNode {
  return Boolean(value && typeof value === 'object' && 'type' in value && 'props' in value && 'children' in value);
}

function collectNodes(node: unknown, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  if (!isVNode(node)) return out;
  out.push(node);
  for (const child of node.children) collectNodes(child, out);
  return out;
}

function nodeText(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isVNode(node)) return node.children.map(nodeText).join('');
  return '';
}

function loadClientToolCard(): (props: {
  phase: string;
  block: Record<string, unknown>;
  toolName: string;
  autoskill: {
    store: {
      sessionId: string;
      getSnapshot: () => { actions: Record<string, unknown>; reports: Record<string, unknown> };
      subscribe: () => () => void;
      command: () => Promise<void>;
      queryAction: () => Promise<void>;
      queryRecorded: () => Promise<void>;
      verifyReport: () => Promise<void>;
    };
    navigation: { open: (page: string) => void };
  };
}) => VNode {
  const source = readFileSync(join(REPO_ROOT, 'plugin', 'client.js'), 'utf8');
  const registered = new Map<string, (props: Record<string, unknown>) => VNode>();
  const reactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
      type,
      props: props ?? {},
      children,
    }),
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => [initial, () => undefined],
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
  };
  const loaded: { exportsObj: { apply?: (ctx: Record<string, unknown>) => void } | null } = {
    exportsObj: null,
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry: { factory: (req: (id: string) => unknown) => { apply?: (ctx: Record<string, unknown>) => void } }) {
          loaded.exportsObj = entry.factory((id: string) => {
            if (id === 'react') return reactStub;
            throw new Error(`Unexpected require in client.js: ${id}`);
          });
        },
      },
    },
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    FinalizationRegistry,
    WeakRef,
    setTimeout,
    clearTimeout,
    fetch: async () => {
      throw new Error('fetch should not be called in parseResult test');
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'plugin/client.js' });
  const apply = loaded.exportsObj?.apply;
  assert.ok(apply, 'Expected plugin/client.js to register exports.apply');
  const ctx = {
    effect: (fn: () => unknown) => fn(),
    on: () => undefined,
    layout: { selectPanel: () => undefined },
    sidebarRight: { openTab: () => undefined },
    slots: {
      inject: (_slot: string, fn: () => unknown) => fn(),
      register: (meta: { name: string; key?: string }, comp: (props: Record<string, unknown>) => VNode) => {
        if (meta.name === 'tool.call.toolview' && meta.key) registered.set(meta.key, comp);
        return () => undefined;
      },
    },
  };
  apply(ctx);
  const card = registered.get('autoskill_task');
  assert.ok(card, 'Expected autoskill_task ToolCard registration');
  return card as unknown as ReturnType<typeof loadClientToolCard>;
}

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-r3-plugin-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function readTelemetryLines(root: string): Array<Record<string, unknown>> {
  const dir = join(root, '.local', 'telemetry');
  if (!existsSync(dir)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const text = readFileSync(join(dir, name), 'utf8').trim();
    if (!text) continue;
    for (const line of text.split('\n')) {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return rows;
}

void describe('Swarm round 3 plugin bug regressions', () => {
  void it('client.js parses JSON envelopes followed by renderWithGate trailers', () => {
    const ToolCard = loadClientToolCard();
    const opened: string[] = [];
    const autoskill = {
      store: {
        sessionId: 'host-1',
        getSnapshot: () => ({ actions: {}, reports: {} }),
        subscribe: () => () => undefined,
        command: async () => undefined,
        queryAction: async () => undefined,
        queryRecorded: async () => undefined,
        verifyReport: async () => undefined,
      },
      navigation: { open: (page: string) => { opened.push(page); } },
    };

    const trailers = [
      '\n[步骤状态] 项目:proj-1 | 阶段:EXECUTING | 用例库:1条 | 未入库写操作:0 | 浏览器:开启 | 下一步:继续',
      '\n[回放] 已入库并通过冷启回放',
      '\n[交付] 已生成三件套报告',
      '\n[未入库告警] published_ids 为空',
      '\n[最小合法示例] {"operation":"case.submit"}',
      '\n[未完成门禁] 本条操作还没保存',
      '\n[阻塞放行] 当前会话已记录真实阻塞',
    ];

    for (const trailer of trailers) {
      const envelope = {
        version: 1,
        operation: 'run.start',
        request_id: 'req-ok',
        request_state: 'completed',
        identity: {
          host_session_id: 'host-1',
          project_id: 'proj-1',
          task_session_id: 'task-1',
          run_id: 'run-1',
          binding_id: 'bind-1',
        },
        data: { state: 'deleted' },
      };
      const tree = ToolCard({
        phase: 'result',
        toolName: 'autoskill_task',
        block: { content: [{ type: 'text', text: JSON.stringify(envelope) + trailer }] },
        autoskill,
      });
      const text = nodeText(tree);
      assert.match(text, /工具操作已完成/, `expected completed state for trailer ${trailer}`);
      assert.match(text, /执行状态：执行记录已删除/, `expected runUnavailable state for trailer ${trailer}`);
      const buttons = collectNodes(tree).filter((n) => n.type === 'button').map(nodeText);
      assert.ok(!buttons.includes('打开执行报告'), `runUnavailable should suppress run button for ${trailer}`);
      assert.ok(buttons.includes('打开项目'), `project button should render for ${trailer}`);
    }

    const failedEnvelope = {
      version: 1,
      operation: 'case.submit',
      request_id: 'req-fail',
      request_state: 'failed',
      identity: { host_session_id: 'host-1', project_id: 'proj-1' },
      data: null,
      error: { code: 'validation_error', message: '缺少断言 expected' },
    };
    const failedTree = ToolCard({
      phase: 'result',
      toolName: 'autoskill_task',
      block: {
        content: [{
          type: 'text',
          text: JSON.stringify(failedEnvelope)
            + '\n[最小合法示例] {"operation":"case.submit"}'
            + '\n[步骤状态] 项目:proj-1',
        }],
      },
      autoskill,
    });
    const statusTexts = collectNodes(failedTree)
      .filter((n) => n.props.role === 'status')
      .map(nodeText);
    assert.deepEqual(statusTexts, ['缺少断言 expected']);

    const wrappedOperation = {
      version: 1,
      operation: 'operation',
      request_id: null,
      request_state: 'completed',
      identity: { host_session_id: 'host-1', project_id: 'outer-proj' },
      data: {
        version: 1,
        operation: 'run.start',
        request_id: 'req-inner',
        request_state: 'completed',
        identity: { host_session_id: 'host-1', project_id: 'inner-proj', run_id: 'run-99' },
        data: { id: 'run-99', status: 'Running' },
      },
    };
    const opTree = ToolCard({
      phase: 'result',
      toolName: 'autoskill_read',
      block: { content: [{ type: 'text', text: JSON.stringify(wrappedOperation) + '\n[步骤状态] 项目:inner-proj' }] },
      autoskill,
    });
    assert.match(nodeText(opTree), /项目：inner-proj/);
    assert.ok(collectNodes(opTree).some((n) => n.type === 'button' && nodeText(n) === '取消执行'));

    const nonJsonTree = ToolCard({
      phase: 'result',
      toolName: 'autoskill_task',
      block: { content: [{ type: 'text', text: 'plain text\n[步骤状态] 项目:x' }, { type: 'text', text: '\n[leading]' }] },
      autoskill,
    });
    assert.match(nodeText(nonJsonTree), /工具操作未完成/);
    assert.deepEqual(opened, []);
  });

  void it('host-tools preserves full single-case run details when query.case is provided without full:true', async () => {
    const runEnvelope = {
      version: 1,
      resource: 'run',
      request_id: null,
      request_state: 'completed',
      identity: { host: 'dsh', host_session_id: 'host-run', project_id: 'proj-run', run_id: 'run-1' },
      data: {
        id: 'run-1',
        run_id: 'run-1',
        status: 'Pass',
        results: [{
          id: 'res-1',
          case_id: 'TC-01',
          status: 'Pass',
          outcome: 'pass',
          detail: {
            assertions: [{ name: 'status === 200', passed: true }],
            steps: [{ action: 'click', target: '@e1', status: 'pass' }],
          },
        }],
      },
    };
    const readTool = toolDefinitions(
      { read: async () => runEnvelope, task: async () => ({}), browser: async () => ({}) },
      { get: () => ({ measure: () => ({ totalTokens: 0 }) }) },
    ).find((t) => t.name === 'autoskill_read');
    assert.ok(readTool);
    const agent = { session: { id: 'host-run', requestContext: () => ({ contextWindow: 128000 }) } };

    const detailArgs = { resource: 'run', query: { run_id: 'run-1', case: 'result:res-1' } };
    const detailVal = await readTool.execute(detailArgs, { agent });
    const detailText = readTool.output.render(detailArgs, structuredClone(detailVal))[0]!.text;
    const detailParsed = JSON.parse(detailText) as {
      data: { compact?: boolean; passed_cases?: string[]; results?: Array<{ detail?: { assertions?: unknown[]; steps?: unknown[] } }> };
    };
    assert.equal(detailParsed.data.compact, undefined);
    assert.equal(detailParsed.data.passed_cases, undefined);
    assert.deepEqual(detailParsed.data.results?.[0]?.detail?.assertions, [{ name: 'status === 200', passed: true }]);
    assert.deepEqual(detailParsed.data.results?.[0]?.detail?.steps, [{ action: 'click', target: '@e1', status: 'pass' }]);

    const listArgs = { resource: 'run', query: { run_id: 'run-1' } };
    const listVal = await readTool.execute(listArgs, { agent });
    const listText = readTool.output.render(listArgs, structuredClone(listVal))[0]!.text;
    const listParsed = JSON.parse(listText) as { data: { compact?: boolean; passed_cases?: string[] } };
    assert.equal(listParsed.data.compact, true);
    assert.deepEqual(listParsed.data.passed_cases, ['TC-01']);

    const blankCaseArgs = { resource: 'run', query: { run_id: 'run-1', case: '   ' } };
    const blankCaseVal = await readTool.execute(blankCaseArgs, { agent });
    const blankCaseText = readTool.output.render(blankCaseArgs, structuredClone(blankCaseVal))[0]!.text;
    const blankCaseParsed = JSON.parse(blankCaseText) as { data: { compact?: boolean; passed_cases?: string[] } };
    assert.equal(blankCaseParsed.data.compact, true);
    assert.deepEqual(blankCaseParsed.data.passed_cases, ['TC-01']);
  });

  void it('HostService syncBrowserContextOnBinding switches projectId across explicit bindings and clears stale project on projectless binding change', async () => {
    await withTempDir(async (dir) => {
      let currentBindings: Array<Record<string, unknown>> = [
        { id: 'b-A', project_id: 'proj-A', task_session_id: 't-A' },
        { id: 'b-B', project_id: 'proj-B', task_session_id: 't-B' },
        { id: 'b-C', project_id: 'proj-C', task_session_id: 't-C' },
        { id: 'b-D', task_session_id: 't-D' },
      ];
      let nextBindingPutResponse: Record<string, unknown> = {
        binding: { id: 'b-B', project_id: 'proj-B', task_session_id: 't-B' },
      };
      let nextSelectResponse: Record<string, unknown> = {
        selection: { binding_id: 'b-C' },
      };
      const stubFetch: typeof globalThis.fetch = async (input) => {
        const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(href);
        if (url.pathname === '/api/host/context') {
          return new Response(JSON.stringify({
            binding: currentBindings[0],
            bindings: { items: currentBindings },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/api/host/bindings') {
          return new Response(JSON.stringify(nextBindingPutResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/api/host/bindings/select') {
          return new Response(JSON.stringify(nextSelectResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url.toString()}`);
      };

      const svc = new HostService({
        origin: 'http://127.0.0.1:0',
        workspace: dir,
        fetch: stubFetch,
      });

      svc.rememberBrowser('s-switch', 'browser-1', 'proj-A', false, true);
      const putRes = await svc.task('s-switch', {
        operation: 'binding.put',
        request_id: 'bind-put-b',
        payload: { binding_id: 'b-B', project_id: 'proj-B', task_session_id: 't-B' },
      });
      assert.equal(putRes.request_state, 'completed');
      const afterPut = svc.browserContext.get('s-switch');
      assert.equal(afterPut?.projectId, 'proj-B');
      assert.equal(afterPut?.project_id, 'proj-B');
      assert.equal(afterPut?.bindingId, 'b-B');
      assert.equal(afterPut?.taskSessionId, 't-B');
      assert.equal(afterPut?.explicitProject, true);

      const selCRes = await svc.task('s-switch', {
        operation: 'binding.select',
        request_id: 'bind-sel-c',
        payload: { binding_id: 'b-C' },
      });
      assert.equal(selCRes.request_state, 'completed');
      const reqAfterC = svc.buildBrowserRequest('s-switch', { args: ['snapshot'] });
      assert.equal(reqAfterC.projectId, 'proj-C');
      assert.equal(svc.browserContext.get('s-switch')?.bindingId, 'b-C');

      currentBindings = [{ id: 'b-D', task_session_id: 't-D' }];
      nextSelectResponse = { selection: { binding_id: 'b-D' } };
      nextBindingPutResponse = {};
      const selDRes = await svc.task('s-switch', {
        operation: 'binding.select',
        request_id: 'bind-sel-d',
        payload: { binding_id: 'b-D' },
      });
      assert.equal(selDRes.request_state, 'completed');
      const afterD = svc.browserContext.get('s-switch');
      assert.equal(afterD?.bindingId, 'b-D');
      assert.equal(afterD?.projectId, undefined);
      assert.equal(afterD?.project_id, undefined);
      assert.equal(afterD?.explicitProject, undefined);
    });
  });

  void it('mergeLifecycleState ignores null/undefined/empty design_version while keeping explicit stale checks', () => {
    const base = {
      project_id: 'proj-lc',
      design_version: 2,
      design_hash: 'hash-v2',
      frozen_case_ids: ['TC-1', 'TC-2'],
    };

    for (const emptyVer of [null, undefined, '', '   ']) {
      const merged = mergeLifecycleState(base, {
        project_id: 'proj-lc',
        replace_frozen_case_ids: true,
        design_version: emptyVer,
        frozen_case_ids: ['TC-3'],
      });
      assert.deepEqual(merged?.frozen_case_ids, ['TC-3'], `version ${JSON.stringify(emptyVer)} must not be coerced to 0`);
      assert.equal(merged?.design_version, 2);
      assert.equal(merged?.design_hash, 'hash-v2');
    }

    for (const staleVer of [1, 0, '1']) {
      const stale = mergeLifecycleState(base, {
        project_id: 'proj-lc',
        replace_frozen_case_ids: true,
        design_version: staleVer,
        design_hash: 'hash-stale',
        frozen_case_ids: ['TC-OLD'],
      });
      assert.deepEqual(stale?.frozen_case_ids, ['TC-1', 'TC-2'], `stale version ${JSON.stringify(staleVer)} must be rejected`);
      assert.equal(stale?.design_version, 2);
      assert.equal(stale?.design_hash, 'hash-v2');
    }
  });

  void it('routes plugin telemetry and offloaded artifacts into service.workspace instead of default workspace', async () => {
    await withTempDir(async (dir) => {
      const savedEnv = {
        AUTOSKILL_WORKSPACE: process.env.AUTOSKILL_WORKSPACE,
        AUTOSKILL_TELEMETRY_PATH: process.env.AUTOSKILL_TELEMETRY_PATH,
        AUTOSKILL_TELEMETRY_FILE: process.env.AUTOSKILL_TELEMETRY_FILE,
      };
      delete process.env.AUTOSKILL_WORKSPACE;
      delete process.env.AUTOSKILL_TELEMETRY_PATH;
      delete process.env.AUTOSKILL_TELEMETRY_FILE;
      resetPluginTelemetryStateForTest();
      try {
        const ws = join(dir, 'custom-workspace');
        mkdirSync(ws, { recursive: true });
        const hugeEnvelope = {
          version: 1,
          operation: 'coverage.gaps',
          request_id: 'big-1',
          request_state: 'completed',
          identity: { host: 'dsh', host_session_id: 'sess-ws', project_id: 'proj-ws' },
          data: { blob: 'x'.repeat(40_000) },
        };
        const taskTool = toolDefinitions(
          {
            workspace: ws,
            read: async () => {
              throw new Error('boom-read');
            },
            task: async () => hugeEnvelope,
            browser: async () => ({ ok: true }),
          },
          { get: () => ({ measure: () => ({ totalTokens: 0 }) }) },
        );
        const taskDef = taskTool.find((t) => t.name === 'autoskill_task')!;
        const readDef = taskTool.find((t) => t.name === 'autoskill_read')!;
        const agent = { session: { id: 'sess-ws', requestContext: () => ({ contextWindow: 128000 }) } };

        const taskArgs = { operation: 'coverage.gaps', request_id: 'big-1', payload: { full: true } };
        const val = await taskDef.execute(taskArgs, { agent });
        const rendered = taskDef.output.render(taskArgs, structuredClone(val))[0]!.text;
        const parsed = JSON.parse(rendered) as { artifact_ref?: string; truncated?: boolean };
        assert.equal(parsed.truncated, true);
        assert.ok(parsed.artifact_ref, 'expected artifact_ref on oversized full payload');
        const artifactPath = join(ws, '.local', 'telemetry', parsed.artifact_ref);
        assert.equal(existsSync(artifactPath), true, `expected offloaded artifact under ${ws}: ${artifactPath}`);

        await assert.rejects(
          readDef.execute({ resource: 'context' }, { agent }),
          /boom-read/,
        );

        const hook = attachContext(
          { on: (_event, cb) => cb },
          {
            workspace: ws,
            context: async () => ({
              status: 'active',
              binding: { id: 'b-ws', project_id: 'proj-ws', task_session_id: 't-ws' },
              summary: { phase: 'EXECUTING', can_stop: true },
            }),
          },
        ) as (
          input: { agent: Record<string, unknown>; turn: number; signal: AbortSignal },
          next: () => Promise<{ kind: string; messages: unknown[] }>,
        ) => Promise<{ messages: unknown[] }>;
        await hook(
          {
            agent: {
              session: {
                id: 'sess-ws',
                surface: { nodes: [] },
                eventAt: () => null,
              },
            },
            turn: 1,
            signal: new AbortController().signal,
          },
          async () => ({ kind: 'accept', messages: [] }),
        );

        const rows = readTelemetryLines(ws);
        assert.ok(rows.some((r) => r.tool === 'autoskill_task' && r.artifact_ref === parsed.artifact_ref), 'expected task telemetry row in service.workspace');
        assert.ok(rows.some((r) => r.tool === 'autoskill_read' && r.ok === false), 'expected failed read telemetry row in service.workspace');
        assert.ok(rows.some((r) => r.tool === 'host.pre_step_context' && r.operation === 'agent/pre-step'), 'expected pre-step context telemetry row in service.workspace');
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) Reflect.deleteProperty(process.env, k);
          else process.env[k] = v;
        }
        resetPluginTelemetryStateForTest();
      }
    });
  });
});
