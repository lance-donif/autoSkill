// Deterministic IPO (In-Parameter-Order) all-pairs (2-way) combinatorial generator.
// Guarantees 100% legal 2-way pair coverage (verified via verifyAllPairsCovered),
// preserves mandatory criticalRules combinations, and is invariant to parameter field ordering.

import { cleanText, isRecord, normalizeFeatureId, unwrapConstraintValue } from './boundary.mjs';

const DEFAULT_MAX_ROWS = 10000;
const WILD = Symbol('WILD');

function pairKey(i, vi, j, vj) {
  return `${i}=${vi}|${j}=${vj}`;
}

function extractRawOptionValues(rawValues) {
  const unwrapped = unwrapConstraintValue(rawValues);
  if (!Array.isArray(unwrapped)) return [];
  const seen = new Set();
  const values = [];
  for (const item of unwrapped) {
    const val = isRecord(item) ? (item.value ?? item.label) : item;
    if (val === undefined || val === null) continue;
    const key = typeof val === 'object' ? JSON.stringify(val) : `${typeof val}:${String(val)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(val);
  }
  return values;
}

export function normalizePairwiseParameters(rawParams) {
  if (!Array.isArray(rawParams)) return [];
  const byName = new Map();
  for (const param of rawParams) {
    if (!isRecord(param)) continue;
    const name = cleanText(param.name || param.field || param.id);
    const values = extractRawOptionValues(param.values ?? param.options);
    if (!name || values.length === 0) continue;
    byName.set(name, { name, values });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function matchesRuleObject(combo, matcher) {
  if (typeof matcher === 'function') return Boolean(matcher(combo));
  if (!isRecord(matcher)) return false;
  for (const [key, expected] of Object.entries(matcher)) {
    if (!Object.hasOwn(combo, key)) return false;
    if (Array.isArray(expected)) {
      if (!expected.includes(combo[key])) return false;
    } else if (combo[key] !== expected) {
      return false;
    }
  }
  return true;
}

function isExcludedCombination(combo, excludeRules) {
  if (!Array.isArray(excludeRules) || excludeRules.length === 0) return false;
  return excludeRules.some((matcher) => matchesRuleObject(combo, matcher));
}

function findFeasibleExtension(partialCombo, params, excludeRules) {
  if (!Array.isArray(excludeRules) || excludeRules.length === 0) {
    const filled = { ...partialCombo };
    for (const p of params) {
      if (!Object.hasOwn(filled, p.name)) filled[p.name] = p.values[0];
    }
    return filled;
  }

  const remaining = params.filter((p) => !Object.hasOwn(partialCombo, p.name));
  const search = (idx, acc) => {
    if (idx >= remaining.length) {
      return isExcludedCombination(acc, excludeRules) ? null : acc;
    }
    const param = remaining[idx];
    for (const val of param.values) {
      const candidate = search(idx + 1, { ...acc, [param.name]: val });
      if (candidate) return candidate;
    }
    return null;
  };
  return search(0, { ...partialCombo });
}

function buildUncoveredPairsForParam(params, colIndex) {
  const uncovered = new Set();
  for (let i = 0; i < colIndex; i += 1) {
    for (let vi = 0; vi < params[i].values.length; vi += 1) {
      for (let vk = 0; vk < params[colIndex].values.length; vk += 1) {
        uncovered.add(pairKey(i, vi, colIndex, vk));
      }
    }
  }
  return uncovered;
}

function countGain(row, colIndex, valIndex, uncovered) {
  let gain = 0;
  for (let i = 0; i < colIndex; i += 1) {
    if (row[i] !== WILD && uncovered.has(pairKey(i, row[i], colIndex, valIndex))) {
      gain += 1;
    }
  }
  return gain;
}

function markCovered(row, colIndex, uncovered) {
  const vk = row[colIndex];
  if (vk === WILD) return;
  for (let i = 0; i < colIndex; i += 1) {
    if (row[i] !== WILD) {
      uncovered.delete(pairKey(i, row[i], colIndex, vk));
    }
  }
}

function horizontalExtend(rows, params, colIndex, uncovered) {
  const valueCount = params[colIndex].values.length;
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx];
    let bestVal = rIdx % valueCount;
    let bestGain = -1;
    for (let vk = 0; vk < valueCount; vk += 1) {
      const gain = countGain(row, colIndex, vk, uncovered);
      if (gain > bestGain) {
        bestGain = gain;
        bestVal = vk;
      }
    }
    row.push(bestVal);
    markCovered(row, colIndex, uncovered);
  }
}

function tryPlaceInWildcardRow(rows, i, vi, colIndex, vk, uncovered) {
  for (const row of rows) {
    if ((row[i] === WILD || row[i] === vi) && (row[colIndex] === WILD || row[colIndex] === vk)) {
      row[i] = vi;
      row[colIndex] = vk;
      markCovered(row, colIndex, uncovered);
      return true;
    }
  }
  return false;
}

function verticalExtend(rows, colIndex, uncovered, maxRows) {
  const snapshot = [...uncovered];
  for (const key of snapshot) {
    if (!uncovered.has(key)) continue;
    const [left, right] = key.split('|');
    const i = Number(left.split('=')[0]);
    const vi = Number(left.split('=')[1]);
    const vk = Number(right.split('=')[1]);

    if (tryPlaceInWildcardRow(rows, i, vi, colIndex, vk, uncovered)) continue;
    if (rows.length >= maxRows) break;

    const newRow = Array.from({ length: colIndex + 1 }, () => WILD);
    newRow[i] = vi;
    newRow[colIndex] = vk;
    rows.push(newRow);
    markCovered(newRow, colIndex, uncovered);
  }
}

function fillWildcards(rows, params) {
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx];
    for (let col = 0; col < params.length; col += 1) {
      if (row[col] === WILD) {
        row[col] = rIdx % params[col].values.length;
      }
    }
  }
}

function rowToComboObject(row, params) {
  const obj = {};
  for (let col = 0; col < params.length; col += 1) {
    obj[params[col].name] = params[col].values[row[col]];
  }
  return obj;
}

function canonicalComboKey(combo, params) {
  return params.map((p) => `${p.name}=${String(combo[p.name])}`).join('&');
}

function unwrapCriticalRuleMatch(rawRule) {
  for (const key of ['when', 'combination', 'input', 'match']) {
    if (isRecord(rawRule[key])) return { hasWrapper: true, rawMatch: rawRule[key] };
  }
  return { hasWrapper: false, rawMatch: rawRule };
}

function buildRuleMetadata(rawRule, hasWrapper, index) {
  if (!hasWrapper) {
    return { id: `CRITICAL_${index + 1}`, title: '', expected: '', expect_outcome: 'accept', priority: 'P0' };
  }
  return {
    id: cleanText(rawRule.id) || `CRITICAL_${index + 1}`,
    title: cleanText(rawRule.title || rawRule.name),
    expected: cleanText(rawRule.expected || rawRule.action),
    expect_outcome: rawRule.expect_outcome === 'reject' ? 'reject' : 'accept',
    priority: cleanText(rawRule.priority) || 'P0',
  };
}

function parseCriticalRule(rawRule, index, params) {
  if (!isRecord(rawRule)) return null;
  const { hasWrapper, rawMatch } = unwrapCriticalRuleMatch(rawRule);
  const match = {};
  for (const p of params) {
    if (Object.hasOwn(rawMatch, p.name)) match[p.name] = rawMatch[p.name];
  }
  if (Object.keys(match).length === 0) return null;
  return { ...buildRuleMetadata(rawRule, hasWrapper, index), match };
}

function extractCriticalRules(options, spec, params) {
  const rawList = [
    ...(Array.isArray(spec?.criticalRules) ? spec.criticalRules : []),
    ...(Array.isArray(spec?.critical_rules) ? spec.critical_rules : []),
    ...(Array.isArray(spec?.mustInclude) ? spec.mustInclude : []),
    ...(Array.isArray(options?.criticalRules) ? options.criticalRules : []),
    ...(Array.isArray(options?.critical_rules) ? options.critical_rules : []),
    ...(Array.isArray(options?.mustInclude) ? options.mustInclude : []),
  ];
  const parsed = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const rule = parseCriticalRule(rawList[i], i, params);
    if (rule) parsed.push(rule);
  }
  return parsed;
}

function comboMatchesPartial(combo, partial) {
  for (const [k, v] of Object.entries(partial)) {
    if (combo[k] !== v) return false;
  }
  return true;
}

function applyCriticalRules(combinations, criticalRules, params, excludeRules) {
  const ruleByKey = new Map();
  for (const rule of criticalRules) {
    const existing = combinations.find((c) => comboMatchesPartial(c, rule.match));
    if (existing) {
      const key = canonicalComboKey(existing, params);
      if (!ruleByKey.has(key)) {
        ruleByKey.set(key, rule);
        continue;
      }
    }
    const built = findFeasibleExtension(rule.match, params, excludeRules);
    if (built) {
      const key = canonicalComboKey(built, params);
      if (!combinations.some((c) => canonicalComboKey(c, params) === key)) {
        combinations.push(built);
      }
      ruleByKey.set(key, rule);
    }
  }
  return ruleByKey;
}

function inspectColumnPairCoverage(pi, pj, params, combinations, excludeRules) {
  let legalCount = 0;
  const missing = [];
  for (const vi of pi.values) {
    for (const vj of pj.values) {
      const feasible = findFeasibleExtension({ [pi.name]: vi, [pj.name]: vj }, params, excludeRules);
      if (!feasible) continue;
      legalCount += 1;
      const covered = combinations.some((row) => isRecord(row) && row[pi.name] === vi && row[pj.name] === vj);
      if (!covered) {
        missing.push({
          key: `${pi.name}=${String(vi)}|${pj.name}=${String(vj)}`,
          left: { param: pi.name, value: vi },
          right: { param: pj.name, value: vj },
          repair_sample: feasible,
        });
      }
    }
  }
  return { legalCount, missing };
}

export function verifyAllPairsCovered(rawParams, combinations = [], options = {}) {
  const params = normalizePairwiseParameters(rawParams);
  if (params.length < 2) {
    return { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] };
  }

  const excludeRules = Array.isArray(options.exclude) ? options.exclude : (Array.isArray(options.impossible) ? options.impossible : []);
  const missingPairs = [];
  let totalLegalPairs = 0;

  for (let i = 0; i < params.length; i += 1) {
    for (let j = i + 1; j < params.length; j += 1) {
      const pairStat = inspectColumnPairCoverage(params[i], params[j], params, combinations, excludeRules);
      totalLegalPairs += pairStat.legalCount;
      missingPairs.push(...pairStat.missing);
    }
  }

  const coveredCount = totalLegalPairs - missingPairs.length;
  const isOk = missingPairs.length === 0;
  return {
    ok: isOk,
    valid: isOk,
    covered_pairs: coveredCount,
    total_pairs: totalLegalPairs,
    coverage_rate: totalLegalPairs === 0 ? 1 : coveredCount / totalLegalPairs,
    missing_pairs: missingPairs.map(({ key, left, right }) => ({ key, left, right })),
    _repair_samples: missingPairs.map((m) => m.repair_sample),
  };
}

function repairMissingPairs(combinations, params, excludeRules, maxRows) {
  let check = verifyAllPairsCovered(params, combinations, { exclude: excludeRules });
  while (!check.ok && combinations.length < maxRows && check._repair_samples.length > 0) {
    combinations.push(check._repair_samples[0]);
    check = verifyAllPairsCovered(params, combinations, { exclude: excludeRules });
  }
  const { _repair_samples, ...publicVerification } = check;
  return publicVerification;
}

function deduplicateAndSortCombinations(combinations, params) {
  const map = new Map();
  for (const combo of combinations) {
    const canonical = {};
    for (const p of params) {
      canonical[p.name] = combo[p.name];
    }
    const key = canonicalComboKey(canonical, params);
    if (!map.has(key)) map.set(key, canonical);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, combo]) => combo);
}

export function generatePairwiseCombinations(rawParams, options = {}) {
  const safeOpts = isRecord(options) ? options : {};
  const params = normalizePairwiseParameters(rawParams);
  if (params.length === 0) {
    const emptyCheck = { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] };
    return { combinations: [], covered_pairs: 0, total_pairs: 0, verification: emptyCheck, critical_rule_map: new Map() };
  }
  if (params.length === 1) {
    const combinations = params[0].values.map((val) => ({ [params[0].name]: val }));
    const singleCheck = { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] };
    return { combinations, covered_pairs: 0, total_pairs: 0, verification: singleCheck, critical_rule_map: new Map() };
  }

  const maxRows = Number(safeOpts.maxRows ?? DEFAULT_MAX_ROWS);
  const excludeRules = Array.isArray(safeOpts.exclude) ? safeOpts.exclude : (Array.isArray(safeOpts.impossible) ? safeOpts.impossible : []);
  const rows = [];

  for (let v0 = 0; v0 < params[0].values.length; v0 += 1) {
    for (let v1 = 0; v1 < params[1].values.length; v1 += 1) {
      if (rows.length >= maxRows) break;
      rows.push([v0, v1]);
    }
  }

  for (let col = 2; col < params.length; col += 1) {
    const uncovered = buildUncoveredPairsForParam(params, col);
    horizontalExtend(rows, params, col, uncovered);
    verticalExtend(rows, col, uncovered, maxRows);
  }

  fillWildcards(rows, params);

  let combinations = rows
    .map((row) => rowToComboObject(row, params))
    .filter((combo) => !isExcludedCombination(combo, excludeRules));

  const criticalRules = extractCriticalRules(safeOpts, safeOpts.spec, params);
  const criticalRuleMap = applyCriticalRules(combinations, criticalRules, params, excludeRules);
  repairMissingPairs(combinations, params, excludeRules, maxRows);
  combinations = deduplicateAndSortCombinations(combinations, params);
  const verification = repairMissingPairs(combinations, params, excludeRules, maxRows);

  return {
    combinations,
    covered_pairs: verification.covered_pairs,
    total_pairs: verification.total_pairs,
    verification,
    critical_rule_map: criticalRuleMap,
  };
}

export function generatePairwiseScenarios(spec = {}, options = {}) {
  if (!isRecord(spec)) {
    return { scenarios: [], combinations: [], covered_pairs: 0, total_pairs: 0, verification: { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] } };
  }

  const safeOpts = isRecord(options) ? options : {};
  const featureId = normalizeFeatureId(spec);
  const source = cleanText(spec.constraint_source) || 'inventory';
  const rawParams = spec.parameters ?? spec.filters ?? [];
  const params = normalizePairwiseParameters(rawParams);
  const mergedOptions = {
    ...safeOpts,
    exclude: spec.exclude ?? spec.impossible ?? safeOpts.exclude ?? safeOpts.impossible,
    spec,
  };
  const result = generatePairwiseCombinations(params, mergedOptions);

  const scenarios = result.combinations.map((combo, idx) => {
    const partitionKey = canonicalComboKey(combo, params);
    const critRule = result.critical_rule_map.get(partitionKey) || null;
    const ruleSlug = critRule ? `_${critRule.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}` : '';
    return {
      scenario_id: `${featureId}.PAIRWISE.COMBO_${idx + 1}${ruleSlug}`,
      feature_id: featureId,
      method: 'pairwise',
      partition_key: partitionKey,
      title: critRule?.title || `${cleanText(spec.name) || featureId} pairwise combo #${idx + 1}`,
      input: combo,
      expected: critRule?.expected || `Accept valid parameter combination (${partitionKey})`,
      expect_outcome: critRule ? critRule.expect_outcome : 'accept',
      priority: critRule ? critRule.priority : 'P2',
      deterministic: true,
      constraint_source: source,
      ...(critRule ? { meta: { critical_rule: true, rule_id: critRule.id } } : {}),
    };
  });

  return {
    scenarios,
    combinations: result.combinations,
    covered_pairs: result.covered_pairs,
    total_pairs: result.total_pairs,
    verification: result.verification,
  };
}
