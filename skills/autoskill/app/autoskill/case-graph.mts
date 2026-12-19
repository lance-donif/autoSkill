// Shared case dependency-graph traversal and postcondition closure validation.
interface CaseGraphNode {
  kind?: string;
  lifecycle?: string;
  extensions?: {
    depends_on?: string[];
    postconditions?: unknown;
    oracle?: { source?: string };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function dependsOn(item: CaseGraphNode | undefined): string[] {
  return [...(item?.extensions?.depends_on ?? [])];
}

export interface VisitDependencyOptions {
  order?: string[];
  visited?: Set<string>;
  visiting?: Set<string>;
  trail?: string[];
}

export function visitDependencyClosure(caseId: string, casesMap: Record<string, CaseGraphNode>, {
  order = [],
  visited = new Set<string>(),
  visiting = new Set<string>(),
  trail = [],
}: VisitDependencyOptions = {}): string[] {
  if (visited.has(caseId)) return order;
  if (visiting.has(caseId)) {
    throw new Error(`前置用例形成了循环：${[...trail, caseId].join(' → ')}`);
  }
  if (!Object.hasOwn(casesMap, caseId)) {
    throw new Error(`前置用例 ${caseId} 不存在或已归档`);
  }
  visiting.add(caseId);
  for (const dep of dependsOn(casesMap[caseId])) {
    visitDependencyClosure(dep, casesMap, { order, visited, visiting, trail: [...trail, caseId] });
  }
  visiting.delete(caseId);
  visited.add(caseId);
  order.push(caseId);
  return order;
}

export function isValidPostconditionList(caseObj: CaseGraphNode, targets: unknown): targets is string[] {
  return caseObj.kind === 'api'
    && Array.isArray(targets)
    && targets.length > 0
    && targets.every((t) => typeof t === 'string' && Boolean(t))
    && new Set(targets).size === targets.length;
}

type TargetValidator = (id: string, targetId: string, check: CaseGraphNode, casesMap: Record<string, CaseGraphNode>) => void;

export function validatePostconditionClosure(
  chosen: string[],
  casesMap: Record<string, CaseGraphNode>,
  { validateTarget = null }: { validateTarget?: TargetValidator | null } = {},
): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  for (const caseId of chosen) {
    visitDependencyClosure(caseId, casesMap, { order, visited, visiting });
  }
  for (const id of order) {
    const c = casesMap[id];
    if (!c || !Object.hasOwn(c.extensions ?? {}, 'postconditions')) continue;
    const targets = c.extensions?.postconditions;
    if (!isValidPostconditionList(c, targets)) {
      throw new Error(`${id}.extensions.postconditions 必须是非空且不重复的 API 用例编号列表`);
    }
    for (const t of targets) {
      const check = casesMap[t];
      if (t === id || !check || check.lifecycle !== 'active' || check.kind !== 'api') {
        throw new Error(`${id} 的后置验证 ${t} 必须指向另一个存在且启用的 API 用例`);
      }
      if (validateTarget) {
        validateTarget(id, t, check, casesMap);
      } else if (check.extensions?.oracle?.source === 'observation') {
        throw new Error(`${id} 的后置验证 ${t} 必须包含独立接口预期`);
      }
    }
  }
  return order;
}
