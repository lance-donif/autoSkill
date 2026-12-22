// Capture task-scoped report facts independently of spreadsheet templates.
import { textOrEmpty } from './core/text.mts';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import * as candidatePublication from './candidate-publication-core.mts';
import { loginAccount } from './case-document.mts';
import { crudCoverage } from './control-playbooks.mts';
import { buildStructuredEvidence, evaluateCoverageEngine } from './coverage/index.mts';
import { store as storeDataRef } from './data-refs.mts';
import { one, rows as queryRows } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { isFile, isRecord, readJsonStrict, sha256File } from './files.mts';
import {
  buildComponentEpBvaTable,
  buildPageEpBvaGapManifest,
  type ControlCardInput,
} from './inventory/ep-bva-card.mts';
import * as inventoryMod from './inventory/index.mts';
import { localPath, workspace } from './paths.mts';
import { readRequirementRecords } from './project-files.mts';
import * as projects from './projects.mts';
import { isStalePublishedResult, latestPublishedResults } from './published-case-results.mts';
import * as ir from './replay/ir.mts';
import * as runtimeLog from './runtime-log.mts';
import { caseOutcome } from './case-outcome.mts';
import { observeStamp, stampsUnchanged } from './stamp-utils.mts';

export type ReportStatus = 'NotRun' | 'Pass' | 'Fail';
export type ConclusionStatus = 'NotRun' | 'Pass' | 'Fail' | 'Blocked' | 'Unverified';

export interface ProjectInfo {
  id: string;
  name: string;
  base_url: string;
  start_url: string;
}

export interface CaseExtensions {
  design_binding?: { candidate_hash?: string; [key: string]: unknown };
  automation?: { start_url?: string; [key: string]: unknown };
  recording_result?: { status?: string; reason?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface CaseDefinition {
  id: string;
  title?: string;
  name?: string;
  kind?: string;
  module?: string;
  requirement_ids?: string[];
  expected_case_content_hash?: string;
  bound_case_content_hash?: string;
  candidate_hash?: string;
  bound_case_id?: string;
  force_conclusion?: string;
  extensions?: CaseExtensions;
  [key: string]: unknown;
}

export interface ResultDetail {
  business_status?: string;
  execution_blocker?: unknown;
  assertions?: unknown[];
  account?: unknown;
  load_iteration?: number | null;
  [key: string]: unknown;
}

export interface ResultRow {
  id?: number | string;
  run_id: string;
  case_id: string;
  case_title?: string;
  status?: string;
  category?: string;
  reason?: string;
  detail?: ResultDetail | string | null;
  prerequisite?: boolean | number;
  run_trigger?: string;
  started_at?: string;
  finished_at?: string;
  expected_case_content_hash?: string;
  bound_case_content_hash?: string;
  candidate_hash?: string;
  bound_case_id?: string;
  stale_evidence?: boolean;
  evidence_valid?: boolean;
  replay?: unknown;
  [key: string]: unknown;
}

export interface RunRow {
  id: string;
  project_id: string;
  status: string;
  family?: string;
  engine?: string;
  trigger?: string;
  session_id?: string;
  task_id?: string;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  reason?: string;
  total?: number;
  done?: number;
  input_hash?: string;
  input_manifest?: string;
  environment_id?: string;
  environment_name?: string;
  account_id?: string;
  account_label?: string;
  case_ids?: string | string[];
  [key: string]: unknown;
}

export interface AccountInfo {
  mode?: string;
  account_id?: string;
  id?: string;
  label?: string;
  username?: string;
  platform_id?: string;
  platform_name?: string;
  [key: string]: unknown;
}

export interface ReportCaseItem {
  definition: CaseDefinition;
  result: ResultRow | null;
  run_id?: string;
  case_id?: string;
  evidence_valid: boolean;
  stale_evidence?: boolean;
  evidence_deleted?: boolean;
  note?: string;
  resolved_module?: string;
  expected_case_content_hash?: string;
  bound_case_content_hash?: string;
  candidate_hash?: string;
  candidate?: unknown;
  replay?: unknown;
  manual_mark?: boolean;
  manual_status?: string;
  force_pass?: boolean;
  force_conclusion?: string;
  execution_blocked?: boolean;
  historical_result?: { status?: string; business_status?: string; [key: string]: unknown } | null;
  recording_result?: { status?: string; reason?: string; [key: string]: unknown } | null;
  environment?: string[];
  evidence_directory?: unknown;
  account?: AccountInfo | string | null;
  scenario_ids?: string[];
  [key: string]: unknown;
}

export interface LogicalCaseGroup {
  key: string;
  definition_hash: string;
  definition: CaseDefinition;
  items: ReportCaseItem[];
  resolved_module?: string;
  status: ReportStatus;
  conclusion_status: ConclusionStatus;
  has_historical_failure: boolean;
  first_status: ReportStatus;
  final_status: ReportStatus;
  final_conclusion_status: ConclusionStatus;
  structured_evidence: unknown;
  run_ids: string[];
  original_business_path?: string[];
  [key: string]: unknown;
}

export interface SnapshotSources {
  start_url?: string;
  load?: unknown;
  execution_environment?: {
    environment_name?: string;
    environment_id?: string;
    base_url?: string;
    engine?: string;
    node?: unknown;
    python?: unknown;
    account?: AccountInfo | null;
    [key: string]: unknown;
  };
  inventory?: unknown;
  scope?: unknown;
  design?: unknown;
  requirements?: unknown;
  out_of_scope?: unknown;
  [key: string]: unknown;
}

export interface ReportSnapshot {
  schema: number;
  kind: string;
  task_id: string;
  project_id: string;
  project: ProjectInfo;
  title: string;
  status: string;
  session_id?: string;
  run_ids: string[];
  cases: ReportCaseItem[];
  results: ResultRow[];
  sources?: SnapshotSources;
  component_table?: unknown[];
  notes: string[];
  environment?: string[];
  coverage?: Record<string, unknown>;
  inventory?: unknown;
  scope?: unknown;
  design?: unknown;
  requirements?: unknown;
  out_of_scope?: unknown;
  replays?: unknown;
  crud?: { modules: unknown; reason: string };
  blocker?: { category: string; reason: string };
  metadata: Record<string, unknown>;
}

export interface CaseProblem {
  group: LogicalCaseGroup;
  failing: Array<[ReportCaseItem, string]>;
  kinds: string[];
  resolved: boolean;
  product: boolean;
  is_product_bug: boolean;
}

export interface RepairCase {
  case_id: string;
  title: string;
  kinds: string[];
  blocked: boolean;
  reason: string;
}

export interface IstqbSummary {
  total: number;
  executed: number;
  passed: number;
  failed: number;
  blocked: number;
  unverified: number;
  not_run: number;
  strictly_not_run: number;
  all_passed: boolean;
  conclusion: string;
}

export interface TaskSummaryIssue {
  case_id: string;
  status: ConclusionStatus;
  blocked: boolean;
  unverified: boolean;
  reason: string;
  run_ids: string[];
}

export interface TaskSummary {
  cases: number;
  execution_rows: number;
  counts: Record<ReportStatus, number>;
  istqb: IstqbSummary;
  total: number;
  executed: number;
  passed: number;
  failed: number;
  blocked: number;
  unverified: number;
  not_run: number;
  conclusion: string;
  accounts: string[];
  account: string;
  repair_cases: RepairCase[];
  issues: TaskSummaryIssue[];
  coverage: unknown;
  run_ids: string[];
  environment: string[];
}

interface StructuredEvidenceResult {
  execution_status?: string;
  assertion_verified?: boolean;
  stale_evidence?: boolean;
  structured?: unknown;
  [key: string]: unknown;
}

function urlOrigin(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return new URL(value.trim()).origin;
  } catch {
    return '';
  }
}

function formatTargetUrl(startUrl: unknown, baseUrl: unknown, projectId = ''): string {
  const cleanStart = typeof startUrl === 'string' ? startUrl.trim() : '';
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const startOrigin = urlOrigin(cleanStart);
  const baseOrigin = urlOrigin(cleanBase);
  if (cleanStart && cleanBase && startOrigin && baseOrigin && startOrigin !== baseOrigin) {
    runtimeLog.warn('config', 'config.base_url_mismatch', {
      project_id: projectId,
      meta: { start_url: cleanStart, base_url: cleanBase },
    });
    return `${cleanStart}（配置 base_url：${cleanBase} 不一致）`;
  }
  return cleanStart || cleanBase;
}

export const STATUS: Readonly<Record<ReportStatus, string>> = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });
export const CONCLUSION_STATUS: Readonly<Record<ConclusionStatus, string>> = Object.freeze({
  NotRun: '未执行',
  Pass: '通过',
  Fail: '失败',
  Blocked: '受阻',
  Unverified: '未验证',
});
export const OUTCOME_STATUS: Readonly<Record<string, ReportStatus>> = Object.freeze({ not_run: 'NotRun', pass: 'Pass', fail: 'Fail' });

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value === 'string') return JSON.parse(value) as T;
  return value !== null && value !== undefined ? (value as T) : fallback;
}

function resolveRequirementModuleMap(projectId: string, root: string): Map<string, string> {
  if (!projectId) return new Map<string, string>();
  try {
    const records = readRequirementRecords(projects.path(projectId, root));
    const map = new Map<string, string>();
    for (const rec of Array.isArray(records) ? records : []) {
      const r = isRecord(rec) ? rec : {};
      const id = textOrEmpty(r.id ?? r.req_id ?? r.requirement_id).trim();
      const mod = String(r.module || '').trim();
      if (id && mod && mod !== '未分组') map.set(id, mod);
    }
    return map;
  } catch {
    return new Map<string, string>();
  }
}

function inferModuleFromRequirements(caseObj: CaseDefinition | null | undefined, reqModuleMap: Map<string, string>): string {
  const current = String(caseObj?.module || '').trim();
  if (current && current !== '未分组') return current;
  const reqIds = Array.isArray(caseObj?.requirement_ids) ? caseObj.requirement_ids : [];
  for (const rid of reqIds) {
    const found = reqModuleMap.get(String(rid || '').trim());
    if (found) return found;
  }
  return current;
}

const TRANSIENT_BINDING_KEYS = new Set([
  'expected_case_content_hash',
  'bound_case_content_hash',
  'candidate_hash',
  'bound_case_id',
]);

function stripTransientDefinitionBinding(definition: CaseDefinition): CaseDefinition {
  if (!isRecord(definition)) return definition;
  let found = false;
  for (const key of TRANSIENT_BINDING_KEYS) {
    if (Object.hasOwn(definition, key)) {
      found = true;
      break;
    }
  }
  if (!found) return definition;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(definition)) {
    if (!TRANSIENT_BINDING_KEYS.has(k)) cleaned[k] = v;
  }
  return cleaned as CaseDefinition;
}

function resolveItemExpectedCaseHash(item: ReportCaseItem | null | undefined, definition: CaseDefinition | null | undefined): string {
  const candidates: unknown[] = [
    item?.expected_case_content_hash,
    item?.bound_case_content_hash,
    item?.candidate_hash,
    item?.result?.expected_case_content_hash,
    item?.result?.bound_case_content_hash,
    item?.result?.candidate_hash,
    item?.result?.case_content_hash,
    definition?.expected_case_content_hash,
    definition?.bound_case_content_hash,
    definition?.candidate_hash,
    definition?.extensions?.design_binding?.candidate_hash,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (item && isRecord(item.candidate)) return String(executionInputs.contentHash(item.candidate));
  return '';
}

export function evaluateItemStructuredEvidence(item: ReportCaseItem | null | undefined): StructuredEvidenceResult {
  const definition: CaseDefinition = item?.definition || { id: 'TC-001' };
  const fallbackId = String(definition.id || 'TC-001');
  if (!item?.result) {
    return buildStructuredEvidence(definition, null, item?.replay ?? null, fallbackId) as unknown as StructuredEvidenceResult;
  }
  const detail = parseJson<ResultDetail>(item.result.detail, {});
  const expectedHash = resolveItemExpectedCaseHash(item, definition);
  const boundCaseId = String(item?.case_id ?? definition?.bound_case_id ?? '').trim();
  const execInput: Record<string, unknown> = {
    ...item.result,
    detail,
    ...(expectedHash ? { expected_case_content_hash: expectedHash } : {}),
    ...(boundCaseId ? { bound_case_id: boundCaseId } : {}),
    evidence_valid: item.evidence_valid !== false,
    stale_evidence: Boolean(item.stale_evidence || item.result.stale_evidence),
  };
  return buildStructuredEvidence(definition, execInput, item?.replay ?? execInput.replay ?? null, fallbackId) as unknown as StructuredEvidenceResult;
}

export function resultStatus(row: ResultRow | null | undefined, options: boolean | { evidenceValid?: boolean; evidence_valid?: boolean } = {}): ReportStatus {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? false);
  const outcome = String(caseOutcome(row, parseJson<ResultDetail>(row?.detail, {}), { evidenceValid }));
  return OUTCOME_STATUS[outcome] ?? 'NotRun';
}

function promoteLocatorList(
  rawList: unknown,
  selectedIndex: unknown,
  promotedLocator: unknown,
): unknown[] | null {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  if (JSON.stringify(rawList).includes('{{')) return null;
  if (
    isRecord(promotedLocator)
    && typeof promotedLocator.by === 'string'
    && ir.LOCATOR_KINDS.includes(promotedLocator.by)
  ) {
    const sig = JSON.stringify(promotedLocator);
    if (JSON.stringify(rawList[0]) === sig) return null;
    const dedupRest = rawList.filter((item) => JSON.stringify(item) !== sig);
    return [structuredClone(promotedLocator), ...dedupRest];
  }
  if (typeof selectedIndex === 'number' && Number.isInteger(selectedIndex) && selectedIndex > 0 && selectedIndex < rawList.length) {
    const winner = rawList[selectedIndex];
    if (winner === undefined) return null;
    const rest = rawList.filter((_, idx) => idx !== selectedIndex);
    return [winner, ...rest];
  }
  return null;
}

function applyRecordedLocatorHeals(caseObj: CaseDefinition, detail: ResultDetail): CaseDefinition | null {
  const rawHeals = detail.healing_actions;
  if (!Array.isArray(rawHeals) || rawHeals.length === 0) return null;
  const heals = rawHeals.filter(
    (h): h is Record<string, unknown> => isRecord(h) && h.kind === 'locator_healed' && !h.setup_case_id,
  );
  if (heals.length === 0) return null;
  const ext = isRecord(caseObj.extensions) ? caseObj.extensions : null;
  const automation = ext && isRecord(ext.automation) ? ext.automation : null;
  if (!automation) return null;
  const nextAuto = structuredClone(automation) as Record<string, unknown>;
  let mutated = false;
  for (const heal of heals) {
    const idx = heal.step_index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) continue;
    const actions = Array.isArray(nextAuto.actions) ? nextAuto.actions : null;
    const assertions = Array.isArray(nextAuto.assertions) ? nextAuto.assertions : null;
    if (heal.scope === 'action' && actions && isRecord(actions[idx])) {
      const step = actions[idx];
      const updated = promoteLocatorList(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    } else if (heal.scope === 'destination' && actions && isRecord(actions[idx])) {
      const step = actions[idx];
      const updated = promoteLocatorList(step.destination, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.destination = updated;
        mutated = true;
      }
    } else if (heal.scope === 'assertion' && assertions && isRecord(assertions[idx])) {
      const step = assertions[idx];
      const updated = promoteLocatorList(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    }
  }
  if (!mutated) return null;
  return {
    ...caseObj,
    extensions: { ...ext, automation: nextAuto },
  };
}

function finiteVersionNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function manifestMatchesAmbientState(
  projectId: string,
  caseObj: CaseDefinition,
  manifest: {
    case_hashes?: Record<string, string>;
    config?: { base_url?: string };
    auth?: { ui_case?: string };
  },
  root: string,
): boolean {
  const curCfg = (projects.config(projectId, root) as Record<string, unknown> | null) ?? {};
  if (String(manifest.config?.base_url ?? '').trim() !== textOrEmpty(curCfg.base_url).trim()) return false;
  const curAuth = (projects.auth(projectId, root) as Record<string, unknown> | null) ?? {};
  if (String(manifest.auth?.ui_case ?? '').trim() !== textOrEmpty(curAuth.ui_case).trim()) return false;
  const activeById = new Map<string, CaseDefinition>();
  for (const active of projects.cases(projectId, { root }) as CaseDefinition[]) {
    if (active?.id) activeById.set(active.id, active);
  }
  for (const [cid, frozenHash] of Object.entries(manifest.case_hashes ?? {})) {
    if (cid === caseObj.id) continue;
    const isDep = (Array.isArray(caseObj.depends_on) && caseObj.depends_on.includes(cid))
      || (Array.isArray(caseObj.extensions?.depends_on) && caseObj.extensions.depends_on.includes(cid));
    if (!isDep) continue;
    const activeDep = activeById.get(cid);
    if (!activeDep || String(executionInputs.contentHash(activeDep)) !== frozenHash) return false;
  }
  return true;
}

function hasCurrentManifestEvidence(
  projectId: string,
  caseObj: CaseDefinition,
  resultRow: ResultRow,
  runRow: RunRow,
  root: string,
): boolean {
  try {
    const expectedCaseHash = String(executionInputs.contentHash(caseObj));
    if (!resultRow.case_content_hash || String(resultRow.case_content_hash) !== expectedCaseHash) {
      return false;
    }
    const detail = parseJson<ResultDetail>(resultRow.detail, {});
    const scopeHash = typeof detail?.case_scope_hash === 'string' ? detail.case_scope_hash.trim() : '';
    if (!scopeHash) return false;
    const ev = new executionInputs.ReplayEvidence(runRow, { root }) as unknown as {
      manifest?: {
        case_hashes?: Record<string, string>;
        scope_hashes?: Record<string, string>;
        config?: { base_url?: string };
        auth?: { ui_case?: string };
        cases?: Record<string, CaseDefinition>;
      };
    };
    const manifest = ev?.manifest;
    if (!manifest) return false;
    if (manifest.case_hashes?.[caseObj.id] !== expectedCaseHash) return false;
    if (manifest.scope_hashes?.[caseObj.id] !== scopeHash) return false;
    return manifestMatchesAmbientState(projectId, caseObj, manifest, root);
  } catch {
    return false;
  }
}

function hasSelfHealedManifestEvidence(
  projectId: string,
  caseObj: CaseDefinition,
  resultRow: ResultRow,
  runRow: RunRow,
  root: string,
): boolean {
  try {
    const detail = parseJson<ResultDetail>(resultRow.detail, {});
    if (detail?.stale_evidence === true) return false;
    const caseDesignVer = finiteVersionNum(caseObj.design_version);
    const rowDesignVer = finiteVersionNum(resultRow.design_version ?? detail?.design_version);
    if (caseDesignVer !== null && rowDesignVer !== null && caseDesignVer > rowDesignVer) return false;
    const extDesignVer = finiteVersionNum(caseObj.extensions?.design_version);
    if (extDesignVer !== null && rowDesignVer !== null && extDesignVer > rowDesignVer) return false;
    const caseRev = finiteVersionNum(caseObj.revision);
    const rowRev = finiteVersionNum(resultRow.case_revision);
    if (caseRev !== null && rowRev !== null && caseRev > rowRev) return false;
    const rowCaseHash = typeof resultRow.case_content_hash === 'string' ? resultRow.case_content_hash.trim() : '';
    const scopeHash = typeof detail?.case_scope_hash === 'string' ? detail.case_scope_hash.trim() : '';
    if (!rowCaseHash || !scopeHash) return false;
    const ev = new executionInputs.ReplayEvidence(runRow, { root }) as unknown as {
      manifest?: {
        case_hashes?: Record<string, string>;
        scope_hashes?: Record<string, string>;
        config?: { base_url?: string };
        auth?: { ui_case?: string };
        cases?: Record<string, CaseDefinition>;
      };
    };
    const manifest = ev?.manifest;
    const frozenCase = manifest?.cases?.[caseObj.id];
    if (!manifest || !frozenCase) return false;
    if (manifest.case_hashes?.[caseObj.id] !== rowCaseHash) return false;
    if (String(executionInputs.contentHash(frozenCase)) !== rowCaseHash) return false;
    if (manifest.scope_hashes?.[caseObj.id] !== scopeHash) return false;
    const healedCase = applyRecordedLocatorHeals(frozenCase, detail);
    if (!healedCase) return false;
    if (String(executionInputs.contentHash(healedCase)) !== String(executionInputs.contentHash(caseObj))) {
      return false;
    }
    if (!manifestMatchesAmbientState(projectId, caseObj, manifest, root)) return false;
    return Boolean(executionInputs.resultEvidence(
      runRow,
      resultRow as unknown as Parameters<typeof executionInputs.resultEvidence>[1],
      frozenCase,
      { root },
    ));
  } catch {
    return false;
  }
}

export function currentCaseItem(
  projectId: string,
  caseObj: CaseDefinition,
  resultRow: ResultRow | null | undefined,
  { root = workspace(), reqModuleMap = null }: { root?: string; reqModuleMap?: Map<string, string> | null } = {},
): ReportCaseItem {
  const map = reqModuleMap ?? resolveRequirementModuleMap(projectId, root);
  const resolvedModule = inferModuleFromRequirements(caseObj, map);
  const preservedRecording = isRecord(caseObj.extensions?.recording_result)
    ? caseObj.extensions.recording_result
    : null;
  const base: ReportCaseItem = {
    definition: caseObj,
    result: null,
    run_id: '',
    evidence_valid: false,
    stale_evidence: false,
    note: '',
    ...(preservedRecording ? { recording_result: preservedRecording } : {}),
    ...(resolvedModule && resolvedModule !== '未分组' ? { resolved_module: resolvedModule } : {}),
  };
  if (!resultRow) return base;
  const runRow = one('SELECT * FROM runs WHERE id = ?', [resultRow.run_id] as never[], root) as RunRow | null;
  let stale = isStalePublishedResult(caseObj, resultRow);
  const resultLike = resultRow as unknown as Parameters<typeof executionInputs.resultScopeCurrent>[2];
  let scopeCurrent = !stale && Boolean(executionInputs.resultScopeCurrent(projectId, caseObj, resultLike, { run: runRow, root }));
  if (!stale && !scopeCurrent && runRow && caseObj?.kind === 'api') {
    const apiCapture = executionInputs.capture(projectId, [caseObj.id], runRow.engine, { apiOnly: true, persist: false, root });
    scopeCurrent = Boolean(executionInputs.resultScopeCurrent(projectId, caseObj, resultLike, { current: apiCapture, run: runRow, root }));
  }
  let valid = Boolean(runRow && executionInputs.resultEvidence(runRow, resultRow as unknown as Parameters<typeof executionInputs.resultEvidence>[1], caseObj, { root }));
  if (!stale && !scopeCurrent && runRow && valid) {
    // Allow cryptographically valid replays when only ambient non-case files (KB/requirements/reconcile) changed.
    scopeCurrent = hasCurrentManifestEvidence(projectId, caseObj, resultRow, runRow, root);
  }
  const healedHash = stale && runRow && typeof resultRow.case_content_hash === 'string' && resultRow.case_content_hash.trim()
    ? resultRow.case_content_hash.trim()
    : '';
  const detailForStale = parseJson<ResultDetail>(resultRow.detail, {});
  const explicitStale = detailForStale?.stale_evidence === true;
  if (stale && !explicitStale && runRow && hasSelfHealedManifestEvidence(projectId, caseObj, resultRow, runRow, root)) {
    // Allow post-run locator_healed promotion only when replaying detail.healing_actions onto the verified frozen case hashes strictly to caseObj.
    stale = false;
    scopeCurrent = true;
    valid = true;
  }
  if (stale || !scopeCurrent) {
    return {
      ...base,
      run_id: resultRow.run_id,
      stale_evidence: true,
      note: '执行输入或用例版本已经变化，需重新回放；旧版本通过证据不能证明当前定义已通过',
    };
  }
  const clearedRow = healedHash
    ? { ...resultRow, stale_evidence: false, expected_case_content_hash: healedHash }
    : resultRow;
  return {
    ...base,
    ...(healedHash ? { expected_case_content_hash: healedHash } : {}),
    result: {
      ...clearedRow,
      run_trigger: resultRow.run_trigger ?? runRow?.trigger ?? '',
      detail: parseJson<ResultDetail>(resultRow.detail, {}),
    },
    run_id: resultRow.run_id,
    evidence_valid: valid,
    note: valid ? '' : '执行证据不足或已变化',
  };
}

function assertNoForcedPassWithoutEvidence(item: ReportCaseItem | null | undefined, hasVerifiedPass: boolean): void {
  const forcedManualPass = Boolean(item?.manual_mark && item?.manual_status === 'Pass');
  const forcedConclusionPass = item?.force_pass === true || item?.force_conclusion === '通过' || item?.definition?.force_conclusion === '通过';
  if ((forcedManualPass || forcedConclusionPass) && !hasVerifiedPass) {
    const cid = item?.definition?.id || '未知用例';
    throw new Error(`正式报告质量门禁拦截：用例 ${cid} 未执行或缺少独立断言证据，禁止标记为「通过」`);
  }
}

export function caseConclusionStatus(item: ReportCaseItem | null | undefined): ConclusionStatus {
  const historical = item?.historical_result || {};
  if (historical.business_status === 'Fail' || historical.status === 'Fail') return 'Fail';
  const reqDeviation = item?.definition?.extensions?.requirement_deviation;
  if (isRecord(reqDeviation) && reqDeviation.flagged === true) return 'Fail';
  const itemReqDeviation = item?.requirement_deviation;
  if (isRecord(itemReqDeviation) && itemReqDeviation.flagged === true) return 'Fail';
  const observed = isRecord(item?.recording_result)
    ? item.recording_result
    : (isRecord(item?.definition?.extensions?.recording_result) ? item.definition.extensions.recording_result : {});
  if (observed.status === 'Fail') return 'Fail';
  if (item?.manual_mark && item.manual_status === 'Fail') return 'Fail';
  if (item?.manual_mark && item.manual_status === 'NotRun') return 'NotRun';

  const result = item?.result;
  if (!result) {
    assertNoForcedPassWithoutEvidence(item, false);
    return item?.execution_blocked ? 'Blocked' : 'NotRun';
  }

  const detail = parseJson<ResultDetail>(result.detail, {});
  const rawStatus = String(result.status || '').trim();
  if (rawStatus === 'Blocked' || result.category === 'blocked' || detail?.execution_blocker) {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Blocked';
  }

  const ev = evaluateItemStructuredEvidence(item);
  if (ev.execution_status === 'fail' || detail?.business_status === 'Fail') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Fail';
  }
  if (Array.isArray(detail?.assertions) && detail.assertions.some((a) => isRecord(a) && (a as Record<string, unknown>).passed === false)) {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Fail';
  }
  if (ev.execution_status === 'blocked') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Blocked';
  }
  if (ev.execution_status === 'not_run') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'NotRun';
  }

  const verifiedPass = ev.execution_status === 'pass'
    && Boolean(ev.assertion_verified)
    && item.evidence_valid !== false
    && !ev.stale_evidence;
  assertNoForcedPassWithoutEvidence(item, verifiedPass);
  return verifiedPass ? 'Pass' : 'Unverified';
}

export function caseVerdict(item: ReportCaseItem | null | undefined): ReportStatus {
  const conclusion = caseConclusionStatus(item);
  if (conclusion === 'Pass') return 'Pass';
  if (conclusion === 'Fail') return 'Fail';
  return 'NotRun';
}

export function observationConclusionStatus(item: ReportCaseItem | null | undefined): ConclusionStatus {
  if (item?.result) return caseConclusionStatus({ ...item, recording_result: null });
  return caseConclusionStatus(item);
}

export function observationVerdict(item: ReportCaseItem | null | undefined): ReportStatus {
  if (item?.result) return caseVerdict({ ...item, recording_result: null });
  return caseVerdict(item);
}

function resolveGroupStatuses(group: LogicalCaseGroup, isLoadRun: boolean): void {
  const conclusions = group.items.map((item) => caseConclusionStatus(item));
  const verdicts: ReportStatus[] = conclusions.map((c) => (c === 'Pass' ? 'Pass' : (c === 'Fail' ? 'Fail' : 'NotRun')));
  const last = group.items[group.items.length - 1];
  const finalConclusion = observationConclusionStatus(last);
  const finalVerdict: ReportStatus = finalConclusion === 'Pass' ? 'Pass' : (finalConclusion === 'Fail' ? 'Fail' : 'NotRun');
  const latestVerdict: ReportStatus = verdicts[verdicts.length - 1] ?? 'NotRun';
  const latestConclusion: ConclusionStatus = conclusions[conclusions.length - 1] ?? 'NotRun';
  const loadFailed = isLoadRun && verdicts.includes('Fail');

  let status: ReportStatus;
  let conclusionStatus: ConclusionStatus;
  if (loadFailed) {
    status = 'Fail';
    conclusionStatus = 'Fail';
  } else if (latestVerdict === 'Pass') {
    status = 'Pass';
    conclusionStatus = 'Pass';
  } else if (latestVerdict === 'NotRun' && last?.manual_mark) {
    status = 'NotRun';
    conclusionStatus = 'NotRun';
  } else if (verdicts.includes('Fail')) {
    status = 'Fail';
    conclusionStatus = 'Fail';
  } else {
    status = latestVerdict;
    conclusionStatus = latestConclusion;
  }

  group.status = status;
  group.conclusion_status = conclusionStatus;
  group.has_historical_failure = verdicts.slice(0, -1).includes('Fail');
  group.first_status = verdicts[0] ?? 'NotRun';
  group.final_status = loadFailed ? 'Fail' : finalVerdict;
  group.final_conclusion_status = loadFailed ? 'Fail' : finalConclusion;
  group.structured_evidence = evaluateItemStructuredEvidence(last).structured;
}

export function logicalCases(snapshot: ReportSnapshot): LogicalCaseGroup[] {
  const projectId = snapshot.project_id || snapshot.project?.id || '';
  const reqMap = resolveRequirementModuleMap(projectId, workspace());
  const groups = new Map<string, LogicalCaseGroup>();
  for (const item of snapshot.cases) {
    const rawDefinition = item.definition;
    const canonicalDefinition = stripTransientDefinitionBinding(rawDefinition);
    const version = String(executionInputs.contentHash(canonicalDefinition));
    const key = String(executionInputs.contentHash([projectId, canonicalDefinition.id, version]));
    let group = groups.get(key);
    if (!group) {
      const resolvedMod = item.resolved_module || inferModuleFromRequirements(canonicalDefinition, reqMap);
      group = {
        key,
        definition_hash: version,
        definition: canonicalDefinition,
        items: [],
        status: 'NotRun',
        conclusion_status: 'NotRun',
        has_historical_failure: false,
        first_status: 'NotRun',
        final_status: 'NotRun',
        final_conclusion_status: 'NotRun',
        structured_evidence: null,
        run_ids: [],
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
      };
      groups.set(key, group);
    } else if (!group.resolved_module && item.resolved_module) {
      group.resolved_module = item.resolved_module;
    }
    group.items.push(item);
  }
  const isLoadRun = snapshot.metadata?.family === 'load' || Boolean(snapshot.sources?.load);
  const out = [...groups.values()];
  for (const group of out) {
    resolveGroupStatuses(group, isLoadRun);
    const runIds: string[] = [];
    const seen = new Set<string>();
    for (const item of group.items) {
      if (item.run_id && !seen.has(item.run_id)) {
        seen.add(item.run_id);
        runIds.push(item.run_id);
      }
    }
    group.run_ids = runIds;
  }
  return out;
}

export function accountDisplay(account: unknown): string {
  if (!account) return '';
  if (typeof account === 'string') return account.trim();
  if (!isRecord(account)) return '';
  const rec = account as Record<string, unknown>;
  const mode = String(rec.mode || '').trim().toLowerCase();
  if (mode === 'none') return '不登录';
  const label = String(rec.label || '').trim();
  const username = String(rec.username || '').trim();
  const accountId = String(rec.account_id || rec.id || '').trim();
  if (label && username && label !== username) return `${label}（${username}）`;
  return label || username || accountId;
}

function sanitizeAccount(account: unknown): AccountInfo | null {
  if (!isRecord(account)) return null;
  const rec = account as Record<string, unknown>;
  const allowed = ['mode', 'account_id', 'id', 'label', 'username', 'platform_id', 'platform_name'];
  const cleaned: AccountInfo = {};
  for (const key of allowed) {
    const val = rec[key];
    if (val !== null && val !== undefined && val !== '') cleaned[key] = val;
  }
  return Object.keys(cleaned).length ? cleaned : null;
}

function isBlocked(group: LogicalCaseGroup, snapshot: ReportSnapshot): boolean {
  if (group.conclusion_status === 'Blocked') return true;
  if (group.status !== 'NotRun') return false;
  for (const item of group.items) {
    const res = item.result || null;
    const detail = (res && isRecord(res.detail) ? res.detail : {}) as Record<string, unknown>;
    if (res?.status === 'Blocked' || res?.category === 'blocked' || detail.execution_blocker) return true;
    if (!item.result && item.execution_blocked) return true;
  }
  return snapshot.status === 'Blocked' && group.items.every((item) => !item.result);
}

const SCRIPT_LOCATOR_CATEGORIES = new Set(['locator_not_found', 'entry_not_found', 'missing_variable', 'script_locator']);
const SCRIPT_LOCATOR_REASON_RE = /\bSyntaxError\b|is not a valid selector|invalid selector|querySelector(?:All)?.*failed|shadow.*(?:SyntaxError|selector)/i;
const EXECUTION_CATEGORIES = new Set(['timeout', 'environment', 'missing_secret', 'unauthorized_origin', 'blocked']);
export const PRODUCT_ISSUE_KINDS: ReadonlySet<string> = new Set(['business', 'unverified', 'recording', 'historical']);

function hasFlaggedDeviation(item: ReportCaseItem | null | undefined): boolean {
  const defDev = item?.definition?.extensions?.requirement_deviation;
  if (isRecord(defDev) && defDev.flagged === true) return true;
  const itemDev = item?.requirement_deviation;
  return isRecord(itemDev) && itemDev.flagged === true;
}

function replayIssueKind(item: ReportCaseItem): string | null {
  const result = item.result || null;
  const category = String(result?.category || '').trim();
  const reasonText = String(result?.reason || item.note || '');
  if (SCRIPT_LOCATOR_CATEGORIES.has(category) || SCRIPT_LOCATOR_REASON_RE.test(reasonText)) return 'script_locator';
  if (EXECUTION_CATEGORIES.has(category) || result?.status === 'Blocked') return 'execution';
  if (!result) return item.execution_blocked ? 'execution' : null;
  const conclusion = observationConclusionStatus(item);
  if (conclusion === 'Unverified' && result.status === 'Pass') return 'evidence';
  if (observationVerdict(item) !== 'Fail') return null;
  const detail = (isRecord(result.detail) ? result.detail : {}) as Record<string, unknown>;
  const business = detail.business_status === 'Fail' || category === 'assertion_failed' || Boolean(item.manual_mark);
  if (business) return item.evidence_valid ? 'business' : 'unverified';
  return item.evidence_valid || result.status !== 'Pass' ? 'execution' : 'evidence';
}

export function issueKinds(item: ReportCaseItem): string[] {
  const historical = item.historical_result || {};
  if (historical.status === 'Fail' || historical.business_status === 'Fail') return ['historical'];
  const kinds: string[] = [];
  if (hasFlaggedDeviation(item)) kinds.push('requirement_deviation');
  const replayed = replayIssueKind(item);
  if (replayed) kinds.push(replayed);
  if (item.recording_result?.status === 'Fail' && !kinds.includes('requirement_deviation')) kinds.push('recording');
  return kinds;
}

export function caseProblems(snapshot: ReportSnapshot, groups: LogicalCaseGroup[] | null = null): CaseProblem[] {
  const found: CaseProblem[] = [];
  for (const group of groups ?? logicalCases(snapshot)) {
    const failing: Array<[ReportCaseItem, string]> = [];
    for (const item of group.items) {
      const kinds = issueKinds(item);
      if (!kinds.length && !item.result && snapshot.status === 'Blocked') kinds.push('execution');
      for (const kind of kinds) {
        failing.push([item, kind]);
      }
    }
    if (!failing.length) continue;
    const kinds = [...new Set(failing.map(([, kind]) => kind))];
    const hasDeviation = kinds.includes('requirement_deviation');
    const resolved = !hasDeviation && group.final_status === 'Pass';
    const product = !hasDeviation && kinds.some((kind) => PRODUCT_ISSUE_KINDS.has(kind));
    found.push({ group, failing, kinds, resolved, product, is_product_bug: !resolved && product });
  }
  return found;
}

function repairCases(snapshot: ReportSnapshot, groups: LogicalCaseGroup[]): RepairCase[] {
  return caseProblems(snapshot, groups)
    .filter((problem) => !problem.resolved && !problem.product && !problem.kinds.includes('requirement_deviation'))
    .map((problem) => ({
      case_id: problem.group.definition.id,
      title: problem.group.definition.title ?? '',
      kinds: problem.kinds,
      blocked: isBlocked(problem.group, snapshot),
      reason: [...new Set(problem.failing.map(([item]) => item.result?.reason || item.note).filter(Boolean).map(String))].join('；'),
    }));
}

function istqbConclusion(total: number, executed: number, failed: number, blocked: number, unverified: number, notRun: number): string {
  if (failed > 0 && blocked > 0) return '存在失败与受阻用例';
  if (failed > 0) return '存在失败用例';
  if (blocked > 0) return '存在受阻用例';
  if (unverified > 0) return `存在 ${unverified} 条缺少独立断言证据的未验证用例`;
  if (total === 0) return '暂无用例';
  if (executed === 0) return '尚未执行';
  if (notRun > 0) return `本次已执行 ${executed}/${total} 条通过，另有 ${notRun} 条未执行`;
  return '已执行用例均通过（仅覆盖本次执行范围）';
}

export function istqbSummary(snapshot: ReportSnapshot, groups: LogicalCaseGroup[] | null = null): IstqbSummary {
  const list = groups === null ? logicalCases(snapshot) : groups;
  const total = list.length;
  const passed = list.filter((g) => g.status === 'Pass').length;
  const failed = list.filter((g) => g.status === 'Fail').length;
  const blockedGroups = list.filter((g) => isBlocked(g, snapshot));
  const blocked = blockedGroups.length;
  const unverified = list.filter((g) => g.conclusion_status === 'Unverified').length;
  const notRun = Math.max(0, total - passed - failed - blocked - unverified);
  const executed = passed + failed + blockedGroups.filter((g) => g.items.some((item) => Boolean(item.result))).length;
  const allPassed = total > 0 && passed === total && failed === 0 && blocked === 0 && unverified === 0 && notRun === 0;
  return {
    total,
    executed,
    passed,
    failed,
    blocked,
    unverified,
    not_run: notRun + unverified,
    strictly_not_run: notRun,
    all_passed: allPassed,
    conclusion: istqbConclusion(total, executed, failed, blocked, unverified, notRun),
  };
}

function snapshotAccounts(snapshot: ReportSnapshot, groups: LogicalCaseGroup[]): string[] {
  const seen = new Set<string>();
  const accounts: string[] = [];
  const add = (candidate: unknown): void => {
    const label = accountDisplay(candidate);
    if (label && !seen.has(label)) {
      seen.add(label);
      accounts.push(label);
    }
  };
  const metadata = snapshot.metadata || {};
  add(metadata.account);
  add(metadata.account_label);
  add(snapshot.sources?.execution_environment?.account);
  for (const group of groups) {
    for (const item of group.items) {
      add(item.account);
      const detail = (isRecord(item.result?.detail) ? item.result?.detail : {}) as Record<string, unknown>;
      add(detail.account);
    }
  }
  return accounts;
}

function toSnapshotControlCardInputs(inventory: unknown): ControlCardInput[] {
  if (!isRecord(inventory) || !Array.isArray(inventory.controls)) return [];
  const optStr = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const optBool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const pageUrlById = new Map<string, string>();
  const pageRouteById = new Map<string, string>();
  if (Array.isArray(inventory.pages)) {
    for (const rawPage of inventory.pages) {
      if (!isRecord(rawPage)) continue;
      const pageId = optStr(rawPage.page_id ?? rawPage.id);
      if (!pageId) continue;
      const resolvedUrl = optStr(
        rawPage.sample_url ?? rawPage.page_url ?? rawPage.url ?? rawPage.route_pattern ?? rawPage.route ?? rawPage.page,
      );
      const resolvedRoute = optStr(rawPage.route_pattern ?? rawPage.route ?? rawPage.page);
      if (resolvedUrl) pageUrlById.set(pageId, resolvedUrl);
      if (resolvedRoute) pageRouteById.set(pageId, resolvedRoute);
    }
  }
  const out: ControlCardInput[] = [];
  for (let i = 0; i < inventory.controls.length; i += 1) {
    const raw = inventory.controls[i];
    if (!isRecord(raw)) continue;
    const constraints = isRecord(raw.constraints) ? raw.constraints : raw;
    const rawOpts = constraints.options ?? raw.options;
    const options = Array.isArray(rawOpts)
      ? rawOpts.map((item) => {
          if (typeof item === 'string') return item.trim();
          if (isRecord(item)) return textOrEmpty(item.label ?? item.value ?? item.text).trim();
          return '';
        }).filter(Boolean)
      : null;
    const controlId = optStr(raw.control_id ?? raw.id ?? raw.canonical_id ?? raw.selector) ?? `ctrl_${i + 1}`;
    const pageId = optStr(raw.page_id);
    const linkedPageUrl = pageId ? (pageUrlById.get(pageId) ?? null) : null;
    const linkedRoute = pageId ? (pageRouteById.get(pageId) ?? linkedPageUrl) : null;
    const directPageUrl = optStr(raw.page_url ?? raw.url ?? raw.route ?? raw.route_pattern ?? raw.page);
    const directRoute = optStr(raw.route ?? raw.route_pattern ?? raw.page);
    out.push({
      control_id: controlId,
      feature_id: optStr(raw.feature_id),
      label: optStr(raw.label ?? raw.name ?? raw.text),
      selector: optStr(raw.selector ?? raw.css_selector ?? raw.locator),
      kind: optStr(raw.kind ?? raw.control_kind ?? raw.role ?? raw.tag),
      type: optStr(raw.input_type ?? raw.type),
      required: optBool(constraints.required ?? raw.required),
      min: optNum(constraints.min ?? raw.min) ?? optStr(constraints.min ?? raw.min),
      max: optNum(constraints.max ?? raw.max) ?? optStr(constraints.max ?? raw.max),
      step: optNum(constraints.step ?? raw.step) ?? optStr(constraints.step ?? raw.step),
      minlength: optNum(constraints.minlength ?? constraints.minLength ?? raw.minlength),
      maxlength: optNum(constraints.maxlength ?? constraints.maxLength ?? raw.maxlength),
      pattern: optStr(constraints.pattern ?? raw.pattern),
      accept: optStr(constraints.accept ?? raw.accept),
      disabled: optBool(constraints.disabled ?? raw.disabled),
      readonly: optBool(constraints.readonly ?? constraints.readOnly ?? raw.readonly),
      multiple: optBool(constraints.multiple ?? raw.multiple),
      options: options && options.length > 0 ? options : null,
      page_url: directPageUrl ?? linkedPageUrl,
      url: optStr(raw.url),
      route: directRoute ?? linkedRoute,
    });
  }
  return out;
}

function buildComponentTableForSnapshot(
  inventory: unknown,
  definitions: ReadonlyArray<Record<string, unknown>>,
  executions: ReadonlyArray<Record<string, unknown>>,
) {
  const controls = toSnapshotControlCardInputs(inventory);
  if (controls.length === 0) return [];
  const byPage = new Map<string, ControlCardInput[]>();
  for (const ctrl of controls) {
    const pageKey = String(ctrl.page_url ?? ctrl.url ?? ctrl.route ?? '').trim();
    const list = byPage.get(pageKey) ?? [];
    list.push(ctrl);
    byPage.set(pageKey, list);
  }
  const manifests = [...byPage.entries()].map(([pageUrl, pageControls]) =>
    buildPageEpBvaGapManifest(pageUrl, pageControls, []),
  );
  return buildComponentEpBvaTable({
    controls,
    manifests,
    cases: definitions,
    executions,
  });
}

function readProjectReconcile(projectId: string, root: string): Record<string, unknown> | null {
  if (!projectId) return null;
  try {
    const file = join(projects.path(projectId, root), 'analysis', 'reconcile.json');
    if (!isFile(file)) return null;
    const parsed: unknown = readJsonStrict(file);
    return isRecord(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function evaluateSnapshotCoverage(snapshot: ReportSnapshot | null | undefined, { root = workspace() }: { root?: string } = {}): Record<string, unknown> {
  const projectId = snapshot?.project_id || snapshot?.project?.id || '';
  const resolveInventoryAndExecs = () => {
    let inventory: unknown = snapshot?.inventory ?? snapshot?.sources?.inventory ?? null;
    if (!inventory && projectId) {
      try {
        inventory = inventoryMod.getInventory(projectId, { root });
      } catch {
        inventory = null;
      }
    }
    const caseItems = Array.isArray(snapshot?.cases) ? snapshot.cases : [];
    const definitions = caseItems.map((item) => stripTransientDefinitionBinding(item.definition)).filter(isRecord);
    const executions: Record<string, unknown>[] = [];
    for (const item of caseItems) {
      if (!item?.result || !item?.definition?.id) continue;
      const expectedHash = resolveItemExpectedCaseHash(item, item.definition);
      const boundCaseId = String(item?.case_id ?? item.definition?.bound_case_id ?? '').trim();
      executions.push({
        ...item.result,
        case_id: item.definition.id,
        ...(expectedHash ? { expected_case_content_hash: expectedHash } : {}),
        ...(boundCaseId ? { bound_case_id: boundCaseId } : {}),
        evidence_valid: item.evidence_valid !== false,
        stale_evidence: Boolean(item.stale_evidence || item.result.stale_evidence),
      });
    }
    return { inventory, definitions, executions };
  };
  const attachToSnapshot = (table: unknown[]): void => {
    if (snapshot && !Object.isFrozen(snapshot)) {
      snapshot.component_table = table;
    }
  };
  const existing = snapshot?.coverage ?? snapshot?.metadata?.coverage;
  if (isRecord(existing)) {
    const existingRec = existing as Record<string, unknown>;
    if (isRecord(existingRec.metric_details) && isRecord(existingRec.evidence)) {
      if (Array.isArray(existingRec.component_table)) {
        attachToSnapshot(existingRec.component_table);
        return existingRec;
      }
      const { inventory, definitions, executions } = resolveInventoryAndExecs();
      const componentTable = buildComponentTableForSnapshot(inventory, definitions, executions);
      attachToSnapshot(componentTable);
      return {
        ...existingRec,
        component_table: componentTable,
      };
    }
  }
  const { inventory, definitions, executions } = resolveInventoryAndExecs();
  let requirements: unknown = snapshot?.requirements ?? snapshot?.sources?.requirements ?? null;
  if (!requirements && projectId) {
    try {
      requirements = readRequirementRecords(projects.path(projectId, root));
    } catch {
      requirements = [];
    }
  }
  type CoverageArgs = NonNullable<Parameters<typeof evaluateCoverageEngine>[0]>;
  const evaluated = evaluateCoverageEngine({
    inventory: inventory as CoverageArgs['inventory'],
    scope: (snapshot?.scope ?? snapshot?.sources?.scope ?? null) as CoverageArgs['scope'],
    design: (snapshot?.design ?? snapshot?.sources?.design ?? { cases: definitions }) as CoverageArgs['design'],
    requirements: requirements as CoverageArgs['requirements'],
    outOfScope: (snapshot?.out_of_scope ?? snapshot?.sources?.out_of_scope ?? null) as CoverageArgs['outOfScope'],
    cases: definitions,
    executions,
    replays: snapshot?.replays ?? null,
  }) as Record<string, unknown>;
  const componentTable = buildComponentTableForSnapshot(inventory, definitions, executions);
  attachToSnapshot(componentTable);
  return {
    ...evaluated,
    component_table: componentTable,
  };
}

export function taskSummary(snapshot: ReportSnapshot): TaskSummary {
  const groups = logicalCases(snapshot);
  const counts: Record<string, number> = {};
  for (const status of Object.keys(STATUS)) {
    counts[status] = groups.filter((g) => g.status === status).length;
  }
  const istqb = istqbSummary(snapshot, groups);
  const issues: TaskSummaryIssue[] = [];
  const environments: string[] = [];
  for (const group of groups) {
    const reasons: string[] = [];
    const replayed = group.items.some((item) => Boolean(item.result && item.run_id));
    for (const item of group.items) {
      const reason = item.result?.reason || item.note;
      if (reason) reasons.push(reason);
      if (item.recording_result?.status === 'Fail') {
        reasons.push(
          '录制时已观察到断言失败，'
            + (replayed ? '原观察与后续实际回放分别保留。' : '尚未回放，原预期和实际观察保留。'),
        );
      }
      if (Array.isArray(item.environment)) environments.push(...item.environment);
    }
    if (group.status !== 'Pass' || reasons.length) {
      issues.push({
        case_id: String(group.definition.id ?? ''),
        status: group.conclusion_status ?? group.status,
        blocked: isBlocked(group, snapshot),
        unverified: group.conclusion_status === 'Unverified',
        reason: [...new Set(reasons)].join('；'),
        run_ids: group.run_ids,
      });
    }
  }
  if (Array.isArray(snapshot.environment)) environments.push(...snapshot.environment);
  if (!environments.length) {
    const targetUrl = formatTargetUrl(
      snapshot.sources?.start_url || snapshot.project?.start_url,
      snapshot.project?.base_url,
      snapshot.project_id || snapshot.project?.id || '',
    );
    if (targetUrl) environments.push(`被测地址：${targetUrl}`);
    const engine = snapshot.metadata?.engine;
    if (engine) environments.push(`任务引擎：${String(engine)}`);
  }
  const accounts = snapshotAccounts(snapshot, groups);
  return {
    cases: groups.length,
    execution_rows: snapshot.cases.length,
    counts,
    istqb,
    total: istqb.total,
    executed: istqb.executed,
    passed: istqb.passed,
    failed: istqb.failed,
    blocked: istqb.blocked,
    unverified: istqb.unverified,
    not_run: istqb.not_run,
    conclusion: istqb.conclusion,
    accounts,
    account: accounts.join('、'),
    repair_cases: repairCases(snapshot, groups),
    issues,
    coverage: snapshot.coverage || snapshot.metadata?.coverage || null,
    run_ids: snapshot.run_ids || [],
    environment: [...new Set(environments)],
  };
}

function readResultRows(runId: string, root: string = workspace()): ResultRow[] {
  const rows = queryRows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [runId] as never[], root) as ResultRow[];
  for (const row of rows) {
    row.detail = parseJson(row.detail, {}) as ResultDetail;
  }
  return rows;
}

function readProjectInfo(projectId: string, root: string = workspace()): ProjectInfo {
  try {
    const info = projects.get(projectId, { root }) as Record<string, unknown>;
    return {
      id: textOrEmpty(info.id),
      name: textOrEmpty(info.name),
      base_url: textOrEmpty(info.base_url),
      start_url: textOrEmpty(info.start_url),
    };
  } catch {
    return { id: projectId, name: projectId, base_url: '', start_url: '' };
  }
}

interface ReplayManifestLike {
  selected: string[];
  cases: Record<string, CaseDefinition>;
  sources?: SnapshotSources;
  environment?: Record<string, unknown>;
  account?: unknown;
  config?: { base_url?: string };
  engine?: { adapter?: string; node?: string; python?: string };
  load?: { iterations?: number | null; [key: string]: unknown };
}

interface ReplayEvidenceLike {
  manifest: ReplayManifestLike;
  result: (row: ResultRow) => unknown;
}

function loadLoadCases(run: RunRow, results: ResultRow[], evidence: ReplayEvidenceLike): ReportCaseItem[] {
  const manifest = evidence.manifest;
  const cases: ReportCaseItem[] = [];
  const observed = new Map<string, [string, number | null, ResultRow]>();
  for (const row of results) {
    if (row.prerequisite) continue;
    const detail = (isRecord(row.detail) ? row.detail : {}) as Record<string, unknown>;
    const rawIter = detail.load_iteration;
    const iter = typeof rawIter === 'number' ? rawIter : null;
    observed.set(`${row.case_id}\0${String(iter)}`, [row.case_id, iter, row]);
  }
  const rounds = manifest.load?.iterations;
  const entries: Array<[string, number | null]> = [];
  if (rounds !== null && rounds !== undefined) {
    for (let i = 1; i <= rounds; i += 1) {
      for (const identity of manifest.selected) {
        entries.push([identity, i]);
      }
    }
  } else {
    const sorted = [...observed.values()].sort((a, b) => (a[1] || 0) - (b[1] || 0) || a[0].localeCompare(b[0]));
    for (const [identity, iter] of sorted) {
      entries.push([identity, iter]);
    }
  }
  for (const [identity, iteration] of entries) {
    const found = observed.get(`${identity}\0${String(iteration)}`);
    const result = found ? found[2] : null;
    cases.push({
      definition: manifest.cases[identity] ?? { id: identity, title: identity },
      result,
      run_id: run.id,
      evidence_valid: Boolean(result && evidence.result(result)),
      note: result ? '' : `压测第 ${iteration} 次迭代没有此用例的实际结果；${run.status ?? ''}`,
    });
  }
  return cases;
}

function replaySnapshotCases(run: RunRow, results: ResultRow[], root: string = workspace()): [ReportCaseItem[], SnapshotSources, string[]] {
  const notes: string[] = [];
  const stamps = new Map<string, Parameters<typeof stampsUnchanged>[0][number]>();
  let evidence: ReplayEvidenceLike | null = null;
  let manifest: ReplayManifestLike;
  try {
    evidence = new executionInputs.ReplayEvidence(run, {
      observeInputs: (file: string) => observeStamp(stamps as Parameters<typeof observeStamp>[0], file),
      root,
    }) as unknown as ReplayEvidenceLike;
    manifest = evidence.manifest;
  } catch {
    evidence = null;
    manifest = { selected: parseJson(run.case_ids, []) as string[], cases: {}, sources: {} };
    notes.push('冻结输入或来源证据不可用；只列本次选择与保留结果，不用当前项目定义替代历史输入。');
  }
  const envInfo = (isRecord(manifest.environment) ? manifest.environment : {}) as Record<string, unknown>;
  const envName = String(envInfo.name || run.environment_name || envInfo.id || run.environment_id || '');
  let runAccount = sanitizeAccount(manifest.account);
  if (!runAccount && (run.account_id || run.account_label)) {
    runAccount = sanitizeAccount({ account_id: run.account_id, label: run.account_label });
  }
  const sources: SnapshotSources = {
    ...manifest.sources,
    execution_environment: {
      environment_name: envName,
      environment_id: String(envInfo.id || run.environment_id || ''),
      base_url: manifest.config?.base_url,
      engine: manifest.engine?.adapter,
      ...(manifest.engine?.node ? { node: manifest.engine.node } : {}),
      ...(manifest.engine?.python ? { python: manifest.engine.python } : {}),
      ...(runAccount ? { account: runAccount } : {}),
    },
  };
  const reqMap = resolveRequirementModuleMap(run.project_id, root);
  let cases: ReportCaseItem[];
  if (evidence && run.family === 'load') {
    cases = loadLoadCases(run, results, evidence);
    sources.load = manifest.load;
    notes.push('压测逐次保留全部目标执行，较早失败不会被后续成功覆盖；前置用例不计为压测目标。');
  } else {
    const byCase = new Map<string, ResultRow>();
    for (const row of results) {
      if (!row.prerequisite) byCase.set(row.case_id, { ...row, run_trigger: run.trigger });
    }
    cases = [];
    for (const identity of manifest.selected) {
      const res = byCase.get(identity) ?? null;
      const definition: CaseDefinition = manifest.cases[identity] ?? { id: identity, title: res ? String(res.case_title ?? identity) : identity };
      const resolvedMod = inferModuleFromRequirements(definition, reqMap);
      cases.push({
        definition,
        result: res,
        run_id: run.id,
        evidence_valid: Boolean(evidence && res && evidence.result(res)),
        note: res ? '' : `任务结束时没有此用例的实际结果；${String(run.reason || run.status || '')}`,
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
      });
    }
  }
  for (const row of results) {
    if (row.prerequisite) row.evidence_valid = Boolean(evidence?.result(row));
  }
  if (evidence && !stampsUnchanged([...stamps.values()])) {
    notes.push('采集报告期间冻结输入或来源证据发生变化，本次无法确认执行证据。');
    for (const item of cases) {
      item.evidence_valid = false;
    }
    for (const row of results) {
      if (row.prerequisite) row.evidence_valid = false;
    }
  }
  return [cases, sources, notes];
}

export function _file_matches(file: string, reference: { size?: number; sha256: string }): boolean {
  if ('size' in reference && statSync(file).size !== reference.size) return false;
  return sha256File(file) === reference.sha256;
}

export function runSnapshot(run: RunRow, { root = workspace() }: { root?: string } = {}): ReportSnapshot {
  const results = readResultRows(run.id, root);
  const [cases, sources, notes] = replaySnapshotCases(run, results, root);
  const projectInfo = readProjectInfo(run.project_id, root);
  const execEnv: Record<string, unknown> = { ...sources.execution_environment };
  const caseStartUrl = cases
    .map((item) => item.definition?.extensions?.automation?.start_url)
    .find((url): url is string => typeof url === 'string' && /^https?:\/\//i.test(url.trim()));
  const targetUrl = formatTargetUrl(
    caseStartUrl || sources.start_url || projectInfo.start_url,
    String(execEnv.base_url || projectInfo.base_url || ''),
    run.project_id,
  );
  if (targetUrl) execEnv.base_url = targetUrl;
  const labels: Record<string, string> = {
    environment_name: '环境',
    base_url: '被测地址',
    engine: '任务引擎',
    node: 'Node.js',
    python: 'Python',
    runtime_version: '运行时版本',
  };
  const environment: string[] = [];
  for (const [key, value] of Object.entries(execEnv)) {
    const label = labels[key];
    if (label && value) environment.push(`${label}：${String(value)}`);
  }
  let runAccount = sanitizeAccount(execEnv.account);
  if (!runAccount && (run.account_id || run.account_label)) {
    runAccount = sanitizeAccount({ account_id: run.account_id, label: run.account_label });
  }
  const evDirRef = storeDataRef(join(localPath(root), 'runs', run.id), root);
  for (const item of cases) {
    item.environment = environment;
    item.evidence_directory = evDirRef;
    const detail = (isRecord(item.result?.detail) ? item.result?.detail : {}) as Record<string, unknown>;
    const caseAccount = sanitizeAccount(detail.account) || runAccount;
    if (caseAccount) item.account = caseAccount;
  }
  const metaKeys = [
    'id', 'family', 'engine', 'trigger', 'task_id', 'created_at', 'started_at',
    'finished_at', 'reason', 'total', 'done', 'input_hash', 'input_manifest',
    'environment_id', 'environment_name', 'account_id', 'account_label',
  ];
  const metadata: Record<string, unknown> = {};
  const requiredKeys = new Set([
    'id', 'family', 'engine', 'trigger', 'task_id', 'created_at', 'started_at',
    'finished_at', 'reason', 'total', 'done', 'input_hash', 'input_manifest',
  ]);
  for (const key of metaKeys) {
    if (key in run || requiredKeys.has(key)) metadata[key] = run[key];
  }
  if (execEnv.environment_name && !metadata.environment_name) metadata.environment_name = execEnv.environment_name;
  if (execEnv.environment_id && !metadata.environment_id) metadata.environment_id = execEnv.environment_id;
  if (runAccount) {
    metadata.account = runAccount;
    if (!metadata.account_label) metadata.account_label = accountDisplay(runAccount);
  }
  if (metadata.input_manifest) {
    try {
      metadata.input_manifest = storeDataRef(String(metadata.input_manifest), root);
    } catch {
      // Missing legacy mappings remain provenance.
    }
  }
  return {
    schema: 1,
    kind: 'run',
    task_id: run.id,
    project_id: run.project_id,
    project: projectInfo,
    title: '本次测试任务',
    status: String(run.status ?? ''),
    session_id: run.session_id || '',
    run_ids: [run.id],
    cases,
    results,
    sources,
    notes,
    environment,
    metadata,
  };
}

export interface RecordingInfo {
  started_at?: unknown;
  session_id?: string;
  rand?: unknown;
  start_url?: unknown;
  workflow_binding?: unknown;
  operations?: unknown;
  [key: string]: unknown;
}

export function recordingIdentity(projectId: string, recording: RecordingInfo, cases: CaseDefinition[]): string {
  return executionInputs.contentHash({
    project_id: projectId,
    started_at: recording.started_at,
    session_id: recording.session_id,
    rand: recording.rand,
    cases: cases.map((c) => c.id),
  });
}

export function recordingSnapshot(
  projectId: string,
  recording: RecordingInfo,
  cases: CaseDefinition[],
  { root = workspace() }: { root?: string } = {},
): ReportSnapshot {
  const identity = recordingIdentity(projectId, recording, cases);
  const reqMap = resolveRequirementModuleMap(projectId, root);
  return {
    schema: 1,
    kind: 'recording',
    task_id: identity,
    project_id: projectId,
    project: readProjectInfo(projectId, root),
    title: '本次录制候选与观察结果',
    status: 'Unverified',
    session_id: recording.session_id || '',
    run_ids: [],
    cases: cases.map((c): ReportCaseItem => {
      const resolvedMod = inferModuleFromRequirements(c, reqMap);
      return {
        definition: structuredClone(c),
        result: null,
        evidence_valid: false,
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
        recording_result: c.extensions?.recording_result || {
          status: 'Unverified',
          reason: '录制候选尚未回放，未证明可复用',
        },
      };
    }),
    results: [],
    sources: Object.fromEntries(['started_at', 'start_url', 'workflow_binding', 'operations'].map((k) => [k, recording[k] ?? null])) as SnapshotSources,
    notes: ['这是本次录制候选的定义快照，尚未回放，不等于已入库的可复用案例。录制中的断言观察单独保留，不借用其他任务的最近结果。'],
    metadata: { started_at: recording.started_at ?? null, case_ids: cases.map((c) => c.id) },
  };
}

interface MissingCasesContext {
  materialization?: {
    cases?: CaseDefinition[];
    case_ids?: string[];
  };
  summary?: {
    results?: ResultRow[];
  };
}

export function _missing_cases(context: MissingCasesContext, runId: string): ReportCaseItem[] {
  const materialized = context.materialization || {};
  const definitions = Object.fromEntries((materialized.cases || []).map((c) => [c.id, c]));
  const old = Object.fromEntries((context.summary?.results || []).map((r) => [r.case_id, r]));
  return (materialized.case_ids || []).map((identity): ReportCaseItem => ({
    definition: definitions[identity] || { id: identity, title: identity },
    result: null,
    run_id: runId,
    evidence_valid: false,
    evidence_deleted: true,
    historical_result: old[identity] ?? null,
    note: '关联运行或执行证据已删除，历史摘要不能作为当前通过证据。',
  }));
}

interface UnexecutedDocuments {
  'materialization.json'?: {
    cases?: CaseDefinition[];
    case_ids?: string[];
    bindings?: Record<string, unknown>;
  };
  'scenarios.json'?: Array<{ id: string; title?: string }>;
}

export function _unexecuted(documents: UnexecutedDocuments, covered: Set<string>): ReportCaseItem[] {
  const materialized = documents['materialization.json'] || {};
  const cases = Object.fromEntries((materialized.cases || []).map((c) => [c.id, c]));
  const rows: ReportCaseItem[] = (materialized.case_ids || [])
    .filter((identity) => !covered.has(identity))
    .map((identity): ReportCaseItem => ({
      definition: cases[identity] || { id: identity, title: identity },
      result: null,
      evidence_valid: false,
    }));
  for (const scenario of documents['scenarios.json'] || []) {
    if (!materialized.bindings?.[scenario.id]) {
      rows.push({
        definition: { id: scenario.id, title: scenario.title, kind: 'scenario' },
        result: null,
        evidence_valid: false,
        note: '设计场景尚未关联可执行用例。',
        scenario_ids: [scenario.id],
      });
    }
  }
  return rows;
}

interface CandidateMetaLike {
  candidate_id: string;
  case_id: string;
}

function candidateDeliveryItem(
  candMeta: CandidateMetaLike,
  { root = workspace(), reqModuleMap = new Map<string, string>() }: { root?: string; reqModuleMap?: Map<string, string> } = {},
): ReportCaseItem {
  const found = candidatePublication.getCandidateCase(candMeta.candidate_id, candMeta.case_id, { root }) as {
    case_obj: CaseDefinition;
    last_run_id?: string;
    unpublished_reason?: string;
  };
  const caseObj = found.case_obj;
  const resolvedMod = inferModuleFromRequirements(caseObj, reqModuleMap);
  const modExtra = resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {};
  if (found.last_run_id) {
    const resRow = one(
      'SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1',
      [found.last_run_id, candMeta.case_id] as never[],
      root,
    ) as ResultRow | null;
    if (resRow) {
      const runRow = one('SELECT * FROM runs WHERE id = ?', [resRow.run_id] as never[], root) as RunRow | null;
      const valid = Boolean(runRow && executionInputs.resultEvidence(runRow, resRow as unknown as Parameters<typeof executionInputs.resultEvidence>[1], caseObj, { root }));
      return {
        definition: caseObj,
        result: { ...resRow, run_trigger: runRow?.trigger ?? '', detail: parseJson(resRow.detail, {}) as ResultDetail },
        run_id: resRow.run_id,
        evidence_valid: valid,
        ...modExtra,
        ...(caseObj.extensions?.recording_result ? { recording_result: caseObj.extensions.recording_result } : {}),
        note: found.unpublished_reason || (valid ? '' : '执行证据不足或未通过冷启验真'),
      };
    }
  }
  const fallbackReason = found.unpublished_reason || '尚未通过冷启验真';
  return {
    definition: caseObj,
    result: null,
    run_id: found.last_run_id || '',
    evidence_valid: false,
    ...modExtra,
    ...(caseObj.extensions?.recording_result ? { recording_result: caseObj.extensions.recording_result } : {}),
    note: fallbackReason,
  };
}

function overallProjectStatus(cases: ReportCaseItem[]): ConclusionStatus {
  let hasBlocked = false;
  let hasPass = false;
  for (const item of cases) {
    const c = observationConclusionStatus(item);
    if (c === 'Fail') return 'Fail';
    if (c === 'Blocked') hasBlocked = true;
    if (c === 'Pass') hasPass = true;
  }
  if (hasBlocked) return 'Blocked';
  return hasPass ? 'Pass' : 'Unverified';
}

export interface ProjectChecklistItem {
  done?: string;
  title?: string;
}

export interface ProjectChecklist {
  items: ProjectChecklistItem[];
}

export function projectDeliverySnapshot(
  projectId: string,
  {
    checklist = null,
    includeCandidates = true,
    verificationRunIds = [],
    coverageReason = '',
    blocker = null,
    root = workspace(),
  }: {
    checklist?: ProjectChecklist | null;
    includeCandidates?: boolean;
    verificationRunIds?: string[];
    coverageReason?: string;
    blocker?: Record<string, unknown> | null;
    root?: string;
  } = {},
): ReportSnapshot {
  const projectInfo = readProjectInfo(projectId, root);
  const reqModuleMap = resolveRequirementModuleMap(projectId, root);
  const ids = checklist ? new Set(checklist.items.map((item) => item.done).filter((id): id is string => Boolean(id))) : null;
  const definitions = (projects.cases(projectId, { root }) as CaseDefinition[]).filter((c) => !ids || ids.has(c.id));
  const latest = latestPublishedResults(projectId, definitions, root, { runIds: (ids ? verificationRunIds : null) as unknown as undefined }) as Record<string, ResultRow>;
  const cases: ReportCaseItem[] = [];
  const runIds = new Set<string>(Array.isArray(verificationRunIds) ? verificationRunIds.filter(Boolean) : []);
  for (const c of definitions) {
    const item = currentCaseItem(projectId, c, latest[c.id] ?? null, { root, reqModuleMap });
    cases.push(item);
    if (item.run_id) runIds.add(item.run_id);
  }
  if (includeCandidates) {
    for (const candMeta of candidatePublication.listUnpublished({ projectIds: [projectId] as unknown as undefined, root }) as unknown as CandidateMetaLike[]) {
      if (ids && !ids.has(candMeta.case_id)) continue;
      const item = candidateDeliveryItem(candMeta, { root, reqModuleMap });
      cases.push(item);
      if (item.run_id) runIds.add(item.run_id);
    }
  }
  const targetUrl = formatTargetUrl(projectInfo.start_url, projectInfo.base_url, projectId);
  const environment = targetUrl ? [`被测地址：${targetUrl}`] : [];
  const loginId = (projects.auth(projectId, root) as { ui_case?: string } | null)?.ui_case;
  const account = loginAccount(loginId ? definitions.find((c) => c.id === loginId) : null);
  const summaryRows = cases.map((item) => item.result).filter((r): r is ResultRow => r !== null && r !== undefined);
  const times = summaryRows.map((r) => r.started_at).filter((t): t is string => Boolean(t)).sort();
  const blockerRec = isRecord(blocker) ? blocker as Record<string, unknown> : null;
  const rawReconcile = readProjectReconcile(projectId, root);
  let reconcile = rawReconcile;
  if (rawReconcile && isRecord(rawReconcile.gaps) && Array.isArray(rawReconcile.gaps.unimplemented_requirements)) {
    const verifiedReqIds = new Set<string>();
    for (const item of cases) {
      if (observationConclusionStatus(item) !== 'Pass') continue;
      const reqIds = Array.isArray(item.definition?.requirement_ids) ? item.definition.requirement_ids : [];
      for (const rid of reqIds) {
        const clean = String(rid ?? '').trim();
        if (clean) verifiedReqIds.add(clean);
      }
    }
    if (verifiedReqIds.size > 0) {
      const nextUnimpl = rawReconcile.gaps.unimplemented_requirements.filter((entry) => {
        if (!isRecord(entry)) return true;
        const rid = textOrEmpty(entry.id ?? entry.req_id).trim();
        return !rid || !verifiedReqIds.has(rid);
      });
      reconcile = {
        ...rawReconcile,
        gaps: {
          ...rawReconcile.gaps,
          unimplemented_requirements: nextUnimpl,
        },
        ...(isRecord(rawReconcile.summary)
          ? { summary: { ...rawReconcile.summary, unimplemented_requirement_count: nextUnimpl.length } }
          : {}),
      };
    }
  }
  return {
    schema: 1,
    kind: 'project',
    task_id: `project-${projectId}`,
    project_id: projectId,
    project: projectInfo,
    title: `${projectInfo.name || projectId} 测试报告`,
    status: overallProjectStatus(cases),
    run_ids: [...runIds],
    cases,
    results: summaryRows,
    ...(reconcile ? { sources: { reconcile } } : {}),
    environment,
    notes: [
      ...(checklist
        ? [
            `本次清单共 ${checklist.items.length} 项，已提交 ${checklist.items.filter((i) => i.done).length} 项。`,
            ...checklist.items.filter((i) => !i.done).map((i) => `未提交：${i.title ?? ''}`),
          ]
        : []),
      '通过冷启验真且具备独立断言证据的用例已入正式用例库；缺少断言证据的通过记录标记为未验证。',
    ],
    crud: { modules: crudCoverage(cases.map((item) => item.definition)), reason: String(coverageReason || '').trim() },
    ...(blockerRec ? { blocker: { category: String(blockerRec.category || ''), reason: String(blockerRec.reason || '') } } : {}),
    metadata: {
      created_at: times[0] ?? null,
      finished_at: times[times.length - 1] ?? null,
      case_ids: cases.map((item) => item.definition.id),
      ...(account ? { account_label: account } : {}),
    },
  };
}

