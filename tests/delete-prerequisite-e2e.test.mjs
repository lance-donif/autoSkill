import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));
function parseCommandResult(args, expected, err, stdout, stderr) {
  const code = err ? err.code : 0;
  const value = JSON.parse(stdout);
  if (expected === null) return { code, value };
  assert.equal(code, expected, [args.join(' '), stdout, stderr].join('\n'));
  return value;
}

function command(home) {
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, AUTOSKILL_WORKSPACE: join(home, 'ws'),
    AUTOSKILL_DELIVERY_DIR: join(home, 'out'), AUTOSKILL_BRIDGE: 'off', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  return (args, { body, expected = 0 } = {}) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [main, '--session', 'mock-dependencies', ...args],
      { cwd: home, env, timeout: 45_000, maxBuffer: 2_000_000 }, (err, stdout, stderr) => {
        try {
          resolve(parseCommandResult(args, expected, err, stdout, stderr));
        } catch (error) { reject(error); }
      });
    child.stdin.end(body === undefined ? '' : JSON.stringify(body));
  });
}

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'autoskill-dependencies-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const ok = ['/sample', '/display'].includes(req.url);
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok, color: 'green' }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { home, hits, url: `http://127.0.0.1:${server.address().port}` };
}
const pid = 'mock-cases';
async function submitPair(cli) {
  async function publish(path, detail) {
    const value = await cli(['case', 'submit', pid, '--file', '-', '--wait', '18'], { body: {
      kind: 'api', title: path === '/sample' ? '合成色样来源' : '合成色样展示', method: 'GET', path,
      steps: ['读取本地色样。'], expected: '返回合成样例所规定的色样。', source: 'Mock color fixture',
      assertions: { status: 200, json_equals: { '/ok': true } }, ...detail,
    } });
    assert.equal(value.runs[0].status, 'Pass');
    assert.equal(value.published_ids.length, 1);
    return value.published_ids[0];
  }
  const pre = await publish('/sample', { extract: { shade: '/color' } });
  const child = await publish('/display', { depends_on: [pre], assertions: { status: 200, json_equals: { '/color': '{{shade}}' } } });
  return [pre, child];
}

test('CLI-042: default delete refuses to strand a published dependent; deleting the whole selection still works', async (t) => {
  const { home, hits, url } = await fixture(t);
  const cli = command(join(home, 'owner'));
  await cli(['project', 'create', '--id', pid, '--name', '合成前置关系', '--url', url]);
  const [pre, child] = await submitPair(cli);
  const list = async () => (await cli(['cases', pid, '--all'])).cases.map((c) => c.id);
  assert.deepEqual(await list(), [pre, child]);
  const run = async () => {
    const offset = hits.length;
    const result = await cli(['run', pid, '--case', child]);
    assert.equal(result.status, 'Pass');
    assert.deepEqual(hits.slice(offset), ['/sample', '/display']);
    return result.run_id;
  };
  const previous = await run();
  const definition = await cli(['cases', pid, '--case', child]);
  assert.deepEqual(definition.case.extensions.depends_on, [pre]);
  const refused = await cli(['delete', 'case', pid, pre], { expected: null });
  assert.deepEqual({ exit: refused.code, deleted: refused.value.deleted, retained: await list() },
    { exit: 2, deleted: [], retained: [pre, child] });
  assert.ok(refused.value.errors[0].message.includes(pre) && refused.value.errors[0].message.includes(child), JSON.stringify(refused.value));
  assert.deepEqual(await cli(['cases', pid, '--case', child]), definition);
  await run();
  const result = await cli(['delete', 'case', pid, pre, child]);
  assert.deepEqual(result.deleted.map((v) => v.case_id).sort(), [pre, child].sort());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(await list(), []);
  assert.equal((await cli(['run-status', previous])).status, 'Pass');
});
