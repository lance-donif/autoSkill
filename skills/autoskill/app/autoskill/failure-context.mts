// Read receipt-bound failures and validate complete host diagnoses without executing work.
import { textOrEmpty } from './core/text.mts';
import { existsSync, readdirSync } from 'node:fs';
import { basename, extname, join, posix, resolve } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mts';
import { one, rows as queryRows } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { isInside, isRecord, readJsonStrict, sha256File } from './files.mts';
import { localPath, workspace } from './paths.mts';
import * as state from './request-receipts.mts';

export const DISPOSITIONS = Object.freeze(['incomplete', 'business_defect', 'repair', 'retry'] as const);
export const RECEIPT_TYPES = Object.freeze(['assertion', 'execution_error', 'incomplete_attempt'] as const);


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


interface TargetContextResult extends Record<string, unknown> {
  target_id?: string;
  evidence_refs: Array<Record<string, unknown>>;
  missing_artifacts: Array<Record<string, unknown>>;
  effects_unknown?: boolean;
  input_hash?: string | null;
  receipt_sha256?: string;
  operation?: Record<string, unknown>;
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














