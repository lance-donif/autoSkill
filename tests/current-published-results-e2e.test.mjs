// Test published-case reports and sharing using real CLI processes, receipts and local HTTP.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const main = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));
const project = 'mock-publication';

test('CLI-041: a rejected candidate stays in history without replacing the published case verdict', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'autoskill-published-e2e-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const requests = [];
  let activeOk = true;
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(req.url === '/echo' || req.url === '/candidate' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: req.url === '/echo' && activeOk }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env, HOME: home, USERPROFILE: home, AUTOSKILL_WORKSPACE: join(home, 'ws'),
    AUTOSKILL_DELIVERY_DIR: join(home, 'delivery'), AUTOSKILL_BRIDGE: 'off', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  async function cli(args, { body, code = 0 } = {}) {
    const { exit, stdout, stderr } = await new Promise((resolve) => {
      const child = execFile(process.execPath, [main, '--session', 'mock-review', ...args],
        { env, cwd: home, timeout: 45_000, maxBuffer: 2_000_000 }, (error, stdout, stderr) => {
          resolve({ exit: error ? error.code : 0, stdout, stderr });
        });
      child.stdin.end(body === undefined ? '' : JSON.stringify(body));
    });
    assert.equal(exit, code, [args.join(' '), stdout, stderr].join('\n'));
    return JSON.parse(stdout);
  }

  const created = await cli(['project', 'create', '--id', project, '--name', '合成项目', '--url', `http://127.0.0.1:${server.address().port}`]);
  assert.equal(created.created.id, project);
  const title = '合成现行版本';
  const submit = ['case', 'submit', project, '--file', '-', '--wait', '18'];
  const saved = await cli(submit, { body: { kind: 'api', title, method: 'GET', path: '/echo', steps: ['读取合成条目'],
    expected: '条目的 ok 值为 true。', source: 'Mock local fixture', assertions: { status: 200, json_equals: { '/ok': true } } } });
  assert.equal(saved.runs[0].status, 'Pass');
  assert.equal(saved.published_ids.length, 1);
  const [id] = saved.published_ids;
  const original = await cli(['cases', project, '--case', id]);

  async function checkVisible(label, verdict, passed, failed, included, notRun = 0) {
    const report = await cli(['report', project, '--out', join(home, label)]);
    const md = readFileSync(report.markdown, 'utf8').split('\n').find((line) => line.startsWith(`| ${id} |`));
    const book = loadWorkbook(report.excel);
    let xlsxVerdict;
    try {
      assert.equal(book.getSheet('编号映射').cell(2, 2).value, id);
      const sheet = book.getSheet('功能测试用例');
      const row = [...sheet.iter_rows({ min_row: 2, values_only: true })].find((r) => String(r[12] ?? '').includes(`原始标识：${id}；`));
      xlsxVerdict = row?.[9];
    } finally {
      book.close();
    }
    const archive = await cli(['sync', 'export', project, '--case', id, '--out', join(home, `${label}.zip`)]);
    const zip = openZip(archive.path);
    try {
      assert.equal(zip.testZip(), null);
      const exported = JSON.parse(zip.readText(`projects/${project}/cases.json`));
      assert.deepEqual({ counts: [report.passed, report.failed, report.not_run], md: md?.split(' | ')[3], xlsxVerdict,
        exported: exported.map((c) => [c.id, c.title, c.path]) },
      { counts: [passed, failed, notRun], md: verdict, xlsxVerdict: verdict, exported: included ? [[id, title, '/echo']] : [] }, label);
    } finally {
      zip.close();
    }
  }

  await checkVisible('original-pass', '通过', 1, 0, true);
  const rejected = await cli([...submit, '--update', id], { code: 1, body: { kind: 'api', title: '未发布的候选', path: '/candidate' } });
  assert.equal(rejected.runs[0].status, 'Fail');
  assert.deepEqual(rejected.published_ids, []);
  assert.match(rejected.unpublished[id], /true.*false/);
  const after = await cli(['cases', project, '--case', id]);
  assert.equal(after.content_revision, original.content_revision);
  assert.deepEqual(after.case, original.case);
  assert.deepEqual(requests, ['/echo', '/candidate']);
  await checkVisible('after-rejected-candidate', '通过', 1, 0, true);

  activeOk = false;
  const failure = await cli(['run', project, '--case', id], { code: 1 });
  assert.equal(failure.status, 'Fail');
  await checkVisible('latest-published-failure', '失败', 0, 1, false);
  activeOk = true;
  assert.equal((await cli(['run', project, '--case', id])).status, 'Pass');
  await checkVisible('published-recovery', '通过', 1, 0, true);
  // The same definition against a changed target is not current evidence either.
  // Neither reading a report nor exporting for sync may silently run it again.
  const other = createServer((req, res) => { requests.push(`other:${req.url}`); res.end('{}'); });
  await new Promise((resolve, reject) => other.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => other.close(resolve)));
  const nextOrigin = `http://127.0.0.1:${other.address().port}`;
  assert.notEqual(server.address().port, other.address().port);
  await cli(['project', 'update', project, '--url', nextOrigin]);
  assert.equal((await cli(['project', 'show', project])).base_url, nextOrigin);
  await checkVisible('changed-target-scope', '未执行', 0, 0, false, 1);
  assert.equal((await cli(['run-status', rejected.run_id])).status, 'Fail');
  assert.deepEqual(requests, ['/echo', '/candidate', '/echo', '/echo']);
});
