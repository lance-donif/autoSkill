// Read receipt-bound failures and validate complete host diagnoses without executing work.
import { textOrEmpty } from './core/text.mts';
import { existsSync, readdirSync } from 'node:fs';
import { basename, extname, join, posix, resolve } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mts';
import { one, rows as queryRows } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { isInside, isRecord, readJsonStrict, sha256File, stableJson } from './files.mts';
import { localPath, workspace } from './paths.mts';
import * as state from './request-receipts.mts';

export const DISPOSITIONS = Object.freeze(['incomplete', 'business_defect', 'repair', 'retry'] as const);
export const RECEIPT_TYPES = Object.freeze(['assertion', 'execution_error', 'incomplete_attempt'] as const);

interface WorkflowErrorLike {
  code?: string;
  message: string;
}

interface RunRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  input_hash?: string | null;
  case_ids?: string | string[] | null;
}

interface ResultRow extends Record<string, unknown> {
  case_id: string;
  detail?: unknown;
  input_hash?: string | null;
  case_content_hash?: string | null;
}

interface SummaryResultRow {
  case_id?: string | null;
  execution_attempts?: unknown[];
}

interface RunSummary {
  run_id: string;
  input_hash?: string | null;
  results?: SummaryResultRow[];
}

interface AttemptRef extends Record<string, unknown> {
  id: string | null;
  case_id: string | null;
  sha256: string | null;
  path?: string;
  operation_id?: string | null;
  evidence_unavailable?: boolean;
  result?: ResultRow;
  kind?: unknown;
}

interface ReceiptRecord extends Record<string, unknown> {
  id: string;
  run_id: string;
  case_id: string;
  state: string;
  kind?: unknown;
  input_hash?: string | null;
  case_content_hash?: string | null;
  case_scope_hash?: string | null;
  outcome?: Record<string, unknown> | null;
  artifacts?: Array<Record<string, unknown>>;
}

interface ExecutionManifest {
  cases: Record<string, unknown>;
  case_hashes: Record<string, unknown>;
  scope_hashes: Record<string, unknown>;
}

interface ArtifactRef {
  kind: string;
  run_id: string;
  execution_attempt_id: string;
  case_id: string;
  artifact_id: unknown;
  sha256: unknown;
  reason?: string;
}

interface DiagnosticTarget extends Record<string, unknown> {
  type: string;
  target_id: string;
  run_id?: string | null;
  execution_attempt_id?: string | null;
  case_id?: string | null;
  input_hash?: string | null;
  receipt_sha256?: string | null;
  pointer?: string;
  operation_id?: string;
  workflow_id?: unknown;
  item_id?: unknown;
  intent_hash?: unknown;
  effects_unknown?: boolean;
}

interface OperationRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  workflow_id: string;
  item_id: string;
  kind: string;
  state: string;
  payload: unknown;
  payload_hash: string;
  observation: unknown;
  side_effect: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unavailable(message: string, details: Record<string, unknown> = {}) {
  return new state.WorkflowError('evidence_unavailable', message, details);
}

function scopeErr(message: string, details: Record<string, unknown> = {}) {
  return new state.WorkflowError('evidence_scope_mismatch', message, details);
}

function parseObject(value: unknown): Record<string, unknown> {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!isRecord(parsed)) throw new Error('证据对象格式无效');
  return parsed;
}

function getRun(projectId: string, runId: string, root = workspace()): RunRow {
  const run = one('SELECT * FROM runs WHERE id = ?', [runId], root) as RunRow | null;
  if (!run) throw unavailable('指定运行的本机记录缺失', { run_id: runId });
  if (run.project_id !== projectId) throw scopeErr('运行不属于指定项目', { run_id: runId });
  return run;
}

function runFolder(runId: string, root = workspace()): string {
  return resolve(join(localPath(root), 'runs', runId));
}

function recordedReference(reference: unknown, caseId: string | null): AttemptRef {
  const ref = isRecord(reference) ? reference : {};
  const identity = ref.id;
  const digest = ref.sha256;
  if (typeof identity === 'string' && identity && typeof ref.path === 'string' && typeof digest === 'string' && digest) {
    return { ...ref, id: identity, sha256: digest, path: ref.path, case_id: caseId };
  }
  return {
    id: typeof identity === 'string' && identity ? identity : null,
    case_id: caseId,
    sha256: typeof digest === 'string' ? digest : null,
    evidence_unavailable: true,
  };
}

function inventory(run: RunRow, summaries: SummaryResultRow[], root = workspace()): AttemptRef[] {
  const records = queryRows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id], root) as ResultRow[];
  const cases = new Set<string>(summaries.map((r) => r.case_id).filter((id): id is string => Boolean(id)));
  const selected = (typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : (run.case_ids ?? [])) as string[];
  for (const id of selected) {
    cases.add(id);
  }
  const references: AttemptRef[] = [];
  const represented = new Set<string>();
  for (const summary of summaries) {
    for (const ref of summary.execution_attempts ?? []) {
      const cid = summary.case_id ?? null;
      references.push(recordedReference(ref, cid));
      if (cid) represented.add(cid);
    }
  }
  for (const result of records) {
    cases.add(result.case_id);
    let attempts: unknown[] = [];
    try {
      const rawAttempts = parseObject(result.detail).attempts ?? [];
      if (!Array.isArray(rawAttempts) || !rawAttempts.length || rawAttempts.some((a) => !isRecord(a))) {
        throw new Error('执行尝试列表格式无效');
      }
      attempts = rawAttempts;
    } catch {
      attempts = [];
      references.push({ id: null, case_id: result.case_id, sha256: null, evidence_unavailable: true });
    }
    for (const ref of attempts) {
      references.push({ ...recordedReference(ref, result.case_id), result });
      represented.add(result.case_id);
    }
  }
  const known = new Set(references.map((r) => r.id));
  const journalFolder = join(localPath(root), 'runs', run.id, 'attempts');
  if (existsSync(journalFolder)) {
    for (const name of readdirSync(journalFolder).sort()) {
      if (extname(name) !== '.json') continue;
      const stem = basename(name, '.json');
      if (!known.has(stem)) {
        references.push({ id: stem, path: join(journalFolder, name), case_id: null, sha256: null });
      }
    }
  }
  for (const id of [...cases].sort()) {
    if (!represented.has(id)) references.push({ id: null, case_id: id, sha256: null });
  }
  return references;
}

function loadReceipt(
  run: RunRow,
  reference: AttemptRef,
  { caseId = null, root = workspace() }: { caseId?: string | null; root?: string } = {},
): [ReceiptRecord, ExecutionManifest] {
  try {
    const manifest = executionInputs.load(run as unknown as Parameters<typeof executionInputs.load>[0], { root }) as ExecutionManifest;
    const file = resolveDataRef(String(reference.path ?? ''), root);
    if (!isInside(join(runFolder(run.id, root), 'attempts'), resolve(file))) {
      throw new Error('执行凭据路径不属于指定运行');
    }
    const receipt = parseObject(readJsonStrict(file)) as ReceiptRecord;
    const id = String(caseId || reference.case_id || receipt.case_id);
    const digest = executionInputs.contentHash(receipt);
    if (
      receipt.id !== reference.id
      || receipt.run_id !== run.id
      || receipt.case_id !== id
      || !Object.hasOwn(manifest.cases, id)
      || receipt.input_hash !== run.input_hash
      || receipt.case_content_hash !== manifest.case_hashes[id]
      || receipt.case_scope_hash !== manifest.scope_hashes[id]
      || (reference.sha256 !== null && reference.sha256 !== undefined && digest !== reference.sha256)
    ) {
      throw new Error('执行凭据与冻结输入或记录摘要不匹配');
    }
    const result = reference.result;
    if (
      result
      && (result.input_hash !== run.input_hash
        || result.case_content_hash !== receipt.case_content_hash
        || parseObject(result.detail).case_scope_hash !== receipt.case_scope_hash)
    ) {
      throw new Error('结果记录与执行凭据不匹配');
    }
    if (
      typeof receipt.state !== 'string' || !receipt.state
      || (receipt.outcome !== null && receipt.outcome !== undefined && !isRecord(receipt.outcome))
      || (receipt.state === 'completed' && !isRecord(receipt.outcome))
    ) {
      throw new Error('执行凭据状态或结果缺失');
    }
    const outcome = receipt.outcome ?? {};
    for (const rows of [outcome.assertions ?? [], outcome.steps ?? [], receipt.artifacts ?? []]) {
      if (!Array.isArray(rows) || rows.some((r) => !isRecord(r))) {
        throw new Error('执行凭据的断言、步骤或附件格式无效');
      }
    }
    if (receipt.state === 'completed' && result) {
      if (['status', 'business_status'].some((k) => reference[k] !== outcome[k]) || reference.kind !== receipt.kind) {
        throw new Error('结果索引与执行凭据不匹配');
      }
    }
    return [receipt, manifest];
  } catch (error) {
    throw unavailable('执行输入或主要执行凭据缺失、损坏或不匹配', {
      run_id: run.id,
      execution_attempt_id: reference.id ?? null,
      case_id: caseId || reference.case_id || null,
      cause: errorMessage(error),
    });
  }
}

function receiptRef(receipt: ReceiptRecord, pointer: string): Record<string, unknown> {
  return {
    kind: 'receipt',
    run_id: receipt.run_id,
    execution_attempt_id: receipt.id,
    case_id: receipt.case_id,
    pointer,
    receipt_sha256: executionInputs.contentHash(receipt),
  };
}

function effectsUnknown(receipt: ReceiptRecord): boolean {
  const outcome = receipt.outcome ?? {};
  const req = outcome.request;
  return isRecord(req)
    && typeof req.method === 'string'
    && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())
    && (outcome.response === null || outcome.response === undefined)
    && typeof outcome.category === 'string'
    && ['timeout', 'environment'].includes(outcome.category);
}

function collectArtifacts(receipt: ReceiptRecord, root = workspace()): [ArtifactRef[], ArtifactRef[]] {
  const available: ArtifactRef[] = [];
  const missing: ArtifactRef[] = [];
  const folder = runFolder(receipt.run_id, root);
  for (const artifact of receipt.artifacts ?? []) {
    const reference: ArtifactRef = {
      kind: 'artifact',
      run_id: receipt.run_id,
      execution_attempt_id: receipt.id,
      case_id: receipt.case_id,
      artifact_id: artifact.path ?? null,
      sha256: artifact.sha256 ?? null,
    };
    try {
      const rel = textOrEmpty(artifact.path);
      const parts = rel.split('/');
      if (!rel || rel.startsWith('/') || parts.includes('..') || parts.some((p) => !p)) {
        throw new Error('附件引用不是运行目录内的相对路径');
      }
      const file = resolve(join(folder, posix.normalize(rel)));
      if (!isInside(folder, file)) throw new Error('附件引用不是运行目录内的相对路径');
      const actualSha = sha256File(file);
      if (actualSha !== artifact.sha256) throw new Error('附件摘要不匹配');
      available.push(reference);
    } catch {
      missing.push({ ...reference, reason: '附件缺失或摘要不匹配' });
    }
  }
  return [available, missing];
}

function projectReceipt(receipt: ReceiptRecord, projectId: string, root = workspace()) {
  const outcome = receipt.outcome ?? {};
  const rawAssertions = Array.isArray(outcome.assertions) ? (outcome.assertions as Array<Record<string, unknown>>) : [];
  const assertions = rawAssertions.map((row, index) => ({
    ...row,
    pointer: `/outcome/assertions/${index}`,
    evidence_ref: receiptRef(receipt, `/outcome/assertions/${index}`),
  }));
  const failedSteps: Array<Record<string, unknown> & { pointer: string; evidence_ref: Record<string, unknown> }> = [];
  const rawSteps = Array.isArray(outcome.steps) ? (outcome.steps as Array<Record<string, unknown>>) : [];
  rawSteps.forEach((row, index) => {
    if (typeof row.status === 'string' && ['failed', 'running', 'blocked'].includes(row.status)) {
      failedSteps.push({
        ...row,
        pointer: `/outcome/steps/${index}`,
        evidence_ref: receiptRef(receipt, `/outcome/steps/${index}`),
      });
    }
  });
  const [artifacts, missing] = collectArtifacts(receipt, root);
  const pointers = ['', ...(receipt.outcome !== null && receipt.outcome !== undefined ? ['/outcome'] : [])];
  const evidence: Array<Record<string, unknown>> = [
    ...pointers.map((ptr) => receiptRef(receipt, ptr)),
    ...[...failedSteps, ...assertions].map((r) => r.evidence_ref),
  ];
  return {
    schema_version: 1,
    project_id: projectId,
    run_id: receipt.run_id,
    execution_attempt_id: receipt.id,
    case_id: receipt.case_id,
    input_hash: receipt.input_hash,
    case_scope_hash: receipt.case_scope_hash,
    receipt_sha256: executionInputs.contentHash(receipt),
    historical: true,
    state: receipt.state,
    effects_unknown: effectsUnknown(receipt),
    outcome: Object.fromEntries(
      ['status', 'category', 'reason', 'business_status', 'performance_status', 'execution_status'].map((k) => [k, outcome[k] ?? null]),
    ),
    failed_steps: failedSteps,
    assertions,
    evidence_refs: [...evidence, ...artifacts] as Array<Record<string, unknown>>,
    missing_artifacts: missing,
  };
}

interface ReadOptions {
  runId: string;
  executionAttemptId: string;
  caseId: string;
  root?: string;
}

interface BuildManifestOptions {
  workflowId?: string | null;
  operations?: Array<{ id: string; payload_hash?: string | null }> | null;
  root?: string;
}

interface TargetContextResult extends Record<string, unknown> {
  target_id?: string;
  evidence_refs: Array<Record<string, unknown>>;
  missing_artifacts: Array<Record<string, unknown>>;
  effects_unknown?: boolean;
  input_hash?: string | null;
  receipt_sha256?: string;
  operation?: Record<string, unknown>;
}

interface WorkflowContextInput extends Record<string, unknown> {
  manifest_hash?: unknown;
  diagnostic_targets?: unknown;
}

interface DiagnosisEntry extends Record<string, unknown> {
  target_id?: unknown;
  disposition?: unknown;
  reason?: unknown;
  evidence_refs?: unknown;
}

interface DiagnosisPayload extends Record<string, unknown> {
  manifest_hash?: unknown;
  disposition?: unknown;
  reason?: unknown;
  diagnoses?: unknown;
}

export function read(projectId: string, { runId, executionAttemptId, caseId, root = workspace() }: ReadOptions): TargetContextResult {
  const run = getRun(projectId, runId, root);
  const references = inventory(run, [], root).filter((ref) => ref.id === executionAttemptId);
  const firstRef = references[0];
  if (!firstRef || references.some((ref) => ref.case_id !== null && ref.case_id !== undefined && ref.case_id !== caseId)) {
    throw scopeErr('执行尝试不属于指定运行与用例', {
      run_id: runId, execution_attempt_id: executionAttemptId, case_id: caseId,
    });
  }
  const [receipt] = loadReceipt(run, firstRef, { caseId, root });
  return projectReceipt(receipt, projectId, root) as unknown as TargetContextResult;
}

function makeTarget(kind: string, identity: Record<string, unknown>): DiagnosticTarget {
  const body = { type: kind, ...identity };
  return { ...body, target_id: state.digest(body) } as DiagnosticTarget;
}

function gapTarget(
  runId: string | null | undefined,
  caseId: string | null | undefined,
  reference: { id?: string | null; operation_id?: string | null; sha256?: string | null },
  inputHash: string | null | undefined,
): DiagnosticTarget {
  return makeTarget('evidence_gap', {
    run_id: runId ?? null,
    case_id: caseId ?? null,
    execution_attempt_id: reference.id ?? null,
    operation_id: reference.operation_id ?? null,
    input_hash: inputHash ?? null,
    expected_hash: reference.sha256 ?? null,
  });
}

function receiptTargets(receipt: ReceiptRecord): DiagnosticTarget[] {
  const idBase = {
    run_id: receipt.run_id,
    execution_attempt_id: receipt.id,
    case_id: receipt.case_id,
    input_hash: receipt.input_hash,
    receipt_sha256: executionInputs.contentHash(receipt),
  };
  if (receipt.state !== 'completed') {
    return [makeTarget('incomplete_attempt', { ...idBase, pointer: '', state: receipt.state })];
  }
  const outcome = isRecord(receipt.outcome) ? receipt.outcome : {};
  let category = (typeof outcome.category === 'string' && outcome.category) ? outcome.category : 'unverified';
  const blocker = outcome.execution_blocker;
  const failureIsAssertion = ['unverified', 'assertion_failed'].includes(category) || outcome.business_status === 'Fail';
  const assertions: DiagnosticTarget[] = [];
  const assertionRows = Array.isArray(outcome.assertions) ? outcome.assertions : [];
  assertionRows.forEach((row: unknown, index: number) => {
    if (isRecord(row) && row.passed === false && failureIsAssertion) {
      assertions.push(makeTarget('assertion', { ...idBase, pointer: `/outcome/assertions/${index}` }));
    }
  });
  const failedSteps: number[] = [];
  const stepRows = Array.isArray(outcome.steps) ? outcome.steps : [];
  stepRows.forEach((row: unknown, index: number) => {
    if (isRecord(row) && ['failed', 'running', 'blocked'].includes(String(row.status)) && !row.check) failedSteps.push(index);
  });
  if (blocker || (!assertions.length && (outcome.status !== 'Pass' || outcome.business_status !== 'Pass'))) {
    if (isRecord(blocker) && typeof blocker.category === 'string' && blocker.category) category = blocker.category;
    const pointers = failedSteps.length ? failedSteps.map((i) => `/outcome/steps/${i}`) : ['/outcome'];
    const uncertainty = effectsUnknown(receipt) ? { effects_unknown: true } : {};
    for (const ptr of pointers) {
      assertions.push(makeTarget('execution_error', { ...idBase, pointer: ptr, failure_category: category, ...uncertainty }));
    }
  }
  return assertions;
}

function runTargets(projectId: string, summary: RunSummary, root = workspace()): DiagnosticTarget[] {
  const runId = summary.run_id;
  const records = summary.results ?? [];
  let run: RunRow;
  try {
    run = getRun(projectId, runId, root);
  } catch (err) {
    if (!(err instanceof state.WorkflowError)) throw err;
    const gaps: DiagnosticTarget[] = [];
    const fallbackRows: SummaryResultRow[] = records.length ? records : [{}];
    for (const row of fallbackRows) {
      const refs = row.execution_attempts?.length ? row.execution_attempts : [{}];
      for (const ref of refs) {
        const refObj = isRecord(ref) ? {
          id: typeof ref.id === 'string' ? ref.id : null,
          operation_id: typeof ref.operation_id === 'string' ? ref.operation_id : null,
          sha256: typeof ref.sha256 === 'string' ? ref.sha256 : null,
        } : {};
        gaps.push(gapTarget(runId, row.case_id, refObj, summary.input_hash));
      }
    }
    return gaps;
  }
  const references = inventory(run, records, root);
  if (summary.input_hash && summary.input_hash !== run.input_hash) {
    return references.map((ref) => gapTarget(runId, ref.case_id, ref, summary.input_hash));
  }
  const targets: DiagnosticTarget[] = [];
  const observed = new Set<string>();
  const missing: AttemptRef[] = [];
  for (const ref of references) {
    if (ref.id === null || ref.id === undefined) {
      missing.push(ref);
      continue;
    }
    try {
      const [receipt] = loadReceipt(run, ref, { root });
      observed.add(receipt.case_id);
      targets.push(...receiptTargets(receipt));
    } catch (err) {
      if (err instanceof state.WorkflowError) targets.push(gapTarget(runId, ref.case_id, ref, run.input_hash));
      else {
        throw err;
      }
    }
  }
  for (const ref of missing) {
    if (ref.evidence_unavailable || (ref.case_id !== null && !observed.has(ref.case_id))) {
      targets.push(gapTarget(runId, ref.case_id, ref, run.input_hash));
    }
  }
  return targets;
}

function getOperation(projectId: string, operationId: string, root = workspace()): OperationRow {
  const operation = one(
    'SELECT o.*, w.project_id FROM workflow_operations o JOIN workflow_runtime w ON w.id = o.workflow_id WHERE o.id = ?',
    [operationId],
    root,
  ) as OperationRow | null;
  if (!operation) throw unavailable('原始操作意图或回执缺失', { operation_id: operationId });
  if (operation.project_id !== projectId) throw scopeErr('操作意图不属于指定项目', { operation_id: operationId });
  try {
    const payload = parseObject(operation.payload);
    if (operation.observation !== null && operation.observation !== undefined) parseObject(operation.observation);
    if (operation.kind === 'execute') {
      const item = one('SELECT * FROM workflow_items WHERE id = ?', [operation.item_id], root) as Record<string, unknown> | null;
      const run = getRun(projectId, textOrEmpty(payload.run_id), root);
      if (
        item?.phase !== 'execute'
        || item.workflow_id !== operation.workflow_id
        || item.run_id !== run.id
        || payload.input_hash !== run.input_hash
      ) {
        throw new Error('执行操作与原任务或冻结输入不匹配');
      }
    } else if (operation.payload_hash !== state.digest({ kind: operation.kind, payload, side_effect: Boolean(operation.side_effect) })) {
      throw new Error('操作内容与意图摘要不匹配');
    }
  } catch (error) {
    throw unavailable('原始操作意图损坏或摘要不匹配', { operation_id: operationId, cause: errorMessage(error) });
  }
  return operation;
}

function operationTarget(operation: OperationRow): DiagnosticTarget {
  const payload = parseObject(operation.payload);
  const intentContentHash = state.digest({
    kind: operation.kind,
    payload,
    side_effect: Boolean(operation.side_effect),
  });
  return makeTarget('interruption', {
    workflow_id: operation.workflow_id,
    item_id: operation.item_id,
    operation_id: operation.id,
    intent_hash: operation.payload_hash,
    intent_content_hash: intentContentHash,
    run_id: payload.run_id ?? null,
    input_hash: payload.input_hash ?? null,
  });
}

export function buildManifest(
  projectId: string,
  validationResults: RunSummary[],
  { workflowId = null, operations = null, root = workspace() }: BuildManifestOptions = {},
) {
  const targets: DiagnosticTarget[] = [];
  for (const summary of validationResults) {
    targets.push(...runTargets(projectId, summary, root));
  }
  let ops = operations;
  if (ops === null && workflowId) {
    const runIds = new Set<unknown>(validationResults.map((s) => s.run_id));
    const candidates = queryRows(
      "SELECT * FROM workflow_operations WHERE workflow_id = ? AND side_effect = 1 AND state IN ('intended','unknown')",
      [workflowId],
      root,
    ) as OperationRow[];
    ops = candidates.filter((op) => runIds.has(parseObject(op.payload).run_id));
  }
  for (const ref of ops ?? []) {
    try {
      const op = getOperation(projectId, ref.id, root);
      if (workflowId && op.workflow_id !== workflowId) throw scopeErr('操作不属于指定工作流');
      targets.push(operationTarget(op));
    } catch {
      targets.push(gapTarget(null, null, { operation_id: ref.id, sha256: ref.payload_hash ?? null }, null));
    }
  }
  const unique = new Map<string, DiagnosticTarget>(targets.map((t) => [t.target_id, t]));
  const ordered = [...unique.keys()].sort().map((k) => unique.get(k)!);
  return {
    schema_version: 1,
    diagnostic_targets: ordered,
    manifest_hash: state.digest({ schema_version: 1, diagnostic_targets: ordered }),
  };
}

function verifyManifest(context: WorkflowContextInput): DiagnosticTarget[] {
  const targets = context.diagnostic_targets;
  if (!Array.isArray(targets) || context.manifest_hash !== state.digest({ schema_version: 1, diagnostic_targets: targets })) {
    throw new state.WorkflowError('revision_conflict', '诊断目标清单缺失或摘要已变化，请重新读取当前任务');
  }
  for (const target of targets) {
    const body = isRecord(target) ? Object.fromEntries(Object.entries(target).filter(([k]) => k !== 'target_id')) : null;
    if (!isRecord(target) || target.target_id !== state.digest(body)) {
      throw new state.WorkflowError('revision_conflict', '诊断目标身份与摘要不匹配');
    }
  }
  return targets as DiagnosticTarget[];
}

function targetEvidence(projectId: string, target: DiagnosticTarget, root = workspace()): TargetContextResult {
  if (target.type === 'evidence_gap') {
    throw unavailable('该目标的主要证据缺失或损坏', { target_id: target.target_id });
  }
  if (target.type === 'interruption') {
    const op = getOperation(projectId, String(target.operation_id ?? ''), root);
    if (stableJson(operationTarget(op)) !== stableJson(target)) {
      throw scopeErr('原始操作意图已与诊断目标不一致', { target_id: target.target_id });
    }
    const reference: Record<string, unknown> = {
      kind: 'operation',
      workflow_id: target.workflow_id,
      item_id: target.item_id,
      operation_id: target.operation_id,
      intent_hash: target.intent_hash,
    };
    return {
      evidence_refs: [reference],
      missing_artifacts: [],
      operation: {
        kind: op.kind,
        state: op.state,
        payload: parseObject(op.payload),
        observation: op.observation ? parseObject(op.observation) : null,
      },
    };
  }
  if (!(RECEIPT_TYPES as readonly string[]).includes(target.type)) {
    throw scopeErr('未知的诊断目标类型', { target_id: target.target_id });
  }
  const ctx = read(projectId, {
    runId: String(target.run_id ?? ''),
    executionAttemptId: String(target.execution_attempt_id ?? ''),
    caseId: String(target.case_id ?? ''),
    root,
  });
  if (ctx.input_hash !== target.input_hash || ctx.receipt_sha256 !== target.receipt_sha256) {
    throw unavailable('执行凭据已与冻结诊断清单不一致', { target_id: target.target_id });
  }
  const reference: Record<string, unknown> = {
    kind: 'receipt',
    run_id: target.run_id,
    execution_attempt_id: target.execution_attempt_id,
    case_id: target.case_id,
    pointer: target.pointer,
    receipt_sha256: target.receipt_sha256,
  };
  if (!ctx.evidence_refs.some((r) => stableJson(r) === stableJson(reference))) {
    throw scopeErr('诊断目标指针不对应真实执行凭据', { target_id: target.target_id });
  }
  ctx.evidence_refs = [reference, ...ctx.evidence_refs.filter((r) => r.kind === 'artifact')];
  return ctx;
}

export function workflowContext(projectId: string, context: WorkflowContextInput, root = workspace()) {
  if (!Object.hasOwn(context, 'manifest_hash') && !Object.hasOwn(context, 'diagnostic_targets')) {
    return {
      schema_version: 1,
      project_id: projectId,
      manifest_hash: null,
      diagnostic_targets: [],
      target_contexts: [],
      legacy: true,
      allowed_dispositions: ['incomplete'],
    };
  }
  const targets = verifyManifest(context);
  const evidence = targets.map((target) => {
    try {
      return { target_id: target.target_id, ...targetEvidence(projectId, target, root), evidence_available: true };
    } catch (error) {
      if (error instanceof state.WorkflowError) {
        const err = error as WorkflowErrorLike;
        return {
          target_id: target.target_id,
          evidence_available: false,
          error: err.code,
          message: err.message,
          evidence_refs: [],
          missing_artifacts: [],
        };
      }
      throw error;
    }
  });
  return {
    schema_version: 1,
    project_id: projectId,
    manifest_hash: context.manifest_hash,
    diagnostic_targets: targets,
    target_contexts: evidence,
  };
}

function checkDiagnosis(projectId: string, target: DiagnosticTarget, diagnosis: DiagnosisEntry, root = workspace()) {
  const { disposition, reason } = diagnosis;
  if (typeof disposition !== 'string' || !(DISPOSITIONS as readonly string[]).includes(disposition) || typeof reason !== 'string' || !reason.trim()) {
    throw new state.WorkflowError('validation_error', '每个诊断目标都需要有效的 disposition 与非空 reason');
  }
  if ((['interruption', 'incomplete_attempt', 'evidence_gap'].includes(target.type) || target.effects_unknown) && disposition !== 'incomplete') {
    throw unavailable('未完成执行、未知外部影响或缺失证据只能保留 incomplete，不能自动修复或重试', { target_id: target.target_id });
  }
  const references = diagnosis.evidence_refs ?? [];
  if (!Array.isArray(references) || references.some((r) => !isRecord(r))) {
    throw scopeErr('证据引用必须使用带执行身份与摘要的结构化对象');
  }
  try {
    const ctx = targetEvidence(projectId, target, root);
    if (ctx.effects_unknown && disposition !== 'incomplete') {
      throw unavailable('原执行凭据仍不能确认写请求的外部影响，只能保留 incomplete', { target_id: target.target_id });
    }
    if (references.some((ref) => !ctx.evidence_refs.some((er) => stableJson(er) === stableJson(ref)))) {
      throw scopeErr('诊断引用超出该目标的执行凭据或附件范围', { target_id: target.target_id });
    }
    const primary = references.filter((ref) => isRecord(ref) && (ref.kind === 'receipt' || ref.kind === 'operation'));
    if (disposition !== 'incomplete' && !primary.length) {
      throw unavailable('诊断必须引用该目标的真实主要凭据', { target_id: target.target_id });
    }
  } catch (error) {
    if (error instanceof state.WorkflowError && (error as WorkflowErrorLike).code === 'evidence_unavailable') {
      if (disposition !== 'incomplete' || references.length) {
        throw unavailable('目标证据不可用，只能提交无证据引用的 incomplete 诊断', { target_id: target.target_id });
      }
    } else if (error instanceof state.WorkflowError) {
      throw error;
    } else {
      throw error;
    }
  }
  return {
    target_id: target.target_id,
    disposition,
    reason: reason.trim(),
    evidence_refs: references,
    origin: 'host_analysis',
  };
}

export function validateDiagnoses(projectId: string, context: WorkflowContextInput, payload: DiagnosisPayload, root = workspace()) {
  if (!Object.hasOwn(context, 'manifest_hash') && !Object.hasOwn(context, 'diagnostic_targets')) {
    if (payload.disposition !== 'incomplete' || typeof payload.reason !== 'string' || !payload.reason.trim()) {
      throw new state.WorkflowError('validation_error', '旧任务缺少冻结诊断清单，只能提交带原因的 incomplete；请升级客户端后开始新的验证周期');
    }
    return {
      schema_version: 1,
      manifest_hash: null,
      diagnoses: [],
      disposition: 'incomplete',
      reason: payload.reason.trim(),
      origin: 'host_analysis',
      legacy: true,
    };
  }
  const targets = verifyManifest(context);
  let entries: unknown;
  if (!payload.manifest_hash) {
    if (payload.disposition !== 'incomplete' || typeof payload.reason !== 'string' || !payload.reason.trim()) {
      throw new state.WorkflowError('validation_error', '请升级客户端并提交 manifest_hash 与覆盖全部目标的 diagnoses');
    }
    entries = targets.map((t) => ({ target_id: t.target_id, disposition: 'incomplete', reason: payload.reason, evidence_refs: [] }));
  } else {
    if (payload.manifest_hash !== context.manifest_hash) {
      throw new state.WorkflowError('revision_conflict', '提交的诊断清单不是当前任务的冻结清单');
    }
    entries = payload.diagnoses;
  }
  if (!Array.isArray(entries) || entries.some((e) => !isRecord(e))) {
    throw new state.WorkflowError('validation_error', 'diagnoses 必须是诊断对象列表');
  }
  const diagnosisEntries = entries as DiagnosisEntry[];
  const identifiers = diagnosisEntries.map((e) => e.target_id);
  const wanted = new Set(targets.map((t) => t.target_id));
  if (
    identifiers.some((id) => typeof id !== 'string')
    || identifiers.length !== new Set(identifiers).size
    || new Set(identifiers).size !== wanted.size
    || identifiers.some((id) => typeof id !== 'string' || !wanted.has(id))
  ) {
    throw scopeErr('diagnoses 必须恰好覆盖清单中的每个目标，不能遗漏、重复或增加目标');
  }
  const byId = new Map<string, DiagnosisEntry>(diagnosisEntries.map((e) => [String(e.target_id), e]));
  const diagnoses = targets.map((target) => checkDiagnosis(projectId, target, byId.get(target.target_id)!, root));
  const disposition = DISPOSITIONS.find((val) => diagnoses.some((row) => row.disposition === val)) ?? 'incomplete';
  const reason = diagnoses.map((row) => row.reason).join('；') || (typeof payload.reason === 'string' ? payload.reason : '') || '没有可用的失败目标，保留未完成结论';
  return {
    schema_version: 1,
    manifest_hash: context.manifest_hash,
    diagnoses,
    disposition,
    reason,
    origin: 'host_analysis',
  };
}


