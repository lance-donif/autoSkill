// Local stand-in for the DSH host: boots the real dashboard and exposes the three host tools exactly as the model sees them.
// Usage:
//   node scripts/dsh-harness.mts serve --workspace <dir> [--control-port 8796] [--idle-ttl-ms N] [--pace-ms N] [--headed]
//   node scripts/dsh-harness.mts call <tool> '<json args>' [--control-port 8796]   (or --file <path> for the JSON)
//   node scripts/dsh-harness.mts prompt
//   node scripts/dsh-harness.mts stop [--control-port 8796]
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { contextBudget } from '../plugin/context-budget.mts';
import { attachContext } from '../plugin/host-context.mts';
import { hostGuidance } from '../plugin/host-guidance.mts';
import { HostService } from '../plugin/host-service.mts';
import { toolDefinitions } from '../plugin/host-tools.mts';
import { runtimeContext, runtimeSpec, SKILL_DIR } from '../plugin/index.mts';

const DEFAULT_CONTROL_PORT = 8796;

interface ToolOutputContentPart {
  text?: string;
}

interface ToolDefinitionLike {
  name: string;
  description?: string;
  parameters?: unknown;
  execute: (args: Record<string, unknown>, exec: { agent: HarnessAgent; signal: AbortSignal; arguments: Record<string, unknown> }) => Promise<unknown>;
  output: {
    render: (args: Record<string, unknown>, value: unknown) => unknown;
  };
}

interface RuntimeSpecLike {
  node?: string | null;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  origin: string;
}

interface ConnectedSpec extends RuntimeSpecLike {
  workspace: string;
}

interface HarnessAgent {
  id: string;
  agentId: string;
  session: {
    id: string;
    agentId: string;
    requestContext: () => { contextWindow: number };
    surface: { nodes: Array<{ type: string; data: unknown }> };
    eventAt: (n: number) => number;
  };
}

interface PreStepDecision {
  kind: string;
  messages: Array<{ source?: { kind?: string }; [key: string]: unknown }>;
}

type PreStepHandler = (
  input: { agent: HarnessAgent; turn: number; signal: AbortSignal },
  next: () => Promise<PreStepDecision>,
) => Promise<PreStepDecision>;

interface BudgetState {
  contextWindow: number;
  usedTokens: number;
}

interface HarnessContext {
  tokenMeter: { measure: () => { totalTokens: number } };
  logger: { info: () => void; warn: () => void; error: () => void };
  get: (name: string) => unknown;
  on: (eventName: string, handler: PreStepHandler) => () => void;
}

interface InvokeResult {
  text: string;
  isError: boolean;
  value?: unknown;
  code?: unknown;
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close(() => fail(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      probe.close(() => done(port));
    });
  });
}

/** Text the model receives for one tool call: rendered result, or the host's `Error: …` line for a thrown problem. */
async function invoke(definition: ToolDefinitionLike, args: Record<string, unknown>, agent: HarnessAgent): Promise<InvokeResult> {
  const exec = { agent, signal: new AbortController().signal, arguments: args };
  try {
    const value = await definition.execute(args, exec);
    const content = definition.output.render(args, value);
    const text = Array.isArray(content)
      ? content.map((part: ToolOutputContentPart | null | undefined) => part?.text ?? '').join('\n')
      : String(content);
    return { text, isError: false, value };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code ?? null : null;
    return { text: `Error: ${message}`, isError: true, code };
  }
}

async function waitForDashboard(spec: RuntimeSpecLike, instance: string, isExited: () => boolean): Promise<ConnectedSpec | null> {
  for (let i = 0; i < 120 && !isExited(); i += 1) {
    try {
      const response = await fetch(`${spec.origin}/api/status`, { signal: AbortSignal.timeout(500) });
      const body = response.ok ? ((await response.json()) as { name?: string; instance?: string; workspace?: string }) : null;
      if (body?.name === 'autoSkill' && body.instance === instance && typeof body.workspace === 'string') {
        return { ...spec, workspace: body.workspace };
      }
    } catch {
      /* not up yet */
    }
    await delay(250);
  }
  return null;
}

function createHarnessContext(budgetState: BudgetState): { ctx: HarnessContext; preStepHandlers: PreStepHandler[] } {
  const preStepHandlers: PreStepHandler[] = [];
  const tokenMeter = {
    measure: () => ({ totalTokens: budgetState.usedTokens }),
  };
  const ctx: HarnessContext = {
    tokenMeter,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    get: (name: string) => (name === 'tokenMeter' ? tokenMeter : undefined),
    on(eventName: string, handler: PreStepHandler) {
      if (eventName === 'agent/pre-step') preStepHandlers.push(handler);
      return () => {
        const idx = preStepHandlers.indexOf(handler);
        if (idx >= 0) preStepHandlers.splice(idx, 1);
      };
    },
  };
  return { ctx, preStepHandlers };
}

function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      if (!res.error && res.status === 0) return;
    } catch {
      /* fall through to child.kill() */
    }
  }
  try {
    fallbackKill();
  } catch {
    /* ignore */
  }
}

interface StartHarnessOptions {
  workspace?: string | null;
  port?: number | null;
  idleTtlMs?: number | null;
  paceMs?: number;
  headed?: boolean;
  sessionId?: string | null;
  agentId?: string;
  contextWindow?: number;
  initialUsedTokens?: number;
  telemetryPath?: string | null;
  env?: Record<string, string | undefined>;
}

/** Boot the real dashboard child on a temp workspace and return a caller for the DSH tool surface. */
export async function startHarness({
  workspace,
  port = null,
  idleTtlMs = null,
  paceMs = 0,
  headed = false,
  sessionId = null,
  agentId = 'main',
  contextWindow = 128_000,
  initialUsedTokens = 0,
  telemetryPath = null,
  env = {},
}: StartHarnessOptions = {}) {
  if (!workspace) throw new Error('startHarness 需要 workspace 目录');
  const root = resolve(workspace);
  mkdirSync(root, { recursive: true });
  const rawTelemetryPath = telemetryPath ?? env.AUTOSKILL_TELEMETRY_PATH ?? null;
  const resolvedTelemetryPath = typeof rawTelemetryPath === 'string' && rawTelemetryPath.trim()
    ? resolve(rawTelemetryPath.trim())
    : null;
  const prevEnvTelemetryPath = process.env.AUTOSKILL_TELEMETRY_PATH;
  const didSetEnvTelemetryPath = Boolean(resolvedTelemetryPath && !env.AUTOSKILL_TELEMETRY_PATH);
  if (resolvedTelemetryPath && didSetEnvTelemetryPath) {
    process.env.AUTOSKILL_TELEMETRY_PATH = resolvedTelemetryPath;
  } else if (telemetryPath && resolvedTelemetryPath) {
    process.env.AUTOSKILL_TELEMETRY_PATH = resolvedTelemetryPath;
  }
  const shouldRestoreTelemetryEnv = Boolean(telemetryPath && resolvedTelemetryPath) || didSetEnvTelemetryPath;
  const restoreTelemetryEnv = (): void => {
    if (!shouldRestoreTelemetryEnv) return;
    if (prevEnvTelemetryPath === undefined) delete process.env.AUTOSKILL_TELEMETRY_PATH;
    else process.env.AUTOSKILL_TELEMETRY_PATH = prevEnvTelemetryPath;
  };
  let spec: RuntimeSpecLike;
  let child: ReturnType<typeof spawn>;
  let connected: ConnectedSpec | null;
  let exited = false;
  let closed: Promise<void>;
  try {
    spec = runtimeSpec({ port: port ?? (await freePort()), workspace: root }) as RuntimeSpecLike;
    if (!spec.node) throw new Error('找不到可用的 Node 运行时（需源码依赖或随包 Node）');
    const instance = randomUUID();
    child = spawn(spec.node, spec.args, {
      cwd: spec.cwd,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'inherit'],
      env: {
        ...process.env,
        ...spec.env,
        ...env,
        AUTOSKILL_WORKSPACE: root,
        AUTOSKILL_INSTANCE_ID: instance,
        AUTOSKILL_HOST_PIPE: '1',
        AUTOSKILL_HEADED: headed ? '1' : '0',
        ...(resolvedTelemetryPath ? { AUTOSKILL_TELEMETRY_PATH: resolvedTelemetryPath } : {}),
        ...(idleTtlMs ? { AUTOSKILL_BROWSER_IDLE_TTL_MS: String(idleTtlMs) } : {}),
      },
    });
    closed = new Promise<void>((done) => {
      child.once('exit', () => {
        exited = true;
        done();
      });
      child.once('error', () => {
        exited = true;
        done();
      });
    });
    child.stdin?.on('error', () => undefined);

    connected = await waitForDashboard(spec, instance, () => exited);
    if (!connected) {
      killProcessTree(child.pid, () => child.kill());
      throw new Error('仪表盘子进程未能启动');
    }
  } catch (err: unknown) {
    restoreTelemetryEnv();
    throw err;
  }

  const budgetState: BudgetState = {
    contextWindow: Math.max(1000, Number(contextWindow) || 128_000),
    usedTokens: Math.max(0, Number(initialUsedTokens) || 0),
  };
  const { ctx, preStepHandlers } = createHarnessContext(budgetState);
  const service = new HostService(connected, {
    runtimeContext: runtimeContext(connected as unknown as Parameters<typeof runtimeContext>[0]),
  });
  attachContext(ctx as unknown as Parameters<typeof attachContext>[0], service as unknown as Parameters<typeof attachContext>[1]);
  const toolsList = toolDefinitions(service as unknown as Parameters<typeof toolDefinitions>[0], ctx as unknown as Parameters<typeof toolDefinitions>[1]) as unknown as ToolDefinitionLike[];
  const tools: Record<string, ToolDefinitionLike> = Object.fromEntries(
    toolsList.map((definition) => [definition.name, definition]),
  );
  const baseSessionId = sessionId ?? `session-harness-${randomUUID()}`;
  const agents = new Map<string, HarnessAgent>();
  function resolveHarnessAgent(customAgentId: string | null = null, customSessionId: string | null = null): HarnessAgent {
    const effAgentId = String(customAgentId || agentId || 'main').trim() || 'main';
    const effSessionId = String(customSessionId || baseSessionId).trim() || baseSessionId;
    const key = `${effSessionId}::${effAgentId}`;
    const existing = agents.get(key);
    if (existing) return existing;
    const created: HarnessAgent = {
      id: effAgentId,
      agentId: effAgentId,
      session: {
        id: effSessionId,
        agentId: effAgentId,
        requestContext: () => ({ contextWindow: budgetState.contextWindow }),
        surface: { nodes: [] },
        eventAt: (n: number) => n,
      },
    };
    agents.set(key, created);
    return created;
  }
  const agent = resolveHarnessAgent(agentId, baseSessionId);
  const transcript = join(root, 'harness-transcript.jsonl');
  let sequence = 0;
  let turnCounter = 0;

  async function call(
    tool: string,
    args: Record<string, unknown> = {},
    callOpts: { agentId?: string | null; sessionId?: string | null } = {},
  ): Promise<InvokeResult> {
    const definition = tools[tool];
    if (!definition) {
      return { text: `Error: 没有这个工具：${tool}（可用：${Object.keys(tools).join('、')}）`, isError: true };
    }
    if (paceMs > 0) await delay(paceMs);
    const activeAgent = resolveHarnessAgent(callOpts?.agentId ?? null, callOpts?.sessionId ?? null);
    const started = Date.now();
    const result = await invoke(definition, args, activeAgent);
    sequence += 1;
    appendFileSync(
      transcript,
      `${JSON.stringify({ seq: sequence, ts: new Date(started).toISOString(), ms: Date.now() - started, agent_id: activeAgent.agentId, session_id: activeAgent.session.id, tool, args, is_error: result.isError, text: result.text })}\n`,
      'utf8',
    );
    return result;
  }

  async function runPreStep({ turn = null, commitToSurface = true }: { turn?: number | null; commitToSurface?: boolean } = {}): Promise<PreStepDecision> {
    turnCounter = turn ?? turnCounter + 1;
    let decision: PreStepDecision = { kind: 'accept', messages: [] };
    for (const handler of preStepHandlers) {
      const prev = decision;
      decision = await handler(
        { agent, turn: turnCounter, signal: new AbortController().signal },
        async () => {
          await Promise.resolve();
          return prev;
        },
      );
    }
    const injected = decision.messages.findLast((m) => m?.source?.kind === 'autoskill-context') ?? null;
    if (commitToSurface && injected) {
      agent.session.surface.nodes.push({ type: 'user/message', data: injected });
    }
    return decision;
  }

  async function close(): Promise<void> {
    if (!exited) {
      const knownAgents = new Set([agent, ...agents.values()]);
      await Promise.allSettled(
        [...knownAgents].map((ag) => service.browser(ag, { args: ['close'] }, AbortSignal.timeout(3000))),
      );
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      const forced = setTimeout(() => {
        killProcessTree(child.pid, () => child.kill());
      }, 8000);
      forced.unref();
      await closed;
      clearTimeout(forced);
    }
    restoreTelemetryEnv();
  }

  return {
    call,
    close,
    tools,
    service,
    agent,
    ctx,
    runPreStep,
    setUsedTokens(tokens: number) {
      budgetState.usedTokens = Math.max(0, Math.trunc(Number(tokens) || 0));
      return contextBudget(agent, ctx as unknown as Parameters<typeof contextBudget>[1]);
    },
    getUsedTokens: () => budgetState.usedTokens,
    origin: connected.origin,
    workspace: connected.workspace,
    transcript,
    telemetryPath: resolvedTelemetryPath,
    pid: child.pid,
  };
}

/** Everything a blind-test model is allowed to read: main skill, host guidance, and the three tool contracts. */
export function blindPrompt(): string {
  const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const tools = (toolDefinitions({} as unknown as Parameters<typeof toolDefinitions>[0]) as unknown as ToolDefinitionLike[])
    .map(
      (definition) =>
        `### ${definition.name}\n${definition.description ?? ''}\n参数 JSON Schema：${JSON.stringify(definition.parameters)}`,
    )
    .join('\n\n');
  return `# autoSkill Skill\n\n${skill}\n\n# DSH 宿主引导\n\n${hostGuidance}\n\n# 可用工具\n\n${tools}\n`;
}

function option(argv: string[], name: string, fallback: string | number | null = null): string | number | null {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? (argv[index + 1] ?? fallback) : fallback;
}

async function serve(argv: string[]): Promise<void> {
  const controlPortRaw = option(argv, '--control-port', DEFAULT_CONTROL_PORT);
  const controlPort = typeof controlPortRaw === 'string' && controlPortRaw.trim() === ''
    ? DEFAULT_CONTROL_PORT
    : Number(controlPortRaw);
  const wsOpt = option(argv, '--workspace');
  const telemetryOpt = option(argv, '--telemetry-path');
  const resolvedTelemetryPath = typeof telemetryOpt === 'string' && telemetryOpt.trim()
    ? resolve(telemetryOpt.trim())
    : null;
  if (resolvedTelemetryPath) {
    process.env.AUTOSKILL_TELEMETRY_PATH = resolvedTelemetryPath;
  }
  const harness = await startHarness({
    workspace: typeof wsOpt === 'string' ? wsOpt : null,
    idleTtlMs: Number(option(argv, '--idle-ttl-ms', 0)) || null,
    paceMs: Number(option(argv, '--pace-ms', 0)) || 0,
    headed: argv.includes('--headed'),
    telemetryPath: resolvedTelemetryPath,
  });
  const control = createServer(async (request, response) => {
    const send = (status: number, body: unknown): void => {
      if (response.headersSent || response.writableEnded || response.destroyed) return;
      try {
        response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(body));
      } catch {
        /* ignore disconnected client */
      }
    };
    request.on('error', () => { /* ignore client socket abort */ });
    response.on('error', () => { /* ignore client socket abort */ });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      if (request.method === 'POST' && request.url === '/stop') {
        send(200, { ok: true });
        control.close();
        await harness.close();
        return;
      }
      if (request.method !== 'POST' || request.url !== '/call') {
        send(404, { text: 'Error: 只支持 POST /call 与 POST /stop', isError: true });
        return;
      }
      let body: { tool?: string; args?: Record<string, unknown>; agent_id?: string | null; session_id?: string | null };
      try {
        const rawBody = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
        body = JSON.parse(rawBody) as {
          tool?: string;
          args?: Record<string, unknown>;
          agent_id?: string | null;
          session_id?: string | null;
        };
      } catch {
        send(400, { text: 'Error: 请求体不是合法 JSON', isError: true });
        return;
      }
      const result = await harness.call(body.tool ?? '', body.args ?? {}, {
        agentId: body.agent_id ?? null,
        sessionId: body.session_id ?? null,
      });
      send(200, { text: result.text, isError: result.isError });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      send(500, { text: `Error: ${message}`, isError: true });
    }
  });
  let shuttingDown = false;
  control.on('error', (error: unknown) => {
    process.stderr.write(`dsh-harness control error: ${error instanceof Error ? error.message : String(error)}\n`);
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = 1;
    void harness.close().finally(() => {
      process.exit(1);
    });
  });
  process.on('unhandledRejection', (reason: unknown) => {
    process.stderr.write(`dsh-harness unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}\n`);
  });
  const listenPort = Number.isInteger(controlPort) && controlPort >= 0 ? controlPort : DEFAULT_CONTROL_PORT;
  control.listen(listenPort, '127.0.0.1', () => {
    const addr = control.address();
    const actualPort = addr && typeof addr !== 'string' ? addr.port : listenPort;
    process.stdout.write(
      `${JSON.stringify({
        ready: true,
        control_port: actualPort,
        dashboard: harness.origin,
        workspace: harness.workspace,
        transcript: harness.transcript,
        ...(harness.telemetryPath ? { telemetry_path: harness.telemetryPath } : {}),
      })}\n`,
    );
  });
}

async function callOnce(argv: string[]): Promise<void> {
  const controlPort = Number(option(argv, '--control-port', DEFAULT_CONTROL_PORT));
  const tool = argv[1];
  const file = option(argv, '--file');
  const raw = (typeof file === 'string' ? readFileSync(file, 'utf8') : argv[2] && !argv[2].startsWith('--') ? argv[2] : '{}').replace(/^\uFEFF/, '');
  let args: unknown;
  try {
    args = JSON.parse(raw);
  } catch (error: unknown) {
    process.stdout.write(`Error: 工具参数不是合法 JSON：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const agentIdOpt = option(argv, '--agent-id');
  const sessionIdOpt = option(argv, '--session-id');
  const response = await fetch(`http://127.0.0.1:${controlPort}/call`, {
    method: 'POST',
    body: JSON.stringify({
      tool,
      args,
      ...(agentIdOpt ? { agent_id: agentIdOpt } : {}),
      ...(sessionIdOpt ? { session_id: sessionIdOpt } : {}),
    }),
  });
  const body = (await response.json()) as { text?: string; isError?: boolean };
  const text = body.text ?? '';
  process.stdout.write(`${text}\n`);
  let payloadFailed = false;
  if (!body.isError && text.trim().startsWith('{')) {
    const firstLine = text.split('\n', 1)[0] ?? '';
    try {
      const parsed = JSON.parse(firstLine) as { request_state?: unknown; ok?: unknown };
      if (parsed.request_state === 'failed' || parsed.ok === false) {
        payloadFailed = true;
      }
    } catch {
      /* non-JSON leading line */
    }
  }
  if (body.isError || payloadFailed) process.exitCode = 1;
}

async function main(argv: string[]): Promise<void> {
  const command = argv[0];
  if (command === 'serve') return serve(argv);
  if (command === 'call') return callOnce(argv);
  if (command === 'prompt') return void process.stdout.write(blindPrompt());
  if (command === 'stop') {
    await fetch(`http://127.0.0.1:${Number(option(argv, '--control-port', DEFAULT_CONTROL_PORT))}/stop`, {
      method: 'POST',
    });
    return undefined;
  }
  process.stdout.write('用法：node scripts/dsh-harness.mts serve|call|prompt|stop（详见文件头注释）\n');
  process.exitCode = command ? 2 : 0;
  return undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
