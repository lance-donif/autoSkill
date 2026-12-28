import assert from 'node:assert/strict';
import test from 'node:test';
import {startOperation} from '../frontend/js/start-operation.js';

// core.js installs a hashchange listener on import. Inspect real Preact nodes
// without installing a DOM or simulating browser events.
test('UiFlow projects the completed prefix, unique cursor and screenshot evidence', async t => {
  globalThis.window = {addEventListener() {}};
  t.after(() => { delete globalThis.window; });
  const {UiFlow} = await import('../frontend/js/ui-flow.js');
  for (const status of ['recording', 'finalized', 'running', 'passed', 'failed', 'cancelled', 'unknown']) {
    for (let size = 0; size <= 5; size++) {
      for (let mask = 0; mask < 2 ** size; mask++) {
        const steps = Array.from({length: size}, (_, i) => ({action: mask & (1 << i) ? 'screenshot' : 'click'}));
        for (let done = 0; done <= size; done++) {
          const flow = {status, completed_steps: done, steps, run_id: 'run'};
          const view = UiFlow({flow, detail: true});
          const [list, gallery] = view.props.children[1].props.children;
          const rows = size ? list.props.children.map(node => node.type(node.props).props) : [];
          if (!size) assert.equal(list.type, 'p');
          const cursor = status === 'failed' ? 'fail' : status === 'running' ? 'running' : 'idle';
          const expected = [
            ...Array(done).fill('pass'),
            ...(done < size ? [cursor, ...Array(size - done - 1).fill('idle')] : []),
          ];
          const context = JSON.stringify({status, size, mask, done});
          assert.deepEqual(rows.map(row => row.class), expected.map(s => 'flow-step ' + s), context);
          assert.deepEqual(rows.map(row => row['aria-current']),
            expected.map(s => s === 'running' ? 'step' : undefined), context);
          const numbers = steps.slice(0, done).flatMap((step, i) => step.action === 'screenshot' ? [i + 1] : []);
          assert.equal(Boolean(gallery), numbers.length > 0, context);
          if (gallery) {
            const sources = gallery.props.children.map(node => node.type(node.props).props.children[0].props.href);
            assert.deepEqual(sources, numbers.map(n => '/api/runs/run/screenshots/' + n), context);
          }
        }
      }
    }
  }
});

// All legal traces of length four over two keys. Duplicate calls must share
// identity and never execute their callback. Settlements exercise both outcomes.
function* traces(keys = new Set(), path = []) {
  if (path.length === 4) {
    yield path;
    return;
  }
  for (const key of ['A', 'B']) {
    yield* traces(new Set(keys).add(key), [...path, [key, 'start']]);
    if (!keys.has(key)) continue;
    const remaining = new Set(keys);
    remaining.delete(key);
    for (const outcome of ['resolve', 'reject']) {
      yield* traces(remaining, [...path, [key, outcome]]);
    }
  }
}

test('startOperation coalesces only pending calls on the same key and permits retries', async () => {
  for (const trace of traces()) {
    const pending = new Map();
    const seen = new Set();
    const calls = [];
    const expected = [];
    for (const [key, action] of trace) {
      const entry = pending.get(key);
      if (action === 'start') {
        const gate = Promise.withResolvers();
        const request = startOperation(key, () => {
          calls.push(key);
          return gate.promise;
        });
        if (entry) assert.equal(request, entry.request);
        else {
          assert.equal(seen.has(request), false);
          seen.add(request);
          pending.set(key, {gate, request});
          expected.push(key);
        }
        await Promise.resolve();
        assert.deepEqual(calls, expected, JSON.stringify(trace));
      } else {
        entry.gate[action](key);
        if (action === 'resolve') assert.equal(await entry.request, key);
        else await assert.rejects(entry.request, reason => reason === key);
        pending.delete(key);
      }
    }
    for (const {gate, request} of pending.values()) {
      gate.resolve();
      await request;
    }
  }
});
