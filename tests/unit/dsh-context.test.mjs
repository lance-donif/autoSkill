import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachContext } from '../../plugin/host-context.mjs';
import { toolDefinitions } from '../../plugin/host-tools.mjs';
import { contextBudget } from '../../plugin/context-budget.mjs';

for (const [contextWindow, chars] of [[128000, 3600], [256000, 7200], [1000000, 14400]]) {
  test('DSH ' + contextWindow + ' limits are per invocation and preserve original receipts', async () => {
    const agent = { session: { id: 'test', requestContext: () => ({ contextWindow }) } };
    let totalTokens = 0;
    const host = { get: () => ({ measure: () => ({ totalTokens }) }) };
    assert.equal(contextBudget(agent, host).page, chars);
    const snapshot = Array.from({ length: 2000 }, (_, i) => '- button "Action" [ref=e' + i + ']').join('\n');
    const tool = toolDefinitions({ browser: async () => ({ ok: true, data: { snapshot }, view_chars: 50000 }) }, host)
      .find(item => item.name === 'autoskill_browser');
    const args = { args: ['snapshot'] };
    const value = await tool.execute(args, { agent });
    assert.equal(value.data.snapshot, snapshot);
    const view = tool.output.render(args, structuredClone(value))[0].text;
    assert.match(view, /中间省略/);
    assert.match(view, /e1999/);
    assert.ok(view.length > chars * 0.9 && view.length < chars + 900);
    totalTokens = contextWindow * 0.8;
    assert.equal(contextBudget(agent, host).page, 3600);
  });
}

test('DSH compaction re-injects a lost task snapshot exactly once, retaining the stop gate', async () => {
  const agent = { session: { surface: { nodes: [] }, eventAt: node => node } };
  const context = { status: 'active', binding: { id: 'b1' }, summary: { can_stop: false, published_cases: 2 } };
  const hook = attachContext({ on: (_, cb) => cb }, { context: async () => context });
  const invoke = async () => (await hook({ agent, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'accept', messages: [] }))).messages;
  const [first] = await invoke();
  assert.match(first.content[0].text, /未完成门禁/);
  agent.session.surface.nodes.push({ type: 'user/message', data: first });
  assert.equal((await invoke()).length, 0);
  agent.session.surface.nodes.length = 0;
  const restored = await invoke();
  assert.equal(restored.length, 1);
  assert.match(restored[0].content[0].text, /"published_cases":2/);
});

test('DSH coverage.gaps projection preserves gaps.by_priority and gap sample items', async () => {
  const agent = { session: { id: 'test', requestContext: () => ({ contextWindow: 128000 }) } };
  const host = { get: () => ({ measure: () => ({ totalTokens: 0 }) }) };
  const payload = {
    ok: true,
    operation: 'coverage.gaps',
    request_state: 'completed',
    data: {
      lifecycle_phase: 'DESIGNING',
      gaps: {
        total: 2,
        by_priority: { P0: 1, P1: 1, P2: 0 },
        items: [
          { feature_id: 'F1', priority: 'P0', reason: '缺少异常场景' },
          { feature_id: 'F2', priority: 'P1', reason: '缺少边界场景' },
        ],
      },
    },
  };
  const taskTool = toolDefinitions({ task: async () => payload }, host)
    .find(item => item.name === 'autoskill_task');
  const args = { operation: 'coverage.gaps', request_id: 'gap1', payload: {} };
  const value = await taskTool.execute(args, { agent });
  const rendered = JSON.parse(taskTool.output.render(args, structuredClone(value))[0].text);
  assert.deepEqual(rendered.data.gaps, { total: 2, by_priority: { P0: 1, P1: 1, P2: 0 } });
  assert.equal(rendered.data.sample.kind, 'gaps');
  assert.equal(rendered.data.sample.total, 2);
  assert.equal(rendered.data.sample.items[0].feature_id, 'F1');
});
