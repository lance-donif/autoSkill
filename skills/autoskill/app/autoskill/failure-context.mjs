// Read receipt-bound failures and validate complete host diagnoses without executing work.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, posix, resolve } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mjs';
import { one, rows as queryRows } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isInside, isRecord, stableJson } from './files.mjs';
import { localPath, workspace } from './paths.mjs';
import * as state from './request-receipts.mjs';

export const DISPOSITIONS = Object.freeze(['incomplete', 'business_defect', 'repair', 'retry']);
export const RECEIPT_TYPES = Object.freeze(['assertion', 'execution_error', 'incomplete_attempt']);

function unavailable(message, details = {}) {
  return new state.WorkflowError('evidence_unavailable', message, details);
}

function scopeErr(message, details = {}) {
  return new state.WorkflowError('evidence_scope_mismatch', message, details);
}

function parseObject(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!isRecord(parsed)) throw new Error('证据对象格式无效');
  return parsed;
}

function getRun(projectId, runId, root = workspace()) {
  const run = one('SELECT * FROM runs WHERE id = ?', [runId], root);
  if (!run) throw unavailable('指定运行的本机记录缺失', { run_id: runId });
  if (run.project_id !== projectId) throw scopeErr('运行不属于指定项目', { run_id: runId });
  return run;
}

function runFolder(runId, root = workspace()) {
  return resolve(join(localPath(root), 'runs', runId));
}

function recordedReference(reference, caseId) {
  const ref = isRecord(reference) ? reference : {};
  const identity = ref.id;
  const digest = ref.sha256;
  if (typeof identity === 'string' && identity && typeof ref.path === 'string' && typeof digest === 'string' && digest) {
    return { ...ref, case_id: caseId };
  }
  return {
    id: typeof identity === 'string' && identity ? identity : null,
    case_id: caseId,
    sha256: typeof digest === 'string' ? digest : null,
    evidence_unavailable: true,
  };
}

function inventory(run, summaries, root = workspace()) {
  const records = queryRows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id], root);
  const cases = new Set(summaries.map((r) => r.case_id).filter(Boolean));
  const selected = typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : (run.case_ids ?? []);
  for (const id of selected) cases.add(id);
  const references = [];
  const represented = new Set();
  for (const summary of summaries) {
    for (const ref of summary.execution_attempts ?? []) {
      references.push(recordedReference(ref, summary.case_id));
      represented.add(summary.case_id);
    }
  }
  for (const result of records) {
    cases.add(result.case_id);
    let attempts = [];
    try {
      attempts = parseObject(result.detail).attempts ?? [];
      if (!Array.isArray(attempts) || !attempts.length || attempts.some((a) => !isRecord(a))) {
        throw new Error('执行尝试列表格式无效');
      }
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

function loadReceipt(run, reference, { caseId = null, root = workspace() } = {}) {
  try {
    const manifest = executionInputs.load(run, { root });
    const file = resolveDataRef(reference.path, root);
    if (!isInside(join(runFolder(run.id, root), 'attempts'), resolve(file))) {
      throw new Error('执行凭据路径不属于指定运行');
    }
    const receipt = parseObject(JSON.parse(readFileSync(file, 'utf8')));
    const id = caseId || reference.case_id || receipt.case_id;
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
      cause: error.message,
    });
  }
}

function receiptRef(receipt, pointer) {
  return {
    kind: 'receipt',
    run_id: receipt.run_id,
    execution_attempt_id: receipt.id,
    case_id: receipt.case_id,
    pointer,
    receipt_sha256: executionInputs.contentHash(receipt),
  };
}

function effectsUnknown(receipt) {
  const outcome = receipt.outcome ?? {};
  const req = outcome.request;
  return isRecord(req)
    && typeof req.method === 'string'
    && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())
    && (outcome.response === null || outcome.response === undefined)
    && ['timeout', 'environment'].includes(outcome.category);
}

function collectArtifacts(receipt, root = workspace()) {
  const available = [];
  const missing = [];
  const folder = runFolder(receipt.run_id, root);
  for (const artifact of receipt.artifacts ?? []) {
    const reference = {
      kind: 'artifact',
      run_id: receipt.run_id,
      execution_attempt_id: receipt.id,
      case_id: receipt.case_id,
      artifact_id: artifact.path ?? null,
      sha256: artifact.sha256 ?? null,
    };
    try {
      const rel = String(artifact.path ?? '');
      const parts = rel.split('/');
      if (!rel || rel.startsWith('/') || parts.includes('..') || parts.some((p) => !p)) {
        throw new Error('附件引用不是运行目录内的相对路径');
      }
      const file = resolve(join(folder, posix.normalize(rel)));
      if (!isInside(folder, file)) throw new Error('附件引用不是运行目录内的相对路径');
      const actualSha = createHash('sha256').update(readFileSync(file)).digest('hex');
      if (actualSha !== artifact.sha256) throw new Error('附件摘要不匹配');
      available.push(reference);
    } catch {
      missing.push({ ...reference, reason: '附件缺失或摘要不匹配' });
    }
  }
  return [available, missing];
}

function projectReceipt(receipt, projectId, root = workspace()) {
  const outcome = receipt.outcome ?? {};
  const assertions = (outcome.assertions ?? []).map((row, index) => ({
    ...row,
    pointer: `/outcome/assertions/${index}`,
    evidence_ref: receiptRef(receipt, `/outcome/assertions/${index}`),
  }));
  const failedSteps = [];
  (outcome.steps ?? []).forEach((row, index) => {
    if (['failed', 'running', 'blocked'].includes(row.status)) {
      failedSteps.push({
        ...row,
        pointer: `/outcome/steps/${index}`,
        evidence_ref: receiptRef(receipt, `/outcome/steps/${index}`),
      });
    }
  });
  const [artifacts, missing] = collectArtifacts(receipt, root);
  const pointers = ['', ...(receipt.outcome !== null && receipt.outcome !== undefined ? ['/outcome'] : [])];
  const evidence = [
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
    evidence_refs: [...evidence, ...artifacts],
    missing_artifacts: missing,
  };
}

export function read(projectId, { runId, executionAttemptId, caseId, root = workspace() }) {
  const run = getRun(projectId, runId, root);
  const references = inventory(run, [], root).filter((ref) => ref.id === executionAttemptId);
  if (!references.length || references.some((ref) => ref.case_id !== null && ref.case_id !== undefined && ref.case_id !== caseId)) {
    throw scopeErr('执行尝试不属于指定运行与用例', {
      run_id: runId, execution_attempt_id: executionAttemptId, case_id: caseId,
    });
  }
  const [receipt] = loadReceipt(run, references[0], { caseId, root });
  return projectReceipt(receipt, projectId, root);
}

function makeTarget(kind, identity) {
  const body = { type: kind, ...identity };
  return { ...body, target_id: state.digest(body) };
}

function gapTarget(runId, caseId, reference, inputHash) {
  return makeTarget('evidence_gap', {
    run_id: runId ?? null,
    case_id: caseId ?? null,
    execution_attempt_id: reference.id ?? null,
    operation_id: reference.operation_id ?? null,
    input_hash: inputHash ?? null,
    expected_hash: reference.sha256 ?? null,
  });
}

function receiptTargets(receipt) {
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
  const outcome = receipt.outcome;
  let category = outcome.category || 'unverified';
  const blocker = outcome.execution_blocker;
  const failureIsAssertion = ['unverified', 'assertion_failed'].includes(category) || outcome.business_status === 'Fail';
  const assertions = [];
  (outcome.assertions ?? []).forEach((row, index) => {
    if (row.passed === false && failureIsAssertion) {
      assertions.push(makeTarget('assertion', { ...idBase, pointer: `/outcome/assertions/${index}` }));
    }
  });
  const failedSteps = [];
  (outcome.steps ?? []).forEach((row, index) => {
    if (['failed', 'running', 'blocked'].includes(row.status) && !row.check) failedSteps.push(index);
  });
  if (blocker || (!assertions.length && (outcome.status !== 'Pass' || outcome.business_status !== 'Pass'))) {
    if (isRecord(blocker) && blocker.category) category = blocker.category;
    const pointers = failedSteps.length ? failedSteps.map((i) => `/outcome/steps/${i}`) : ['/outcome'];
    const uncertainty = effectsUnknown(receipt) ? { effects_unknown: true } : {};
    for (const ptr of pointers) {
      assertions.push(makeTarget('execution_error', { ...idBase, pointer: ptr, failure_category: category, ...uncertainty }));
    }
  }
  return assertions;
}

function runTargets(projectId, summary, root = workspace()) {
  const runId = summary.run_id;
  const records = summary.results ?? [];
  let run;
  try {
    run = getRun(projectId, runId, root);
  } catch (err) {
    if (!(err instanceof state.WorkflowError)) throw err;
    const gaps = [];
    for (const row of (records.length ? records : [{}])) {
      for (const ref of (row.execution_attempts?.length ? row.execution_attempts : [{}])) {
        gaps.push(gapTarget(runId, row.case_id, ref, summary.input_hash));
      }
    }
    return gaps;
  }
  const references = inventory(run, records, root);
  if (summary.input_hash && summary.input_hash !== run.input_hash) {
    return references.map((ref) => gapTarget(runId, ref.case_id, ref, summary.input_hash));
  }
  const targets = [];
  const observed = new Set();
  const missing = [];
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
      else throw err;
    }
  }
  for (const ref of missing) {
    if (ref.evidence_unavailable || !observed.has(ref.case_id)) {
      targets.push(gapTarget(runId, ref.case_id, ref, run.input_hash));
    }
  }
  return targets;
}

function getOperation(projectId, operationId, root = workspace()) {
  const operation = one(
    'SELECT o.*, w.project_id FROM workflow_operations o JOIN workflow_runtime w ON w.id = o.workflow_id WHERE o.id = ?',
    [operationId],
    root,
  );
  if (!operation) throw unavailable('原始操作意图或回执缺失', { operation_id: operationId });
  if (operation.project_id !== projectId) throw scopeErr('操作意图不属于指定项目', { operation_id: operationId });
  try {
    const payload = parseObject(operation.payload);
    if (operation.observation !== null && operation.observation !== undefined) parseObject(operation.observation);
    if (operation.kind === 'execute') {
      const item = one('SELECT * FROM workflow_items WHERE id = ?', [operation.item_id], root);
      const run = getRun(projectId, payload.run_id, root);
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
    throw unavailable('原始操作意图损坏或摘要不匹配', { operation_id: operationId, cause: error.message });
  }
  return operation;
}

function operationTarget(operation) {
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

export function buildManifest(projectId, validationResults, { workflowId = null, operations = null, root = workspace() } = {}) {
  const targets = [];
  for (const summary of validationResults) targets.push(...runTargets(projectId, summary, root));
  let ops = operations;
  if (ops === null && workflowId) {
    const runIds = new Set(validationResults.map((s) => s.run_id));
    const candidates = queryRows(
      "SELECT * FROM workflow_operations WHERE workflow_id = ? AND side_effect = 1 AND state IN ('intended','unknown')",
      [workflowId],
      root,
    );
    ops = candidates.filter((op) => runIds.has(parseObject(op.payload).run_id));
  }
  for (const ref of ops ?? []) {
    try {
      const op = getOperation(projectId, ref.id, root);
      if (workflowId && op.workflow_id !== workflowId) throw scopeErr('操作不属于指定工作流');
      targets.push(operationTarget(op));
    } catch {
      targets.push(gapTarget(null, null, { operation_id: ref.id, sha256: ref.payload_hash }, null));
    }
  }
  const unique = new Map(targets.map((t) => [t.target_id, t]));
  const ordered = [...unique.keys()].sort().map((k) => unique.get(k));
  return {
    schema_version: 1,
    diagnostic_targets: ordered,
    manifest_hash: state.digest({ schema_version: 1, diagnostic_targets: ordered }),
  };
}

function verifyManifest(context) {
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
  return targets;
}

function targetEvidence(projectId, target, root = workspace()) {
  if (target.type === 'evidence_gap') {
    throw unavailable('该目标的主要证据缺失或损坏', { target_id: target.target_id });
  }
  if (target.type === 'interruption') {
    const op = getOperation(projectId, target.operation_id, root);
    if (stableJson(operationTarget(op)) !== stableJson(target)) {
      throw scopeErr('原始操作意图已与诊断目标不一致', { target_id: target.target_id });
    }
    const reference = {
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
  if (!RECEIPT_TYPES.includes(target.type)) {
    throw scopeErr('未知的诊断目标类型', { target_id: target.target_id });
  }
  const ctx = read(projectId, {
    runId: target.run_id,
    executionAttemptId: target.execution_attempt_id,
    caseId: target.case_id,
    root,
  });
  if (ctx.input_hash !== target.input_hash || ctx.receipt_sha256 !== target.receipt_sha256) {
    throw unavailable('执行凭据已与冻结诊断清单不一致', { target_id: target.target_id });
  }
  const reference = {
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

export function workflowContext(projectId, context, root = workspace()) {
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
        return {
          target_id: target.target_id,
          evidence_available: false,
          error: error.code,
          message: error.message,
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

function checkDiagnosis(projectId, target, diagnosis, root = workspace()) {
  const { disposition, reason } = diagnosis;
  if (!DISPOSITIONS.includes(disposition) || typeof reason !== 'string' || !reason.trim()) {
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
    const primary = references.filter((ref) => ref.kind === 'receipt' || ref.kind === 'operation');
    if (disposition !== 'incomplete' && !primary.length) {
      throw unavailable('诊断必须引用该目标的真实主要凭据', { target_id: target.target_id });
    }
  } catch (error) {
    if (error instanceof state.WorkflowError && error.code === 'evidence_unavailable') {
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

export function validateDiagnoses(projectId, context, payload, root = workspace()) {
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
  let entries;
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
  const identifiers = entries.map((e) => e.target_id);
  const wanted = targets.map((t) => t.target_id);
  if (
    identifiers.some((id) => typeof id !== 'string')
    || identifiers.length !== new Set(identifiers).size
    || new Set(identifiers).size !== new Set(wanted).size
    || identifiers.some((id) => !wanted.includes(id))
  ) {
    throw scopeErr('diagnoses 必须恰好覆盖清单中的每个目标，不能遗漏、重复或增加目标');
  }
  const byId = Object.fromEntries(entries.map((e) => [e.target_id, e]));
  const diagnoses = targets.map((target) => checkDiagnosis(projectId, target, byId[target.target_id], root));
  const disposition = DISPOSITIONS.find((val) => diagnoses.some((row) => row.disposition === val)) ?? 'incomplete';
  const reason = diagnoses.map((row) => row.reason).join('；') || payload.reason || '没有可用的失败目标，保留未完成结论';
  return {
    schema_version: 1,
    manifest_hash: context.manifest_hash,
    diagnoses,
    disposition,
    reason,
    origin: 'host_analysis',
  };
}

export const build_manifest = buildManifest;
export const workflow_context = workflowContext;
export const validate_diagnoses = validateDiagnoses;
