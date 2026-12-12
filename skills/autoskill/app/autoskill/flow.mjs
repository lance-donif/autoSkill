// Resolve an approved route before the first side effect. Never retry a failed API as a click.
import * as projects from './projects.mjs';
import * as runner from './runner.mjs';
import * as database from './database.mjs';
import * as taskState from './task-state.mjs';
import { environmentOf } from './environments.mjs';
import { is_replayable } from './replay/ir.mjs';

export function validateRoutes(routes) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes) || !Object.keys(routes).length) throw new Error('流程缺少执行路径');
  for (const [kind, ids] of Object.entries(routes)) {
    if (!['ui', 'api', 'mixed'].includes(kind) || !Array.isArray(ids) || !ids.length ||
        !ids.every(id => typeof id === 'string' && id.trim()) || new Set(ids).size !== ids.length) {
      throw new Error('流程路径只接受 ui、api、mixed，值为有序且不重复的用例编号数组');
    }
  }
  return structuredClone(routes);
}

export function planFlow(cases, selected, mode, width, loginIds = []) {
  if (!['selected', 'ui', 'api', 'mixed'].includes(mode)) throw new Error('未知回放模式');
  if (!Number.isInteger(width) || width < 1 || width > 32) throw new Error('并发数必须为 1 到 32 的整数');
  const byId = Object.fromEntries(cases.map(c => [c.id, c]));
  const requireCase = id => {
    const c = Object.hasOwn(byId, id) ? byId[id] : null;
    if (!c || c.lifecycle !== 'active' || !is_replayable(c)) throw new Error('流程缺少可回放用例 ' + id);
    return c;
  };
  const roots = selected?.length ? [...new Set(selected)] : cases.filter(c => is_replayable(c)
    && (mode === 'selected' || mode === 'mixed' || c.kind === mode)).map(c => c.id);
  if (!roots.length) throw new Error('没有可回放的用例');
  const owners = new Map();
  const ordered = new Set();
  const parent = new Map();
  function root(key) {
    let id = key;
    while (parent.has(id)) id = parent.get(id);
    if (key !== id) parent.set(key, id);
    return id;
  }
  const login = new Set(loginIds.filter(Boolean));
  const explicit = new Set(roots);
  let pinned = false;
  for (const id of roots) {
    const c = requireCase(id);
    const routes = c.extensions?.flow ? validateRoutes(c.extensions.flow) : null;
    const path = mode === 'selected' ? [id] :
      routes?.[mode] ?? (mode === 'mixed' ? routes?.api : null) ?? [id];
    const plan = runner.buildPlan(path, byId);
    for (let i = 1; i < path.length; i++) {
      if (!projects.dependsOn(byId[path[i]]).includes(path[i - 1])) {
        throw new Error(path[i] + ' 需通过 depends_on 声明上一步 ' + path[i - 1]);
      }
    }
    for (const key of path) ordered.add(key);
    for (const [key] of plan) {
      const step = requireCase(key);
      if ((mode === 'ui' || mode === 'api') && step.kind !== mode) throw new Error(key + ' 不满足纯 ' + mode.toUpperCase() + ' 路径');
      if (step.extensions?.auth_override?.mode === 'account') pinned = true;
      if (login.has(key) && !explicit.has(key) && !ordered.has(key)) continue;
      const owner = owners.get(key);
      if (owner && root(owner) !== root(id)) parent.set(root(id), root(owner));
      owners.set(key, id);
    }
  }
  const lanes = [];
  const assigned = new Map();
  for (const id of ordered) {
    const group = root(owners.get(id));
    if (!assigned.has(group)) {
      if (lanes.length < (pinned ? 1 : width)) lanes.push([]);
      assigned.set(group, lanes.reduce((a, b) => a.length <= b.length ? a : b));
    }
    assigned.get(group).push(id);
  }
  return lanes;
}

export async function queueFlow(projectId, selected, engine, {
  mode = 'selected', parallel = 1, pool = false, environmentId, accountId, inputs, headed, batchId,
} = {}) {
  if (typeof pool !== 'boolean') throw new Error('自动分配账号必须是布尔值');
  if (selected != null && (!Array.isArray(selected) || !selected.every(id => typeof id === 'string' && id.trim()))) throw new Error('用例编号必须是字符串数组');
  if (parallel > 1 && !pool) throw new Error('并发回放需开启自动分配账号（--pool）');
  if (pool && accountId) throw new Error('指定账号和自动分配不能同时使用');
  const env = environmentOf(projects.config(projectId), environmentId);
  const accounts = pool ? [...new Set(env?.account_ids ?? [])] : [accountId || null];
  if (!accounts.length) throw new Error('请先为当前环境添加可分配账号');
  if (pool) {
    const busy = new Set(database.rows("SELECT account_id FROM runs WHERE status IN ('Running','Queued')").map(r => r.account_id));
    accounts.sort((a, b) => Number(busy.has(a)) - Number(busy.has(b)));
  }
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 32) throw new Error('并发数必须为 1 到 32 的整数');
  const auth = projects.auth(projectId);
  const lanes = planFlow(projects.cases(projectId), selected, mode,
    Math.min(parallel, accounts.length, runner.parallelLimit()), [auth.ui_case, auth.api_case]);
  const batch = lanes.length > 1 ? database.newId('flow') : batchId;
  const prepared = [];
  for (const [index, ids] of lanes.entries()) {
    prepared.push(await runner.prepare(projectId, ids, engine, {
      batchId: batch, environmentId: env?.id, accountId: accounts[index], inputs, headed,
      strictVariables: true, mixed: mode === 'mixed', apiOnly: mode === 'api', uiOnly: mode === 'ui',
    }));
  }
  // Publish the whole plan atomically so a later preflight failure cannot launch half a flow.
  const receipts = [];
  database.withConnection(conn => database.transaction(conn, connection => {
    for (const run of prepared) receipts.push(runner.enqueue(run, { connection, taskStateMod: taskState }));
  }));
  return Promise.all(receipts);
}
