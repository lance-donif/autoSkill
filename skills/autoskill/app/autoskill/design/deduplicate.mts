// Deterministic structural scenario deduplication and existing-case incremental matcher.
// Deduplicates generated scenarios against each other and against existing project cases
// by scenario_id, design_binding, covers list, partition key, and canonical input signature.

import { createHash } from 'node:crypto';
import { cleanText, isRecord, normalizeFeatureId } from './boundary.mts';

interface ExistingIndex {
  byScenarioId: Map<string, string>;
  bySignature: Map<string, string>;
  byPartition: Map<string, string>;
  byFeatureInput: Map<string, string>;
}

export interface DuplicateRecord {
  scenario_id: unknown;
  feature_id?: unknown;
  method?: unknown;
  partition_key?: unknown;
  matched?: boolean;
  matched_case_id?: string;
  signature: string;
  reason: string;
}

export interface DeduplicateResult {
  scenarios: Record<string, unknown>[];
  unique: Record<string, unknown>[];
  matched_existing: DuplicateRecord[];
  duplicates: DuplicateRecord[];
  stats: {
    input_count: number;
    kept_count: number;
    duplicate_count: number;
    existing_match_count: number;
  };
}

export function canonicalizeInput(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeInput(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));
  const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeInput(record[key])}`);
  return `{${pairs.join(',')}}`;
}

function normalizeAutomationStep(step: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = [
    'action',
    'assertion',
    'type',
    'selector',
    'target',
    'locator',
    'locators',
    'value',
    'text',
    'expected',
    'expect',
    'url',
    'key',
    'response',
    'frame',
    'frame_selector',
    'attribute',
    'operator',
    'count',
    'min',
    'max',
    'delta',
  ];
  for (const key of keys) {
    if (Object.hasOwn(step, key) && step[key] !== undefined) {
      out[key] = step[key];
    }
  }
  return out;
}

function buildAutomationStructuralHash(scenario: Record<string, unknown>): string {
  const ext = isRecord(scenario.extensions) ? scenario.extensions : null;
  const auto = ext && isRecord(ext.automation) ? ext.automation : null;
  if (!auto) return '';
  const actions = Array.isArray(auto.actions)
    ? auto.actions.filter(isRecord).map(normalizeAutomationStep)
    : [];
  const assertions = Array.isArray(auto.assertions)
    ? auto.assertions.filter(isRecord).map(normalizeAutomationStep)
    : [];
  const payload = {
    start_url: cleanText(auto.start_url).toLowerCase(),
    actions,
    assertions,
  };
  return createHash('sha256').update(canonicalizeInput(payload)).digest('hex').slice(0, 16);
}

export function buildScenarioSignature(scenario: unknown): string {
  if (!isRecord(scenario)) return '';
  const featureId = scenario.feature_id ? normalizeFeatureId(scenario.feature_id) : '';
  const method = cleanText(scenario.method).toLowerCase();
  const partitionKey = cleanText(scenario.partition_key).toLowerCase();
  const inputSig = canonicalizeInput(scenario.input ?? null);
  const autoHash = buildAutomationStructuralHash(scenario);
  return autoHash
    ? `${featureId}|${method}|${partitionKey}|${inputSig}|auto:${autoHash}`
    : `${featureId}|${method}|${partitionKey}|${inputSig}`;
}

function extractCaseScenarioIds(item: Record<string, unknown>): string[] {
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const candidates: unknown[] = [
    item.scenario_id,
    item.scenario,
    binding.scenario_id,
    doc.scenario_id,
    ...(Array.isArray(item.scenario_ids) ? item.scenario_ids : []),
    ...(Array.isArray(binding.scenario_ids) ? binding.scenario_ids : []),
    ...(Array.isArray(item.covers) ? item.covers : [item.covers]),
    ...(Array.isArray(ext.covers) ? ext.covers : [ext.covers]),
  ];
  const ids: string[] = [];
  for (const ref of candidates) {
    const normalized = cleanText(ref).toUpperCase();
    if (normalized) ids.push(normalized);
  }
  return ids;
}

function extractCaseFeatureId(item: Record<string, unknown>): string {
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const raw = cleanText(item.feature_id || binding.feature_id || doc.feature_id);
  return raw ? normalizeFeatureId(raw) : '';
}

function putIfAbsent(map: Map<string, string>, key: string, val: string): void {
  if (key && !map.has(key)) map.set(key, val);
}

function indexSingleExistingCase(item: unknown, idx: number, maps: ExistingIndex): void {
  if (!isRecord(item)) return;
  const caseId = cleanText(item.id || item.case_id || item.scenario_id || `EXISTING_${idx + 1}`);
  for (const sid of extractCaseScenarioIds(item)) {
    putIfAbsent(maps.byScenarioId, sid, caseId);
  }
  const fid = extractCaseFeatureId(item);
  if (!fid) return;
  if (item.method) {
    putIfAbsent(maps.bySignature, buildScenarioSignature({ ...item, feature_id: fid }), caseId);
  }
  const pKey = cleanText(item.partition_key).toLowerCase();
  if (pKey) putIfAbsent(maps.byPartition, `${fid}|${pKey}`, caseId);
  if (item.input !== undefined) putIfAbsent(maps.byFeatureInput, `${fid}|${canonicalizeInput(item.input)}`, caseId);
}

function collectExistingIndex(existingCases: unknown): ExistingIndex {
  const maps: ExistingIndex = {
    byScenarioId: new Map<string, string>(),
    bySignature: new Map<string, string>(),
    byPartition: new Map<string, string>(),
    byFeatureInput: new Map<string, string>(),
  };
  if (!Array.isArray(existingCases)) return maps;
  for (let idx = 0; idx < existingCases.length; idx += 1) {
    indexSingleExistingCase(existingCases[idx], idx, maps);
  }
  return maps;
}

function matchExistingCase(scenario: Record<string, unknown>, signature: string, index: ExistingIndex): string | null {
  const scenarioId = cleanText(scenario.scenario_id).toUpperCase();
  if (scenarioId && index.byScenarioId.has(scenarioId)) {
    return index.byScenarioId.get(scenarioId) ?? null;
  }
  if (signature && index.bySignature.has(signature)) {
    return index.bySignature.get(signature) ?? null;
  }
  const fid = scenario.feature_id ? normalizeFeatureId(scenario.feature_id) : '';
  const pKey = cleanText(scenario.partition_key).toLowerCase();
  if (fid && pKey && index.byPartition.has(`${fid}|${pKey}`)) {
    return index.byPartition.get(`${fid}|${pKey}`) ?? null;
  }
  if (fid && scenario.input !== undefined) {
    const fiKey = `${fid}|${canonicalizeInput(scenario.input)}`;
    if (index.byFeatureInput.has(fiKey)) {
      return index.byFeatureInput.get(fiKey) ?? null;
    }
  }
  return null;
}

function hasSeenAndMark(
  signature: string,
  scenarioId: string,
  seenSignatures: Set<string>,
  seenScenarioIds: Set<string>,
): boolean {
  if ((signature && seenSignatures.has(signature)) || (scenarioId && seenScenarioIds.has(scenarioId))) {
    return true;
  }
  if (signature) seenSignatures.add(signature);
  if (scenarioId) seenScenarioIds.add(scenarioId);
  return false;
}

export function deduplicateScenarios(scenarios: unknown = [], existingCases: unknown = []): DeduplicateResult {
  const list = Array.isArray(scenarios) ? scenarios.filter(isRecord) : [];
  const existingIndex = collectExistingIndex(existingCases);
  const seenSignatures = new Set<string>();
  const seenScenarioIds = new Set<string>();
  const kept: Record<string, unknown>[] = [];
  const duplicates: DuplicateRecord[] = [];
  const matchedExisting: DuplicateRecord[] = [];

  for (const scenario of list) {
    const signature = buildScenarioSignature(scenario);
    const scenarioId = cleanText(scenario.scenario_id).toUpperCase();
    const matchedCaseId = matchExistingCase(scenario, signature, existingIndex);

    if (matchedCaseId) {
      const record: DuplicateRecord = {
        scenario_id: scenario.scenario_id || '',
        feature_id: scenario.feature_id || '',
        method: scenario.method || '',
        partition_key: scenario.partition_key || '',
        matched: true,
        matched_case_id: matchedCaseId,
        signature,
        reason: 'matches_existing_case',
      };
      matchedExisting.push(record);
      duplicates.push(record);
      continue;
    }

    if (hasSeenAndMark(signature, scenarioId, seenSignatures, seenScenarioIds)) {
      duplicates.push({
        scenario_id: scenario.scenario_id || '',
        signature,
        reason: 'duplicate_generated_scenario',
      });
      continue;
    }
    kept.push(scenario);
  }

  return {
    scenarios: kept,
    unique: kept,
    matched_existing: matchedExisting,
    duplicates,
    stats: {
      input_count: list.length,
      kept_count: kept.length,
      duplicate_count: duplicates.length,
      existing_match_count: matchedExisting.length,
    },
  };
}
