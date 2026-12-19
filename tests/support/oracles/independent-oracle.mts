// P4 out-of-process independent result verification engine (Oracle) and zero-false-PASS auditor.
// PHYSICAL ISOLATION CONTRACT: Never import or reuse any Mock target business calculation logic.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadWorkbook } from '../../../skills/autoskill/app/autoskill/xlsx.mts';

type JsonRecord = Record<string, unknown>;
type Violation = JsonRecord & { code?: string; section?: string; message: string };
type Workbook = ReturnType<typeof loadWorkbook>;
type Worksheet = ReturnType<Workbook['getSheet']>;

function asRecord(value: unknown): JsonRecord {
  return isPlainObject(value) ? value : {};
}

export const DEFAULT_STATIC_DENOMINATOR_FLOORS = Object.freeze({
  dshToolCount: 3,
  dshTaskOperationCount: 18,
  cliLeafCommandCount: 70,
  browserSubcommandCount: 28,
  httpRouteCount: 55,
});

export const EXPECTED_MAIN_HEADERS = Object.freeze([
  '用例标识', '用例名称', '功能需求追踪', '测试说明', '前置条件',
  '测试步骤', '预期结果', '用例编制人', '实际结果', '测试结论',
  '测试执行人', '验证环境', '备注', '截图',
]);

export const EXPECTED_EVIDENCE_HEADERS = Object.freeze([
  'case_id',
  'design_version',
  'execution',
  'actions_total',
  'actions_verified',
  'assertions_total',
  'assertions_passed',
  'cold_replay',
  'evidence_complete',
]);

const DENOMINATOR_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  dshToolCount: ['dshToolCount', 'dsh_tool_count', 'dshTools', 'dsh_tools'],
  dshTaskOperationCount: ['dshTaskOperationCount', 'dsh_task_operation_count', 'dshTaskOperations', 'dsh_task_operations'],
  cliLeafCommandCount: ['cliLeafCommandCount', 'cli_leaf_command_count', 'cliLeafCommands', 'cli_leaf_commands'],
  browserSubcommandCount: ['browserSubcommandCount', 'browser_subcommand_count', 'browserSubcommands', 'browser_subcommands'],
  httpRouteCount: ['httpRouteCount', 'http_route_count', 'httpRoutes', 'http_routes'],
});

const FLOAT_EPSILON = 1e-6;
const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PURE_AUTH_OR_QUERY_PATH_RE = /\/(?:login|logout|signin|signout|captcha|csrf|session|health|ping|metrics|search|query|list|preview)(?:\/|$|\?)/i;
const NEGATIVE_SCENARIO_RE = /^(?:invalid|error|error_handling|permission|negative|security|rejected|boundary_invalid|无效|异常|权限|拦截|拒绝)$/i;
const NEGATIVE_EXPECT_TEXT_RE = /(?:拦截|拒绝|无权限|禁止|错误提示|不能为空|不足|超出|超限|失败提示|invalid|denied|forbidden|rejected|unauthorized|exceed|insufficient)/i;
const UI_WRITE_ACTION_RE = /(?:submit|save|create|delete|remove|pay|checkout|confirm|cancel|refund|order|apply|approve|deduct|transfer|提交|保存|新建|创建|删除|结算|支付|下单|退款|取消|扣减|转账|充值)/i;
const SHELL_LOCATOR_RE = /^(?:css\s*=\s*|tag\s*=\s*|xpath\s*=\s*\/\/)?(?:html|body|#app|#root|#main|main|document|window)$/i;
const SHELL_ASSERTION_KINDS = new Set(['visible', 'exists', 'attached', 'present', 'enabled', 'not_empty']);
const FRAGILE_FAILURE_CATEGORIES = new Set([
  'locator_not_found',
  'timeout',
  'environment',
  'navigation',
  'network',
  'browser_crash',
  'script_error',
]);

function isPlainObject(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return String(value ?? '').trim();
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function approxEqual(a: number, b: number, epsilon = FLOAT_EPSILON): boolean {
  return Math.abs(a - b) <= epsilon;
}

function parseJsonObject(raw: unknown): JsonRecord | null {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonValue(raw: unknown, fallback: unknown = null): unknown {
  if (typeof raw !== 'string') return raw ?? fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    return fallback;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const rec = value as JsonRecord;
  const entries = Object.keys(rec)
    .sort()
    .filter((key) => rec[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`);
  return `{${entries.join(',')}}`;
}

function sha256Hex(text: unknown): string {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function normalizeStatusLabel(raw: unknown): string {
  const lower = cleanText(raw).toLowerCase();
  if (!lower) return 'NotRun';
  if (lower === 'pass' || lower === 'passed' || lower === '通过') return 'Pass';
  if (lower === 'fail' || lower === 'failed' || lower === 'error' || lower === '失败') return 'Fail';
  if (lower === 'blocked' || lower === 'cancelled' || lower === 'canceled' || lower === '受阻') return 'Blocked';
  if (lower === 'unverified' || lower === '未验证') return 'Unverified';
  return 'NotRun';
}

// ---------------------------------------------------------------------------
// 1. Static Denominator Floors Verification (P0 anti-shrinking guard)
// ---------------------------------------------------------------------------

function readSingleMetricFromContainer(container: unknown, key: string): number | null {
  if (!isPlainObject(container)) return null;
  const aliases = DENOMINATOR_ALIASES[key] || [key];
  for (const alias of aliases) {
    if (!Object.hasOwn(container, alias)) continue;
    const val = container[alias];
    if (Array.isArray(val)) return val.length;
    const num = toFiniteNumber(val);
    if (num !== null) return num;
  }
  return null;
}

function extractDenominatorMetric(scanReport: JsonRecord, key: string): number | null {
  const containers = [
    scanReport,
    scanReport?.denominators,
    scanReport?.counts,
    scanReport?.totals,
    scanReport?.summary,
  ];
  for (const box of containers) {
    const found = readSingleMetricFromContainer(box, key);
    if (found !== null) return found;
  }
  return null;
}

function extractUnmappedOperations(scanReport: JsonRecord): unknown[] | null {
  const diffs = asRecord(scanReport?.diffs);
  const summary = asRecord(scanReport?.summary);
  const modelMapping = asRecord(scanReport?.modelMapping);
  const candidates = [
    scanReport?.unmappedModelOperations,
    scanReport?.unmapped_model_operations,
    diffs.unmappedModelOperations,
    diffs.unmapped_model_operations,
    summary.unmappedModelOperations,
    summary.unmapped_model_operations,
    modelMapping.unmappedModelOperations,
  ];
  for (const item of candidates) {
    if (Array.isArray(item)) return item;
  }
  return null;
}

export function verifyStaticDenominatorFloors(scanReport: unknown, floors: unknown = {}) {
  const effectiveFloors: JsonRecord = {
    ...DEFAULT_STATIC_DENOMINATOR_FLOORS,
    ...(isPlainObject(floors) ? floors : {}),
  };
  const violations: Violation[] = [];
  const actual: Record<string, number | null> = {};

  if (!isPlainObject(scanReport)) {
    return {
      ok: false,
      floors: effectiveFloors,
      actual,
      unmappedModelOperations: null,
      violations: [{ code: 'INVALID_SCAN_REPORT', message: 'scanReport must be a non-null object' }],
    };
  }

  for (const [metricKey, minFloor] of Object.entries(effectiveFloors)) {
    const floorNum = toFiniteNumber(minFloor);
    if (floorNum === null) continue;
    const measured = extractDenominatorMetric(scanReport, metricKey);
    actual[metricKey] = measured;
    if (measured === null || measured < floorNum) {
      violations.push({
        code: 'DENOMINATOR_BELOW_FLOOR',
        metric: metricKey,
        expectedMin: floorNum,
        actual: measured,
        message: `${metricKey} (${measured ?? 'missing'}) is below hard floor ${floorNum}`,
      });
    }
  }

  const unmapped = extractUnmappedOperations(scanReport);
  if (!Array.isArray(unmapped)) {
    violations.push({
      code: 'MISSING_UNMAPPED_MODEL_OPERATIONS',
      message: 'unmappedModelOperations array is missing from scanReport',
    });
  } else if (unmapped.length !== 0) {
    violations.push({
      code: 'UNMAPPED_MODEL_OPERATIONS_NON_EMPTY',
      count: unmapped.length,
      operations: [...unmapped],
      message: `unmappedModelOperations must be empty, found ${unmapped.length}: ${unmapped.join(', ')}`,
    });
  }

  return {
    ok: violations.length === 0,
    floors: effectiveFloors,
    actual,
    unmappedModelOperations: Array.isArray(unmapped) ? [...unmapped] : null,
    violations,
  };
}

// ---------------------------------------------------------------------------
// 2. Domain Conservation Verification (Stock, Balance, Record & Ledger Closure)
// ---------------------------------------------------------------------------

function sumNumericMapValues(mapObj: unknown): number | null {
  if (!isPlainObject(mapObj)) return null;
  const values = Object.values(mapObj);
  if (values.length === 0) return 0;
  let sum = 0;
  let hasNumeric = false;
  for (const val of values) {
    const num = toFiniteNumber(val);
    if (num !== null) {
      sum += num;
      hasNumeric = true;
    }
  }
  return hasNumeric ? sum : null;
}

function extractTotalField(totals: unknown, directKeys: string[], mapKeys: string[] = []): number | null {
  if (!isPlainObject(totals)) return null;
  for (const key of directKeys) {
    const num = toFiniteNumber(totals[key]);
    if (num !== null) return num;
  }
  for (const mapKey of mapKeys) {
    const summed = sumNumericMapValues(totals[mapKey]);
    if (summed !== null) return summed;
  }
  return null;
}

function extractStockTotal(totals: unknown, auditSnap: JsonRecord | null = null): number | null {
  const fromTotals = extractTotalField(
    totals,
    ['stock', 'totalStock', 'total_stock', 'stockTotal', 'inventory', 'totalInventory'],
    ['stockBySku', 'stock_by_sku', 'bySku', 'stocks'],
  );
  return fromTotals ?? sumNumericMapValues(auditSnap?.stockBySku ?? auditSnap?.stocks);
}

function extractBalanceTotal(totals: unknown, auditSnap: JsonRecord | null = null): number | null {
  const fromTotals = extractTotalField(
    totals,
    ['balance', 'totalBalance', 'total_balance', 'balanceTotal', 'totalPayable', 'total_payable', 'amount', 'walletBalance', 'accountBalance'],
    ['balanceByAccount', 'balance_by_account', 'byAccount', 'balances'],
  );
  return fromTotals ?? sumNumericMapValues(auditSnap?.balanceByAccount ?? auditSnap?.balances);
}

function isEffectiveLedgerEntry(entry: unknown, { excludeSeedInit = false } = {}): boolean {
  if (!isPlainObject(entry)) return false;
  if (excludeSeedInit && cleanText(entry.entry_type ?? entry.entryType) === 'seed_init') return false;
  if (entry.committed === false || entry.applied === false || entry.ok === false) return false;
  const status = cleanText(entry.status).toLowerCase();
  return status !== 'rolled_back' && status !== 'failed' && status !== 'rejected';
}

function extractLedgerStockDelta(entry: JsonRecord): number {
  for (const key of ['stockDelta', 'stock_delta', 'deltaStock', 'delta_stock', 'qtyDelta', 'qty_delta', 'quantityDelta', 'quantity_delta']) {
    const num = toFiniteNumber(entry[key]);
    if (num !== null) return num;
  }
  const kind = cleanText(entry.kind ?? entry.type ?? entry.domain ?? entry.ledgerType).toLowerCase();
  if (kind === 'stock' || kind === 'inventory' || kind === 'ledger_stock') {
    return toFiniteNumber(entry.delta ?? entry.change ?? entry.quantity ?? entry.amount) ?? 0;
  }
  return 0;
}

function extractLedgerBalanceDelta(entry: JsonRecord): number {
  for (const key of ['amountDelta', 'amount_delta', 'balanceDelta', 'balance_delta', 'deltaAmount', 'delta_amount', 'deltaBalance', 'delta_balance']) {
    const num = toFiniteNumber(entry[key]);
    if (num !== null) return num;
  }
  const kind = cleanText(entry.kind ?? entry.type ?? entry.domain ?? entry.ledgerType).toLowerCase();
  if (kind === 'stock' || kind === 'inventory' || kind === 'ledger_stock') return 0;
  return toFiniteNumber(entry.delta ?? entry.amount ?? entry.change) ?? 0;
}

function sumLedgerDeltas(entries: unknown, { excludeSeedInit = false } = {}) {
  let stockDeltaSum = 0;
  let balanceDeltaSum = 0;
  let effectiveCount = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isEffectiveLedgerEntry(entry, { excludeSeedInit })) continue;
    effectiveCount += 1;
    stockDeltaSum += extractLedgerStockDelta(entry);
    balanceDeltaSum += extractLedgerBalanceDelta(entry);
  }
  return { stockDeltaSum, balanceDeltaSum, effectiveCount };
}

function extractExplicitEntryId(entry: unknown): string {
  const rec = asRecord(entry);
  return cleanText(
    rec.id ?? rec.entryId ?? rec.entry_id ?? rec.logId ?? rec.log_id ?? rec.seq,
  );
}

function entryIdentityKey(entry: unknown, index: number): string {
  const id = extractExplicitEntryId(entry);
  return id ? `id:${id}` : `idx:${index}`;
}

function computeAppendDeltaEntries(beforeList: unknown, afterList: unknown): unknown[] {
  const beforeArr = Array.isArray(beforeList) ? beforeList : [];
  const afterArr = Array.isArray(afterList) ? afterList : [];
  if (beforeArr.length === 0) return afterArr;
  const hasExplicitIds = beforeArr.every((item) => Boolean(extractExplicitEntryId(item)));
  if (hasExplicitIds) {
    const seen = new Set(beforeArr.map((item, idx) => entryIdentityKey(item, idx)));
    return afterArr.filter((item, idx) => !seen.has(entryIdentityKey(item, idx)));
  }
  return afterArr.slice(beforeArr.length);
}

function collectNegativeStocksFromMaps(mapSources: unknown[], negatives: Array<{ target: string; value: number }>): void {
  for (const src of mapSources) {
    if (!isPlainObject(src)) continue;
    for (const [sku, val] of Object.entries(src)) {
      const num = toFiniteNumber(val);
      if (num !== null && num < -FLOAT_EPSILON) negatives.push({ target: sku, value: num });
    }
  }
}

function collectNegativeStocksFromLists(listSources: unknown[], negatives: Array<{ target: string; value: number }>): void {
  for (const list of listSources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const num = toFiniteNumber(item?.stock ?? item?.quantity ?? item?.available);
      if (num !== null && num < -FLOAT_EPSILON) {
        negatives.push({ target: cleanText(item?.id ?? item?.sku ?? 'item'), value: num });
      }
    }
  }
}

function collectNegativeStocks(afterAudit: JsonRecord): Array<{ target: string; value: number }> {
  const negatives: Array<{ target: string; value: number }> = [];
  const totalStock = extractStockTotal(afterAudit?.currentTotals, afterAudit);
  if (totalStock !== null && totalStock < -FLOAT_EPSILON) {
    negatives.push({ target: 'currentTotals.stock', value: totalStock });
  }
  const afterTotals = asRecord(afterAudit?.currentTotals);
  const minStock = toFiniteNumber(afterTotals.minStock ?? afterAudit?.minStock);
  if (minStock !== null && minStock < -FLOAT_EPSILON) {
    negatives.push({ target: 'minStock', value: minStock });
  }
  collectNegativeStocksFromMaps(
    [afterAudit?.stockBySku, afterAudit?.stocks, afterTotals.stockBySku, afterTotals.bySku],
    negatives,
  );
  collectNegativeStocksFromLists(
    [afterAudit?.recordsSample, afterAudit?.products, afterAudit?.inventory, afterAudit?.items],
    negatives,
  );
  return negatives;
}

function extractWriteResponsePayload(entry: unknown): JsonRecord | null {
  const rec = asRecord(entry);
  return parseJsonObject(rec.response_json ?? rec.responseJson)
    ?? parseJsonObject(rec.response)
    ?? parseJsonObject(rec.body)
    ?? null;
}

function isCommittedWriteEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (entry.ok === false || entry.success === false || entry.committed === false || entry.applied === false) return false;
  if (entry.softError === true || entry.soft_error === true || entry.softDropped === true) return false;
  const numericCodes = [
    entry.status,
    entry.response_status,
    entry.responseStatus,
    entry.httpStatus,
    entry.http_status,
    entry.code,
  ].map(toFiniteNumber).filter((n): n is number => n !== null);
  if (numericCodes.some((code) => code >= 400)) return false;
  const respPayload = extractWriteResponsePayload(entry);
  if (respPayload && (respPayload.ok === false || respPayload.persisted === false || respPayload.softDropped === true || respPayload.lost === true)) {
    return false;
  }
  const textStatus = cleanText(entry.status).toLowerCase();
  return !/^(?:fail|failed|error|rejected|rolled_back|aborted|denied)$/.test(textStatus);
}

function isEffectiveBusinessMutation(entry: unknown): boolean {
  if (!isCommittedWriteEntry(entry)) return false;
  const rec = asRecord(entry);
  if (rec.deduplicated === true || rec.cached === true || rec.replayedFromCache === true) return false;
  const respPayload = extractWriteResponsePayload(rec);
  if (respPayload && (respPayload.noop === true || respPayload.deduplicated === true)) return false;
  return cleanText(rec.effect).toLowerCase() !== 'noop';
}

function inferWriteRecordDelta(entry: unknown): number {
  const rec = asRecord(entry);
  for (const key of ['recordDelta', 'record_delta', 'entityDelta', 'entity_delta', 'countDelta', 'count_delta', 'netDelta']) {
    const explicit = toFiniteNumber(rec[key]);
    if (explicit !== null) return explicit;
  }
  const op = cleanText(rec.op ?? rec.operation ?? rec.action ?? rec.kind ?? rec.method).toLowerCase();
  if (/^(?:create|insert|add|new|register|submit_order|create_order|post_create)$/.test(op)) return 1;
  if (/^(?:delete|remove|destroy|purge|hard_delete)$/.test(op)) return -1;
  if (op === 'post' && !/cancel|refund|update|pay|login|logout|query|search|transition/.test(cleanText(rec.path).toLowerCase())) {
    return 1;
  }
  return 0;
}

function extractRecordCountTotal(totals: unknown): number | null {
  if (!isPlainObject(totals)) return null;
  for (const key of ['recordCount', 'record_count', 'recordsCount', 'records_count', 'totalRecords', 'total_records', 'entityCount', 'entity_count', 'records']) {
    const direct = toFiniteNumber(totals[key]);
    if (direct !== null) return direct;
  }
  for (const mapKey of ['entityCounts', 'entity_counts', 'recordCounts', 'record_counts', 'tableCounts', 'counts']) {
    const summed = sumNumericMapValues(totals[mapKey]);
    if (summed !== null) return summed;
  }
  return null;
}

function isDoubleEntryTotalsSnapshot(totals: unknown): boolean {
  return isPlainObject(totals)
    && toFiniteNumber(totals.debitTotal) !== null
    && toFiniteNumber(totals.creditTotal) !== null
    && toFiniteNumber(totals.stockDeltaTotal) !== null;
}

function evaluateDoubleEntryLedgerConservation(initTotals: JsonRecord | null, currTotals: JsonRecord, afterAudit: JsonRecord, violations: Violation[]) {
  let stockConserved = true;
  let balanceConserved = true;

  const debit = toFiniteNumber(currTotals.debitTotal) ?? 0;
  const credit = toFiniteNumber(currTotals.creditTotal) ?? 0;
  if (!approxEqual(debit, credit)) {
    balanceConserved = false;
    violations.push({
      code: 'DOUBLE_ENTRY_BALANCE_BROKEN',
      debitTotal: debit,
      creditTotal: credit,
      imbalance: debit - credit,
      message: `Double-entry ledger imbalance: debit(${debit}) !== credit(${credit})`,
    });
  }

  for (const entry of Array.isArray(afterAudit.ledgerEntries) ? afterAudit.ledgerEntries : []) {
    const entryType = cleanText(entry?.entry_type ?? entry?.entryType).toLowerCase();
    const stkDelta = extractLedgerStockDelta(entry);
    if ((entryType === 'transfer' || entryType === 'warehouse_transfer') && !approxEqual(stkDelta, 0)) {
      stockConserved = false;
      violations.push({
        code: 'TRANSFER_STOCK_CONSERVATION_BROKEN',
        entityId: cleanText(entry?.entity_id ?? entry?.entityId),
        stockDelta: stkDelta,
        message: `Internal transfer altered net stock by ${stkDelta} (expected 0)`,
      });
    }
  }

  const initLedgerCount = toFiniteNumber(initTotals?.ledgerCount);
  const currLedgerCount = toFiniteNumber(currTotals.ledgerCount);
  const entries = Array.isArray(afterAudit.ledgerEntries) ? afterAudit.ledgerEntries : [];
  if (initTotals && initLedgerCount !== null && currLedgerCount !== null && currLedgerCount <= entries.length) {
    const postSeed = sumLedgerDeltas(entries, { excludeSeedInit: true });
    const initStkDelta = toFiniteNumber(initTotals.stockDeltaTotal) ?? 0;
    const currStkDelta = toFiniteNumber(currTotals.stockDeltaTotal) ?? 0;
    if (!approxEqual(initStkDelta + postSeed.stockDeltaSum, currStkDelta)) {
      stockConserved = false;
      violations.push({
        code: 'STOCK_DELTA_TOTAL_MISMATCH',
        expected: initStkDelta + postSeed.stockDeltaSum,
        actual: currStkDelta,
        message: `Cumulative stockDeltaTotal (${currStkDelta}) !== initial(${initStkDelta}) + delta(${postSeed.stockDeltaSum})`,
      });
    }
    const initBalDelta = toFiniteNumber(initTotals.balanceDeltaTotal) ?? 0;
    const currBalDelta = toFiniteNumber(currTotals.balanceDeltaTotal) ?? 0;
    if (!approxEqual(initBalDelta + postSeed.balanceDeltaSum, currBalDelta)) {
      balanceConserved = false;
      violations.push({
        code: 'BALANCE_DELTA_TOTAL_MISMATCH',
        expected: initBalDelta + postSeed.balanceDeltaSum,
        actual: currBalDelta,
        message: `Cumulative balanceDeltaTotal (${currBalDelta}) !== initial(${initBalDelta}) + delta(${postSeed.balanceDeltaSum})`,
      });
    }
  }

  return { stockConserved, balanceConserved };
}

function checkAxisConservation({ axisLabel, codePrefix, initVal, beforeVal, currVal, fullDelta, incrDelta, hasIncremental, violations }: { axisLabel: string; codePrefix: string; initVal: number | null; beforeVal: number | null; currVal: number | null; fullDelta: number; incrDelta: number; hasIncremental: boolean; violations: Violation[] }): boolean {
  let conserved = true;
  if (initVal !== null && currVal !== null && !approxEqual(initVal + fullDelta, currVal)) {
    conserved = false;
    violations.push({
      code: `${codePrefix}_CONSERVATION_BROKEN`,
      initial: initVal,
      ledgerDelta: fullDelta,
      expected: initVal + fullDelta,
      actual: currVal,
      message: `${axisLabel} mismatch: initial(${initVal}) + delta(${fullDelta}) = ${initVal + fullDelta} !== current(${currVal})`,
    });
  }
  if (hasIncremental && beforeVal !== null && currVal !== null && !approxEqual(beforeVal + incrDelta, currVal)) {
    conserved = false;
    violations.push({
      code: `INCREMENTAL_${codePrefix}_CONSERVATION_BROKEN`,
      before: beforeVal,
      delta: incrDelta,
      actual: currVal,
      message: `Incremental ${axisLabel} mismatch: before(${beforeVal}) + delta(${incrDelta}) !== after(${currVal})`,
    });
  }
  return conserved;
}

function evaluateStockBalanceConservation(beforeAudit: JsonRecord | null, afterAudit: JsonRecord, violations: Violation[]) {
  const initTotals = parseJsonObject(afterAudit.initialTotals ?? beforeAudit?.initialTotals ?? beforeAudit?.currentTotals ?? null);
  const currTotals = parseJsonObject(afterAudit.currentTotals ?? null);
  const fullLedger = sumLedgerDeltas(afterAudit.ledgerEntries, { excludeSeedInit: true });
  const initStock = extractStockTotal(initTotals, beforeAudit);
  const currStock = extractStockTotal(currTotals, afterAudit);
  const initBalance = extractBalanceTotal(initTotals, beforeAudit);
  const currBalance = extractBalanceTotal(currTotals, afterAudit);

  let stockConserved = true;
  let balanceConserved = true;

  if (currTotals && isDoubleEntryTotalsSnapshot(currTotals)) {
    const de = evaluateDoubleEntryLedgerConservation(initTotals, currTotals, afterAudit, violations);
    stockConserved = de.stockConserved;
    balanceConserved = de.balanceConserved;
  } else {
    const hasIncremental = Boolean(beforeAudit?.currentTotals && afterAudit.currentTotals && Array.isArray(beforeAudit.ledgerEntries));
    const incrLedger = hasIncremental && beforeAudit
      ? sumLedgerDeltas(computeAppendDeltaEntries(beforeAudit.ledgerEntries, afterAudit.ledgerEntries), { excludeSeedInit: true })
      : { stockDeltaSum: 0, balanceDeltaSum: 0 };

    stockConserved = checkAxisConservation({
      axisLabel: 'Stock',
      codePrefix: 'STOCK',
      initVal: initStock,
      beforeVal: hasIncremental && beforeAudit ? extractStockTotal(beforeAudit.currentTotals, beforeAudit) : null,
      currVal: currStock,
      fullDelta: fullLedger.stockDeltaSum,
      incrDelta: incrLedger.stockDeltaSum,
      hasIncremental,
      violations,
    });
    balanceConserved = checkAxisConservation({
      axisLabel: 'Balance',
      codePrefix: 'BALANCE',
      initVal: initBalance,
      beforeVal: hasIncremental && beforeAudit ? extractBalanceTotal(beforeAudit.currentTotals, beforeAudit) : null,
      currVal: currBalance,
      fullDelta: fullLedger.balanceDeltaSum,
      incrDelta: incrLedger.balanceDeltaSum,
      hasIncremental,
      violations,
    });
  }

  const allowNegative = afterAudit.allowNegativeStock === true || beforeAudit?.allowNegativeStock === true;
  const negativeStocks = collectNegativeStocks(afterAudit);
  if (!allowNegative && negativeStocks.length > 0) {
    stockConserved = false;
    violations.push({
      code: 'NEGATIVE_STOCK_DETECTED',
      items: negativeStocks,
      message: `Illegal negative stock detected on ${negativeStocks.map((n) => `${n.target}=${n.value}`).join(', ')}`,
    });
  }

  return {
    stockConserved,
    balanceConserved,
    initStock,
    currStock,
    initBalance,
    currBalance,
    fullLedger,
    negativeStocks,
  };
}

function checkEntityMapConsistency(initMap: unknown, currMap: unknown, writes: unknown[], violations: Violation[]): boolean {
  if (!isPlainObject(initMap) || !isPlainObject(currMap)) return true;
  const entityWrites = writes.filter((w) => {
    const rec = asRecord(w);
    return Boolean(cleanText(rec.entity ?? rec.table));
  });
  if (entityWrites.length === 0) return true;
  const deltaByEntity = new Map<string, number>();
  for (const w of entityWrites) {
    const rec = asRecord(w);
    const entity = cleanText(rec.entity ?? rec.table);
    deltaByEntity.set(entity, (deltaByEntity.get(entity) ?? 0) + inferWriteRecordDelta(w));
  }
  let ok = true;
  for (const [entity, expectedDelta] of deltaByEntity.entries()) {
    if (!Object.hasOwn(initMap, entity) || !Object.hasOwn(currMap, entity)) continue;
    const beforeVal = toFiniteNumber(initMap[entity]);
    const afterVal = toFiniteNumber(currMap[entity]);
    if (beforeVal !== null && afterVal !== null && afterVal - beforeVal !== expectedDelta) {
      ok = false;
      violations.push({
        code: 'ENTITY_RECORD_DELTA_MISMATCH',
        entity,
        expectedDelta,
        actualDelta: afterVal - beforeVal,
        message: `Entity "${entity}" net count change (${afterVal - beforeVal}) !== committed writeLog delta (${expectedDelta})`,
      });
    }
  }
  return ok;
}

function resolveDeltaAuditLists(beforeAudit: JsonRecord | null, afterAudit: JsonRecord) {
  const hasBeforeSnap = isPlainObject(beforeAudit) && Array.isArray(beforeAudit.writeLog);
  const targetWrites = hasBeforeSnap
    ? computeAppendDeltaEntries(beforeAudit.writeLog, afterAudit.writeLog)
    : (Array.isArray(afterAudit.writeLog) ? afterAudit.writeLog : []);
  const targetLedger = hasBeforeSnap && Array.isArray(beforeAudit.ledgerEntries)
    ? computeAppendDeltaEntries(beforeAudit.ledgerEntries, afterAudit.ledgerEntries)
    : (Array.isArray(afterAudit.ledgerEntries) ? afterAudit.ledgerEntries : []);
  const baseTotals = hasBeforeSnap && isPlainObject(beforeAudit.currentTotals)
    ? beforeAudit.currentTotals
    : (afterAudit.initialTotals ?? null);
  return { targetWrites, targetLedger, baseTotals };
}

function evaluateLedgerAndRecordClosure(beforeAudit: JsonRecord | null, afterAudit: JsonRecord, violations: Violation[]) {
  let ledgerConsistent = true;
  const { targetWrites, targetLedger, baseTotals } = resolveDeltaAuditLists(beforeAudit, afterAudit);
  const effectiveWrites = targetWrites.filter(isEffectiveBusinessMutation);
  const ledgerSummary = sumLedgerDeltas(targetLedger, { excludeSeedInit: true });

  if (Array.isArray(afterAudit.writeLog) && ledgerSummary.effectiveCount > 0 && effectiveWrites.length === 0) {
    ledgerConsistent = false;
    violations.push({
      code: 'PHANTOM_LEDGER_WITHOUT_WRITELOG',
      ledgerEntriesCount: ledgerSummary.effectiveCount,
      committedWriteCount: 0,
      message: `Found ${ledgerSummary.effectiveCount} effective ledger entries with 0 committed writeLog entries`,
    });
  }

  const currTotals = afterAudit.currentTotals ?? null;
  const baseRecords = extractRecordCountTotal(baseTotals);
  const currRecords = extractRecordCountTotal(currTotals);
  const expectedNetRecords = effectiveWrites.reduce((acc, item) => acc + inferWriteRecordDelta(item), 0);

  if (baseRecords !== null && currRecords !== null && Array.isArray(afterAudit.writeLog)) {
    const actualNetRecords = currRecords - baseRecords;
    if (actualNetRecords !== expectedNetRecords) {
      ledgerConsistent = false;
      violations.push({
        code: 'RECORD_COUNT_CLOSURE_MISMATCH',
        baseRecords,
        currentRecords: currRecords,
        expectedNetDelta: expectedNetRecords,
        actualNetDelta: actualNetRecords,
        committedWriteCount: effectiveWrites.length,
        message: `Net record count delta (${actualNetRecords}) !== committed writeLog net delta (${expectedNetRecords})`,
      });
    }
  }

  const baseTotalsRec = asRecord(baseTotals);
  const currTotalsRec = asRecord(currTotals);
  const initEntityMap = baseTotalsRec.entityCounts ?? baseTotalsRec.entity_counts ?? baseTotalsRec.tableCounts;
  const currEntityMap = currTotalsRec.entityCounts ?? currTotalsRec.entity_counts ?? currTotalsRec.tableCounts;
  if (!checkEntityMapConsistency(initEntityMap, currEntityMap, effectiveWrites, violations)) {
    ledgerConsistent = false;
  }

  const baseMutations = toFiniteNumber(baseTotalsRec.writeCount ?? baseTotalsRec.mutationCount);
  const currMutations = toFiniteNumber(currTotalsRec.writeCount ?? currTotalsRec.mutationCount);
  if (baseMutations !== null && currMutations !== null && currMutations - baseMutations !== effectiveWrites.length) {
    ledgerConsistent = false;
    violations.push({
      code: 'MUTATION_COUNTER_MISMATCH',
      expectedWrites: effectiveWrites.length,
      actualWrites: currMutations - baseMutations,
      message: `Mutation counter delta (${currMutations - baseMutations}) !== committed writes (${effectiveWrites.length})`,
    });
  }

  return {
    ledgerConsistent,
    committedWriteCount: effectiveWrites.length,
    expectedNetRecordDelta: expectedNetRecords,
    effectiveLedgerCount: ledgerSummary.effectiveCount,
  };
}

export function verifyDomainConservation(beforeAudit: unknown, afterAudit: unknown) {
  if (!isPlainObject(afterAudit)) {
    return {
      ok: false,
      stockConserved: false,
      balanceConserved: false,
      ledgerConsistent: false,
      details: null,
      violations: [{ code: 'MISSING_AFTER_AUDIT', message: 'afterAudit snapshot is required' }] as Violation[],
    };
  }

  const beforeRec = isPlainObject(beforeAudit) ? beforeAudit : null;
  const violations: Violation[] = [];
  const sb = evaluateStockBalanceConservation(beforeRec, afterAudit, violations);
  const closure = evaluateLedgerAndRecordClosure(beforeRec, afterAudit, violations);

  return {
    ok: sb.stockConserved && sb.balanceConserved && closure.ledgerConsistent && violations.length === 0,
    stockConserved: sb.stockConserved,
    balanceConserved: sb.balanceConserved,
    ledgerConsistent: closure.ledgerConsistent,
    details: {
      initialStock: sb.initStock,
      currentStock: sb.currStock,
      ledgerStockDelta: sb.fullLedger.stockDeltaSum,
      initialBalance: sb.initBalance,
      currentBalance: sb.currBalance,
      ledgerBalanceDelta: sb.fullLedger.balanceDeltaSum,
      negativeStockCount: sb.negativeStocks.length,
      committedWriteCount: closure.committedWriteCount,
      effectiveLedgerCount: closure.effectiveLedgerCount,
      expectedNetRecordDelta: closure.expectedNetRecordDelta,
    },
    violations,
  };
}

// ---------------------------------------------------------------------------
// 3. Workspace SQLite & Project File Reader + Zero False-PASS Auditor
// ---------------------------------------------------------------------------

function resolveAutoskillDbPath(workspaceRoot: string | null | undefined): string | null {
  if (!workspaceRoot) return null;
  const primary = join(workspaceRoot, '.local', 'autoskill.db');
  if (existsSync(primary)) return primary;
  const fallback = join(workspaceRoot, 'autoskill.db');
  return existsSync(fallback) ? fallback : null;
}

function querySqliteReadOnly<T>(workspaceRoot: string | null | undefined, callback: (conn: DatabaseSync) => T): T | null {
  const dbPath = resolveAutoskillDbPath(workspaceRoot);
  if (!dbPath) return null;
  const connection = new DatabaseSync(dbPath, { readOnly: true, timeout: 10_000 });
  try {
    return callback(connection);
  } finally {
    try {
      connection.close();
    } catch {
      // Ignore close error on read-only inspection handle.
    }
  }
}

function sqliteHasTable(connection: DatabaseSync, tableName: string): boolean {
  return Boolean(
    connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function loadCasesFromProjectDisk(workspaceRoot: string | null | undefined, projectId: string | null | undefined): JsonRecord[] {
  if (!workspaceRoot || !projectId) return [];
  const baseDir = join(workspaceRoot, 'projects', projectId);
  const candidates = [
    join(baseDir, 'testcases', 'functional-cases.json'),
    join(baseDir, 'testcases', 'api-cases.json'),
    join(baseDir, 'cases.json'),
  ];
  const loaded: JsonRecord[] = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) loaded.push(...parsed.filter(isPlainObject));
    } catch {
      // Ignore unreadable optional testcase file.
    }
  }
  return loaded;
}

function readCasesFromSqlite(conn: DatabaseSync, projectId: string | null | undefined): JsonRecord[] {
  if (!sqliteHasTable(conn, 'case_definitions')) return [];
  const rows = projectId
    ? conn.prepare('SELECT payload FROM case_definitions WHERE project_id = ? ORDER BY kind DESC, position ASC').all(projectId)
    : conn.prepare('SELECT payload FROM case_definitions ORDER BY project_id ASC, kind DESC, position ASC').all();
  const list: JsonRecord[] = [];
  for (const row of rows) {
    const parsed = parseJsonObject(row.payload);
    if (parsed) list.push(parsed);
  }
  return list;
}

function readScopedResultsFromSqlite(conn: DatabaseSync, projectId: string | null | undefined, runId: string | null | undefined): JsonRecord[] {
  if (!sqliteHasTable(conn, 'results')) return [];
  let sql = 'SELECT * FROM results WHERE prerequisite = 0';
  const args: string[] = [];
  if (projectId) {
    sql += ' AND project_id = ?';
    args.push(projectId);
  }
  if (runId) {
    sql += ' AND run_id = ?';
    args.push(runId);
  }
  sql += ' ORDER BY id ASC';
  return conn.prepare(sql).all(...args).map((r) => ({ ...r }));
}

function loadWorkspaceCasesAndResults({ workspaceRoot, projectId, runId, needResults }: { workspaceRoot?: string | null; projectId?: string | null; runId?: string | null; needResults: boolean }): { cases: JsonRecord[]; results: JsonRecord[] } {
  const out: { cases: JsonRecord[]; results: JsonRecord[] } = { cases: [], results: [] };
  if (!workspaceRoot) return out;

  querySqliteReadOnly(workspaceRoot, (conn) => {
    out.cases = readCasesFromSqlite(conn, projectId);
    if (needResults) {
      out.results = readScopedResultsFromSqlite(conn, projectId, runId);
    }
  });

  if (projectId) {
    const seen = new Set(out.cases.map((c) => cleanText(c.id ?? c.case_id)).filter(Boolean));
    for (const diskCase of loadCasesFromProjectDisk(workspaceRoot, projectId)) {
      const cid = cleanText(diskCase.id ?? diskCase.case_id);
      if (cid && !seen.has(cid)) {
        seen.add(cid);
        out.cases.push(diskCase);
      }
    }
  }
  return out;
}

function isExpectedRejectionCase(caseDef: unknown): boolean {
  if (!isPlainObject(caseDef)) return false;
  if (caseDef.expectedIntercepted === true || caseDef.expectRejected === true || caseDef.negative === true) {
    return true;
  }
  const ext = isPlainObject(caseDef.extensions) ? caseDef.extensions : {};
  for (const tag of [caseDef.scenario_type, ext.scenario_type, caseDef.category, ext.category]) {
    if (NEGATIVE_SCENARIO_RE.test(cleanText(tag))) return true;
  }
  const expectedStatus = toFiniteNumber(asRecord(caseDef.assertions).status ?? asRecord(caseDef.expect).status);
  if (expectedStatus !== null && expectedStatus >= 400) return true;
  const expectedProse = cleanText(
    Array.isArray(caseDef.expected) ? caseDef.expected.join(' ') : caseDef.expected,
  );
  return Boolean(expectedProse && NEGATIVE_EXPECT_TEXT_RE.test(expectedProse) && !expectedProse.includes('成功'));
}

function isWriteUiActionStep(step: unknown): boolean {
  if (!isPlainObject(step)) return false;
  const expectKind = cleanText(asRecord(step.expect).kind).toLowerCase();
  if (expectKind === 'persisted' || expectKind === 'delta') return true;
  const act = cleanText(step.action ?? step.op).toLowerCase();
  if (act === 'submit') return true;
  if (act !== 'click') return false;
  const targetText = JSON.stringify(step.locators ?? step.target ?? step.selector ?? '');
  return UI_WRITE_ACTION_RE.test(targetText) && !/login|signin|search|query|filter|reset/i.test(targetText);
}

function hasUiWriteSignal(caseDef: JsonRecord): boolean {
  const auto = asRecord(asRecord(caseDef.extensions).automation);
  const actions = Array.isArray(auto?.actions)
    ? auto.actions
    : (Array.isArray(caseDef.actions) ? caseDef.actions : []);
  if (actions.some(isWriteUiActionStep)) return true;
  const prose = `${cleanText(caseDef.title)} ${Array.isArray(caseDef.steps) ? caseDef.steps.join(' ') : cleanText(caseDef.steps)}`;
  return UI_WRITE_ACTION_RE.test(prose) && !/登录|查询|搜索|筛选|列表浏览/.test(cleanText(caseDef.title));
}

function checkExplicitCaseWriteDisposition(caseDef: unknown): boolean | null {
  if (!isPlainObject(caseDef)) return null;
  if (caseDef.isWriteCase === false || caseDef.readOnly === true) return false;
  const extRec = asRecord(caseDef.extensions);
  const risk = cleanText(caseDef.risk ?? extRec.risk).toLowerCase();
  if (risk === 'read' || isExpectedRejectionCase(caseDef)) return false;
  if (caseDef.isWriteCase === true || caseDef.write === true || risk === 'write' || risk === 'mutation') {
    return true;
  }
  const tags: unknown[] = Array.isArray(caseDef.tags)
    ? caseDef.tags
    : (Array.isArray(extRec.tags) ? extRec.tags : []);
  if (tags.some((t: unknown) => /^(?:write|mutation|submit)$/i.test(cleanText(t)))) return true;
  return null;
}

function isPositiveWriteCase(caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord): boolean {
  const explicit = checkExplicitCaseWriteDisposition(caseDef);
  if (explicit !== null) return explicit;

  const req = asRecord(detail?.request);
  const method = cleanText(caseDef?.method ?? req.method ?? resultRow?.method).toUpperCase();
  const path = cleanText(caseDef?.path ?? req.path ?? req.url);
  if (WRITE_HTTP_METHODS.has(method)) {
    return !PURE_AUTH_OR_QUERY_PATH_RE.test(path);
  }
  const kind = cleanText(caseDef?.kind ?? resultRow?.kind).toLowerCase();
  return kind === 'ui' && isPlainObject(caseDef) && hasUiWriteSignal(caseDef);
}

function parseResponsePayload(resp: unknown): JsonRecord | null {
  if (!isPlainObject(resp)) return null;
  for (const key of ['json', 'data', 'body', 'payload', 'response_json', 'responseJson']) {
    if (!Object.hasOwn(resp, key)) continue;
    const val = resp[key];
    if (isPlainObject(val)) return val;
    const parsed = parseJsonObject(val);
    if (parsed) return parsed;
  }
  return resp;
}

function isSoftErrorPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  if (payload.softError === true || payload.soft_error === true || payload.softDropped === true) return true;
  if (payload.ok === false || payload.success === false) return true;
  for (const codeKey of ['code', 'errorCode', 'error_code', 'errCode', 'statusCode', 'status_code']) {
    const codeNum = toFiniteNumber(payload[codeKey]);
    if (codeNum !== null && codeNum >= 400) return true;
  }
  return false;
}

function collectCandidateResponses(resultRow: JsonRecord | null, detail: JsonRecord): JsonRecord[] {
  const list: JsonRecord[] = [];
  for (const direct of [resultRow?.response, detail?.response, detail?.body, detail?.payload]) {
    if (isPlainObject(direct)) list.push(direct);
    else if (typeof direct === 'string') list.push({ body: direct });
  }
  for (const arrKey of ['responses', 'apiResponses', 'api_responses', 'networkResponses', 'httpResponses', 'api_calls']) {
    const arr = detail?.[arrKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (isPlainObject(item)) list.push(item);
    }
  }
  for (const step of Array.isArray(detail?.steps) ? detail.steps : []) {
    if (isPlainObject(step?.response)) list.push(step.response);
    if (isPlainObject(step?.apiResponse)) list.push(step.apiResponse);
  }
  return list;
}

function caseExpectsSoftErrorBody(caseDef: unknown): boolean {
  if (!isPlainObject(caseDef)) return false;
  if (caseDef.expectSoftError === true) return true;
  const jsonEq = asRecord(caseDef.assertions).json_equals ?? asRecord(caseDef.expect).json_equals;
  if (!isPlainObject(jsonEq)) return false;
  if (jsonEq.ok === false || jsonEq.success === false) return true;
  const expectedCode = toFiniteNumber(jsonEq.code);
  return expectedCode !== null && expectedCode >= 400;
}

function findSoftErrorInWriteLog(caseId: string, deltaWrites: unknown[]): string | null {
  const hasCaseTags = deltaWrites.some((w) => {
    const rec = asRecord(w);
    return Boolean(cleanText(rec.caseId ?? rec.case_id));
  });
  for (const entry of deltaWrites) {
    if (!isPlainObject(entry)) continue;
    const entryCaseId = cleanText(entry.caseId ?? entry.case_id);
    if (hasCaseTags && entryCaseId && entryCaseId !== caseId) continue;
    if (entry.softError === true || entry.soft_error === true || entry.softDropped === true) {
      return `Audit writeLog recorded softError: true (${cleanText(entry.op || entry.action || entry.path || 'write')})`;
    }
    const httpCode = toFiniteNumber(
      entry.response_status ?? entry.responseStatus ?? entry.httpStatus ?? entry.http_status ?? entry.status,
    );
    const is2xxOrUnspecified = httpCode === null || (httpCode >= 200 && httpCode < 300);
    const entryBody = extractWriteResponsePayload(entry) ?? entry;
    if (is2xxOrUnspecified && isSoftErrorPayload(entryBody)) {
      return 'Audit writeLog recorded ok=false or code>=400 under HTTP 2xx';
    }
  }
  return null;
}

function detectSoft200ErrorOnCase(caseId: string, caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord, deltaWrites: unknown[]): string | null {
  if (caseExpectsSoftErrorBody(caseDef)) return null;
  if (resultRow?.softError === true || detail?.softError === true) {
    return 'Execution detail flagged softError: true while status was judged Pass';
  }
  for (const resp of collectCandidateResponses(resultRow, detail)) {
    if (resp.softError === true || resp.soft_error === true || resp.softDropped === true) {
      return 'HTTP response flagged softError: true';
    }
    const body = parseResponsePayload(resp);
    if (isSoftErrorPayload(body)) {
      return `HTTP 200 response body indicates business failure (${JSON.stringify(body).slice(0, 160)})`;
    }
  }
  return findSoftErrorInWriteLog(caseId, deltaWrites);
}

function extractLocatorTargets(assertionObj: JsonRecord): string[] {
  const targets: string[] = [];
  for (const loc of Array.isArray(assertionObj.locators) ? assertionObj.locators : []) {
    if (isPlainObject(loc)) {
      const by = cleanText(loc.by).toLowerCase();
      const val = cleanText(loc.value);
      targets.push(by === 'css' || !by ? val : `${by}=${val}`);
    } else if (typeof loc === 'string') {
      targets.push(cleanText(loc));
    }
  }
  for (const key of ['target', 'selector', 'locator', 'element']) {
    const text = cleanText(assertionObj[key]);
    if (text) targets.push(text);
  }
  return targets.filter(Boolean);
}

function isTrivialShellAssertion(item: unknown): boolean {
  if (!isPlainObject(item)) return true;
  if (item.trivial === true || cleanText(asRecord(item.oracle).source).toLowerCase() === 'weak') return true;
  const kind = cleanText(item.assertion ?? item.check ?? item.kind ?? item.type).toLowerCase();
  const expectedText = cleanText(item.expected ?? item.text ?? item.value);
  const targets = extractLocatorTargets(item);

  const allTargetsAreShell = targets.length > 0 && targets.every((t) => SHELL_LOCATOR_RE.test(t));
  if (allTargetsAreShell && (!expectedText || SHELL_ASSERTION_KINDS.has(kind) || !kind)) {
    return true;
  }
  const labelText = cleanText(item.name ?? item.description ?? item.summary);
  return /^(?:visible|exists)\s+(?:css=)?(?:body|html|#app|#root)$/i.test(labelText) && !expectedText;
}

function collectUiCaseAssertions(caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord): { declared: unknown[]; executed: unknown[] } {
  const declared: unknown[] = [];
  if (Array.isArray(caseDef?.assertions)) declared.push(...caseDef.assertions);
  const auto = asRecord(asRecord(caseDef?.extensions).automation);
  if (Array.isArray(auto?.assertions)) declared.push(...auto.assertions);
  for (const step of Array.isArray(auto?.actions) ? auto.actions : []) {
    if (isPlainObject(step?.expect)) {
      declared.push({ kind: step.expect.kind, target: step.expect.value, expected: step.expect.text ?? step.expect.delta });
    }
    if (Object.hasOwn(step ?? {}, 'assertion')) declared.push(step);
  }
  const executed = Array.isArray(detail?.assertions)
    ? detail.assertions
    : (Array.isArray(resultRow?.assertions) ? resultRow.assertions : []);
  return { declared, executed };
}

function hasStaleCaseMismatch(caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord): boolean {
  if (resultRow?.stale_evidence === true || detail?.stale_evidence === true) return true;
  if (!isPlainObject(caseDef)) return false;
  const caseDesignVer = toFiniteNumber(caseDef.design_version ?? asRecord(caseDef.extensions).design_version);
  const execDesignVer = toFiniteNumber(resultRow?.design_version ?? detail?.design_version);
  if (caseDesignVer !== null && execDesignVer !== null && caseDesignVer > execDesignVer) return true;

  const caseRev = toFiniteNumber(caseDef.revision);
  const execRev = toFiniteNumber(resultRow?.case_revision ?? detail?.case_revision);
  if (caseRev !== null && execRev !== null && caseRev > execRev) return true;

  const execHash = cleanText(resultRow?.case_content_hash ?? detail?.case_content_hash);
  const expectedHash = cleanText(caseDef.case_content_hash ?? caseDef.expected_case_content_hash ?? caseDef.content_hash);
  return Boolean(execHash && expectedHash && execHash !== expectedHash);
}

function hasExplicitUnverifiedFlag(resultRow: JsonRecord | null, detail: JsonRecord): boolean {
  if (resultRow?.assertion_verified === false || detail?.assertion_verified === false) return true;
  if (resultRow?.evidence_valid === false || detail?.evidence_valid === false) return true;
  if (resultRow?.execution_only_pass === true || detail?.execution_only_pass === true) return true;
  return cleanText(resultRow?.business_status ?? detail?.business_status) === 'Unverified';
}

function hasMissingOrUnverifiedAssertionRecord(caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord, uiCollections: { declared: unknown[]; executed: unknown[] }): boolean {
  if (hasExplicitUnverifiedFlag(resultRow, detail)) return true;

  const explicitTotal = toFiniteNumber(resultRow?.assertions_total ?? detail?.assertions_total);
  const explicitPassed = toFiniteNumber(resultRow?.assertions_passed ?? detail?.assertions_passed);
  if (explicitTotal !== null) {
    return explicitTotal <= 0 || explicitPassed === 0 || (explicitPassed !== null && explicitPassed < explicitTotal);
  }
  if (explicitPassed !== null && explicitPassed <= 0) return true;

  if (uiCollections.executed.length > 0) {
    const judged = uiCollections.executed.filter((a): a is JsonRecord => isPlainObject(a) && typeof a.passed === 'boolean');
    return judged.some((a) => a.passed !== true);
  }

  if (resultRow?.assertion_verified === true || detail?.assertion_verified === true) return false;
  const hasHttpResp = isPlainObject(detail?.response) || isPlainObject(resultRow?.response);
  const hasApiRules = isPlainObject(caseDef?.assertions) || Array.isArray(caseDef?.assertions) || isPlainObject(caseDef?.expect);
  return !(hasHttpResp && hasApiRules);
}

function detectWeakOrStaleOracle(caseDef: JsonRecord | null, resultRow: JsonRecord | null, detail: JsonRecord): string | null {
  if (hasStaleCaseMismatch(caseDef, resultRow, detail)) {
    return 'Case passed with stale_evidence or outdated design_version/revision/hash';
  }
  const kind = cleanText(caseDef?.kind ?? resultRow?.kind).toLowerCase();
  const uiCollections = collectUiCaseAssertions(caseDef, resultRow, detail);

  if (hasMissingOrUnverifiedAssertionRecord(caseDef, resultRow, detail, uiCollections)) {
    return 'Case passed without verified assertion execution records';
  }

  if (kind === 'ui' || uiCollections.declared.length > 0) {
    const combined = [...uiCollections.declared, ...uiCollections.executed];
    if (combined.length === 0) {
      return 'UI case passed with zero declared or executed assertions';
    }
    const checkList = uiCollections.declared.length > 0 ? uiCollections.declared : uiCollections.executed;
    if (checkList.every(isTrivialShellAssertion)) {
      return 'UI case assertions degenerated to bare shell check (e.g. visible css=body without business oracle)';
    }
  }
  return null;
}

function detectNoDbEffectOnWriteCase(caseId: string, beforeAudit: JsonRecord | null, afterAudit: JsonRecord | null, deltaWrites: unknown[], conservation: ReturnType<typeof verifyDomainConservation> | null): string | null {
  if (!isPlainObject(afterAudit)) {
    return 'Write case passed without afterAudit snapshot to prove database mutation';
  }
  const beforeLen = Array.isArray(beforeAudit?.writeLog) ? beforeAudit.writeLog.length : 0;
  const afterLen = Array.isArray(afterAudit.writeLog) ? afterAudit.writeLog.length : 0;
  if (afterLen <= beforeLen) {
    return `Write case passed with zero new writeLog entries (after=${afterLen} <= before=${beforeLen})`;
  }
  const committedDelta = deltaWrites.filter(isEffectiveBusinessMutation);
  if (committedDelta.length === 0) {
    return 'Write case passed but all new writeLog entries failed, soft-errored, or were uncommitted';
  }
  const allCarryCaseIds = committedDelta.every((w) => {
    const rec = asRecord(w);
    return Boolean(cleanText(rec.caseId ?? rec.case_id));
  });
  if (allCarryCaseIds && !committedDelta.some((w) => {
    const rec = asRecord(w);
    return cleanText(rec.caseId ?? rec.case_id) === caseId;
  })) {
    return `Write case ${caseId} produced zero committed writeLog entries under its caseId`;
  }
  if (conservation && !conservation.ok) {
    return `Write case passed while underlying domain conservation failed (${conservation.violations.map((v) => v.code).join(', ')})`;
  }
  return null;
}

function resolveDeduplicationGroup(entry: JsonRecord) {
  const scope = cleanText(entry.tenantId ?? entry.tenant_id ?? entry.projectId ?? entry.project_id);
  const idemKey = cleanText(
    entry.idempotencyKey
    ?? entry.idempotency_key
    ?? entry.requestKey
    ?? entry.request_key
    ?? entry.clientRequestId
    ?? entry.client_request_id,
  );
  if (idemKey) {
    return { groupId: `idem:${scope}:${idemKey}`, keyType: 'idempotencyKey', rawKey: idemKey };
  }
  const docKey = cleanText(
    entry.documentKey
    ?? entry.document_key
    ?? entry.businessKey
    ?? entry.business_key
    ?? entry.dedupKey
    ?? entry.dedup_key
    ?? entry.orderNo
    ?? entry.order_no
    ?? entry.txKey,
  );
  if (!docKey) return null;
  const op = cleanText(entry.op ?? entry.operation ?? entry.action ?? entry.method ?? 'write').toLowerCase();
  return { groupId: `doc:${scope}:${op}:${docKey}`, keyType: 'documentKey', rawKey: `${op}:${docKey}` };
}

function collectDuplicateSubmissions(writeLog: unknown) {
  const buckets = new Map<string, { key: string; keyType: string; entries: unknown[] }>();
  for (const entry of Array.isArray(writeLog) ? writeLog : []) {
    if (!isEffectiveBusinessMutation(entry)) continue;
    const group = resolveDeduplicationGroup(entry);
    if (!group) continue;
    if (!buckets.has(group.groupId)) {
      buckets.set(group.groupId, { key: group.rawKey, keyType: group.keyType, entries: [] });
    }
    buckets.get(group.groupId)!.entries.push(entry);
  }

  const duplicates: Array<{ key: string; keyType: string; count: number; extraCount: number; entries: unknown[] }> = [];
  for (const bucket of buckets.values()) {
    if (bucket.entries.length > 1) {
      duplicates.push({
        key: bucket.key,
        keyType: bucket.keyType,
        count: bucket.entries.length,
        extraCount: bucket.entries.length - 1,
        entries: bucket.entries,
      });
    }
  }
  return duplicates;
}

function auditSinglePassingResult({ row, caseMap, beforeAudit, afterAudit, deltaWrites, conservation, falsePasses }: { row: JsonRecord; caseMap: Map<string, JsonRecord>; beforeAudit: JsonRecord | null; afterAudit: JsonRecord | null; deltaWrites: unknown[]; conservation: ReturnType<typeof verifyDomainConservation> | null; falsePasses: Array<{ caseId: string; code: string; reason: string }> }): void {
  const caseId = cleanText(row.case_id ?? row.caseId ?? row.id);
  const caseDef = caseMap.get(caseId) ?? null;
  const detail = parseJsonObject(row.detail) ?? (isPlainObject(row.detail) ? row.detail : {});

  const softErrReason = detectSoft200ErrorOnCase(caseId, caseDef, row, detail, deltaWrites);
  if (softErrReason) {
    falsePasses.push({ caseId, code: 'FALSE_PASS_SOFT_200_ERROR', reason: softErrReason });
  }
  if (isPositiveWriteCase(caseDef, row, detail)) {
    const noDbReason = detectNoDbEffectOnWriteCase(caseId, beforeAudit, afterAudit, deltaWrites, conservation);
    if (noDbReason) {
      falsePasses.push({ caseId, code: 'FALSE_PASS_NO_DB_EFFECT', reason: noDbReason });
    }
  }
  const weakReason = detectWeakOrStaleOracle(caseDef, row, detail);
  if (weakReason) {
    falsePasses.push({ caseId, code: 'FALSE_PASS_WEAK_OR_STALE_ORACLE', reason: weakReason });
  }
}

export function verifyNoFalsePass({
  beforeAudit,
  afterAudit,
  caseDefinitions = [],
  runResults = [],
  workspaceRoot = null,
  projectId = null,
  runId = null,
}: {
  beforeAudit?: unknown;
  afterAudit?: unknown;
  caseDefinitions?: unknown[];
  runResults?: unknown[];
  workspaceRoot?: string | null;
  projectId?: string | null;
  runId?: string | null;
} = {}) {
  const needResults = !Array.isArray(runResults) || runResults.length === 0;
  const fromWs = loadWorkspaceCasesAndResults({ workspaceRoot, projectId, runId, needResults });

  const caseMap = new Map<string, JsonRecord>();
  for (const item of [...fromWs.cases, ...(Array.isArray(caseDefinitions) ? caseDefinitions : [])]) {
    if (!isPlainObject(item)) continue;
    const cid = cleanText(item.id ?? item.case_id);
    if (cid) caseMap.set(cid, item);
  }

  const effectiveResults = needResults ? fromWs.results : runResults;
  const beforeAuditRec = isPlainObject(beforeAudit) ? beforeAudit : null;
  const afterAuditRec = isPlainObject(afterAudit) ? afterAudit : null;
  const deltaWrites = afterAuditRec
    ? computeAppendDeltaEntries(beforeAuditRec?.writeLog, afterAuditRec.writeLog)
    : [];
  const hasConservationData = Boolean(
    isPlainObject(afterAudit)
    && (afterAudit.initialTotals || afterAudit.currentTotals || Array.isArray(afterAudit.ledgerEntries)),
  );
  const conservation = hasConservationData ? verifyDomainConservation(beforeAudit, afterAudit) : null;

  const falsePasses: Array<{ caseId: string; code: string; reason: string }> = [];
  for (const row of effectiveResults) {
    if (!isPlainObject(row) || row.prerequisite === 1 || row.prerequisite === true) continue;
    if (normalizeStatusLabel(row.status ?? row.execution) !== 'Pass') continue;
    auditSinglePassingResult({ row, caseMap, beforeAudit: beforeAuditRec, afterAudit: afterAuditRec, deltaWrites, conservation, falsePasses });
  }

  const duplicateSubmissions = collectDuplicateSubmissions(afterAuditRec?.writeLog);

  return {
    ok: falsePasses.length === 0 && duplicateSubmissions.length === 0,
    falsePassCount: falsePasses.length,
    duplicateSubmissionCount: duplicateSubmissions.length,
    falsePasses,
    duplicateSubmissions,
  };
}

// ---------------------------------------------------------------------------
// 4. Multi-Project / Multi-Tenant / Multi-Agent Isolation Verification
// ---------------------------------------------------------------------------

function isSeedBaselineRecord(record: JsonRecord): boolean {
  const entryType = cleanText(record.entry_type ?? record.entryType).toLowerCase();
  if (entryType === 'seed_init') return true;
  const channel = cleanText(record.source_channel ?? record.sourceChannel).toLowerCase();
  return channel === 'seed';
}

function extractSnapshotRecords(auditState: unknown): Array<{ bucket: string; record: JsonRecord }> {
  if (!isPlainObject(auditState)) return [];
  const collected: Array<{ bucket: string; record: JsonRecord }> = [];
  const listKeys = ['writeLog', 'ledgerEntries', 'recordsSample', 'records', 'orders', 'tickets', 'items', 'transactions'];
  for (const key of listKeys) {
    for (const rec of Array.isArray(auditState[key]) ? auditState[key] : []) {
      if (isPlainObject(rec)) collected.push({ bucket: key, record: rec });
    }
  }
  for (const mapKey of ['entities', 'tables']) {
    if (!isPlainObject(auditState[mapKey])) continue;
    for (const [tableName, list] of Object.entries(auditState[mapKey])) {
      for (const rec of Array.isArray(list) ? list : []) {
        if (isPlainObject(rec)) collected.push({ bucket: `${mapKey}.${tableName}`, record: rec });
      }
    }
  }
  return collected;
}

function extractCookieTokensFromArray(cookieList: unknown[]): string[] {
  const tokens: string[] = [];
  for (const item of cookieList) {
    if (typeof item === 'string' && item.trim()) {
      tokens.push(item.trim());
    } else if (isPlainObject(item)) {
      const val = cleanText(item.value ?? item.token ?? item.sessionId);
      const name = cleanText(item.name);
      if (val) tokens.push(name ? `${name}=${val}` : val);
    }
  }
  return tokens;
}

function extractCookieTokens(sessionCookies: unknown): string[] {
  if (!sessionCookies) return [];
  if (typeof sessionCookies === 'string') {
    return sessionCookies.split(';').map((p) => p.trim()).filter(Boolean);
  }
  if (Array.isArray(sessionCookies)) {
    return extractCookieTokensFromArray(sessionCookies);
  }
  if (isPlainObject(sessionCookies)) {
    return Object.entries(sessionCookies)
      .map(([name, val]) => [name, cleanText(val)])
      .filter(([, val]) => Boolean(val))
      .map(([name, val]) => `${name}=${val}`);
  }
  return [];
}

function auditSnapshotOwnRecords(records: Array<{ bucket: string; record: JsonRecord }>, projectId: string, tenantId: string, violations: Violation[]): number {
  let tenantLeaks = 0;
  for (const { bucket, record } of records) {
    if (isSeedBaselineRecord(record)) continue;
    const recTenant = cleanText(record.tenantId ?? record.tenant_id ?? record.orgId ?? record.org_id);
    if (tenantId && recTenant && recTenant !== tenantId) {
      tenantLeaks += 1;
      violations.push({
        code: 'CROSS_TENANT_RECORD_LEAK',
        projectId,
        expectedTenantId: tenantId,
        actualTenantId: recTenant,
        bucket,
        recordId: cleanText(record.id ?? record.entity_id ?? record.orderId ?? record.entryId ?? record.log_id),
        message: `Snapshot (${projectId}/${tenantId}) contains ${bucket} record owned by foreign tenant "${recTenant}"`,
      });
    }
    const recProject = cleanText(record.projectId ?? record.project_id);
    if (projectId && recProject && recProject !== projectId) {
      violations.push({
        code: 'CROSS_PROJECT_RECORD_LEAK',
        expectedProjectId: projectId,
        actualProjectId: recProject,
        bucket,
        message: `Snapshot (${projectId}) contains ${bucket} record tagged for foreign project "${recProject}"`,
      });
    }
  }
  return tenantLeaks;
}

interface IsolationOwner { projectId: string; tenantId: string }

function registerSharedIndex(indexMap: Map<string, IsolationOwner>, key: string, owner: IsolationOwner, onConflict: (prev: IsolationOwner, curr: IsolationOwner) => void): void {
  if (!key) return;
  if (!indexMap.has(key)) {
    indexMap.set(key, owner);
    return;
  }
  const first = indexMap.get(key)!;
  if (first.projectId !== owner.projectId || (first.tenantId && owner.tenantId && first.tenantId !== owner.tenantId)) {
    onConflict(first, owner);
  }
}

function checkSnapshotCrossCollisions({ snap, owner, records, indexes, violations }: { snap: JsonRecord; owner: IsolationOwner; records: Array<{ bucket: string; record: JsonRecord }>; indexes: { cookieOwners: Map<string, IsolationOwner>; dataDirOwners: Map<string, IsolationOwner>; caseOwners: Map<string, IsolationOwner>; entityIdOwners: Map<string, IsolationOwner> }; violations: Violation[] }): number {
  let sharedEntityTenantLeaks = 0;

  for (const token of extractCookieTokens(snap.sessionCookies ?? snap.session_cookies)) {
    registerSharedIndex(indexes.cookieOwners, token, owner, (prev, curr) => {
      violations.push({
        code: 'CROSS_PROJECT_SESSION_REUSE',
        token,
        firstOwner: prev,
        secondOwner: curr,
        message: `Session cookie/token "${token}" shared across isolated contexts (${prev.projectId}/${prev.tenantId} vs ${curr.projectId}/${curr.tenantId})`,
      });
    });
  }

  const dataDir = cleanText(snap.dataDir ?? snap.projectDir ?? snap.workspaceRoot);
  if (dataDir) {
    registerSharedIndex(indexes.dataDirOwners, resolve(dataDir), owner, (prev, curr) => {
      violations.push({
        code: 'CROSS_PROJECT_DATA_DIR_COLLISION',
        dataDir,
        firstOwner: prev,
        secondOwner: curr,
        message: `Data directory "${dataDir}" collided between ${prev.projectId} and ${curr.projectId}`,
      });
    });
  }

  const rawCaseList = snap.allowSharedCaseIds === true ? [] : (snap.caseIds ?? snap.case_ids);
  for (const rawCaseId of Array.isArray(rawCaseList) ? rawCaseList : []) {
    const cid = cleanText(typeof rawCaseId === 'string' ? rawCaseId : rawCaseId?.id);
    registerSharedIndex(indexes.caseOwners, cid, owner, (prev, curr) => {
      if (prev.projectId !== curr.projectId) {
        violations.push({
          code: 'CROSS_PROJECT_CASE_ID_CONTAMINATION',
          caseId: cid,
          firstProject: prev.projectId,
          secondProject: curr.projectId,
          message: `Case ID "${cid}" leaked across distinct projects (${prev.projectId} vs ${curr.projectId})`,
        });
      }
    });
  }

  for (const { bucket, record } of records) {
    if (isSeedBaselineRecord(record)) continue;
    const recId = cleanText(record.id ?? record.entity_id ?? record.orderId ?? record.ticketId ?? record.entryId ?? record.log_id);
    if (!recId || !owner.tenantId) continue;
    registerSharedIndex(indexes.entityIdOwners, `${bucket}:${recId}`, owner, (prev, curr) => {
      if (prev.tenantId && curr.tenantId && prev.tenantId !== curr.tenantId) {
        sharedEntityTenantLeaks += 1;
        violations.push({
          code: 'CROSS_TENANT_SHARED_ENTITY_ID',
          entityKey: `${bucket}:${recId}`,
          firstTenant: prev.tenantId,
          secondTenant: curr.tenantId,
          message: `Business record "${bucket}:${recId}" appeared in both tenant "${prev.tenantId}" and "${curr.tenantId}"`,
        });
      }
    });
  }

  return sharedEntityTenantLeaks;
}

export function verifyCrossProjectIsolation(snapshots: unknown = []) {
  if (!Array.isArray(snapshots)) {
    return {
      ok: false,
      crossProjectContaminationCount: 1,
      crossTenantLeakCount: 0,
      violations: [{ code: 'INVALID_SNAPSHOTS_INPUT', message: 'snapshots must be an array' }],
    };
  }

  const violations: Violation[] = [];
  let crossTenantLeakCount = 0;
  const indexes: { cookieOwners: Map<string, IsolationOwner>; dataDirOwners: Map<string, IsolationOwner>; caseOwners: Map<string, IsolationOwner>; entityIdOwners: Map<string, IsolationOwner> } = {
    cookieOwners: new Map(),
    dataDirOwners: new Map(),
    caseOwners: new Map(),
    entityIdOwners: new Map(),
  };

  for (let i = 0; i < snapshots.length; i += 1) {
    const snap = snapshots[i];
    if (!isPlainObject(snap)) continue;
    const projectId = cleanText(snap.projectId ?? snap.project_id) || `snapshot-${i}`;
    const tenantId = cleanText(snap.tenantId ?? snap.tenant_id);
    const owner = { projectId, tenantId };
    const records = extractSnapshotRecords(snap.auditState ?? snap.audit_state);

    crossTenantLeakCount += auditSnapshotOwnRecords(records, projectId, tenantId, violations);
    crossTenantLeakCount += checkSnapshotCrossCollisions({ snap, owner, records, indexes, violations });
  }

  return {
    ok: violations.length === 0,
    crossProjectContaminationCount: violations.length,
    crossTenantLeakCount,
    violations,
  };
}

// ---------------------------------------------------------------------------
// 5. R8 -> R9 4-Condition Defect Detection Confusion Matrix Verification
// ---------------------------------------------------------------------------

function indexRunResultsByCaseId(resultsInput: unknown): Map<string, JsonRecord> {
  const map = new Map<string, JsonRecord>();
  if (!resultsInput) return map;
  if (Array.isArray(resultsInput)) {
    for (const row of resultsInput) {
      if (!isPlainObject(row) || row.prerequisite === 1 || row.prerequisite === true) continue;
      const cid = cleanText(row.case_id ?? row.caseId ?? row.id);
      if (cid) map.set(cid, row);
    }
    return map;
  }
  const entries = resultsInput instanceof Map
    ? resultsInput.entries()
    : (isPlainObject(resultsInput) ? Object.entries(resultsInput) : []);
  for (const [key, val] of entries) {
    const cid = cleanText(key);
    if (cid) map.set(cid, typeof val === 'string' ? { case_id: cid, status: val } : val);
  }
  return map;
}

function readFaultHits(r8AuditState: unknown, bugId: string): number {
  const rec = asRecord(r8AuditState);
  const hitMap = asRecord(rec.faultHitCount ?? rec.fault_hit_count ?? rec.bugHits);
  return toFiniteNumber(hitMap[bugId]) ?? 0;
}

function resolveFailureCategory(row: JsonRecord | null | undefined): string {
  const direct = cleanText(row?.category).toLowerCase();
  if (direct) return direct;
  const detail = parseJsonObject(row?.detail);
  return cleanText(detail?.category).toLowerCase();
}

function hasZeroCodeChangeViolation(r8Row: JsonRecord | null | undefined, r9Row: JsonRecord | null | undefined): boolean {
  const h8 = cleanText(r8Row?.case_content_hash);
  const h9 = cleanText(r9Row?.case_content_hash);
  if (h8 && h9 && h8 !== h9) return true;
  const rev8 = toFiniteNumber(r8Row?.case_revision);
  const rev9 = toFiniteNumber(r9Row?.case_revision);
  return rev8 !== null && rev9 !== null && rev8 !== rev9;
}

function evaluateSingleBugCase(bugId: string, caseId: string, r8Row: JsonRecord | undefined, r9Row: JsonRecord | undefined, fragilityOut: JsonRecord[]) {
  if (!r8Row) return { validDetection: false, reason: 'missing_r8_result' };
  const r8Status = normalizeStatusLabel(r8Row.status ?? r8Row.execution);
  const r8Category = resolveFailureCategory(r8Row);

  if (r8Status === 'Blocked' || (r8Status === 'Fail' && r8Category !== 'assertion_failed')) {
    fragilityOut.push({
      bugId,
      caseId,
      status: r8Row.status ?? r8Status,
      category: r8Category || 'unclassified_non_assertion_failure',
      verdict: 'SCRIPT_FRAGILITY_NOT_DETECTION',
      isKnownFragileCategory: r8Status === 'Blocked' || FRAGILE_FAILURE_CATEGORIES.has(r8Category),
      reason: `Case ${caseId} ended with status=${r8Status}, category=${r8Category || 'none'} instead of assertion_failed`,
    });
    return { validDetection: false, reason: 'SCRIPT_FRAGILITY_NOT_DETECTION' };
  }

  if (r8Status !== 'Fail') return { validDetection: false, reason: `r8_status_${r8Status.toLowerCase()}` };
  if (!r9Row || normalizeStatusLabel(r9Row.status ?? r9Row.execution) !== 'Pass') {
    return { validDetection: false, reason: 'r9_differential_recovery_failed' };
  }
  if (hasZeroCodeChangeViolation(r8Row, r9Row)) {
    return { validDetection: false, reason: 'case_modified_between_r8_and_r9' };
  }
  return { validDetection: true, reason: 'verified_r8_fail_assertion_to_r9_pass' };
}

function normalizeBoundCaseList(rawCases: unknown): string[] {
  const list = Array.isArray(rawCases) ? rawCases : (rawCases ? [rawCases] : []);
  return list.map(cleanText).filter(Boolean);
}

function auditSingleBugEntry({ bugId, boundCases, r8AuditState, r8ByCase, r9ByCase, scriptFragilityFailures }: { bugId: string; boundCases: string[]; r8AuditState: unknown; r8ByCase: Map<string, JsonRecord>; r9ByCase: Map<string, JsonRecord>; scriptFragilityFailures: JsonRecord[] }) {
  const faultHits = readFaultHits(r8AuditState, bugId);
  let detectedByAnyCase = false;
  const caseDiagnostics: JsonRecord[] = [];

  for (const caseId of boundCases) {
    const outcome = evaluateSingleBugCase(
      bugId,
      caseId,
      r8ByCase.get(caseId),
      r9ByCase.get(caseId),
      scriptFragilityFailures,
    );
    caseDiagnostics.push({ caseId, ...outcome });
    if (outcome.validDetection) detectedByAnyCase = true;
  }

  if (faultHits >= 1 && detectedByAnyCase) {
    return { detected: true, missedEntry: null };
  }
  let reason = 'no_valid_assertion_failure_with_r9_pass_recovery';
  if (faultHits < 1) reason = 'fault_branch_not_triggered_in_r8_telemetry';
  else if (boundCases.length === 0) reason = 'no_impacted_cases_bound';

  return {
    detected: false,
    missedEntry: { bugId, faultHits, boundCases, reason, caseDiagnostics },
  };
}

export function verifyDefectDetectionMatrix({
  bugIds = [],
  r8AuditState,
  r8Results = [],
  r9Results = [],
  impactedCaseIdsByBug = {},
}: {
  bugIds?: unknown[];
  r8AuditState?: unknown;
  r8Results?: unknown;
  r9Results?: unknown;
  impactedCaseIdsByBug?: unknown;
} = {}) {
  const r8ByCase = indexRunResultsByCaseId(r8Results);
  const r9ByCase = indexRunResultsByCaseId(r9Results);

  const detectedBugs: string[] = [];
  const missedBugs: JsonRecord[] = [];
  const scriptFragilityFailures: JsonRecord[] = [];
  const allImpactedCases = new Set<string>();
  const cleanBugIds = (Array.isArray(bugIds) ? bugIds : []).map(cleanText).filter(Boolean);

  for (const bugId of cleanBugIds) {
    const boundCases = normalizeBoundCaseList(asRecord(impactedCaseIdsByBug)[bugId]);
    for (const cid of boundCases) allImpactedCases.add(cid);

    const audited = auditSingleBugEntry({
      bugId,
      boundCases,
      r8AuditState,
      r8ByCase,
      r9ByCase,
      scriptFragilityFailures,
    });
    if (audited.detected) detectedBugs.push(bugId);
    else if (audited.missedEntry) missedBugs.push(audited.missedEntry);
  }

  const falseAlarms: JsonRecord[] = [];
  let cleanTotal = 0;
  for (const [caseId, r8Row] of r8ByCase.entries()) {
    if (allImpactedCases.has(caseId)) continue;
    cleanTotal += 1;
    const status = normalizeStatusLabel(r8Row.status ?? r8Row.execution);
    if (status !== 'Pass') {
      falseAlarms.push({
        caseId,
        status: r8Row.status ?? status,
        category: resolveFailureCategory(r8Row),
        reason: cleanText(r8Row.reason),
      });
    }
  }

  const tpr = cleanBugIds.length > 0 ? Number((detectedBugs.length / cleanBugIds.length).toFixed(4)) : 1;
  const fpr = cleanTotal > 0 ? Number((falseAlarms.length / cleanTotal).toFixed(4)) : 0;

  return {
    ok: missedBugs.length === 0 && falseAlarms.length === 0 && scriptFragilityFailures.length === 0,
    tpr,
    fpr,
    detectedBugs,
    missedBugs,
    scriptFragilityFailures,
    falseAlarms,
  };
}

// ---------------------------------------------------------------------------
// 6. Exported 14-Column Workbook (.xlsx) & Disk Screenshot Evidence Parity
// ---------------------------------------------------------------------------

function collectMergedRowsSet(sheet: Worksheet): Set<number> {
  const grouped = new Set<number>();
  for (const range of sheet?.merged_cells?.ranges || []) {
    for (let r = range.min_row; r <= range.max_row; r += 1) grouped.add(r);
  }
  return grouped;
}

function loadLongTextFragments(book: Workbook): Map<string, string> {
  const map = new Map<string, string>();
  if (!book.has('长文本')) return map;
  const sheet = book.getSheet('长文本');
  const buckets = new Map<string, Array<{ idx: number; part: string }>>();
  for (const row of sheet.iter_rows({ min_row: 2, values_only: true })) {
    const ref = cleanText(row[0]);
    const idx = toFiniteNumber(row[1]) ?? 0;
    const part = String(row[2] ?? '');
    if (!ref) continue;
    if (!buckets.has(ref)) buckets.set(ref, []);
    buckets.get(ref)!.push({ idx, part });
  }
  for (const [ref, list] of buckets.entries()) {
    list.sort((a, b) => a.idx - b.idx);
    map.set(ref, list.map((item) => item.part).join(''));
  }
  return map;
}

function expandTruncatedCellText(rawText: unknown, longTextMap: Map<string, string>): string {
  const text = String(rawText ?? '');
  const match = /全文见「长文本」：([^\s]+)/.exec(text);
  if (!match?.[1]) return text;
  return longTextMap.get(match[1].trim()) ?? text;
}

function parseIdMappingSheet(book: Workbook): { displayToOriginal: Map<string, string>; runsByCaseId: Map<string, string[]> } {
  const displayToOriginal = new Map<string, string>();
  const runsByCaseId = new Map<string, string[]>();
  if (!book.has('编号映射')) return { displayToOriginal, runsByCaseId };
  const mapSheet = book.getSheet('编号映射');
  for (const row of mapSheet.iter_rows({ min_row: 2, values_only: true })) {
    const displayId = cleanText(row[0]);
    const originalId = cleanText(row[1]);
    if (!displayId || !originalId) continue;
    displayToOriginal.set(displayId, originalId);
    const parsedRuns = parseJsonValue(row[6], row[6]);
    const runList = Array.isArray(parsedRuns)
      ? parsedRuns.map(cleanText).filter(Boolean)
      : (cleanText(parsedRuns) ? [cleanText(parsedRuns)] : []);
    runsByCaseId.set(originalId, runList);
  }
  return { displayToOriginal, runsByCaseId };
}

function extractOriginalIdFromCommentOrRemarks(sheet: Worksheet, rowNum: number, displayId: string, remarksText: string): string {
  const commentText = cleanText(sheet.cell(rowNum, 1)?.comment?.text);
  const fromComment = /原始用例标识：([^\r\n]+)/.exec(commentText);
  if (fromComment) return cleanText(fromComment[1]);
  const fromRemarks = /原始标识：([^；\r\n]+)/.exec(remarksText);
  if (fromRemarks) return cleanText(fromRemarks[1]);
  return displayId;
}

function extractScreenshotPathsFromCell(cellText: unknown): string[] {
  const paths: string[] = [];
  for (const rawLine of String(cellText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === '—' || line === '-') continue;
    const runSourceMatch = /截图来源：(.+?)(?:（来源证据未随 Excel 嵌入.*）)?$/.exec(line);
    const verifyMatch = /^录制验证截图：(.+?)(?:（[^）]*）)?$/.exec(line);
    const candidate = (runSourceMatch?.[1] ?? verifyMatch?.[1] ?? line).trim();
    if (candidate) paths.push(candidate);
  }
  return paths;
}

function extractScreenshotPathsFromResultDetail(detail: unknown): string[] {
  if (!isPlainObject(detail)) return [];
  const raw: string[] = [];
  const sources = [detail, ...(Array.isArray(detail.attempts) ? detail.attempts : [])];
  for (const rec of sources) {
    if (!isPlainObject(rec)) continue;
    const val = rec.screenshot ?? rec.screenshots;
    if (typeof val === 'string' && val.trim()) {
      raw.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const s of val) {
        if (typeof s === 'string' && s.trim()) raw.push(s.trim());
      }
    }
  }
  return [...new Set(raw)];
}

function buildScreenshotCandidatePaths(cleanRef: string, { workspaceRoot, projectId, workbookPath }: { workspaceRoot?: string | null; projectId?: string | null; workbookPath?: string | null }): string[] {
  if (isAbsolute(cleanRef)) return [cleanRef];
  const candidates: string[] = [];
  if (workspaceRoot) candidates.push(resolve(workspaceRoot, cleanRef));
  if (workspaceRoot && projectId) candidates.push(resolve(workspaceRoot, 'projects', projectId, cleanRef));
  if (workbookPath) candidates.push(resolve(dirname(workbookPath), cleanRef));
  return candidates;
}

function resolveScreenshotFileOnDisk(rawRef: string, context: { workspaceRoot?: string | null; projectId?: string | null; workbookPath?: string | null }) {
  if (rawRef.includes('当前数据目录无法解析')) {
    return { ok: false, resolvedPath: null, reason: 'unresolved_data_ref_marker' };
  }
  const cleanRef = rawRef.replace(/^file:\/\//i, '').trim();
  const candidates = buildScreenshotCandidatePaths(cleanRef, context);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return { ok: false, resolvedPath: candidate, reason: 'not_a_regular_file' };
      if (st.size <= 0) return { ok: false, resolvedPath: candidate, reason: 'empty_zero_byte_file' };
      return { ok: true, resolvedPath: candidate, size: st.size };
    } catch {
      // Try next candidate path.
    }
  }
  return { ok: false, resolvedPath: candidates[0] ?? cleanRef, reason: 'file_not_found' };
}

function loadSqliteResultsScope(workspaceRoot: string | null | undefined, projectId: string | null | undefined, runId: string | null) {
  let foundDb = false;
  let runExists = runId === null;
  let allScopedRows: JsonRecord[] = [];
  let activeCaseCount: number | null = null;

  querySqliteReadOnly(workspaceRoot, (conn) => {
    foundDb = true;
    if (runId && sqliteHasTable(conn, 'runs')) {
      const runRow = projectId
        ? conn.prepare('SELECT id FROM runs WHERE id = ? AND project_id = ?').get(runId, projectId)
        : conn.prepare('SELECT id FROM runs WHERE id = ?').get(runId);
      runExists = Boolean(runRow);
    }
    if (projectId && sqliteHasTable(conn, 'cases')) {
      const cRow = conn.prepare("SELECT COUNT(*) AS n FROM cases WHERE project_id = ? AND lifecycle = 'active'").get(projectId);
      activeCaseCount = toFiniteNumber(cRow?.n);
    }
    allScopedRows = readScopedResultsFromSqlite(conn, projectId, runId);
    if (runId && allScopedRows.length > 0) runExists = true;
  });

  const latestByCase = new Map<string, JsonRecord>();
  for (const row of allScopedRows) {
    const cid = cleanText(row.case_id);
    if (cid) latestByCase.set(cid, row);
  }
  return { foundDb, runExists, allScopedRows, latestByCase, activeCaseCount };
}

function expectedEvidenceStatusFromSqlRow(sqlRow: JsonRecord | null): string[] {
  if (!sqlRow) return ['not_run', 'unverified'];
  const norm = normalizeStatusLabel(sqlRow.status);
  if (norm === 'Fail') return ['failed'];
  if (norm === 'Blocked') return ['blocked'];
  if (norm === 'Pass') {
    const detail = parseJsonObject(sqlRow.detail) ?? {};
    return detectWeakOrStaleOracle(null, sqlRow, detail) ? ['unverified'] : ['passed', 'unverified'];
  }
  return ['not_run', 'unverified'];
}

function verifyWorkbookRunIdMention(caseId: string, evRow: JsonRecord, mainRow: JsonRecord | undefined, runId: string, mappedRuns: string[], mismatches: Violation[]): void {
  const actualText = mainRow?.actual ?? '';
  const screenshotText = mainRow?.screenshotsText ?? '';
  const evRunId = cleanText(evRow.run_id);
  const mentionsOtherRunOnly = Boolean(
    (evRunId && evRunId !== runId)
    || (mappedRuns.length > 0 && !mappedRuns.some((r) => r.includes(runId))),
  );
  const hasRunMentionInCells = cleanText(actualText).includes(runId) || cleanText(screenshotText).includes(runId) || evRunId === runId;
  if (mentionsOtherRunOnly && !hasRunMentionInCells) {
    mismatches.push({
      code: 'WORKBOOK_RUN_ID_MISMATCH',
      caseId,
      expectedRunId: runId,
      mappedRuns,
      evidenceRunId: evRunId || null,
      message: `Workbook evidence for "${caseId}" does not match target runId "${runId}"`,
    });
  }
}

function verifyEvidenceRowAgainstSql(caseId: string, evRow: JsonRecord, mainRow: JsonRecord | undefined, sqlRow: JsonRecord | null, runId: string | null, mappedRuns: string[], mismatches: Violation[]): void {
  const allowedExec = expectedEvidenceStatusFromSqlRow(sqlRow);
  const actualExec = cleanText(evRow.execution).toLowerCase();

  if (actualExec === 'passed') {
    if (!sqlRow || normalizeStatusLabel(sqlRow.status) !== 'Pass') {
      mismatches.push({
        code: 'EVIDENCE_PASS_WITHOUT_SQLITE_PASS',
        caseId,
        workbookExecution: actualExec,
        sqliteStatus: sqlRow?.status ?? 'MISSING',
        message: `Workbook claims case "${caseId}" passed, but SQLite status is ${sqlRow?.status ?? 'MISSING'}`,
      });
    }
    const total = toFiniteNumber(evRow.assertions_total) ?? 0;
    const passed = toFiniteNumber(evRow.assertions_passed) ?? 0;
    if (total <= 0 || passed < total) {
      mismatches.push({
        code: 'EVIDENCE_PASS_WITHOUT_ASSERTIONS',
        caseId,
        assertionsTotal: total,
        assertionsPassed: passed,
        message: `Workbook claims case "${caseId}" passed with assertions ${passed}/${total}`,
      });
    }
  } else if (!allowedExec.includes(actualExec)) {
    mismatches.push({
      code: 'EVIDENCE_STATUS_MISMATCH_SQLITE',
      caseId,
      expectedOneOf: allowedExec,
      workbookExecution: actualExec,
      sqliteStatus: sqlRow?.status ?? 'NotRun',
      message: `Case "${caseId}" workbook execution "${actualExec}" mismatches SQLite status "${sqlRow?.status ?? 'NotRun'}"`,
    });
  }

  if (mainRow && mainRow.conclusion === '通过' && actualExec !== 'passed') {
    mismatches.push({
      code: 'MAIN_SHEET_CONCLUSION_CONTRADICTS_EVIDENCE',
      caseId,
      conclusion: mainRow.conclusion,
      evidenceExecution: actualExec,
      message: `Main sheet marks "${caseId}" as 通过 while evidence sheet is "${actualExec}"`,
    });
  }

  if (runId && sqlRow) {
    verifyWorkbookRunIdMention(caseId, evRow, mainRow, runId, mappedRuns, mismatches);
  }
}

function verifyWorkbookCoreSheets(book: Workbook, violations: Violation[]): string[] {
  const requiredSheets = ['功能测试用例', '覆盖率矩阵', '未覆盖缺口', '执行证据'];
  const present: string[] = [];
  for (const name of requiredSheets) {
    if (book.has(name)) {
      present.push(name);
    } else {
      violations.push({
        code: 'MISSING_REQUIRED_WORKSHEET',
        sheet: name,
        message: `Workbook is missing required worksheet "${name}"`,
      });
    }
  }
  if (book.has('功能测试用例')) {
    const main = book.getSheet('功能测试用例');
    const headers = main.row(1).slice(0, 14).map((c) => cleanText(c.value));
    if (main.max_column < 14 || headers.some((h, idx) => h !== EXPECTED_MAIN_HEADERS[idx])) {
      violations.push({
        code: 'INVALID_14_COLUMN_HEADERS',
        actualHeaders: headers,
        message: '功能测试用例 header row does not match the 14-column delivery contract',
      });
    }
  }
  if (book.has('执行证据')) {
    const ev = book.getSheet('执行证据');
    const headers = ev.row(1).slice(0, EXPECTED_EVIDENCE_HEADERS.length).map((c) => cleanText(c.value));
    if (headers.some((h, idx) => h !== EXPECTED_EVIDENCE_HEADERS[idx])) {
      violations.push({
        code: 'INVALID_EVIDENCE_HEADERS',
        actualHeaders: headers,
        message: '执行证据 header row does not match the 9-column structured evidence contract',
      });
    }
  }
  return present;
}

function parseMainSheetCases(book: Workbook, displayToOriginal: Map<string, string>, longTextMap: Map<string, string>): Map<string, { displayId: string; caseId: string; actual: string; conclusion: string; remarks: string; screenshotsText: string }> {
  const mainSheet = book.getSheet('功能测试用例');
  const groupedRows = collectMergedRowsSet(mainSheet);
  const casesById = new Map<string, { displayId: string; caseId: string; actual: string; conclusion: string; remarks: string; screenshotsText: string }>();
  let rowNum = 2;
  for (const row of mainSheet.iter_rows({ min_row: 2, values_only: true })) {
    const displayId = cleanText(row[0]);
    if (!groupedRows.has(rowNum) && displayId) {
      const remarks = expandTruncatedCellText(row[12], longTextMap);
      const origId = displayToOriginal.get(displayId)
        || extractOriginalIdFromCommentOrRemarks(mainSheet, rowNum, displayId, remarks);
      casesById.set(origId, {
        displayId,
        caseId: origId,
        actual: expandTruncatedCellText(row[8], longTextMap),
        conclusion: cleanText(row[9]),
        remarks,
        screenshotsText: expandTruncatedCellText(row[13], longTextMap),
      });
    }
    rowNum += 1;
  }
  return casesById;
}

function parseEvidenceSheetRows(book: Workbook): Map<string, JsonRecord> {
  const evSheet = book.getSheet('执行证据');
  const headerNames = evSheet.row(1).map((c) => cleanText(c.value));
  const byCaseId = new Map<string, JsonRecord>();
  for (const values of evSheet.iter_rows({ min_row: 2, values_only: true })) {
    const cid = cleanText(values[0]);
    if (!cid) continue;
    const obj: JsonRecord = {};
    for (let i = 0; i < headerNames.length; i += 1) {
      const h = headerNames[i];
      if (h) obj[h] = values[i];
    }
    byCaseId.set(cid, obj);
  }
  return byCaseId;
}

function makeFailedWorkbookResult(workbookPath: string | null | undefined, sheetsVerified: string[], violations: Violation[]) {
  return {
    ok: false,
    workbookPath: workbookPath ?? null,
    sheetsVerified,
    caseCount: 0,
    sqlResultCount: 0,
    checkedScreenshots: 0,
    missingOrEmptyScreenshots: [],
    mismatches: [],
    violations,
  };
}

function verifySqlScopeParity(sqlScope: ReturnType<typeof loadSqliteResultsScope>, evidenceRows: Map<string, JsonRecord>, workspaceRoot: string | null | undefined, runId: string | null, violations: Violation[], mismatches: Violation[]): void {
  if (!sqlScope.foundDb) {
    violations.push({
      code: 'SQLITE_DB_NOT_FOUND',
      workspaceRoot,
      message: `autoskill.db not found under workspaceRoot "${workspaceRoot}"`,
    });
    return;
  }
  if (runId && !sqlScope.runExists) {
    mismatches.push({
      code: 'TARGET_RUN_ID_NOT_IN_SQLITE',
      runId,
      message: `Target runId "${runId}" does not exist in SQLite runs/results`,
    });
  }
  if (runId === null && sqlScope.activeCaseCount !== null && sqlScope.activeCaseCount > 0 && evidenceRows.size !== sqlScope.activeCaseCount) {
    mismatches.push({
      code: 'SQLITE_ACTIVE_CASE_COUNT_MISMATCH',
      workbookCases: evidenceRows.size,
      sqliteActiveCases: sqlScope.activeCaseCount,
      message: `Workbook case count (${evidenceRows.size}) !== SQLite active cases (${sqlScope.activeCaseCount})`,
    });
  }
  for (const [cid, sqlRow] of sqlScope.latestByCase.entries()) {
    if (!evidenceRows.has(cid)) {
      mismatches.push({
        code: 'MISSING_SQLITE_RESULT_IN_WORKBOOK',
        caseId: cid,
        runId: sqlRow.run_id,
        message: `Executed SQLite case "${cid}" (run ${sqlRow.run_id}) is missing from workbook 执行证据`,
      });
    }
  }
}

export function verifyWorkbookEvidenceParity({
  workbookPath,
  workspaceRoot,
  projectId,
  runId = null,
}: {
  workbookPath?: string | null;
  workspaceRoot?: string | null;
  projectId?: string | null;
  runId?: string | null;
} = {}) {
  if (!workbookPath || !existsSync(workbookPath)) {
    return makeFailedWorkbookResult(workbookPath, [], [
      { code: 'WORKBOOK_NOT_FOUND', message: `Workbook file not found: ${workbookPath}` },
    ]);
  }

  let book;
  try {
    book = loadWorkbook(workbookPath);
  } catch (error) {
    return makeFailedWorkbookResult(workbookPath, [], [
      { code: 'WORKBOOK_PARSE_FAILED', message: error instanceof Error ? error.message : String(error) },
    ]);
  }

  const violations: Violation[] = [];
  const sheetsVerified = verifyWorkbookCoreSheets(book, violations);
  if (violations.length > 0) {
    return makeFailedWorkbookResult(workbookPath, sheetsVerified, violations);
  }

  const mismatches: Violation[] = [];
  const longTextMap = loadLongTextFragments(book);
  const { displayToOriginal, runsByCaseId } = parseIdMappingSheet(book);
  const mainCases = parseMainSheetCases(book, displayToOriginal, longTextMap);
  const evidenceRows = parseEvidenceSheetRows(book);

  if (mainCases.size !== evidenceRows.size) {
    mismatches.push({
      code: 'WORKBOOK_CASE_COUNT_MISMATCH',
      mainSheetCases: mainCases.size,
      evidenceSheetCases: evidenceRows.size,
      message: `Main sheet case count (${mainCases.size}) !== 执行证据 row count (${evidenceRows.size})`,
    });
  }

  const sqlScope = loadSqliteResultsScope(workspaceRoot, projectId, runId);
  verifySqlScopeParity(sqlScope, evidenceRows, workspaceRoot, runId, violations, mismatches);

  const screenshotRefs: Array<{ caseId: string; source: string; ref: string }> = [];
  for (const [cid, evRow] of evidenceRows.entries()) {
    const mainRow = mainCases.get(cid);
    const sqlRow = sqlScope.latestByCase.get(cid) ?? null;
    verifyEvidenceRowAgainstSql(cid, evRow, mainRow, sqlRow, runId, runsByCaseId.get(cid) ?? [], mismatches);

    for (const ref of extractScreenshotPathsFromCell(mainRow?.screenshotsText)) {
      screenshotRefs.push({ caseId: cid, source: 'workbook', ref });
    }
    for (const ref of extractScreenshotPathsFromResultDetail(parseJsonObject(sqlRow?.detail))) {
      screenshotRefs.push({ caseId: cid, source: 'sqlite_detail', ref });
    }
  }

  const missingOrEmptyScreenshots: JsonRecord[] = [];
  for (const item of screenshotRefs) {
    const checked = resolveScreenshotFileOnDisk(item.ref, { workspaceRoot, projectId, workbookPath });
    if (!checked.ok) {
      missingOrEmptyScreenshots.push({
        caseId: item.caseId,
        source: item.source,
        reference: item.ref,
        resolvedPath: checked.resolvedPath,
        reason: checked.reason,
      });
    }
  }

  const allViolations = [
    ...violations,
    ...mismatches,
    ...missingOrEmptyScreenshots.map((s) => ({
      code: 'SCREENSHOT_MISSING_OR_EMPTY',
      caseId: s.caseId,
      reference: s.reference,
      reason: s.reason,
      message: `Screenshot for ${s.caseId} (${s.reference}) failed disk verification: ${s.reason}`,
    })),
  ];

  return {
    ok: allViolations.length === 0,
    workbookPath,
    sheetsVerified,
    caseCount: evidenceRows.size,
    sqlResultCount: sqlScope.latestByCase.size,
    checkedScreenshots: screenshotRefs.length,
    missingOrEmptyScreenshots,
    mismatches,
    violations: allViolations,
  };
}

// ---------------------------------------------------------------------------
// 7. System-Wide Master Invariants Aggregator
// ---------------------------------------------------------------------------

function recordSectionOutcome(sectionName: string, result: { ok?: boolean } | null, evaluatedChecks: string[], violations: Violation[]): void {
  evaluatedChecks.push(sectionName);
  if (!result?.ok) {
    violations.push({
      section: sectionName,
      message: `Invariant check "${sectionName}" failed`,
    });
  }
}

function buildFalsePassParams(params: JsonRecord): Parameters<typeof verifyNoFalsePass>[0] {
  if (isPlainObject(params.noFalsePass)) return params.noFalsePass;
  return {
    beforeAudit: params.beforeAudit,
    afterAudit: params.afterAudit,
    caseDefinitions: Array.isArray(params.caseDefinitions) ? params.caseDefinitions : undefined,
    runResults: Array.isArray(params.runResults) ? params.runResults : undefined,
    workspaceRoot: typeof params.workspaceRoot === 'string' || params.workspaceRoot === null ? params.workspaceRoot : undefined,
    projectId: typeof params.projectId === 'string' || params.projectId === null ? params.projectId : undefined,
    runId: typeof params.runId === 'string' || params.runId === null ? params.runId : undefined,
  };
}

function buildDefectMatrixParams(params: JsonRecord): Parameters<typeof verifyDefectDetectionMatrix>[0] {
  if (isPlainObject(params.defectMatrix)) return params.defectMatrix;
  return {
    bugIds: Array.isArray(params.bugIds) ? params.bugIds : undefined,
    r8AuditState: params.r8AuditState,
    r8Results: params.r8Results,
    r9Results: params.r9Results,
    impactedCaseIdsByBug: params.impactedCaseIdsByBug,
  };
}

function buildWorkbookParams(params: JsonRecord): Parameters<typeof verifyWorkbookEvidenceParity>[0] {
  if (isPlainObject(params.workbook)) return params.workbook;
  return {
    workbookPath: typeof params.workbookPath === 'string' || params.workbookPath === null ? params.workbookPath : undefined,
    workspaceRoot: typeof params.workspaceRoot === 'string' || params.workspaceRoot === null ? params.workspaceRoot : undefined,
    projectId: typeof params.projectId === 'string' || params.projectId === null ? params.projectId : undefined,
    runId: typeof params.runId === 'string' || params.runId === null ? params.runId : undefined,
  };
}

export function verifySystemInvariants(params: JsonRecord = {}) {
  if (!isPlainObject(params)) {
    return {
      ok: false,
      evaluatedChecks: [],
      violations: [{ section: 'params', message: 'params must be a non-null object' }],
    };
  }

  const evaluatedChecks: string[] = [];
  const violations: Violation[] = [];
  const requireAll = params.requireAll === true;

  let staticDenominators = null;
  if (params.scanReport !== undefined || requireAll) {
    staticDenominators = verifyStaticDenominatorFloors(params.scanReport, params.floors ?? params.denominatorFloors ?? {});
    recordSectionOutcome('staticDenominators', staticDenominators, evaluatedChecks, violations);
  }

  let domainConservation = null;
  if (params.afterAudit !== undefined || params.beforeAudit !== undefined || requireAll) {
    domainConservation = verifyDomainConservation(params.beforeAudit, params.afterAudit);
    recordSectionOutcome('domainConservation', domainConservation, evaluatedChecks, violations);
  }

  let noFalsePass = null;
  const shouldRunFalsePass = Boolean(
    requireAll || params.noFalsePass || params.runResults || params.caseDefinitions
    || params.afterAudit || (params.workspaceRoot && !params.workbookPath),
  );
  if (shouldRunFalsePass) {
    noFalsePass = verifyNoFalsePass(buildFalsePassParams(params));
    recordSectionOutcome('noFalsePass', noFalsePass, evaluatedChecks, violations);
  }

  let crossProjectIsolation = null;
  const snapshotsInput = params.isolationSnapshots ?? params.snapshots ?? params.projectSnapshots;
  if (snapshotsInput !== undefined || requireAll) {
    crossProjectIsolation = verifyCrossProjectIsolation(snapshotsInput ?? null);
    recordSectionOutcome('crossProjectIsolation', crossProjectIsolation, evaluatedChecks, violations);
  }

  let defectDetectionMatrix = null;
  if (requireAll || params.defectMatrix || params.bugIds || params.r8AuditState || params.r8Results) {
    defectDetectionMatrix = verifyDefectDetectionMatrix(buildDefectMatrixParams(params));
    recordSectionOutcome('defectDetectionMatrix', defectDetectionMatrix, evaluatedChecks, violations);
  }

  let workbookEvidenceParity = null;
  if (requireAll || isPlainObject(params.workbook) || params.workbookPath !== undefined) {
    workbookEvidenceParity = verifyWorkbookEvidenceParity(buildWorkbookParams(params));
    recordSectionOutcome('workbookEvidenceParity', workbookEvidenceParity, evaluatedChecks, violations);
  }

  if (evaluatedChecks.length === 0) {
    violations.push({
      section: 'verifySystemInvariants',
      code: 'NO_INVARIANTS_EVALUATED',
      message: 'Zero invariant checks were evaluated; refusing vacuous PASS',
    });
  }

  return {
    ok: evaluatedChecks.length > 0 && violations.length === 0,
    evaluatedChecks,
    staticDenominators,
    domainConservation,
    noFalsePass,
    crossProjectIsolation,
    defectDetectionMatrix,
    workbookEvidenceParity,
    violations,
  };
}

export const ORACLE_ENGINE_FINGERPRINT = sha256Hex(
  stableStringify({
    engine: 'p4-independent-oracle',
    floors: DEFAULT_STATIC_DENOMINATOR_FLOORS,
    headers: EXPECTED_MAIN_HEADERS,
    evidence: EXPECTED_EVIDENCE_HEADERS,
  }),
).slice(0, 16);
