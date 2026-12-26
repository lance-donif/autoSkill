// Run a command through the local autoSkill service when this process is sandboxed.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';
import * as cliArguments from './cli-arguments.mts';
import * as commandInput from './command-input.mts';
import { isInside, readJsonStrict } from './files.mts';
import * as paths from './paths.mts';
import * as screenshots from './recorder/screenshots.mts';
import * as runtimeLog from './runtime-log.mts';
import { sessionId as currentSessionId } from './task-context.mts';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const MAIN_MJS = join(THIS_DIR, 'main.mts');
const loopbackAgent = new Agent({ connect: { timeout: 10_000 } });

export const RESTRICTED =
  '当前命令运行在受限沙箱里（{reason}），在这里不能保存数据，也不能启动浏览器。{why}'
  + '解决办法二选一：1) 让 autoSkill 后台服务在沙箱外运行——在 DeepSeek Harness 里启用 autoSkill 插件，'
  + '或请用户在自己的终端里运行 {entry} dashboard 并保持窗口不关——然后原样重试本命令，它会自动交给后台服务执行；'
  + '2) 给当前会话完全访问权限后重试。'
  + '不要改用 AUTOSKILL_WORKSPACE 换目录或改 USERPROFILE：数据会和仪表盘分家，浏览器也仍然起不来。';

interface BridgeHttpError extends Error {
  status?: number;
  detail?: unknown;
}

interface ForwardOptions {
  callerCwd?: string | null;
  attachments?: unknown[] | null;
}

interface ForwardBody {
  argv: string[];
  stdin: string | null;
  msys_root: string | null;
  headed: string | null;
  session_id: string | null;
  host: string;
  host_session_id: string;
  caller_cwd?: string;
  attachments?: unknown[];
  case_skill?: string;
}

interface RequestInitOptions {
  method: string;
  dispatcher: Agent;
  signal: AbortSignal;
  headers?: Record<string, string>;
  body?: string;
}

export function restrictedMessage(reason: unknown, why: unknown): string {
  return RESTRICTED
    .replace('{reason}', String(reason))
    .replace('{why}', String(why))
    .replace('{entry}', join(paths.SKILL, 'autoskill.cmd'));
}

export const DEFAULT_PORT = 8787;

export function enabled(): boolean {
  return process.env.AUTOSKILL_BRIDGE_SERVER !== 'off';
}

function normCase(value: unknown): string {
  const text = String(value || '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

let _bridgeToken: string | null = null;

function serviceAnnouncementFiles(): string[] {
  return [paths.serviceFile(), join(paths.SKILL, 'workspace', '.local', 'service.json')];
}

function readServiceToken(port: number): string | null {
  for (const file of serviceAnnouncementFiles()) {
    try {
      const data = readJsonStrict(file) as Record<string, unknown> | null;
      if (Number(data?.port) === port && typeof data?.token === 'string' && data.token) {
        return data.token;
      }
    } catch {
      // Ignore unreadable service announcements.
    }
  }
  return null;
}

export function createToken(): string {
  return randomBytes(24).toString('hex');
}

export function verifyToken(candidate: unknown, expectedOverride?: string | null): boolean {
  const expectedToken = typeof expectedOverride === 'string' && expectedOverride ? expectedOverride : _bridgeToken;
  if (!expectedToken || typeof candidate !== 'string' || !candidate) return false;
  const expected = Buffer.from(expectedToken, 'utf8');
  const provided = Buffer.from(candidate, 'utf8');
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

async function _request(
  port: number,
  path: string,
  body: unknown,
  timeoutSec: number,
  extraHeaders: Record<string, string> = {},
): Promise<unknown> {
  const url = `http://127.0.0.1:${port}${path}`;
  const timeoutMs = Math.max(1000, Math.round(Number(timeoutSec) * 1000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('bridge request timeout')), timeoutMs);
  timer.unref();
  try {
    const init: RequestInitOptions = {
      method: body === null || body === undefined ? 'GET' : 'POST',
      dispatcher: loopbackAgent,
      signal: controller.signal,
    };
    if (body !== null && body !== undefined) {
      init.headers = { 'Content-Type': 'application/json', 'X-Autoskill-Bridge': '1', ...extraHeaders };
      init.body = JSON.stringify(body);
    }
    const response = await undiciFetch(url, init);
    const raw = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const err: BridgeHttpError = new Error(`HTTP ${response.status}`);
      err.status = response.status;
      err.detail = parsed?.detail;
      throw err;
    }
    if (parsed === null) {
      throw new Error('后台服务返回了无效响应');
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

export async function service(): Promise<[number | null, string]> {
  const ports: number[] = [];
  const envPort = process.env.AUTOSKILL_BRIDGE_PORT || '';
  if (/^\d+$/.test(envPort)) {
    ports.push(Number.parseInt(envPort, 10));
  }
  for (const file of [paths.serviceFile(), join(paths.SKILL, 'workspace', '.local', 'service.json')]) {
    try {
      const data = readJsonStrict(file) as Record<string, unknown> | null;
      if (Number.isInteger(Number(data?.port))) {
        ports.push(Number(data?.port));
      }
    } catch {
      // Ignore unreadable service announcements.
    }
  }
  ports.push(DEFAULT_PORT);

  const seen = new Set<number>();
  for (const port of ports) {
    if (seen.has(port)) continue;
    seen.add(port);
    let status: Record<string, unknown>;
    try {
      status = (await _request(port, '/api/status', null, 4)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (status?.name !== 'autoSkill' || normCase(status?.skill_path) !== normCase(paths.SKILL)) {
      continue;
    }
    if (!Object.hasOwn(status, 'bridge')) {
      return [
        null,
        '正在运行的 autoSkill 后台服务是旧版本，不能代为执行命令；请重启它'
        + '（在 DeepSeek Harness 里停用再启用 autoSkill 插件，或关掉后重新运行 autoskill.cmd dashboard）。',
      ];
    }
    if (normCase(status?.workspace) !== normCase(paths.workspace())) {
      return [
        null,
        `正在运行的 autoSkill 后台服务用的是另一个数据目录（${String(status.workspace)}）；去掉自己设置的 AUTOSKILL_WORKSPACE 后重试。`,
      ];
    }
    if (!status.bridge) {
      return [null, '后台服务关闭了代为执行功能（AUTOSKILL_BRIDGE_SERVER=off）。'];
    }
    return [port, ''];
  }
  return [null, '没有发现正在运行的 autoSkill 后台服务。'];
}

export async function forward(
  port: number,
  argv: string[],
  stdinText: string | null = null,
  { callerCwd = null, attachments = null }: ForwardOptions = {},
) {
  const identity = currentSessionId();
  let forwarded = [...argv];
  while (forwarded.length && (forwarded[0] === '--session' || forwarded[0]?.startsWith('--session='))) {
    forwarded = forwarded[0] === '--session' ? forwarded.slice(2) : forwarded.slice(1);
  }
  const body: ForwardBody = {
    argv: [`--session=${identity || ''}`, ...forwarded],
    stdin: stdinText,
    msys_root: process.env.AUTOSKILL_MSYS_ROOT ?? null,
    headed: process.env.AUTOSKILL_HEADED ?? null,
    session_id: identity ? String(identity) : null,
    host: process.env.AUTOSKILL_HOST || 'generic',
    host_session_id: process.env.AUTOSKILL_HOST_SESSION_ID || '',
  };
  if (callerCwd !== null && callerCwd !== undefined) {
    body.caller_cwd = callerCwd;
    body.argv.unshift(`--input-base=${callerCwd}`);
  }
  if (attachments?.length) {
    body.attachments = attachments;
  }
  if (Object.hasOwn(process.env, 'AUTOSKILL_CASE_SKILL')) {
    body.case_skill = process.env.AUTOSKILL_CASE_SKILL ? String(paths.caseSkill()) : '';
  }
  const token = readServiceToken(port);
  const extraHeaders: Record<string, string> = token ? { 'X-Autoskill-Bridge-Token': token } : {};
  try {
    return await _request(port, '/api/bridge', body, 3600, extraHeaders);
  } catch (error: unknown) {
    const err = error as BridgeHttpError;
    let message: string;
    if (typeof err?.status === 'number') {
      message = typeof err.detail === 'string' ? err.detail : `后台服务拒绝了请求（${err.status}）`;
    } else {
      message = `和 autoSkill 后台服务的连接中断了（${err?.name || 'Error'}）；命令可能已经执行了一部分，`
        + '先用 autoskill record status 看看再决定是否重试';
    }
    runtimeLog.warn('bridge', 'bridge.forward_error', { err: message, meta: { port, cmd: runtimeLog.safeArgv(argv) } });
    return { exit: 2, stdout: `${JSON.stringify({ error: message }, null, 1)}\n`, stderr: '' };
  }
}

export function check(argv: string[]): void {
  const parser = cliArguments.parser() as unknown as { parse_args(input: string[]): Record<string, unknown> };
  const args = parser.parse_args(argv);
  if (args.command === 'dashboard') {
    throw new Error('后台服务已经在运行，不需要再启动 dashboard');
  }
  if (args.command === 'pack' && args.full) {
    throw new Error('pack --full 需要在沙箱外直接运行（它要把文件写到 autoSkill 目录之外）');
  }
  if (args.command === 'pack' && args.include_secrets) {
    throw new Error('带凭据的分享包需要在沙箱外直接运行 autoskill pack --include-secrets');
  }
  const root = resolve(paths.workspace());
  const outputs = args.out ? [args.out] : [];
  const cmdArgs = Array.isArray(args.args) ? (args.args as string[]) : [];
  if (args.command === 'browser' && cmdArgs[0] === 'screenshot') {
    const [, positional, directory] = screenshots.arguments(cmdArgs.slice(1));
    for (const output of positional) {
      screenshots.outputPath(output, root);
    }
    if (directory) {
      screenshots.outputPath(directory, root);
    }
  }
  for (const out of outputs) {
    const target = resolve(root, String(out));
    if (!isInside(root, target)) {
      throw new Error(`通过后台服务执行时，输出位置必须在 autoSkill 数据目录内（${root}）；省略输出位置即可使用默认位置`);
    }
  }
}

interface ChildResult {
  exit: number;
  stdout: string;
  stderr: string;
}

function executeChild(
  argv: string[],
  inPath: string,
  outPath: string,
  errPath: string,
  extra: Record<string, string>,
): Promise<ChildResult> {
  const started = performance.now();
  return new Promise((resolvePromise) => {
    const fds: number[] = [];
    const cleanupFds = () => {
      for (const fd of fds) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
      fds.length = 0;
    };

    let outFd: number;
    let errFd: number;
    let inFd: number;
    try {
      outFd = openSync(outPath, 'w');
      fds.push(outFd);
      errFd = openSync(errPath, 'w');
      fds.push(errFd);
      inFd = openSync(inPath, 'r');
      fds.push(inFd);
    } catch (error: unknown) {
      cleanupFds();
      const exc = error instanceof Error ? error : new Error(String(error));
      runtimeLog.error('bridge', 'bridge.failed', { exc, ms: runtimeLog.elapsedMs(started) });
      resolvePromise({
        exit: 2,
        stdout: `${JSON.stringify({ error: `打开后台命令临时文件失败：${exc.message}` }, null, 1)}\n`,
        stderr: '',
      });
      return;
    }

    let child: ReturnType<typeof spawn> | undefined;
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupFds();
      let stdout = '';
      let stderr = '';
      try {
        stdout = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
        stderr = existsSync(errPath) ? readFileSync(errPath, 'utf8').slice(-2000) : '';
      } finally {
        for (const file of [outPath, errPath, inPath]) {
          try {
            unlinkSync(file);
          } catch {
            // Ignore unlink errors.
          }
        }
      }
      let finalCode = code;
      if (timedOut || finalCode === null || finalCode === undefined) {
        finalCode = 2;
        stdout = `${JSON.stringify({ error: '命令执行超过一小时，已被后台服务终止' }, null, 1)}\n`;
        runtimeLog.error('bridge', 'bridge.timeout', {
          ms: runtimeLog.elapsedMs(started),
          err: stderr.slice(-300),
          meta: { cmd: runtimeLog.safeArgv(argv) },
        });
      } else if (finalCode !== 0 && finalCode !== 1) {
        runtimeLog.warn('bridge', 'bridge.failed', {
          status: finalCode,
          ms: runtimeLog.elapsedMs(started),
          err: stderr.slice(-300),
          meta: { cmd: runtimeLog.safeArgv(argv) },
        });
      }
      resolvePromise({ exit: finalCode, stdout, stderr });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill('SIGKILL');
      } catch {
        // Ignore kill error.
      }
    }, 3500 * 1000);
    timer.unref();

    try {
      child = spawn(process.execPath, [MAIN_MJS, ...argv], {
        cwd: paths.workspace(),
        env: paths.childEnv(extra),
        stdio: [inFd, outFd, errFd],
        windowsHide: true,
      });
    } catch (error: unknown) {
      cleanupFds();
      clearTimeout(timer);
      for (const file of [outPath, errPath, inPath]) {
        try {
          unlinkSync(file);
        } catch {
          // Ignore unlink errors.
        }
      }
      const exc = error instanceof Error ? error : new Error(String(error));
      runtimeLog.error('bridge', 'bridge.failed', { exc, ms: runtimeLog.elapsedMs(started) });
      resolvePromise({
        exit: 2,
        stdout: `${JSON.stringify({ error: `启动后台命令失败：${exc.message}` }, null, 1)}\n`,
        stderr: '',
      });
      return;
    }

    child.once('error', () => finish(2));
    child.once('close', (code) => finish(code ?? 2));
  });
}

export async function execute(
  argv: string[],
  stdinText: string | null = null,
  msysRoot: string | null = null,
  headed: boolean | string | null = null,
  sessionId: string | null = null,
  caseSkill: string | null = null,
  callerCwd: string | null = null,
  attachments: unknown[] | null = null,
  host = 'generic',
  hostSessionId = '',
): Promise<ChildResult> {
  check(argv);
  if (sessionId !== null && sessionId !== undefined && typeof sessionId !== 'string') {
    throw new Error('会话标识需要是文字');
  }
  const extra: Record<string, string> = {
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_WORKSPACE: String(paths.workspace()),
    AUTOSKILL_SESSION: sessionId || '',
    AUTOSKILL_BRIDGE_OUTPUT_ROOT: resolve(paths.workspace()),
  };
  if (typeof host !== 'string' || !host || typeof hostSessionId !== 'string') {
    throw new Error('宿主与宿主会话标识需要是文字');
  }
  extra.AUTOSKILL_HOST = host;
  extra.AUTOSKILL_HOST_SESSION_ID = hostSessionId;
  if (callerCwd !== null && callerCwd !== undefined) {
    if (typeof callerCwd !== 'string') throw new Error('调用目录需要是路径文字');
    extra.AUTOSKILL_CALLER_CWD = callerCwd;
  }
  if (caseSkill !== null && caseSkill !== undefined) {
    if (typeof caseSkill !== 'string') throw new Error('用例 Skill 目录需要是路径文字');
    extra.AUTOSKILL_CASE_SKILL = caseSkill;
  }
  if (headed !== null && headed !== undefined) {
    if (typeof headed === 'boolean') {
      extra.AUTOSKILL_HEADED = headed ? '1' : '0';
    } else if (headed === '0' || headed === '1') {
      extra.AUTOSKILL_HEADED = headed;
    } else {
      throw new Error('显示浏览器窗口需要是布尔值或 0/1');
    }
  }
  if (msysRoot) {
    extra.AUTOSKILL_MSYS_ROOT = msysRoot;
  }

  const folder = join(paths.localPath(), 'bridge-io');
  mkdirSync(folder, { recursive: true });
  const token = randomUUID();
  const outPath = join(folder, `b${token}.out`);
  const errPath = join(folder, `b${token}.err`);
  const inPath = join(folder, `b${token}.in`);
  const inputFolder = mkdtempSync(join(folder, 'inputs-'));
  try {
    if (attachments?.length) {
      extra.AUTOSKILL_INPUT_MAP = JSON.stringify(commandInput.materializeAttachments(attachments, inputFolder));
    }
    writeFileSync(inPath, stdinText || '', 'utf8');
    return await executeChild(argv, inPath, outPath, errPath, extra);
  } finally {
    try {
      rmSync(inputFolder, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function announce(port: number, options: { token?: string } = {}): string {
  const token = typeof options.token === 'string' && options.token ? options.token : createToken();
  _bridgeToken = token;
  const dir = paths.localPath();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'service.json');
  const tmp = `${file}.${randomUUID().replaceAll('-', '')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ port, pid: process.pid, token }), 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== 'win32') {
      chmodSync(tmp, 0o600);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup errors.
    }
    throw error;
  }
  return token;
}

export function withdraw(): void {
  try {
    const file = paths.serviceFile();
    const info = readJsonStrict(file) as Record<string, unknown> | null;
    if (info?.pid === process.pid) {
      unlinkSync(file);
      _bridgeToken = null;
    }
  } catch {
    // Ignore missing or concurrently replaced service announcement.
  }
}

