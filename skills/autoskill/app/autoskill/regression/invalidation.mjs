// Detect stale or invalidated cases when underlying inventory features, controls, or contracts change.

export const INVALIDATION_STATUS = Object.freeze({
  VALID_FOR_REPLAY: 'valid_for_replay',
  NEEDS_REPAIR: 'needs_repair',
  OBSOLETE: 'obsolete',
});

function cleanText(value) {
  return String(value ?? '').trim();
}

function normalizePath(value) {
  const raw = cleanText(value).replaceAll('\\', '/');
  if (!raw) return '';
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split(/[?#]/, 1)[0];
  return withoutQuery.replace(/\/+$/, '') || '/';
}

function extractObjectToken(item) {
  return item.id ?? item.name ?? item.endpoint ?? item.selector ?? item.value ?? item.route ?? item.feature ?? '';
}

function normalizeTokenSet(values, transform = (v) => cleanText(v).toLowerCase()) {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const out = new Set();
  for (const item of items) {
    const raw = item && typeof item === 'object' ? extractObjectToken(item) : item;
    const token = transform(raw);
    if (token) out.add(token);
  }
  return out;
}

function caseIdOf(caseObj, index) {
  return cleanText(caseObj?.case_id ?? caseObj?.id) || `case_${index + 1}`;
}

function extractCaseFeatures(caseObj) {
  return normalizeTokenSet([
    caseObj?.feature,
    caseObj?.feature_id,
    caseObj?.extensions?.feature_id,
    caseObj?.module,
    ...(Array.isArray(caseObj?.features) ? caseObj.features : []),
  ]);
}

function extractCaseRoutes(caseObj) {
  const automation = caseObj?.extensions?.automation;
  return normalizeTokenSet(
    [
      caseObj?.route,
      caseObj?.url,
      caseObj?.start_url,
      automation?.start_url,
      ...(Array.isArray(caseObj?.routes) ? caseObj.routes : []),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
}

function collectStepControlTokens(step, controls) {
  if (!step || typeof step !== 'object') return;
  for (const field of ['selector', 'target', 'testid', 'data_testid', 'control_id', 'locator']) {
    const token = cleanText(step[field]).toLowerCase();
    if (token) controls.add(token);
  }
  const locators = Array.isArray(step.locators) ? step.locators : [];
  for (const loc of locators) {
    const token = cleanText(loc?.value).toLowerCase();
    if (token) controls.add(token);
  }
}

function extractCaseControls(caseObj) {
  const controls = new Set();
  const direct = Array.isArray(caseObj?.controls) ? caseObj.controls : [];
  for (const item of direct) {
    const token = cleanText(typeof item === 'object' ? (item.id ?? item.selector ?? item.testid) : item).toLowerCase();
    if (token) controls.add(token);
  }
  const automation = caseObj?.extensions?.automation;
  const stepLists = [
    Array.isArray(automation?.actions) ? automation.actions : [],
    Array.isArray(automation?.assertions) ? automation.assertions : [],
    Array.isArray(caseObj?.actions) ? caseObj.actions : [],
  ];
  for (const list of stepLists) {
    for (const step of list) collectStepControlTokens(step, controls);
  }
  return controls;
}

function extractCaseContracts(caseObj) {
  return normalizeTokenSet(
    [
      caseObj?.api,
      caseObj?.endpoint,
      caseObj?.contract,
      caseObj?.path,
      caseObj?.http?.url,
      caseObj?.http?.path,
      caseObj?.request?.url,
      caseObj?.request?.path,
      caseObj?.extensions?.automation?.http?.url,
      caseObj?.extensions?.http?.url,
      ...(Array.isArray(caseObj?.apis) ? caseObj.apis : []),
      ...(Array.isArray(caseObj?.contracts) ? caseObj.contracts : []),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
}

function unwrapInventoryDiff(inventoryDiff) {
  if (!inventoryDiff || typeof inventoryDiff !== 'object') return {};
  if (inventoryDiff.diff && typeof inventoryDiff.diff === 'object') return inventoryDiff.diff;
  return inventoryDiff;
}

function pickDiffTokens(diff, keys, transform) {
  const merged = [];
  for (const key of keys) {
    const list = diff?.[key];
    if (Array.isArray(list)) merged.push(...list);
  }
  return normalizeTokenSet(merged, transform);
}

function optionalCurrentSet(current, key, transform) {
  const value = current?.[key];
  return value ? normalizeTokenSet(value, transform) : null;
}

function buildDiffSets(rawInput = {}) {
  const diff = unwrapInventoryDiff(rawInput);
  const current = diff?.current_inventory ?? null;
  const pathLower = (v) => normalizePath(v).toLowerCase();
  return {
    removedFeatures: pickDiffTokens(diff, ['removed_features', 'deleted_features']),
    changedFeatures: pickDiffTokens(diff, ['changed_features', 'modified_features']),
    removedRoutes: pickDiffTokens(diff, ['removed_routes', 'deleted_routes'], pathLower),
    changedRoutes: pickDiffTokens(diff, ['changed_routes', 'modified_routes'], pathLower),
    removedControls: pickDiffTokens(diff, ['removed_controls', 'deleted_controls']),
    changedControls: pickDiffTokens(diff, ['changed_controls', 'modified_controls']),
    removedContracts: pickDiffTokens(diff, ['removed_contracts', 'deleted_contracts', 'removed_apis'], pathLower),
    changedContracts: pickDiffTokens(diff, ['changed_contracts', 'modified_contracts', 'changed_apis'], pathLower),
    currentFeatures: optionalCurrentSet(current, 'features'),
    currentRoutes: optionalCurrentSet(current, 'routes', pathLower),
    currentControls: optionalCurrentSet(current, 'controls'),
    currentContracts: optionalCurrentSet(current, 'contracts', pathLower),
  };
}

function collectSetAbsenceReasons(tokens, removedSet, currentSet, removedPrefix, missingPrefix) {
  const reasons = [];
  for (const token of tokens) {
    if (removedSet.has(token)) reasons.push(`${removedPrefix}:${token}`);
    else if (currentSet && currentSet.size > 0 && !currentSet.has(token)) {
      reasons.push(`${missingPrefix}:${token}`);
    }
  }
  return reasons;
}

function collectObsoleteReasons(refs, diff) {
  const reasons = [
    ...collectSetAbsenceReasons(refs.features, diff.removedFeatures, diff.currentFeatures, 'removed_feature', 'missing_feature'),
    ...collectSetAbsenceReasons(refs.routes, diff.removedRoutes, diff.currentRoutes, 'removed_route', 'missing_route'),
  ];
  if (refs.contracts.size > 0) {
    const removedHits = [...refs.contracts].filter(
      (c) => diff.removedContracts.has(c) || (diff.currentContracts && diff.currentContracts.size > 0 && !diff.currentContracts.has(c)),
    );
    if (removedHits.length === refs.contracts.size) {
      for (const hit of removedHits) reasons.push(`removed_contract:${hit}`);
    }
  }
  return reasons;
}

function collectControlRepairReasons(controls, diff) {
  const reasons = [];
  for (const control of controls) {
    if (diff.removedControls.has(control)) reasons.push(`removed_control:${control}`);
    else if (diff.changedControls.has(control)) reasons.push(`changed_control:${control}`);
    else if (diff.currentControls && diff.currentControls.size > 0 && !diff.currentControls.has(control)) {
      reasons.push(`missing_control:${control}`);
    }
  }
  return reasons;
}

function collectRepairReasons(refs, diff) {
  const reasons = collectControlRepairReasons(refs.controls, diff);
  for (const contract of refs.contracts) {
    if (diff.removedContracts.has(contract)) reasons.push(`partial_removed_contract:${contract}`);
    else if (diff.changedContracts.has(contract)) reasons.push(`changed_contract:${contract}`);
  }
  for (const feature of refs.features) {
    if (diff.changedFeatures.has(feature)) reasons.push(`changed_feature:${feature}`);
  }
  for (const route of refs.routes) {
    if (diff.changedRoutes.has(route)) reasons.push(`changed_route:${route}`);
  }
  return reasons;
}

function classifySingleCase(caseObj, refs, diff) {
  const obsoleteReasons = collectObsoleteReasons(refs, diff);
  if (obsoleteReasons.length > 0 || caseObj.obsolete === true) {
    return {
      status: INVALIDATION_STATUS.OBSOLETE,
      reasons: obsoleteReasons.length > 0 ? obsoleteReasons : ['marked_obsolete'],
    };
  }
  const repairReasons = collectRepairReasons(refs, diff);
  if (repairReasons.length > 0 || caseObj.needs_repair === true) {
    return {
      status: INVALIDATION_STATUS.NEEDS_REPAIR,
      reasons: repairReasons.length > 0 ? repairReasons : ['marked_needs_repair'],
    };
  }
  return { status: INVALIDATION_STATUS.VALID_FOR_REPLAY, reasons: [] };
}

export function detectInvalidatedCases(cases = [], inventoryDiff = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const diff = buildDiffSets(inventoryDiff);
  const validForReplay = [];
  const needsRepair = [];
  const obsolete = [];
  const byCaseId = {};

  for (let i = 0; i < list.length; i += 1) {
    const caseObj = list[i];
    if (!caseObj || typeof caseObj !== 'object') continue;
    const caseId = caseIdOf(caseObj, i);
    const refs = {
      features: extractCaseFeatures(caseObj),
      routes: extractCaseRoutes(caseObj),
      controls: extractCaseControls(caseObj),
      contracts: extractCaseContracts(caseObj),
    };
    const { status, reasons } = classifySingleCase(caseObj, refs, diff);
    const record = { case_id: caseId, status, reasons, case: caseObj };
    byCaseId[caseId] = { case_id: caseId, status, reasons };
    if (status === INVALIDATION_STATUS.OBSOLETE) obsolete.push(record);
    else if (status === INVALIDATION_STATUS.NEEDS_REPAIR) needsRepair.push(record);
    else validForReplay.push(record);
  }

  return {
    valid_for_replay: validForReplay,
    needs_repair: needsRepair,
    obsolete,
    by_case_id: byCaseId,
    summary: {
      total: validForReplay.length + needsRepair.length + obsolete.length,
      valid_for_replay: validForReplay.length,
      needs_repair: needsRepair.length,
      obsolete: obsolete.length,
    },
  };
}
