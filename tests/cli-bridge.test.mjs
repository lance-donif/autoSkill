import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as bridge from '../skills/autoskill/app/autoskill/bridge.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as cli from '../skills/autoskill/app/autoskill/cli.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as platforms from '../skills/autoskill/app/autoskill/platforms.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS = join(ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'main.mjs');
const QA_MJS = join(ROOT, 'skills', 'autoskill', 'scripts', 'qa.mjs');
const CMD_WRAPPER = join(ROOT, 'skills', 'autoskill', 'autoskill.cmd');
const SH_WRAPPER = join(ROOT, 'skills', 'autoskill', 'autoskill');

function makeTempWorkspace(t, prefix = 'autoskill-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(args, envExtra = {}, cwd = ROOT) {
  const env = {
    ...process.env,
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_BRIDGE_SERVER: 'off',
    AUTOSKILL_HEADED: '0',
    ...envExtra,
  };
  return await new Promise((resolveDone) => {
    const child = spawn(process.execPath, [MAIN_MJS, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('exit', (code) => {
      resolveDone({ code, stdout, stderr });
    });
  });
}

test('main.mjs prints single valid JSON for project lifecycle, knowledge, postman export and validation errors', async (t) => {
  const workspace = makeTempWorkspace(t);
  const env = { AUTOSKILL_WORKSPACE: workspace };

  const helpRes = await runCli(['--help'], env);
  assert.equal(helpRes.code, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /usage:/i);

  const badRes = await runCli([], env);
  assert.equal(badRes.code, 2);
  const badJson = JSON.parse(badRes.stdout);
  assert.equal(badJson.code, 'validation_error');

  const created = await runCli(['project', 'create', '--name', 'CLI 项目', '--url', 'http://127.0.0.1:8790'], env);
  assert.equal(created.code, 0, created.stderr || created.stdout);
  const createdJson = JSON.parse(created.stdout);
  assert.equal(createdJson.created.name, 'CLI 项目');
  const pid = createdJson.created.id;

  const listed = await runCli(['--session', 's-hoist', 'project', 'list'], env);
  assert.equal(listed.code, 0, listed.stderr || listed.stdout);
  const listedJson = JSON.parse(listed.stdout);
  assert.equal(listedJson.projects.length, 1);
  assert.equal(listedJson.projects[0].id, pid);

  const routesMd = join(workspace, 'routes-input.md');
  writeFileSync(routesMd, '# 路由\n/login\n');
  const kWrite = await runCli(['knowledge', 'write', pid, 'routes.md', '--file', routesMd], env);
  assert.equal(kWrite.code, 0, kWrite.stderr || kWrite.stdout);
  const kList = await runCli(['knowledge', 'list', pid], env);
  assert.equal(kList.code, 0, kList.stderr || kList.stdout);
  const kListJson = JSON.parse(kList.stdout);
  assert.ok(kListJson.knowledge.some((item) => item.file === 'knowledge/routes.md'));

  await paths.withWorkspace(workspace, () => {
    projects.saveCases(pid, [
      builder.api_case('TC-API-001', '健康检查', 'GET', '/api/health', { status: 200 }),
    ]);
  });

  const pmOut = join(workspace, 'postman');
  const exported = await paths.withWorkspace(workspace, () => cli.exportPostman(pid, pmOut));
  assert.equal(exported.requests, 1);
  const collection = JSON.parse(readFileSync(exported.collection, 'utf8'));
  assert.equal(collection.info.schema, 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json');
  assert.equal(collection.item.length, 1);
});

test('undoMsys restores MSYS-rewritten paths only when AUTOSKILL_MSYS_ROOT is present', () => {
  const before = process.env.AUTOSKILL_MSYS_ROOT;
  try {
    process.env.AUTOSKILL_MSYS_ROOT = 'C:/Program Files/Git';
    const checkArgs = { command: 'check', target: 'C:/Program Files/Git/api/health', expected: 'C:/Program Files/Git/ok' };
    cli.undoMsys(checkArgs);
    assert.equal(checkArgs.target, '/api/health');
    assert.equal(checkArgs.expected, '/ok');
  } finally {
    if (before === undefined) {
      delete process.env.AUTOSKILL_MSYS_ROOT;
    } else {
      process.env.AUTOSKILL_MSYS_ROOT = before;
    }
  }
});

test('platforms checks required Node 24 packages, system info and offline bundle layout', () => {
  const pkgStatus = platforms.checkPackages();
  for (const pkg of platforms.REQUIRED_PACKAGES) {
    assert.equal(pkgStatus[pkg], true, `Expected package ${pkg} to be resolvable`);
  }
  const sys = platforms.systemInfo();
  assert.equal(typeof sys.system, 'string');
  assert.equal(typeof sys.machine, 'string');
  assert.equal(typeof sys.target, 'string');

  const integrity = platforms.bundleIntegrity();
  assert.deepEqual(integrity.missing_packages, []);
  assert.equal(typeof integrity.target, 'string');
  assert.equal(integrity.node_version, process.versions.node);
});

test('bridge.check enforces sandbox safety rules for dashboard, pack --full and outside --out', (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-bridge-chk-');
  const outside = join(tmpdir(), 'outside-export');
  paths.withWorkspace(workspace, () => {
    assert.throws(() => bridge.check(['dashboard']), /dashboard/);
    assert.throws(() => bridge.check(['pack', '--full']), /pack --full/);
    assert.throws(() => bridge.check(['export', 'postman', 'PRJ-1', '--out', outside]), /输出位置必须在 autoSkill 数据目录内/);
    assert.doesNotThrow(() => bridge.check(['project', 'list']));
  });
});

test('bridge forwards sandboxed CLI execution through /api/bridge and preserves JSON stdout + exit code', async (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-bridge-srv-');
  const callerCwd = makeTempWorkspace(t, 'autoskill-bridge-cwd-');
  let app;
  const server = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;

  let teardown;
  await paths.withWorkspace(workspace, async () => {
    app = createApp(port, { startWorker: false, role: 'dev' });
    teardown = await app.lifespan();
  });
  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    if (teardown) await paths.withWorkspace(workspace, () => teardown());
  });

  const token = Buffer.from(JSON.stringify({ version: 1, workspace, port, host: 'dsh' })).toString('base64url');
  const env = {
    ...process.env,
    AUTOSKILL_BRIDGE: 'on',
    AUTOSKILL_BRIDGE_PORT: String(port),
    AUTOSKILL_WORKSPACE: workspace,
    AUTOSKILL_HEADED: '0',
  };
  Reflect.deleteProperty(env, 'AUTOSKILL_BRIDGE_SERVER');

  const created = await execFileAsync(
    process.execPath,
    [MAIN_MJS, `--runtime-context=${token}`, 'project', 'create', '--name', 'Bridge 项目', '--url', 'http://127.0.0.1:8790'],
    { cwd: callerCwd, env },
  );
  const parsed = JSON.parse(created.stdout);
  assert.equal(parsed.created.name, 'Bridge 项目');
  assert.equal(existsSync(join(workspace, '.local', 'autoskill.db')), true);
});

test('qa.mjs runs doctor, init and validate cleanly in Node 24', async (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-qa-script-');
  const { stdout } = await execFileAsync(process.execPath, [QA_MJS, 'doctor'], { cwd: ROOT });
  const doctor = JSON.parse(stdout);
  assert.equal(doctor.node, process.versions.node);
  assert.equal(doctor.undici, true);
  assert.equal(doctor.ajv, true);
  assert.equal(doctor['playwright-core'], true);

  const projectRoot = join(workspace, 'qa-proj');
  await execFileAsync(process.execPath, [QA_MJS, 'init', projectRoot], { cwd: ROOT });
  assert.equal(existsSync(join(projectRoot, 'project.json')), true);
  const valRes = await execFileAsync(process.execPath, [QA_MJS, 'validate', projectRoot], { cwd: ROOT });
  assert.match(valRes.stdout, /校验通过/);
});

test('autoskill CLI wrapper works in checkout and returns exit 3 JSON when runtime is missing', async (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-wrap-');
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('cmd.exe', ['/c', CMD_WRAPPER, 'project', 'list'], {
      cwd: ROOT,
      env: { ...process.env, AUTOSKILL_WORKSPACE: workspace, AUTOSKILL_BRIDGE: 'off', AUTOSKILL_DEV_NODE: process.execPath },
    });
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.projects, []);
  } else {
    const { stdout } = await execFileAsync('sh', [SH_WRAPPER, 'project', 'list'], {
      cwd: ROOT,
      env: { ...process.env, AUTOSKILL_WORKSPACE: workspace, AUTOSKILL_BRIDGE: 'off', AUTOSKILL_DEV_NODE: process.execPath },
    });
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.projects, []);
  }

  const brokenDir = makeTempWorkspace(t, 'autoskill-missing-node-');
  const wrapperCopy = join(brokenDir, process.platform === 'win32' ? 'autoskill.cmd' : 'autoskill');
  cpSync(process.platform === 'win32' ? CMD_WRAPPER : SH_WRAPPER, wrapperCopy);
  if (process.platform !== 'win32') {
    chmodSync(wrapperCopy, 0o755);
  }
  const cleanEnv = { ...process.env, AUTOSKILL_WORKSPACE: workspace };
  Reflect.deleteProperty(cleanEnv, 'AUTOSKILL_DEV_NODE');
  writeFileSync(join(brokenDir, 'SKILL.md'), '');

  const missingResult = await new Promise((resolveDone) => {
    const cmd = process.platform === 'win32' ? 'cmd.exe' : 'sh';
    const args = process.platform === 'win32' ? ['/c', wrapperCopy, 'project', 'list'] : [wrapperCopy, 'project', 'list'];
    const child = spawn(cmd, args, { cwd: brokenDir, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.once('exit', (code) => resolveDone({ code, stdout }));
  });
  assert.equal(missingResult.code, 3);
  const errPayload = JSON.parse(missingResult.stdout);
  assert.match(errPayload.error, /runtime not found|runtime_missing|运行时|node/i);
});

function zeroPythonEnv(extra = {}) {
  const env = { ...process.env };
  const rawPath = env.PATH || env.Path || '';
  const filtered = rawPath.split(process.platform === 'win32' ? ';' : ':')
    .filter((entry) => entry && !/python|uv|\.venv|conda|anaconda|windowsapps/i.test(entry));
  const nodeDir = dirname(process.execPath);
  if (!filtered.some((entry) => entry.toLowerCase() === nodeDir.toLowerCase())) {
    filtered.unshift(nodeDir);
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') Reflect.deleteProperty(env, key);
  }
  env.PATH = filtered.join(process.platform === 'win32' ? ';' : ':');
  return { ...env, ...extra };
}

test('autoskill wrapper resolves node from PATH in checkout without AUTOSKILL_DEV_NODE under zero-Python PATH', async (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-wrap-nopynode-');
  const env = zeroPythonEnv({
    AUTOSKILL_WORKSPACE: workspace,
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_BRIDGE_SERVER: 'off',
  });
  Reflect.deleteProperty(env, 'AUTOSKILL_DEV_NODE');

  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const args = process.platform === 'win32' ? ['/c', CMD_WRAPPER, 'project', 'list'] : [SH_WRAPPER, 'project', 'list'];
  const result = await new Promise((resolveDone) => {
    const child = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('exit', (code) => resolveDone({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.projects, []);
});

test('main.mjs executes exit 0/1/2 and plan->validate flow with literal "=" strings under zero-Python PATH', async (t) => {
  const workspace = makeTempWorkspace(t, 'autoskill-zeropy-ws-');
  const workDir = makeTempWorkspace(t, 'autoskill-zeropy-cwd-');
  const env = zeroPythonEnv({
    AUTOSKILL_WORKSPACE: workspace,
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_BRIDGE_SERVER: 'off',
    AUTOSKILL_HEADED: '0',
  });

  const server = createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const port = server.address().port;

  const created = await runCli(['project', 'create', '--name', 'ZeroPy', '--url', `http://127.0.0.1:${port}`], env, workDir);
  assert.equal(created.code, 0, created.stderr);
  const pid = JSON.parse(created.stdout).created.id;

  await paths.withWorkspace(workspace, () => {
    projects.saveCases(pid, [builder.api_case('TC-FAIL-1', '失败用例', 'GET', '/fail', { status: 200 })]);
  });
  const failedRun = await runCli(['run', pid, '--case', 'TC-FAIL-1'], env, workDir);
  assert.equal(failedRun.code, 1, failedRun.stderr);
  assert.equal(JSON.parse(failedRun.stdout).status, 'Fail');

  const planFile = join(workDir, 'plan.json');
  writeFileSync(planFile, JSON.stringify({
    features: [{
      id: 'F-EQ',
      module: '=模块A&<1>',
      name: '公式转义验证',
      kind: 'display',
      scenarios: [{ id: 'F-EQ-S1', type: '正常', name: '公式字符展示正常' }],
    }],
    cases: [{
      id: 'TC-EQ-001',
      scenario: 'F-EQ-S1',
      module: '=模块A&<1>',
      title: "=CMD('calc') 验证",
      type: '功能',
      priority: 'P0',
      preconditions: '=1+1',
      steps: ['1. 输入 =SUM(A1:A2)'],
      expected: ['1. 显示 =SUM(A1:A2) & <ok>'],
    }],
  }), 'utf8');
  const pw = await runCli(['--session', 'zp-sess', 'plan', 'write', pid, '--file', planFile, '--requirement', '等号回归'], env, workDir);
  assert.equal(pw.code, 0, pw.stderr);
  const pwJson = JSON.parse(pw.stdout);
  assert.equal(pwJson.test_report?.status, 'ready');

  const ps = await runCli(['--session', 'zp-sess', 'plan', 'show'], env, workDir);
  assert.equal(ps.code, 0, ps.stderr);
  assert.equal(JSON.parse(ps.stdout).cases[0].preconditions, '=1+1');

  const validator = join(ROOT, 'skills', 'autoskill', 'references', 'test-cases', 'scripts', 'validate-test-cases.mjs');
  const valRes = await execFileAsync(process.execPath, [validator, pwJson.delivery_excel, '--expected-cases', '1'], { cwd: workDir, env });
  assert.equal(JSON.parse(valRes.stdout).ok, true);
});
