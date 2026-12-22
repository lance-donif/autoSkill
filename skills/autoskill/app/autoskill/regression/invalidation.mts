// Detect stale or invalidated cases when underlying inventory features, controls, or contracts change.
import { caseIdOf, cleanText, isRecord, normalizePath, type UnknownRecord } from './shared.mts';

export const INVALIDATION_STATUS = Object.freeze({
  VALID_FOR_REPLAY: 'valid_for_replay',
  NEEDS_REPAIR: 'needs_repair',
  OBSOLETE: 'obsolete',
} as const);

export type InvalidationStatus = (typeof INVALIDATION_STATUS)[keyof typeof INVALIDATION_STATUS];

export interface CaseInvalidationEntry {
  case_id: string;
  status: InvalidationStatus;
  reasons: string[];
}

export interface CaseInvalidationRecord extends CaseInvalidationEntry {
  case: UnknownRecord;
}

export interface InvalidationReport {
  valid_for_replay: CaseInvalidationRecord[];
  needs_repair: CaseInvalidationRecord[];
  obsolete: CaseInvalidationRecord[];
  by_case_id: Record<string, CaseInvalidationEntry>;
  summary: {
    total: number;
    valid_for_replay: number;
    needs_repair: number;
    obsolete: number;
  };
}

interface CaseReferences {
  features: Set<string>;
  routes: Set<string>;
  controls: Set<string>;
  contracts: Set<string>;
}

interface InventoryDiffSets {
  removedFeatures: Set<string>;
  changedFeatures: Set<string>;
  removedRoutes: Set<string>;
  changedRoutes: Set<string>;
  removedControls: Set<string>;
  changedControls: Set<string>;
  removedContracts: Set<string>;
  changedContracts: Set<string>;
  currentFeatures: Set<string> | null;
  currentRoutes: Set<string> | null;
  currentControls: Set<string> | null;
  currentContracts: Set<string> | null;
}

type TokenTransform = (v: unknown) => string;

function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function extractObjectToken(item: UnknownRecord): unknown {
  return item.id ?? item.name ?? item.endpoint ?? item.selector ?? item.value ?? item.route ?? item.feature ?? '';
}

function normalizeTokenSet(
  values: unknown,
  transform: TokenTransform = (v) => cleanText(v).toLowerCase(),
): Set<string> {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const out = new Set<string>();
  for (const item of items) {
    const raw = isRecord(item) ? extractObjectToken(item) : item;
    const token = transform(raw);
    if (token) out.add(token);
  }
  return out;
}

function extractCaseFeatures(caseObj: UnknownRecord): Set<string> {
  const extensions = asRecord(caseObj.extensions);
  return normalizeTokenSet([
    caseObj.feature,
    caseObj.feature_id,
    extensions?.feature_id,
    caseObj.module,
    ...asArray(caseObj.features),
  ]);
}

function extractCaseRoutes(caseObj: UnknownRecord): Set<string> {
  const extensions = asRecord(caseObj.extensions);
  const automation = asRecord(extensions?.automation);
  return normalizeTokenSet(
    [
      caseObj.route,
      caseObj.url,
      caseObj.start_url,
      automation?.start_url,
      ...asArray(caseObj.routes),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
}

function collectStepControlTokens(step: unknown, controls: Set<string>): void {
  if (!isRecord(step)) return;
  for (const field of ['selector', 'target', 'testid', 'data_testid', 'control_id', 'locator'] as const) {
    const token = cleanText(step[field]).toLowerCase();
    if (token) controls.add(token);
  }
  const locators = asArray(step.locators);
  for (const loc of locators) {
    const token = cleanText(asRecord(loc)?.value).toLowerCase();
    if (token) controls.add(token);
  }
}

function extractCaseControls(caseObj: UnknownRecord): Set<string> {
  const controls = new Set<string>();
  const direct = asArray(caseObj.controls);
  for (const item of direct) {
    const rec = asRecord(item);
    const token = cleanText(rec ? (rec.id ?? rec.selector ?? rec.testid) : item).toLowerCase();
    if (token) controls.add(token);
  }
  const extensions = asRecord(caseObj.extensions);
  const automation = asRecord(extensions?.automation);
  const stepLists = [
    asArray(automation?.actions),
    asArray(automation?.assertions),
    asArray(caseObj.actions),
  ];
  for (const list of stepLists) {
    for (const step of list) {
      collectStepControlTokens(step, controls);
    }
  }
  return controls;
}

function extractCaseContracts(caseObj: UnknownRecord): Set<string> {
  const http = asRecord(caseObj.http);
  const request = asRecord(caseObj.request);
  const extensions = asRecord(caseObj.extensions);
  const automation = asRecord(extensions?.automation);
  const automationHttp = asRecord(automation?.http);
  const extHttp = asRecord(extensions?.http);
  return normalizeTokenSet(
    [
      caseObj.api,
      caseObj.endpoint,
      caseObj.contract,
      caseObj.path,
      http?.url,
      http?.path,
      request?.url,
      request?.path,
      automationHttp?.url,
      extHttp?.url,
      ...asArray(caseObj.apis),
      ...asArray(caseObj.contracts),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
}

function unwrapInventoryDiff(inventoryDiff: unknown): UnknownRecord {
  if (!isRecord(inventoryDiff)) return {};
  if (isRecord(inventoryDiff.diff)) return inventoryDiff.diff;
  return inventoryDiff;
}

function pickDiffTokens(diff: UnknownRecord, keys: readonly string[], transform?: TokenTransform): Set<string> {
  const merged: unknown[] = [];
  for (const key of keys) {
    const list = diff[key];
    if (Array.isArray(list)) merged.push(...list);
  }
  return normalizeTokenSet(merged, transform);
}

function optionalCurrentSet(
  current: UnknownRecord | null,
  key: string,
  transform?: TokenTransform,
): Set<string> | null {
  const value = current?.[key];
  return value ? normalizeTokenSet(value, transform) : null;
}

function buildDiffSets(rawInput: unknown = {}): InventoryDiffSets {
  const diff = unwrapInventoryDiff(rawInput);
  const current = asRecord(diff.current_inventory);
  const pathLower: TokenTransform = (v) => normalizePath(v).toLowerCase();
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

function collectSetAbsenceReasons(
  tokens: Set<string>,
  removedSet: Set<string>,
  currentSet: Set<string> | null,
  removedPrefix: string,
  missingPrefix: string,
): string[] {
  const reasons: string[] = [];
  for (const token of tokens) {
    if (removedSet.has(token)) reasons.push(`${removedPrefix}:${token}`);
    else if (currentSet && currentSet.size > 0 && !currentSet.has(token)) {
      reasons.push(`${missingPrefix}:${token}`);
    }
  }
  return reasons;
}

function collectObsoleteReasons(refs: CaseReferences, diff: InventoryDiffSets): string[] {
  const reasons = [
    ...collectSetAbsenceReasons(refs.features, diff.removedFeatures, diff.currentFeatures, 'removed_feature', 'missing_feature'),
    ...collectSetAbsenceReasons(refs.routes, diff.removedRoutes, diff.currentRoutes, 'removed_route', 'missing_route'),
  ];
  if (refs.contracts.size > 0) {
    const removedHits = [...refs.contracts].filter(
      (c) => diff.removedContracts.has(c) || (diff.currentContracts !== null && diff.currentContracts.size > 0 && !diff.currentContracts.has(c)),
    );
    if (removedHits.length === refs.contracts.size) {
      for (const hit of removedHits) {
        reasons.push(`removed_contract:${hit}`);
      }
    }
  }
  return reasons;
}

function collectControlRepairReasons(controls: Set<string>, diff: InventoryDiffSets): string[] {
  const reasons: string[] = [];
  for (const control of controls) {
    if (diff.removedControls.has(control)) reasons.push(`removed_control:${control}`);
    else if (diff.changedControls.has(control)) reasons.push(`changed_control:${control}`);
    else if (diff.currentControls && diff.currentControls.size > 0 && !diff.currentControls.has(control)) {
      reasons.push(`missing_control:${control}`);
    }
  }
  return reasons;
}

function collectRepairReasons(refs: CaseReferences, diff: InventoryDiffSets): string[] {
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

function classifySingleCase(
  caseObj: UnknownRecord,
  refs: CaseReferences,
  diff: InventoryDiffSets,
): { status: InvalidationStatus; reasons: string[] } {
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

export function detectInvalidatedCases(cases: unknown = [], inventoryDiff: unknown = {}): InvalidationReport {
  const list = Array.isArray(cases) ? cases : [];
  const diff = buildDiffSets(inventoryDiff);
  const validForReplay: CaseInvalidationRecord[] = [];
  const needsRepair: CaseInvalidationRecord[] = [];
  const obsolete: CaseInvalidationRecord[] = [];
  const byCaseId: Record<string, CaseInvalidationEntry> = {};

  for (let i = 0; i < list.length; i += 1) {
    const caseObj = list[i];
    if (!isRecord(caseObj)) continue;
    const caseId = caseIdOf(caseObj, i);
    const refs: CaseReferences = {
      features: extractCaseFeatures(caseObj),
      routes: extractCaseRoutes(caseObj),
      controls: extractCaseControls(caseObj),
      contracts: extractCaseContracts(caseObj),
    };
    const { status, reasons } = classifySingleCase(caseObj, refs, diff);
    const record: CaseInvalidationRecord = { case_id: caseId, status, reasons, case: caseObj };
    byCaseId[caseId] = { case_id: caseId, status, reasons };
    if (status === INVALIDATION_STATUS.OBSOLETE) obsolete.push(record);
    else if (status === INVALIDATION_STATUS.NEEDS_REPAIR) needsRepair.push(record);
    else {
      validForReplay.push(record);
    }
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
