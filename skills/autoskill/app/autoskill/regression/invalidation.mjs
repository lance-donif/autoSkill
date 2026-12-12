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

function normalizeTokenSet(values, transform = (v) => cleanText(v).toLowerCase()) {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const out = new Set();
  for (const item of items) {
    if (item && typeof item === 'object') {
      const raw = item.id ?? item.name ?? item.endpoint ?? item.selector ?? item.route ?? item.feature ?? '';
      const token = transform(raw);
      if (token) out.add(token);
      continue;
    }
    const token = transform(item);
    if (token) out.add(token);
  }
  return out;
}

function caseIdOf(caseObj, index) {
  return cleanText(caseObj?.case_id ?? caseObj?.id) || `case_${index + 1}`;
}

function extractCaseFeatures(caseObj) {
  const raw = [
    caseObj?.feature,
    caseObj?.feature_id,
    caseObj?.module,
    ...(Array.isArray(caseObj?.features) ? caseObj.features : []),
  ];
  return normalizeTokenSet(raw);
}

function extractCaseRoutes(caseObj) {
  const automation = caseObj?.extensions?.automation;
  const raw = [
    caseObj?.route,
    caseObj?.url,
    caseObj?.start_url,
    automation?.start_url,
    ...(Array.isArray(caseObj?.routes) ? caseObj.routes : []),
  ];
  return normalizeTokenSet(raw, (v) => normalizePath(v).toLowerCase());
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
    for (const step of list) {
      if (!step || typeof step !== 'object') continue;
      for (const field of ['selector', 'target', 'testid', 'data_testid', 'control_id', 'locator']) {
        const token = cleanText(step[field]).toLowerCase();
        if (token) controls.add(token);
      }
    }
  }
  return controls;
}

function extractCaseContracts(caseObj) {
  const raw = [
    caseObj?.api,
    caseObj?.endpoint,
    caseObj?.contract,
    caseObj?.http?.url,
    caseObj?.http?.path,
    caseObj?.request?.url,
    caseObj?.request?.path,
    caseObj?.extensions?.automation?.http?.url,
    caseObj?.extensions?.http?.url,
    ...(Array.isArray(caseObj?.apis) ? caseObj.apis : []),
    ...(Array.isArray(caseObj?.contracts) ? caseObj.contracts : []),
  ];
  return normalizeTokenSet(raw, (v) => normalizePath(v).toLowerCase());
}

function buildDiffSets(inventoryDiff = {}) {
  const current = inventoryDiff?.current_inventory ?? null;
  return {
    removedFeatures: normalizeTokenSet([...(inventoryDiff?.removed_features ?? []), ...(inventoryDiff?.deleted_features ?? [])]),
    changedFeatures: normalizeTokenSet([...(inventoryDiff?.changed_features ?? []), ...(inventoryDiff?.modified_features ?? [])]),
    removedRoutes: normalizeTokenSet([...(inventoryDiff?.removed_routes ?? []), ...(inventoryDiff?.deleted_routes ?? [])], (v) => normalizePath(v).toLowerCase()),
    changedRoutes: normalizeTokenSet([...(inventoryDiff?.changed_routes ?? []), ...(inventoryDiff?.modified_routes ?? [])], (v) => normalizePath(v).toLowerCase()),
    removedControls: normalizeTokenSet([...(inventoryDiff?.removed_controls ?? []), ...(inventoryDiff?.deleted_controls ?? [])]),
    changedControls: normalizeTokenSet([...(inventoryDiff?.changed_controls ?? []), ...(inventoryDiff?.modified_controls ?? [])]),
    removedContracts: normalizeTokenSet(
      [...(inventoryDiff?.removed_contracts ?? []), ...(inventoryDiff?.deleted_contracts ?? []), ...(inventoryDiff?.removed_apis ?? [])],
      (v) => normalizePath(v).toLowerCase(),
    ),
    changedContracts: normalizeTokenSet(
      [...(inventoryDiff?.changed_contracts ?? []), ...(inventoryDiff?.modified_contracts ?? []), ...(inventoryDiff?.changed_apis ?? [])],
      (v) => normalizePath(v).toLowerCase(),
    ),
    currentFeatures: current?.features ? normalizeTokenSet(current.features) : null,
    currentRoutes: current?.routes ? normalizeTokenSet(current.routes, (v) => normalizePath(v).toLowerCase()) : null,
    currentControls: current?.controls ? normalizeTokenSet(current.controls) : null,
    currentContracts: current?.contracts ? normalizeTokenSet(current.contracts, (v) => normalizePath(v).toLowerCase()) : null,
  };
}

function collectObsoleteReasons(refs, diff) {
  const reasons = [];
  for (const feature of refs.features) {
    if (diff.removedFeatures.has(feature)) reasons.push(`removed_feature:${feature}`);
    else if (diff.currentFeatures && diff.currentFeatures.size > 0 && !diff.currentFeatures.has(feature)) {
      reasons.push(`missing_feature:${feature}`);
    }
  }
  for (const route of refs.routes) {
    if (diff.removedRoutes.has(route)) reasons.push(`removed_route:${route}`);
    else if (diff.currentRoutes && diff.currentRoutes.size > 0 && !diff.currentRoutes.has(route)) {
      reasons.push(`missing_route:${route}`);
    }
  }
  if (refs.contracts.size > 0) {
    const removedHits = [...refs.contracts].filter(
      (contract) => diff.removedContracts.has(contract)
        || (diff.currentContracts && diff.currentContracts.size > 0 && !diff.currentContracts.has(contract)),
    );
    if (removedHits.length === refs.contracts.size) {
      for (const hit of removedHits) reasons.push(`removed_contract:${hit}`);
    }
  }
  return reasons;
}

function collectRepairReasons(refs, diff) {
  const reasons = [];
  for (const control of refs.controls) {
    if (diff.removedControls.has(control)) reasons.push(`removed_control:${control}`);
    else if (diff.changedControls.has(control)) reasons.push(`changed_control:${control}`);
    else if (diff.currentControls && diff.currentControls.size > 0 && !diff.currentControls.has(control)) {
      reasons.push(`missing_control:${control}`);
    }
  }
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

    const obsoleteReasons = collectObsoleteReasons(refs, diff);
    let status = INVALIDATION_STATUS.VALID_FOR_REPLAY;
    let reasons = [];

    if (obsoleteReasons.length > 0 || caseObj.obsolete === true) {
      status = INVALIDATION_STATUS.OBSOLETE;
      reasons = obsoleteReasons.length > 0 ? obsoleteReasons : ['marked_obsolete'];
    } else {
      const repairReasons = collectRepairReasons(refs, diff);
      if (repairReasons.length > 0 || caseObj.needs_repair === true) {
        status = INVALIDATION_STATUS.NEEDS_REPAIR;
        reasons = repairReasons.length > 0 ? repairReasons : ['marked_needs_repair'];
      }
    }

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
