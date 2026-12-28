import assert from 'node:assert/strict';
import test from 'node:test';

const events = globalThis.window = new EventTarget();
const { beforeRouteChange, onChange, go, route, scope, setScope, href } =
  await import('../frontend/js/core.js');
delete globalThis.window;

test('hashchange notifies listeners only if every guard permits it', () => {
  const calls = [];
  const remove = onChange(() => calls.push('listener'));
  events.addEventListener('hashchange', () => calls.push('later'));
  for (let size = 0; size <= 4; size++) {
    for (let code = 0; code < 4 ** size; code++) {
      const answers = Array.from({ length: size }, (_, i) =>
        [false, true, undefined, 0][Math.floor(code / 4 ** i) % 4]);
      const cleanup = answers.map((answer, i) => beforeRouteChange(() => {
        calls.push(i);
        return answer;
      }));
      calls.length = 0;
      events.dispatchEvent(new Event('hashchange'));
      const veto = answers.indexOf(false);
      const all = [...answers.keys()];
      assert.deepEqual(calls, veto < 0 ? [...all, 'listener', 'later'] : all.slice(0, veto + 1));
      for (const off of cleanup) off();
    }
  }
  remove();
});

test('scope changes retain page and id, reset offsets and round-trip through navigation', t => {
  globalThis.location = { hash: '' };
  t.after(() => { delete globalThis.location; });
  for (const page of ['dashboard', 'inventory', 'coverage', 'cases', 'project-materials',
    'diagnostics', 'load-tests', 'runs', 'schedules', 'data']) {
    for (const projects of [[], ['p1', 'p2']]) {
      for (const range of ['7d', '30d', 'custom']) {
        location.hash = '#/runs/r1?offset=40&filter=ok&projects=old&range=custom&from=a&to=b';
        setScope({ projects, range, from: '2026-01-01', to: '2026-01-02' });
        assert.equal(route().page, 'runs');
        assert.equal(route().id, 'r1');
        assert.equal(route().params.has('offset'), false);
        assert.equal(route().params.get('filter'), 'ok');
        const link = href(page);
        go(page);
        assert.equal(location.hash, link);
        assert.equal(route().page, page);
        assert.equal(route().id, null);
        assert.deepEqual(scope(), { projects, range,
          from: range === 'custom' ? '2026-01-01' : '', to: range === 'custom' ? '2026-01-02' : '' });
        go(page, {}, false);
        assert.equal(location.hash, '#/' + page);
      }
    }
  }
});
