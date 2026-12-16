// Local stand-in for the DSH host: boots the real dashboard and exposes the three host tools exactly as the model sees them.
// Usage:
//   node scripts/dsh-harness.mjs serve --workspace <dir> [--control-port 8796] [--idle-ttl-ms N] [--pace-ms N] [--headed]
//   node scripts/dsh-harness.mjs call <tool> '<json args>' [--control-port 8796]   (or --file <path> for the JSON)
//   node scripts/dsh-harness.mjs prompt
//   node scripts/dsh-harness.mjs stop [--control-port 8796]
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { contextBudget } from '../plugin/context-budget.mjs';
import { attachContext } from '../plugin/host-context.mjs';
import { hostGuidance } from '../plugin/host-guidance.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import { runtimeContext, runtimeSpec, SKILL_DIR } from '../plugin/index.mjs';

const DEFAULT_CONTROL_PORT = 8796;

function freePort() {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/** Text the model receives for one tool call: rendered result, or the host's `Error: …` line for a thrown problem. */
async function invoke(definition, args, agent) {
  const exec = { agent, signal: new AbortController().signal, arguments: args };
  try {
    const value = await definition.execute(args, exec);
    const content = definition.output.render(args, value);
    const text = Array.isArray(content) ? content.map((part) => part?.text ?? '').join('\n') : String(content);
    return { text, isError: false, value };
  } catch (error) {
    return { text: `Error: ${error?.message ?? String(error)}`, isError: true, code: error?.code ?? null };
  }
}

async function waitForDashboard(spec, instance, isExited) {
  for (let i = 0; i < 120 && !isExited(); i += 1) {
    try {
      const response = await fetch(`${spec.origin}/api/status`, { signal: AbortSignal.timeout(500) });
      const body = response.ok ? await response.json() : null;
      if (body?.name === 'autoSkill' && body.instance === instance) {
        return { ...spec, workspace: body.workspace };
      }
    } catch {
      /* not up yet */
    }
    await delay(250);
  }
  return null;
}

function createHarnessContext(budgetState) {
  const preStepHandlers = [];
  const tokenMeter = {
    measure: () => ({ totalTokens: budgetState.usedTokens }),
  };
  const ctx = {
    tokenMeter,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    get: (name) => (name === 'tokenMeter' ? tokenMeter : undefined),
    on(eventName, handler) {
      if (eventName === 'agent/pre-step') preStepHandlers.push(handler);
      return () => {
        const idx = preStepHandlers.indexOf(handler);
        if (idx >= 0) preStepHandlers.splice(idx, 1);
      };
    },
  };
  return { ctx, preStepHandlers };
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
  env = {},
} = {}) {
  if (!workspace) throw new Error('startHarness 需要 workspace 目录');
  const root = resolve(workspace);
  mkdirSync(root, { recursive: true });
  const spec = runtimeSpec({ port: port ?? (await freePort()), workspace: root });
  if (!spec.node) throw new Error('找不到可用的 Node 运行时（需源码依赖或随包 Node）');
  const instance = randomUUID();
  const child = spawn(spec.node, spec.args, {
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
      ...(idleTtlMs ? { AUTOSKILL_BROWSER_IDLE_TTL_MS: String(idleTtlMs) } : {}),
    },
  });
  let exited = false;
  const closed = new Promise((done) => {
    child.once('exit', () => {
      exited = true;
      done();
    });
    child.once('error', () => {
      exited = true;
      done();
    });
  });
  child.stdin.on('error', () => undefined);

  const connected = await waitForDashboard(spec, instance, () => exited);
  if (!connected) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    throw new Error('仪表盘子进程未能启动');
  }

  const budgetState = {
    contextWindow: Math.max(1000, Number(contextWindow) || 128_000),
    usedTokens: Math.max(0, Number(initialUsedTokens) || 0),
  };
  const { ctx, preStepHandlers } = createHarnessContext(budgetState);
  const service = new HostService(connected, { runtimeContext: runtimeContext(connected) });
  attachContext(ctx, service);
  const tools = Object.fromEntries(
    toolDefinitions(service, ctx).map((definition) => [definition.name, definition]),
  );
  const baseSessionId = sessionId ?? `session-harness-${randomUUID()}`;
  const agents = new Map();
  function resolveHarnessAgent(customAgentId = null, customSessionId = null) {
    const effAgentId = String(customAgentId || agentId || 'main').trim() || 'main';
    const effSessionId = String(customSessionId || baseSessionId).trim() || baseSessionId;
    const key = `${effSessionId}::${effAgentId}`;
    if (!agents.has(key)) {
      agents.set(key, {
        id: effAgentId,
        agentId: effAgentId,
        session: {
          id: effSessionId,
          agentId: effAgentId,
          requestContext: () => ({ contextWindow: budgetState.contextWindow }),
          surface: { nodes: [] },
          eventAt: (n) => n,
        },
      });
    }
    return agents.get(key);
  }
  const agent = resolveHarnessAgent(agentId, baseSessionId);
  const transcript = join(root, 'harness-transcript.jsonl');
  let sequence = 0;
  let turnCounter = 0;

  async function call(tool, args = {}, callOpts = {}) {
    const definition = tools[tool];
    if (!definition) {
      return { text: `Error: 没有这个工具：${tool}（可用：${Object.keys(tools).join('、')}）`, isError: true };
    }
    if (paceMs > 0) await delay(paceMs);
    const activeAgent = resolveHarnessAgent(callOpts?.agentId, callOpts?.sessionId);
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

  async function runPreStep({ turn = null, commitToSurface = true } = {}) {
    turnCounter = turn ?? turnCounter + 1;
    let decision = { kind: 'accept', messages: [] };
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

  async function close() {
    if (!exited) {
      const knownAgents = new Set([agent, ...agents.values()]);
      await Promise.allSettled(
        [...knownAgents].map((ag) => service.browser(ag, { args: ['close'] }, AbortSignal.timeout(3000))),
      );
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      const forced = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, 8000);
      forced.unref();
      await closed;
      clearTimeout(forced);
    }
  }

  return {
    call,
    close,
    tools,
    service,
    agent,
    ctx,
    runPreStep,
    setUsedTokens(tokens) {
      budgetState.usedTokens = Math.max(0, Math.trunc(Number(tokens) || 0));
      return contextBudget(agent, ctx);
    },
    getUsedTokens: () => budgetState.usedTokens,
    origin: connected.origin,
    workspace: connected.workspace,
    transcript,
    pid: child.pid,
  };
}

/** Everything a blind-test model is allowed to read: main skill, host guidance, and the three tool contracts. */
export function blindPrompt() {
  const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const tools = toolDefinitions({})
    .map(
      (definition) =>
        `### ${definition.name}\n${definition.description}\n参数 JSON Schema：${JSON.stringify(definition.parameters)}`,
    )
    .join('\n\n');
  return `# autoSkill Skill\n\n${skill}\n\n# DSH 宿主引导\n\n${hostGuidance}\n\n# 可用工具\n\n${tools}\n`;
}

function option(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
}

async function serve(argv) {
  const controlPort = Number(option(argv, '--control-port', DEFAULT_CONTROL_PORT));
  const harness = await startHarness({
    workspace: option(argv, '--workspace'),
    idleTtlMs: Number(option(argv, '--idle-ttl-ms', 0)) || null,
    paceMs: Number(option(argv, '--pace-ms', 0)) || 0,
    headed: argv.includes('--headed'),
  });
  const control = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'POST' && request.url === '/stop') {
      send(200, { ok: true });
      control.close();
      await harness.close();
      return;
    }
    if (request.method !== 'POST' || request.url !== '/call') {
      return send(404, { text: 'Error: 只支持 POST /call 与 POST /stop', isError: true });
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { text: 'Error: 请求体不是合法 JSON', isError: true });
    }
    const result = await harness.call(body.tool, body.args ?? {}, {
      agentId: body.agent_id ?? null,
      sessionId: body.session_id ?? null,
    });
    return send(200, { text: result.text, isError: result.isError });
  });
  control.listen(controlPort, '127.0.0.1', () => {
    process.stdout.write(
      `${JSON.stringify({ ready: true, control_port: controlPort, dashboard: harness.origin, workspace: harness.workspace, transcript: harness.transcript })}\n`,
    );
  });
}

async function callOnce(argv) {
  const controlPort = Number(option(argv, '--control-port', DEFAULT_CONTROL_PORT));
  const tool = argv[1];
  const file = option(argv, '--file');
  const raw = file ? readFileSync(file, 'utf8') : argv[2] && !argv[2].startsWith('--') ? argv[2] : '{}';
  let args;
  try {
    args = JSON.parse(raw);
  } catch (error) {
    process.stdout.write(`Error: 工具参数不是合法 JSON：${error.message}\n`);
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
  const body = await response.json();
  process.stdout.write(`${body.text}\n`);
  if (body.isError) process.exitCode = 1;
}

async function main(argv) {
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
  process.stdout.write('用法：node scripts/dsh-harness.mjs serve|call|prompt|stop（详见文件头注释）\n');
  process.exitCode = command ? 2 : 0;
  return undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
