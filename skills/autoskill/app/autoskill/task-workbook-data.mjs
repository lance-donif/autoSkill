// Map frozen test definitions to the supplied fourteen-column document without inventing facts.
import { join } from 'node:path';
import * as caseDocument from './case-document.mjs';
import * as dataRefs from './data-refs.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isRecord } from './files.mjs';
import * as projects from './projects.mjs';
import * as taskReportData from './task-report-data.mjs';

export const STATUS = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });
export const NUMBERED = /^(\d+)\.\s+(.+)$/;
export const CHAPTER = /^\s*(?:第[一二三四五六七八九十百\d]+[章节]\s*|\d+(?:\.\d+)*(?:[、.)）]\s*|\s+))/;
export const PENDING_FUNCTION = '【待确认：功能项】';
export const PENDING_FACT = /【待(?:确认|补充)[^】]*】/g;
export const PRIORITY_LABELS = Object.freeze({ P0: 'P0（高）', P1: 'P1（中）', P2: 'P2（低）' });

export function text(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function splitLinesKeepEnds(value) {
  if (!value) return [];
  const lines = [];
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

export function displayLines(value, width) {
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

export function textFragments(value) {
  const pieces = [];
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

export function document(caseObj) {
  const value = caseObj?.extensions?.test_case_document;
  return isRecord(value) ? value : {};
}

function resolvePath(caseObj, project) {
  const declared = document(caseObj).business_path;
  if (Array.isArray(declared) && declared.length && declared.every((part) => typeof part === 'string' && part.trim())) {
    return [[...declared], []];
  }
  const root = project?.name || '【待确认：业务系统】';
  const moduleName = caseObj.module;
  if (moduleName && moduleName !== '未分组') {
    return [[root, moduleName], ['仅已保存的项目/模块归属；更细业务层级未提供，不补造层级。']];
  }
  return [[root, PENDING_FUNCTION], ['【待确认：真实业务功能归属】；占位分组不代表已确认需求。']];
}

function assignPaths(groups, project, displayPaths = null) {
  for (const group of groups) {
    const [bp, gaps] = resolvePath(group.definition, project);
    group.business_path = bp;
    group.gaps = gaps;
    group.original_business_path = [...bp];
    const cid = group.definition.id;
    if (displayPaths !== null && Object.hasOwn(displayPaths, cid)) {
      const declared = displayPaths[cid];
      if (!Array.isArray(declared) || !declared.length || !declared.every((p) => typeof p === 'string' && p)) {
        throw new Error('报告文件夹路径格式无效');
      }
      group.folder_path = [...declared];
      if (!document(group.definition).business_path) {
        group.business_path = [...declared];
        group.gaps = ['按本次导出时冻结的文件夹完整路径分类；功能设计、原始业务归属及定义哈希见编号映射。'];
      } else {
        group.gaps.push('业务层级使用原功能设计；文件夹完整组织路径另见编号映射，不将组织标签冒认为业务功能。');
      }
    }
  }
  const roots = new Set(groups.map((g) => g.business_path[0]));
  if (roots.size > 1) {
    const projectRoot = project?.name || '【待确认：业务系统】';
    for (const group of groups) {
      if (group.business_path[0] !== projectRoot) {
        group.business_path.unshift(projectRoot);
        group.gaps.push('项目包含多个已声明业务根，统一置于本项目归属下，原始完整路径见编号映射。');
      }
    }
  }
  const parents = new Set();
  for (const group of groups) {
    for (let depth = 1; depth < group.business_path.length; depth += 1) {
      parents.add(JSON.stringify(group.business_path.slice(0, depth)));
    }
  }
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    if (parents.has(pathKey)) {
      if (displayPaths !== null && Object.hasOwn(displayPaths, group.definition.id)) {
        group.business_path = [...group.business_path, '【本级用例】'];
        group.gaps.push('本级用例是直接归属此文件夹的用例，不属于子文件夹；仅为导出分组标签。');
      } else {
        group.business_path = [...group.business_path, PENDING_FUNCTION];
        group.gaps.push('【待确认：此用例所属末级功能项】；已有父分组下包含其他功能，未推断本用例归属。');
      }
    }
  }
}

function assignPrefixes(groups) {
  const requested = new Map();
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    if (!requested.has(pathKey)) requested.set(pathKey, new Set());
    let prefix = document(group.definition).prefix || '';
    const lastPart = group.business_path[group.business_path.length - 1];
    if (lastPart === '【本级用例】' || lastPart === '【项目根目录用例】') prefix = '';
    if (typeof prefix === 'string' && /^[A-Z0-9]+$/.test(prefix)) {
      requested.get(pathKey).add(prefix);
    }
  }
  const counts = new Map();
  for (const choices of requested.values()) {
    for (const prefix of choices) {
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  const prefixes = new Map();
  for (const group of groups) {
    const pathKey = JSON.stringify(group.business_path);
    const choices = requested.get(pathKey);
    let prefix = choices.size === 1 ? [...choices][0] : '';
    if (!prefix || counts.get(prefix) !== 1) {
      prefix = 'WQR' + executionInputs.contentHash(group.business_path).slice(0, 12).toUpperCase();
      group.gaps.push('【待确认：功能项拼音缩写】；WQR 编号仅为本报告临时显示标识，原用例标识未修改。');
    }
    prefixes.set(pathKey, prefix);
  }
  return prefixes;
}

export function _button_names(value) {
  return String(value).replace(/点击(搜索|新增|提交)(?:按钮)?(?=$|[，。；、\s])/g, '点击【$1】');
}

function numberSteps(original) {
  const steps = [];
  const mapping = {};
  const leading = [];
  original.forEach((originalStep, idx) => {
    const old = idx + 1;
    let source = originalStep.replace(NUMBERED, '$2');
    if (/^等待\s*\d+(?:\.\d+)?\s*(?:毫秒|秒|分钟|ms|s)\s*$/.test(source)) {
      if (steps.length) {
        steps[steps.length - 1] += `（${source}）`;
      } else {
        leading.push(source);
      }
      mapping[old] = Math.max(1, steps.length);
      return;
    }
    if (source.startsWith('等待出现') || source.startsWith('等待消失')) {
      source = `检查${source.slice(2)}`;
    }
    source = [...leading, source].join('，');
    leading.length = 0;
    steps.push(_button_names(source));
    mapping[old] = steps.length;
  });
  if (!steps.length) {
    steps.push(`检查等待条件【待确认：业务检查动作】；原始时序：${leading.join('，')}`);
  }
  return [steps, mapping];
}

function splitExpectedParts(value) {
  const lines = String(value).split(/\r?\n/);
  if (!lines.some((line) => NUMBERED.test(line))) return [[null, value]];
  const parts = [];
  for (const line of lines) {
    const match = NUMBERED.exec(line);
    if (match) {
      parts.push([Number.parseInt(match[1], 10), match[2]]);
    } else if (parts.length) {
      const last = parts[parts.length - 1];
      parts[parts.length - 1] = [last[0], `${last[1]}\n${line}`];
    } else {
      parts.push([null, line]);
    }
  }
  return parts;
}

function mapExpected(caseObj, mapping, last, gaps) {
  const declared = caseDocument.functionalExpected(caseObj);
  const parts = declared !== null ? splitExpectedParts(declared) : [[null, caseDocument.MISSING_EXPECTED]];
  const expected = new Map();
  for (const [old, originalValue] of parts) {
    let value = originalValue;
    const target = old !== null && Object.hasOwn(mapping, old) ? mapping[old] : last;
    if (old !== null && !Object.hasOwn(mapping, old)) {
      value = `【待确认：原预期编号 ${old} 与步骤的对应关系】${value}`;
    }
    if (!expected.has(target)) expected.set(target, []);
    expected.get(target).push(value);
  }
  let hasPending = false;
  for (const values of expected.values()) {
    if (values.some((v) => v.includes('【待确认'))) {
      hasPending = true;
      break;
    }
  }
  if (hasPending) gaps.push('预期存在待确认项；结构校验不代表验收判据或业务覆盖已确认。');
  const out = {};
  for (const num of [...expected.keys()].sort((a, b) => a - b)) {
    out[num] = expected.get(num).join('；');
  }
  return out;
}

function formatNumbered(values, identity, field, data) {
  const lines = [];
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

function buildProcedure(caseObj, identity, gaps, data, findCase) {
  // Setup stages (shared navigation paths) come first so every row reads as one complete, continuously numbered flow.
  const steps = [];
  const setupExpected = {};
  for (const stage of caseDocument.setupSteps(caseObj, findCase)) {
    if (!stage.steps.length) continue;
    steps.push(...numberSteps(stage.steps)[0]);
    if (stage.expected) {
      const value = splitExpectedParts(stage.expected).map(([, part]) => part.trim()).filter(Boolean).join('；');
      if (value) setupExpected[steps.length] = value;
    }
  }
  const offset = steps.length;
  const [ownSteps, ownMapping] = numberSteps(caseDocument.functionalSteps(caseObj));
  steps.push(...ownSteps);
  const mapping = Object.fromEntries(Object.entries(ownMapping).map(([old, num]) => [old, num + offset]));
  const ownExpected = mapExpected(caseObj, mapping, steps.length, gaps);
  const expected = {};
  for (const num of [...new Set([...Object.keys(setupExpected), ...Object.keys(ownExpected)].map(Number))].sort((a, b) => a - b)) {
    expected[num] = [setupExpected[num], ownExpected[num]].filter(Boolean).join('；');
  }
  const numberedSteps = {};
  steps.forEach((s, idx) => { numberedSteps[idx + 1] = s; });
  let stepText = formatNumbered(numberedSteps, identity, '步骤', data);
  let expectedText = formatNumbered(expected, identity, '预期', data);
  const matches = `${stepText}\n${expectedText}`.match(PENDING_FACT);
  if (matches) gaps.push(...matches);
  if (displayLines(stepText, 52) > 20 || displayLines(expectedText, 52) > 20) {
    data.push({ id: `${identity}/完整步骤`, value: stepText }, { id: `${identity}/完整预期`, value: expectedText });
    gaps.push('完整操作链超过主表可读行高，原编号与对应关系保留在「测试数据」，没有删减步骤或预期。');
    stepText = `1. 按「测试数据」${identity}/完整步骤 执行本用例的完整操作链。`;
    expectedText = `1. 按「测试数据」${identity}/完整预期 核对对应步骤的原始判据。`;
  }
  return [stepText, expectedText, mapping];
}

function buildActual(group) {
  const results = [];
  const observations = [];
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
      let value = res.actual;
      if (value === null || value === undefined || value === '') {
        value = detail.assertions || res.reason || '详见执行明细';
      }
      const verdict = taskReportData.observationVerdict(item);
      results.push(`${item.run_id || ''}：${STATUS[verdict]}；${text(value)}`);
    }
  }
  return [...results, ...observations].join('\n');
}

function screenshotReference(value, item) {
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

function buildScreenshots(group) {
  const retained = group.definition.extensions?.verification_screenshots || [];
  const found = [];
  for (const proof of retained) {
    if (isRecord(proof) && proof.reference && proof.target) {
      found.push(`录制验证截图：${proof.reference}（${proof.target}）`);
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

function buildRow(group, identity, data, snapshot = null, findCase = () => null) {
  const caseObj = group.definition;
  const gaps = group.gaps;
  const metadata = document(caseObj);
  const [steps, expected, mapping] = buildProcedure(caseObj, identity, gaps, data, findCase);
  const author = metadata.author || '【待确认：用例编制人】';
  if (!metadata.author) gaps.push(author);
  const preconditions = caseDocument.functionalPreconditions(caseObj);
  const description = caseDocument.functionalDescription(caseObj);
  const matches = `${preconditions}\n${description}`.match(PENDING_FACT);
  if (matches) gaps.push(...matches);
  if (!caseObj.preconditions) gaps.push(preconditions);
  const verdict = STATUS[group.status];
  const remarks = metadata.remarks ? [text(metadata.remarks)] : [];
  const priority = String(caseObj.priority || metadata.priority || '').trim();
  if (priority) remarks.push(`优先级：${PRIORITY_LABELS[priority] ?? priority}`);
  if (metadata.needs_reverify) remarks.push(`需重验：${String(metadata.reverify_reason || '规则或文案已更新')}`);
  if (group.has_historical_failure && (group.final_status === 'Pass' || group.status === 'Pass')) remarks.push('曾失败，后续通过');
  remarks.push(`原始标识：${caseObj.id}；冻结定义：${group.definition_hash}`, ...gaps);
  for (const item of group.items) {
    if (item.note) remarks.push(String(item.note));
  }
  remarks.push('本表每个冻结定义一行；全部轮次、重试和证据引用见「执行明细」。');
  if (group.items.length > 1) {
    remarks.push('各轮结论：' + group.items.map((item) => STATUS[taskReportData.observationVerdict(item)]).join(' → '));
  }
  const path = group.business_path;
  const envSeen = new Set();
  const environment = [];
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
  const coversList = [...new Set(group.items.flatMap((item) => {
    const raw = item.definition?.covers ?? item.definition?.extensions?.covers;
    return Array.isArray(raw) ? raw.map((s) => String(s || '').trim()).filter(Boolean) : [];
  }))];
  const baseTrace = path[path.length - 1];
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
    actual: buildActual(group),
    conclusion: verdict,
    executor: metadata.executor || '',
    environment: environment.join('\n'),
    remarks: [...new Set(remarks)].join('\n'),
    screenshots: buildScreenshots(group),
    group,
    step_mapping: mapping,
  };
}

// Resolve setup stage case ids: delivered definitions first, then the project's case library.
function setupCaseLookup(snapshot) {
  const known = new Map((snapshot.cases ?? []).map((item) => [item.definition?.id, item.definition]));
  const projectId = snapshot.project_id || snapshot.project?.id || '';
  return (caseId) => {
    if (known.has(caseId)) return known.get(caseId);
    let found = null;
    if (projectId) {
      try {
        found = projects.getCase(projectId, caseId);
      } catch {
        found = null; // Unknown project: fall back to the stage's own recorded actions.
      }
    }
    known.set(caseId, found);
    return found;
  };
}

export function rows(snapshot) {
  const groups = taskReportData.logicalCases(snapshot);
  assignPaths(groups, snapshot.project, snapshot.sources?.report_business_paths ?? null);
  const prefixes = assignPrefixes(groups);
  const sequences = new Map();
  const data = [];
  const result = [];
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

export const display_lines = displayLines;
export const text_fragments = textFragments;
