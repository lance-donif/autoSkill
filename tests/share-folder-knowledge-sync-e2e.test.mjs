// End-to-end CLI/share contracts; only disposable synthetic workspaces and local files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const cliPath = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));
const project = 'mock-share';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-share-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
function client(dir, name) {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, AUTOSKILL_WORKSPACE: join(home, 'ws'), AUTOSKILL_BRIDGE: 'off' };
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [cliPath, ...args], { cwd: home, env, input, encoding: 'utf8', timeout: 25000 });
    assert.equal(result.status, 0, [args, result.error?.message, result.stdout, result.stderr].join('\n'));
    return JSON.parse(result.stdout);
  };
  run(['project', 'create', '--id', project, '--name', 'Mock 分享项目', '--url', 'http://127.0.0.1:9']);
  return {
    run,
    write: (file, content) => run(['knowledge', 'write', project, file, '--file', '-'], content),
    read: (file) => run(['knowledge', 'read', project, file, '--all']).content,
  };
}
function inVerifiedArchive(path, fn) {
  const zip = openZip(path);
  try {
    assert.equal(zip.testZip(), null);
    assert.equal(JSON.parse(zip.read('manifest.json')).projects[0].id, project);
    fn(zip);
  } finally { zip.close(); }
}

test('CLI-038: pack outputs inside the requested directory without changing explicit file semantics', (t) => {
  const dir = fixture(t);
  const local = client(dir, 'mock-source');
  local.write('smoke.md', '# Mock 分享');
  const check = (destination) => {
    const r = local.run(['pack', project, '--out', destination]);
    assert.ok(existsSync(r.path));
    inVerifiedArchive(r.path, (zip) => {
      assert.equal(zip.read('projects/' + project + '/knowledge/smoke.md').toString(), '# Mock 分享');
    });
    return resolve(r.path);
  };
  const file = join(dir, 'mock-explicit.ZIP');
  assert.equal(check(file), file);
  const stem = join(dir, 'mock-stem');
  assert.equal(check(stem), stem + '.zip');
  for (const name of ['mock-chosen', 'mock-folder.zip']) {
    const target = join(dir, name);
    mkdirSync(target);
    const one = check(target);
    assert.equal(dirname(one), target);
    const two = check(target);
    assert.notEqual(one, two, 'separate exports do not collide');
    assert.deepEqual(readdirSync(target).sort(), [basename(one), basename(two)].sort());
    assert.equal(existsSync(target + '.zip'), false);
  }
  const newDir = join(dir, 'mock-new');
  assert.equal(dirname(check(newDir + sep)), newDir, 'an explicit directory suffix can create the folder');
});

test('CLI-039: sync import preserves and identifies divergent local knowledge unless overwrite was requested', (t) => {
  const dir = fixture(t);
  const source = client(dir, 'mock-source');
  const older = '# Mock 订单\n旧规范', newer = '# Mock 订单\n新的本地规范';
  source.write('orders.md', older);
  source.write('nested/reference.md', '# Mock 补充说明');
  source.write('same.md', '# Mock 相同');
  const pack = source.run(['sync', 'export', project, '--out', join(dir, 'mock-sync.zip')]).path;
  inVerifiedArchive(pack, (zip) => {
    assert.equal(zip.read('projects/' + project + '/knowledge/orders.md').toString(), older);
  });
  for (const overwrite of [false, true]) {
    // Separate recipients deliberately exercise first import, not duplicate-digest handling.
    const receiver = client(dir, overwrite ? 'mock-explicit' : 'mock-default');
    receiver.write('orders.md', newer);
    receiver.write('same.md', '# Mock 相同');
    assert.equal(receiver.read('orders.md'), newer);
    const response = receiver.run(['sync', 'import', pack, ...(overwrite ? ['--overwrite'] : [])]);
    assert.equal(response.status, 'imported');
    assert.equal(receiver.read('orders.md'), overwrite ? older : newer);
    assert.equal(receiver.read('nested/reference.md'), '# Mock 补充说明');
    assert.equal(receiver.read('same.md'), '# Mock 相同');
    const result = response.projects.find((p) => p.project_id === project);
    assert.deepEqual(result.knowledge_conflicts ?? [], overwrite ? [] : ['knowledge/orders.md']);
  }
});
