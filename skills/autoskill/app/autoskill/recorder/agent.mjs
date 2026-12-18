import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chrome, headed } from '../browser-config.mjs';
import * as store from '../core/store.mjs';
import { withNamedLock } from '../locking.mjs';
import { browserControl, childEnv, restricted } from '../paths.mjs';
import * as runtimeIdentity from '../runtime-identity.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import { exchange } from './transport.mjs';

export class AgentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentError';
  }
}

function discard(file) {
  try { unlinkSync(file); } catch { /* Daemon may still hold handle. */ }
}

function readControl(file) {
  try {
    const val = JSON.parse(readFileSync(file, 'utf-8'));
    return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
  } catch { return {}; }
}


let cachedUnixSocketOk = null;
function canUseUnixSocket() {
  if (cachedUnixSocketOk !== null) return cachedUnixSocketOk;
  if (process.platform === 'win32') { cachedUnixSocketOk = true; return true; }
  const probePath = join('/tmp', `autoskill-probe-${randomUUID()}.sock`);
  const probe = spawnSync(process.execPath, [
    '-e',
    `const net=require('node:net'),fs=require('node:fs');const p=${JSON.stringify(probePath)};const s=net.createServer();s.on('error',e=>{process.stdout.write(e.code||'ERR');process.exit(1);});s.listen(p,()=>{s.close(()=>{try{fs.unlinkSync(p)}catch{}process.stdout.write('OK');});});`,
  ], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  discard(probePath);
  cachedUnixSocketOk = probe.status === 0 && probe.stdout.trim() === 'OK';
  return cachedUnixSocketOk;
}

function allocateLoopbackTcpEndpoint() {
  const res = spawnSync(process.execPath, [
    '-e',
    "const net=require('node:net');const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)));});",
  ], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  const port = Number.parseInt(String(res.stdout || '').trim(), 10);
  if (!Number.isInteger(port) || port <= 0) throw new AgentError('无法分配本地回环 TCP 端口用于录制器通信');
  return `tcp://127.0.0.1:${port}`;
}

export function controllerPid(session) {
  try {
    const pid = Number.parseInt(readFileSync(join(browserControl(), `${session}.pid`), 'ascii').trim(), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

function connection(session, args, { launch, stdinText, timeout = 60 }) {
  if (!session || /[\\/\0]/.test(session)) throw new AgentError('无效的浏览器会话');
  const folder = browserControl();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const endpoint = withNamedLock('browser-controller', session, () => {
    const file = join(folder, session + '.owner.json');
    const owner = readControl(file);
    if (owner.endpoint && runtimeIdentity.owns(controllerPid(session), owner)) return owner.endpoint;
    if (!launch) {
      if (owner.endpoint && runtimeIdentity.isLocal(owner)) {
        throw new AgentError('浏览器进程已退出（若在独立命令间调用且未运行 autoskill dashboard，浏览器会在命令结束时被系统清理；请在同一命令中串联 record/browser 操作，或先启动 autoskill dashboard）');
      }
      throw new AgentError('录制器未启动，请先打开页面');
    }
    const key = 'autoskill-' + randomUUID();
    const useTcp = process.platform !== 'win32' && (process.env.AUTOSKILL_IPC_MODE === 'tcp' || !canUseUnixSocket());
    const address = process.platform === 'win32'
      ? '\\\\.\\pipe\\' + key
      : useTcp
        ? allocateLoopbackTcpEndpoint()
        : join('/tmp', key + '.sock');
    const child = spawn(process.execPath, [fileURLToPath(new URL('./controller.mjs', import.meta.url)), session, address], {
      detached: true, windowsHide: true, stdio: 'ignore', env: childEnv(),
    });
    child.unref();
    writeFileSync(join(folder, session + '.pid'), String(child.pid));
    store.write(file, { ...runtimeIdentity.current(child.pid), endpoint: address });
    return address;
  });
  return { endpoint, request: { launch, args, stdinText, deadline: Date.now() + timeout * 1000 } };
}

function fail(error, args, options) {
  if (options.check === false) return null;
  runtimeLog.warn('recorder', 'playwright.failed', { err: error.message, meta: { op: args[0] } });
  throw new AgentError(error.message);
}

export function call(session, args, options = {}) {
  try {
    const input = JSON.stringify(connection(session, args, options));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./transport.mjs', import.meta.url))], {
      input, encoding: 'utf8', timeout: (options.timeout ?? 60) * 1000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const reply = JSON.parse(result.stdout);
    if (reply.error) throw new AgentError(reply.error);
    return reply.data;
  } catch (error) { return fail(error, args, options); }
}

export async function callAsync(session, args, options = {}) {
  try {
    const timer = AbortSignal.timeout(Math.ceil((options.timeout ?? 60) * 1000));
    const signal = options.signal ? AbortSignal.any([timer, options.signal]) : timer;
    signal.throwIfAborted();
    const reply = await exchange(connection(session, args, options), signal);
    if (reply.error) throw new AgentError(reply.error);
    return reply.data;
  } catch (error) { return fail(error, args, options); }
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
  return { executablePath: browser || chrome(), stateFile, ignoreHTTPSErrors: insecureTls, headed: headed() };
}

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
