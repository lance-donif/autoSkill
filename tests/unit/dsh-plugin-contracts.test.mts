import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerCommands } from '../../plugin/host-commands.mts';
import {
  compactionCheckpoint,
  LIFECYCLE_CHECKPOINT_FIELDS,
  simulateCompactionRecovery,
} from '../../plugin/host-compaction.mts';
import { attachContext, contextText } from '../../plugin/host-context.mts';
import {
  ALLOWED_BROWSER_COMMANDS as OPS_ALLOWED_BROWSER_COMMANDS,
  validateBrowserCommandArgs,
} from '../../plugin/host-operations.mts';
import {
  ALLOWED_BROWSER_COMMANDS as TOOLS_ALLOWED_BROWSER_COMMANDS,
  toolDefinitions,
} from '../../plugin/host-tools.mts';
import { parseRenderedJsonBody } from '../support/dsh-assertions.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

void describe('DSH plugin contracts, diag allowlist, knowledge schema & rich error rendering', () => {
  void it('shares a single ALLOWED_BROWSER_COMMANDS source of truth with diag enabled end-to-end', async () => {
    assert.strictEqual(TOOLS_ALLOWED_BROWSER_COMMANDS, OPS_ALLOWED_BROWSER_COMMANDS);
    assert.ok(OPS_ALLOWED_BROWSER_COMMANDS.includes('diag'));
    assert.doesNotThrow(() => validateBrowserCommandArgs(['diag']));
    assert.doesNotThrow(() => validateBrowserCommandArgs(['diag', '--recent', '10']));

    await withTempWorkspace(async (root) => {
      const srv = await startTestServer(root);
      try {
        const res = await srv.request('/api/browser/raw', {
          method: 'POST',
          headers: {
            'x-autoskill-host': 'dsh',
            'x-autoskill-host-session': 'dsh-diag-contract',
          },
          body: { args: ['diag'], session: 'diag-contract-sess' },
        });
        assert.equal(res.status, 400);
        const resJson = res.json as Record<string, unknown>;
        assert.notEqual(resJson.code, 'validation_error');
        assert.doesNotMatch(String(resJson.error || ''), /不支持的浏览器命令/);
        assert.match(String(resJson.error || ''), /没有运行中的浏览器/);
      } finally {
        await srv.close();
      }
    });
  });

  void it('documents knowledge.upsert fields and removes scope.set-only wording on file in autoskill_task schema', () => {
    const defs = toolDefinitions({ read: async () => ({}), task: async () => ({}), browser: async () => ({}) }, null);
    const taskTool = defs.find((d) => d.name === 'autoskill_task');
    assert.ok(taskTool);
    assert.match(taskTool.description, /knowledge\.upsert/);

    const props = (taskTool.parameters.properties.payload?.properties ?? {}) as Record<string, { type?: string; description?: string }>;
    for (const field of ['content', 'title', 'route', 'kind', 'file']) {
      assert.ok(props[field], `missing payload property: ${field}`);
      assert.equal(props[field].type, 'string');
      assert.match(String(props[field].description || ''), /knowledge\.upsert/);
    }
    assert.doesNotMatch(String(props.file?.description || ''), /^仅 scope\.set/);
    assert.match(String(props.file?.description || ''), /scope\.set/);
  });

  void it('accepts both empty and inline task prompt text on /autoskill-use command', async () => {
    interface InjectedMsg { source: { form: string }; content: Array<{ text: string }> }
    interface RegisteredCmd {
      name: string;
      handler: (arg: { agent: { inject: (msg: InjectedMsg) => void }; rawInput: string; signal: AbortSignal }) => Promise<{ kind: string }>;
    }
    let registered: RegisteredCmd | null = null;
    const ctx = {
      effect: (fn: () => void) => fn(),
      commands: { register: (def: RegisteredCmd) => { registered = def; } },
      workingDirectory: { ensure: async () => 'C:/mock/workspace' },
      skills: {
        get: async (name: string) => ({
          name,
          content: '# autoSkill Instructions',
          invocation: { userInvocable: true },
        }),
      },
    };
    registerCommands(ctx);
    assert.ok(registered);
    const cmd = registered as RegisteredCmd;
    assert.equal(cmd.name, 'autoskill-use');

    const emptyInjected: InjectedMsg[] = [];
    const emptyRes = await cmd.handler({
      agent: { inject: (msg: InjectedMsg) => emptyInjected.push(msg) },
      rawInput: '   ',
      signal: new AbortController().signal,
    });
    assert.equal(emptyRes.kind, 'success');
    assert.equal(emptyInjected.length, 1);
    assert.equal(emptyInjected[0]?.content[0]?.text, '# autoSkill Instructions');

    const inlineInjected: InjectedMsg[] = [];
    const prompt = '帮我冒烟测一下这个后台：https://admin.example.test/console';
    const inlineRes = await cmd.handler({
      agent: { inject: (msg: InjectedMsg) => inlineInjected.push(msg) },
      rawInput: `  ${prompt}  `,
      signal: new AbortController().signal,
    });
    assert.equal(inlineRes.kind, 'success');
    assert.equal(inlineInjected.length, 2);
    assert.equal(inlineInjected[0]?.source.form, 'instructions');
    assert.equal(inlineInjected[1]?.source.form, 'task');
    assert.equal(inlineInjected[1]?.content[0]?.text, prompt);
  });

  void it('retains bounded site_quirks (<=300 chars) across compaction checkpoint and host context', async () => {
    assert.ok(LIFECYCLE_CHECKPOINT_FIELDS.includes('site_quirks'));

    const longQuirk = '登录后顶部弹出公告遮罩需点“知道了”；二级业务页位于 iframe[src*="orders"] 内；'.repeat(10);
    assert.ok(longQuirk.length > 320);

    const cp = compactionCheckpoint({
      project_id: 'proj-admin',
      task_id: 'task-1',
      phase: 'EXECUTING',
      site_quirks: longQuirk,
    });
    assert.ok(cp && typeof cp.site_quirks === 'string' && cp.site_quirks.length > 0);
    assert.ok(cp.site_quirks.length <= 300, `expected <= 300 chars, got ${cp.site_quirks.length}`);

    const sim = simulateCompactionRecovery({
      project_id: 'proj-admin',
      task_id: 'task-1',
      phase: 'EXECUTING',
      site_quirks: '登录弹窗需先点知道了关闭遮罩；/admin/password 为已知 0 字节下载缺陷',
    }, { tier: '128k' });
    assert.match(String(sim.projected?.site_quirks ?? ''), /登录弹窗/);
    assert.match(sim.recoveryText, /site_quirks/);
    assert.match(sim.recoveryText, /登录弹窗/);

    const rendered = contextText({
      host_session_id: 'host-1',
      status: 'active',
      binding: { id: 'b1', project_id: 'proj-admin', task_session_id: 'task-1' },
      summary: { phase: 'EXECUTING', can_stop: true },
      site_quirks: 'iframe 切换前需等待顶部标签加载完成',
    }, undefined, { resume: false });
    assert.match(rendered, /site_quirks/);
    assert.match(rendered, /iframe 切换前需等待/);

    type HookMsg = { content: Array<{ text: string }> };
    type HookFn = (input: { agent: unknown; turn: number; signal: AbortSignal }, next: () => Promise<{ kind: string; messages: HookMsg[] }>) => Promise<{ messages: HookMsg[] }>;
    const agent = { session: { surface: { nodes: [] as Array<{ type: string; data: unknown }> }, eventAt: (node: unknown) => node } };
    let currentQuirk = '旧坑点：公告弹窗遮挡菜单';
    const hook = attachContext(
      { on: (_, cb) => cb },
      {
        context: async () => ({
          host_session_id: 'host-2',
          status: 'active',
          binding: { id: 'b2', project_id: 'proj-admin' },
          summary: { phase: 'EXECUTING', can_stop: true },
          site_quirks: currentQuirk,
        }),
      },
    ) as HookFn;
    const first = (await hook({ agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))).messages;
    assert.match(first[0]?.content[0]?.text ?? '', /旧坑点/);
    agent.session.surface.nodes.push({ type: 'user/message', data: first[0] });
    currentQuirk = '新坑点：导出按钮在二次确认弹窗后触发';
    const second = (await hook({ agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))).messages;
    assert.equal(second.length, 1);
    assert.match(second[0]?.content[0]?.text ?? '', /新坑点/);
  });

  void it('groups design.review validation errors by category/code instead of blindly truncating to 6', async () => {
    const issues = [
      ...Array.from({ length: 5 }, (_, i) => ({
        severity: 'error',
        code: 'MISSING_NEGATIVE_BRANCH',
        category: 'branch_quota',
        feature_id: `F0${i + 1}`,
        message: `缺少负例分支 F0${i + 1}`,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        severity: 'error',
        code: 'VAGUE_EXPECTED',
        category: 'oracle_quality',
        case_id: `TC-0${i + 1}`,
        message: `预期文案过于宽泛 TC-0${i + 1}`,
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        severity: 'error',
        code: 'DUPLICATE_SCENARIO',
        category: 'dedup',
        scenario_id: `S0${i + 1}`,
        message: `重复场景 S0${i + 1}`,
      })),
      {
        severity: 'error',
        code: 'UNCOVERED_IFRAME_CONTROL',
        category: 'coverage',
        feature_id: 'F99',
        message: 'iframe 表单控件尚未覆盖',
      },
    ];
    const response = {
      version: 1,
      ok: true,
      operation: 'design.review',
      request_id: 'rev-fail-1',
      request_state: 'completed',
      identity: { host: 'dsh', host_session_id: 'sess-1', project_id: 'proj-1' },
      data: {
        approved: false,
        phase: 'REVIEWING',
        validation: { issues },
        branch_quota: { gap_list: [{ route_pattern: '/orders', missing: ['negative_case'] }] },
      },
    };
    const agent = { session: { id: 'sess-1', requestContext: () => ({ contextWindow: 128000 }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens: 0 }) }) };
    const taskTool = toolDefinitions({ read: async () => ({}), task: async () => response, browser: async () => ({}) }, host).find((d) => d.name === 'autoskill_task');
    assert.ok(taskTool);

    const args = { operation: 'design.review', request_id: 'rev-fail-1', payload: { freeze: true } };
    const val = await taskTool.execute(args, { agent });
    const rendered = taskTool.output.render(args, structuredClone(val))[0]!.text;
    const parsed = parseRenderedJsonBody(rendered) as {
      data: {
        validation: {
          total_errors: number;
          category_count: number;
          by_category: Array<{ code: string; count: number }>;
          issues: unknown[];
        };
      };
    };

    assert.equal(parsed.data.validation.total_errors, 12);
    assert.equal(parsed.data.validation.category_count, 4);
    const codes = parsed.data.validation.by_category.map((g) => g.code);
    assert.deepEqual(codes, [
      'MISSING_NEGATIVE_BRANCH',
      'VAGUE_EXPECTED',
      'DUPLICATE_SCENARIO',
      'UNCOVERED_IFRAME_CONTROL',
    ]);
    assert.equal(parsed.data.validation.by_category[0]?.count, 5);
    assert.equal(parsed.data.validation.by_category[3]?.count, 1);
    assert.equal(parsed.data.validation.issues.length, 4);
  });

  void it('surfaces target_occluded mask, iframe URL, actual_text and known_quirks up to 700 chars on failed case.submit', async () => {
    const failedResponse = {
      version: 1,
      ok: true,
      operation: 'case.submit',
      request_id: 'sub-fail-1',
      request_state: 'completed',
      identity: { host: 'dsh', host_session_id: 'sess-2', project_id: 'proj-1' },
      data: {
        published_ids: [],
        verdict: {
          result: 'redo',
          message: '这条还没保存：重新回放没走通（点击商品列表按钮时被遮罩层拦截，未触发菜单切换）。本条操作还在：先关闭弹窗再重试。',
        },
        diagnostics: [{
          category: 'target_occluded',
          mask: { title: '系统公告', selector: 'div#notice-shade', buttons: ['知道了', '关闭'] },
          active_frame_url: 'https://admin.example.test/frames/goods-list.html',
          actual_text: '公告遮罩未关闭',
        }],
        known_quirks: [
          { title: '登录公告弹窗', content: '首次进入后台弹出系统公告，先点击“知道了”再操作菜单' },
        ],
      },
    };
    const agent = { session: { id: 'sess-2', requestContext: () => ({ contextWindow: 128000 }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens: 0 }) }) };
    const taskTool = toolDefinitions({ read: async () => ({}), task: async () => failedResponse, browser: async () => ({}) }, host).find((d) => d.name === 'autoskill_task');
    assert.ok(taskTool);

    const args = { operation: 'case.submit', request_id: 'sub-fail-1', payload: { case_id: 'TC-001' } };
    const val = await taskTool.execute(args, { agent });
    const rendered = taskTool.output.render(args, structuredClone(val))[0]!.text;
    const replayLine = rendered.split('\n').find((line) => line.startsWith('[回放]'));
    assert.ok(replayLine, `expected [回放] line in:\n${rendered}`);
    assert.match(replayLine, /系统公告/);
    assert.match(replayLine, /知道了\/关闭/);
    assert.match(replayLine, /goods-list\.html/);
    assert.match(replayLine, /已知坑点/);
    assert.match(replayLine, /登录公告弹窗/);
    assert.ok(replayLine.length > 150 && replayLine.length <= 720, `unexpected replayLine length: ${replayLine.length}`);
  });
});
