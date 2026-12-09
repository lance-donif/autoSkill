// Programmatic multi-agent and multi-phase workflow primitives with JSON Schema validation.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import Ajv from 'ajv';

const workflowStore = new AsyncLocalStorage();
const ajv = new Ajv({ allErrors: true, strict: false });

function currentState() {
  const state = workflowStore.getStore();
  if (!state) throw new Error('Dynamic workflow primitive must run inside runWorkflow()');
  return state;
}

function ensurePhase(state, name = 'default') {
  let active = state.currentPhase;
  if (!active || (name && active.name !== name && name !== 'default')) {
    active = { name, logs: [], agents: [], started_at: performance.now(), duration_ms: 0 };
    state.phases.push(active);
    state.currentPhase = active;
  }
  return active;
}

function closeCurrentPhase(state) {
  if (state.currentPhase) {
    state.currentPhase.duration_ms = Math.round(performance.now() - state.currentPhase.started_at);
  }
}

export function validateWithSchema(value, schema, label = 'agent result') {
  if (!schema) return value;
  const validate = ajv.compile(schema);
  if (!validate(value)) {
    const detail = (validate.errors || []).map((e) => `${e.instancePath || '$'} ${e.message}`).join('; ');
    const error = new Error(`Schema validation failed for ${label}: ${detail}`);
    error.code = 'schema_validation_failed';
    throw error;
  }
  return value;
}

export async function phase(name, fn = null) {
  const state = currentState();
  closeCurrentPhase(state);
  const entry = { name: String(name || 'phase'), logs: [], agents: [], started_at: performance.now(), duration_ms: 0 };
  state.phases.push(entry);
  state.currentPhase = entry;
  if (typeof fn !== 'function') return entry;
  try {
    return await fn();
  } finally {
    entry.duration_ms = Math.round(performance.now() - entry.started_at);
  }
}

export function log(...values) {
  const state = currentState();
  const active = ensurePhase(state);
  const line = values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ');
  active.logs.push(line);
  state.logs.push(`[${active.name}] ${line}`);
  return line;
}

function createBranchWorktree(baseRoot) {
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

export function agent(configOrPrompt, maybeSchema = null, extraOptions = {}) {
  const isOneShot = typeof configOrPrompt === 'string';
  const baseConfig = isOneShot ? { ...extraOptions } : { ...(configOrPrompt || {}) };
  const history = [];
  const role = baseConfig.role || 'agent';
  const model = baseConfig.model || 'inherit';
  const typeName = baseConfig.type_name || baseConfig.typeName || 'self';
  const workspaceMode = baseConfig.workspace || 'inherit';

  const invoke = async (promptText, turnSchema = baseConfig.schema ?? null, turnOptions = {}) => {
    const state = currentState();
    const activePhase = ensurePhase(state);
    const runner = turnOptions.runner || baseConfig.runner || state.defaultRunner;
    if (typeof runner !== 'function') {
      throw new Error(`No agent runner configured for role "${role}"`);
    }
    const signal = turnOptions.signal || state.activeAbortSignal || null;
    if (signal?.aborted) {
      const err = new Error(`Agent "${role}" canceled`);
      err.code = 'workflow_canceled';
      throw err;
    }
    const card = { role, model, type_name: typeName, workspace: workspaceMode, status: 'running', turns: history.length + 1 };
    activePhase.agents.push(card);
    const baseRoot = resolve(state.workspaces[0] || process.cwd());
    const wt = workspaceMode === 'branch' ? createBranchWorktree(baseRoot) : null;
    const cwd = wt ? wt.path : baseRoot;
    try {
      const userTurn = { role: 'user', content: String(promptText) };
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
        const err = new Error(`Agent "${role}" canceled`);
        err.code = 'workflow_canceled';
        throw err;
      }
      const validated = validateWithSchema(raw, turnSchema, role);
      history.push(userTurn, { role: 'assistant', content: validated });
      card.status = 'finished';
      card.turns = history.length / 2;
      return validated;
    } catch (error) {
      card.status = error?.code === 'workflow_canceled' ? 'canceled' : 'failed';
      card.error = error?.message || String(error);
      throw error;
    } finally {
      if (wt) wt.cleanup();
    }
  };

  if (isOneShot) return invoke(configOrPrompt, maybeSchema, extraOptions);
  invoke.history = () => [...history];
  invoke.role = role;
  return invoke;
}

export async function parallel(items, fn, { concurrency = Infinity } = {}) {
  const state = currentState();
  const list = Array.from(items || []);
  if (!list.length) return [];
  const results = new Array(list.length);
  const controller = new AbortController();
  const limit = Math.max(1, Math.min(list.length, Number.isFinite(concurrency) ? concurrency : list.length));
  let cursor = 0;
  let firstError = null;

  const worker = async () => {
    while (cursor < list.length && !controller.signal.aborted) {
      const index = cursor;
      cursor += 1;
      try {
        const prevSignal = state.activeAbortSignal;
        state.activeAbortSignal = controller.signal;
        try {
          results[index] = await fn(list[index], index, controller.signal);
        } finally {
          state.activeAbortSignal = prevSignal;
        }
      } catch (error) {
        if (!firstError) {
          firstError = error;
          controller.abort(error);
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (firstError) throw firstError;
  return results;
}

export async function pipeline(items, fn) {
  currentState();
  const list = Array.from(items || []);
  const results = [];
  for (let i = 0; i < list.length; i += 1) {
    results.push(await fn(list[i], i));
  }
  return results;
}

export async function runWorkflow(name, workflowFn, options = {}) {
  const t0 = performance.now();
  const trajectoryItems = Array.isArray(options.trajectory) ? options.trajectory : [];
  const state = {
    name: String(name || 'workflow'),
    phases: [],
    currentPhase: null,
    logs: [],
    workspaces: Array.isArray(options.workspaces) && options.workspaces.length ? options.workspaces : [process.cwd()],
    defaultRunner: options.runner || null,
    activeAbortSignal: null,
  };
  const trajectory = ({ last = null, tool = null } = {}) => {
    let filtered = trajectoryItems;
    if (tool) filtered = filtered.filter((item) => item?.tool === tool);
    if (Number.isInteger(last) && last > 0) filtered = filtered.slice(-last);
    return Promise.resolve(filtered);
  };
  const ctx = {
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
