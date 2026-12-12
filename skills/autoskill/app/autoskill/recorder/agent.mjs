// Call the bundled agent-browser binary under a fixed offline policy.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentBrowser, chrome, headed, missingAgentBrowserMessage, QUIET_CHROME_ARGS } from '../browser-config.mjs';
import * as browserTemp from '../browser-temp.mjs';
import * as store from '../core/store.mjs';
import { withNamedLock } from '../locking.mjs';
import { browserControl, childEnv, localPath, restricted } from '../paths.mjs';
import * as runtimeIdentity from '../runtime-identity.mjs';
import * as runtimeLog from '../runtime-log.mjs';

export class AgentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentError';
  }
}

function discard(file) {
  try { unlinkSync(file); } catch { /* Daemon may still hold handle. */ }
}

function scratch(session) {
  const key = createHash('sha256').update(session, 'utf-8').digest('hex').slice(0, 32);
  const folder = join(localPath(), 'agent-io', key, randomUUID().replaceAll('-', ''));
  mkdirSync(folder, { recursive: true });
  return folder;
}

function controlDirectory(session) {
  const folder = browserControl();
  mkdirSync(folder, { recursive: true });
  if (process.platform === 'win32' || Buffer.byteLength(join(folder, `${session}.sock`), 'utf-8') <= 103) return folder;
  let temporary = tmpdir();
  if (Buffer.byteLength(temporary, 'utf-8') > 25) temporary = '/tmp';
  const aliases = join(temporary, `asb-${process.getuid()}`);
  mkdirSync(aliases, { recursive: true, mode: 0o700 });
  const st = lstatSync(aliases);
  if (st.isSymbolicLink() || st.uid !== process.getuid()) {
    throw new AgentError(`浏览器临时连接目录不属于当前用户：${aliases}`);
  }
  chmodSync(aliases, 0o700);
  const alias = join(aliases, createHash('sha256').update(Buffer.from(folder, 'utf-8')).digest('hex').slice(0, 20));
  try {
    symlinkSync(folder, alias, 'dir');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const info = lstatSync(alias);
    if (!info.isSymbolicLink() || resolve(readlinkSync(alias)) !== resolve(folder)) {
      throw new AgentError(`浏览器临时连接地址与当前数据目录不一致：${alias}`);
    }
  }
  return alias;
}

function readControl(file) {
  try {
    const val = JSON.parse(readFileSync(file, 'utf-8'));
    return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
  } catch { return {}; }
}

export function controllerPid(session) {
  try {
    const pid = Number.parseInt(readFileSync(join(browserControl(), `${session}.pid`), 'ascii').trim(), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

function prepareController(session) {
  const folder = browserControl();
  return withNamedLock('browser-controller', session, () => {
    const ownerFile = join(folder, `${session}.owner.json`);
    const launchFile = join(folder, `${session}.launch.json`);
    const pid = controllerPid(session);
    if (runtimeIdentity.owns(pid, readControl(ownerFile))) return null;
    const starter = runtimeIdentity.decode(readControl(launchFile).owner);
    if (runtimeIdentity.owns(starter.pid, starter)) return null;
    const pidFile = join(folder, `${session}.pid`);
    if (existsSync(pidFile) || existsSync(ownerFile) || existsSync(launchFile)) {
      const retained = join(localPath(), 'relocations', `browser-${randomUUID().replaceAll('-', '')}`, 'runtime', 'browser-control');
      mkdirSync(retained, { recursive: true });
      for (const suffix of ['.pid', '.sock', '.owner.json', '.launch.json', '.port']) {
        const src = join(folder, `${session}${suffix}`);
        if (existsSync(src)) {
          try { renameSync(src, join(retained, `${session}${suffix}`)); } catch { /* Ignore missing/locked files. */ }
        }
      }
      store.write(join(retained, '..', 'state.json'), {
        state: 'unknown', session,
        reason: '原浏览器控制记录的机器、数据位置或进程出生信息不匹配；已保留，未发送命令或进程信号',
      });
    }
    const token = randomUUID().replaceAll('-', '');
    store.write(launchFile, { owner: runtimeIdentity.current(), token });
    return token;
  });
}

function rememberController(session, token) {
  const folder = browserControl();
  withNamedLock('browser-controller', session, () => {
    const ownerFile = join(folder, `${session}.owner.json`);
    const launchFile = join(folder, `${session}.launch.json`);
    const pid = controllerPid(session);
    if (pid !== null) store.write(ownerFile, runtimeIdentity.current(pid));
    else discard(ownerFile);
    if (token !== null && readControl(launchFile).token === token) discard(launchFile);
  });
}

function stripLifecycle(value) {
  if (Array.isArray(value)) return value.map(stripLifecycle);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (k !== 'lifecycle') out[k] = stripLifecycle(v);
    return out;
  }
  return value;
}

function parseAgentOutput(raw, problem, status, { check, started, op }) {
  let reply = null;
  try { if (raw) reply = JSON.parse(raw); } catch { reply = null; }
  if (Array.isArray(reply)) return stripLifecycle(reply);
  if (!reply || typeof reply !== 'object' || !reply.success) {
    if (!check) return null;
    const message = String((reply && typeof reply === 'object' ? reply.error : '') || problem || raw || `浏览器命令失败（退出码 ${status}）`).slice(0, 400);
    runtimeLog.warn('recorder', 'agent.failed', { ms: runtimeLog.elapsedMs(started), status, err: message, meta: { op } });
    throw new AgentError(message);
  }
  return stripLifecycle(reply.data);
}

function beginCall(session, args, launch) {
  const binary = agentBrowser();
  if (!binary) throw new AgentError(missingAgentBrowserMessage());
  const folder = scratch(session);
  const token = randomUUID().replaceAll('-', '');
  return {
    session, args, launch, folder,
    command: [binary, '--session', session, ...(launch ?? []), ...args, '--json'],
    // The recorder's own auto-accept of alert / beforeunload leaves the page paused and reports no dialog (0.43.0):
    // the next command waits 30 s and the tab is swapped for a blank one. Keep dialogs visible; the caller settles them.
    environment: childEnv({ AGENT_BROWSER_SOCKET_DIR: controlDirectory(session), AGENT_BROWSER_NO_AUTO_DIALOG: '1' }),
    tempKey: join(browserControl(), session),
    launchToken: prepareController(session),
    outPath: join(folder, `${token}.out`),
    errPath: join(folder, `${token}.err`),
    inPath: join(folder, `${token}.in`),
    started: performance.now(),
    op: args[0] ?? '',
  };
}

function openIo(ctx, stdinText) {
  if (ctx.launch) browserTemp.prepare(ctx.environment, ctx.tempKey);
  if (stdinText !== null) writeFileSync(ctx.inPath, stdinText, 'utf-8');
  return {
    outFd: openSync(ctx.outPath, 'w'),
    errFd: openSync(ctx.errPath, 'w'),
    inFd: stdinText !== null ? openSync(ctx.inPath, 'r') : 'ignore',
  };
}

function closeIo({ outFd, errFd, inFd }) {
  closeSync(outFd);
  closeSync(errFd);
  if (inFd !== 'ignore') closeSync(inFd);
}

function readIo(ctx) {
  return [
    existsSync(ctx.outPath) ? readFileSync(ctx.outPath, 'utf-8').trim() : '',
    existsSync(ctx.errPath) ? readFileSync(ctx.errPath, 'utf-8').trim() : '',
  ];
}

function finishCall(ctx) {
  try {
    rememberController(ctx.session, ctx.launchToken);
  } finally {
    discard(ctx.outPath);
    discard(ctx.errPath);
    discard(ctx.inPath);
    try { rmdirSync(ctx.folder); } catch { /* ignore */ }
    if ((ctx.launch || (ctx.args.length === 1 && ctx.args[0] === 'close')) && controllerPid(ctx.session) === null) {
      browserTemp.release(browserTemp.location(ctx.tempKey));
    }
  }
}

export function call(session, args, { launch = null, stdinText = null, timeout = 60, check = true } = {}) {
  const ctx = beginCall(session, args, launch);
  let done;
  let raw = '';
  let problem = '';
  try {
    const fds = openIo(ctx, stdinText);
    try {
      done = spawnSync(ctx.command[0], ctx.command.slice(1), {
        env: ctx.environment, stdio: [fds.inFd, fds.outFd, fds.errFd], timeout: Math.round(timeout * 1000), windowsHide: true,
      });
    } finally { closeIo(fds); }
    if (done.error?.code === 'ETIMEDOUT') {
      runtimeLog.warn('recorder', 'agent.failed', { ms: runtimeLog.elapsedMs(ctx.started), err: '浏览器命令超时', meta: { op: ctx.op } });
      throw new AgentError('浏览器命令超时');
    }
    if (done.error) throw new AgentError(done.error.message);
    [raw, problem] = readIo(ctx);
  } finally { finishCall(ctx); }
  return parseAgentOutput(raw, problem, done.status, { check, started: ctx.started, op: ctx.op });
}

export async function callAsync(session, args, { launch = null, stdinText = null, timeout = 60, check = true, signal = null } = {}) {
  const ctx = beginCall(session, args, launch);
  let status = null;
  let raw = '';
  let problem = '';
  try {
    if (signal?.aborted) throw new AgentError('操作已取消');
    const fds = openIo(ctx, stdinText);
    let child;
    try {
      child = spawn(ctx.command[0], ctx.command.slice(1), {
        env: ctx.environment, stdio: [fds.inFd, fds.outFd, fds.errFd], windowsHide: true,
      });
    } finally { closeIo(fds); }
    status = await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(val);
      };
      const terminate = () => {
        try { child.kill('SIGKILL'); } catch { try { child.kill(); } catch { /* ignore */ } }
      };
      const onAbort = () => { terminate(); finish(rejectPromise, new AgentError('操作已取消')); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        terminate();
        runtimeLog.warn('recorder', 'agent.failed', { ms: runtimeLog.elapsedMs(ctx.started), err: '浏览器命令超时', meta: { op: ctx.op } });
        finish(rejectPromise, new AgentError('浏览器命令超时'));
      }, Math.max(1000, Math.round(timeout * 1000)));
      timer.unref();
      child.once('error', (err) => finish(rejectPromise, new AgentError(err.message)));
      child.once('exit', (code) => finish(resolvePromise, code));
    });
    [raw, problem] = readIo(ctx);
  } finally { finishCall(ctx); }
  return parseAgentOutput(raw, problem, status, { check, started: ctx.started, op: ctx.op });
}

export const LAUNCH_SIGNS = [
  'crashpad', 'openprocess', 'failed to launch', 'chrome exited', 'browser process',
  'os error 5', 'access is denied', '拒绝访问', 'socket', 'daemon',
];

export function launchProblem(error) {
  const text = String(error?.message ?? error);
  const reason = restricted();
  if (reason || LAUNCH_SIGNS.some((sign) => text.toLowerCase().includes(sign))) {
    const hint = reason
      ? `当前进程受限（${reason}），浏览器在这里起不来；让 autoSkill 后台服务保持运行后重试，或给当前会话完全访问权限`
      : '浏览器没有启动成功。最常见的原因是命令运行在受限沙箱里（启动进程、证书或用户目录被拦）：'
        + '让 autoSkill 后台服务保持运行（DeepSeek Harness 里启用插件，或用户在自己的终端运行 autoskill.cmd dashboard），'
        + '把环境变量 AUTOSKILL_BRIDGE 设为 on 后重试，命令就会交给后台服务执行；或者给当前会话完全访问权限。'
        + '如果不在沙箱里，运行 autoskill doctor --launch 检查随包文件';
    return `${hint}。原始信息：${text.slice(0, 240)}`;
  }
  return text;
}

export function launchArgs(_allowedOrigins, stateFile = null, insecureTls = false, browser = null) {
  const quiet = QUIET_CHROME_ARGS.filter((arg) => !arg.includes(','));
  let flags = ['--args', ['--no-startup-window', ...quiet, ...(headed() ? ['--start-maximized'] : [])].join('\n')];
  const chosenBrowser = browser || chrome();
  if (chosenBrowser) flags = ['--executable-path', chosenBrowser, ...flags];
  if (stateFile) flags = ['--state', String(stateFile), ...flags];
  if (insecureTls) flags = ['--ignore-https-errors', ...flags];
  if (headed()) flags = ['--headed', ...flags];
  return flags;
}

export const launch_problem = launchProblem;
export const launch_args = launchArgs;

export function closeAllOwnedControllers() {
  let folder;
  try { folder = browserControl(); } catch { return 0; }
  if (!existsSync(folder)) return 0;
  let closedCount = 0;
  let files = [];
  try { files = readdirSync(folder); } catch { return 0; }
  for (const name of files) {
    if (!name.endsWith('.pid')) continue;
    const session = name.slice(0, -4);
    const pid = controllerPid(session);
    if (pid === null || pid === process.pid) continue;
    const owner = readControl(join(folder, `${session}.owner.json`));
    if (!runtimeIdentity.owns(pid, owner)) continue;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 2000 });
      } else {
        process.kill(pid, 'SIGTERM');
      }
      closedCount += 1;
    } catch { /* already gone */ }
    for (const suffix of ['.pid', '.sock', '.owner.json', '.launch.json', '.port']) {
      discard(join(folder, `${session}${suffix}`));
    }
  }
  return closedCount;
}
