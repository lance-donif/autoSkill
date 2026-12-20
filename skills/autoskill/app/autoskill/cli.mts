// autoSkill CLI: the only interface an agent needs. Every command prints one JSON object.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as browserConfig from './browser-config.mts';
import * as candidatePublication from './candidate-publication.mts';
import * as casePlans from './case-plans.mts';
import * as cliArguments from './cli-arguments.mts';
import * as commandInput from './command-input.mts';
import * as contextService from './context-service.mts';
import * as coverage from './coverage.mts';
import * as dataStore from './data-store.mts';
import * as database from './database.mts';
import { isDirectory, isFile, isInside, readJsonStrict, sha256File } from './files.mts';
import * as knowledgeFiles from './knowledge.mts';
import { maintenancePath, namedLockPath } from './locking.mts';
import { tryLock } from './native-locks.mts';
import * as paths from './paths.mts';
import * as plan from './plan.mts';
import * as planExecution from './plan-execution.mts';
import * as platforms from './platforms.mts';
import * as projects from './projects.mts';
import * as qaCli from './qa-cli.mts';
import * as agent from './recorder/agent.mts';
import * as session from './recorder/session.mts';
import * as ir from './replay/ir.mts';
import * as postman from './replay/postman.mts';
import { StepError } from './replay/ui.mts';
import * as runner from './runner.mts';
import * as runtimeLog from './runtime-log.mts';
import * as secrets from './secrets.mts';
import * as taskContext from './task-context.mts';
import * as taskReports from './task-reports.mts';
import * as taskState from './task-state.mts';
import { createCliTelemetryRecorder } from './telemetry.mts';
import {
  assertFormalRecordingStop,
  assertNoPostHocDesign,
} from './testing/index.mts';

type Rec = Record<string, unknown>;
type CliArgs = Rec & {
  command?: string;
  action?: string | null;
  args?: string[];
  file?: string;
  value?: string | null;
  wait?: number | null;
  brief?: boolean;
  headless?: boolean;
  headed?: boolean;
  launch?: boolean;
  full?: boolean;
  strict?: boolean;
  overwrite?: boolean;
  overwrite_delivery?: boolean;
  manual?: boolean;
  retry?: boolean;
  async?: boolean;
  pool?: boolean;
  api_only?: boolean;
  no_login?: boolean;
  as_login?: boolean;
  snapshot?: boolean;
  delta?: boolean;
  all_items?: boolean;
  force?: boolean;
  draft_markdown?: boolean;
  allow_partial?: boolean;
  expected_cases?: number | null;
  parallel?: number | null;
  port?: number | null;
  recent?: number | null;
  limit?: number;
  offset?: number;
  tail?: number;
  knowledge_limit?: number;
  timeout?: number | null;
  stable_for?: number | null;
  tolerance?: number | null;
};
type CliResult = [unknown, number];

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'Error');
}
function errName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
function errCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as Rec).code === 'string') {
    return (error as Rec).code as string;
  }
  return undefined;
}
function errProp(error: unknown, key: string): unknown {
  if (error && typeof error === 'object' && key in error) return (error as Rec)[key];
  return undefined;
}

const STATUS_TEXT: Readonly<Record<string, string>> = Object.freeze({ Pass: '通过', Fail: '失败', Blocked: '阻塞', Cancelled: '已取消' });
const TASK_COMMANDS = new Set([
  'project', 'plan', 'case', 'record', 'browser', 'check', 'qa', 'login',
  'run', 'task-report', 'import', 'pack', 'sync', 'schedule',
]);
const PROJECT_FIELD_MAP: ReadonlyArray<readonly [string, string]> = [
  ['name', 'name'],
  ['category', 'category'],
  ['url', 'base_url'],
  ['active_environment', 'active_environment_id'],
  ['allow_origin', 'allowed_origins'],
  ['timeout', 'timeout_seconds'],
  ['page_load', 'page_load_seconds'],
];
const BATCH_EXAMPLE = '；最小合法样例：[{"action":"fill","target":"@e2","value":"..."},{"check":"visible","target":"testid=ok"}]';

function readAllStdin(): string {
  try {
    return commandInput.decodeTextBuffer(readFileSync(0));
  } catch {
    return '';
  }
}

export function emit(value: unknown, code = 0): number {
  process.stdout.write(`${JSON.stringify(value, null, 1)}\n`);
  return code;
}

export function settledExitCode(runs: unknown, publication: unknown = null, timedOut = false): number {
  const list = Array.isArray(runs) ? (runs as Rec[]) : [];
  if (list.some((run) => run?.status === 'Fail')) return 1;
  const pubRec = publication && typeof publication === 'object' ? (publication as Rec) : null;
  const unpublished = pubRec?.unpublished && typeof pubRec.unpublished === 'object' ? (pubRec.unpublished as Rec) : {};
  if (
    timedOut
    || list.some((run) => run?.status !== 'Pass')
    || Object.keys(unpublished).length > 0
  ) {
    return 2;
  }
  return 0;
}

export function runSummary(run: Rec, { brief = false } = {}): Rec {
  const rows = brief ? null : (database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id as never]) as Rec[]);
  const totals = taskState.runValues(run as Parameters<typeof taskState.runValues>[0], { results: rows as Parameters<typeof taskState.runValues>[1] extends { results?: infer R } ? R : never }) as Rec;
  const recorded = (totals.recorded_counts && typeof totals.recorded_counts === 'object' ? totals.recorded_counts : {}) as Rec;
  const blocked = rows !== null
    ? rows.filter((item) => !item.prerequisite && item.status === 'Blocked').length
    : (run.status !== 'Cancelled' ? Number(recorded.blocked || 0) : 0);
  const passed = Number(totals.passed || 0);
  const failed = Number(totals.failed || 0);
  const notRun = Number(totals.not_run || 0);
  const total = Number(run.total || 0);
  const executed = total > 0 ? Math.min(total, passed + failed) : passed + failed;
  const statusStr = String(run.status ?? '');
  const summary: Rec = {
    run_id: run.id,
    status: run.status,
    status_text: STATUS_TEXT[statusStr] ?? run.status,
    state: totals.state,
    engine: run.engine,
    total,
    executed,
    passed,
    failed,
    blocked,
    not_run: notRun,
    reason: run.reason,
    environment_id: run.environment_id || '',
    environment_name: run.environment_name || '',
    account_id: run.account_id || '',
    account_label: run.account_label || '',
  };
  if (rows !== null) {
    summary.results = rows.map((row) => {
      const state = taskState.result(row as Parameters<typeof taskState.result>[0]) as { outcome: string; [key: string]: unknown };
      return {
        case_id: row.case_id,
        title: row.case_title,
        kind: row.kind,
        status: (taskState.CASE_STATUS as Readonly<Record<string, string>>)[state.outcome],
        prerequisite: Boolean(row.prerequisite),
        ms: row.duration_ms,
        detail: row.actual || row.reason,
        state,
      };
    });
  }
  if (Object.hasOwn(run, 'test_report')) {
    let report = run.test_report;
    if (brief && report && typeof report === 'object') {
      const reportRec = report as Rec;
      const filtered: Rec = {};
      for (const key of ['report_id', 'status', 'excel', 'markdown', 'bugs', 'reason', 'error', 'retryable']) {
        if (Object.hasOwn(reportRec, key)) filtered[key] = reportRec[key];
      }
      report = filtered;
    }
    summary.test_report = report;
  }
  if (Object.hasOwn(run, 'publication')) summary.publication = run.publication;
  return summary;
}

function readSecretValue(args: CliArgs): string {
  if (args.value !== null && args.value !== undefined) return String(args.value);
  const line = readAllStdin().split(/\r?\n/, 1)[0] ?? '';
  if (!line) throw new Error('没有读到凭据内容：把值作为第二个参数传入，或通过标准输入提供');
  return line;
}

export function exportPostman(projectId: string, out: string | null = null): Rec {
  const cases = Object.fromEntries((projects.cases(projectId) as Rec[]).map((c) => [String(c.id), c]));
  const apiIds = Object.entries(cases).filter(([, c]) => c.kind === 'api').map(([cid]) => cid);
  if (!apiIds.length) throw new Error('项目里还没有接口用例；先录制一条');
  const ordered = (runner.buildPlan(apiIds, cases as Parameters<typeof runner.buildPlan>[1]) as Array<[string, ...unknown[]]>)
    .filter(([cid]) => cases[cid]?.kind === 'api')
    .map(([cid]) => cases[cid] as Rec);
  const info = projects.get(projectId) as Rec;
  const infoEnv = info.environment && typeof info.environment === 'object' ? (info.environment as Rec) : undefined;
  const [collection, environment] = postman.exportPostman(
    String(info.name ?? ''),
    ordered as Parameters<typeof postman.exportPostman>[1],
    String(infoEnv?.base_url || info.base_url || ''),
    (infoEnv?.variables ?? {}) as Parameters<typeof postman.exportPostman>[3],
  );
  const folder = out ? resolve(out) : join(projects.path(projectId), 'postman');
  mkdirSync(folder, { recursive: true });
  const collectionFile = join(folder, 'collection.json');
  const envFile = join(folder, 'environment.json');
  writeFileSync(collectionFile, JSON.stringify(collection, null, 2), 'utf8');
  writeFileSync(envFile, JSON.stringify(environment, null, 2), 'utf8');
  const envValues = Array.isArray((environment as Rec).values) ? ((environment as Rec).values as Rec[]) : [];
  return {
    requests: ordered.length,
    collection: collectionFile,
    environment: envFile,
    fill_in_before_running: envValues.filter((v) => v.type === 'secret').map((v) => v.key),
    note: '凭据值没有导出；在 Postman 环境里填写上面列出的变量后按顺序运行',
  };
}

export function verify(): Rec & { ok: boolean } {
  const manifestFile = join(paths.VENDOR, 'runtime-manifest.json');
  if (!isFile(manifestFile)) throw new Error('没有找到随包运行时清单；verify 只适用于完整离线包');
  const manifestObj = readJsonStrict(manifestFile) as Rec;
  const manifest = (manifestObj.files && typeof manifestObj.files === 'object' ? manifestObj.files : {}) as Rec;
  const missing: string[] = [];
  const changed: string[] = [];
  const vendorRoot = resolve(paths.VENDOR);
  for (const [name, expected] of Object.entries(manifest)) {
    const file = resolve(vendorRoot, name);
    if (!isInside(vendorRoot, file) || !isFile(file)) {
      missing.push(name);
    } else if (sha256File(file) !== expected) {
      changed.push(name);
    }
  }
  return { ok: !missing.length && !changed.length, files: Object.keys(manifest).length, missing: missing.slice(0, 20), changed: changed.slice(0, 20) };
}

const STATIC_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function launchCheck(): Promise<Record<string, string>> {
  const site = join(paths.SKILL, 'examples', 'ticket-desk', 'web');
  const server = createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0] ?? '/';
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const file = resolve(site, rel);
    if (!isInside(resolve(site), file) || !isFile(file)) {
      res.writeHead(404).end();
      return;
    }
    const body = readFileSync(file);
    res.writeHead(200, { 'Content-Type': STATIC_MIME[extname(file)] || 'application/octet-stream', 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const config = { base_url: base, allowed_origins: [base], timeout_seconds: 20 };
  const report: Record<string, string> = {};
  try {
    for (const engine of runner.ENGINES) {
      let driver: { reset: () => Promise<unknown>; goto: (u: string) => Promise<unknown>; title: () => Promise<string>; close: () => Promise<unknown> } | null = null;
      try {
        driver = (await runner.makeDriver(engine, config)) as unknown as { reset: () => Promise<unknown>; goto: (u: string) => Promise<unknown>; title: () => Promise<string>; close: () => Promise<unknown> } | null;
        if (!driver) continue;
        await driver.reset();
        await driver.goto(base + '/');
        const title = await driver.title();
        report[engine] = title.includes('工单') ? 'ok' : `页面标题不符：${title}`;
      } catch (error) {
        report[engine] = `启动失败：${errMsg(error).slice(0, 1800)}`;
      } finally {
        if (driver) {
          try { await driver.close(); } catch { /* ignore driver close failure */ }
        }
      }
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  return report;
}

export async function doctor(launch = false): Promise<Rec & { ok: boolean }> {
  const platformInfo = platforms.systemInfo();
  const modules = platforms.checkPackages();
  const chrome = browserConfig.chrome();
  const report: Rec & { ok: boolean } = {
    ok: false,
    platform: platformInfo,
    bundled_runtime: isDirectory(paths.VENDOR),
    chrome,
    recorder: 'playwright',
    node: process.versions.node,
    modules,
    workspace: String(paths.workspace()),
    log_file: String(runtimeLog.logPath()),
    network: '不联网、不下载、不检查更新',
  };
  if (process.env.AUTOSKILL_BRIDGE === 'off') {
    report.executed_by = 'autoSkill 后台服务（发起命令的进程在受限沙箱里，已自动转交）';
  }
  const problems = platforms.runtimeProblems(platformInfo as unknown as Parameters<typeof platforms.runtimeProblems>[0]);
  for (const [name, ok] of Object.entries(modules)) {
    if (!ok) problems.push(name);
  }
  if (!chrome) {
    problems.push('chrome');
    report.browser_error = browserConfig.missingChromeMessage();
  }
  if (launch && !problems.length && chrome) {
    const versions = platforms.binaryStatus(chrome) as Rec & { ok?: boolean };
    report.browser_versions = versions;
    if (!versions.ok) problems.push('请查看 browser_versions');
  }
  if (launch && !problems.length) {
    const browserLaunch = await launchCheck();
    report.browser_launch = browserLaunch;
    for (const [engine, result] of Object.entries(browserLaunch)) {
      if (result !== 'ok') problems.push(`${engine} 浏览器`);
    }
  }
  report.ok = problems.length === 0;
  if (problems.length) {
    report.missing = problems;
    report.hint = '请使用匹配系统和 CPU 的完整包；Linux / UOS 先运行 sh setup-linux.sh；缺失的部分不会联网下载';
  }
  return report;
}

function inputJson(args: CliArgs): unknown {
  return commandInput.readJsonInput(String(args.file ?? ''), args as Parameters<typeof commandInput.readJsonInput>[1], readAllStdin);
}

function parseBatchSteps(args: CliArgs, fileArg: string | null | undefined, inlineJson: string | null | undefined, label: string, suffix = ''): unknown[] {
  let payload: unknown;
  if (fileArg) {
    payload = commandInput.readJsonInput(fileArg, args as Parameters<typeof commandInput.readJsonInput>[1], readAllStdin);
  } else if (inlineJson) {
    try {
      payload = JSON.parse(inlineJson);
    } catch (error) {
      throw new Error(`${label} JSON 解析失败：${errMsg(error)}${suffix}`);
    }
  } else {
    throw new Error(`${label} 需要 --file <步骤.json|-> 或内联 JSON 数组${suffix}`);
  }
  if (!Array.isArray(payload)) throw new Error(`${label} 输入必须是 JSON 数组${suffix}`);
  return payload;
}

function dispatchProject(args: CliArgs): CliResult {
  const action = args.action ?? null;
  if (action === 'create') {
    let created = projects.createProject(String(args.name ?? ''), String(args.url ?? ''), args.category as Parameters<typeof projects.createProject>[2], (args.id ?? null) as Parameters<typeof projects.createProject>[3]) as Rec;
    const initFields: Rec = {};
    if (args.timeout !== undefined && args.timeout !== null) initFields.timeout_seconds = args.timeout;
    if (args.page_load !== undefined && args.page_load !== null) initFields.page_load_seconds = args.page_load;
    if (args.insecure_tls !== undefined && args.insecure_tls !== null) initFields.ignore_https_errors = args.insecure_tls === 'on';
    if (Object.keys(initFields).length && created?.id) {
      created = projects.updateProject(String(created.id), initFields) as Rec;
    }
    return [{ created }, 0];
  }
  if (action === 'list') return [{ projects: projects.listProjects() }, 0];
  if (action === 'show') return [projects.getProject(String(args.project ?? '')), 0];
  const fields: Rec = {};
  for (const [argKey, fieldKey] of PROJECT_FIELD_MAP) {
    if (args[argKey] !== undefined && args[argKey] !== null) fields[fieldKey] = args[argKey];
  }
  if (args.environments) fields.environments = commandInput.readJsonInput(String(args.environments), args as Parameters<typeof commandInput.readJsonInput>[1], readAllStdin);
  if (args.insecure_tls !== undefined && args.insecure_tls !== null) fields.ignore_https_errors = args.insecure_tls === 'on';
  return [projects.updateProject(String(args.project ?? ''), fields), 0];
}

function dispatchContext(args: CliArgs): CliResult {
  const rawPrd = (args.source_doc ?? args.prd ?? null) as string | null;
  const prdPath = rawPrd ? commandInput.resolveInput(rawPrd, commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0])) : null;
  return [contextService.resolveContext(String(args.project ?? ''), {
    limit: args.limit,
    cursor: (args.cursor ?? null) as Parameters<typeof contextService.resolveContext>[1] extends { cursor?: infer C } ? C : never,
    allItems: Boolean(args.all_items),
    knowledgeLimit: args.knowledge_limit,
    knowledgeCursor: (args.knowledge_cursor ?? null) as Parameters<typeof contextService.resolveContext>[1] extends { knowledgeCursor?: infer C } ? C : never,
    prompt: String(args.requirement ?? args.prompt ?? ''),
    prdPath: prdPath ?? undefined,
  } as Parameters<typeof contextService.resolveContext>[1]), 0];
}

export async function waitForRun(runId: string, deadlineMs: number): Promise<[Rec, boolean]> {
  let lastRecover = performance.now();
  let finishedSince: number | null = null;
  let recoveredOnFinish = false;
  while (true) {
    const run = database.one('SELECT * FROM runs WHERE id = ?', [runId] as unknown as Parameters<typeof database.one>[1]) as Rec | null | undefined;
    if (!run) throw new Error('运行不存在');
    const now = performance.now();
    let promptRecover = false;
    if (database.FINISHED.includes(String(run.status))) {
      const receipt = candidatePublication.receipt(runId);
      if (receipt === null || receipt.complete) return [run, false];
      if (finishedSince === null) {
        finishedSince = now;
      } else if (!recoveredOnFinish && now - finishedSince >= 1500) {
        promptRecover = true;
        recoveredOnFinish = true;
      }
    }
    if (now >= deadlineMs) return [run, true];
    const inFinishGrace = finishedSince !== null && now - finishedSince < 1500;
    if (promptRecover || (!inFinishGrace && now - lastRecover >= 5000)) {
      await runner.recoverRuns();
      lastRecover = now;
      if (promptRecover) {
        const receipt = candidatePublication.receipt(runId);
        if (receipt === null || receipt.complete) return [run, false];
      }
    }
    await delay(Math.min(300, Math.max(50, deadlineMs - now)));
  }
}

export async function settleRuns(target: Rec, waitSeconds: unknown, { assignAll = false, ensureReport = false } = {}): Promise<number> {
  const runIds = Array.isArray(target.run_ids) ? (target.run_ids as string[]) : [];
  if (!runIds.length) {
    return settledExitCode([], target.publication ?? target, false);
  }
  const deadlineMs = performance.now() + Math.max(0, Number(waitSeconds)) * 1000;
  let timedOut = false;
  const runsOut: Rec[] = [];
  const lastIndex = runIds.length - 1;
  for (const [idx, runId] of runIds.entries()) {
    const [run, oneTimeout] = await waitForRun(runId, deadlineMs);
    timedOut = timedOut || oneTimeout;
    if (!oneTimeout && run && database.FINISHED.includes(String(run.status))) {
      try {
        for (const [, , folder] of candidatePublication.designBindings(run as Parameters<typeof candidatePublication.designBindings>[0])) {
          if (folder) plan.sync({ quiet: true, folder: String(folder), runId: String(run.id) });
        }
      } catch {
        // Worker sync handles non-plan runs; ignore unmapped folders.
      }
    }
    const pubRun = await runner.publicRun(run as Parameters<typeof runner.publicRun>[0]) as Rec;
    if (ensureReport && idx === lastIndex) {
      try {
        pubRun.test_report = !oneTimeout ? taskReports.forRun(runId) : taskReports.get(`run_${runId}`);
      } catch (error) {
        pubRun.test_report = { status: 'unavailable', reason: errMsg(error) };
      }
    }
    runsOut.push(runSummary(pubRun, { brief: true }));
  }
  target.runs = runsOut;
  const lastRunId = runIds[lastIndex] ?? '';
  const pub = candidatePublication.receipt(lastRunId) as Rec | null;
  if (pub !== null) {
    if (assignAll) Object.assign(target, pub);
    target.status = pub.status ?? target.status;
    target.published_ids = [...(Array.isArray(pub.published_ids) ? pub.published_ids : [])];
    target.unpublished = { ...(pub.unpublished && typeof pub.unpublished === 'object' ? (pub.unpublished as Rec) : {}) };
    target.publication = pub;
  } else {
    target.publication ??= null;
    target.published_ids ??= [];
    target.unpublished ??= {};
  }
  target.timed_out = timedOut;
  return settledExitCode(runsOut, pub ?? target, timedOut);
}

async function dispatchCase(args: CliArgs): Promise<CliResult> {
  const payload = inputJson(args);
  if (Array.isArray(payload)) {
    if (!payload.length) throw new Error('批量用例输入必须是非空 JSON 数组');
    if (args.plan || args.update_case_id || args.update_expected) {
      throw new Error(
        '批量提交 JSON 数组时不能使用顶层 --plan / --update / --update-expected，'
        + '请在数组内每条用例对象中分别设置 "plan"、"update" 或 "update_expected"',
      );
    }
  } else if (!payload || typeof payload !== 'object') {
    throw new Error('用例输入必须是 JSON 对象或非空 JSON 数组');
  }
  const caseSubmission = await import('./case-submission.mts');
  const result = await caseSubmission.submit(String(args.project ?? ''), payload as Parameters<typeof caseSubmission.submit>[1], {
    planCase: (args.plan ?? null) as string | null,
    updateCaseId: (args.update_case_id ?? null) as string | null,
    updateExpected: Boolean(args.update_expected),
    headed: args.headless ? false : (args.headed ? true : null),
    waitSeconds: null,
  } as Parameters<typeof caseSubmission.submit>[2]) as Rec;
  const code = args.wait !== null && args.wait !== undefined ? await settleRuns(result, args.wait) : 0;
  return [result, code];
}

function dispatchCases(args: CliArgs): CliResult {
  if (args.case_id) return [contextService.getCase(String(args.project ?? ''), String(args.case_id)), 0];
  return [contextService.cases(String(args.project ?? ''), {
    limit: args.limit,
    cursor: (args.cursor ?? null) as string | null,
    allItems: Boolean(args.all_items),
    kind: (args.kind ?? null) as string | null,
    module: (args.module ?? null) as string | null,
    requirement: (args.requirement ?? null) as string | null,
    query: String(args.query || ''),
  } as Parameters<typeof contextService.cases>[1]), 0];
}

async function dispatchDelete(args: CliArgs): Promise<CliResult> {
  const { deleteCasesPayload, deleteRunsPayload } = await import('./server/app.mts');
  const caseIds = Array.isArray(args.case_ids) ? (args.case_ids as string[]) : [];
  const runIds = Array.isArray(args.run_ids) ? (args.run_ids as string[]) : [];
  const result = args.action === 'case'
    ? deleteCasesPayload(caseIds.map((caseId) => ({ project_id: String(args.project ?? ''), case_id: caseId })))
    : deleteRunsPayload(runIds);
  const errors = Array.isArray((result as Rec).errors) ? ((result as Rec).errors as unknown[]) : [];
  return [result, errors.length ? 2 : 0];
}

async function dispatchKnowledge(args: CliArgs): Promise<CliResult> {
  const projectId = String(args.project ?? '');
  if (args.action === 'toc') {
    return [knowledgeFiles.toc(projectId, (args.file ?? null) as Parameters<typeof knowledgeFiles.toc>[1]), 0];
  }
  if (args.action === 'read') {
    return [contextService.readKnowledge(projectId, String(args.file ?? ''), {
      offset: args.offset,
      length: args.length,
      contentRevision: (args.revision ?? null) as string | null,
      allItems: Boolean(args.all_items),
      sectionId: (args.section ?? null) as string | null,
      heading: (args.heading ?? null) as string | null,
    } as Parameters<typeof contextService.readKnowledge>[2]), 0];
  }
  if (args.action === 'list') {
    return [contextService.knowledge(projectId, {
      limit: args.limit,
      cursor: (args.cursor ?? null) as string | null,
      allItems: Boolean(args.all_items),
      query: String(args.query || ''),
    } as Parameters<typeof contextService.knowledge>[1]), 0];
  }
  if (args.action === 'write') {
    const content = args.file === '-'
      ? readAllStdin()
      : commandInput.readTextAuto(commandInput.resolveInput(String(args.file ?? ''), commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0])));
    const path = String(args.path).replace(/^knowledge\//, '');
    let revision = (args.revision ?? null) as string | null;
    if (revision === null && isFile(knowledgeFiles.filePath(projectId, path))) {
      revision = (contextService.readKnowledge(projectId, `knowledge/${path}`, { length: 1 }) as Rec).content_revision as string | null;
    }
    return [await knowledgeFiles.write(projectId, path, content, revision as Parameters<typeof knowledgeFiles.write>[3]), 0];
  }
  return [knowledgeFiles.search(projectId, String(args.keyword ?? ''), { limit: args.limit }), 0];
}

async function dispatchFailureContext(args: CliArgs): Promise<CliResult> {
  const failureContext = await import('./failure-context.mts');
  return [failureContext.read(String(args.project ?? ''), {
    runId: args.run as string | undefined,
    executionAttemptId: args.execution_attempt as string | undefined,
    caseId: args.case_id as string | undefined,
  } as Parameters<typeof failureContext.read>[1]), 0];
}

async function dispatchSchedule(args: CliArgs): Promise<CliResult> {
  const jobs = await import('./server/jobs.mts');
  const scheduler = await import('./server/scheduler.mts');
  if (args.action === 'list') {
    return [scheduler.page((args.projects ?? null) as Parameters<typeof scheduler.page>[0], { offset: args.offset, limit: args.limit, allItems: Boolean(args.all_items) }), 0];
  }
  if (args.action === 'create') {
    const spec = inputJson(args) as Rec;
    spec.host ??= process.env.AUTOSKILL_HOST || 'generic';
    spec.host_session_id ??= process.env.AUTOSKILL_HOST_SESSION_ID || '';
    return [{ ...scheduler.create(spec as Parameters<typeof scheduler.create>[0]), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  if (args.action === 'update') {
    return [{ ...scheduler.update(String(args.task ?? ''), inputJson(args) as Parameters<typeof scheduler.update>[1]), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  if (args.action === 'pause' || args.action === 'resume') {
    const result = scheduler.setEnabled(String(args.task ?? ''), args.action === 'resume', { expectedRevision: (args.expected_revision ?? null) as string | null } as Parameters<typeof scheduler.setEnabled>[2]);
    return [{ ...result, ...(args.action === 'resume' ? { queue_dispatcher: jobs.ensureWorker() } : {}) }, 0];
  }
  if (args.action === 'delete') {
    scheduler.deleteTask(String(args.task ?? ''));
    return [{ deleted: args.task }, 0];
  }
  if (args.action === 'run') {
    return [{ ...(await scheduler.runNow(String(args.task ?? ''), { idempotencyKey: (args.idempotency_key ?? null) as string | null } as Parameters<typeof scheduler.runNow>[1])), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  return [scheduler.get(String(args.task ?? '')), 0];
}

function dispatchData(args: CliArgs): CliResult {
  const base = commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]);
  if (args.action === 'status') return [dataStore.status(), 0];
  if (args.action === 'import') {
    const srcArg = String(args.source ?? '');
    const source = commandInput.resolveInput(srcArg, base);
    const original = resolve(base, paths.expandHome(srcArg));
    const target = args.target ? resolve(base, paths.expandHome(String(args.target))) : null;
    return [dataStore.importData(source, target as Parameters<typeof dataStore.importData>[1], (resolve(source) !== original ? { originalSource: original } : {}) as Parameters<typeof dataStore.importData>[2]), 0];
  }
  return [dataStore.exportData((args.destination ? resolve(base, paths.expandHome(String(args.destination))) : null) as Parameters<typeof dataStore.exportData>[0]), 0];
}

function dispatchSecret(args: CliArgs): CliResult {
  if (args.action === 'set') {
    secrets.setSecret(String(args.name ?? ''), readSecretValue(args));
    return [{ saved: args.name, note: '已明文保存在本机；普通分享包仅在选择携带凭据时包含，完整包会包含凭据与保存的登录态' }, 0];
  }
  if (args.action === 'delete') {
    secrets.deleteSecret(String(args.name ?? ''));
    return [{ deleted: args.name }, 0];
  }
  return [{ secrets: secrets.names() }, 0];
}

async function dispatchReport(args: CliArgs): Promise<CliResult> {
  const reporting = await import('./reporting.mts');
  let sheet: unknown = null;
  if (args.full) {
    try { sheet = plan.show({ projectId: String(args.project ?? '') }); }
    catch (error) {
      if (!errMsg(error).includes('还没有用例表')) throw error;
    }
  }
  const result = reporting.build(String(args.project ?? ''), (args.out ?? null) as string | null, { allowPartial: Boolean(args.allow_partial), sheet: sheet as Parameters<typeof reporting.build>[2] extends { sheet?: infer S } ? S : never }) as Rec;
  const scope = result.scope && typeof result.scope === 'object' ? (result.scope as Rec) : null;
  if (args.full && !scope?.complete) {
    result.next_action = '检查 plan coverage、plan show --strict 以及 scope.incomplete_ids，补充未覆盖项或交付部分结果';
    return [result, 1];
  }
  return [result, 0];
}

async function dispatchTaskReport(args: CliArgs): Promise<CliResult> {
  const reportId = String(args.report_id ?? '');
  const result = (args.retry ? taskReports.retry(reportId) : taskReports.get(reportId)) as Rec;
  const deliveryDir = (args.deliver_to || paths.deliveryDir()) as string | null | undefined;
  if (deliveryDir !== null && deliveryDir !== undefined) {
    const deliverables = await import('./deliverables.mts');
    result.delivery = await deliverables.reportReceipt(String(result.project_id ?? ''), String(result.report_id ?? ''), {
      workbookPath: result.excel as string | undefined,
      briefPath: result.markdown as string | undefined,
      bugsPath: result.bugs as string | undefined,
      requirement: String(args.requirement || result.requirement || ''),
      force: Boolean(args.overwrite_delivery),
      deliveryDir,
    } as unknown as Parameters<typeof deliverables.reportReceipt>[2]);
  }
  return [result, result.status === 'failed' ? 2 : 0];
}

async function dispatchPack(args: CliArgs): Promise<CliResult> {
  const share = await import('./share.mts');
  const projectList = Array.isArray(args.projects) && args.projects.length ? (args.projects as string[]) : null;
  return [args.full ? share.packFull((args.out ?? null) as Parameters<typeof share.packFull>[0]) : share.pack((args.out ?? null) as Parameters<typeof share.pack>[0], projectList as Parameters<typeof share.pack>[1]), 0];
}

async function dispatchSettings(args: CliArgs): Promise<CliResult> {
  if (args.browser) {
    const ws = await import('./workspace-settings.mts');
    ws.saveSettings({ browser: String(args.browser) });
  }
  return [{ browser: browserConfig.browserInfo() }, 0];
}

async function dispatchQa(args: CliArgs): Promise<CliResult> {
  if (args.action === 'start') {
    return [await qaCli.start(String(args.project ?? ''), {
      planCase: (args.plan ?? null) as string | null,
      noLogin: Boolean(args.no_login),
      explicitHeaded: Boolean(args.headed),
    } as Parameters<typeof qaCli.start>[1]), 0];
  }
  if (args.action === 'find') return [await qaCli.find(args.terms as Parameters<typeof qaCli.find>[0]), 0];
  if (args.action === 'probe') return [await qaCli.probe(args.terms as Parameters<typeof qaCli.probe>[0]), 0];
  if (args.action === 'act') {
    return [await qaCli.act({
      click: (args.click ?? null) as string | null,
      fill: (args.fill ?? null) as string | null,
      value: (args.value ?? null) as string | null,
      press: (args.press ?? null) as string | null,
      openUrl: (args.open_url ?? null) as string | null,
      includeSnapshot: Boolean(args.snapshot),
    } as Parameters<typeof qaCli.act>[0]), 0];
  }
  if (args.action === 'batch') {
    const payload = parseBatchSteps(args, args.file, args.steps as string | undefined, 'qa batch');
    const delta = Boolean(args.delta);
    return await qaCli.batch(payload as Parameters<typeof qaCli.batch>[0], { includeSnapshot: Boolean(args.snapshot || delta), delta });
  }
  if (args.action === 'verify') {
    const res = await qaCli.verify({
      contains: args.contains as string | undefined,
      target: String(args.target ?? 'body'),
      screenshot: (args.screenshot ?? null) as string | null,
    } as Parameters<typeof qaCli.verify>[0]) as Rec;
    return [res, (res.passed ?? true) ? 0 : 1];
  }
  if (args.action === 'finish') {
    const summary = await qaCli.finish({
      design: args.design as Parameters<typeof qaCli.finish>[0] extends { design?: infer D } ? D : never,
      title: String(args.title ?? ''),
      module: String(args.module || ''),
      category: String(args.category || ''),
      planCase: (args.plan_case ?? null) as string | null,
      wait: Boolean(args.wait),
    } as Parameters<typeof qaCli.finish>[0]) as Rec;
    const code = args.wait
      ? settledExitCode(summary.runs, summary.publication ?? summary, Boolean(summary.timed_out))
      : 0;
    return [summary, code];
  }
  throw new Error(`未知 qa 子命令：${String(args.action)}`);
}

async function dispatchPlan(args: CliArgs): Promise<CliResult> {
  const action = args.action ?? null;
  if (action === 'write') {
    const payload = inputJson(args);
    const normalized = coverage.normalizeDesign(payload as Parameters<typeof coverage.normalizeDesign>[0], { strictStructure: true }) as unknown as Rec;
    if (args.expected_cases !== null && args.expected_cases !== undefined) {
      plan.validateCaseCount(normalized.cases as Parameters<typeof plan.validateCaseCount>[0], args.expected_cases);
      initializeWorkspace();
    }
    const rawSourceDoc = (args.source_doc ?? args.prd ?? null) as string | null;
    const sourceDoc = rawSourceDoc
      ? commandInput.resolveInput(rawSourceDoc, commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]))
      : null;
    const written = plan.write(String(args.project ?? ''), payload as Parameters<typeof plan.write>[1], {
      delivery: !args.draft_markdown,
      sourceDoc,
      prdPath: sourceDoc,
      requirement: (args.requirement ?? null) as string | null,
      strictStructure: true,
    } as Parameters<typeof plan.write>[2]) as Rec;
    if (args.draft_markdown) {
      const draft = join(String(written.skill ?? ''), '用例草稿.md');
      const rows = (plan.show({ recording: true }).cases ?? []) as Rec[];
      const parts = [`# ${String(args.requirement || args.project || '')}`];
      for (const row of rows) {
        parts.push(
          `## ${String(row.id)} ${String(row.title)}`,
          `前置条件  ${String(row.preconditions || '')}`,
          `执行步骤\n\n${String(row.steps || '')}`,
          `预期结果  ${String(row.expected || '')}`,
        );
      }
      writeFileSync(draft, `${parts.join('\n\n')}\n`, 'utf8');
      const caseIds = rows.map((row) => String(row.id));
      const firstId = caseIds[0] || '';
      written.draft_markdown = draft;
      written.case_ids = caseIds;
      written.next_command = firstId ? `autoskill --session "${taskContext.sessionId()}" qa start ${String(args.project ?? '')} --plan ${firstId} --no-login` : '';
      written.next = '将 case_ids 中的原编号传给 record start --plan，最终交付报告中的 Excel。';
    } else {
      const deliveryDir = (args.deliver_to || paths.deliveryDir()) as string | null | undefined;
      if (deliveryDir !== null && deliveryDir !== undefined) {
        const deliverables = await import('./deliverables.mts');
        written.delivery = await deliverables.planReceipt(String(args.project ?? ''), {
          sourcePath: (written.delivery_excel || written.excel) as string | undefined,
          requirement: String(args.requirement || ''),
          force: Boolean(args.overwrite_delivery),
          deliveryDir,
        } as unknown as Parameters<typeof deliverables.planReceipt>[1]);
      }
    }
    return [written, 0];
  }
  if (action === 'append') {
    const payload = inputJson(args);
    const rawSourceDoc = (args.source_doc ?? args.prd ?? null) as string | null;
    const sourceDoc = rawSourceDoc
      ? commandInput.resolveInput(rawSourceDoc, commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]))
      : null;
    const appended = plan.append(String(args.project ?? ''), payload as Parameters<typeof plan.append>[1], {
      delivery: true,
      sourceDoc,
      prdPath: sourceDoc,
      requirement: (args.requirement ?? null) as string | null,
      strictStructure: true,
    } as Parameters<typeof plan.append>[2]) as Rec;
    const deliveryDir = (args.deliver_to || paths.deliveryDir()) as string | null | undefined;
    if (deliveryDir !== null && deliveryDir !== undefined) {
      const deliverables = await import('./deliverables.mts');
      appended.delivery = await deliverables.planReceipt(String(args.project ?? ''), {
        sourcePath: (appended.delivery_excel || appended.excel) as string | undefined,
        requirement: String(args.requirement || appended.requirement || ''),
        force: Boolean(args.overwrite_delivery),
        deliveryDir,
      } as unknown as Parameters<typeof deliverables.planReceipt>[1]);
    }
    return [appended, 0];
  }
  if (action === 'retest') {
    const projId = String((projects.getProject(String(args.project ?? '')) as Rec).id ?? '');
    return [planExecution.retest(projId, {
      taskId: (args.task_id ?? null) as string | null,
      requirement: (args.requirement ?? null) as string | null,
      caseIds: (args.case ?? null) as string[] | null,
    }), 0];
  }
  if (action === 'mark') {
    const proj = args.project ? String((projects.getProject(String(args.project)) as Rec).id ?? '') : null;
    return [plan.mark(String(args.case ?? ''), String(args.status ?? ''), String(args.note || ''), { manual: Boolean(args.manual), projectId: proj } as Parameters<typeof plan.mark>[3]), 0];
  }
  if (action === 'link') {
    const shown = plan.show() as Rec;
    const shownProject = String(shown.project ?? '');
    const view = casePlans.get(shownProject, String(taskContext.sessionId() || ''));
    if (view.task_id !== shown.task_id || resolve(view.folder) !== resolve(String(shown.skill ?? ''))) {
      throw new Error('当前会话设计表已变化，请重新读取 plan show 后关联');
    }
    const linked = casePlans.link(shownProject, String(args.case ?? ''), String(args.replay_case ?? ''), {
      session: view.session,
      expectedRevision: view.revision,
    });
    return [{
      case: args.case,
      replay: `${shownProject}/${String(args.replay_case ?? '')}`,
      task_id: shown.task_id,
      delivery_excel: shown.delivery_excel,
      revision: linked.revision,
      next: `autoskill run ${shownProject} --case ${String(args.replay_case ?? '')} 回放后，真实结果会写回本次用例表；继续使用同一 --session`,
    }, 0];
  }
  if (action === 'sync') return [plan.sync(), 0];
  if (action === 'coverage') {
    const proj = args.project ? String((projects.getProject(String(args.project)) as Rec).id ?? '') : null;
    const raw = plan.checkCoverage(proj as Parameters<typeof plan.checkCoverage>[0]) as Rec;
    if (!args.brief) return [raw, 0];
    const cov = raw.coverage && typeof raw.coverage === 'object' ? (raw.coverage as Rec) : {};
    const counts = cov.counts && typeof cov.counts === 'object' ? (cov.counts as Rec) : {};
    const engineMetrics = cov.metrics && typeof cov.metrics === 'object' ? (cov.metrics as Rec) : {};
    const summary = cov.summary && typeof cov.summary === 'object' ? (cov.summary as Rec) : {};
    const gapsObj = cov.gaps && typeof cov.gaps === 'object' && !Array.isArray(cov.gaps)
      ? (cov.gaps as Rec)
      : null;
    const rawGaps = Array.isArray(cov.gaps)
      ? cov.gaps
      : (gapsObj && Array.isArray(gapsObj.items)
        ? gapsObj.items
        : (Array.isArray(raw.gaps) ? raw.gaps : []));
    const gapsTotal = typeof gapsObj?.total === 'number' ? gapsObj.total : rawGaps.length;
    const gaps = rawGaps.slice(0, 20);
    const warnings = Array.isArray(raw.coverage_warnings)
      ? raw.coverage_warnings
      : (Array.isArray(cov.warnings) ? cov.warnings : []);
    const verdict = cov.passed === true
      ? 'pass'
      : (cov.measured === false ? 'unmeasured' : 'incomplete');
    const passRateObj = cov.pass_rate && typeof cov.pass_rate === 'object'
      ? (cov.pass_rate as Rec)
      : null;
    const passRate = passRateObj ? (passRateObj.rate ?? null) : (cov.pass_rate ?? null);
    const metricsPayload: Rec = Object.keys(summary).length > 0
      ? summary
      : {
          feature_coverage: cov.feature_coverage ?? null,
          scenario_coverage: cov.scenario_coverage ?? null,
          control_attribution: cov.control_attribution ?? null,
          pass_rate: passRate,
          features_total: counts.features_total ?? null,
          features_in_scope: counts.features_in_scope ?? null,
          features_covered: counts.features_covered ?? null,
          scenarios_declared: counts.scenarios_declared ?? null,
          scenarios_missing_required: counts.scenarios_missing_required ?? null,
          scenarios_in_scope: counts.scenarios_in_scope ?? null,
          scenarios_covered: counts.scenarios_covered ?? null,
          controls_observed: counts.controls_observed ?? null,
          controls_attributed: counts.controls_attributed ?? null,
          out_of_scope: counts.out_of_scope ?? null,
          gap_count: gapsTotal,
          ...(Object.keys(engineMetrics).length > 0 ? { engine_metrics: engineMetrics } : {}),
        };
    return [{
      project: raw.project ?? proj,
      has_structure: Boolean(raw.has_structure),
      brief: true,
      verdict,
      measured: cov.measured !== false,
      passed: cov.passed === true,
      feature_coverage: cov.feature_coverage ?? null,
      scenario_coverage: cov.scenario_coverage ?? null,
      control_attribution: cov.control_attribution ?? null,
      pass_rate: passRate,
      counts,
      metrics: metricsPayload,
      gaps_total: gapsTotal,
      ...(gapsObj?.by_priority_counts ? { gaps_by_priority: gapsObj.by_priority_counts } : {}),
      ...(gapsObj?.by_category_counts ? { gaps_by_category: gapsObj.by_category_counts } : {}),
      gaps,
      warnings,
    }, 0];
  }
  const proj = args.project ? String((projects.getProject(String(args.project)) as Rec).id ?? '') : null;
  const shown = plan.show({ projectId: proj, taskId: (args.task_id ?? null) as string | null } as Parameters<typeof plan.show>[0]) as Rec;
  return [shown, args.strict && !shown.can_claim_done ? 1 : 0];
}

async function dispatchImport(args: CliArgs): Promise<CliResult> {
  const share = await import('./share.mts');
  const result = share.importPack(commandInput.resolveInput(String(args.file ?? ''), commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0])), { overwrite: Boolean(args.overwrite) }) as Rec;
  const errors = Array.isArray(result.errors) ? result.errors : [];
  return [result, errors.length ? 2 : 0];
}

function dispatchLogs(args: CliArgs): CliResult {
  return [runtimeLog.readEntries({
    tail: args.tail,
    level: (args.level ?? null) as string | null,
    category: (args.category ?? null) as string | null,
    runId: (args.run_id ?? null) as string | null,
    projectId: (args.project_id ?? null) as string | null,
    sessionId: (args.session_filter ?? null) as string | null,
    since: (args.since ?? null) as string | null,
  }), 0];
}

async function dispatchDemo(args: CliArgs): Promise<CliResult> {
  const demo = await import('./demo.mts');
  return [{
    installed: demo.install(args.url as Parameters<typeof demo.install>[0]),
    start_demo_site: 'node examples/ticket-desk/server.mjs --port 8790（在 Skill 目录下）',
  }, 0];
}

async function dispatchDoctor(args: CliArgs): Promise<CliResult> {
  const report = await doctor(Boolean(args.launch));
  return [report, report.ok ? 0 : 1];
}

function dispatchVerify(): CliResult {
  const report = verify();
  return [report, report.ok ? 0 : 1];
}

async function dispatchCaptcha(args: CliArgs): Promise<CliResult> {
  const { solve } = await import('./captcha.mts');
  const filePath = commandInput.resolveInput(String(args.file ?? ''), commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]));
  if (!isFile(filePath)) throw new Error(`验证码图片不存在：${String(args.file ?? '')}`);
  return [{ text: await solve(readFileSync(filePath)) }, 0];
}

async function dispatchExport(args: CliArgs): Promise<CliResult> {
  if (args.action === 'postman') return [exportPostman(String(args.project ?? ''), (args.out ?? null) as string | null), 0];
  const codegen = await import('./replay/codegen.mts');
  return [await codegen.exportScripts(String(args.project ?? ''), (args.out ?? null) as string | null), 0];
}

async function dispatchDashboard(args: CliArgs): Promise<CliResult> {
  const server = await import('./server/app.mts');
  await server.serve((args.port ?? null) as Parameters<typeof server.serve>[0], { role: (args.role ?? null) as string | null, host: (args.host ?? null) as string | null } as Parameters<typeof server.serve>[1]);
  return [{ stopped: true }, 0];
}

async function dispatchCandidateRun(args: CliArgs): Promise<CliResult> {
  if (args.mode || args.pool || args.parallel != null) throw new Error('候选验真使用已录制路径，入库后可选择回放模式和账号池');
  const task = candidatePublication.read(String(args.candidate ?? '')) as Rec;
  if (task.project_id !== args.project) throw new Error('候选任务属于其他项目');
  const taskCases = Array.isArray(task.cases) ? (task.cases as Rec[]) : [];
  const taskIds = new Set(taskCases.map((c) => String(c.id)));
  const argCases = Array.isArray(args.cases) ? (args.cases as string[]) : null;
  if (argCases?.some((id) => !taskIds.has(id))) throw new Error('选择包含不在当前候选任务中的用例');
  const selected = taskCases
    .filter((c) => (!args.kind || c.kind === args.kind) && (!argCases?.length || argCases.includes(String(c.id))))
    .map((c) => String(c.id));
  if (!selected.length) throw new Error('没有符合条件的候选用例');
  const queued = await candidatePublication.queue(String(args.candidate ?? ''), {
    caseIds: selected,
    engine: String(args.engine ?? ''),
    apiOnly: Boolean(args.api_only),
    inputs: args.file ? inputJson(args) : null,
    start: Boolean(args.async),
  } as Parameters<typeof candidatePublication.queue>[1]) as Rec;
  if (args.async) {
    return [{
      ...queued,
      ...(queued.run_id ? { next: `autoskill run-status ${String(queued.run_id)} --wait 60 --brief` } : {}),
    }, 0];
  }
  const completed: Rec[] = [];
  const queuedRunIds = Array.isArray(queued.run_ids) ? (queued.run_ids as string[]) : [];
  for (const runId of queuedRunIds) completed.push(await executeOrAwaitRun(runId));
  const result: Rec = { ...queued, runs: completed.map((run) => runSummary(run)) };
  if (completed.length) {
    const last = completed[completed.length - 1] as Rec;
    const receipt = (candidatePublication.receipt(String(last.id)) || {}) as Rec;
    Object.assign(result, receipt, { publication: receipt });
  }
  return [result, settledExitCode(result.runs, result.publication ?? result, false)];
}

async function executeOrAwaitRun(runId: string, forceLogin = false): Promise<Rec> {
  try {
    return await runner.execute(runId, forceLogin) as Rec;
  } catch (error: unknown) {
    // Another executor (e.g., background jobs worker) already holds exec-<runId>.lock; wait for it to finish.
    if (!/正在执行中/.test(errMsg(error))) throw error;
    const waitSeconds = Math.max(10, Number(process.env.AUTOSKILL_RUN_WAIT_SECONDS) || 600);
    const [settled] = await waitForRun(runId, performance.now() + waitSeconds * 1000);
    return await runner.publicRun(settled as Parameters<typeof runner.publicRun>[0]) as Rec;
  }
}

async function dispatchExecution(args: CliArgs): Promise<CliResult> {
  if (args.command === 'run' && args.candidate) return dispatchCandidateRun(args);
  let run: Rec;
  let finalRun: Rec;
  const projectId = String(args.project ?? '');
  if (args.command === 'login') {
    const auth = projects.auth(projectId) as Rec;
    const chosen = ['ui_case', 'api_case'].map((k) => auth[k]).filter((v): v is string => Boolean(v));
    if (!chosen.length) {
      throw new Error(`项目还没有登录用例；用 autoskill record start ${projectId} --as-login 录制一次登录`);
    }
    run = await runner.create(projectId, chosen, 'playwright', { trigger: 'login', forceLogin: Boolean(args.force) }) as Rec;
    finalRun = await executeOrAwaitRun(String(run.id), Boolean(args.force));
  } else {
    const argCases = Array.isArray(args.cases) ? (args.cases as string[]) : null;
    let chosen: string[] | null = argCases;
    if (args.kind) {
      const cases = projects.cases(projectId) as Rec[];
      const activeIds = new Set(cases.map((c) => String(c.id)));
      const missing = (argCases ?? []).filter((id) => !activeIds.has(id));
      if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
      const pool = cases.filter((c) => c.kind === args.kind && ir.is_replayable(c as Parameters<typeof ir.is_replayable>[0]));
      chosen = pool.filter((c) => !argCases?.length || argCases.includes(String(c.id))).map((c) => String(c.id));
      if (!chosen.length) throw new Error('没有符合条件的可回放用例');
    }
    const opts: Rec = {
      apiOnly: Boolean(args.api_only),
      inputs: args.file ? inputJson(args) : null,
      environmentId: (args.environment ?? null) as string | null,
      ...(args.account ? { accountId: args.account } : {}),
    };
    if (args.mode || args.pool || args.parallel != null) {
      if (args.api_only && args.mode && args.mode !== 'api') throw new Error('--api-only 不能和其他回放模式同时使用');
      if (Number(args.parallel ?? 0) > 1 && !args.async) throw new Error('并发任务请使用 --async 在后台执行');
      const { queueFlow } = await import('./flow.mts');
      const runs = await queueFlow(projectId, chosen as Parameters<typeof queueFlow>[1], String(args.engine ?? ''), {
        ...opts, mode: args.api_only ? 'api' : args.mode, pool: Boolean(args.pool), parallel: args.parallel ?? 1,
      } as Parameters<typeof queueFlow>[3]) as Rec[];
      run = runs[0] as Rec;
      if (runs.length > 1) {
        const worker = await (await import('./server/jobs.mts')).ensureWorker();
        return [{ batch_id: run.batch_id, run_ids: runs.map((r) => r.id), worker }, 0];
      }
    } else {
      run = await runner.create(projectId, chosen as Parameters<typeof runner.create>[1], String(args.engine ?? ''), opts as Parameters<typeof runner.create>[3]) as Rec;
    }
    if (args.async) {
      const jobsMod = await import('./server/jobs.mts');
      jobsMod.ensureWorker();
      const statusStr = String(run.status ?? '');
      return [{
        run_id: run.id,
        status: run.status,
        status_text: STATUS_TEXT[statusStr] ?? run.status,
        total: Number(run.total || 0),
        next: `autoskill run-status ${String(run.id)} --wait 60 --brief`,
      }, 0];
    }
    finalRun = await executeOrAwaitRun(String(run.id));
  }
  const summary = runSummary(finalRun);
  if (args.command === 'run') {
    const written = plan.sync({ quiet: true, runId: String(run.id) });
    if (written) summary.plan = written;
  }
  return [summary, finalRun.status === 'Pass' ? 0 : (finalRun.status === 'Fail' ? 1 : 2)];
}

export async function runStatus(runId: string, { wait = null, brief = false, ensureReport = false }: { wait?: number | null; brief?: boolean; ensureReport?: boolean } = {}): Promise<Rec> {
  let timedOut = false;
  let run: Rec | null | undefined;
  if (wait !== null && wait !== undefined) {
    [run, timedOut] = await waitForRun(runId, performance.now() + Math.max(0, Number(wait)) * 1000);
  } else {
    run = database.one('SELECT * FROM runs WHERE id = ?', [runId] as unknown as Parameters<typeof database.one>[1]) as Rec | null | undefined;
    if (!run) throw new Error('运行不存在');
  }
  const result = await runner.publicRun(run as Parameters<typeof runner.publicRun>[0]) as Rec;
  try {
    result.test_report = ensureReport && !timedOut
      ? taskReports.forRun(runId)
      : taskReports.get(`run_${runId}`);
  } catch (error) {
    result.test_report = { status: 'unavailable', reason: errMsg(error) };
  }
  const summary = runSummary(result, { brief });
  if (timedOut) summary.timed_out = true;
  return summary;
}

async function dispatchRunStatus(args: CliArgs): Promise<CliResult> {
  const wait = args.wait ?? null;
  const summary = await runStatus(String(args.run_id ?? ''), { wait, brief: Boolean(args.brief) });
  const code = wait !== null
    ? settledExitCode([summary], summary.publication, Boolean(summary.timed_out))
    : 0;
  return [summary, code];
}

async function dispatchSync(args: CliArgs): Promise<CliResult> {
  if (args.action === 'export') {
    const share = await import('./share.mts');
    const outPath = String(args.out ?? join(paths.localPath(), 'exports', `autoskill-sync-${Date.now()}.zip`));
    const projectList = Array.isArray(args.projects) && args.projects.length ? (args.projects as string[]) : null;
    const caseList = Array.isArray(args.cases) && args.cases.length ? (args.cases as string[]) : null;
    return [share.packSync(outPath, projectList as Parameters<typeof share.packSync>[1], {
      caseIds: caseList,
    }), 0];
  }
  const syncImport = await import('./sync-import.mts');
  if (args.action === 'scan') {
    const folder = paths.syncDir();
    return [folder ? syncImport.scan(folder) : { scanned: 0, imported: [], deferred: [], skipped: [], errors: [], directory: null }, 0];
  }
  if (args.action === 'status') return [syncImport.status(), 0];
  const source = commandInput.resolveInput(String(args.file ?? ''), commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]));
  const result = syncImport.importFile(source, { overwrite: Boolean(args.overwrite) }) as Rec;
  return [result, result.status === 'failed' ? 2 : 0];
}

function readBatchInvocation(args: CliArgs): { steps: unknown[]; includeSnapshot: boolean; delta: boolean } {
  const rest = (args.args ?? []).slice(1);
  let includeSnapshot = true;
  let delta = false;
  while (rest.length && (rest[0] === '--no-snapshot' || rest[0] === '--delta')) {
    const flag = rest.shift();
    if (flag === '--no-snapshot') includeSnapshot = false;
    else {
      delta = true;
      includeSnapshot = true;
    }
  }
  let fileArg: string | null = null;
  let inlineJson: string | null = null;
  if (rest[0] === '--file') {
    if (rest.length < 2) throw new Error('browser batch --file 缺少文件路径或 -');
    fileArg = rest[1] ?? null;
  } else if (rest[0]?.startsWith('--file=')) {
    fileArg = rest[0].slice('--file='.length);
  } else if (rest.length) {
    inlineJson = rest[0] ?? null;
  }
  return {
    steps: parseBatchSteps(args, fileArg, inlineJson, 'browser batch', BATCH_EXAMPLE),
    includeSnapshot,
    delta,
  };
}

async function dispatchRecording(args: CliArgs): Promise<CliResult> {
  const command = args.command;
  const action = args.action ?? null;
  if (command === 'record') {
    if (action === 'start') {
      return [await session.start(String(args.project ?? ''), {
        login: !args.no_login,
        asLogin: Boolean(args.as_login),
        url: (args.url ?? null) as string | null,
        reuse: (args.reuse ?? null) as string | null,
        planCase: (args.plan ?? null) as string | null,
      } as Parameters<typeof session.start>[1]), 0];
    }
    if (action === 'stop') {
      if (args.design !== undefined && args.design !== null) {
        try {
          assertNoPostHocDesign(args.design);
        } catch (err) {
          throw new session.RecordError(errMsg(err), { code: errCode(err) || 'POST_HOC_DESIGN_FORBIDDEN' });
        }
      }
      const curRec = session.current(false) as Rec | null;
      if (curRec && !curRec.as_login) {
        try {
          assertFormalRecordingStop({
            rec: curRec,
            startBoundCase: (curRec.plan_case_id || curRec.planned_case || null) as string | null,
            planCase: (args.plan ?? null) as string | null,
          });
        } catch (err) {
          throw new session.RecordError(errMsg(err), { code: errCode(err) || 'DESIGN_GATE_FAILED' });
        }
      }
      const summary = await session.stop(String(args.title ?? ''), {
        design: args.design,
        module: String(args.module || ''),
        category: String(args.category || ''),
        planCase: (args.plan ?? null) as string | null,
      } as Parameters<typeof session.stop>[1]) as Rec;
      const code = args.wait !== null && args.wait !== undefined
        ? await settleRuns(summary, args.wait, { assignAll: true })
        : 0;
      return [summary, code];
    }
    if (action === 'cancel') return [await session.cancel(), 0];
    if (action === 'undo') return [session.undo(), 0];
    return [session.status(), 0];
  }
  if (command === 'browser') {
    const rawArgs = args.args || [];
    const nonFlagArgs = rawArgs.filter((t) => t !== '--no-snapshot' && t !== '--delta');
    if (nonFlagArgs.length === 2 && nonFlagArgs[0] === 'snapshot' && nonFlagArgs[1] === '--help') {
      return [{ help: 'browser snapshot [-i] [-c] [--all] [-u] [-d <深度>] [-s <选择器>] [--delta | --full]' }, 0];
    }
    if (nonFlagArgs.length === 2 && nonFlagArgs[0] === 'diag' && nonFlagArgs[1] === '--help') {
      return [{ help: 'browser diag [--recent <N>]' }, 0];
    }
    if (nonFlagArgs[0] === 'diag') {
      const diagArgs = [...rawArgs];
      if (args.recent !== null && args.recent !== undefined && !diagArgs.includes('--recent') && !diagArgs.some((t) => String(t).startsWith('--recent='))) {
        diagArgs.push('--recent', String(args.recent));
      }
      return [await session.browser(diagArgs), 0];
    }
    if (rawArgs[0] === 'batch') {
      const { steps, includeSnapshot, delta } = readBatchInvocation(args);
      return await session.browserBatch(steps as Parameters<typeof session.browserBatch>[0], { includeSnapshot, delta });
    }
    return [await session.browser(rawArgs), 0];
  }
  const options: Rec = {
    ...(args.timeout !== null && args.timeout !== undefined ? { timeoutSeconds: args.timeout } : {}),
    ...(args.stable_for !== null && args.stable_for !== undefined ? { stableForSeconds: args.stable_for } : {}),
    ...(args.mode !== null && args.mode !== undefined ? { mode: args.mode } : {}),
    ...(args.from_json ? { transitionFrom: JSON.parse(String(args.from_json)) } : {}),
    ...(args.value_kind ? { valueKind: args.value_kind } : {}),
    ...(args.tolerance !== null && args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
    ...(args.pagination_json ? { pagination: JSON.parse(String(args.pagination_json)) } : {}),
    ...(args.variables_targets_json ? { variablesTargets: JSON.parse(String(args.variables_targets_json)) } : {}),
    ...(args.variables_json ? { variables: JSON.parse(String(args.variables_json)) } : {}),
  };
  const result = await session.check(
    String(args.kind ?? ''),
    (args.target ?? null) as string | null,
    (args.expected ?? null) as string | null,
    (args.attribute ?? null) as string | null,
    options as Parameters<typeof session.check>[4],
  ) as Rec;
  return [result, result.passed === false ? 1 : 0];
}

async function withAsyncSessionLock(callback: () => Promise<CliResult>, reportBusy: boolean): Promise<CliResult> {
  const root = paths.workspace();
  const maintFile = maintenancePath(root);
  const sessFile = namedLockPath('session', String(taskContext.sessionId() || ''), root);
  mkdirSync(dirname(maintFile), { recursive: true });
  mkdirSync(dirname(sessFile), { recursive: true });

  let maintRelease = tryLock(maintFile, false);
  while (!maintRelease) {
    await delay(50);
    maintRelease = tryLock(maintFile, false);
  }
  let sessRelease: (() => void) | null = null;
  try {
    sessRelease = tryLock(sessFile, true);
    if (!sessRelease && reportBusy) return [{ recording: null, busy: true, message: '同一会话有操作正在执行，请稍后查询' }, 0];
    while (!sessRelease) {
      await delay(50);
      sessRelease = tryLock(sessFile, true);
    }
    return await callback();
  } finally {
    try { sessRelease?.(); } finally { maintRelease(); }
  }
}

export async function dispatch(args: CliArgs): Promise<CliResult> {
  const handlers: Readonly<Record<string, (a: CliArgs) => CliResult | Promise<CliResult>>> = {
    project: dispatchProject,
    context: dispatchContext,
    case: dispatchCase,
    cases: dispatchCases,
    delete: dispatchDelete,
    knowledge: dispatchKnowledge,
    'failure-context': dispatchFailureContext,
    schedule: dispatchSchedule,
    data: dispatchData,
    secret: dispatchSecret,
    report: dispatchReport,
    'task-report': dispatchTaskReport,
    pack: dispatchPack,
    settings: dispatchSettings,
    plan: dispatchPlan,
    qa: dispatchQa,
    import: dispatchImport,
    demo: dispatchDemo,
    doctor: dispatchDoctor,
    verify: dispatchVerify,
    captcha: dispatchCaptcha,
    logs: dispatchLogs,
    export: dispatchExport,
    dashboard: dispatchDashboard,
    login: dispatchExecution,
    run: dispatchExecution,
    'run-status': dispatchRunStatus,
    sync: dispatchSync,
  };
  const handler = (args.command ? handlers[args.command] : undefined) || dispatchRecording;
  if (args.command === 'record' || args.command === 'browser' || args.command === 'check' || args.command === 'qa') {
    return withAsyncSessionLock(async () => await handler(args), args.command === 'record' && args.action === 'status');
  }
  return await handler(args);
}

async function delegate(
  args: CliArgs,
  argv: string[],
  reason: string,
  recorder: ReturnType<typeof createCliTelemetryRecorder> | null = null,
): Promise<number> {
  const bridge = await import('./bridge.mts');
  const [port, why] = await bridge.service();
  if (port === null) {
    const message = bridge.restrictedMessage(reason, why);
    recorder?.finish({
      ok: false,
      exitCode: 2,
      outputText: JSON.stringify({ error: message }),
      errorCode: 'bridge_unavailable',
      failureReason: message,
    });
    return emit({ error: message }, 2);
  }
  const [forwarded, stdinText, attachments] = commandInput.forBridge(args as Parameters<typeof commandInput.forBridge>[0], argv, readAllStdin);
  const reply = await bridge.forward(port, forwarded, stdinText as Parameters<typeof bridge.forward>[2], {
    callerCwd: commandInput.baseDirectory(args as Parameters<typeof commandInput.baseDirectory>[0]),
    attachments,
  } as unknown as Parameters<typeof bridge.forward>[3]) as Rec;
  if (reply.stdout) process.stdout.write(String(reply.stdout));
  if (reply.stderr) process.stderr.write(String(reply.stderr));
  return Number(reply.exit ?? 2);
}

function initializeWorkspace(): void {
  dataStore.ensureInitialized();
  database.init();
}

function cliDoneLevel(args: CliArgs, ms: number): 'info' | 'warn' {
  if (args.command === 'run' || args.command === 'login' || args.command === 'dashboard') return 'info';
  if (args.command === 'record' && args.action === 'stop' && args.wait !== null && args.wait !== undefined) return 'info';
  if (args.command === 'qa' && args.action === 'finish' && args.wait) return 'info';
  if (args.command === 'case' && args.wait !== null && args.wait !== undefined) return 'info';
  const threshold = (args.command === 'record' || args.command === 'browser' || args.command === 'check' || args.command === 'qa') ? 15000 : 2000;
  return ms >= threshold ? 'warn' : 'info';
}

function logCli(args: CliArgs, argv: string[], code: number, started: number, { exc = null, payload = null }: { exc?: unknown; payload?: unknown } = {}): void {
  const ms = runtimeLog.elapsedMs(started);
  const cmd = runtimeLog.safeArgv(argv);
  if (exc !== null) {
    const name = errName(exc);
    const isInternalBug = exc instanceof TypeError
      || exc instanceof ReferenceError
      || exc instanceof SyntaxError
      || exc instanceof RangeError;
    const known = !isInternalBug && (
      name === 'RecordError'
      || name === 'AgentError'
      || name === 'StepError'
      || Boolean(errProp(exc, 'isUserError'))
      || [
        'ScreenshotError', 'MissingVariablesError', 'ExecutionRequestError',
        'FolderConflictError', 'CaseEditConflictError', 'DeliveryConflictError',
        'EffectiveTestGateError',
      ].includes(name)
    );
    if (!known) {
      runtimeLog.error('cli', 'cli.error', { exc, status: code, ms, meta: { cmd } });
    } else {
      runtimeLog.warn('cli', 'cli.warn', { exc, status: code, ms, code: errCode(exc) ?? null, meta: { cmd } });
    }
    return;
  }
  if (code !== 0) {
    const err = payload && typeof payload === 'object' ? (payload as Rec).error ?? null : null;
    runtimeLog.warn('cli', 'cli.nonzero', { status: code, ms, err, meta: { cmd } });
    return;
  }
  if (TASK_COMMANDS.has(String(args.command ?? '')) || ms >= 2000) {
    runtimeLog.emit(cliDoneLevel(args, ms), 'cli', 'cli.done', { status: 0, ms, meta: { cmd } });
  }
}

function isDataError(error: unknown): boolean {
  const code = errCode(error);
  return Boolean(code && code.startsWith('E'))
    || errMsg(error).includes('SQLITE')
    || errName(error) === 'DataError';
}

async function runMain(args: CliArgs, argv: string[]): Promise<number> {
  const started = performance.now();
  const cmdName = String(args.command || 'recording');
  const opName = String(args.action || cmdName);
  const recorder = createCliTelemetryRecorder({
    tool: `cli.${cmdName}`,
    operation: opName,
    inputText: runtimeLog.safeArgv(argv),
    sessionId: String(args.host_session ?? args.session ?? taskContext.sessionId() ?? '') || null,
    projectId: typeof args.project === 'string' && args.project.trim() ? args.project.trim() : null,
    hop: 'cli',
  });
  const recordEmit = (payload: unknown, exitCode: number, exc: unknown = null): number => {
    let outputText = '';
    try {
      outputText = JSON.stringify(payload);
    } catch {
      outputText = '';
    }
    const payloadRec = payload && typeof payload === 'object' ? (payload as Rec) : null;
    recorder.finish({
      ok: exitCode === 0,
      exitCode,
      outputText,
      errorCode: exc ? (errCode(exc) ?? errName(exc)) : (typeof payloadRec?.code === 'string' ? payloadRec.code : null),
      failureReason: exc ? errMsg(exc) : (exitCode !== 0 ? (payloadRec?.error ?? null) : null),
    });
    return emit(payload, exitCode);
  };
  if (args.headless || args.headed) process.env.AUTOSKILL_HEADED = args.headless ? '0' : '1';
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  let result: unknown;
  let code = 0;
  try {
    const mode = process.env.AUTOSKILL_BRIDGE || 'auto';
    const boundDataStatus = args.command === 'data' && args.action === 'status'
      && (args.runtime_context || process.env.AUTOSKILL_RUNTIME_CONTEXT);
    if (boundDataStatus && mode !== 'off') {
      // Skip local CLI telemetry on successful forwarding: bridge target records actual execution.
      return await delegate(args, argv, '当前命令已绑定 autoSkill 后台数据目录', recorder);
    }
    const localData = args.command === 'data' && mode !== 'on';
    if (args.command !== 'dashboard' && mode !== 'off' && !localData) {
      const reason = mode === 'on' ? '已设置 AUTOSKILL_BRIDGE=on' : paths.restricted();
      if (reason) return await delegate(args, argv, reason, recorder);
      const statefulCommand = args.command === 'record' || args.command === 'browser'
        || args.command === 'qa' || args.command === 'check'
        || args.command === 'run-status' || (args.command === 'run' && args.async);
      if (statefulCommand) {
        const bridge = await import('./bridge.mts');
        const [port] = await bridge.service();
        if (port !== null) return await delegate(args, argv, '已检测到正在运行的 autoSkill 后台服务', recorder);
      }
    }
    const countedPlan = args.command === 'plan' && args.action === 'write'
      && args.expected_cases !== null && args.expected_cases !== undefined;
    if (args.command !== 'data' && args.command !== 'dashboard' && args.command !== 'captcha' && !countedPlan) {
      initializeWorkspace();
    }
    if (args.command !== 'dashboard') {
      process.stdout.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => process.stderr.write(chunk as string, encoding as BufferEncoding, cb as (err?: Error | null) => void)) as typeof process.stdout.write;
    }
    try {
      [result, code] = await dispatch(args);
    } finally {
      process.stdout.write = originalStdoutWrite;
    }
  } catch (error) {
    process.stdout.write = originalStdoutWrite;
    const name = errName(error);
    const isExpected = error instanceof session.RecordError
      || error instanceof agent.AgentError
      || error instanceof StepError
      || Boolean(errProp(error, 'isUserError'))
      || [
        'ScreenshotError', 'DataError', 'MissingVariablesError', 'ExecutionRequestError',
        'FolderConflictError', 'CaseEditConflictError', 'DeliveryConflictError',
        'EffectiveTestGateError', 'Error',
      ].includes(name);
    if (
      isExpected
      && !(error instanceof TypeError)
      && !(error instanceof ReferenceError)
      && !(error instanceof SyntaxError)
      && !(error instanceof RangeError)
      && !isDataError(error)
    ) {
      logCli(args, argv, 2, started, { exc: error });
      return recordEmit({ error: errMsg(error), code: errCode(error) || errProp(error, 'reason') || 'validation_error', details: errProp(error, 'details') || {} }, 2, error);
    }
    logCli(args, argv, 2, started, { exc: error });
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    const reason = isDataError(error) && args.command !== 'data' ? paths.restricted() : '';
    const message = isDataError(error)
      ? `${reason ? `读写 autoSkill 数据失败（${reason}）` : '读写 autoSkill 数据失败'}：${name}: ${errMsg(error)}`
      : `autoSkill 内部错误：${name}: ${errMsg(error)}（详细信息在标准错误输出里）`;
    return recordEmit({ error: message.slice(0, 600) }, 2, error);
  }
  logCli(args, argv, code, started, { payload: result });
  return recordEmit(result, code);
}

export async function main(argv: string[] | null = null): Promise<number> {
  const rawArgv = cliArguments.hoistRootFlags(argv === null ? process.argv.slice(2) : argv);
  let args: CliArgs;
  try {
    args = cliArguments.parseCommand(rawArgv) as CliArgs;
    commandInput.runtimeContext((args.runtime_context || process.env.AUTOSKILL_RUNTIME_CONTEXT) as string | undefined);
    if (args.host_session !== undefined && args.host_session !== null) {
      process.env.AUTOSKILL_HOST_SESSION_ID = String(args.host_session);
    }
  } catch (error) {
    if (error instanceof cliArguments.CliHelp) {
      process.stdout.write(error.message);
      return 0;
    }
    return emit({ error: errMsg(error), code: 'validation_error' }, 2);
  }
  const identity = args.session !== undefined && args.session !== null ? String(args.session) : taskContext.sessionId();
  return (await taskContext.withSession(identity, () => runMain(args, rawArgv))) as number;
}

export const run_summary = runSummary;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
