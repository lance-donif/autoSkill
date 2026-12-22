// Resolve an approved route before the first side effect. Never retry a failed API as a click.
import * as projects from './projects.mts';
import * as runner from './runner.mts';
import * as database from './database.mts';
import * as taskState from './task-state.mts';
import { environmentOf } from './environments.mts';
import { is_replayable } from './replay/ir.mts';

type FlowRoutes = Record<string, string[]>;
interface FlowCaseLike {
  id: string;
  lifecycle?: string;
  kind?: string;
  extensions?: {
    flow?: FlowRoutes;
    auth_override?: { mode?: string };
    depends_on?: string[];
  };
}

export function validateRoutes(routes: unknown): FlowRoutes {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes) || !Object.keys(routes).length) throw new Error('流程缺少执行路径');
  for (const [kind, ids] of Object.entries(routes)) {
    if (!['ui', 'api', 'mixed'].includes(kind) || !Array.isArray(ids) || !ids.length ||
        !ids.every((id) => typeof id === 'string' && id.trim()) || new Set(ids).size !== ids.length) {
      throw new Error('流程路径只接受 ui、api、mixed，值为有序且不重复的用例编号数组');
    }
  }
  return structuredClone(routes) as FlowRoutes;
}

export function planFlow(
  cases: FlowCaseLike[],
  selected: string[] | null | undefined,
  mode: string,
  width: number,
  loginIds: Array<string | null | undefined> = [],
): string[][] {
  if (!['selected', 'ui', 'api', 'mixed'].includes(mode)) throw new Error('未知回放模式');
  if (!Number.isInteger(width) || width < 1 || width > 32) throw new Error('并发数必须为 1 到 32 的整数');
  const byId: Record<string, FlowCaseLike> = Object.fromEntries(cases.map((c) => [c.id, c]));
  const requireCase = (id: string): FlowCaseLike => {
    const c = Object.hasOwn(byId, id) ? byId[id] : null;
    if (c?.lifecycle !== 'active' || !is_replayable(c)) throw new Error('流程缺少可回放用例 ' + id);
    return c;
  };
  const roots = selected?.length ? [...new Set(selected)] : cases.filter((c) => is_replayable(c)
    && (mode === 'selected' || mode === 'mixed' || c.kind === mode)).map((c) => c.id);
  if (!roots.length) throw new Error('没有可回放的用例');
  const owners = new Map<string, string>();
  const ordered = new Set<string>();
  const parent = new Map<string, string>();
  function root(key: string): string {
    let id = key;
    while (parent.has(id)) {
      id = parent.get(id)!;
    }
    if (key !== id) parent.set(key, id);
    return id;
  }
  const login = new Set(loginIds.filter((x): x is string => Boolean(x)));
  const explicit = new Set(roots);
  let pinned = false;
  for (const id of roots) {
    const c = requireCase(id);
    const routes = c.extensions?.flow ? validateRoutes(c.extensions.flow) : null;
    const path = mode === 'selected' ? [id] :
      routes?.[mode] ?? (mode === 'mixed' ? routes?.api : null) ?? [id];
    const plan = runner.buildPlan(path, byId as unknown as Parameters<typeof runner.buildPlan>[1]) as Array<[string, ...unknown[]]>;
    for (let i = 1; i < path.length; i++) {
      const stepId = path[i]!;
      const prevId = path[i - 1]!;
      if (!projects.dependsOn(byId[stepId] as unknown as Parameters<typeof projects.dependsOn>[0]).includes(prevId)) {
        throw new Error(stepId + ' 需通过 depends_on 声明上一步 ' + prevId);
      }
    }
    for (const key of path) {
      ordered.add(key);
    }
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
  const lanes: string[][] = [];
  const assigned = new Map<string, string[]>();
  for (const id of ordered) {
    const owner = owners.get(id)!;
    const group = root(owner);
    if (!assigned.has(group)) {
      if (lanes.length < (pinned ? 1 : width)) lanes.push([]);
      assigned.set(group, lanes.reduce((a, b) => a.length <= b.length ? a : b));
    }
    assigned.get(group)!.push(id);
  }
  return lanes;
}

export async function queueFlow(
  projectId: string,
  selected: string[] | null | undefined,
  engine: string,
  {
    mode = 'selected',
    parallel = 1,
    pool = false,
    environmentId,
    accountId,
    inputs,
    headed,
    batchId,
  }: {
    mode?: string;
    parallel?: number;
    pool?: boolean;
    environmentId?: string | null;
    accountId?: string | null;
    inputs?: Record<string, unknown> | null;
    headed?: boolean | null;
    batchId?: string | null;
  } = {},
) {
  if (typeof pool !== 'boolean') throw new Error('自动分配账号必须是布尔值');
  if (selected != null && (!Array.isArray(selected) || !selected.every((id) => typeof id === 'string' && id.trim()))) throw new Error('用例编号必须是字符串数组');
  if (parallel > 1 && !pool) throw new Error('并发回放需开启自动分配账号（--pool）');
  if (pool && accountId) throw new Error('指定账号和自动分配不能同时使用');
  const env = environmentOf(projects.config(projectId), environmentId) as { id?: string; account_ids?: string[] } | null;
  const accounts: Array<string | null> = pool ? [...new Set(env?.account_ids ?? [])] : [accountId || null];
  if (!accounts.length) throw new Error('请先为当前环境添加可分配账号');
  if (pool) {
    const busy = new Set(database.rows("SELECT account_id FROM runs WHERE status IN ('Running','Queued')").map((r) => String(r.account_id ?? '')));
    accounts.sort((a, b) => Number(busy.has(a ?? '')) - Number(busy.has(b ?? '')));
  }
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 32) throw new Error('并发数必须为 1 到 32 的整数');
  const auth = projects.auth(projectId) as { ui_case?: string | null; api_case?: string | null };
  const lanes = planFlow(
    projects.cases(projectId) as unknown as FlowCaseLike[],
    selected,
    mode,
    Math.min(parallel, accounts.length, runner.parallelLimit()),
    [auth.ui_case, auth.api_case],
  );
  const batch = lanes.length > 1 ? database.newId('flow') : batchId;
  const prepared: Array<Parameters<typeof runner.enqueue>[0]> = [];
  for (const [index, ids] of lanes.entries()) {
    prepared.push(await runner.prepare(projectId, ids, engine, {
      batchId: batch ?? null, environmentId: env?.id ?? null, accountId: accounts[index] ?? null, inputs: inputs ?? null, headed: headed ?? null,
      strictVariables: true, mixed: mode === 'mixed', apiOnly: mode === 'api', uiOnly: mode === 'ui',
    }));
  }
  // Publish the whole plan atomically so a later preflight failure cannot launch half a flow.
  const receipts: Array<ReturnType<typeof runner.enqueue>> = [];
  database.withConnection((conn) => database.transaction(conn, (connection) => {
    for (const run of prepared) {
      receipts.push(runner.enqueue(run, { connection: connection as unknown as NonNullable<Parameters<typeof runner.enqueue>[1]>['connection'], taskStateMod: taskState }));
    }
  }));
  return Promise.all(receipts);
}
