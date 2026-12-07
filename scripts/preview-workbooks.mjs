// Create portable Pages reports from frozen sample inputs, without running any cases.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as reporting from '../skills/autoskill/app/autoskill/reporting.mjs';
import * as taskWorkbook from '../skills/autoskill/app/autoskill/task-workbook.mjs';
import * as taskWorkbookData from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HISTORIC = 'reports/evidence/2026-11-13-dsh-live/runoob-jcyf-final/summary.json';

const SAMPLE_DESIGNS = {
  'ST-UI-001': ['打开库存查询页并查看库存查询入口。', '页面显示库存搜索框。'],
  'ST-API-001': ['查询示例商品的可售库存。', '查询成功，可售库存为 18。'],
  'ST-API-002': ['查询示例商品的安全库存阈值。', '查询成功，安全库存阈值为 20。'],
  'ST-API-003': ['使用准备好的仓库编号查询仓库详情。', '仓库详情查询成功。'],
  'ST-API-004': ['查看仓库列表。', '列表首项为「上海一仓」。'],
  'ST-API-005': ['查询库存服务的健康状态。', '库存服务正常响应健康检查。'],
  'ST-API-006': ['使用示例账号登录库存系统。', '登录成功，返回角色 viewer。'],
  'TC-UI-005': ['在未登录状态下打开登录页面。', '页面显示登录表单的提交按钮。'],
  'TC-API-006': ['在未登录状态下查询工单列表。', '系统拒绝访问，返回 UNAUTHENTICATED。'],
  'TC-API-007': ['在未登录状态下查询工单列表并检查提示。', '系统要求登录，返回 LOGIN_REQUIRED。'],
  'TC-API-008': ['使用准备好的工单编号查询工单详情。', '工单详情查询成功。'],
  'TC-API-009': ['查询公开的工单分类列表。', '列表首项为「售后」。'],
  'TC-API-010': ['查询工单服务的健康状态。', '工单服务正常响应健康检查。'],
};

const PREFIXES = {
  可售库存: 'KSKC', 库存管理: 'KCGL', 仓库管理: 'CKGL', 账户: 'ZH', 接口校验: 'JKJY',
  登录验证: 'DLYZ', 工单查询: 'GDCX', 库存查询: 'KCCX', 库存预警: 'KCYJ', 仓库: 'CK',
  服务: 'FW', 登录: 'DL', 工单: 'GD',
};

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function frozenObservations(data) {
  if (!Object.hasOwn(data, '/observations/runoob')) return { observed: {}, frozen: {} };
  const archive = JSON.parse(readFileSync(join(ROOT, 'scripts/fixtures/runoob-frozen-definitions.json'), 'utf8'));
  const summary = JSON.parse(readFileSync(join(ROOT, HISTORIC), 'utf8'));
  const listings = data['/observations/runoob'] || {};
  const records = [...(listings.previous_cases || []), ...(listings.cases || [])];
  const observed = {};
  for (const item of records) observed[`${item.run_id}\0${item.case_id}`] = item;
  const frozen = {};
  for (const [runId, source] of Object.entries(archive)) {
    for (const c of source.definitions) {
      const key = `${runId}\0${c.id}`;
      const record = observed[key];
      if (record.artifact_hashes.case_sha256 !== executionInputs.contentHash(c)) {
        throw new Error(`Frozen case hash mismatch for ${runId}/${c.id}`);
      }
      frozen[key] = {
        definition: c,
        workbook_sha256: source.workbook_sha256,
        case_sha256: record.artifact_hashes.case_sha256,
      };
    }
  }
  const histKey = `${summary.run_id}\0${summary.case_id}`;
  const historical = observed[histKey];
  const doc = {};
  for (const [k, v] of Object.entries(summary.test_case_document)) {
    if (k !== 'source') doc[k] = v;
  }
  const histCase = structuredClone(data[`/case-definitions/runoob/${summary.case_id}`].case);
  Object.assign(histCase, {
    module: doc.module,
    steps: String(doc.steps || '').split('\n'),
    expected: doc.expected,
    preconditions: doc.preconditions,
  });
  histCase.extensions.test_case_document = doc;
  frozen[histKey] = {
    definition: histCase,
    workbook_sha256: historical.artifact_hashes.workbook_sha256,
    case_sha256: summary.case_content_hash,
  };
  return { observed, frozen };
}

function caseDesign(data, project, cid, path, evidence, { frozenRun = null } = {}) {
  const original = data[`/case-definitions/${project}/${cid}`].case;
  const c = structuredClone(original);
  let doc;
  if (project === 'runoob') {
    const latest = data['/observations/runoob'].cases.find((row) => row.case_id === cid);
    const exact = evidence[`${frozenRun || latest.run_id}\0${cid}`].definition;
    if (frozenRun) return structuredClone(exact);
    doc = structuredClone(exact.extensions.test_case_document);
    Object.assign(doc, { steps: c.steps, expected: c.expected });
  } else {
    const [step, expected] = SAMPLE_DESIGNS[cid];
    const conditions = {
      'ST-API-003': '已准备示例仓库编号。',
      'TC-API-008': '已准备示例工单编号。',
      'ST-API-006': '已准备示例登录账号。',
    };
    const needsGuest = cid === 'TC-UI-005' || cid === 'TC-API-006' || cid === 'TC-API-007';
    doc = {
      description: `验证${c.title}。`,
      steps: [step],
      expected,
      author: 'autoSkill 示例',
      remarks: '合成项目的示例功能设计。',
      preconditions: conditions[cid] || (needsGuest ? '用户未登录。' : '可访问示例项目。'),
      prefix: PREFIXES[path.at(-1)] || '',
    };
  }
  c.extensions.test_case_document = doc;
  return c;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function reportItem(c, result, observed, frozen) {
  const item = { definition: c, result: null, run_id: '', evidence_valid: false, environment: [], note: '' };
  if (!result) return item;
  const record = {};
  for (const key of ['id', 'run_id', 'project_id', 'case_id', 'status', 'reason', 'actual', 'duration_ms',
    'started_at', 'case_revision', 'category', 'prerequisite']) {
    if (Object.hasOwn(result, key)) record[key] = result[key];
  }
  const detail = result.detail || {};
  record.detail = {};
  for (const key of ['assertions', 'performance_assertions', 'business_status', 'target_started',
    'execution_only_pass', 'artifact_hashes']) {
    if (Object.hasOwn(detail, key)) record.detail[key] = detail[key];
  }
  const key = `${record.run_id}\0${record.case_id}`;
  if (Object.hasOwn(observed, key)) {
    const observation = observed[key];
    for (const k of ['steps', 'pending_steps', 'definition_steps', 'attempts']) {
      if (Object.hasOwn(detail, k)) record.detail[k] = detail[k];
    }
    if (observation.outcome === 'pass' && observation.checks?.length && observation.checks.every((ch) => ch.passed)) {
      record.detail.business_status = 'Pass';
    }
    const screenshot = observation.artifact_hashes?.screenshot_sha256;
    if (screenshot) record.screenshot = 'sha256://' + screenshot;
    item.note = `公开观察展示版；原用例定义 SHA-256 ${frozen[key].case_sha256}；原报告 SHA-256 ${frozen[key].workbook_sha256}；来源：${observation.source_url}`;
    item.environment = [observation.url, observation.engine, observation.checked_at];
  } else {
    item.note = '示例结果来自合成输入。';
    item.environment = ['Pages 合成示例', result.engine || ''];
  }
  item.result = record;
  item.run_id = record.run_id;
  item.evidence_valid = result.state?.evidence === 'valid';
  return item;
}

function snapshot(project, identity, kind, title, items, { paths = null, notes = null, metadata = null, sources = null } = {}) {
  const info = { id: project.id, name: project.name, base_url: project.base_url };
  const results = items.filter((i) => i.result).map((i) => i.result);
  const runIds = [...new Set(results.map((r) => r.run_id))];
  const scope = paths !== null ? { report_business_paths: paths } : {};
  return {
    schema: 1,
    kind,
    task_id: identity,
    project_id: info.id,
    project: info,
    title,
    status: 'Exported',
    session_id: '',
    run_ids: runIds,
    cases: items,
    results,
    sources: { ...scope, ...(sources || {}) },
    notes: notes || [],
    metadata: metadata || {},
  };
}

function binaryReport(path, state) {
  reporting.writeTask(state, path);
  const raw = readFileSync(path);
  return {
    filename: path.split(/[\\/]/).pop(),
    media_type: MIME,
    base64: raw.toString('base64'),
    sha256: sha256Hex(raw),
    size: raw.length,
  };
}

function collectSources(data, state) {
  const [rows, aux] = taskWorkbookData.rows(state);
  const sources = {};
  const pid = state.project_id;
  for (const row of rows) {
    const group = row.group;
    const c = group.definition;
    const caseId = c.id;
    const doc = taskWorkbookData.document(c);
    const record = data[`/case-definitions/${pid}/${caseId}`];
    sources[caseId] = {
      description: row.description,
      preconditions: row.preconditions,
      steps: row.steps,
      expected: row.expected,
      author: row.author,
      step_mapping: row.step_mapping,
      document: structuredClone(doc),
      original_path: group.original_business_path,
      business_path: doc.business_path || [],
      definition_hash: executionInputs.contentHash(record.case),
      content_revision: record.content_revision,
      report_definition_hash: group.definition_hash,
      revision: c.revision,
      prefix: doc.prefix || '',
      remarks: doc.remarks || '',
      data: aux.filter((d) => d.id.startsWith(`${row.id}/`)),
    };
  }
  data[`/workbook-sources/${pid}`] = { cases: sources };
}

function computeExportPaths(project, caseIds, organization) {
  const nodes = new Map((organization.folders || []).map((f) => [f.id, f]));
  const display = {};
  for (const identity of caseIds) {
    let folderId = organization.assignments?.[identity];
    const names = [];
    const visited = new Set();
    while (folderId !== null && folderId !== undefined) {
      if (visited.has(folderId) || !nodes.has(folderId)) break;
      visited.add(folderId);
      const node = nodes.get(folderId);
      names.push(node.name);
      folderId = node.parent_id;
    }
    display[identity] = names.length ? [project.name, ...names.reverse()] : [project.name, '【项目根目录用例】'];
  }
  return display;
}

function projectReport(data, project, observed, frozen, dest) {
  const pid = project.id;
  const cases = data['/cases'].items.filter((c) => c.project_id === pid);
  const organization = data[`/projects/${pid}/folders`];
  const paths = computeExportPaths(project, cases.map((c) => c.case_id), organization);
  const items = cases.map((c) => {
    const cid = c.case_id;
    const caseDef = caseDesign(data, pid, cid, paths[cid], frozen);
    const runId = c.state?.scope?.run_id;
    const run = data[`/runs/${runId}`] || {};
    const result = (run.results || []).find((r) => r.case_id === cid && r.case_revision === caseDef.revision) || null;
    return reportItem(caseDef, c.current ? result : null, observed, frozen);
  });
  const state = snapshot(project, `export-${pid}`, 'project_export', '项目测试用例导出', items, {
    paths,
    sources: { organization },
  });
  collectSources(data, state);
  const path = join(dest, `${project.name}-测试用例.xlsx`);
  data[`/projects/${pid}/report`] = binaryReport(path, state);
  return path;
}

function planReport(data, project, observed, frozen, dest) {
  const pid = project.id;
  const planObj = data[`/case-plans/${pid}`];
  if (!planObj?.exists) return;
  const reportId = planObj.test_report.report_id;
  const items = planObj.rows.map((row) => {
    const c = caseDesign(data, pid, row.id, [row.module], frozen);
    return reportItem(c, null, observed, frozen);
  });
  const state = snapshot(project, planObj.task_id, 'design', '功能测试用例设计', items, {
    notes: ['冻结的示例设计稿，未执行任何用例。'],
  });
  const book = binaryReport(join(dest, `${project.name}-用例设计.xlsx`), state);
  data[`/case-plans/${pid}/excel`] = book;
  data[`/task-reports/${reportId}/excel`] = book;
}

function runReport(data, run, project, observed, frozen, dest) {
  const { id: runId, project_id: pid } = run;
  const items = [];
  const originalHashes = {};
  for (const result of run.results) {
    const cid = result.case_id;
    const path = [data[`/case-definitions/${pid}/${cid}`].case.module];
    const c = caseDesign(data, pid, cid, path, frozen, { frozenRun: runId });
    items.push(reportItem(c, result, observed, frozen));
    const observation = observed[`${runId}\0${cid}`];
    if (observation) {
      originalHashes[cid] = {
        ...observation.artifact_hashes,
        case_sha256: frozen[`${runId}\0${cid}`].case_sha256,
      };
    }
  }
  const source = Object.keys(originalHashes).length
    ? {
        原报告_SHA256: frozen[`${runId}\0${items[0].definition.id}`].workbook_sha256,
        '原报告 SHA-256': frozen[`${runId}\0${items[0].definition.id}`].workbook_sha256,
        原始证据: originalHashes,
      }
    : {};
  Reflect.deleteProperty(source, '原报告_SHA256');
  const metadata = { engine: run.engine || '', started_at: run.started_at || '', finished_at: run.finished_at || '' };
  const note = Object.keys(originalHashes).length
    ? '基于公开回执重排的展示版；时间、版本、执行结论取自原观察。'
    : '仅含此轮合成示例结果。';
  const state = snapshot(project, runId, 'run', `${project.name} · ${runId}`, items, {
    notes: [note],
    metadata,
    sources: source,
  });
  state.status = run.status;
  const reportId = run.test_report.report_id;
  data[`/task-reports/${reportId}/excel`] = binaryReport(join(dest, `${runId}-执行报告.xlsx`), state);
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function syncReportDownloads(data) {
  const reports = {};
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('/task-reports/') && key.split('/').length === 3) {
      reports[key.split('/').pop()] = value;
    }
  }
  for (const [identity, receipt] of Object.entries(reports)) {
    const book = data[`/task-reports/${identity}/excel`];
    Object.assign(receipt, {
      sha256: book.sha256,
      size: book.size,
      renderer: taskWorkbook.TEMPLATE_ID,
      template_id: taskWorkbook.TEMPLATE_ID,
      edition: 'Pages 展示版',
    });
  }
  for (const value of Object.values(data)) {
    const embedded = value && typeof value === 'object' ? value.test_report : null;
    if (embedded && typeof embedded === 'object' && reports[embedded.report_id]) {
      Object.assign(embedded, reports[embedded.report_id]);
    }
  }
  for (const project of data['/projects']) {
    for (const item of data[`/project-materials/${project.id}`].items) {
      const slash = item.name.indexOf('/');
      if (slash < 0) continue;
      const identity = item.name.slice(0, slash);
      const name = item.name.slice(slash + 1);
      if (item.category !== 'reports' || !reports[identity]) continue;
      const key = item.download_url.replace(/^\/api/, '');
      if (name.endsWith('.xlsx')) {
        const content = data[`/task-reports/${identity}/excel`];
        data[key] = { ...content, filename: name };
        Object.assign(item, { bytes: content.size, sha256: content.sha256 });
      } else if (name === 'receipt.json') {
        const receipt = reports[identity];
        const pub = {};
        for (const k of ['report_id', 'status', 'template_id', 'edition', 'sha256', 'size', 'summary_counts', 'download_url', 'generated_at']) {
          if (Object.hasOwn(receipt, k)) pub[k] = receipt[k];
        }
        const raw = Buffer.from(JSON.stringify(pub, null, 2) + '\n', 'utf8');
        data[key] = { filename: name, base64: raw.toString('base64'), media_type: 'application/json' };
        Object.assign(item, { bytes: raw.length, sha256: sha256Hex(raw) });
      }
    }
  }
}

export function enrichWorkbooks(data) {
  const { observed, frozen } = frozenObservations(data);
  const template = {
    headers: taskWorkbook.HEADERS,
    fields: taskWorkbook.FIELDS,
    widths: taskWorkbook.WIDTHS,
    fills: taskWorkbook.FILLS,
    colors: taskWorkbook.COLORS,
    template_id: taskWorkbook.TEMPLATE_ID,
  };
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-preview-books-'));
  try {
    for (const project of data['/projects']) {
      const path = projectReport(data, project, observed, frozen, tmp);
      if (project.id === 'stock-room') {
        const archive = openZip(path);
        try {
          const overviewParts = {};
          for (const n of archive.namelist()) {
            if ((n.startsWith('xl/drawings/') || n.startsWith('xl/charts/')) && !n.includes('comments')) {
              overviewParts[n] = archive.read(n).toString('utf8');
            }
          }
          template.overviewParts = overviewParts;
        } finally {
          archive.close();
        }
      }
      planReport(data, project, observed, frozen, tmp);
    }
    const byId = Object.fromEntries(data['/projects'].map((p) => [p.id, p]));
    for (const summary of data['/runs'].items) {
      const run = data[`/runs/${summary.id}`];
      runReport(data, run, byId[run.project_id], observed, frozen, tmp);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  syncReportDownloads(data);
  data['/workbook-template'] = template;
}
