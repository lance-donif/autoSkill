// Derive mandatory test obligations from inventory, scope, design, and requirements.
// Accepts plain JS data objects so it has zero circular dependency on inventory/ or design/.

const FEATURE_KIND_MAP = Object.freeze({
  input: 'input',
  输入: 'input',
  enum: 'enum',
  枚举: 'enum',
  下拉: 'enum',
  单选: 'enum',
  toggle: 'toggle',
  开关: 'toggle',
  勾选: 'toggle',
  action: 'action',
  操作: 'action',
  提交: 'action',
  按钮: 'action',
  flow: 'flow',
  流程: 'flow',
  display: 'display',
  展示: 'display',
  api: 'api',
  接口: 'api',
  permission: 'permission',
  权限: 'permission',
});

const SCENARIO_TYPE_MAP = Object.freeze({
  正常: '正常',
  正向: '正常',
  normal: '正常',
  happy: '正常',
  无效: '无效',
  invalid: '无效',
  negative: '无效',
  边界: '边界',
  边界值: '边界',
  boundary: '边界',
  选项: '选项',
  枚举: '选项',
  option: '选项',
  enum: '选项',
  开启: '开启',
  选中: '开启',
  启用: '开启',
  on: '开启',
  enable: '开启',
  关闭: '关闭',
  取消: '关闭',
  禁用: '关闭',
  off: '关闭',
  disable: '关闭',
  成功: '成功',
  success: '成功',
  失败: '失败',
  错误: '失败',
  fail: '失败',
  error: '失败',
  异常: '异常',
  中断: '异常',
  exception: '异常',
  无权限: '无权限',
  越权: '无权限',
  未登录: '无权限',
  unauthorized: '无权限',
  forbidden: '无权限',
});

const INVALID_REASON_PATTERN = /^(?:未说明原因|无|暂无|待定|待确认|未知|none|n\/a|na|tbd|todo|unknown|-+|—+)$/i;
const UNKNOWN_RULE_PATTERN = /^(?:未知|待确认|不明确|unknown|tbd|\?+)$/i;
const TOGGLE_ON_NAME = /(开启|启用|打开|选中|默认|切换[为到至]?|进入|turn\s*on|enable)/i;
const TOGGLE_OFF_NAME = /(关闭|禁用|取消|切回|退出|恢复|收起|移除|turn\s*off|disable)/i;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function toStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const text = cleanText(item);
    if (text) out.push(text);
  }
  return out;
}

export function isValidOutOfScopeReason(reason) {
  const text = cleanText(reason);
  if (text.length < 2) return false;
  return !INVALID_REASON_PATTERN.test(text);
}

export function normalizeOutOfScopeList(...lists) {
  const merged = [];
  const seen = new Set();
  for (const rawList of lists) {
    if (!Array.isArray(rawList)) continue;
    for (const item of rawList) {
      const entry = parseOutOfScopeItem(item);
      if (!entry) continue;
      const key = entry.target.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged;
}

function parseOutOfScopeItem(item) {
  if (typeof item === 'string') {
    const target = cleanText(item);
    if (!target) return null;
    return { target, reason: '未说明原因', has_valid_reason: false };
  }
  if (!isRecord(item)) return null;
  const target = cleanText(item.target ?? item.id ?? item.name ?? item.feature_id ?? item.scenario_id);
  if (!target) return null;
  const reason = cleanText(item.reason ?? item.out_of_scope_reason) || '未说明原因';
  return {
    target,
    reason,
    has_valid_reason: isValidOutOfScopeReason(reason),
  };
}

export function findOutOfScopeMatch(outOfScope, candidates) {
  if (!Array.isArray(outOfScope) || !outOfScope.length) return null;
  const cleanCandidates = [];
  for (const cand of candidates) {
    const text = cleanText(cand).toLowerCase();
    if (text) cleanCandidates.push(text);
  }
  for (const item of outOfScope) {
    const target = item.target.toLowerCase();
    for (const cand of cleanCandidates) {
      if (cand === target) return item;
      if (target.length >= 2 && cand.length >= 2 && (cand.includes(target) || target.includes(cand))) {
        return item;
      }
    }
  }
  return null;
}

function normalizeKind(raw) {
  const text = cleanText(raw);
  if (!text) return 'action';
  return FEATURE_KIND_MAP[text.toLowerCase()] ?? FEATURE_KIND_MAP[text] ?? 'action';
}

function normalizeType(raw) {
  const text = cleanText(raw);
  if (!text) return '正常';
  return SCENARIO_TYPE_MAP[text.toLowerCase()] ?? SCENARIO_TYPE_MAP[text] ?? text;
}

function upsertFeature(map, raw, source, designedFlag) {
  if (!isRecord(raw)) return;
  const id = cleanText(raw.feature_id ?? raw.id);
  const name = cleanText(raw.feature_name ?? raw.name ?? raw.title) || id;
  if (!id && !name) return;
  const key = id || `name:${name.toLowerCase()}`;
  const existing = map.get(key);
  const controls = toStringList(raw.controls);
  const options = toStringList(raw.options);
  const constraints = Array.isArray(raw.constraints) ? raw.constraints : [];
  const boundaries = Array.isArray(raw.boundaries) ? raw.boundaries : [];
  const eqClasses = Array.isArray(raw.equivalence_classes) ? raw.equivalence_classes : [];
  const rules = cleanText(raw.rules);
  const page = cleanText(raw.page ?? raw.route ?? raw.url);
  const mod = cleanText(raw.module) || '未分组';
  const kind = raw.kind ? normalizeKind(raw.kind) : (existing?.kind ?? 'action');

  if (!existing) {
    map.set(key, {
      feature_id: id || key,
      name,
      module: mod,
      kind,
      page,
      source: cleanText(raw.source) || source,
      sources: [cleanText(raw.source) || source],
      discovered: true,
      designed: designedFlag,
      rules,
      controls,
      options,
      constraints,
      boundaries,
      equivalence_classes: eqClasses,
      constraints_unknown: Boolean(raw.constraints_unknown) || UNKNOWN_RULE_PATTERN.test(rules),
      out_of_scope: Boolean(raw.out_of_scope),
      out_of_scope_reason: cleanText(raw.out_of_scope_reason ?? raw.reason),
    });
    return;
  }

  const nextSource = cleanText(raw.source) || source;
  if (!existing.sources.includes(nextSource)) existing.sources.push(nextSource);
  if (designedFlag) existing.designed = true;
  if (!existing.page && page) existing.page = page;
  if (existing.module === '未分组' && mod !== '未分组') existing.module = mod;
  if (!existing.rules && rules) existing.rules = rules;
  if (raw.kind) existing.kind = kind;
  if (controls.length) existing.controls = [...new Set([...existing.controls, ...controls])];
  if (options.length) existing.options = [...new Set([...existing.options, ...options])];
  if (constraints.length) existing.constraints = [...existing.constraints, ...constraints];
  if (boundaries.length) existing.boundaries = [...existing.boundaries, ...boundaries];
  if (eqClasses.length) existing.equivalence_classes = [...existing.equivalence_classes, ...eqClasses];
  if (raw.constraints_unknown || UNKNOWN_RULE_PATTERN.test(rules)) existing.constraints_unknown = true;
  if (raw.out_of_scope) {
    existing.out_of_scope = true;
    if (!existing.out_of_scope_reason) {
      existing.out_of_scope_reason = cleanText(raw.out_of_scope_reason ?? raw.reason);
    }
  }
}

export function deriveFeatureObligations({ inventory = null, scope = null, design = null, outOfScope = [] } = {}) {
  const map = new Map();
  const invFeatures = Array.isArray(inventory)
    ? inventory
    : (Array.isArray(inventory?.features) ? inventory.features : []);
  for (const feat of invFeatures) {
    upsertFeature(map, feat, 'inventory', false);
  }

  const scopeItems = Array.isArray(scope) ? scope : (Array.isArray(scope?.items) ? scope.items : []);
  for (const item of scopeItems) {
    if (!isRecord(item)) continue;
    if (item.feature_id || item.feature_name) {
      upsertFeature(map, {
        feature_id: item.feature_id,
        name: item.feature_name || item.title,
        module: item.module,
        page: item.page,
        source: item.source || 'scope',
        out_of_scope: item.out_of_scope,
        out_of_scope_reason: item.out_of_scope_reason,
      }, 'scope', false);
    }
  }

  const designFeatures = Array.isArray(design?.features) ? design.features : [];
  for (const feat of designFeatures) {
    const hasScenarios = Array.isArray(feat?.scenarios) && feat.scenarios.length > 0;
    upsertFeature(map, feat, 'design', hasScenarios);
  }

  const results = [];
  for (const feat of map.values()) {
    const oosMatch = findOutOfScopeMatch(outOfScope, [feat.feature_id, feat.name, feat.page]);
    const excluded = feat.out_of_scope || Boolean(oosMatch);
    const reason = feat.out_of_scope_reason || oosMatch?.reason || '';
    results.push({
      ...feat,
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
    });
  }
  return results;
}

function matchesScenarioType(scenarios, wanted) {
  if (wanted === '失败' || wanted === '异常' || wanted === '无效') {
    return scenarios.find((sc) => sc.scenario_type === '失败' || sc.scenario_type === '异常' || sc.scenario_type === '无效') || null;
  }
  if (wanted === '正常' || wanted === '成功') {
    return scenarios.find((sc) => sc.scenario_type === '正常' || sc.scenario_type === '成功') || null;
  }
  return scenarios.find((sc) => sc.scenario_type === wanted) || null;
}

function requiredSlotsForFeature(feature) {
  const kind = feature.kind;
  if (kind === 'input') {
    const slots = [
      { key: `${feature.feature_id}:正常`, type: '正常', method: 'EP', label: '正常输入' },
      { key: `${feature.feature_id}:无效`, type: '无效', method: 'EP', label: '无效输入' },
    ];
    if (feature.rules || feature.constraints.length > 0 || feature.boundaries.length > 0) {
      slots.push({ key: `${feature.feature_id}:边界`, type: '边界', method: 'BVA', label: '边界值校验' });
    }
    return slots;
  }
  if (kind === 'enum') {
    if (!feature.options.length) {
      return [{ key: `${feature.feature_id}:选项`, type: '选项', method: 'EP', label: '枚举选项' }];
    }
    return feature.options.map((opt) => ({
      key: `${feature.feature_id}:选项:${opt}`,
      type: '选项',
      option: opt,
      method: 'EP',
      label: `选项:${opt}`,
    }));
  }
  if (kind === 'toggle') {
    if (feature.options.length >= 2) {
      return feature.options.map((opt) => ({
        key: `${feature.feature_id}:选项:${opt}`,
        type: '选项',
        option: opt,
        method: 'state',
        label: `模式:${opt}`,
      }));
    }
    return [
      { key: `${feature.feature_id}:开启`, type: '开启', method: 'state', label: '开启状态' },
      { key: `${feature.feature_id}:关闭`, type: '关闭', method: 'state', label: '关闭状态' },
    ];
  }
  const byKind = {
    action: ['成功', '失败'],
    flow: ['正常', '异常'],
    display: ['正常'],
    api: ['正常', '异常'],
    permission: ['正常', '无权限'],
  };
  const wantedTypes = byKind[kind] || ['正常'];
  return wantedTypes.map((type) => ({
    key: `${feature.feature_id}:${type}`,
    type,
    method: kind === 'permission' ? 'permission' : (kind === 'flow' ? 'flow' : 'functional'),
    label: type,
  }));
}

function findMatchingDeclaredScenario(slot, declaredScenarios) {
  if (slot.option) {
    const target = slot.option.toLowerCase();
    return declaredScenarios.find((sc) => (
      (sc.option && sc.option.toLowerCase() === target)
      || sc.name.toLowerCase().includes(target)
    )) || null;
  }
  const direct = matchesScenarioType(declaredScenarios, slot.type);
  if (direct) return direct;
  if (slot.type === '开启' && declaredScenarios.length >= 2) {
    return declaredScenarios.find((sc) => TOGGLE_ON_NAME.test(sc.name)) || null;
  }
  if (slot.type === '关闭' && declaredScenarios.length >= 2) {
    return declaredScenarios.find((sc) => TOGGLE_OFF_NAME.test(sc.name)) || null;
  }
  return null;
}

function collectDeclaredScenariosByFeature(design) {
  const byFeature = new Map();
  const designFeatures = Array.isArray(design?.features) ? design.features : [];
  for (const feat of designFeatures) {
    const fid = cleanText(feat?.id ?? feat?.feature_id);
    if (!fid) continue;
    const list = [];
    for (const sc of Array.isArray(feat.scenarios) ? feat.scenarios : []) {
      const sid = cleanText(sc?.id ?? sc?.scenario_id);
      if (!sid) continue;
      list.push({
        scenario_id: sid,
        feature_id: fid,
        feature_name: cleanText(feat.name),
        scenario_type: normalizeType(sc.type ?? sc.kind),
        name: cleanText(sc.name ?? sc.title) || sid,
        option: cleanText(sc.option),
        method: cleanText(sc.method),
        input: cleanText(sc.input),
        expected: cleanText(sc.expected),
        source: cleanText(sc.source) || 'design',
        boundary_ids: toStringList(sc.boundary_ids),
        equivalence_ids: toStringList(sc.equivalence_ids),
        requirement_ids: toStringList(sc.requirement_ids),
      });
    }
    byFeature.set(fid, list);
  }
  return byFeature;
}

export function deriveScenarioObligations({ features = [], design = null, outOfScope = [] } = {}) {
  const declaredByFeature = collectDeclaredScenariosByFeature(design);
  const obligations = [];
  const emittedScenarioIds = new Set();

  for (const feat of features) {
    const declared = declaredByFeature.get(feat.feature_id) || [];
    const slots = requiredSlotsForFeature(feat);
    const matchedIds = new Set();

    for (const slot of slots) {
      const matched = findMatchingDeclaredScenario(slot, declared);
      const oosMatch = findOutOfScopeMatch(outOfScope, [
        slot.key,
        `${slot.key}(缺失)`,
        matched?.scenario_id,
        matched?.name,
        feat.feature_id,
      ]);
      const excluded = feat.out_of_scope || Boolean(oosMatch);
      const reason = feat.out_of_scope_reason || oosMatch?.reason || '';

      if (matched) {
        matchedIds.add(matched.scenario_id);
        emittedScenarioIds.add(matched.scenario_id);
        obligations.push({
          scenario_id: matched.scenario_id,
          slot_key: slot.key,
          feature_id: feat.feature_id,
          feature_name: feat.name,
          scenario_type: matched.scenario_type,
          name: matched.name,
          method: matched.method || slot.method,
          input: matched.input,
          expected: matched.expected,
          source: matched.source || feat.source,
          mandatory: true,
          designed: true,
          out_of_scope: excluded,
          out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
          has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
        });
      } else {
        obligations.push({
          scenario_id: slot.key,
          slot_key: slot.key,
          feature_id: feat.feature_id,
          feature_name: feat.name,
          scenario_type: slot.type,
          name: `${feat.name}-${slot.label}`,
          method: slot.method,
          input: '',
          expected: '',
          source: feat.source,
          mandatory: true,
          designed: false,
          out_of_scope: excluded,
          out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
          has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
        });
      }
    }

    for (const sc of declared) {
      if (matchedIds.has(sc.scenario_id) || emittedScenarioIds.has(sc.scenario_id)) continue;
      emittedScenarioIds.add(sc.scenario_id);
      const oosMatch = findOutOfScopeMatch(outOfScope, [sc.scenario_id, sc.name, `${feat.feature_id}:${sc.scenario_type}`]);
      const excluded = feat.out_of_scope || Boolean(oosMatch);
      const reason = feat.out_of_scope_reason || oosMatch?.reason || '';
      obligations.push({
        scenario_id: sc.scenario_id,
        slot_key: sc.scenario_id,
        feature_id: feat.feature_id,
        feature_name: feat.name,
        scenario_type: sc.scenario_type,
        name: sc.name,
        method: sc.method || 'functional',
        input: sc.input,
        expected: sc.expected,
        source: sc.source || feat.source,
        mandatory: false,
        designed: true,
        out_of_scope: excluded,
        out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
        has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
      });
    }
  }

  return obligations;
}

function boundariesFromConstraint(feature, constraint, index) {
  if (!isRecord(constraint)) return [];
  const field = cleanText(constraint.field ?? constraint.name) || feature.name;
  const out = [];
  const addPoint = (suffix, label, value) => {
    out.push({
      id: `${feature.feature_id}:B:${index + 1}:${suffix}`,
      feature_id: feature.feature_id,
      scenario_id: null,
      field,
      label: `${field} ${label}`,
      value: value !== undefined ? String(value) : '',
      rule: cleanText(constraint.rule) || feature.rules,
      source: cleanText(constraint.source) || feature.source,
    });
  };
  if (constraint.min !== undefined && constraint.min !== null) {
    addPoint('min', `最小值(${constraint.min})`, constraint.min);
    if (typeof constraint.min === 'number') {
      addPoint('below_min', `小于最小值(${constraint.min - 1})`, constraint.min - 1);
    }
  }
  if (constraint.max !== undefined && constraint.max !== null) {
    addPoint('max', `最大值(${constraint.max})`, constraint.max);
    if (typeof constraint.max === 'number') {
      addPoint('above_max', `大于最大值(${constraint.max + 1})`, constraint.max + 1);
    }
  }
  if (constraint.min_length !== undefined && constraint.min_length !== null) {
    addPoint('min_len', `最小长度(${constraint.min_length})`, constraint.min_length);
  }
  if (constraint.max_length !== undefined && constraint.max_length !== null) {
    addPoint('max_len', `最大长度(${constraint.max_length})`, constraint.max_length);
  }
  if (out.length === 0 && cleanText(constraint.rule)) {
    addPoint('rule', cleanText(constraint.rule), '');
  }
  return out;
}

export function deriveBoundaryObligations({ features = [], scenarios = [], design = null, inventory = null, outOfScope = [] } = {}) {
  const map = new Map();
  const addBoundary = (item, feat) => {
    if (!item.id || map.has(item.id)) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [item.id, item.label, item.feature_id, item.scenario_id]);
    const excluded = Boolean(feat?.out_of_scope) || Boolean(item.out_of_scope) || Boolean(oosMatch);
    const reason = feat?.out_of_scope_reason || item.out_of_scope_reason || oosMatch?.reason || '';
    map.set(item.id, {
      id: item.id,
      feature_id: item.feature_id || '',
      scenario_id: item.scenario_id || null,
      field: item.field || feat?.name || '',
      label: item.label || item.id,
      value: item.value || '',
      rule: item.rule || feat?.rules || '',
      source: item.source || feat?.source || 'design',
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
    });
  };

  const featureById = new Map(features.map((f) => [f.feature_id, f]));
  const explicitLists = [
    ...(Array.isArray(inventory?.boundaries) ? inventory.boundaries : []),
    ...(Array.isArray(design?.boundaries) ? design.boundaries : []),
  ];
  for (let i = 0; i < explicitLists.length; i += 1) {
    const raw = explicitLists[i];
    if (!isRecord(raw)) continue;
    const fid = cleanText(raw.feature_id);
    const id = cleanText(raw.id) || `B-${i + 1}`;
    addBoundary({ ...raw, id, feature_id: fid }, featureById.get(fid));
  }

  for (const feat of features) {
    let addedForFeature = false;
    for (let i = 0; i < feat.boundaries.length; i += 1) {
      const b = feat.boundaries[i];
      const item = typeof b === 'string'
        ? { id: `${feat.feature_id}:B:${i + 1}`, feature_id: feat.feature_id, label: b, source: feat.source }
        : { ...b, id: cleanText(b?.id) || `${feat.feature_id}:B:${i + 1}`, feature_id: feat.feature_id };
      addBoundary(item, feat);
      addedForFeature = true;
    }
    for (let i = 0; i < feat.constraints.length; i += 1) {
      for (const b of boundariesFromConstraint(feat, feat.constraints[i], i)) {
        addBoundary(b, feat);
        addedForFeature = true;
      }
    }
    if (!addedForFeature && feat.kind === 'input' && feat.rules && !feat.constraints_unknown) {
      const boundarySc = scenarios.find((sc) => sc.feature_id === feat.feature_id && sc.scenario_type === '边界');
      addBoundary({
        id: boundarySc ? `B:${boundarySc.scenario_id}` : `${feat.feature_id}:边界`,
        feature_id: feat.feature_id,
        scenario_id: boundarySc?.scenario_id || null,
        field: feat.name,
        label: `${feat.name} 边界规则(${feat.rules})`,
        rule: feat.rules,
        source: feat.source,
      }, feat);
    }
  }

  const allScenarios = [...scenarios, ...(Array.isArray(design?.scenarios) ? design.scenarios : [])];
  for (const sc of allScenarios) {
    if (sc.scenario_type !== '边界' && !['BVA', 'BOUNDARY'].includes(String(sc.method || '').toUpperCase())) continue;
    const hasExisting = [...map.values()].some((b) => b.scenario_id === sc.scenario_id);
    if (!hasExisting) {
      addBoundary({
        id: `B:${sc.scenario_id}`,
        feature_id: sc.feature_id,
        scenario_id: sc.scenario_id,
        field: sc.feature_name,
        label: sc.name,
        source: sc.source,
      }, featureById.get(sc.feature_id));
    }
  }

  return [...map.values()];
}

export function deriveEquivalenceObligations({ features = [], scenarios = [], design = null, inventory = null, outOfScope = [] } = {}) {
  const map = new Map();
  const featureById = new Map(features.map((f) => [f.feature_id, f]));

  const addEq = (item, feat) => {
    if (!item.id || map.has(item.id)) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [item.id, item.label, item.feature_id, item.scenario_id]);
    const excluded = Boolean(feat?.out_of_scope) || Boolean(item.out_of_scope) || Boolean(oosMatch);
    const reason = feat?.out_of_scope_reason || item.out_of_scope_reason || oosMatch?.reason || '';
    map.set(item.id, {
      id: item.id,
      feature_id: item.feature_id || '',
      scenario_id: item.scenario_id || null,
      partition_type: item.partition_type || 'valid',
      label: item.label || item.id,
      source: item.source || feat?.source || 'design',
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
    });
  };

  const explicitLists = [
    ...(Array.isArray(inventory?.equivalence_classes) ? inventory.equivalence_classes : []),
    ...(Array.isArray(design?.equivalence_classes) ? design.equivalence_classes : []),
  ];
  for (let i = 0; i < explicitLists.length; i += 1) {
    const raw = explicitLists[i];
    if (!isRecord(raw)) continue;
    const fid = cleanText(raw.feature_id);
    addEq({ ...raw, id: cleanText(raw.id) || `EQ-${i + 1}`, feature_id: fid }, featureById.get(fid));
  }

  for (const feat of features) {
    if (feat.equivalence_classes.length > 0) {
      for (let i = 0; i < feat.equivalence_classes.length; i += 1) {
        const eq = feat.equivalence_classes[i];
        const item = typeof eq === 'string'
          ? { id: `${feat.feature_id}:EQ:${i + 1}`, feature_id: feat.feature_id, label: eq }
          : { ...eq, id: cleanText(eq?.id) || `${feat.feature_id}:EQ:${i + 1}`, feature_id: feat.feature_id };
        addEq(item, feat);
      }
      continue;
    }
    const featScenarios = scenarios.filter((sc) => sc.feature_id === feat.feature_id);
    if (feat.kind === 'input') {
      const validSc = matchesScenarioType(featScenarios, '正常');
      const invalidSc = matchesScenarioType(featScenarios, '无效');
      addEq({
        id: `${feat.feature_id}:EQ:valid`,
        feature_id: feat.feature_id,
        scenario_id: validSc?.scenario_id || null,
        partition_type: 'valid',
        label: `${feat.name} 有效等价类`,
      }, feat);
      addEq({
        id: `${feat.feature_id}:EQ:invalid`,
        feature_id: feat.feature_id,
        scenario_id: invalidSc?.scenario_id || null,
        partition_type: 'invalid',
        label: `${feat.name} 无效等价类`,
      }, feat);
    } else if (feat.kind === 'enum' && feat.options.length > 0) {
      for (const opt of feat.options) {
        const matched = featScenarios.find((sc) => sc.name.toLowerCase().includes(opt.toLowerCase()));
        addEq({
          id: `${feat.feature_id}:EQ:opt:${opt}`,
          feature_id: feat.feature_id,
          scenario_id: matched?.scenario_id || null,
          partition_type: 'option',
          label: `${feat.name} 选项(${opt})`,
        }, feat);
      }
    }
  }

  return [...map.values()];
}

export function deriveRequirementObligations({ requirements = null, scope = null, design = null, outOfScope = [] } = {}) {
  const map = new Map();
  const addReq = (raw, defaultSource) => {
    const rec = typeof raw === 'string' ? { id: raw, title: raw } : raw;
    if (!isRecord(rec)) return;
    const id = cleanText(rec.id ?? rec.requirement_id);
    const title = cleanText(rec.title ?? rec.name) || id;
    if (!id) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [id, title]);
    const excluded = Boolean(rec.out_of_scope) || Boolean(oosMatch);
    const reason = cleanText(rec.out_of_scope_reason ?? rec.reason) || oosMatch?.reason || '';
    const existing = map.get(id);
    if (!existing) {
      map.set(id, {
        id,
        title,
        module: cleanText(rec.module) || '未分组',
        feature_ids: toStringList(rec.feature_ids ?? (rec.feature_id ? [rec.feature_id] : [])),
        scenario_ids: toStringList(rec.scenario_ids ?? (rec.scenario_id ? [rec.scenario_id] : [])),
        case_ids: toStringList(rec.case_ids ?? (rec.case_id ? [rec.case_id] : [])),
        source: cleanText(rec.source) || defaultSource,
        out_of_scope: excluded,
        out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
        has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason) : true,
      });
      return;
    }
    const nextFids = toStringList(rec.feature_ids ?? (rec.feature_id ? [rec.feature_id] : []));
    const nextSids = toStringList(rec.scenario_ids ?? (rec.scenario_id ? [rec.scenario_id] : []));
    if (nextFids.length) existing.feature_ids = [...new Set([...existing.feature_ids, ...nextFids])];
    if (nextSids.length) existing.scenario_ids = [...new Set([...existing.scenario_ids, ...nextSids])];
  };

  for (const r of Array.isArray(requirements) ? requirements : []) addReq(r, 'requirement');
  for (const r of Array.isArray(design?.requirements) ? design.requirements : []) addReq(r, 'design');

  const scopeItems = Array.isArray(scope) ? scope : (Array.isArray(scope?.items) ? scope.items : []);
  for (const item of scopeItems) {
    if (!isRecord(item) || !item.requirement_id) continue;
    addReq({
      id: item.requirement_id,
      title: item.title,
      module: item.module,
      feature_id: item.feature_id,
      scenario_id: item.scenario_id,
      source: item.source || 'scope',
      out_of_scope: item.out_of_scope,
      out_of_scope_reason: item.out_of_scope_reason,
    }, 'scope');
  }

  return [...map.values()];
}

export function deriveUnknownConstraints({ inventory = null, design = null, features = [] } = {}) {
  const items = [];
  const seen = new Set();
  const pushItem = (entry) => {
    const key = `${entry.feature_id || ''}:${entry.label}`.toLowerCase();
    if (!entry.label || seen.has(key)) return;
    seen.add(key);
    items.push(entry);
  };

  const rawLists = [
    ...(Array.isArray(inventory?.unknown_constraints) ? inventory.unknown_constraints : []),
    ...(Array.isArray(inventory?.unknown_scope) ? inventory.unknown_scope : []),
    ...(Array.isArray(design?.unknown_constraints) ? design.unknown_constraints : []),
  ];
  for (const raw of rawLists) {
    if (typeof raw === 'string') {
      pushItem({ feature_id: '', label: cleanText(raw), reason: '约束规则未明确', source: 'inventory' });
    } else if (isRecord(raw)) {
      pushItem({
        feature_id: cleanText(raw.feature_id),
        label: cleanText(raw.label ?? raw.name ?? raw.field ?? raw.target),
        reason: cleanText(raw.reason) || '约束规则未明确',
        source: cleanText(raw.source) || 'inventory',
      });
    }
  }
  for (const feat of features) {
    if (feat.constraints_unknown && !feat.out_of_scope) {
      pushItem({
        feature_id: feat.feature_id,
        label: `${feat.feature_id}(${feat.name})`,
        reason: feat.rules ? `规则待确认：${feat.rules}` : '输入/业务约束规则未知',
        source: feat.source,
      });
    }
  }
  return items;
}

export function deriveObligations({
  inventory = null,
  scope = null,
  design = null,
  requirements = null,
  outOfScope = null,
} = {}) {
  const normalizedOutOfScope = normalizeOutOfScopeList(
    outOfScope,
    design?.out_of_scope,
    inventory?.out_of_scope,
  );
  const features = deriveFeatureObligations({ inventory, scope, design, outOfScope: normalizedOutOfScope });
  const scenarios = deriveScenarioObligations({ features, design, outOfScope: normalizedOutOfScope });
  const boundaries = deriveBoundaryObligations({ features, scenarios, design, inventory, outOfScope: normalizedOutOfScope });
  const equivalence_classes = deriveEquivalenceObligations({ features, scenarios, design, inventory, outOfScope: normalizedOutOfScope });
  const reqObligations = deriveRequirementObligations({ requirements, scope, design, outOfScope: normalizedOutOfScope });
  const unknown_constraints = deriveUnknownConstraints({ inventory, design, features });

  return {
    features,
    scenarios,
    boundaries,
    equivalence_classes,
    requirements: reqObligations,
    unknown_constraints,
    out_of_scope: normalizedOutOfScope,
  };
}
