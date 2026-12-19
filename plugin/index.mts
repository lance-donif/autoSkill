// DeepSeek Harness host entry: registers the autoSkill skill and runs its dashboard.
// Host interactions adapt the portable skill and application services.
import type { ChildProcessByStdio } from 'node:child_process';
import type { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultWorkspace, SKILL_DIR, skillAppModuleUrl, workspaceFor } from './data-root.mts';
import { attachHostAdapter } from './host-adapter.mts';
import { attachHostBackend } from './host-backend.mts';
import { hostGuidance } from './host-guidance.mts';
import { registerHostRoute } from './host-routes.mts';
import { emitRuntimeLog } from './runtime-log.mts';

export { defaultWorkspace, findSkillDir, PACKAGE_ROOT, SKILL_DIR, skillAppModuleUrl } from './data-root.mts';

interface SchemasteryField {
  min: (value: number) => SchemasteryField;
  max: (value: number) => SchemasteryField;
  default: (value: number) => SchemasteryField;
  description: (text: string) => SchemasteryField;
}

interface SchemasteryRoot {
  object: (shape: Record<string, SchemasteryField>) => unknown;
  number: () => SchemasteryField;
  string: () => SchemasteryField;
}

interface PluginConfig {
  port?: number;
  node?: string;
  workspace?: string;
}

interface RuntimeSpec {
  port: number;
  node: string | null;
  bundled: string;
  env: Record<string, string>;
  workspace: string;
  origin: string;
  cwd: string;
  args: string[];
  caseSkill?: string;
}

interface SkillInvocation {
  userInvocable: boolean;
  modelInvocable: boolean;
}

interface SkillDefinition {
  name: string;
  description: string;
  content: string;
  source: string;
  path: string;
  invocation?: SkillInvocation;
  resourceBase: { kind: string; path: string };
}

interface Win32JobModule {
  createKillOnCloseJob?: () => unknown;
  assignPidToJob?: (handle: unknown, pid: number) => void;
  closeHandle?: (handle: unknown) => void;
}

interface HostLogger {
  warn?: (message: string) => void;
  info?: (message: string) => void;
}

interface PluginContext {
  logger?: HostLogger;
  skills: { register: (skill: SkillDefinition) => (() => void) | undefined };
  inject?: (deps: string[], fn: (host: unknown) => void) => void;
  effect: (fn: () => (() => void) | (() => Promise<void>) | undefined, label?: string) => (() => void) | undefined;
  [key: string]: unknown;
}

type HostStatus =
  | { status: 503; code: 'dashboard_starting' }
  | { status: 503; code: 'dashboard_start_failed'; error: string }
  | { dashboard_origin: string };

interface DashboardStatusBody {
  name?: string;
  instance?: string;
  workspace?: string;
  case_skill?: string;
}

type ManagedChild = ChildProcessByStdio<Writable, null, null>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const schemasterySpecifier: string = './vendor/schemastery.mjs';
const schemasteryModule = (await import(schemasterySpecifier)) as { default: SchemasteryRoot };
const z = schemasteryModule.default;

export const name = 'autoskill';
export const inject = ['skills'];
export const Config = z.object({
  port: z.number().min(1024).max(65535).default(8787).description('本机 autoSkill 仪表盘监听端口，范围 1024–65535。'),
  node: z.string().description('可选的 Node.js 24 可执行文件路径；省略时使用内置运行时。'),
  workspace: z.string().description('可选的 autoSkill 数据目录；省略时使用环境变量 AUTOSKILL_WORKSPACE 或默认用户数据目录。'),
});

/** Register the product and its rules, with user case sheets owned by the selected data root. */
export async function bundledSkills(skillDir: string = SKILL_DIR, runtime: RuntimeSpec | null = null): Promise<SkillDefinition[]> {
  const rules = join(skillDir, 'references', 'test-cases');
  const skills: SkillDefinition[] = [await readSkill(skillDir, true, runtime), await readSkill(rules, false, runtime)];
  const root = runtime?.workspace ?? runtime?.env?.AUTOSKILL_WORKSPACE ?? defaultWorkspace();
  const current = runtime?.caseSkill ?? process.env.AUTOSKILL_CASE_SKILL ?? join(root, '.local', 'case-plans', 'default', 'autoskill-cases');
  const cases = runtime || existsSync(join(current, 'SKILL.md')) ? current : join(dirname(skillDir), 'autoskill-cases');
  if (existsSync(join(cases, 'SKILL.md'))) {
    try { skills.push(await readSkill(cases, false, runtime)); } catch { /* a hand-made case skill must not stop the plugin */ }
  }
  return skills;
}

async function readSkill(skillDir: string, entry: boolean, runtime: RuntimeSpec | null): Promise<SkillDefinition> {
  const path = join(skillDir, 'SKILL.md');
  const text = await readFile(path, 'utf8');
  const split = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!split) throw new Error('Invalid bundled Skill');
  const frontmatter = split[1] ?? '';
  const body = split[2] ?? '';
  const optionalField = (key: string): string | null => {
    const match = frontmatter.match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
    if (!match || match[1] === undefined) return null;
    const raw = match[1].trim();
    return (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
      ? raw.slice(1, -1)
      : raw;
  };
  const field = (key: string): string => {
    const val = optionalField(key);
    if (val === null) throw new Error('Missing Skill ' + key);
    return val;
  };
  const parseBoolFlag = (key: string): boolean | undefined => {
    const val = optionalField(key);
    return val === 'true' ? true : (val === 'false' ? false : undefined);
  };
  const userInvocable = parseBoolFlag('user-invocable');
  const modelInvocable = parseBoolFlag('model-invocable');
  const disableModelInvocation = parseBoolFlag('disable-model-invocation');
  const resolvedModelInvocable = modelInvocable !== undefined
    ? modelInvocable
    : (disableModelInvocation !== undefined ? !disableModelInvocation : undefined);
  const invocation: SkillInvocation | undefined = (userInvocable !== undefined || resolvedModelInvocable !== undefined)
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
  const content = token ? body.replaceAll('autoskill ', `autoskill --runtime-context=${token} `) : body;
  const binding = token ? '> 本插件的命令已绑定数据目录与后台端口。保留每条命令中的 `--runtime-context` 前缀；`--session` 仍按任务分别选择。\n\n' : '';
  const host = entry ? '> ' + hostGuidance.replaceAll('\n', '\n> ') + '\n\n' : '';
  return { name: id, description: field('description'), content: where + binding + host + content, source: 'bundled', path,
    ...(invocation ? { invocation } : {}),
    resourceBase: { kind: 'directory', path: dirname(path) } };
}

/** A shell-safe, non-secret binding carried by every registered command example. */
export function runtimeContext(spec: RuntimeSpec): string {
  return Buffer.from(JSON.stringify({ version: 1, workspace: workspaceFor(spec), port: spec.port, host: 'dsh' })).toString('base64url');
}

/** Preserve host proxy bypass policy, domain ports and lowercase precedence for Node 24 fetch/undici. */
export function proxyEnvironment(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const current = environment.no_proxy ?? environment.NO_PROXY;
  if (current === undefined) return {};
  const entries = current.split(',').map((entry) => {
    const value = entry.trim();
    const literal = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!literal || !literal[1] || isIP(literal[1]) !== 6) return value;
    return literal[2] ? `[${literal[1]}]:${literal[2]}` : literal[1];
  }).filter(Boolean);
  const bypass = [...new Set(entries)].join(',');
  return { NO_PROXY: bypass, no_proxy: bypass };
}

function sourceNodeModulesPresent(skillDir: string): boolean {
  return existsSync(join(skillDir, 'node_modules')) || existsSync(join(skillDir, '..', '..', 'node_modules'));
}

/** Native bundled Node.js 24 or an explicitly provisioned source checkout; never download at startup. */
export function runtimeSpec(config: PluginConfig = {}, skillDir: string = SKILL_DIR): RuntimeSpec {
  const port = config.port ?? 8787;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('autoSkill port must be 1024-65535');
  const target = process.platform === 'linux' ? `linux-${process.arch}` : 'windows-x64';
  const bundled = join(skillDir, 'vendor', target, 'node', ...(process.platform === 'linux' ? ['bin', 'node'] : ['node.exe']));
  const explicit = process.env.AUTOSKILL_DEV_NODE;
  const sourceReady = existsSync(join(skillDir, '..', '..', 'package-lock.json')) && sourceNodeModulesPresent(skillDir);
  const localNode = existsSync(bundled) ? bundled : explicit ?? (sourceReady ? process.execPath : null);
  const node = config.node ?? localNode;
  const env: Record<string, string> = { ...proxyEnvironment(), DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', SE_OFFLINE: 'true', SE_AVOID_STATS: 'true' };
  const configuredWorkspace = config.workspace || process.env.AUTOSKILL_WORKSPACE;
  if (configuredWorkspace) env.AUTOSKILL_WORKSPACE = resolve(configuredWorkspace);
  return { port, node, bundled, env, workspace: defaultWorkspace({ ...process.env, ...env }), origin: `http://127.0.0.1:${port}`, cwd: skillDir,
    args: ['app/autoskill/main.mts', 'dashboard', '--port', String(port)] };
}

function missingRuntimeError(spec: RuntimeSpec, skillDir: string): Error {
  const repoRoot = resolve(skillDir, '..', '..');
  const source = existsSync(join(repoRoot, 'package-lock.json')) && resolve(spec.cwd) === resolve(join(repoRoot, 'skills', 'autoskill'));
  const hint = source
    ? '源码开发请在仓库根目录安装 Node 24 依赖（node_modules），然后重新启用插件。日常使用请选择完整离线包。'
    : `缺少 ${spec.bundled}。请选择匹配当前平台的完整离线包。Linux / UOS 解压后请运行 sh setup-linux.sh。`;
  return new Error(`autoSkill：所选目录里没有运行时，仪表盘无法启动。${hint}`);
}

export const FORCE_KILL_TIMEOUT_MS = 3000;
const DASHBOARD_STARTUP_TIMEOUT_MS = 120_000;

let win32JobPromise: Promise<Win32JobModule | null> | null = null;
function loadWin32Job(skillDir: string): Promise<Win32JobModule | null> | null {
  if (process.platform !== 'win32') return null;
  if (!win32JobPromise) {
    win32JobPromise = import(skillAppModuleUrl('win32.mts', skillDir))
      .then((mod) => mod as Win32JobModule)
      .catch(() => null);
  }
  return win32JobPromise;
}

export function killProcessTree(child: ManagedChild | null, jobHandle: unknown = null, win32Mod: Win32JobModule | null = null): void {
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

function disposeSkills(disposers: Array<(() => void) | undefined>): void {
  while (disposers.length > 0) {
    const dispose = disposers.pop();
    try { if (typeof dispose === 'function') dispose(); } catch { /* ignore */ }
  }
}

export function registerSkills(ctx: PluginContext, skills: SkillDefinition[]): Array<(() => void) | undefined> {
  const disposers: Array<(() => void) | undefined> = [];
  try {
    for (const skill of skills) {
      let innerDispose: (() => void) | undefined;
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
export async function apply(ctx: PluginContext, config: PluginConfig = {}): Promise<void> {
  let hostStatus: HostStatus = { status: 503, code: 'dashboard_starting' };
  function startupFailed(message: string): void {
    hostStatus = { status: 503, code: 'dashboard_start_failed', error: message };
    ctx.logger?.warn?.(message);
  }
  ctx?.inject?.(['connection'], (host: unknown) => registerHostRoute(host as Parameters<typeof registerHostRoute>[0], () => hostStatus));
  let spec: RuntimeSpec;
  try {
    spec = runtimeSpec(config);
  } catch (error) {
    const message = 'autoSkill 配置无效：' + errorMessage(error);
    ctx.logger?.warn?.(message);
    throw new Error(message);
  }
  if (!spec.node) {
    const err = missingRuntimeError(spec, SKILL_DIR);
    emitRuntimeLog(spec.workspace, 'warn', 'plugin.start_skipped', { err: err.message });
    throw err;
  }
  const nodeBin = spec.node;
  const instance = randomUUID();
  const lifetime = new AbortController();
  const win32Mod = await loadWin32Job(SKILL_DIR);
  let jobHandle: unknown = null;
  if (win32Mod?.createKillOnCloseJob) {
    try { jobHandle = win32Mod.createKillOnCloseJob(); } catch { jobHandle = null; }
  }
  const releaseJob = (): void => {
    if (jobHandle && win32Mod?.closeHandle) {
      const h = jobHandle;
      jobHandle = null;
      try { win32Mod.closeHandle(h); } catch { /* ignore */ }
    }
  };
  let exited = false;
  let everConnected = false;
  let respawnCount = 0;
  let respawnTimer: ReturnType<typeof setTimeout> | null = null;
  let stopPromise: Promise<void> | null = null;
  let activeChild: ManagedChild | null = null;
  let exitReason: string | number | null | undefined;
  let force: ReturnType<typeof setTimeout> | undefined;
  const onHostExit = (): void => {
    if (!exited || jobHandle) killProcessTree(activeChild, jobHandle, win32Mod);
    jobHandle = null;
  };
  process.once('exit', onHostExit);

  function startChild(): ManagedChild {
    const child = spawn(nodeBin, spec.args, { cwd: spec.cwd, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'],
      env: { ...process.env, ...spec.env, AUTOSKILL_INSTANCE_ID: instance, AUTOSKILL_HOST_PIPE: '1' } });
    activeChild = child;
    exited = false;
    if (jobHandle && child.pid && win32Mod?.assignPidToJob) {
      try { win32Mod.assignPidToJob(jobHandle, child.pid); } catch { /* ignore */ }
    }
    child.stdin.on('error', () => undefined);
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one exit handler for every way the child process ends
    const handleExit = (codeOrError: Error | number | null, signal?: NodeJS.Signals | null): void => {
      if (activeChild !== child) return;
      exited = true;
      clearTimeout(force);
      releaseJob();
      const unexpected = !lifetime.signal.aborted;
      const failed = codeOrError instanceof Error || (typeof codeOrError === 'number' && codeOrError !== 0);
      exitReason = codeOrError instanceof Error ? codeOrError.message : signal ?? codeOrError;
      emitRuntimeLog(spec.workspace, unexpected || failed ? 'warn' : 'info', 'plugin.exit', {
        status: codeOrError instanceof Error ? undefined : codeOrError,
        err: codeOrError instanceof Error ? codeOrError.message : undefined,
        meta: { signal: signal ?? undefined, unexpected },
      });
      if (unexpected && everConnected) {
        startupFailed('autoSkill 仪表盘进程已退出，正在尝试自动拉起...');
        if (respawnCount < 3 && respawnTimer === null) {
          respawnCount += 1;
          respawnTimer = setTimeout(() => {
            respawnTimer = null;
            if (!lifetime.signal.aborted) {
              void respawnDashboard().catch(() => undefined);
            }
          }, 500).unref();
        }
      }
    };
    child.once('error', (error: Error) => handleExit(error));
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => handleExit(code, signal));
    return child;
  }

  startChild();

  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (!lifetime.signal.aborted) {
        lifetime.abort();
        if (respawnTimer !== null) clearTimeout(respawnTimer);
        respawnTimer = null;
        process.off('exit', onHostExit);
      }
      if (exited || !activeChild) {
        releaseJob();
        return;
      }
      const child = activeChild;
      await new Promise<void>((resolveDone) => {
        let waitTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (): void => {
          if (waitTimer !== null) clearTimeout(waitTimer);
          resolveDone();
        };
        child.once('exit', finish);
        child.once('error', finish);
        waitTimer = setTimeout(finish, FORCE_KILL_TIMEOUT_MS + 1000);
        try { child.stdin.end(); } catch { /* ignore */ }
        force = setTimeout(() => {
          killProcessTree(child, jobHandle, win32Mod);
          jobHandle = null;
        }, FORCE_KILL_TIMEOUT_MS);
        force.unref();
      });
      releaseJob();
    })();
    return stopPromise;
  }

  async function waitForDashboardReady({ timeoutMs, pollIntervalMs, fetchTimeoutMs }: {
    timeoutMs: number;
    pollIntervalMs: number;
    fetchTimeoutMs: number;
  }): Promise<DashboardStatusBody | null> {
    const deadline = performance.now() + timeoutMs;
    const waitSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]);
    while (!exited && !waitSignal.aborted && performance.now() < deadline) {
      let body: DashboardStatusBody | undefined;
      try {
        const signal = AbortSignal.any([waitSignal, AbortSignal.timeout(fetchTimeoutMs)]);
        const response = await fetch(spec.origin + '/api/status', { signal });
        if (response.ok) body = (await response.json()) as DashboardStatusBody;
      } catch { /* not up yet */ }
      if (!exited && !waitSignal.aborted && performance.now() < deadline && body?.name === 'autoSkill' && body.instance === instance) {
        return body;
      }
      if (!exited && !waitSignal.aborted) {
        await delay(pollIntervalMs, undefined, { signal: waitSignal }).catch(() => undefined);
      }
    }
    return null;
  }

  async function respawnDashboard(): Promise<void> {
    if (lifetime.signal.aborted) return;
    startChild();
    const ready = await waitForDashboardReady({ timeoutMs: 15000, pollIntervalMs: 300, fetchTimeoutMs: 1500 });
    if (ready) {
      hostStatus = { dashboard_origin: spec.origin };
      everConnected = true;
      emitRuntimeLog(spec.workspace, 'info', 'plugin.respawn', { meta: { port: spec.port } });
      return;
    }
    if (!exited && !lifetime.signal.aborted) {
      startupFailed('autoSkill 仪表盘进程重连超时，请检查运行日志后重新启用插件。');
      killProcessTree(activeChild, jobHandle, win32Mod);
      jobHandle = null;
    }
  }

  let skillDisposers: Array<(() => void) | undefined> = [];
  ctx.effect(() => stop, 'autoskill: dashboard process');
  try {
    const body = await waitForDashboardReady({
      timeoutMs: DASHBOARD_STARTUP_TIMEOUT_MS,
      pollIntervalMs: 500,
      fetchTimeoutMs: 2000,
    });
    if (body) {
      const connected: RuntimeSpec = {
        ...spec,
        workspace: body.workspace ?? spec.workspace,
        ...(body.case_skill !== undefined ? { caseSkill: body.case_skill } : {}),
      };
      const skills = await bundledSkills(SKILL_DIR, connected);
      if (lifetime.signal.aborted) return;
      if (!exited) {
        skillDisposers = registerSkills(ctx, skills);
        const context = runtimeContext(connected);
        attachHostAdapter(ctx as unknown as Parameters<typeof attachHostAdapter>[0], connected, context);
        attachHostBackend(
          ctx as unknown as Parameters<typeof attachHostBackend>[0],
          connected as unknown as Parameters<typeof attachHostBackend>[1],
          { runtimeContext: context, includeHost: false },
        );
        hostStatus = { dashboard_origin: connected.origin };
        everConnected = true;
        emitRuntimeLog(connected.workspace, 'info', 'plugin.start', { meta: { port: spec.port } });
        ctx.logger?.info?.('autoSkill dashboard ready at ' + spec.origin);
        return;
      }
    }
  } catch (error) {
    disposeSkills(skillDisposers);
    emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: errorMessage(error) });
    await stop();
    throw error;
  }
  if (lifetime.signal.aborted) return;
  const exitedAtStartup = exited;
  await stop();
  const message = exitedAtStartup
    ? 'autoSkill 仪表盘进程在握手前退出（' + (exitReason ?? '无退出信息') + '），请检查运行日志后重新启用插件。'
    : 'autoSkill 仪表盘在 ' + (DASHBOARD_STARTUP_TIMEOUT_MS / 1000) + ' 秒内未完成端口 ' + spec.port + ' 的启动握手，请检查运行日志后重新启用插件。';
  emitRuntimeLog(spec.workspace, 'error', 'plugin.start_failed', { err: message, meta: { port: spec.port, exitedAtStartup } });
  throw new Error(message);
}
