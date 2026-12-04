// DeepSeek Harness entry: run the autoSkill v3 dashboard for the selected data root and register its skill,
// three tools, the panel routes and the /autoskill-v3 command. There is no host-side task state.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HostService } from './service.mjs';
import { registerTools } from './tools.mjs';
import { registerRoutes } from './routes.mjs';
import { registerCommands } from './commands.mjs';
import { hostGuidance } from './guidance.mjs';
import { emitRuntimeLog, findSkillDir, readSkill, runtimeSpec } from './runtime.mjs';

export { defaultWorkspace } from './runtime.mjs';

export const name = 'autoskill';
export const inject = ['skills'];

export async function apply(ctx, config = {}) {
  const spec = runtimeSpec(config);
  if (!spec.python) {
    throw new Error('autoSkill：所选目录里没有可用的 Python 运行时，仪表盘无法启动（缺少 ' + spec.bundled + '）。'
      + 'Windows 请选择完整离线包；Linux / UOS 请选择匹配 CPU 的离线包；源码部署请设置 AUTOSKILL_DEV_PYTHON。');
  }
  const instance = randomUUID();
  const lifetime = new AbortController();
  const child = spawn(spec.python, spec.args, {
    cwd: spec.cwd,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'inherit'],
    env: { ...process.env, ...spec.env, AUTOSKILL_INSTANCE_ID: instance },
  });
  let exited = false;
  let force;
  const closed = new Promise((resolve) => {
    function done(codeOrError, signal) {
      exited = true;
      clearTimeout(force);
      const unexpected = !lifetime.signal.aborted;
      const failed = codeOrError instanceof Error || (typeof codeOrError === 'number' && codeOrError !== 0);
      emitRuntimeLog(spec.workspace, unexpected || failed ? 'warn' : 'info', 'plugin.exit', {
        status: codeOrError instanceof Error ? undefined : codeOrError,
        err: codeOrError instanceof Error ? codeOrError.message : undefined,
        meta: { signal: signal ?? undefined, unexpected },
      });
      resolve();
    }
    child.once('error', done);
    child.once('exit', done);
    child.stdin.on('error', () => undefined);
  });
  function stop() {
    if (!lifetime.signal.aborted) {
      lifetime.abort();
      if (!exited) {
        child.stdin.end();
        force = setTimeout(() => child.kill(), 45000);
        force.unref();
      }
    }
    return closed;
  }

  ctx.effect(() => stop, 'autoskill: dashboard process');
  try {
    for (let i = 0; i < 120 && !exited && !lifetime.signal.aborted; i++) {
      let body;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(500)]);
        const response = await fetch(spec.origin + '/api/status', { signal });
        if (response.ok) body = await response.json();
      } catch { /* not up yet */ }
      if (body?.name === 'autoSkill' && body.instance === instance) {
        const connected = { ...spec, workspace: body.workspace ?? spec.workspace };
        const service = new HostService(connected);
        const skill = await readSkill(findSkillDir(), hostGuidance);
        if (lifetime.signal.aborted) return;
        ctx.effect(() => ctx.skills.register(skill), 'autoskill: ' + skill.name);
        ctx.inject(['tools'], (host) => registerTools(host, service));
        ctx.inject(['connection'], (host) => registerRoutes(host, service));
        ctx.inject(['commands', 'skills', 'workingDirectory'], (host) => registerCommands(host));
        emitRuntimeLog(connected.workspace, 'info', 'plugin.start', { meta: { port: spec.port } });
        ctx.logger?.info?.('autoSkill dashboard ready at ' + spec.origin);
        return;
      }
      await delay(250);
    }
  } catch (error) {
    emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: error?.message ?? String(error) });
    await stop();
    throw error;
  }
  if (lifetime.signal.aborted) return;
  const exitedAtStartup = exited;
  await stop();
  const message = 'autoSkill：仪表盘没有在端口 ' + spec.port + ' 上启动。'
    + (exitedAtStartup
      ? '运行时进程启动后立即退出；用 ' + spec.python + ' -m autoskill_v3.cli --project-dir ' + spec.workspace + ' serve --port ' + spec.port + ' 手动运行查看报错。'
      : '这个端口可能被别的程序占用；可在插件配置里换一个 port。');
  emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: message, meta: { port: spec.port, exitedAtStartup } });
  throw new Error(message);
}
