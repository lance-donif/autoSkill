import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bin = process.env.AUTOSKILL_BLOOD_BIN || process.env.AUTOSKILL_BIN || '/tmp/autoskill-bin/autoskill-blood';
const rev = s => createHash('sha256').update(s).digest('hex');

test('T04 Markdown source, exact bytes, external edits, FTS5 rebuild, fallback and guarded writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-live-'));
  const env = { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '' };
  const child = spawn(bin, ['serve', '0', '0', dir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (child.exitCode === null && child.pid) { child.kill(); await once(child, 'close'); }
    await rm(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout });
  const { port } = JSON.parse((await once(lines, 'line', { signal: AbortSignal.timeout(10000) }))[0]);
  const request = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return { status: r.status, data: await r.json() };
  };
  const cli = (...args) => JSON.parse(execFileSync(bin, ['kb', ...args], { env, encoding: 'utf8', timeout: 15000 }));
  const scope = 'project-materials/a/knowledge';
  for (const id of ['a', 'b']) {
    assert.equal((await request('projects', { id, name: id, base_url: 'http://127.0.0.1:9000' })).status, 200);
  }
  const root = join(dir, 'projects', 'a', 'knowledge');
  const file = join(root, 'login.md');
  const index = join(root, '..', 'knowledge_fts.db');
  let content = '\n';
  const created = await request(scope, { name: 'login.md', content });
  assert.equal(created.status, 200, JSON.stringify(created));
  assert.equal(created.data.content_revision, rev(content));
  assert.equal(await readFile(file, 'utf8'), content);
  const api = scope + '/login';
  const bytes = '  中文登录接口超时\r\nNewYork token\n' + '甲'.repeat(1024);
  const writers = await Promise.all([bytes, 'second'].map(value =>
    request(api, { content: value, expected_hash: rev(content) }, 'PUT')));
  assert.deepEqual(writers.map(w => w.status).sort(), [200,409]);
  content = writers[0].status === 200 ? bytes : 'second';
  assert.equal(await readFile(file, 'utf8'), content);
  assert.equal((await request('knowledge/upsert', { project_id: 'b', id: 'login', content: 'cross' })).status, 409);
  assert.equal(await readFile(file, 'utf8'), content);
  assert.equal((await request(scope, { name: '../escape.md', content })).status, 400);
  if (process.platform !== 'win32') {
    await mkdir(join(dir, 'outside'));
    await symlink(join(dir, 'outside'), join(root, 'linked'));
    assert.equal((await request(scope, { name: 'linked/a.md', content })).status, 400);
    await assert.rejects(readFile(join(dir, 'outside', 'a.md')), { code: 'ENOENT' });
  }
  await writeFile(file, bytes);
  assert.equal((await request(api)).data.content, bytes);
  assert.equal((await request(api)).data.sha256, rev(bytes));
  assert.equal(cli('list', 'a').items[0].content, bytes);
  assert.equal(cli('rebuild', 'a').ok, true);
  const search = (term, route) => cli('search', 'a', term, route);
  for (const term of ['token', 'Token', 'York', '登录']) {
    const rg = search(term, 'rg');
    const fts = search(term, 'fts5');
    const scan = search(term, 'scan');
    assert.equal(rg.route_used, 'rg');
    assert.equal(rg.native, 1);
    assert.equal(scan.route_used, 'scan');
    assert.equal(rg.total, 1);
    assert.deepEqual(fts.items, rg.items);
    assert.deepEqual(scan.items, rg.items);
    if (term === 'token') {
      assert.equal(fts.route_used, 'fts5');
      assert.equal(fts.native, 1);
    }
    if (term === 'York') assert.equal(fts.supplemental, 1);
    if (term === '登录') assert.equal(fts.degraded, true);
    assert.equal((await request('projects/a/knowledge-search?route=fts5&q=' + encodeURIComponent(term))).data.total, 1);
  }
  await writeFile(file, 'replacement');
  assert.equal(search('token', 'fts5').total, 0);
  assert.equal(search('replacement', 'fts5').total, 1);
  await writeFile(index, 'damaged index');
  assert.equal(search('replacement', 'fts5').degraded, true);
  assert.equal(cli('rebuild', 'a').ok, true);
  assert.equal(search('replacement', 'fts5').native, 1);
  await unlink(index);
  assert.equal(search('replacement', 'fts5').route_used, 'rg');
  assert.equal((await request(api, { expected_hash: rev(bytes) }, 'DELETE')).status, 409);
  assert.equal((await request(api, { expected_hash: rev('replacement') }, 'DELETE')).status, 200);
  assert.equal(cli('list', 'a').total, 0);
  assert.equal((await request(api)).status, 404);
  assert.equal((await request(scope, { name: '..%2fescape.md', content })).status, 400);

  // External authors may independently create the same path in two projects.
  const other = join(dir, 'projects', 'b', 'knowledge');
  await mkdir(other, { recursive: true });
  await writeFile(join(root, 'x.md'), 'a');
  await writeFile(join(other, 'x.md'), 'b');
  assert.throws(() => cli('delete', 'x'));
  assert.equal((await request('knowledge', { id: 'x' }, 'DELETE')).status, 409);
  const scoped = 'project-materials/b/knowledge/x';
  assert.equal((await request(scoped, { expected_hash: rev('b'), content: 'edit' }, 'PUT')).status, 200);
  assert.equal(await readFile(join(other, 'x.md'), 'utf8'), 'edit');
  assert.equal(await readFile(join(root, 'x.md'), 'utf8'), 'a');
  assert.equal((await request(scoped, { expected_hash: rev('edit') }, 'DELETE')).status, 200);
  assert.equal(await readFile(join(root, 'x.md'), 'utf8'), 'a');
  assert.equal(cli('list', 'b').total, 0);
});
