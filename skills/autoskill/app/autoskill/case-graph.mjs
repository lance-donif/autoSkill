// Shared case dependency-graph traversal and postcondition closure validation.
export function dependsOn(item) {
  return [...(item?.extensions?.depends_on ?? [])];
}

export function visitDependencyClosure(caseId, casesMap, {
  order = [],
  visited = new Set(),
  visiting = new Set(),
  trail = [],
} = {}) {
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

export function isValidPostconditionList(caseObj, targets) {
  return caseObj.kind === 'api'
    && Array.isArray(targets)
    && targets.length > 0
    && targets.every((t) => typeof t === 'string' && Boolean(t))
    && new Set(targets).size === targets.length;
}

export function validatePostconditionClosure(chosen, casesMap, { validateTarget = null } = {}) {
  const order = [];
  const visited = new Set();
  const visiting = new Set();
  for (const caseId of chosen) {
    visitDependencyClosure(caseId, casesMap, { order, visited, visiting });
  }
  for (const id of order) {
    const c = casesMap[id];
    if (!Object.hasOwn(c.extensions ?? {}, 'postconditions')) continue;
    const targets = c.extensions.postconditions;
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
