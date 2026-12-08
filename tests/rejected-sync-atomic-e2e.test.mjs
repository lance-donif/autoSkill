import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openZip, packZip } from '../skills/autoskill/app/autoskill/zip.mjs';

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
    const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    child.stdin.end(payload);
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

test('CLI-059: rejected partial sync leaves no new project and preserves existing destinations', async (t) => {
  const { home, hits, url } = await fixture(t);
  const src = command(join(home, 'source'));
  const fresh = command(join(home, 'fresh'));
  const existing = command(join(home, 'existing'));
  await src(['project', 'create', '--id', pid, '--name', '合成源项目', '--url', url]);
  await src(['project', 'update', pid, '--environments', '-'], { body: [{ id: 'mock-source', name: '合成环境', base_url: url }] });
  const [pre, child] = await submitPair(src);
  const full = await src(['pack', pid, '--out', join(home, 'complete.share.zip')]);
  const sync = await src(['sync', 'export', pid, '--out', join(home, 'complete.sync.zip')]);
  const base = openZip(sync.path);
  const casePath = 'projects/' + pid + '/cases.json';
  assert.equal(base.testZip(), null);
  const cases = JSON.parse(base.readText(casePath));
  assert.deepEqual(cases.map((c) => c.id), [pre, child]);
  assert.deepEqual(cases.find((c) => c.id === child).extensions.depends_on, [pre]);
  function fragment(id, path) {
    const manifest = JSON.parse(base.readText('manifest.json'));
    manifest.projects[0].case_count = 1;
    const entries = base.namelist().filter((name) => !name.endsWith('/')).map((name) => ({
      name, data: name === casePath ? JSON.stringify(cases.filter((c) => c.id === id))
        : name === 'manifest.json' ? JSON.stringify(manifest) : base.read(name),
    }));
    writeFileSync(path, packZip(entries));
    assert.equal(openZip(path).testZip(), null);
    return path;
  }
  let childPack;
  let prePack;
  try {
    childPack = fragment(child, join(home, 'partial-child.zip'));
    prePack = fragment(pre, join(home, 'partial-prerequisite.zip'));
  } finally { base.close(); }
  const ids = async (cli) => (await cli(['project', 'list'])).projects.map((p) => p.id).sort();
  const casesOf = async (cli) => (await cli(['cases', pid, '--all'])).cases.map((c) => c.id);
  const replay = async (cli) => {
    const before = hits.length;
    assert.equal((await cli(['run', pid, '--case', child])).status, 'Pass');
    assert.deepEqual(hits.slice(before), ['/sample', '/display']);
  };

  // A normal complete share really works in a separate, pristine destination.
  const control = command(join(home, 'control'));
  assert.equal((await control(['import', full.path])).imported[0].id, pid);
  await replay(control);

  await fresh(['project', 'create', '--id', 'mock-neighbor', '--name', '保留的合成项目']);
  const neighbor = await fresh(['project', 'show', 'mock-neighbor']);
  const before = await ids(fresh);
  const rejected = await fresh(['sync', 'import', childPack], { expected: 2 });
  assert.ok(rejected.error.includes(pre) && rejected.error.includes(child), rejected.error);
  const after = await ids(fresh);
  const corrected = await fresh(['import', full.path]);
  assert.deepEqual({ before, after, restored: corrected.imported.map((v) => v.id), cases: await casesOf(fresh) },
    { before: ['mock-neighbor'], after: ['mock-neighbor'], restored: [pid], cases: [pre, child] });
  assert.deepEqual(await fresh(['project', 'show', 'mock-neighbor']), neighbor);
  await replay(fresh);

  // If a valid project precedes the invalid one in the same native multi-project
  // archive, the valid prefix must not become visible after a rejected dependency.
  await src(['project', 'create', '--id', 'mock-first', '--name', '合成先行项目']);
  const batch = await src(['sync', 'export', 'mock-first', pid, '--out', join(home, 'batch.zip')]);
  const batchZip = openZip(batch.path);
  const members = batchZip.namelist().filter((name) => !name.endsWith('/'));
  const manifest = JSON.parse(batchZip.readText('manifest.json'));
  assert.deepEqual(manifest.projects.map((p) => p.id), ['mock-first', pid]);
  manifest.projects.find((p) => p.id === pid).case_count = 1;
  const invalidBatch = join(home, 'bad-batch.zip');
  writeFileSync(invalidBatch, packZip(members.map((name) => ({ name, data: name === casePath
    ? JSON.stringify(cases.filter((c) => c.id === child)) : name === 'manifest.json' ? JSON.stringify(manifest) : batchZip.read(name) }))));
  batchZip.close();
  const group = command(join(home, 'batch-target'));
  assert.ok((await group(['sync', 'import', invalidBatch], { expected: 2 })).error.includes(pre));
  assert.deepEqual(await ids(group), []);
  assert.equal((await group(['sync', 'import', batch.path])).status, 'imported');
  assert.deepEqual(await ids(group), [pid, 'mock-first'].sort());
  await replay(group);

  // A regular file cannot also be a directory. A late, local write failure must
  // roll back only the new target and still allow recovery using the authentic ZIP.
  const lateHome = command(join(home, 'late-target'));
  const valid = openZip(sync.path);
  const collision = join(home, 'file-directory-collision.zip');
  const safeMembers = valid.namelist().filter((name) => !name.endsWith('/'));
  const existingFile = 'projects/' + pid + '/knowledge/flows.md';
  assert.ok(safeMembers.includes(existingFile));
  writeFileSync(collision, packZip([...safeMembers.map((name) => ({ name, data: valid.read(name) })),
    { name: existingFile + '/sample.md', data: 'Mock project notes' }]));
  valid.close();
  const invalid = await lateHome(['sync', 'import', collision], { expected: 2 });
  assert.ok(invalid.error.includes('flows.md'), invalid.error);
  assert.deepEqual(await ids(lateHome), []);
  assert.equal((await lateHome(['sync', 'import', sync.path])).status, 'imported');
  await replay(lateHome);

  // A pre-existing project with the same ID is preserved, including its configuration.
  await existing(['project', 'create', '--id', pid, '--name', '接收方本地名称', '--url', url]);
  await existing(['project', 'update', pid, '--timeout', '67']);
  const keep = await existing(['project', 'show', pid]);
  const denied = await existing(['sync', 'import', childPack], { expected: 2 });
  assert.ok(denied.error.includes(pre), denied.error);
  assert.deepEqual(await existing(['project', 'show', pid]), keep);
  assert.deepEqual(await casesOf(existing), []);
  assert.equal((await existing(['sync', 'status'])).processed_count, 0);
  assert.equal((await existing(['sync', 'import', prePack])).status, 'imported');
  assert.equal((await existing(['sync', 'import', childPack])).status, 'imported');
  assert.deepEqual(await casesOf(existing), [pre, child]);
  assert.equal((await existing(['project', 'show', pid])).name, keep.name);
  await replay(existing);
});

test('CLI-059: multi-project knowledge collisions leave both earlier new and earlier existing projects untouched', async (t) => {
  const { home, url, hits } = await fixture(t);
  const first = 'mock-first';
  const source = command(join(home, 'source-notes'));
  const ids = async (c) => (await c(['project', 'list'])).projects.map((p) => p.id).sort();
  const create = (c, id, title) => c(['project', 'create', '--id', id, '--name', title, '--url', url]);
  const write = (c, id, path, value) => c(['knowledge', 'write', id, path, '--file', '-'], { body: value });
  const read = async (c, id, path) => {
    const result = await c(['knowledge', 'read', id, path, '--all'], { expected: null });
    return result.code === 0 ? result.value.content : null;
  };
  await create(source, first, '合成前项');
  await create(source, pid, '合成后项');
  await write(source, first, 'violet.md', 'Mock violet palette');
  await write(source, pid, 'catalog.md/readme.md', 'Mock source entry');
  const bundle = await source(['sync', 'export', first, pid, '--out', join(home, 'native-multi.zip')]);
  const zip = openZip(bundle.path);
  assert.equal(zip.testZip(), null);
  assert.deepEqual(JSON.parse(zip.readText('manifest.json')).projects.map((p) => p.id), [first, pid]);
  assert.ok(zip.readText('projects/' + pid + '/knowledge/catalog.md/readme.md').includes('Mock source entry'));
  zip.close();
  const pristine = command(join(home, 'control-notes'));
  assert.equal((await pristine(['sync', 'import', bundle.path])).status, 'imported');
  assert.ok((await read(pristine, first, 'violet.md')).includes('Mock violet palette'));
  assert.ok((await read(pristine, pid, 'catalog.md/readme.md')).includes('Mock source entry'));

  const checks = [];
  for (const previouslyPresent of [false, true]) {
    const target = command(join(home, previouslyPresent ? 'existing-before' : 'new-before'));
    if (previouslyPresent) {
      await create(target, first, '接收方先行项目');
      await write(target, first, 'local.md', 'Mock keep original');
    }
    await create(target, pid, '接收方后项');
    await target(['project', 'update', pid, '--timeout', '73']);
    await write(target, pid, 'catalog.md', 'Mock local index');
    const before = await ids(target);
    const config = await target(['project', 'show', pid]);
    const rejected = await target(['sync', 'import', bundle.path], { expected: 2 });
    assert.ok(rejected.error.includes('catalog.md'), rejected.error);
    const after = await ids(target);
    if (previouslyPresent) assert.ok((await read(target, first, 'local.md')).includes('Mock keep original'));
    assert.ok((await read(target, pid, 'catalog.md')).includes('Mock local index'));
    assert.deepEqual(await target(['project', 'show', pid]), config);
    checks.push({ projectsUnchanged: JSON.stringify(after) === JSON.stringify(before), addedNote: await read(target, first, 'violet.md'),
      processed: (await target(['sync', 'status'])).processed_count });
  }
  assert.deepEqual(checks, [false, true].map(() => ({ projectsUnchanged: true, addedNote: null, processed: 0 })));
  assert.deepEqual(hits, []);
});
