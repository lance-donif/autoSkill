// DeepSeek Harness host entry: registers the autoSkill skill and runs its dashboard.
// Host interactions adapt the portable skill and application services.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultWorkspace, workspaceFor } from './data-root.mjs';
import { attachHostAdapter } from './host-adapter.mjs';
import { attachHostBackend } from './host-backend.mjs';
import { hostGuidance } from './host-guidance.mjs';
import { registerHostRoute } from './host-routes.mjs';
import { emitRuntimeLog } from './runtime-log.mjs';

export { defaultWorkspace } from './data-root.mjs';

export const name = 'autoskill';
export const inject = ['skills'];
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The skill sits in `autoskill/` in the offline package and in `skills/autoskill/` in a source checkout. */
export function findSkillDir(root = PACKAGE_ROOT) {
  const candidates = [join(root, 'autoskill'), join(root, 'skills', 'autoskill')];
  return candidates.find((dir) => existsSync(join(dir, 'SKILL.md'))) ?? candidates[0];
}
export const SKILL_DIR = findSkillDir();

/** Register the product and its rules, with user case sheets owned by the selected data root. */
export async function bundledSkills(skillDir = SKILL_DIR, runtime = null) {
  const rules = join(skillDir, 'references', 'test-cases');
  const skills = [await readSkill(skillDir, true, runtime), await readSkill(rules, false, runtime)];
  const root = runtime?.workspace ?? runtime?.env?.AUTOSKILL_WORKSPACE ?? defaultWorkspace();
  const current = runtime?.caseSkill ?? process.env.AUTOSKILL_CASE_SKILL ?? join(root, '.local', 'case-plans', 'default', 'autoskill-cases');
  const cases = runtime || existsSync(join(current, 'SKILL.md')) ? current : join(dirname(skillDir), 'autoskill-cases');
  if (existsSync(join(cases, 'SKILL.md'))) {
    try { skills.push(await readSkill(cases, false, runtime)); } catch { /* a hand-made case skill must not stop the plugin */ }
  }
  return skills;
}

async function readSkill(skillDir, entry, runtime) {
  const path = join(skillDir, 'SKILL.md');
  const text = await readFile(path, 'utf8');
  const split = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!split) throw new Error('Invalid bundled Skill');
  const optionalField = (key) => {
    const match = split[1].match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
    if (!match) return null;
    const raw = match[1].trim();
    return (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
      ? raw.slice(1, -1)
      : raw;
  };
  const field = (key) => {
    const val = optionalField(key);
    if (val === null) throw new Error('Missing Skill ' + key);
    return val;
  };
  const parseBoolFlag = (key) => {
    const val = optionalField(key);
    return val === 'true' ? true : (val === 'false' ? false : undefined);
  };
  const userInvocable = parseBoolFlag('user-invocable');
  const modelInvocable = parseBoolFlag('model-invocable');
  const disableModelInvocation = parseBoolFlag('disable-model-invocation');
  const resolvedModelInvocable = modelInvocable !== undefined
    ? modelInvocable
    : (disableModelInvocation !== undefined ? !disableModelInvocation : undefined);
  const invocation = (userInvocable !== undefined || resolvedModelInvocable !== undefined)
    ? {
      userInvocable: userInvocable ?? true,
      modelInvocable: resolvedModelInvocable ?? true,
    }
    : undefined;
  const id = field('name');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('Invalid Skill id');
  // The agent has to know where the entry point is; the skill text itself only says "this folder".
  const where = !entry ? `> 本 Skill 目录：\`${dirname(path)}\`。

` : `> 入口路由：DSH 环境全程直调原生工具 \`autoskill_browser\`、\`autoskill_task\`、\`autoskill_read\`（常规流程勿调终端 CLI）；仅恢复手工登录等场景回退 ` + `\`${dirname(path)}\` 下的命令行入口。

`;
  const token = runtime ? runtimeContext(runtime) : null;
  const content = token ? split[2].replaceAll('autoskill ', `autoskill --runtime-context=${token} `) : split[2];
  const binding = token ? '> 本插件的命令已绑定数据目录与后台端口。保留每条命令中的 `--runtime-context` 前缀；`--session` 仍按任务分别选择。\n\n' : '';
  const host = entry ? '> ' + hostGuidance.replaceAll('\n', '\n> ') + '\n\n' : '';
  return { name: id, description: field('description'), content: where + binding + host + content, source: 'bundled', path,
    ...(invocation ? { invocation } : {}),
    resourceBase: { kind: 'directory', path: dirname(path) } };
}

/** A shell-safe, non-secret binding carried by every registered command example. */
export function runtimeContext(spec) {
  return Buffer.from(JSON.stringify({ version: 1, workspace: workspaceFor(spec), port: spec.port, host: 'dsh' })).toString('base64url');
}

/** Preserve host proxy bypass policy, domain ports and lowercase precedence for Node 24 fetch/undici. */
export function proxyEnvironment(environment = process.env) {
  const current = environment.no_proxy ?? environment.NO_PROXY;
  if (current === undefined) return {};
  const entries = current.split(',').map((entry) => {
    const value = entry.trim();
    const literal = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!literal || isIP(literal[1]) !== 6) return value;
    return literal[2] ? `[${literal[1]}]:${literal[2]}` : literal[1];
  }).filter(Boolean);
  const bypass = [...new Set(entries)].join(',');
  return { NO_PROXY: bypass, no_proxy: bypass };
}

function sourceNodeModulesPresent(skillDir) {
  return existsSync(join(skillDir, 'node_modules')) || existsSync(join(skillDir, '..', '..', 'node_modules'));
}

/** Native bundled Node.js 24 or an explicitly provisioned source checkout; never download at startup. */
export function runtimeSpec(config = {}, skillDir = SKILL_DIR) {
  const port = config.port ?? 8787;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('autoSkill port must be 1024-65535');
  const target = process.platform === 'linux' ? `linux-${process.arch}` : 'windows-x64';
  const bundled = join(skillDir, 'vendor', target, 'node', ...(process.platform === 'linux' ? ['bin', 'node'] : ['node.exe']));
  const explicit = process.env.AUTOSKILL_DEV_NODE;
  const sourceReady = existsSync(join(skillDir, '..', '..', 'package-lock.json')) && sourceNodeModulesPresent(skillDir);
  const localNode = existsSync(bundled) ? bundled : explicit ?? (sourceReady ? process.execPath : null);
  const node = config.node ?? localNode;
  const env = { ...proxyEnvironment(), DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', SE_OFFLINE: 'true', SE_AVOID_STATS: 'true' };
  if (config.workspace || process.env.AUTOSKILL_WORKSPACE) env.AUTOSKILL_WORKSPACE = resolve(config.workspace || process.env.AUTOSKILL_WORKSPACE);
  return { port, node, bundled, env, workspace: defaultWorkspace({ ...process.env, ...env }), origin: `http://127.0.0.1:${port}`, cwd: skillDir,
    args: ['app/autoskill/main.mjs', 'dashboard', '--port', String(port)] };
}

function missingRuntimeError(spec, skillDir) {
  const repoRoot = resolve(skillDir, '..', '..');
  const source = existsSync(join(repoRoot, 'package-lock.json')) && resolve(spec.cwd) === resolve(join(repoRoot, 'skills', 'autoskill'));
  const hint = source
    ? '源码开发请在仓库根目录安装 Node 24 依赖（node_modules），然后重新启用插件。日常使用请选择完整离线包。'
    : `缺少 ${spec.bundled}。请选择匹配当前平台的完整离线包。Linux / UOS 解压后请运行 sh setup-linux.sh。`;
  return new Error(`autoSkill：所选目录里没有运行时，仪表盘无法启动。${hint}`);
}

export const FORCE_KILL_TIMEOUT_MS = 3000;
const DASHBOARD_STARTUP_TIMEOUT_MS = 120_000;

let win32JobPromise = null;
function loadWin32Job(skillDir) {
  if (process.platform !== 'win32') return null;
  if (!win32JobPromise) {
    win32JobPromise = import(new URL('./app/autoskill/win32.mjs', `file://${skillDir.replaceAll('\\', '/')}/`))
      .catch(() => null);
  }
  return win32JobPromise;
}

export function killProcessTree(child, jobHandle = null, win32Mod = null) {
  if (jobHandle && win32Mod?.closeHandle) {
    try { win32Mod.closeHandle(jobHandle); } catch { /* ignore */ }
  }
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } catch { /* fall back below */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
}

function disposeSkills(disposers) {
  while (disposers.length > 0) {
    const dispose = disposers.pop();
    try { if (typeof dispose === 'function') dispose(); } catch { /* ignore */ }
  }
}

export function registerSkills(ctx, skills) {
  const disposers = [];
  try {
    for (const skill of skills) {
      let innerDispose;
      const effectDispose = ctx.effect(() => {
        innerDispose = ctx.skills.register(skill);
        return innerDispose;
      }, 'autoskill: ' + skill.name);
      disposers.push(typeof effectDispose === 'function' ? effectDispose : innerDispose);
    }
    return disposers;
  } catch (error) {
    disposeSkills(disposers);
    throw error;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function apply(ctx, config = {}) {
  const isHostContext = typeof ctx?.effect === 'function';
  let hostStatus = { status: 503, code: 'dashboard_starting' };
  function startupFailed(message) {
    hostStatus = { status: 503, code: 'dashboard_start_failed', error: message };
    ctx.logger?.warn?.(message);
  }
  ctx?.inject?.(['connection'], (host) => registerHostRoute(host, () => hostStatus));
  let spec;
  try {
    spec = runtimeSpec(config);
  } catch (error) {
    if (isHostContext) {
      startupFailed('autoSkill 配置无效：' + (error?.message ?? String(error)));
      return;
    }
    throw error;
  }
  if (!spec.node) {
    const err = missingRuntimeError(spec, SKILL_DIR);
    if (isHostContext) {
      emitRuntimeLog(spec.workspace, 'warn', 'plugin.start_skipped', { err: err.message });
      startupFailed(err.message);
      return;
    }
    throw err;
  }
  const instance = randomUUID();
  const lifetime = new AbortController();
  const win32Mod = await loadWin32Job(SKILL_DIR);
  let jobHandle = null;
  if (win32Mod?.createKillOnCloseJob) {
    try { jobHandle = win32Mod.createKillOnCloseJob(); } catch { jobHandle = null; }
  }
  const child = spawn(spec.node, spec.args, { cwd: spec.cwd, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'],
    env: { ...process.env, ...spec.env, AUTOSKILL_INSTANCE_ID: instance, AUTOSKILL_HOST_PIPE: '1' } });
  if (jobHandle && child.pid && win32Mod?.assignPidToJob) {
    try { win32Mod.assignPidToJob(jobHandle, child.pid); } catch { /* ignore */ }
  }
  const releaseJob = () => {
    if (jobHandle && win32Mod?.closeHandle) {
      const h = jobHandle;
      jobHandle = null;
      try { win32Mod.closeHandle(h); } catch { /* ignore */ }
    }
  };
  let exited = false;
  let respawnCount = 0;
  let activeChild = child;
  let exitReason;
  let force;
  const onHostExit = () => {
    if (!exited || jobHandle) killProcessTree(activeChild, jobHandle, win32Mod);
    jobHandle = null;
  };
  process.once('exit', onHostExit);
  const closed = new Promise((resolveDone) => {
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one exit handler for every way the host process ends
    function done(codeOrError, signal) {
      exited = true;
      clearTimeout(force);
      process.off('exit', onHostExit);
      releaseJob();
      const unexpected = !lifetime.signal.aborted;
      const failed = codeOrError instanceof Error || (typeof codeOrError === 'number' && codeOrError !== 0);
      exitReason = codeOrError instanceof Error ? codeOrError.message : signal ?? codeOrError;
      if (unexpected && hostStatus.dashboard_origin && !lifetime.signal.aborted) {
        startupFailed('autoSkill 仪表盘进程已退出，正在尝试自动拉起...');
        if (respawnCount < 3) {
          respawnCount += 1;
          setTimeout(() => {
            if (!lifetime.signal.aborted) {
              void respawnDashboard().catch(() => undefined);
            }
          }, 500).unref();
        }
      }
      emitRuntimeLog(spec.workspace, unexpected || failed ? 'warn' : 'info', 'plugin.exit', {
        status: codeOrError instanceof Error ? undefined : codeOrError,
        err: codeOrError instanceof Error ? codeOrError.message : undefined,
        meta: { signal: signal ?? undefined, unexpected },
      });
      resolveDone();
    }
    child.once('error', done);
    child.once('exit', done);
    child.stdin.on('error', () => undefined);
  });
  function stop() {
    if (!lifetime.signal.aborted) {
      lifetime.abort();
      if (!exited) {
        try { activeChild.stdin.end(); } catch { /* ignore */ }
        force = setTimeout(() => {
          killProcessTree(activeChild, jobHandle, win32Mod);
          jobHandle = null;
        }, FORCE_KILL_TIMEOUT_MS);
        force.unref();
      } else {
        releaseJob();
      }
    }
    return closed;
  }

  async function respawnDashboard() {
    if (lifetime.signal.aborted) return;
    const nextChild = spawn(spec.node, spec.args, { cwd: spec.cwd, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'],
      env: { ...process.env, ...spec.env, AUTOSKILL_INSTANCE_ID: instance, AUTOSKILL_HOST_PIPE: '1' } });
    activeChild = nextChild;
    exited = false;
    if (jobHandle && nextChild.pid && win32Mod?.assignPidToJob) {
      try { win32Mod.assignPidToJob(jobHandle, nextChild.pid); } catch { /* ignore */ }
    }
    nextChild.once('error', (err) => { exited = true; startupFailed('autoSkill 仪表盘重连失败：' + err.message); });
    nextChild.once('exit', () => { exited = true; });
    nextChild.stdin.on('error', () => undefined);
    const retryDeadline = performance.now() + 15000;
    while (!exited && !lifetime.signal.aborted && performance.now() < retryDeadline) {
      try {
        const res = await fetch(spec.origin + '/api/status', { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          const b = await res.json();
          if (b?.name === 'autoSkill' && b.instance === instance) {
            hostStatus = { dashboard_origin: spec.origin };
            respawnCount = 0;
            emitRuntimeLog(spec.workspace, 'info', 'plugin.respawn', { meta: { port: spec.port } });
            return;
          }
        }
      } catch { /* waiting */ }
      await delay(300, undefined, { signal: lifetime.signal }).catch(() => undefined);
    }
  }

  let skillDisposers = [];
  ctx.effect(() => stop, 'autoskill: dashboard process');
  const deadline = performance.now() + DASHBOARD_STARTUP_TIMEOUT_MS;
  const startup = AbortSignal.any([lifetime.signal, AbortSignal.timeout(DASHBOARD_STARTUP_TIMEOUT_MS)]);
  try {
    while (!exited && !startup.aborted && performance.now() < deadline) {
      let body;
      try {
        const signal = AbortSignal.any([startup, AbortSignal.timeout(2000)]);
        const response = await fetch(spec.origin + '/api/status', { signal });
        if (response.ok) body = await response.json();
      } catch { /* not up yet */ }
      if (!exited && !startup.aborted && performance.now() < deadline && body?.name === 'autoSkill' && body.instance === instance) {
        const connected = { ...spec, workspace: body.workspace, caseSkill: body.case_skill };
        const skills = await bundledSkills(SKILL_DIR, connected);
        if (lifetime.signal.aborted) return;
        if (exited) break;
        skillDisposers = registerSkills(ctx, skills);
        const context = runtimeContext(connected);
        attachHostAdapter(ctx, connected, context);
        attachHostBackend(ctx, connected, { runtimeContext: context, includeHost: false });
        hostStatus = { dashboard_origin: connected.origin };
        emitRuntimeLog(connected.workspace, 'info', 'plugin.start', { meta: { port: spec.port } });
        ctx.logger?.info?.('autoSkill dashboard ready at ' + spec.origin);
        return;
      }
      if (!exited && !startup.aborted) await delay(500, undefined, { signal: startup }).catch(() => undefined);
    }
  } catch (error) {
    disposeSkills(skillDisposers);
    emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: error?.message ?? String(error) });
    await stop();
    if (isHostContext) {
      startupFailed('autoSkill 启动失败：' + (error?.message ?? String(error)));
      return;
    }
    throw error;
  }
  if (lifetime.signal.aborted) return;
  const exitedAtStartup = exited;
  await stop();
  const message = exitedAtStartup
    ? 'autoSkill 仪表盘进程在握手前退出（' + (exitReason ?? '无退出信息') + '），请检查运行日志后重新启用插件。'
    : 'autoSkill 仪表盘在 ' + (DASHBOARD_STARTUP_TIMEOUT_MS / 1000) + ' 秒内未完成端口 ' + spec.port + ' 的启动握手，请检查运行日志后重新启用插件。';
  emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: message, meta: { port: spec.port, exitedAtStartup } });
  if (isHostContext) {
    startupFailed(message);
    return;
  }
  throw new Error(message);
}
