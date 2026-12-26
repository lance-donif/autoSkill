import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chrome, headed } from '../browser-config.mts';
import { withNamedLock } from '../locking.mts';
import { browserControl, childEnv, restricted } from '../paths.mts';
import * as runtimeIdentity from '../runtime-identity.mts';
import * as runtimeLog from '../runtime-log.mts';
import { exchange, type ExchangeInput } from './transport.mts';

export class AgentError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'AgentError';
    if (typeof code === 'string' && code) this.code = code;
  }
}

export interface AgentCallOptions {
  launch?: boolean;
  stdinText?: string | null;
  timeout?: number;
  check?: boolean;
  signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function discard(file: string): void {
  try { unlinkSync(file); } catch { /* Daemon may still hold handle. */ }
}

function readControl(file: string): Record<string, unknown> {
  try {
    const val: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
  } catch { return {}; }
}

function writeOwnerFile(file: string, data: Record<string, unknown>): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
  }
  renameSync(tmp, file);
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

let cachedUnixSocketOk: boolean | null = null;
function canUseUnixSocket(): boolean {
  if (cachedUnixSocketOk !== null) return cachedUnixSocketOk;
  if (process.platform === 'win32') {
    cachedUnixSocketOk = true;
    return true;
  }
  const probePath = join('/tmp', `autoskill-probe-${randomUUID()}.sock`);
  const probe = spawnSync(process.execPath, [
    '-e',
    `const net=require('node:net'),fs=require('node:fs');const p=${JSON.stringify(probePath)};const s=net.createServer();s.on('error',e=>{process.stdout.write(e.code||'ERR');process.exit(1);});s.listen(p,()=>{s.close(()=>{try{fs.unlinkSync(p)}catch{}process.stdout.write('OK');});});`,
  ], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  discard(probePath);
  cachedUnixSocketOk = probe.status === 0 && probe.stdout.trim() === 'OK';
  return cachedUnixSocketOk;
}

export function controllerPid(session: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(join(browserControl(), `${session}.pid`), 'ascii').trim(), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
}

function connection(session: string, args: readonly string[], { launch, stdinText, timeout = 60 }: AgentCallOptions): ExchangeInput {
  if (!session || /[\\/\0]/.test(session)) throw new AgentError('无效的浏览器会话');
  const folder = browserControl();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const target = withNamedLock('browser-controller', session, () => {
    const file = join(folder, session + '.owner.json');
    const owner = readControl(file);
    const pid = controllerPid(session);
    if (typeof owner.endpoint === 'string' && owner.endpoint && pid !== null && runtimeIdentity.owns(pid, owner)) {
      return {
        endpoint: owner.endpoint,
        authToken: typeof owner.token === 'string' && owner.token ? owner.token : null,
      };
    }
    if (!launch) {
      if (owner.endpoint && runtimeIdentity.isLocal(owner)) {
        throw new AgentError('浏览器进程已退出（若在独立命令间调用且未运行 autoskill dashboard，浏览器会在命令结束时被系统清理；请在同一命令中串联 record/browser 操作，或先启动 autoskill dashboard）');
      }
      throw new AgentError('录制器未启动，请先打开页面');
    }
    const key = 'autoskill-' + randomUUID();
    const useTcp = process.platform !== 'win32' && (process.env.AUTOSKILL_IPC_MODE === 'tcp' || !canUseUnixSocket());
    const authToken = useTcp ? randomBytes(32).toString('hex') : null;
    const address = process.platform === 'win32'
      ? '\\\\.\\pipe\\' + key
      : useTcp
        ? 'tcp://127.0.0.1:0'
        : join('/tmp', key + '.sock');
    const env: NodeJS.ProcessEnv = authToken ? { ...childEnv(), AUTOSKILL_IPC_TOKEN: authToken } : childEnv();
    const child = spawn(process.execPath, [fileURLToPath(new URL('./controller.mts', import.meta.url)), session, address], {
      detached: true, windowsHide: true, stdio: 'ignore', env,
    });
    const spawnState: { error: Error | null } = { error: null };
    child.on('error', (err) => { spawnState.error = err; });
    child.unref();
    if (child.pid === undefined) {
      throw new AgentError(`录制器启动失败（${spawnState.error ? spawnState.error.message : '未获取 PID'}）`);
    }
    writeFileSync(join(folder, session + '.pid'), String(child.pid));
    writeOwnerFile(file, {
      ...runtimeIdentity.current(child.pid),
      endpoint: address,
      ...(authToken ? { token: authToken } : {}),
    });
    if (useTcp) {
      const waitUntil = Date.now() + Math.min(timeout * 1000, 10000);
      while (Date.now() < waitUntil) {
        const updated = readControl(file);
        if (typeof updated.endpoint === 'string' && /^tcp:\/\/127\.0\.0\.1:[1-9]\d*$/.test(updated.endpoint)) {
          return {
            endpoint: updated.endpoint,
            authToken: typeof updated.token === 'string' && updated.token ? updated.token : authToken,
          };
        }
        if (spawnState.error) {
          discard(join(folder, session + '.pid'));
          discard(file);
          throw new AgentError(`录制器启动失败（${spawnState.error.message}）`);
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          discard(join(folder, session + '.pid'));
          discard(file);
          throw new AgentError(`录制器启动失败（${child.signalCode ? `signal=${child.signalCode}` : `exit=${child.exitCode}`}）`);
        }
        sleepSync(20);
      }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(child.pid, 'SIGTERM'); } catch { /* ignore */ }
      }
      discard(join(folder, session + '.pid'));
      discard(file);
      throw new AgentError('录制器 TCP IPC 启动超时');
    }
    return { endpoint: address, authToken: null };
  });
  return {
    endpoint: target.endpoint,
    ...(target.authToken ? { authToken: target.authToken } : {}),
    request: {
      launch,
      args,
      stdinText,
      deadline: Date.now() + timeout * 1000,
      ...(target.authToken ? { authToken: target.authToken } : {}),
    },
  };
}

function fail(error: unknown, args: readonly string[], options: AgentCallOptions): null {
  const msg = errorMessage(error);
  const code = error instanceof AgentError
    ? error.code
    : (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code ? error.code : undefined);
  if (options.check === false) return null;
  runtimeLog.warn('recorder', 'playwright.failed', { err: msg, meta: { op: args[0], ...(code ? { code } : {}) } });
  throw new AgentError(msg, code);
}

export function call(session: string, args: readonly string[], options: AgentCallOptions = {}): unknown {
  try {
    const input = JSON.stringify(connection(session, args, options));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./transport.mts', import.meta.url))], {
      input, encoding: 'utf8', timeout: (options.timeout ?? 60) * 1000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new AgentError(result.stderr?.trim() || `录制器通信进程异常退出（status=${result.status}）`);
    }
    const reply = JSON.parse(result.stdout) as Record<string, unknown>;
    if (reply.error) {
      const replyCode = typeof reply.code === 'string' && reply.code ? reply.code : undefined;
      throw new AgentError(String(reply.error), replyCode);
    }
    return reply.data;
  } catch (error) { return fail(error, args, options); }
}

export async function callAsync(session: string, args: readonly string[], options: AgentCallOptions = {}): Promise<unknown> {
  try {
    const timer = AbortSignal.timeout(Math.ceil((options.timeout ?? 60) * 1000));
    const signal = options.signal ? AbortSignal.any([timer, options.signal]) : timer;
    signal.throwIfAborted();
    const reply = await exchange(connection(session, args, options), signal);
    if (reply.error) {
      const replyCode = typeof reply.code === 'string' && reply.code ? reply.code : undefined;
      throw new AgentError(String(reply.error), replyCode);
    }
    return reply.data;
  } catch (error) { return fail(error, args, options); }
}

export const LAUNCH_SIGNS = [
  'crashpad', 'openprocess', 'failed to launch', 'chrome exited', 'browser process',
  'os error 5', 'access is denied', '拒绝访问', 'socket', 'daemon',
];

export function launchProblem(error: unknown): string {
  const text = errorMessage(error);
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

export function launchArgs(_allowedOrigins?: unknown, stateFile: string | null = null, insecureTls = false, browser: string | null = null) {
  return { executablePath: browser || chrome(), stateFile, ignoreHTTPSErrors: insecureTls, headed: headed() };
}

export function closeAllOwnedControllers(): number {
  let folder: string;
  try { folder = browserControl(); } catch { return 0; }
  if (!existsSync(folder)) return 0;
  let closedCount = 0;
  let files: string[] = [];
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
