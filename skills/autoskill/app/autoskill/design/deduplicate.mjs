// Deterministic structural scenario deduplication.
// Deduplicates generated scenarios against each other and against existing project cases
// strictly by structural signature (feature_id, method, partition_key, canonical input) and scenario_id.

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function canonicalize(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
  return `{${pairs.join(',')}}`;
}

export function buildScenarioSignature(scenario) {
  if (!isRecord(scenario)) return '';
  const featureId = cleanText(scenario.feature_id).toUpperCase();
  const method = cleanText(scenario.method).toLowerCase();
  const partitionKey = cleanText(scenario.partition_key).toLowerCase();
  const inputSig = canonicalize(scenario.input ?? null);
  return `${featureId}|${method}|${partitionKey}|${inputSig}`;
}

function collectExistingKeys(existingCases) {
  const existingSignatures = new Set();
  const existingScenarioIds = new Set();
  if (!Array.isArray(existingCases)) {
    return { existingSignatures, existingScenarioIds };
  }

  for (const item of existingCases) {
    if (!isRecord(item)) continue;
    const directId = cleanText(item.scenario_id).toUpperCase();
    if (directId) existingScenarioIds.add(directId);

    const covers = Array.isArray(item.covers)
      ? item.covers
      : (cleanText(item.covers) ? [item.covers] : []);
    for (const ref of covers) {
      const normalized = cleanText(ref).toUpperCase();
      if (normalized) existingScenarioIds.add(normalized);
    }

    if (item.feature_id && item.method) {
      const sig = buildScenarioSignature(item);
      if (sig) existingSignatures.add(sig);
    }
  }

  return { existingSignatures, existingScenarioIds };
}

export function deduplicateScenarios(scenarios = [], existingCases = []) {
  const list = Array.isArray(scenarios) ? scenarios.filter(isRecord) : [];
  const { existingSignatures, existingScenarioIds } = collectExistingKeys(existingCases);
  const seenSignatures = new Set();
  const seenScenarioIds = new Set();
  const kept = [];
  const duplicates = [];
  let existingMatchCount = 0;

  for (const scenario of list) {
    const signature = buildScenarioSignature(scenario);
    const scenarioId = cleanText(scenario.scenario_id).toUpperCase();

    const matchesExisting = (scenarioId && existingScenarioIds.has(scenarioId))
      || (signature && existingSignatures.has(signature));
    if (matchesExisting) {
      existingMatchCount += 1;
      duplicates.push({
        scenario_id: scenario.scenario_id || '',
        signature,
        reason: 'matches_existing_case',
      });
      continue;
    }

    const isSelfDuplicate = (signature && seenSignatures.has(signature))
      || (scenarioId && seenScenarioIds.has(scenarioId));
    if (isSelfDuplicate) {
      duplicates.push({
        scenario_id: scenario.scenario_id || '',
        signature,
        reason: 'duplicate_generated_scenario',
      });
      continue;
    }

    if (signature) seenSignatures.add(signature);
    if (scenarioId) seenScenarioIds.add(scenarioId);
    kept.push(scenario);
  }

  return {
    scenarios: kept,
    duplicates,
    stats: {
      input_count: list.length,
      kept_count: kept.length,
      duplicate_count: duplicates.length,
      existing_match_count: existingMatchCount,
    },
  };
}
