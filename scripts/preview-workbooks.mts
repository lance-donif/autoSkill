// Create portable Pages reports from frozen sample inputs, without running any cases.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir } from './lib/fs-utils.mts';
import { sha256Hex } from './lib/hash.mts';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as reporting from '../skills/autoskill/app/autoskill/reporting.mts';
import * as taskWorkbook from '../skills/autoskill/app/autoskill/task-workbook.mts';
import * as taskWorkbookData from '../skills/autoskill/app/autoskill/task-workbook-data.mts';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mts';

type JsonRecord = Record<string, unknown>;
type FixtureMap = Record<string, unknown>;

interface ArtifactHashes extends JsonRecord {
  case_sha256?: string;
  workbook_sha256?: string;
  screenshot_sha256?: string;
}

interface ObservationCheck extends JsonRecord {
  passed?: boolean;
}

interface ObservationRecord extends JsonRecord {
  run_id: string;
  case_id: string;
  outcome?: string;
  checks?: ObservationCheck[];
  artifact_hashes?: ArtifactHashes;
  source_url?: string;
  url?: string;
  engine?: string;
  checked_at?: string;
}

interface ObservationListing {
  previous_cases?: ObservationRecord[];
  cases?: ObservationRecord[];
}

interface FrozenSourceEntry {
  workbook_sha256: string;
  definitions: CaseDefinition[];
}

interface FrozenEvidenceEntry {
  definition: CaseDefinition;
  workbook_sha256: string;
  case_sha256: string;
}

interface HistoricalSummary {
  run_id: string;
  case_id: string;
  case_content_hash: string;
  test_case_document: JsonRecord;
}

interface CaseDefinition extends JsonRecord {
  id: string;
  title?: string;
  module?: string;
  steps?: string[];
  expected?: unknown;
  preconditions?: unknown;
  revision?: unknown;
  extensions: JsonRecord & {
    test_case_document?: JsonRecord;
  };
}

interface CaseDefEntry {
  case: CaseDefinition;
  content_revision?: unknown;
}

interface ProjectInfo {
  id: string;
  name: string;
  base_url: string;
}

interface CaseListItem {
  project_id: string;
  case_id: string;
  current?: boolean;
  state?: {
    scope?: {
      run_id?: string;
    };
  };
}

interface RunResultRecord extends JsonRecord {
  id?: string;
  run_id: string;
  case_id: string;
  case_revision?: unknown;
  detail?: JsonRecord;
  engine?: string;
  state?: {
    evidence?: string;
  };
  screenshot?: string;
}

interface RunRecord {
  id: string;
  project_id: string;
  status: string;
  engine?: string;
  started_at?: string;
  finished_at?: string;
  results: RunResultRecord[];
  test_report: {
    report_id: string;
  };
}

interface ReportItem {
  definition: CaseDefinition;
  result: JsonRecord | null;
  run_id: string;
  evidence_valid: boolean;
  environment: string[];
  note: string;
}

interface SnapshotState {
  schema: number;
  kind: string;
  task_id: string;
  project_id: string;
  project: ProjectInfo;
  title: string;
  status: string;
  session_id: string;
  run_ids: string[];
  cases: ReportItem[];
  results: JsonRecord[];
  sources: JsonRecord;
  notes: string[];
  metadata: JsonRecord;
}

interface BinaryReport {
  filename: string;
  media_type: string;
  base64: string;
  sha256: string;
  size: number;
}

interface FolderNode {
  id: string;
  name: string;
  parent_id?: string | null;
}

interface FolderOrganization {
  folders?: FolderNode[];
  assignments?: Record<string, string | null | undefined>;
}

interface PlanRow {
  id: string;
  module: string;
}

interface CasePlanEntry {
  exists?: boolean;
  task_id: string;
  rows: PlanRow[];
  test_report: {
    report_id: string;
  };
}

interface MaterialItem extends JsonRecord {
  name: string;
  category: string;
  download_url: string;
  bytes?: number;
  sha256?: string;
}

interface WorkbookTemplate {
  headers: typeof taskWorkbook.HEADERS;
  fields: typeof taskWorkbook.FIELDS;
  widths: typeof taskWorkbook.WIDTHS;
  fills: typeof taskWorkbook.FILLS;
  colors: typeof taskWorkbook.COLORS;
  template_id: typeof taskWorkbook.TEMPLATE_ID;
  overviewParts?: Record<string, string>;
}

interface WorkbookRow {
  id: string;
  description: unknown;
  preconditions: unknown;
  steps: unknown;
  expected: unknown;
  author: unknown;
  step_mapping: unknown;
  group: {
    definition: CaseDefinition;
    original_business_path: unknown;
    definition_hash: unknown;
  };
}

interface WorkbookAuxItem {
  id: string;
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HISTORIC = 'reports/evidence/2026-11-13-dsh-live/runoob-jcyf-final/summary.json';

const SAMPLE_DESIGNS: Record<string, readonly [string, string]> = {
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

const PREFIXES: Record<string, string> = {
  可售库存: 'KSKC', 库存管理: 'KCGL', 仓库管理: 'CKGL', 账户: 'ZH', 接口校验: 'JKJY',
  登录验证: 'DLYZ', 工单查询: 'GDCX', 库存查询: 'KCCX', 库存预警: 'KCYJ', 仓库: 'CK',
  服务: 'FW', 登录: 'DL', 工单: 'GD',
};

function frozenObservations(data: FixtureMap): {
  observed: Record<string, ObservationRecord>;
  frozen: Record<string, FrozenEvidenceEntry>;
} {
  if (!Object.hasOwn(data, '/observations/runoob')) return { observed: {}, frozen: {} };
  const archive = JSON.parse(
    readFileSync(join(ROOT, 'scripts/fixtures/runoob-frozen-definitions.json'), 'utf8'),
  ) as Record<string, FrozenSourceEntry>;
  const summary = JSON.parse(readFileSync(join(ROOT, HISTORIC), 'utf8')) as HistoricalSummary;
  const listings = (data['/observations/runoob'] as ObservationListing | undefined) || {};
  const records = [...(listings.previous_cases || []), ...(listings.cases || [])];
  const observed: Record<string, ObservationRecord> = {};
  for (const item of records) {
    observed[`${item.run_id}\0${item.case_id}`] = item;
  }
  const frozen: Record<string, FrozenEvidenceEntry> = {};
  for (const [runId, source] of Object.entries(archive)) {
    for (const c of source.definitions) {
      const key = `${runId}\0${c.id}`;
      const record = observed[key];
      if (!record || record.artifact_hashes?.case_sha256 !== executionInputs.contentHash(c)) {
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
  if (!historical) {
    throw new Error(`Missing historical observation for ${histKey}`);
  }
  const doc: JsonRecord = {};
  for (const [k, v] of Object.entries(summary.test_case_document)) {
    if (k !== 'source') doc[k] = v;
  }
  const histEntry = data[`/case-definitions/runoob/${summary.case_id}`] as CaseDefEntry;
  const histCase = structuredClone(histEntry.case);
  Object.assign(histCase, {
    module: doc.module,
    steps: String(doc.steps || '').split('\n'),
    expected: doc.expected,
    preconditions: doc.preconditions,
  });
  histCase.extensions.test_case_document = doc;
  frozen[histKey] = {
    definition: histCase,
    workbook_sha256: historical.artifact_hashes?.workbook_sha256 ?? '',
    case_sha256: summary.case_content_hash,
  };
  return { observed, frozen };
}

function caseDesign(
  data: FixtureMap,
  project: string,
  cid: string,
  path: string[],
  evidence: Record<string, FrozenEvidenceEntry>,
  { frozenRun = null }: { frozenRun?: string | null } = {},
): CaseDefinition {
  const original = (data[`/case-definitions/${project}/${cid}`] as CaseDefEntry).case;
  const c = structuredClone(original);
  let doc: JsonRecord;
  if (project === 'runoob') {
    const obsListing = data['/observations/runoob'] as ObservationListing;
    const latest = (obsListing.cases || []).find((row) => row.case_id === cid);
    const key = `${frozenRun || latest?.run_id || ''}\0${cid}`;
    const exactEntry = evidence[key];
    if (!exactEntry) throw new Error(`Missing frozen evidence for ${key}`);
    const exact = exactEntry.definition;
    if (frozenRun) return structuredClone(exact);
    doc = structuredClone(exact.extensions.test_case_document || {});
    Object.assign(doc, { steps: c.steps, expected: c.expected });
  } else {
    const design = SAMPLE_DESIGNS[cid];
    if (!design) throw new Error(`Missing sample design for ${cid}`);
    const [step, expected] = design;
    const conditions: Record<string, string> = {
      'ST-API-003': '已准备示例仓库编号。',
      'TC-API-008': '已准备示例工单编号。',
      'ST-API-006': '已准备示例登录账号。',
    };
    const needsGuest = cid === 'TC-UI-005' || cid === 'TC-API-006' || cid === 'TC-API-007';
    const lastSeg = path.at(-1);
    doc = {
      description: `验证${c.title ?? ''}。`,
      steps: [step],
      expected,
      author: 'autoSkill 示例',
      remarks: '合成项目的示例功能设计。',
      preconditions: conditions[cid] || (needsGuest ? '用户未登录。' : '可访问示例项目。'),
      prefix: (lastSeg ? PREFIXES[lastSeg] : undefined) || '',
    };
  }
  c.extensions.test_case_document = doc;
  return c;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function reportItem(
  c: CaseDefinition,
  result: RunResultRecord | null,
  observed: Record<string, ObservationRecord>,
  frozen: Record<string, FrozenEvidenceEntry>,
): ReportItem {
  const item: ReportItem = { definition: c, result: null, run_id: '', evidence_valid: false, environment: [], note: '' };
  if (!result) return item;
  const record: JsonRecord = {};
  for (const key of ['id', 'run_id', 'project_id', 'case_id', 'status', 'reason', 'actual', 'duration_ms',
    'started_at', 'case_revision', 'category', 'prerequisite']) {
    if (Object.hasOwn(result, key)) record[key] = result[key];
  }
  const detail = result.detail || {};
  const recordDetail: JsonRecord = {};
  record.detail = recordDetail;
  for (const key of ['assertions', 'performance_assertions', 'business_status', 'target_started',
    'execution_only_pass', 'artifact_hashes']) {
    if (Object.hasOwn(detail, key)) recordDetail[key] = detail[key];
  }
  const runId = String(record.run_id ?? '');
  const caseId = String(record.case_id ?? '');
  const key = `${runId}\0${caseId}`;
  const observation = Object.hasOwn(observed, key) ? observed[key] : undefined;
  if (observation) {
    for (const k of ['steps', 'pending_steps', 'definition_steps', 'attempts']) {
      if (Object.hasOwn(detail, k)) recordDetail[k] = detail[k];
    }
    if (observation.outcome === 'pass' && observation.checks?.length && observation.checks.every((ch) => ch.passed)) {
      recordDetail.business_status = 'Pass';
    }
    const screenshot = observation.artifact_hashes?.screenshot_sha256;
    if (screenshot) record.screenshot = 'sha256://' + screenshot;
    const frozenEntry = frozen[key];
    item.note = `公开观察展示版；原用例定义 SHA-256 ${frozenEntry?.case_sha256 ?? ''}；原报告 SHA-256 ${frozenEntry?.workbook_sha256 ?? ''}；来源：${observation.source_url ?? ''}`;
    item.environment = [observation.url ?? '', observation.engine ?? '', observation.checked_at ?? ''];
  } else {
    item.note = '示例结果来自合成输入。';
    item.environment = ['Pages 合成示例', result.engine || ''];
  }
  item.result = record;
  item.run_id = runId;
  item.evidence_valid = result.state?.evidence === 'valid';
  return item;
}

function snapshot(
  project: ProjectInfo,
  identity: string,
  kind: string,
  title: string,
  items: ReportItem[],
  {
    paths = null,
    notes = null,
    metadata = null,
    sources = null,
  }: {
    paths?: Record<string, string[]> | null;
    notes?: string[] | null;
    metadata?: JsonRecord | null;
    sources?: JsonRecord | null;
  } = {},
): SnapshotState {
  const info: ProjectInfo = { id: project.id, name: project.name, base_url: project.base_url };
  const results = items.map((i) => i.result).filter((r): r is JsonRecord => r !== null);
  const runIds = [...new Set(results.map((r) => String(r.run_id ?? '')))];
  const scope: JsonRecord = paths !== null ? { report_business_paths: paths } : {};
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
    sources: { ...scope, ...sources },
    notes: notes || [],
    metadata: metadata || {},
  };
}

function binaryReport(path: string, state: SnapshotState): BinaryReport {
  reporting.writeTask(state as unknown as Parameters<typeof reporting.writeTask>[0], path);
  const raw = readFileSync(path);
  return {
    filename: path.split(/[\\/]/).pop() ?? '',
    media_type: MIME,
    base64: raw.toString('base64'),
    sha256: sha256Hex(raw),
    size: raw.length,
  };
}

function collectSources(data: FixtureMap, state: SnapshotState): void {
  const [rows, aux] = taskWorkbookData.rows(state as unknown as Parameters<typeof taskWorkbookData.rows>[0]) as unknown as [WorkbookRow[], WorkbookAuxItem[]];
  const sources: JsonRecord = {};
  const pid = state.project_id;
  for (const row of rows) {
    const group = row.group;
    const c = group.definition;
    const caseId = c.id;
    const doc = asRecord(taskWorkbookData.document(c));
    const record = data[`/case-definitions/${pid}/${caseId}`] as CaseDefEntry;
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

function computeExportPaths(
  project: ProjectInfo,
  caseIds: string[],
  organization: FolderOrganization,
): Record<string, string[]> {
  const nodes = new Map((organization.folders || []).map((f) => [f.id, f]));
  const display: Record<string, string[]> = {};
  for (const identity of caseIds) {
    let folderId: string | null | undefined = organization.assignments?.[identity];
    const names: string[] = [];
    const visited = new Set<string>();
    while (folderId !== null && folderId !== undefined) {
      if (visited.has(folderId)) break;
      const node = nodes.get(folderId);
      if (!node) break;
      visited.add(folderId);
      names.push(node.name);
      folderId = node.parent_id;
    }
    display[identity] = names.length ? [project.name, ...names.reverse()] : [project.name, '【项目根目录用例】'];
  }
  return display;
}

function projectReport(
  data: FixtureMap,
  project: ProjectInfo,
  observed: Record<string, ObservationRecord>,
  frozen: Record<string, FrozenEvidenceEntry>,
  dest: string,
): string {
  const pid = project.id;
  const casesListing = data['/cases'] as { items: CaseListItem[] };
  const cases = casesListing.items.filter((c) => c.project_id === pid);
  const organization = data[`/projects/${pid}/folders`] as FolderOrganization;
  const paths = computeExportPaths(project, cases.map((c) => c.case_id), organization);
  const items = cases.map((c) => {
    const cid = c.case_id;
    const caseDef = caseDesign(data, pid, cid, paths[cid] ?? [], frozen);
    const runId = c.state?.scope?.run_id;
    const run = (runId ? (data[`/runs/${runId}`] as Partial<RunRecord> | undefined) : undefined) || {};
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

function planReport(
  data: FixtureMap,
  project: ProjectInfo,
  observed: Record<string, ObservationRecord>,
  frozen: Record<string, FrozenEvidenceEntry>,
  dest: string,
): void {
  const pid = project.id;
  const planObj = data[`/case-plans/${pid}`] as CasePlanEntry | undefined;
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

function runReport(
  data: FixtureMap,
  run: RunRecord,
  project: ProjectInfo,
  observed: Record<string, ObservationRecord>,
  frozen: Record<string, FrozenEvidenceEntry>,
  dest: string,
): void {
  const { id: runId, project_id: pid } = run;
  const items: ReportItem[] = [];
  const originalHashes: JsonRecord = {};
  for (const result of run.results) {
    const cid = result.case_id;
    const caseEntry = data[`/case-definitions/${pid}/${cid}`] as CaseDefEntry;
    const path = [caseEntry.case.module ?? ''];
    const c = caseDesign(data, pid, cid, path, frozen, { frozenRun: runId });
    items.push(reportItem(c, result, observed, frozen));
    const observation = observed[`${runId}\0${cid}`];
    if (observation) {
      originalHashes[cid] = {
        ...observation.artifact_hashes,
        case_sha256: frozen[`${runId}\0${cid}`]?.case_sha256 ?? '',
      };
    }
  }
  const firstItem = items[0];
  const firstHash = firstItem ? frozen[`${runId}\0${firstItem.definition.id}`]?.workbook_sha256 : undefined;
  const source: JsonRecord = Object.keys(originalHashes).length
    ? {
        原报告_SHA256: firstHash,
        '原报告 SHA-256': firstHash,
        原始证据: originalHashes,
      }
    : {};
  Reflect.deleteProperty(source, '原报告_SHA256');
  const metadata: JsonRecord = { engine: run.engine || '', started_at: run.started_at || '', finished_at: run.finished_at || '' };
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
function syncReportDownloads(data: FixtureMap): void {
  const reports: Record<string, JsonRecord> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('/task-reports/') && key.split('/').length === 3) {
      const id = key.split('/').pop();
      if (id && value && typeof value === 'object') {
        reports[id] = value as JsonRecord;
      }
    }
  }
  for (const [identity, receipt] of Object.entries(reports)) {
    const book = data[`/task-reports/${identity}/excel`] as BinaryReport;
    Object.assign(receipt, {
      sha256: book.sha256,
      size: book.size,
      renderer: taskWorkbook.TEMPLATE_ID,
      template_id: taskWorkbook.TEMPLATE_ID,
      edition: 'Pages 展示版',
    });
  }
  for (const value of Object.values(data)) {
    const embedded = value && typeof value === 'object' ? (value as JsonRecord).test_report : null;
    if (embedded && typeof embedded === 'object') {
      const embeddedRec = embedded as JsonRecord;
      const reportId = String(embeddedRec.report_id ?? '');
      if (reports[reportId]) {
        Object.assign(embeddedRec, reports[reportId]);
      }
    }
  }
  const projects = data['/projects'] as ProjectInfo[];
  for (const project of projects) {
    const materials = data[`/project-materials/${project.id}`] as { items: MaterialItem[] };
    for (const item of materials.items) {
      const slash = item.name.indexOf('/');
      if (slash < 0) continue;
      const identity = item.name.slice(0, slash);
      const name = item.name.slice(slash + 1);
      if (item.category !== 'reports' || !reports[identity]) continue;
      const key = item.download_url.replace(/^\/api/, '');
      if (name.endsWith('.xlsx')) {
        const content = data[`/task-reports/${identity}/excel`] as BinaryReport;
        data[key] = { ...content, filename: name };
        Object.assign(item, { bytes: content.size, sha256: content.sha256 });
      } else if (name === 'receipt.json') {
        const receipt = reports[identity];
        const pub: JsonRecord = {};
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

export function enrichWorkbooks(data: FixtureMap): void {
  const { observed, frozen } = frozenObservations(data);
  const template: WorkbookTemplate = {
    headers: taskWorkbook.HEADERS,
    fields: taskWorkbook.FIELDS,
    widths: taskWorkbook.WIDTHS,
    fills: taskWorkbook.FILLS,
    colors: taskWorkbook.COLORS,
    template_id: taskWorkbook.TEMPLATE_ID,
  };
  const projects = data['/projects'] as ProjectInfo[];
  withTempDir('autoskill-preview-books-', (tmp) => {
    for (const project of projects) {
      const path = projectReport(data, project, observed, frozen, tmp);
      if (project.id === 'stock-room') {
        const archive = openZip(path);
        try {
          const overviewParts: Record<string, string> = {};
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
    const byId = Object.fromEntries(projects.map((p) => [p.id, p]));
    const runsListing = data['/runs'] as { items: Array<{ id: string }> };
    for (const summary of runsListing.items) {
      const run = data[`/runs/${summary.id}`] as RunRecord;
      const proj = byId[run.project_id];
      if (!proj) throw new Error(`Missing project for run ${run.id}: ${run.project_id}`);
      runReport(data, run, proj, observed, frozen, tmp);
    }
  });
  syncReportDownloads(data);
  data['/workbook-template'] = template;
}
