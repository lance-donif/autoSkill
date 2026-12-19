// Programmatic multi-agent and multi-phase workflow primitives with JSON Schema validation.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Ajv } from 'ajv';

type CodedError = Error & { code?: string };

interface AgentCard {
  role: string;
  model: string;
  type_name: string;
  workspace: string;
  status: string;
  turns: number;
  error?: string;
}

interface WorkflowPhase {
  name: string;
  logs: string[];
  agents: AgentCard[];
  started_at: number;
  duration_ms: number;
}

interface HistoryTurn {
  role: string;
  content: unknown;
}

type AgentRunner = (params: {
  prompt: string;
  schema: Record<string, unknown> | null;
  role: string;
  model: string;
  type_name: string;
  workspace: string;
  cwd: string;
  history: HistoryTurn[];
  signal: AbortSignal | null;
}) => Promise<unknown> | unknown;

interface WorkflowState {
  name: string;
  phases: WorkflowPhase[];
  currentPhase: WorkflowPhase | null;
  logs: string[];
  workspaces: string[];
  defaultRunner: AgentRunner | null;
  activeAbortSignal: AbortSignal | null;
}

interface AgentConfig {
  role?: string;
  model?: string;
  type_name?: string;
  typeName?: string;
  workspace?: string;
  schema?: Record<string, unknown> | null;
  runner?: AgentRunner | null;
  signal?: AbortSignal | null;
}

interface WorkflowOptions {
  trajectory?: Array<Record<string, unknown>>;
  workspaces?: string[];
  runner?: AgentRunner | null;
  args?: Record<string, unknown>;
  conversationId?: string;
  stepIndex?: number;
}

interface TrajectoryQuery {
  last?: number | null;
  tool?: string | null;
}

const workflowStore = new AsyncLocalStorage<WorkflowState>();
const ajv = new Ajv({ allErrors: true, strict: false });

function withCode(message: string, code: string): CodedError {
  const error: CodedError = new Error(message);
  error.code = code;
  return error;
}

function currentState(): WorkflowState {
  const state = workflowStore.getStore();
  if (!state) throw new Error('Dynamic workflow primitive must run inside runWorkflow()');
  return state;
}

function ensurePhase(state: WorkflowState, name = 'default'): WorkflowPhase {
  let active = state.currentPhase;
  if (!active || (name && active.name !== name && name !== 'default')) {
    active = { name, logs: [], agents: [], started_at: performance.now(), duration_ms: 0 };
    state.phases.push(active);
    state.currentPhase = active;
  }
  return active;
}

function closeCurrentPhase(state: WorkflowState): void {
  if (state.currentPhase) {
    state.currentPhase.duration_ms = Math.round(performance.now() - state.currentPhase.started_at);
  }
}

export function validateWithSchema<T>(value: T, schema: Record<string, unknown> | null | undefined, label = 'agent result'): T {
  if (!schema) return value;
  const validate = ajv.compile(schema);
  if (!validate(value)) {
    const detail = (validate.errors || []).map((e) => `${e.instancePath || '$'} ${e.message}`).join('; ');
    throw withCode(`Schema validation failed for ${label}: ${detail}`, 'schema_validation_failed');
  }
  return value;
}

export async function phase<T = WorkflowPhase>(name: unknown, fn: (() => Promise<T> | T) | null = null): Promise<T | WorkflowPhase> {
  const state = currentState();
  closeCurrentPhase(state);
  const entry: WorkflowPhase = { name: String(name || 'phase'), logs: [], agents: [], started_at: performance.now(), duration_ms: 0 };
  state.phases.push(entry);
  state.currentPhase = entry;
  if (typeof fn !== 'function') return entry;
  try {
    return await fn();
  } finally {
    entry.duration_ms = Math.round(performance.now() - entry.started_at);
  }
}

export function log(...values: unknown[]): string {
  const state = currentState();
  const active = ensurePhase(state);
  const line = values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ');
  active.logs.push(line);
  state.logs.push(`[${active.name}] ${line}`);
  return line;
}

function createBranchWorktree(baseRoot: string): { path: string; cleanup: () => void } {
  const parent = mkdtempSync(join(tmpdir(), 'autoskill-wf-wt-'));
  const wtDir = join(parent, 'worktree');
  const added = spawnSync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
    cwd: baseRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (added.status !== 0) {
    rmSync(parent, { recursive: true, force: true });
    throw new Error(`Failed to create branch worktree: ${(added.stderr || '').trim()}`);
  }
  const nm = join(baseRoot, 'node_modules');
  if (existsSync(nm) && !existsSync(join(wtDir, 'node_modules'))) {
    try {
      mkdirSync(dirname(join(wtDir, 'node_modules')), { recursive: true });
      symlinkSync(nm, join(wtDir, 'node_modules'), 'junction');
    } catch {
      // Optional node_modules link when worktree runs pure git or file tasks.
    }
  }
  return {
    path: wtDir,
    cleanup() {
      // Unlink the node_modules junction before `git worktree remove` so Windows git never deletes target dependencies.
      const nmLink = join(wtDir, 'node_modules');
      try {
        if (lstatSync(nmLink).isSymbolicLink()) {
          try { unlinkSync(nmLink); } catch { rmdirSync(nmLink); }
        }
      } catch {
        // Junction/symlink already removed.
      }
      spawnSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: baseRoot, windowsHide: true });
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

export interface AgentHandle {
  (promptText: unknown, turnSchema?: Record<string, unknown> | null, turnOptions?: AgentConfig): Promise<unknown>;
  history: () => HistoryTurn[];
  role: string;
}

export function agent(
  configOrPrompt: string | AgentConfig,
  maybeSchema: Record<string, unknown> | null = null,
  extraOptions: AgentConfig = {},
): Promise<unknown> | AgentHandle {
  const isOneShot = typeof configOrPrompt === 'string';
  const baseConfig: AgentConfig = isOneShot ? { ...extraOptions } : { ...configOrPrompt };
  const history: HistoryTurn[] = [];
  const role = baseConfig.role || 'agent';
  const model = baseConfig.model || 'inherit';
  const typeName = baseConfig.type_name || baseConfig.typeName || 'self';
  const workspaceMode = baseConfig.workspace || 'inherit';

  const invoke = async (
    promptText: unknown,
    turnSchema: Record<string, unknown> | null = baseConfig.schema ?? null,
    turnOptions: AgentConfig = {},
  ): Promise<unknown> => {
    const state = currentState();
    const activePhase = ensurePhase(state);
    const runner = turnOptions.runner || baseConfig.runner || state.defaultRunner;
    if (typeof runner !== 'function') {
      throw new Error(`No agent runner configured for role "${role}"`);
    }
    const signal = turnOptions.signal || state.activeAbortSignal || null;
    if (signal?.aborted) {
      throw withCode(`Agent "${role}" canceled`, 'workflow_canceled');
    }
    const card: AgentCard = { role, model, type_name: typeName, workspace: workspaceMode, status: 'running', turns: history.length + 1 };
    activePhase.agents.push(card);
    const baseRoot = resolve(state.workspaces[0] || process.cwd());
    const wt = workspaceMode === 'branch' ? createBranchWorktree(baseRoot) : null;
    const cwd = wt ? wt.path : baseRoot;
    try {
      const userTurn: HistoryTurn = { role: 'user', content: String(promptText) };
      const raw = await runner({
        prompt: String(promptText),
        schema: turnSchema,
        role,
        model,
        type_name: typeName,
        workspace: workspaceMode,
        cwd,
        history: [...history, userTurn],
        signal,
      });
      if (signal?.aborted) {
        card.status = 'canceled';
        throw withCode(`Agent "${role}" canceled`, 'workflow_canceled');
      }
      const validated = validateWithSchema(raw, turnSchema, role);
      history.push(userTurn, { role: 'assistant', content: validated });
      card.status = 'finished';
      card.turns = history.length / 2;
      return validated;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      card.status = code === 'workflow_canceled' ? 'canceled' : 'failed';
      card.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (wt) wt.cleanup();
    }
  };

  if (isOneShot) return invoke(configOrPrompt, maybeSchema, extraOptions);
  const handle = invoke as AgentHandle;
  handle.history = () => [...history];
  handle.role = role;
  return handle;
}

export async function parallel<T, R>(
  items: Iterable<T> | null | undefined,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<R> | R,
  { concurrency = Infinity }: { concurrency?: number } = {},
): Promise<R[]> {
  const state = currentState();
  const list = Array.from(items || []);
  if (!list.length) return [];
  const results: R[] = Array.from({ length: list.length });
  const controller = new AbortController();
  const limit = Math.max(1, Math.min(list.length, Number.isFinite(concurrency) ? concurrency : list.length));
  let cursor = 0;
  let firstError: unknown = null;
  let hasError = false;

  const worker = async (): Promise<void> => {
    while (cursor < list.length && !controller.signal.aborted) {
      const index = cursor;
      cursor += 1;
      try {
        const prevSignal = state.activeAbortSignal;
        state.activeAbortSignal = controller.signal;
        try {
          results[index] = await fn(list[index] as T, index, controller.signal);
        } finally {
          state.activeAbortSignal = prevSignal;
        }
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
          controller.abort(error);
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (hasError) throw firstError;
  return results;
}

export async function pipeline<T, R>(
  items: Iterable<T> | null | undefined,
  fn: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
  currentState();
  const list = Array.from(items || []);
  const results: R[] = [];
  for (let i = 0; i < list.length; i += 1) {
    results.push(await fn(list[i] as T, i));
  }
  return results;
}

export interface WorkflowContext {
  phase: typeof phase;
  log: typeof log;
  agent: typeof agent;
  parallel: typeof parallel;
  pipeline: typeof pipeline;
  trajectory: (query?: TrajectoryQuery) => Promise<Array<Record<string, unknown>>>;
  args: Record<string, unknown>;
  CONVERSATION_ID: string;
  STEP_INDEX: number;
  WORKSPACES: string[];
}

export async function runWorkflow<T>(
  name: unknown,
  workflowFn: (ctx: WorkflowContext) => Promise<T> | T,
  options: WorkflowOptions = {},
) {
  const t0 = performance.now();
  const trajectoryItems = Array.isArray(options.trajectory) ? options.trajectory : [];
  const state: WorkflowState = {
    name: String(name || 'workflow'),
    phases: [],
    currentPhase: null,
    logs: [],
    workspaces: Array.isArray(options.workspaces) && options.workspaces.length ? options.workspaces : [process.cwd()],
    defaultRunner: options.runner || null,
    activeAbortSignal: null,
  };
  const trajectory = ({ last = null, tool = null }: TrajectoryQuery = {}) => {
    let filtered = trajectoryItems;
    if (tool) filtered = filtered.filter((item) => item?.tool === tool);
    if (last !== null && Number.isInteger(last) && last > 0) filtered = filtered.slice(-last);
    return Promise.resolve(filtered);
  };
  const ctx: WorkflowContext = {
    phase,
    log,
    agent,
    parallel,
    pipeline,
    trajectory,
    args: options.args || {},
    CONVERSATION_ID: options.conversationId || 'local',
    STEP_INDEX: options.stepIndex ?? 0,
    WORKSPACES: state.workspaces,
  };
  const output = await workflowStore.run(state, async () => {
    try {
      return await workflowFn(ctx);
    } finally {
      closeCurrentPhase(state);
    }
  });
  return {
    ok: true,
    name: state.name,
    duration_ms: Math.round(performance.now() - t0),
    phases: state.phases.map(({ started_at: _s, ...rest }) => rest),
    logs: state.logs,
    output,
  };
}
