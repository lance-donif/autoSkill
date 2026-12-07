// Run a command through the local autoSkill service when this process is sandboxed.
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';
import * as cliArguments from './cli-arguments.mjs';
import * as commandInput from './command-input.mjs';
import { isInside } from './files.mjs';
import * as paths from './paths.mjs';
import * as screenshots from './recorder/screenshots.mjs';
import * as runtimeLog from './runtime-log.mjs';
import { sessionId as currentSessionId } from './task-context.mjs';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const MAIN_MJS = join(THIS_DIR, 'main.mjs');
const loopbackAgent = new Agent({ connect: { timeout: 10_000 } });

export const RESTRICTED =
  '当前命令运行在受限沙箱里（{reason}），在这里不能保存数据，也不能启动浏览器。{why}'
  + '解决办法二选一：1) 让 autoSkill 后台服务在沙箱外运行——在 DeepSeek Harness 里启用 autoSkill 插件，'
  + '或请用户在自己的终端里运行 {entry} dashboard 并保持窗口不关——然后原样重试本命令，它会自动交给后台服务执行；'
  + '2) 给当前会话完全访问权限后重试。'
  + '不要改用 AUTOSKILL_WORKSPACE 换目录或改 USERPROFILE：数据会和仪表盘分家，浏览器也仍然起不来。';

export function restrictedMessage(reason, why) {
  return RESTRICTED
    .replace('{reason}', String(reason))
    .replace('{why}', String(why))
    .replace('{entry}', join(paths.SKILL, 'autoskill.cmd'));
}

export const DEFAULT_PORT = 8787;

export function enabled() {
  return process.env.AUTOSKILL_BRIDGE_SERVER !== 'off';
}

function normCase(value) {
  const text = String(value || '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

async function _request(port, path, body, timeoutSec) {
  const url = `http://127.0.0.1:${port}${path}`;
  const timeoutMs = Math.max(1000, Math.round(Number(timeoutSec) * 1000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('bridge request timeout')), timeoutMs);
  timer.unref();
  try {
    const init = {
      method: body === null || body === undefined ? 'GET' : 'POST',
      dispatcher: loopbackAgent,
      signal: controller.signal,
    };
    if (body !== null && body !== undefined) {
      init.headers = { 'Content-Type': 'application/json', 'X-Autoskill-Bridge': '1' };
      init.body = JSON.stringify(body);
    }
    const response = await undiciFetch(url, init);
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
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

export async function service() {
  const ports = [];
  if (/^\d+$/.test(process.env.AUTOSKILL_BRIDGE_PORT || '')) {
    ports.push(Number.parseInt(process.env.AUTOSKILL_BRIDGE_PORT, 10));
  }
  for (const file of [paths.serviceFile(), join(paths.SKILL, 'workspace', '.local', 'service.json')]) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isInteger(Number(data?.port))) {
        ports.push(Number(data.port));
      }
    } catch {
      // Ignore unreadable service announcements.
    }
  }
  ports.push(DEFAULT_PORT);

  const seen = new Set();
  for (const port of ports) {
    if (seen.has(port)) continue;
    seen.add(port);
    let status;
    try {
      status = await _request(port, '/api/status', null, 4);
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
        `正在运行的 autoSkill 后台服务用的是另一个数据目录（${status.workspace}）；去掉自己设置的 AUTOSKILL_WORKSPACE 后重试。`,
      ];
    }
    if (!status.bridge) {
      return [null, '后台服务关闭了代为执行功能（AUTOSKILL_BRIDGE_SERVER=off）。'];
    }
    return [port, ''];
  }
  return [null, '没有发现正在运行的 autoSkill 后台服务。'];
}

export async function forward(port, argv, stdinText = null, { callerCwd = null, attachments = null } = {}) {
  const identity = currentSessionId();
  let forwarded = [...argv];
  while (forwarded.length && (forwarded[0] === '--session' || forwarded[0].startsWith('--session='))) {
    forwarded = forwarded[0] === '--session' ? forwarded.slice(2) : forwarded.slice(1);
  }
  const body = {
    argv: [`--session=${identity || ''}`, ...forwarded],
    stdin: stdinText,
    msys_root: process.env.AUTOSKILL_MSYS_ROOT ?? null,
    headed: process.env.AUTOSKILL_HEADED ?? null,
    session_id: identity,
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
  try {
    return await _request(port, '/api/bridge', body, 3600);
  } catch (error) {
    let message;
    if (typeof error?.status === 'number') {
      message = typeof error.detail === 'string' ? error.detail : `后台服务拒绝了请求（${error.status}）`;
    } else {
      message = `和 autoSkill 后台服务的连接中断了（${error?.name || 'Error'}）；命令可能已经执行了一部分，`
        + '先用 autoskill record status 看看再决定是否重试';
    }
    runtimeLog.warn('bridge', 'bridge.forward_error', { err: message, meta: { port, cmd: runtimeLog.safeArgv(argv) } });
    return { exit: 2, stdout: `${JSON.stringify({ error: message }, null, 1)}\n`, stderr: '' };
  }
}

export function check(argv) {
  let args;
  try {
    args = cliArguments.parser().parse_args(argv);
  } catch {
    return;
  }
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
  if (args.command === 'browser' && args.args?.[0] === 'screenshot') {
    const [, positional, directory] = screenshots.arguments(args.args.slice(1));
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

function executeChild(argv, inPath, outPath, errPath, extra) {
  const started = performance.now();
  return new Promise((resolvePromise) => {
    const outFd = openSync(outPath, 'w');
    const errFd = openSync(errPath, 'w');
    const inFd = openSync(inPath, 'r');
    let child;
    let timedOut = false;
    let settled = false;

    const cleanupFds = () => {
      for (const fd of [outFd, errFd, inFd]) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    };

    const finish = (code) => {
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
    } catch (error) {
      cleanupFds();
      clearTimeout(timer);
      runtimeLog.error('bridge', 'bridge.failed', { exc: error, ms: runtimeLog.elapsedMs(started) });
      resolvePromise({
        exit: 2,
        stdout: `${JSON.stringify({ error: `启动后台命令失败：${error.message}` }, null, 1)}\n`,
        stderr: '',
      });
      return;
    }

    child.once('error', () => finish(2));
    child.once('close', (code) => finish(code ?? 2));
  });
}

export async function execute(
  argv,
  stdinText = null,
  msysRoot = null,
  headed = null,
  sessionId = null,
  caseSkill = null,
  callerCwd = null,
  attachments = null,
  host = 'generic',
  hostSessionId = '',
) {
  check(argv);
  if (sessionId !== null && sessionId !== undefined && typeof sessionId !== 'string') {
    throw new Error('会话标识需要是文字');
  }
  const extra = {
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
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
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

export function announce(port) {
  const file = join(paths.localPath(), 'service.json');
  mkdirSync(paths.localPath(), { recursive: true });
  writeFileSync(file, JSON.stringify({ port, pid: process.pid }), 'utf8');
}

export function withdraw() {
  try {
    const file = paths.serviceFile();
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (info?.pid === process.pid) {
      unlinkSync(file);
    }
  } catch {
    // Ignore missing or concurrently replaced service announcement.
  }
}

export const restricted_message = restrictedMessage;
