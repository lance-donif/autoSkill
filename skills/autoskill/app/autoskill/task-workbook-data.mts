// Map frozen test definitions to the 14-column formal document with strict quality gates.
import { join } from 'node:path';
import * as caseDocument from './case-document.mts';
import * as dataRefs from './data-refs.mts';
import * as executionInputs from './execution-inputs.mts';
import { isRecord } from './files.mts';
import * as projects from './projects.mts';
import * as taskReportData from './task-report-data.mts';

export const STATUS: Record<string, string> = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });
export const CONCLUSION_LABELS: Record<string, string> = Object.freeze({
  NotRun: '未执行',
  Pass: '通过',
  Fail: '失败',
  Blocked: '受阻',
  Unverified: '未验证',
});
export const NUMBERED = /^(\d+)\.\s+(.+)$/;
export const CHAPTER = /^\s*(?:第[一二三四五六七八九十百\d]+[章节]\s*|\d+(?:\.\d+)*(?:[、.)）]\s*|\s+))/;
export const PENDING_FUNCTION = '【待确认：功能项】';
export const PENDING_FACT = /【待(?:确认|补充)[^】]*】/g;
export const PLACEHOLDER_QUALITY_RE = /(?:待确认|待补充|\bTBD\b|\bTODO\b)/i;
export const PRIORITY_LABELS: Record<string, string> = Object.freeze({ P0: 'P0（高）', P1: 'P1（中）', P2: 'P2（低）' });

export interface WorkbookDataFragment {
  id: string;
  value: string;
}

export interface CaseDefinition extends Record<string, unknown> {
  id: string;
  title?: unknown;
  kind?: string;
  module?: string;
  priority?: string;
  steps?: unknown;
  expected?: unknown;
  assertions?: Record<string, unknown> | null;
  covers?: unknown;
  report_track?: unknown;
  extensions?: Record<string, unknown> | null;
}

export interface CaseObservation extends Record<string, unknown> {
  run_id?: string | null;
  definition?: CaseDefinition | null;
  result?: {
    actual?: unknown;
    reason?: unknown;
    detail?: Record<string, unknown> | null;
  } | null;
  recording_result?: unknown;
  evidence_directory?: string | null;
  environment?: string[];
  account?: unknown;
  note?: unknown;
}

export interface StructuredEvidence {
  case_id: string;
  design_version: unknown;
  execution: string;
  actions_total: number;
  actions_verified: number;
  assertions_total: number;
  assertions_passed: number;
  cold_replay: boolean;
  evidence_complete: boolean;
}

export interface LogicalCaseGroup {
  definition: CaseDefinition;
  definition_hash: string;
  resolved_module?: string;
  status: string;
  conclusion_status?: string;
  has_historical_failure?: boolean;
  structured_evidence?: StructuredEvidence | null;
  items: CaseObservation[];
  run_ids: string[];
  folder_path?: string[];
  business_path: string[];
  original_business_path: string[];
  gaps: string[];
}

export const DEVIATION_TYPES = Object.freeze([
  'requirement_mismatch',
  'constraint_conflict',
  'unimplemented_requirement',
  'undocumented_behavior',
] as const);
export type DeviationType = (typeof DEVIATION_TYPES)[number];

export interface RequirementDeviationRecord {
  flagged: true;
  type: DeviationType;
  req_id: string;
  requirement_expected: string;
  observed_actual: string;
  evidence_ref: string;
  source: 'runtime_observation' | 'source_reconcile';
  recorded_at: string;
}

const DEVIATION_TYPE_SET = new Set<string>(DEVIATION_TYPES);

export interface WorkbookRow {
  id: string;
  name: string;
  trace: string;
  description: string;
  preconditions: string;
  steps: string;
  expected: string;
  author: string;
  actual: string;
  conclusion: string;
  executor: unknown;
  environment: string;
  remarks: string;
  screenshots: string[];
  group: LogicalCaseGroup;
  structured_evidence: StructuredEvidence | null | undefined;
  step_mapping: Record<number, number>;
  deviation: RequirementDeviationRecord | null;
}

interface SnapshotLike extends Record<string, unknown> {
  project_id?: string;
  project?: { id?: string; name?: string } | null;
  cases?: Array<{ definition?: CaseDefinition | null }>;
  sources?: {
    report_business_paths?: Record<string, string[]> | null;
    report_track?: unknown;
  } | null;
}

type FindCaseFn = (caseId: string) => CaseDefinition | null | undefined;

const RAW_AUTOMATION_PATTERNS = [
  /\b(?:click|dblclick|fill|type|press|hover|select|check|uncheck|tap|focus|scroll)\s+@e\d+\b/i,
  /\b(?:page|frame|browserContext)\.(?:goto|click|dblclick|fill|locator|waitFor\w*|evaluate|getBy\w+|press|type|selectOption|check|uncheck)\s*\(/i,
  /\blocator\s*\(\s*['"`]/i,
  /\bdocument\.(?:querySelector|querySelectorAll|getElementById)\s*\(/i,
  /(?:^|\s)(?:css|xpath|testid|data-testid)\s*=\s*\S+/i,
  /(?:^|\s)XPath\s+\/\//,
  /\b(?:wait_ai_idle|ai_begin|reply_contains|reply_equals|reply_json|dom_discover)\b/i,
  /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)/i,
];

export function isRawAutomationStep(stepText: unknown): boolean {
  const clean = String(stepText ?? '').replace(NUMBERED, '$2').trim();
  if (!clean) return false;
  return RAW_AUTOMATION_PATTERNS.some((pattern) => pattern.test(clean));
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function splitLinesKeepEnds(value: string): string[] {
  if (!value) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\r' && value[i + 1] === '\n') {
      lines.push(value.slice(start, i + 2));
      i += 1;
      start = i + 1;
    } else if (ch === '\n' || ch === '\r') {
      lines.push(value.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < value.length) lines.push(value.slice(start));
  return lines;
}

export function displayLines(value: unknown, width: number): number {
  const lines = String(value ?? '').split(/\r?\n|\r/);
  if (lines.length && lines[lines.length - 1] === '' && String(value ?? '').endsWith('\n')) {
    lines.pop();
  }
  let total = 0;
  for (const line of lines) {
    total += Math.max(1, Math.ceil((line.length * 1.8) / width));
  }
  return total;
}

export function textFragments(value: string): string[] {
  const pieces: string[] = [];
  let pending = '';
  const lines = splitLinesKeepEnds(value);
  const source = lines.length ? lines : [value];
  for (const line of source) {
    for (let start = 0; start < line.length; start += 800) {
      const part = line.slice(start, start + 800);
      const combined = pending + part;
      if (pending && (combined.length > 1000 || displayLines(combined, 110) > 18)) {
        pieces.push(pending);
        pending = part;
      } else {
        pending = combined;
      }
    }
  }
  if (pending) pieces.push(pending);
  return pieces.length ? pieces : [''];
}

export function document(caseObj: CaseDefinition | null | undefined): Record<string, unknown> {
  const value = caseObj?.extensions?.test_case_document;
  return isRecord(value) ? value : {};
}

function validateModulePathSegments(segments: unknown[], caseId: string): void {
  for (const seg of segments) {
    const clean = String(seg ?? '').trim();
    if (!clean || clean === '未分组' || clean === PENDING_FUNCTION || PLACEHOLDER_QUALITY_RE.test(clean)) {
      throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 存在「未分组」或待确认的业务模块归属（${clean || '空'}）`);
    }
  }
}

function resolvePath(
  group: LogicalCaseGroup,
  project: { id?: string; name?: string } | null | undefined,
  displayPath: string[] | null = null,
): [string[], string[]] {
  const caseObj = group.definition;
  const caseId = caseObj.id || '未知用例';
  const declared = document(caseObj).business_path;
  if (Array.isArray(declared) && declared.length) {
    validateModulePathSegments(declared, caseId);
    return [declared.map(String), []];
  }
  const rootName = String(project?.name || '业务系统').trim();
  if (!rootName || rootName === '未分组') {
    throw new Error(`正式报告质量门禁拦截：项目名称无效（${caseId}）`);
  }
  const effectiveModule = String(group.resolved_module || caseObj.module || '').trim();
  const isRootFolderOnly = Array.isArray(displayPath)
    && displayPath.length === 2
    && displayPath[1] === '【项目根目录用例】';

  if (Array.isArray(displayPath) && displayPath.length > 0 && !isRootFolderOnly) {
    validateModulePathSegments(displayPath, caseId);
    return [[...displayPath], ['按本次导出时冻结的文件夹路径归类。']];
  }

  if (!effectiveModule || effectiveModule === '未分组' || PLACEHOLDER_QUALITY_RE.test(effectiveModule)) {
    throw new Error(`正式报告质量门禁拦截：禁止导出「未分组」或缺失业务模块的正式用例（${caseId}）`);
  }
  return [[rootName, effectiveModule], []];
}

function assignPaths(
  groups: LogicalCaseGroup[],
  project: { id?: string; name?: string } | null | undefined,
  displayPaths: Record<string, string[]> | null = null,
): void {
  for (const group of groups) {
    const cid = group.definition.id;
    const hasDisplay = displayPaths !== null && Object.hasOwn(displayPaths, cid);
    if (hasDisplay) {
      const declared = displayPaths[cid];
      if (!Array.isArray(declared) || !declared.length || !declared.every((p) => typeof p === 'string' && p)) {
        throw new Error('报告文件夹路径格式无效');
      }
      group.folder_path = [...declared];
    }
    const [bp, gaps] = resolvePath(group, project, hasDisplay ? (displayPaths[cid] ?? null) : null);
    group.business_path = bp;
    group.gaps = gaps;
    group.original_business_path = [...bp];
  }
  const roots = new Set(groups.map((g) => g.business_path[0]));
  if (roots.size > 1) {
    const projectRoot = String(project?.name || '业务系统').trim();
    for (const group of groups) {
      if (group.business_path[0] !== projectRoot) {
        group.business_path.unshift(projectRoot);
      }
    }
  }
  const parents = new Set<string>();
  for (const group of groups) {
    for (let depth = 1; depth < group.business_path.length; depth += 1) {
      parents.add(JSON.stringify(group.business_path.slice(0, depth)));
    }
  }
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    if (parents.has(pathKey)) {
      group.business_path = [...group.business_path, '基础功能项'];
    }
  }
}

function assignPrefixes(groups: LogicalCaseGroup[]): Map<string, string> {
  const requested = new Map<string, Set<string>>();
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    if (!requested.has(pathKey)) requested.set(pathKey, new Set());
    let prefix = document(group.definition).prefix || '';
    const lastPart = group.business_path[group.business_path.length - 1];
    if (lastPart === '基础功能项') prefix = '';
    if (typeof prefix === 'string' && /^[A-Z0-9]+$/.test(prefix)) {
      requested.get(pathKey)!.add(prefix);
    }
  }
  const counts = new Map<string, number>();
  for (const choices of requested.values()) {
    for (const prefix of choices) {
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  const prefixes = new Map<string, string>();
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    const choices = requested.get(pathKey)!;
    let prefix = choices.size === 1 ? ([...choices][0] ?? '') : '';
    if (!prefix || counts.get(prefix) !== 1) {
      prefix = 'FTM' + executionInputs.contentHash(group.business_path).slice(0, 8).toUpperCase();
    }
    prefixes.set(pathKey, prefix);
  }
  return prefixes;
}

export function _button_names(value: unknown): string {
  return String(value).replace(/点击(搜索|新增|提交)(?:按钮)?(?=$|[，。；、\s])/g, '点击【$1】');
}

function canSynthesizeDefaultApiBusinessProse(caseObj: CaseDefinition): boolean {
  if (caseObj?.kind !== 'api') return false;
  const doc = document(caseObj);
  if (Object.hasOwn(doc, 'steps') || Object.hasOwn(doc, 'expected')) return false;
  const title = String(caseObj.title || '').trim();
  if (!title || PLACEHOLDER_QUALITY_RE.test(title) || caseDocument.TECHNICAL_TITLE.test(title)) return false;
  const rawSteps = caseDocument.extractSteps(caseObj.steps);
  const isDefaultMissingSteps = rawSteps.length === 1 && rawSteps[0] === caseDocument.MISSING_STEPS;
  const rawExpected = String(caseObj.expected ?? '').trim().replace(/^1\.\s+/, '');
  const isDefaultMissingExpected = rawExpected === caseDocument.MISSING_EXPECTED;
  return isDefaultMissingSteps && isDefaultMissingExpected && isRecord(caseObj.assertions);
}

function synthesizeApiBusinessProse(caseObj: CaseDefinition): { steps: string[]; expected: string } {
  const title = String(caseObj.title).trim();
  const rules = (caseObj.assertions || {}) as Record<string, unknown>;
  const details: string[] = [];
  if (typeof rules.status === 'number') {
    details.push(`服务返回预期状态码 ${rules.status}`);
  }
  if (Array.isArray(rules.body_contains) && rules.body_contains.length > 0) {
    details.push(`响应数据包含关键业务内容（${rules.body_contains.join('、')}）`);
  }
  if (isRecord(rules.json_equals) && Object.keys(rules.json_equals).length > 0) {
    const pairs = Object.entries(rules.json_equals).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    details.push(`核心业务字段满足契约（${pairs.join('，')}）`);
  }
  const expectedLine = details.length > 0
    ? `${details.join('，')}。`
    : `「${title}」业务响应结果准确无误。`;
  return {
    steps: [`执行「${title}」业务请求并核对服务返回数据。`],
    expected: expectedLine,
  };
}

function extractValidatedStepsAndExpected(caseObj: CaseDefinition): { steps: string[]; expected: string } {
  const caseId = caseObj?.id || '未知用例';
  if (canSynthesizeDefaultApiBusinessProse(caseObj)) {
    return synthesizeApiBusinessProse(caseObj);
  }
  const doc = document(caseObj);
  const rawDocSteps = Object.hasOwn(doc, 'steps') ? caseDocument.extractSteps(doc.steps) : null;
  const rawCaseSteps = caseDocument.extractSteps(caseObj?.steps);
  const candidateSteps = (rawDocSteps !== null ? rawDocSteps : rawCaseSteps) as string[];

  if (!candidateSteps.length) {
    throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 缺少正式业务测试步骤`);
  }
  for (const step of candidateSteps) {
    const clean = String(step ?? '').trim();
    if (!clean || clean === caseDocument.MISSING_STEPS || PLACEHOLDER_QUALITY_RE.test(clean)) {
      throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 的测试步骤包含「待确认/TBD/TODO」或未定稿内容`);
    }
    if (isRawAutomationStep(clean)) {
      throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 的测试步骤包含原始浏览器自动化或协议指令（${clean}）`);
    }
  }

  let candidateExpected = Object.hasOwn(doc, 'expected') ? caseDocument.proseText(doc.expected) : null;
  if (candidateExpected === null) {
    candidateExpected = caseDocument.functionalExpected(caseObj);
  }
  const cleanExpected = String(candidateExpected ?? '').trim();
  if (!cleanExpected || cleanExpected.includes(caseDocument.MISSING_EXPECTED) || PLACEHOLDER_QUALITY_RE.test(cleanExpected)) {
    throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 缺失预期结果或包含「待确认/TBD/TODO」占位符`);
  }

  return { steps: candidateSteps, expected: cleanExpected };
}

function numberSteps(original: string[], caseId: string): [string[], Record<number, number>] {
  const steps: string[] = [];
  const mapping: Record<number, number> = {};
  const leading: string[] = [];
  for (let idx = 0; idx < original.length; idx += 1) {
    const old = idx + 1;
    let source = String(original[idx]).replace(NUMBERED, '$2').trim();
    if (isRawAutomationStep(source)) {
      throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 的步骤包含裸自动化指令（${source}）`);
    }
    if (/^等待\s*\d+(?:\.\d+)?\s*(?:毫秒|秒|分钟|ms|s)\s*$/.test(source)) {
      if (steps.length) {
        steps[steps.length - 1] += `（${source}）`;
      } else {
        leading.push(source);
      }
      mapping[old] = Math.max(1, steps.length);
      continue;
    }
    if (source.startsWith('等待出现') || source.startsWith('等待消失')) {
      source = `检查${source.slice(2)}`;
    }
    source = [...leading, source].join('，');
    leading.length = 0;
    steps.push(_button_names(source));
    mapping[old] = steps.length;
  }
  if (!steps.length) {
    throw new Error(`正式报告质量门禁拦截：用例 ${caseId} 仅包含被动等待，缺少可执行业务动作描述`);
  }
  return [steps, mapping];
}

function splitExpectedParts(value: string): Array<[number | null, string]> {
  const lines = String(value).split(/\r?\n/);
  if (!lines.some((line) => NUMBERED.test(line))) return [[null, value]];
  const parts: Array<[number | null, string]> = [];
  for (const line of lines) {
    const match = NUMBERED.exec(line);
    if (match) {
      parts.push([Number.parseInt(match[1] ?? '0', 10), match[2] ?? '']);
    } else if (parts.length) {
      const last = parts[parts.length - 1]!;
      parts[parts.length - 1] = [last[0], `${last[1]}\n${line}`];
    } else {
      parts.push([null, line]);
    }
  }
  return parts;
}

function mapExpected(declaredExpected: string, mapping: Record<number, number>, last: number): Record<number, string> {
  const parts = splitExpectedParts(declaredExpected);
  const expected = new Map<number, string[]>();
  for (const [old, originalValue] of parts) {
    const target = old !== null && Object.hasOwn(mapping, old) ? (mapping[old] ?? last) : last;
    if (!expected.has(target)) expected.set(target, []);
    expected.get(target)!.push(originalValue);
  }
  const out: Record<number, string> = {};
  for (const num of [...expected.keys()].sort((a, b) => a - b)) {
    out[num] = expected.get(num)!.join('；');
  }
  return out;
}

function formatNumbered(
  values: Record<number, string>,
  identity: string,
  field: string,
  data: WorkbookDataFragment[],
): string {
  const lines: string[] = [];
  for (const [number, originalValue] of Object.entries(values)) {
    let value = originalValue;
    if (value.includes('\n') || value.includes('\r') || value.length > 4000) {
      const reference = `${identity}/${field}/${number}`;
      data.push({ id: reference, value });
      const firstLine = value.split(/\r?\n|\r/)[0] ?? '';
      value = `${firstLine.slice(0, 160)}（完整原文见「测试数据」：${reference}）`;
    }
    lines.push(`${number}. ${value}`);
  }
  return lines.join('\n');
}

function buildProcedure(
  caseObj: CaseDefinition,
  identity: string,
  gaps: string[],
  data: WorkbookDataFragment[],
  findCase: FindCaseFn,
): [string, string, Record<number, number>] {
  const caseId = caseObj?.id || identity;
  const steps: string[] = [];
  const setupExpected: Record<number, string> = {};
  for (const stage of caseDocument.setupSteps(caseObj, findCase) as Array<{ steps: string[]; expected?: string }>) {
    if (!stage.steps.length) continue;
    const validStageSteps = stage.steps.filter((s) => s !== caseDocument.MISSING_STEPS && !PLACEHOLDER_QUALITY_RE.test(s));
    if (!validStageSteps.length) continue;
    steps.push(...numberSteps(validStageSteps, caseId)[0]);
    if (stage.expected && !PLACEHOLDER_QUALITY_RE.test(stage.expected)) {
      const value = splitExpectedParts(stage.expected).map(([, part]) => part.trim()).filter(Boolean).join('；');
      if (value) setupExpected[steps.length] = value;
    }
  }
  const offset = steps.length;
  const validated = extractValidatedStepsAndExpected(caseObj);
  const [ownSteps, ownMapping] = numberSteps(validated.steps, caseId);
  steps.push(...ownSteps);
  const mapping: Record<number, number> = Object.fromEntries(
    Object.entries(ownMapping).map(([old, num]) => [Number(old), num + offset]),
  );
  const ownExpected = mapExpected(validated.expected, mapping, steps.length);
  const expected: Record<number, string> = {};
  for (const num of [...new Set([...Object.keys(setupExpected), ...Object.keys(ownExpected)].map(Number))].sort((a, b) => a - b)) {
    expected[num] = [setupExpected[num], ownExpected[num]].filter(Boolean).join('；');
  }
  const numberedSteps: Record<number, string> = {};
  for (let idx = 0; idx < steps.length; idx += 1) {
    numberedSteps[idx + 1] = steps[idx]!;
  }
  let stepText = formatNumbered(numberedSteps, identity, '步骤', data);
  let expectedText = formatNumbered(expected, identity, '预期', data);
  if (displayLines(stepText, 52) > 20 || displayLines(expectedText, 52) > 20) {
    data.push({ id: `${identity}/完整步骤`, value: stepText }, { id: `${identity}/完整预期`, value: expectedText });
    gaps.push('完整操作链超过主表可读行高，原编号与对应关系保留在「测试数据」，没有删减步骤或预期。');
    stepText = `1. 按「测试数据」${identity}/完整步骤 执行本用例的完整操作链。`;
    expectedText = `1. 按「测试数据」${identity}/完整预期 核对对应步骤的原始判据。`;
  }
  return [stepText, expectedText, mapping];
}

export function extractRequirementDeviation(group: LogicalCaseGroup): RequirementDeviationRecord | null {
  const candidates: unknown[] = [];
  for (const item of group.items) {
    candidates.push(item.requirement_deviation);
    candidates.push(item.definition?.extensions?.requirement_deviation);
  }
  candidates.push(group.definition.extensions?.requirement_deviation);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const raw = candidates[i];
    if (!isRecord(raw) || raw.flagged !== true) continue;
    const rawType = String(raw.type ?? 'requirement_mismatch').trim();
    const type: DeviationType = DEVIATION_TYPE_SET.has(rawType)
      ? (rawType as DeviationType)
      : 'requirement_mismatch';
    const source = raw.source === 'source_reconcile' ? 'source_reconcile' : 'runtime_observation';
    const fallbackRunId = group.run_ids.length > 0 ? (group.run_ids[group.run_ids.length - 1] ?? '') : '';
    return {
      flagged: true,
      type,
      req_id: String(raw.req_id ?? '').trim(),
      requirement_expected: String(raw.requirement_expected ?? '').trim(),
      observed_actual: String(raw.observed_actual ?? '').trim(),
      evidence_ref: String(raw.evidence_ref ?? fallbackRunId).trim(),
      source,
      recorded_at: String(raw.recorded_at ?? '').trim(),
    };
  }
  return null;
}

function buildActual(group: LogicalCaseGroup, deviation: RequirementDeviationRecord | null = null): string {
  const results: string[] = [];
  const observations: string[] = [];
  const replayed = group.items.some((item) => Boolean(item.result && item.run_id));
  for (const item of group.items) {
    const res = item.result || {};
    const observed = item.recording_result;
    if (observed) {
      const prefix = replayed ? '录制观察（与回放结果分开保留）：' : '录制观察（尚未回放）：';
      observations.push(prefix + text(observed));
    }
    if (item.result) {
      const detail = res.detail || {};
      let value: unknown = res.actual;
      if (value === null || value === undefined || value === '') {
        value = detail.assertions || res.reason || '详见执行明细';
      }
      const conclusionKey = String(taskReportData.observationConclusionStatus(item as unknown as Parameters<typeof taskReportData.observationConclusionStatus>[0]));
      results.push(`${item.run_id || ''}：${CONCLUSION_LABELS[conclusionKey] || '未验证'}；${text(value)}`);
    }
  }
  const baseLines = [...results, ...observations].filter(Boolean);
  const baseText = baseLines.join('\n');
  if (!deviation) return baseText;
  const prefix = `[需求偏差:${deviation.type}] `;
  const observedTrimmed = deviation.observed_actual;
  const bodyLines = observedTrimmed && !baseText.includes(observedTrimmed)
    ? [observedTrimmed, ...baseLines]
    : baseLines;
  const seen = new Set<string>();
  const dedupedLines: string[] = [];
  for (const chunk of bodyLines) {
    for (const line of chunk.split(/\r?\n/)) {
      const normalized = line.trim();
      if (!normalized) {
        if (dedupedLines.length > 0 && dedupedLines[dedupedLines.length - 1] !== '') dedupedLines.push('');
        continue;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        dedupedLines.push(line);
      }
    }
  }
  return `${prefix}${dedupedLines.join('\n')}`;
}

function screenshotReference(value: unknown, item: CaseObservation): string {
  let source = text(value);
  if (!source.includes('://')) {
    try {
      if (dataRefs.isAbsolute(source)) {
        source = dataRefs.store(source);
      } else if (item.evidence_directory) {
        source = dataRefs.store(join(dataRefs.resolve(item.evidence_directory), source));
      }
    } catch {
      if (!dataRefs.isAbsolute(source) && item.evidence_directory) {
        source = join(String(item.evidence_directory), source);
      }
      source += '（原始路径，当前数据目录无法解析）';
    }
  }
  return `运行 ${item.run_id || '未记录'}；截图来源：${source}（来源证据未随 Excel 嵌入，请在对应运行中读取）`;
}

function buildScreenshots(group: LogicalCaseGroup): string[] {
  const retainedRaw = group.definition.extensions?.verification_screenshots;
  const retained = Array.isArray(retainedRaw) ? retainedRaw : [];
  const found: string[] = [];
  for (const proof of retained) {
    if (isRecord(proof) && proof.reference && proof.target) {
      found.push(`录制验证截图：${String(proof.reference)}（${String(proof.target)}）`);
    }
  }
  for (const item of group.items) {
    const res = item.result || {};
    const detail = res.detail || {};
    const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
    for (const record of [res, detail, ...attempts]) {
      if (!isRecord(record)) continue;
      const value = record.screenshot || record.screenshots;
      if (value) {
        const list = Array.isArray(value) ? value : [value];
        for (const source of list) found.push(screenshotReference(source, item));
      }
    }
  }
  return [...new Set(found)];
}

function cleanPreconditions(caseObj: CaseDefinition): string {
  const raw = caseDocument.functionalPreconditions(caseObj);
  if (!raw || PLACEHOLDER_QUALITY_RE.test(raw)) {
    return '被测系统与目标业务环境已就绪，具备访问权限。';
  }
  return raw;
}

function formatEpBvaTag(caseObj: CaseDefinition): string {
  const ext = caseObj.extensions || {};
  const parts: string[] = [];
  const scenarioType = String(caseObj.scenario_type ?? ext.scenario_type ?? '').trim();
  if (scenarioType) parts.push(scenarioType);
  const method = String(caseObj.method_tag ?? ext.method ?? '').trim();
  if (method && !parts.includes(method)) parts.push(method);
  const eqIds = caseObj.equivalence_ids ?? ext.equivalence_ids;
  if (Array.isArray(eqIds) && eqIds.length > 0) parts.push(`EP:${eqIds.length}`);
  const bvaIds = caseObj.boundary_ids ?? ext.boundary_ids;
  if (Array.isArray(bvaIds) && bvaIds.length > 0) parts.push(`BVA:${bvaIds.length}`);
  return parts.length > 0 ? `[EP/BVA:${parts.join('/')}]` : '';
}

function cleanDescription(caseObj: CaseDefinition): string {
  const raw = caseDocument.functionalDescription(caseObj);
  let base: string;
  if (!raw || PLACEHOLDER_QUALITY_RE.test(raw)) {
    const fallback = String(caseObj?.title || caseObj?.id || '').trim();
    if (!fallback || PLACEHOLDER_QUALITY_RE.test(fallback)) {
      throw new Error(`正式报告质量门禁拦截：用例 ${caseObj?.id || '未知'} 缺少有效的业务测试说明/标题`);
    }
    base = fallback;
  } else {
    base = raw;
  }
  const tag = formatEpBvaTag(caseObj);
  return tag && !base.includes('[EP/BVA:') ? `${tag} ${base}` : base;
}

function resolveVerifiedConclusion(group: LogicalCaseGroup, deviation: RequirementDeviationRecord | null = null): string {
  const statusKey = group.conclusion_status || group.status || 'NotRun';
  if (deviation) {
    return CONCLUSION_LABELS.Fail!;
  }
  const ev = group.structured_evidence;
  if (statusKey === 'Pass') {
    const hasProof = Boolean(
      ev
      && ev.execution === 'passed'
      && ev.assertions_total > 0
      && ev.assertions_passed === ev.assertions_total,
    );
    if (!hasProof) {
      return ev?.execution === 'not_run' ? CONCLUSION_LABELS.NotRun! : CONCLUSION_LABELS.Unverified!;
    }
    return CONCLUSION_LABELS.Pass!;
  }
  return CONCLUSION_LABELS[statusKey] || CONCLUSION_LABELS.NotRun!;
}

function collectRowEnvironment(group: LogicalCaseGroup): string {
  const envSeen = new Set<string>();
  const environment: string[] = [];
  for (const item of group.items) {
    for (const value of item.environment || []) {
      if (!envSeen.has(value)) {
        envSeen.add(value);
        environment.push(value);
      }
    }
  }
  for (const item of group.items) {
    const accountLabel = taskReportData.accountDisplay(item.account);
    const labelText = accountLabel ? `账号：${accountLabel}` : '';
    if (labelText && !envSeen.has(labelText)) {
      envSeen.add(labelText);
      environment.push(labelText);
    }
  }
  return environment.join('\n');
}

function buildRow(
  group: LogicalCaseGroup,
  identity: string,
  data: WorkbookDataFragment[],
  snapshot: SnapshotLike | null = null,
  findCase: FindCaseFn = () => null,
): WorkbookRow {
  const caseObj = group.definition;
  const gaps = group.gaps;
  const metadata = document(caseObj);
  const [steps, expected, mapping] = buildProcedure(caseObj, identity, gaps, data, findCase);
  const author = String(metadata.author || '').trim() || 'autoSkill';
  const preconditions = cleanPreconditions(caseObj);
  const description = cleanDescription(caseObj);
  const deviation = extractRequirementDeviation(group);
  const verdict = resolveVerifiedConclusion(group, deviation);

  const remarks = metadata.remarks ? [text(metadata.remarks)] : [];
  if (deviation) {
    remarks.push(`需求偏差：是（${deviation.req_id || '未标注需求ID'}；${deviation.type}）`);
    if (deviation.evidence_ref) {
      remarks.push(`观测证据：${deviation.evidence_ref}`);
    }
  }
  const priority = String(caseObj.priority || metadata.priority || '').trim();
  if (priority) remarks.push(`优先级：${PRIORITY_LABELS[priority] ?? priority}`);
  if (metadata.needs_reverify) remarks.push(`需重验：${String(metadata.reverify_reason || '规则或文案已更新')}`);
  if (group.has_historical_failure && verdict === '通过') remarks.push('曾失败，后续通过');
  remarks.push(`原始标识：${caseObj.id}；冻结定义：${group.definition_hash}`, ...gaps);
  for (const item of group.items) {
    if (item.note) remarks.push(String(item.note));
  }
  remarks.push('本表每个冻结定义一行；全部轮次、重试和证据引用见「执行明细」与「执行证据」。');
  if (group.items.length > 1) {
    remarks.push(
      '各轮结论：'
      + group.items.map((item) => CONCLUSION_LABELS[String(taskReportData.observationConclusionStatus(item as unknown as Parameters<typeof taskReportData.observationConclusionStatus>[0]))] ?? '未验证').join(' → '),
    );
  }
  const path = group.business_path;
  const coversList = [...new Set(group.items.flatMap((item) => {
    const raw = item.definition?.covers ?? item.definition?.extensions?.covers;
    return Array.isArray(raw) ? raw.map((s) => String(s || '').trim()).filter(Boolean) : [];
  }))];
  const baseTrace = path[path.length - 1] ?? '';
  if (coversList.length > 1) {
    const impactSuffix = verdict === '失败' ? '；当前失败影响上述全部关联场景验收' : '';
    remarks.push(`覆盖场景(${coversList.length})：${coversList.join(', ')}${impactSuffix}`);
  }
  const rawTrack = group.items
    .map((item) => item.definition?.report_track ?? item.definition?.extensions?.report_track)
    .find(Boolean) ?? snapshot?.sources?.report_track ?? null;
  if (rawTrack) {
    const trackLabel = isRecord(rawTrack)
      ? String(rawTrack.label || rawTrack.track || '').trim()
      : String(rawTrack).trim();
    if (trackLabel) remarks.push(`报表断言轨道：${trackLabel}`);
  }
  return {
    id: identity,
    name: path.map((part) => part.replace(CHAPTER, '').trim()).join('-'),
    trace: baseTrace,
    description,
    preconditions,
    steps,
    expected,
    author,
    actual: buildActual(group, deviation),
    conclusion: verdict,
    executor: metadata.executor || '',
    environment: collectRowEnvironment(group),
    remarks: [...new Set(remarks)].join('\n'),
    screenshots: buildScreenshots(group),
    group,
    structured_evidence: group.structured_evidence,
    step_mapping: mapping,
    deviation,
  };
}

function setupCaseLookup(snapshot: SnapshotLike): FindCaseFn {
  const known = new Map<string, CaseDefinition | null | undefined>(
    (snapshot.cases ?? [])
      .filter((item): item is { definition: CaseDefinition } => Boolean(item.definition?.id))
      .map((item) => [item.definition.id, item.definition]),
  );
  const projectId = snapshot.project_id || snapshot.project?.id || '';
  return (caseId: string) => {
    if (known.has(caseId)) return known.get(caseId);
    let found: CaseDefinition | null = null;
    if (projectId) {
      try {
        found = projects.getCase(projectId, caseId) as CaseDefinition | null;
      } catch {
        found = null;
      }
    }
    known.set(caseId, found);
    return found;
  };
}

export function rows(snapshot: SnapshotLike): [WorkbookRow[], WorkbookDataFragment[]] {
  const groups = taskReportData.logicalCases(snapshot as unknown as Parameters<typeof taskReportData.logicalCases>[0]) as unknown as LogicalCaseGroup[];
  assignPaths(groups, snapshot.project, snapshot.sources?.report_business_paths ?? null);
  const prefixes = assignPrefixes(groups);
  const sequences = new Map<string, number>();
  const data: WorkbookDataFragment[] = [];
  const result: WorkbookRow[] = [];
  const findCase = setupCaseLookup(snapshot);
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    const seq = (sequences.get(pathKey) ?? 0) + 1;
    sequences.set(pathKey, seq);
    const identity = `FT-${prefixes.get(pathKey)}-${String(seq).padStart(3, '0')}`;
    result.push(buildRow(group, identity, data, snapshot, findCase));
  }
  return [result, data];
}

