// Deterministic structural scenario deduplication and existing-case incremental matcher.
// Deduplicates generated scenarios against each other and against existing project cases
// by scenario_id, design_binding, covers list, partition key, and canonical input signature.

import { cleanText, isRecord, normalizeFeatureId } from './boundary.mjs';

export function canonicalizeInput(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeInput(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort((a, b) => a.localeCompare(b));
  const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeInput(value[key])}`);
  return `{${pairs.join(',')}}`;
}

export function buildScenarioSignature(scenario) {
  if (!isRecord(scenario)) return '';
  const featureId = scenario.feature_id ? normalizeFeatureId(scenario.feature_id) : '';
  const method = cleanText(scenario.method).toLowerCase();
  const partitionKey = cleanText(scenario.partition_key).toLowerCase();
  const inputSig = canonicalizeInput(scenario.input ?? null);
  return `${featureId}|${method}|${partitionKey}|${inputSig}`;
}

function extractCaseScenarioIds(item) {
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const candidates = [
    item.scenario_id,
    item.scenario,
    binding.scenario_id,
    doc.scenario_id,
    ...(Array.isArray(item.scenario_ids) ? item.scenario_ids : []),
    ...(Array.isArray(binding.scenario_ids) ? binding.scenario_ids : []),
    ...(Array.isArray(item.covers) ? item.covers : [item.covers]),
    ...(Array.isArray(ext.covers) ? ext.covers : [ext.covers]),
  ];
  const ids = [];
  for (const ref of candidates) {
    const normalized = cleanText(ref).toUpperCase();
    if (normalized) ids.push(normalized);
  }
  return ids;
}

function extractCaseFeatureId(item) {
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const raw = cleanText(item.feature_id || binding.feature_id || doc.feature_id);
  return raw ? normalizeFeatureId(raw) : '';
}

function putIfAbsent(map, key, val) {
  if (key && !map.has(key)) map.set(key, val);
}

function indexSingleExistingCase(item, idx, maps) {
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

function collectExistingIndex(existingCases) {
  const maps = {
    byScenarioId: new Map(),
    bySignature: new Map(),
    byPartition: new Map(),
    byFeatureInput: new Map(),
  };
  if (!Array.isArray(existingCases)) return maps;
  for (let idx = 0; idx < existingCases.length; idx += 1) {
    indexSingleExistingCase(existingCases[idx], idx, maps);
  }
  return maps;
}

function matchExistingCase(scenario, signature, index) {
  const scenarioId = cleanText(scenario.scenario_id).toUpperCase();
  if (scenarioId && index.byScenarioId.has(scenarioId)) {
    return index.byScenarioId.get(scenarioId);
  }
  if (signature && index.bySignature.has(signature)) {
    return index.bySignature.get(signature);
  }
  const fid = scenario.feature_id ? normalizeFeatureId(scenario.feature_id) : '';
  const pKey = cleanText(scenario.partition_key).toLowerCase();
  if (fid && pKey && index.byPartition.has(`${fid}|${pKey}`)) {
    return index.byPartition.get(`${fid}|${pKey}`);
  }
  if (fid && scenario.input !== undefined) {
    const fiKey = `${fid}|${canonicalizeInput(scenario.input)}`;
    if (index.byFeatureInput.has(fiKey)) {
      return index.byFeatureInput.get(fiKey);
    }
  }
  return null;
}

function hasSeenAndMark(signature, scenarioId, seenSignatures, seenScenarioIds) {
  if ((signature && seenSignatures.has(signature)) || (scenarioId && seenScenarioIds.has(scenarioId))) {
    return true;
  }
  if (signature) seenSignatures.add(signature);
  if (scenarioId) seenScenarioIds.add(scenarioId);
  return false;
}

export function deduplicateScenarios(scenarios = [], existingCases = []) {
  const list = Array.isArray(scenarios) ? scenarios.filter(isRecord) : [];
  const existingIndex = collectExistingIndex(existingCases);
  const seenSignatures = new Set();
  const seenScenarioIds = new Set();
  const kept = [];
  const duplicates = [];
  const matchedExisting = [];

  for (const scenario of list) {
    const signature = buildScenarioSignature(scenario);
    const scenarioId = cleanText(scenario.scenario_id).toUpperCase();
    const matchedCaseId = matchExistingCase(scenario, signature, existingIndex);

    if (matchedCaseId) {
      const record = {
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
