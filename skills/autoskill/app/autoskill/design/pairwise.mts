// Deterministic IPO / IPOG-t (strength 2..4) combinatorial generator with early rule pruning.
// Guarantees 100% legal t-way tuple coverage (verified via verifyAllPairsCovered / verifyAllTuplesCovered),
// preserves mandatory criticalRules combinations, and is invariant to parameter field ordering.

import { cleanText, isRecord, normalizeFeatureId, unwrapConstraintValue } from './boundary.mts';
import type { DesignScenario } from './boundary.mts';

const DEFAULT_MAX_ROWS = 10000;
const WILD = Symbol('WILD');

export interface PairwiseParam {
  name: string;
  values: unknown[];
}

export type ComboObject = Record<string, unknown>;
export type RulePredicate = (combo: ComboObject) => unknown;
export type RuleMatcher = RulePredicate | Record<string, unknown>;

type PairwiseCell = number | typeof WILD;
type PairwiseRow = PairwiseCell[];

interface ActiveObjectRule {
  entries: [string, unknown][];
  missingKeys: string[];
}

interface CompiledPartialRules {
  fnRules: RulePredicate[];
  activeObjectRules: ActiveObjectRule[];
}

interface ParamSearchStats {
  param: PairwiseParam;
  origIdx: number;
  ruleCount: number;
  minMissing: number;
}

export interface CriticalRule {
  id: string;
  title: string;
  expected: string;
  expect_outcome: 'accept' | 'reject';
  priority: string;
  match: ComboObject;
}

export interface MissingPairItem {
  key: string;
  left: { param: string; value: unknown };
  right: { param: string; value: unknown };
}

export interface MissingTupleItem {
  key: string;
  tuple: ComboObject;
}

export interface PairwiseVerification {
  ok: boolean;
  valid: boolean;
  covered_pairs: number;
  total_pairs: number;
  coverage_rate: number;
  missing_pairs: MissingPairItem[];
}

export interface TWayVerification {
  ok: boolean;
  valid: boolean;
  strength: number;
  covered_tuples: number;
  total_tuples: number;
  covered_pairs?: number;
  total_pairs?: number;
  coverage_rate: number;
  missing_tuples: MissingTupleItem[];
  missing_pairs?: MissingTupleItem[];
}

export type CombinatorialVerification = PairwiseVerification | TWayVerification;

export interface PairwiseCombinationResult {
  combinations: ComboObject[];
  strength?: number;
  covered_tuples?: number;
  total_tuples?: number;
  covered_pairs: number;
  total_pairs: number;
  verification: CombinatorialVerification;
  critical_rule_map: Map<string, CriticalRule>;
}

export interface PairwiseScenario extends DesignScenario {
  method: 'pairwise';
  input: ComboObject;
  deterministic: boolean;
  constraint_source: string;
  meta?: { critical_rule: true; rule_id: string };
}

export interface PairwiseScenariosResult {
  scenarios: PairwiseScenario[];
  combinations: ComboObject[];
  strength?: number;
  covered_tuples?: number;
  total_tuples?: number;
  covered_pairs: number;
  total_pairs: number;
  verification: CombinatorialVerification;
}

interface InternalMissingTuple {
  key: string;
  tuple: ComboObject;
  cols: number[];
  vals: number[];
  repair_sample: ComboObject;
}

interface InternalPairwiseVerification extends PairwiseVerification {
  _repair_samples: ComboObject[];
}

function pairKey(i: number, vi: number, j: number, vj: number): string {
  return `${i}=${vi}|${j}=${vj}`;
}

function tupleIndexKey(cols: readonly number[], vals: readonly PairwiseCell[]): string {
  let out = '';
  for (let i = 0; i < cols.length; i += 1) {
    if (i > 0) out += '|';
    out += `${cols[i]}=${String(vals[i])}`;
  }
  return out;
}

function optionValueIdentity(val: unknown): string {
  return typeof val === 'object' && val !== null ? JSON.stringify(val) : `${typeof val}:${String(val)}`;
}

function extractRawOptionValues(rawValues: unknown): unknown[] {
  const unwrapped = unwrapConstraintValue(rawValues);
  if (!Array.isArray(unwrapped)) return [];
  const seen = new Set<string>();
  const values: unknown[] = [];
  for (const item of unwrapped) {
    const val = isRecord(item) ? (item.value ?? item.label) : item;
    if (val === undefined || val === null) continue;
    const key = optionValueIdentity(val);
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(val);
  }
  return values;
}

export function normalizePairwiseParameters(rawParams: unknown): PairwiseParam[] {
  if (!Array.isArray(rawParams)) return [];
  const byName = new Map<string, PairwiseParam>();
  for (const param of rawParams) {
    if (!isRecord(param)) continue;
    const name = cleanText(param.name || param.field || param.id);
    const values = extractRawOptionValues(param.values ?? param.options);
    if (!name || values.length === 0) continue;
    byName.set(name, { name, values });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeStrength(rawStrength: unknown): number {
  if (rawStrength === undefined || rawStrength === null) return 2;
  const strength = Number(rawStrength);
  if (!Number.isInteger(strength) || strength < 2 || strength > 4) {
    throw new RangeError(`combinatorial strength must be an integer between 2 and 4 (received ${String(rawStrength)})`);
  }
  return strength;
}

function valueMatchesRuleExpected(actual: unknown, expected: unknown): boolean {
  return Array.isArray(expected) ? expected.includes(actual) : actual === expected;
}

function matchesRuleEntries(combo: ComboObject, entries: readonly [string, unknown][]): boolean {
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const [key, expected] = entry;
    if (!Object.hasOwn(combo, key)) return false;
    if (!valueMatchesRuleExpected(combo[key], expected)) return false;
  }
  return true;
}

function matchesRuleObject(combo: ComboObject, matcher: unknown): boolean {
  if (typeof matcher === 'function') return Boolean((matcher as RulePredicate)(combo));
  if (!isRecord(matcher)) return false;
  return matchesRuleEntries(combo, Object.entries(matcher));
}

function isExcludedCombination(combo: ComboObject, excludeRules: readonly unknown[]): boolean {
  if (!Array.isArray(excludeRules) || excludeRules.length === 0) return false;
  return excludeRules.some((matcher) => matchesRuleObject(combo, matcher));
}

function compileActiveRulesForPartial(
  partialCombo: ComboObject,
  paramSet: ReadonlySet<string>,
  excludeRules: readonly unknown[],
): CompiledPartialRules | null {
  const fnRules: RulePredicate[] = [];
  const activeObjectRules: ActiveObjectRule[] = [];

  for (const matcher of excludeRules) {
    if (typeof matcher === 'function') {
      fnRules.push(matcher as RulePredicate);
      continue;
    }
    if (!isRecord(matcher)) continue;

    const entries = Object.entries(matcher);
    const missingKeys: string[] = [];
    let deadRule = false;

    for (let i = 0; i < entries.length; i += 1) {
      const [key, expected] = entries[i]!;
      if (Object.hasOwn(partialCombo, key)) {
        if (!valueMatchesRuleExpected(partialCombo[key], expected)) {
          deadRule = true;
          break;
        }
      } else if (!paramSet.has(key)) {
        deadRule = true;
        break;
      } else {
        missingKeys.push(key);
      }
    }

    if (deadRule) continue;
    if (missingKeys.length === 0) return null;
    activeObjectRules.push({ entries, missingKeys });
  }

  return { fnRules, activeObjectRules };
}

function orderSearchParameters(
  remaining: readonly PairwiseParam[],
  activeObjectRules: readonly ActiveObjectRule[],
  hasFnRules: boolean,
): { searchParams: PairwiseParam[]; freeParams: PairwiseParam[] } {
  const statsByName = new Map<string, ParamSearchStats>();
  for (let i = 0; i < remaining.length; i += 1) {
    const param = remaining[i]!;
    statsByName.set(param.name, { param, origIdx: i, ruleCount: 0, minMissing: Number.POSITIVE_INFINITY });
  }
  for (const rule of activeObjectRules) {
    const len = rule.missingKeys.length;
    for (const key of rule.missingKeys) {
      const st = statsByName.get(key);
      if (st) {
        st.ruleCount += 1;
        if (len < st.minMissing) st.minMissing = len;
      }
    }
  }
  const allStats = [...statsByName.values()];
  const constrained = hasFnRules ? allStats : allStats.filter((st) => st.ruleCount > 0);
  const freeParams = hasFnRules ? [] : allStats.filter((st) => st.ruleCount === 0).map((st) => st.param);
  constrained.sort((a, b) => (a.minMissing - b.minMissing) || (b.ruleCount - a.ruleCount) || (a.origIdx - b.origIdx));
  return { searchParams: constrained.map((st) => st.param), freeParams };
}

function findFeasibleExtension(
  partialCombo: ComboObject,
  params: readonly PairwiseParam[],
  excludeRules: readonly unknown[],
): ComboObject | null {
  if (!Array.isArray(excludeRules) || excludeRules.length === 0) {
    const filled: ComboObject = { ...partialCombo };
    for (const p of params) {
      if (!Object.hasOwn(filled, p.name)) filled[p.name] = p.values[0];
    }
    return filled;
  }

  const paramSet = new Set(params.map((p) => p.name));
  const compiled = compileActiveRulesForPartial(partialCombo, paramSet, excludeRules);
  if (!compiled) return null;

  const { fnRules, activeObjectRules } = compiled;
  const remaining = params.filter((p) => !Object.hasOwn(partialCombo, p.name));
  if (activeObjectRules.length === 0 && fnRules.length === 0) {
    const filled: ComboObject = { ...partialCombo };
    for (const p of remaining) {
      filled[p.name] = p.values[0];
    }
    return filled;
  }

  const { searchParams, freeParams } = orderSearchParameters(remaining, activeObjectRules, fnRules.length > 0);
  const depthByName = new Map(searchParams.map((p, idx) => [p.name, idx]));
  const rulesAtDepth: [string, unknown][][][] = Array.from({ length: searchParams.length }, () => []);
  for (const rule of activeObjectRules) {
    let maxDepth = -1;
    for (const key of rule.missingKeys) {
      const d = depthByName.get(key);
      if (d !== undefined && d > maxDepth) maxDepth = d;
    }
    if (maxDepth >= 0) rulesAtDepth[maxDepth]!.push(rule.entries);
  }

  const acc: ComboObject = { ...partialCombo };
  const search = (idx: number): boolean => {
    if (idx >= searchParams.length) {
      for (let i = 0; i < freeParams.length; i += 1) {
        const freeParam = freeParams[i]!;
        acc[freeParam.name] = freeParam.values[0];
      }
      for (let f = 0; f < fnRules.length; f += 1) {
        if (fnRules[f]!(acc)) return false;
      }
      return true;
    }
    const param = searchParams[idx]!;
    const checks = rulesAtDepth[idx]!;
    for (let v = 0; v < param.values.length; v += 1) {
      acc[param.name] = param.values[v];
      let violated = false;
      for (let r = 0; r < checks.length; r += 1) {
        if (matchesRuleEntries(acc, checks[r]!)) {
          violated = true;
          break;
        }
      }
      if (!violated && search(idx + 1)) return true;
    }
    Reflect.deleteProperty(acc, param.name);
    return false;
  };

  if (!search(0)) return null;

  const out: ComboObject = { ...partialCombo };
  for (const p of params) {
    out[p.name] = acc[p.name];
  }
  return out;
}

function buildUncoveredPairsForParam(params: readonly PairwiseParam[], colIndex: number): Set<string> {
  const uncovered = new Set<string>();
  const colParam = params[colIndex]!;
  for (let i = 0; i < colIndex; i += 1) {
    const prevParam = params[i]!;
    for (let vi = 0; vi < prevParam.values.length; vi += 1) {
      for (let vk = 0; vk < colParam.values.length; vk += 1) {
        uncovered.add(pairKey(i, vi, colIndex, vk));
      }
    }
  }
  return uncovered;
}

function countGain(row: readonly PairwiseCell[], colIndex: number, valIndex: number, uncovered: ReadonlySet<string>): number {
  let gain = 0;
  for (let i = 0; i < colIndex; i += 1) {
    const cell = row[i];
    if (cell !== undefined && cell !== WILD && uncovered.has(pairKey(i, cell, colIndex, valIndex))) {
      gain += 1;
    }
  }
  return gain;
}

function markCovered(row: readonly PairwiseCell[], colIndex: number, uncovered: Set<string>): void {
  const vk = row[colIndex];
  if (vk === undefined || vk === WILD) return;
  for (let i = 0; i < colIndex; i += 1) {
    const cell = row[i];
    if (cell !== undefined && cell !== WILD) {
      uncovered.delete(pairKey(i, cell, colIndex, vk));
    }
  }
}

function horizontalExtend(rows: PairwiseRow[], params: readonly PairwiseParam[], colIndex: number, uncovered: Set<string>): void {
  const valueCount = params[colIndex]!.values.length;
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx]!;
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

function tryPlaceInWildcardRow(
  rows: PairwiseRow[],
  i: number,
  vi: number,
  colIndex: number,
  vk: number,
  uncovered: Set<string>,
): boolean {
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

function verticalExtend(rows: PairwiseRow[], colIndex: number, uncovered: Set<string>, maxRows: number): void {
  const snapshot = [...uncovered];
  for (const key of snapshot) {
    if (!uncovered.has(key)) continue;
    const [left = '', right = ''] = key.split('|');
    const i = Number(left.split('=')[0]);
    const vi = Number(left.split('=')[1]);
    const vk = Number(right.split('=')[1]);

    if (tryPlaceInWildcardRow(rows, i, vi, colIndex, vk, uncovered)) continue;
    if (rows.length >= maxRows) break;

    const newRow: PairwiseRow = Array.from({ length: colIndex + 1 }, () => WILD);
    newRow[i] = vi;
    newRow[colIndex] = vk;
    rows.push(newRow);
    markCovered(newRow, colIndex, uncovered);
  }
}

function fillWildcards(rows: PairwiseRow[], params: readonly PairwiseParam[]): void {
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx]!;
    for (let col = 0; col < params.length; col += 1) {
      if (row[col] === WILD) {
        row[col] = rIdx % params[col]!.values.length;
      }
    }
  }
}

function chooseIndexTuples(n: number, k: number): number[][] {
  if (k <= 0) return [[]];
  if (k > n) return [];
  const results: number[][] = [];
  const cur: number[] = Array.from({ length: k }, () => 0);
  const pick = (start: number, depth: number): void => {
    if (depth === k) {
      results.push([...cur]);
      return;
    }
    const limit = n - (k - depth);
    for (let i = start; i <= limit; i += 1) {
      cur[depth] = i;
      pick(i + 1, depth + 1);
    }
  };
  pick(0, 0);
  return results;
}

function enumerateValueIndexTuples(params: readonly PairwiseParam[], cols: readonly number[], onTuple: (vals: number[]) => void): void {
  const arity = cols.length;
  const vals: number[] = Array.from({ length: arity }, () => 0);
  const step = (depth: number): void => {
    if (depth === arity) {
      onTuple([...vals]);
      return;
    }
    const len = params[cols[depth]!]!.values.length;
    for (let v = 0; v < len; v += 1) {
      vals[depth] = v;
      step(depth + 1);
    }
  };
  step(0);
}

function partialComboFromRow(
  row: readonly PairwiseCell[],
  params: readonly PairwiseParam[],
  extraCols: readonly number[] | null = null,
  extraVals: readonly number[] | null = null,
): ComboObject {
  const partial: ComboObject = {};
  for (let c = 0; c < row.length; c += 1) {
    const cell = row[c];
    if (cell !== undefined && cell !== WILD) {
      const param = params[c]!;
      partial[param.name] = param.values[cell];
    }
  }
  if (extraCols && extraVals) {
    for (let i = 0; i < extraCols.length; i += 1) {
      const param = params[extraCols[i]!]!;
      partial[param.name] = param.values[extraVals[i]!];
    }
  }
  return partial;
}

function isPartialRowFeasible(
  row: readonly PairwiseCell[],
  params: readonly PairwiseParam[],
  excludeRules: readonly unknown[],
  extraCols: readonly number[] | null = null,
  extraVals: readonly number[] | null = null,
): boolean {
  if (!excludeRules.length) return true;
  const partial = partialComboFromRow(row, params, extraCols, extraVals);
  return findFeasibleExtension(partial, params, excludeRules) !== null;
}

function buildUncoveredTuplesForParam(
  params: readonly PairwiseParam[],
  colIndex: number,
  subsets: readonly number[][],
  excludeRules: readonly unknown[],
): Map<string, { cols: number[]; vals: number[] }> {
  const uncovered = new Map<string, { cols: number[]; vals: number[] }>();
  for (const sub of subsets) {
    const cols = [...sub, colIndex];
    enumerateValueIndexTuples(params, cols, (vals) => {
      if (excludeRules.length > 0) {
        const partial: ComboObject = {};
        for (let i = 0; i < cols.length; i += 1) {
          const param = params[cols[i]!]!;
          partial[param.name] = param.values[vals[i]!];
        }
        if (!findFeasibleExtension(partial, params, excludeRules)) return;
      }
      uncovered.set(tupleIndexKey(cols, vals), { cols, vals });
    });
  }
  return uncovered;
}

function countGainT(
  row: readonly PairwiseCell[],
  colIndex: number,
  vk: number,
  subsets: readonly number[][],
  uncovered: ReadonlyMap<string, { cols: number[]; vals: number[] }>,
): number {
  if (uncovered.size === 0) return 0;
  let gain = 0;
  for (let s = 0; s < subsets.length; s += 1) {
    const sub = subsets[s]!;
    let allAssigned = true;
    for (let i = 0; i < sub.length; i += 1) {
      if (row[sub[i]!] === WILD) {
        allAssigned = false;
        break;
      }
    }
    if (!allAssigned) continue;
    const cols = [...sub, colIndex];
    const vals: PairwiseCell[] = [...sub.map((c) => row[c] ?? WILD), vk];
    if (uncovered.has(tupleIndexKey(cols, vals))) gain += 1;
  }
  return gain;
}

function markCoveredT(
  row: readonly PairwiseCell[],
  colIndex: number,
  subsets: readonly number[][],
  uncovered: Map<string, { cols: number[]; vals: number[] }>,
): void {
  if (uncovered.size === 0) return;
  const vk = row[colIndex];
  if (vk === undefined || vk === WILD) return;
  for (let s = 0; s < subsets.length; s += 1) {
    const sub = subsets[s]!;
    let allAssigned = true;
    for (let i = 0; i < sub.length; i += 1) {
      if (row[sub[i]!] === WILD) {
        allAssigned = false;
        break;
      }
    }
    if (!allAssigned) continue;
    const cols = [...sub, colIndex];
    const vals: PairwiseCell[] = [...sub.map((c) => row[c] ?? WILD), vk];
    uncovered.delete(tupleIndexKey(cols, vals));
  }
}

function horizontalExtendT(
  rows: PairwiseRow[],
  params: readonly PairwiseParam[],
  colIndex: number,
  subsets: readonly number[][],
  uncovered: Map<string, { cols: number[]; vals: number[] }>,
  excludeRules: readonly unknown[],
): void {
  const valueCount = params[colIndex]!.values.length;
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx]!;
    const startVal = rIdx % valueCount;
    let bestVal = startVal;
    let bestGain = -1;
    for (let step = 0; step < valueCount; step += 1) {
      const vk = (startVal + step) % valueCount;
      if (!isPartialRowFeasible(row, params, excludeRules, [colIndex], [vk])) continue;
      const gain = countGainT(row, colIndex, vk, subsets, uncovered);
      if (gain > bestGain) {
        bestGain = gain;
        bestVal = vk;
      }
    }
    row.push(bestVal);
    markCoveredT(row, colIndex, subsets, uncovered);
  }
}

function tryPlaceTupleInWildcardRow(
  rows: PairwiseRow[],
  params: readonly PairwiseParam[],
  cols: readonly number[],
  vals: readonly number[],
  subsets: readonly number[][],
  colIndex: number,
  uncovered: Map<string, { cols: number[]; vals: number[] }>,
  excludeRules: readonly unknown[],
): boolean {
  for (const row of rows) {
    let compatible = true;
    for (let i = 0; i < cols.length; i += 1) {
      const cur = row[cols[i]!];
      if (cur !== WILD && cur !== vals[i]) {
        compatible = false;
        break;
      }
    }
    if (!compatible) continue;
    if (!isPartialRowFeasible(row, params, excludeRules, cols, vals)) continue;
    for (let i = 0; i < cols.length; i += 1) {
      row[cols[i]!] = vals[i]!;
    }
    markCoveredT(row, colIndex, subsets, uncovered);
    return true;
  }
  return false;
}

function verticalExtendT(
  rows: PairwiseRow[],
  params: readonly PairwiseParam[],
  colIndex: number,
  subsets: readonly number[][],
  uncovered: Map<string, { cols: number[]; vals: number[] }>,
  excludeRules: readonly unknown[],
  maxRows: number,
): void {
  const entries = [...uncovered.entries()];
  for (const [key, item] of entries) {
    if (!uncovered.has(key)) continue;
    const { cols, vals } = item;
    if (tryPlaceTupleInWildcardRow(rows, params, cols, vals, subsets, colIndex, uncovered, excludeRules)) {
      continue;
    }
    if (rows.length >= maxRows) break;
    const newRow: PairwiseRow = Array.from({ length: colIndex + 1 }, () => WILD);
    for (let i = 0; i < cols.length; i += 1) {
      newRow[cols[i]!] = vals[i]!;
    }
    rows.push(newRow);
    markCoveredT(newRow, colIndex, subsets, uncovered);
  }
}

function fillWildcardsFeasible(rows: PairwiseRow[], params: readonly PairwiseParam[], excludeRules: readonly unknown[]): void {
  if (!excludeRules.length) {
    fillWildcards(rows, params);
    return;
  }
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const row = rows[rIdx]!;
    for (let col = 0; col < params.length; col += 1) {
      if (row[col] !== WILD) continue;
      const len = params[col]!.values.length;
      let chosen = rIdx % len;
      for (let off = 0; off < len; off += 1) {
        const candidateVal = (rIdx + off) % len;
        if (isPartialRowFeasible(row, params, excludeRules, [col], [candidateVal])) {
          chosen = candidateVal;
          break;
        }
      }
      row[col] = chosen;
    }
  }
}

function rowToComboObject(row: readonly PairwiseCell[], params: readonly PairwiseParam[]): ComboObject {
  const obj: ComboObject = {};
  for (let col = 0; col < params.length; col += 1) {
    const param = params[col]!;
    const cell = row[col];
    obj[param.name] = typeof cell === 'number' ? param.values[cell] : undefined;
  }
  return obj;
}

function canonicalComboKey(combo: ComboObject, params: readonly PairwiseParam[]): string {
  return params.map((p) => `${p.name}=${String(combo[p.name])}`).join('&');
}

function unwrapCriticalRuleMatch(rawRule: Record<string, unknown>): { hasWrapper: boolean; rawMatch: Record<string, unknown> } {
  for (const key of ['when', 'combination', 'input', 'match']) {
    const nested = rawRule[key];
    if (isRecord(nested)) return { hasWrapper: true, rawMatch: nested };
  }
  return { hasWrapper: false, rawMatch: rawRule };
}

function buildRuleMetadata(
  rawRule: Record<string, unknown>,
  hasWrapper: boolean,
  index: number,
): Omit<CriticalRule, 'match'> {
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

function parseCriticalRule(rawRule: unknown, index: number, params: readonly PairwiseParam[]): CriticalRule | null {
  if (!isRecord(rawRule)) return null;
  const { hasWrapper, rawMatch } = unwrapCriticalRuleMatch(rawRule);
  const match: ComboObject = {};
  for (const p of params) {
    if (Object.hasOwn(rawMatch, p.name)) match[p.name] = rawMatch[p.name];
  }
  if (Object.keys(match).length === 0) return null;
  return { ...buildRuleMetadata(rawRule, hasWrapper, index), match };
}

function extractCriticalRules(options: unknown, spec: unknown, params: readonly PairwiseParam[]): CriticalRule[] {
  const safeSpec = isRecord(spec) ? spec : null;
  const safeOpts = isRecord(options) ? options : null;
  const rawList: unknown[] = [
    ...(Array.isArray(safeSpec?.criticalRules) ? safeSpec.criticalRules : []),
    ...(Array.isArray(safeSpec?.critical_rules) ? safeSpec.critical_rules : []),
    ...(Array.isArray(safeSpec?.mustInclude) ? safeSpec.mustInclude : []),
    ...(Array.isArray(safeOpts?.criticalRules) ? safeOpts.criticalRules : []),
    ...(Array.isArray(safeOpts?.critical_rules) ? safeOpts.critical_rules : []),
    ...(Array.isArray(safeOpts?.mustInclude) ? safeOpts.mustInclude : []),
  ];
  const parsed: CriticalRule[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const rule = parseCriticalRule(rawList[i], i, params);
    if (rule) parsed.push(rule);
  }
  return parsed;
}

function comboMatchesPartial(combo: ComboObject, partial: ComboObject): boolean {
  for (const [k, v] of Object.entries(partial)) {
    if (combo[k] !== v) return false;
  }
  return true;
}

function applyCriticalRules(
  combinations: ComboObject[],
  criticalRules: readonly CriticalRule[],
  params: readonly PairwiseParam[],
  excludeRules: readonly unknown[],
): Map<string, CriticalRule> {
  const ruleByKey = new Map<string, CriticalRule>();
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

function indexCanonicalValidRows(
  params: readonly PairwiseParam[],
  combinations: readonly unknown[],
  excludeRules: readonly unknown[],
): { fullWitnessRows: number[][]; partialIndexedRows: number[][] } {
  const valueMaps = params.map((p) => {
    const map = new Map<string, number>();
    for (let i = 0; i < p.values.length; i += 1) {
      map.set(optionValueIdentity(p.values[i]), i);
    }
    return map;
  });

  const fullWitnessRows: number[][] = [];
  const partialIndexedRows: number[][] = [];
  for (const rawRow of combinations) {
    if (!isRecord(rawRow)) continue;
    const idxRow: number[] = Array.from({ length: params.length }, () => -1);
    const canonicalRow: ComboObject = {};
    let allDomainValues = true;
    for (let col = 0; col < params.length; col += 1) {
      const param = params[col]!;
      const name = param.name;
      if (!Object.hasOwn(rawRow, name)) {
        idxRow[col] = -1;
        allDomainValues = false;
        continue;
      }
      const vIdx = valueMaps[col]!.get(optionValueIdentity(rawRow[name]));
      if (vIdx === undefined) {
        idxRow[col] = -1;
        allDomainValues = false;
      } else {
        idxRow[col] = vIdx;
        canonicalRow[name] = param.values[vIdx];
      }
    }
    if (isExcludedCombination(rawRow, excludeRules)) continue;
    if (allDomainValues && !isExcludedCombination(canonicalRow, excludeRules)) {
      fullWitnessRows.push(idxRow);
    } else {
      partialIndexedRows.push(idxRow);
    }
  }
  return { fullWitnessRows, partialIndexedRows };
}

function inspectTupleCoverageInternal(
  params: readonly PairwiseParam[],
  combinations: readonly unknown[],
  strength: number,
  excludeRules: readonly unknown[],
): { totalLegalTuples: number; missingTuples: InternalMissingTuple[] } {
  const colTuples = chooseIndexTuples(params.length, strength);
  const { fullWitnessRows, partialIndexedRows } = indexCanonicalValidRows(params, combinations, excludeRules);
  let totalLegalTuples = 0;
  const missingTuples: InternalMissingTuple[] = [];

  for (const cols of colTuples) {
    const witnessSet = new Set<string>();
    for (let r = 0; r < fullWitnessRows.length; r += 1) {
      const row = fullWitnessRows[r]!;
      witnessSet.add(cols.map((c) => row[c]).join('|'));
    }
    const partialSet = new Set<string>();
    for (let r = 0; r < partialIndexedRows.length; r += 1) {
      const row = partialIndexedRows[r]!;
      let ok = true;
      for (let i = 0; i < cols.length; i += 1) {
        if ((row[cols[i]!] ?? -1) < 0) {
          ok = false;
          break;
        }
      }
      if (ok) partialSet.add(cols.map((c) => row[c]).join('|'));
    }

    enumerateValueIndexTuples(params, cols, (vals) => {
      const valSig = vals.join('|');
      if (witnessSet.has(valSig)) {
        totalLegalTuples += 1;
        return;
      }
      const tupleObj: ComboObject = {};
      for (let i = 0; i < cols.length; i += 1) {
        const param = params[cols[i]!]!;
        tupleObj[param.name] = param.values[vals[i]!];
      }
      const feasible = findFeasibleExtension(tupleObj, params, excludeRules);
      if (!feasible) return;
      totalLegalTuples += 1;
      if (partialSet.has(valSig)) return;

      const key = cols.map((c, idx) => {
        const param = params[c]!;
        return `${param.name}=${String(param.values[vals[idx]!])}`;
      }).join('|');
      missingTuples.push({
        key,
        tuple: tupleObj,
        cols,
        vals,
        repair_sample: feasible,
      });
    });
  }

  return { totalLegalTuples, missingTuples };
}

function verifyAllPairsCoveredInternal(
  rawParams: unknown,
  combinations: unknown = [],
  options: unknown = {},
): InternalPairwiseVerification {
  const safeOpts = isRecord(options) ? options : {};
  const params = normalizePairwiseParameters(rawParams);
  if (params.length < 2) {
    return { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [], _repair_samples: [] };
  }

  const excludeRules: unknown[] = Array.isArray(safeOpts.exclude)
    ? safeOpts.exclude
    : (Array.isArray(safeOpts.impossible) ? safeOpts.impossible : (Array.isArray(safeOpts.excludeRules) ? safeOpts.excludeRules : []));
  const { totalLegalTuples, missingTuples } = inspectTupleCoverageInternal(params, Array.isArray(combinations) ? combinations : [], 2, excludeRules);
  const coveredCount = totalLegalTuples - missingTuples.length;
  const isOk = missingTuples.length === 0;

  return {
    ok: isOk,
    valid: isOk,
    covered_pairs: coveredCount,
    total_pairs: totalLegalTuples,
    coverage_rate: totalLegalTuples === 0 ? 1 : coveredCount / totalLegalTuples,
    missing_pairs: missingTuples.map(({ key, cols, vals }) => {
      const leftParam = params[cols[0]!]!;
      const rightParam = params[cols[1]!]!;
      return {
        key,
        left: { param: leftParam.name, value: leftParam.values[vals[0]!] },
        right: { param: rightParam.name, value: rightParam.values[vals[1]!] },
      };
    }),
    _repair_samples: missingTuples.map((m) => m.repair_sample),
  };
}

export function verifyAllPairsCovered(
  rawParams: unknown,
  combinations: unknown = [],
  options: unknown = {},
): PairwiseVerification & { _repair_samples?: ComboObject[] } {
  const params = normalizePairwiseParameters(rawParams);
  if (params.length < 2) {
    return { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] };
  }
  return verifyAllPairsCoveredInternal(rawParams, combinations, options);
}

function isParamSpecArray(candidate: unknown): boolean {
  return Array.isArray(candidate)
    && candidate.length > 0
    && candidate.every((item) => (
      isRecord(item)
      && Boolean(cleanText(item.name || item.field || item.id))
      && Array.isArray(unwrapConstraintValue(item.values ?? item.options))
    ));
}

export function verifyAllTuplesCovered(
  rows: unknown,
  rawParams: unknown,
  opts: Record<string, unknown> = {},
): TWayVerification {
  const { strength = 2, excludeRules = [], ...restOpts } = opts;
  const resolvedStrength = normalizeStrength(strength);
  let resolvedRows: unknown[] = Array.isArray(rows) ? rows : [];
  let resolvedRawParams: unknown[] = Array.isArray(rawParams) ? rawParams : [];
  if (isParamSpecArray(rows) && !isParamSpecArray(rawParams)) {
    resolvedRawParams = Array.isArray(rows) ? rows : [];
    resolvedRows = Array.isArray(rawParams) ? rawParams : [];
  }

  const effectiveExclude: unknown[] = Array.isArray(excludeRules) && excludeRules.length > 0
    ? excludeRules
    : (Array.isArray(restOpts.exclude) ? restOpts.exclude : (Array.isArray(restOpts.impossible) ? restOpts.impossible : []));
  const params = normalizePairwiseParameters(resolvedRawParams);
  if (params.length < resolvedStrength) {
    return {
      ok: true,
      valid: true,
      strength: resolvedStrength,
      covered_tuples: 0,
      total_tuples: 0,
      coverage_rate: 1,
      missing_tuples: [],
    };
  }

  const { totalLegalTuples, missingTuples } = inspectTupleCoverageInternal(params, resolvedRows, resolvedStrength, effectiveExclude);
  const coveredCount = totalLegalTuples - missingTuples.length;
  const isOk = missingTuples.length === 0;

  return {
    ok: isOk,
    valid: isOk,
    strength: resolvedStrength,
    covered_tuples: coveredCount,
    total_tuples: totalLegalTuples,
    coverage_rate: totalLegalTuples === 0 ? 1 : coveredCount / totalLegalTuples,
    missing_tuples: missingTuples.map(({ key, tuple }) => ({ key, tuple })),
  };
}

function repairMissingPairs(
  combinations: ComboObject[],
  params: readonly PairwiseParam[],
  excludeRules: readonly unknown[],
  maxRows: number,
): PairwiseVerification {
  let check = verifyAllPairsCoveredInternal(params, combinations, { exclude: excludeRules });
  while (!check.ok && combinations.length < maxRows && check._repair_samples.length > 0) {
    combinations.push(check._repair_samples[0]!);
    check = verifyAllPairsCoveredInternal(params, combinations, { exclude: excludeRules });
  }
  const { _repair_samples: _unused, ...publicVerification } = check;
  return publicVerification;
}

function repairMissingTuples(
  combinations: ComboObject[],
  params: readonly PairwiseParam[],
  strength: number,
  excludeRules: readonly unknown[],
  maxRows: number,
): Required<TWayVerification> {
  if (params.length < strength) {
    return {
      ok: true,
      valid: true,
      strength,
      covered_tuples: 0,
      total_tuples: 0,
      covered_pairs: 0,
      total_pairs: 0,
      coverage_rate: 1,
      missing_tuples: [],
      missing_pairs: [],
    };
  }
  let inspected = inspectTupleCoverageInternal(params, combinations, strength, excludeRules);
  const addedKeys = new Set(combinations.map((c) => canonicalComboKey(c, params)));
  while (inspected.missingTuples.length > 0 && combinations.length < maxRows) {
    let progressed = false;
    for (const missing of inspected.missingTuples) {
      if (combinations.length >= maxRows) break;
      const sampleKey = canonicalComboKey(missing.repair_sample, params);
      if (addedKeys.has(sampleKey)) continue;
      addedKeys.add(sampleKey);
      combinations.push(missing.repair_sample);
      progressed = true;
      break;
    }
    if (!progressed) break;
    inspected = inspectTupleCoverageInternal(params, combinations, strength, excludeRules);
  }
  const coveredCount = inspected.totalLegalTuples - inspected.missingTuples.length;
  const isOk = inspected.missingTuples.length === 0;
  const publicMissing = inspected.missingTuples.map(({ key, tuple }) => ({ key, tuple }));
  return {
    ok: isOk,
    valid: isOk,
    strength,
    covered_tuples: coveredCount,
    total_tuples: inspected.totalLegalTuples,
    covered_pairs: coveredCount,
    total_pairs: inspected.totalLegalTuples,
    coverage_rate: inspected.totalLegalTuples === 0 ? 1 : coveredCount / inspected.totalLegalTuples,
    missing_tuples: publicMissing,
    missing_pairs: publicMissing,
  };
}

function deduplicateAndSortCombinations(combinations: readonly ComboObject[], params: readonly PairwiseParam[]): ComboObject[] {
  const map = new Map<string, ComboObject>();
  for (const combo of combinations) {
    const canonical: ComboObject = {};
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

function generateTWayCombinations(
  params: readonly PairwiseParam[],
  strength: number,
  excludeRules: readonly unknown[],
  safeOpts: Record<string, unknown>,
  maxRows: number,
): PairwiseCombinationResult {
  const initColsCount = Math.min(strength, params.length);
  const initCols = Array.from({ length: initColsCount }, (_, idx) => idx);
  const rows: PairwiseRow[] = [];

  enumerateValueIndexTuples(params, initCols, (vals) => {
    if (rows.length >= maxRows) return;
    if (excludeRules.length > 0) {
      const partial: ComboObject = {};
      for (let i = 0; i < initCols.length; i += 1) {
        const param = params[initCols[i]!]!;
        partial[param.name] = param.values[vals[i]!];
      }
      if (!findFeasibleExtension(partial, params, excludeRules)) return;
    }
    rows.push(vals);
  });

  for (let col = initColsCount; col < params.length; col += 1) {
    const subsets = chooseIndexTuples(col, strength - 1);
    const uncovered = buildUncoveredTuplesForParam(params, col, subsets, excludeRules);
    horizontalExtendT(rows, params, col, subsets, uncovered, excludeRules);
    verticalExtendT(rows, params, col, subsets, uncovered, excludeRules, maxRows);
  }

  fillWildcardsFeasible(rows, params, excludeRules);

  let combinations = rows
    .map((row) => rowToComboObject(row, params))
    .filter((combo) => !isExcludedCombination(combo, excludeRules));

  const criticalRules = extractCriticalRules(safeOpts, safeOpts.spec, params);
  const criticalRuleMap = applyCriticalRules(combinations, criticalRules, params, excludeRules);
  repairMissingTuples(combinations, params, strength, excludeRules, maxRows);
  combinations = deduplicateAndSortCombinations(combinations, params);
  const verification = repairMissingTuples(combinations, params, strength, excludeRules, maxRows);

  return {
    combinations,
    strength,
    covered_tuples: verification.covered_tuples,
    total_tuples: verification.total_tuples,
    covered_pairs: verification.covered_pairs,
    total_pairs: verification.total_pairs,
    verification,
    critical_rule_map: criticalRuleMap,
  };
}

export function generatePairwiseCombinations(rawParams: unknown, options: unknown = {}): PairwiseCombinationResult {
  const safeOpts = isRecord(options) ? options : {};
  const strength = normalizeStrength(safeOpts.strength);
  const params = normalizePairwiseParameters(rawParams);
  const excludeRules: unknown[] = Array.isArray(safeOpts.exclude)
    ? safeOpts.exclude
    : (Array.isArray(safeOpts.impossible) ? safeOpts.impossible : (Array.isArray(safeOpts.excludeRules) ? safeOpts.excludeRules : []));

  if (params.length === 0) {
    const emptyCheck: CombinatorialVerification = strength === 2
      ? { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] }
      : { ok: true, valid: true, strength, covered_tuples: 0, total_tuples: 0, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_tuples: [], missing_pairs: [] };
    return strength === 2
      ? { combinations: [], covered_pairs: 0, total_pairs: 0, verification: emptyCheck, critical_rule_map: new Map() }
      : { combinations: [], strength, covered_tuples: 0, total_tuples: 0, covered_pairs: 0, total_pairs: 0, verification: emptyCheck, critical_rule_map: new Map() };
  }
  if (params.length === 1) {
    const firstParam = params[0]!;
    const combinations: ComboObject[] = firstParam.values
      .map((val) => ({ [firstParam.name]: val }))
      .filter((combo) => !isExcludedCombination(combo, excludeRules));
    const singleCheck: CombinatorialVerification = strength === 2
      ? { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] }
      : { ok: true, valid: true, strength, covered_tuples: 0, total_tuples: 0, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_tuples: [], missing_pairs: [] };
    return strength === 2
      ? { combinations, covered_pairs: 0, total_pairs: 0, verification: singleCheck, critical_rule_map: new Map() }
      : { combinations, strength, covered_tuples: 0, total_tuples: 0, covered_pairs: 0, total_pairs: 0, verification: singleCheck, critical_rule_map: new Map() };
  }

  const maxRows = Number(safeOpts.maxRows ?? DEFAULT_MAX_ROWS);
  if (strength > 2) {
    return generateTWayCombinations(params, strength, excludeRules, safeOpts, maxRows);
  }

  const rows: PairwiseRow[] = [];
  const p0Len = params[0]!.values.length;
  const p1Len = params[1]!.values.length;
  for (let v0 = 0; v0 < p0Len; v0 += 1) {
    for (let v1 = 0; v1 < p1Len; v1 += 1) {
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

export function generatePairwiseScenarios(spec: unknown = {}, options: unknown = {}): PairwiseScenariosResult {
  if (!isRecord(spec)) {
    return { scenarios: [], combinations: [], covered_pairs: 0, total_pairs: 0, verification: { ok: true, valid: true, covered_pairs: 0, total_pairs: 0, coverage_rate: 1, missing_pairs: [] } };
  }

  const safeOpts = isRecord(options) ? options : {};
  const strength = normalizeStrength(safeOpts.strength ?? spec.strength);
  const featureId = normalizeFeatureId(spec);
  const source = cleanText(spec.constraint_source) || 'inventory';
  const rawParams = spec.parameters ?? spec.filters ?? [];
  const params = normalizePairwiseParameters(rawParams);
  const mergedOptions: Record<string, unknown> = {
    ...safeOpts,
    strength,
    exclude: spec.exclude ?? spec.impossible ?? spec.excludeRules ?? safeOpts.exclude ?? safeOpts.impossible ?? safeOpts.excludeRules,
    spec,
  };
  const result = generatePairwiseCombinations(params, mergedOptions);

  const scenarios: PairwiseScenario[] = result.combinations.map((combo, idx) => {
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
      ...(critRule ? { meta: { critical_rule: true as const, rule_id: critRule.id } } : {}),
    };
  });

  if (strength > 2) {
    return {
      scenarios,
      combinations: result.combinations,
      strength,
      covered_tuples: result.covered_tuples,
      total_tuples: result.total_tuples,
      covered_pairs: result.covered_pairs,
      total_pairs: result.total_pairs,
      verification: result.verification,
    };
  }

  return {
    scenarios,
    combinations: result.combinations,
    covered_pairs: result.covered_pairs,
    total_pairs: result.total_pairs,
    verification: result.verification,
  };
}
