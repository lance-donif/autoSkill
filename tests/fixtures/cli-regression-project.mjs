import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../../skills/autoskill/app/autoskill/main.mjs', import.meta.url));

export async function fixture(t, respond = (_req, res) => res.end('{"ok":true}')) {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-cli-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    respond(req, res);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = {
    ...process.env,
    HOME: root, USERPROFILE: root,
    AUTOSKILL_WORKSPACE: join(root, 'workspace'), AUTOSKILL_DELIVERY_DIR: join(root, 'delivery'),
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  function cli(args, input) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, '--session', 'mock-cli-contract', ...args], { cwd: root, env, timeout: 60000 });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (data) => { out += data; });
      child.stderr.setEncoding('utf8').on('data', (data) => { err += data; });
      child.once('error', reject);
      child.once('close', (code) => {
        try { resolve({ code, body: JSON.parse(out) }); } catch { reject(new Error(`${args.join(' ')}: ${code}: ${out} ${err}`)); }
      });
      child.stdin.end(typeof input === 'string' || input === undefined ? input : JSON.stringify(input));
    });
  }
  const init = await cli(['project', 'create', '--id', 'qa', '--name', '模拟项目', '--url', url]);
  assert.equal(init.body.created?.id, 'qa', JSON.stringify(init));
  const submit = (data = {}) => cli(['case', 'submit', 'qa', '--file', '-', '--wait', '20'], {
    kind: 'api', title: '模拟查询', method: 'GET', path: '/case',
    steps: ['读取模拟条目'], expected: '得到对应条目', source: '模拟接口契约',
    assertions: { status: 200, json_equals: { '/ok': true } }, ...data,
  });
  const pass = async (data) => {
    const actual = await submit(data);
    assert.equal(actual.code, 0, JSON.stringify(actual.body));
    assert.equal(actual.body.runs?.[0]?.status, 'Pass');
    assert.equal(actual.body.published_ids?.length, 1);
    return actual.body;
  };
  return { cli, pass, requests, root, submit, url };
}
