// autoSkill CLI: the only interface an agent needs. Every command prints one JSON object.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as browserConfig from './browser-config.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import * as casePlans from './case-plans.mjs';
import * as cliArguments from './cli-arguments.mjs';
import * as commandInput from './command-input.mjs';
import * as contextService from './context-service.mjs';
import * as coverage from './coverage.mjs';
import * as dataStore from './data-store.mjs';
import * as database from './database.mjs';
import { isDirectory, isFile, isInside } from './files.mjs';
import * as knowledgeFiles from './knowledge.mjs';
import { maintenancePath, namedLockPath } from './locking.mjs';
import { tryLock } from './native-locks.mjs';
import * as paths from './paths.mjs';
import * as plan from './plan.mjs';
import * as planExecution from './plan-execution.mjs';
import * as platforms from './platforms.mjs';
import * as projects from './projects.mjs';
import * as qaCli from './qa-cli.mjs';
import * as agent from './recorder/agent.mjs';
import * as session from './recorder/session.mjs';
import * as ir from './replay/ir.mjs';
import * as postman from './replay/postman.mjs';
import { StepError } from './replay/ui.mjs';
import * as runner from './runner.mjs';
import * as runtimeLog from './runtime-log.mjs';
import * as secrets from './secrets.mjs';
import * as taskContext from './task-context.mjs';
import * as taskReports from './task-reports.mjs';
import * as taskState from './task-state.mjs';
import {
  assertFormalRecordingStop,
  assertNoPostHocDesign,
} from './testing/index.mjs';

export { parser } from './cli-arguments.mjs';
export { runner };

const STATUS_TEXT = Object.freeze({ Pass: '通过', Fail: '失败', Blocked: '阻塞', Cancelled: '已取消' });
const TASK_COMMANDS = new Set([
  'project', 'plan', 'case', 'record', 'browser', 'check', 'qa', 'login',
  'run', 'task-report', 'import', 'pack', 'sync', 'schedule',
]);
const PROJECT_FIELD_MAP = [
  ['name', 'name'],
  ['category', 'category'],
  ['url', 'base_url'],
  ['active_environment', 'active_environment_id'],
  ['allow_origin', 'allowed_origins'],
  ['timeout', 'timeout_seconds'],
  ['page_load', 'page_load_seconds'],
];
const BATCH_EXAMPLE = '；最小合法样例：[{"action":"fill","target":"@e2","value":"..."},{"check":"visible","target":"testid=ok"}]';

function readAllStdin() {
  try {
    return commandInput.decodeTextBuffer(readFileSync(0));
  } catch {
    return '';
  }
}

export function emit(value, code = 0) {
  process.stdout.write(`${JSON.stringify(value, null, 1)}\n`);
  return code;
}

export function settledExitCode(runs, publication = null, timedOut = false) {
  const list = Array.isArray(runs) ? runs : [];
  if (list.some((run) => run?.status === 'Fail')) return 1;
  if (
    timedOut
    || list.some((run) => run?.status !== 'Pass')
    || Object.keys(publication?.unpublished ?? {}).length > 0
  ) {
    return 2;
  }
  return 0;
}

export function runSummary(run, { brief = false } = {}) {
  const rows = brief ? null : database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id]);
  const totals = taskState.runValues(run, { results: rows });
  const recorded = totals.recorded_counts || {};
  const blocked = rows !== null
    ? rows.filter((item) => !item.prerequisite && item.status === 'Blocked').length
    : (run.status !== 'Cancelled' ? Number(recorded.blocked || 0) : 0);
  const passed = Number(totals.passed || 0);
  const failed = Number(totals.failed || 0);
  const notRun = Number(totals.not_run || 0);
  const total = Number(run.total || 0);
  const executed = total > 0 ? Math.min(total, passed + failed) : passed + failed;
  const summary = {
    run_id: run.id,
    status: run.status,
    status_text: STATUS_TEXT[run.status] ?? run.status,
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
      const state = taskState.result(row);
      return {
        case_id: row.case_id,
        title: row.case_title,
        kind: row.kind,
        status: taskState.CASE_STATUS[state.outcome],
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
      const filtered = {};
      for (const key of ['report_id', 'status', 'excel', 'markdown', 'bugs', 'reason', 'error', 'retryable']) {
        if (Object.hasOwn(report, key)) filtered[key] = report[key];
      }
      report = filtered;
    }
    summary.test_report = report;
  }
  if (Object.hasOwn(run, 'publication')) summary.publication = run.publication;
  return summary;
}

function readSecretValue(args) {
  if (args.value !== null && args.value !== undefined) return args.value;
  const line = readAllStdin().split(/\r?\n/, 1)[0] ?? '';
  if (!line) throw new Error('没有读到凭据内容：把值作为第二个参数传入，或通过标准输入提供');
  return line;
}

export function exportPostman(projectId, out = null) {
  const cases = Object.fromEntries(projects.cases(projectId).map((c) => [c.id, c]));
  const apiIds = Object.entries(cases).filter(([, c]) => c.kind === 'api').map(([cid]) => cid);
  if (!apiIds.length) throw new Error('项目里还没有接口用例；先录制一条');
  const ordered = runner.buildPlan(apiIds, cases).filter(([cid]) => cases[cid].kind === 'api').map(([cid]) => cases[cid]);
  const info = projects.get(projectId);
  const [collection, environment] = postman.exportPostman(
    info.name, ordered, info.environment?.base_url || info.base_url, info.environment?.variables ?? {},
  );
  const folder = out ? resolve(out) : join(projects.path(projectId), 'postman');
  mkdirSync(folder, { recursive: true });
  const collectionFile = join(folder, 'collection.json');
  const envFile = join(folder, 'environment.json');
  writeFileSync(collectionFile, JSON.stringify(collection, null, 2), 'utf8');
  writeFileSync(envFile, JSON.stringify(environment, null, 2), 'utf8');
  return {
    requests: ordered.length,
    collection: collectionFile,
    environment: envFile,
    fill_in_before_running: environment.values.filter((v) => v.type === 'secret').map((v) => v.key),
    note: '凭据值没有导出；在 Postman 环境里填写上面列出的变量后按顺序运行',
  };
}

export function verify() {
  const manifestFile = join(paths.VENDOR, 'runtime-manifest.json');
  if (!isFile(manifestFile)) throw new Error('没有找到随包运行时清单；verify 只适用于完整离线包');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')).files || {};
  const missing = [];
  const changed = [];
  const vendorRoot = resolve(paths.VENDOR);
  for (const [name, expected] of Object.entries(manifest)) {
    const file = resolve(vendorRoot, name);
    if (!isInside(vendorRoot, file) || !isFile(file)) {
      missing.push(name);
    } else if (createHash('sha256').update(readFileSync(file)).digest('hex') !== expected) {
      changed.push(name);
    }
  }
  return { ok: !missing.length && !changed.length, files: Object.keys(manifest).length, missing: missing.slice(0, 20), changed: changed.slice(0, 20) };
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function launchCheck() {
  const site = join(paths.SKILL, 'examples', 'ticket-desk', 'web');
  const server = createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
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
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = { base_url: base, allowed_origins: [base], timeout_seconds: 20 };
  const report = {};
  try {
    for (const engine of runner.ENGINES) {
      let driver = null;
      try {
        driver = await runner.makeDriver(engine, config);
        await driver.reset();
        await driver.goto(base + '/');
        const title = await driver.title();
        report[engine] = title.includes('工单') ? 'ok' : `页面标题不符：${title}`;
      } catch (error) {
        report[engine] = `启动失败：${String(error?.message || error || error?.name || 'Error').slice(0, 1800)}`;
      } finally {
        if (driver) {
          try { await driver.close(); } catch { /* ignore driver close failure */ }
        }
      }
    }
  } finally {
    await new Promise((done) => server.close(done));
  }
  return report;
}

export async function doctor(launch = false) {
  const platformInfo = platforms.systemInfo();
  const modules = platforms.checkPackages();
  const report = {
    platform: platformInfo,
    bundled_runtime: isDirectory(paths.VENDOR),
    chrome: browserConfig.chrome(),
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
  const problems = platforms.runtimeProblems(platformInfo);
  for (const [name, ok] of Object.entries(modules)) {
    if (!ok) problems.push(name);
  }
  if (!report.chrome) {
    problems.push('chrome');
    report.browser_error = browserConfig.missingChromeMessage();
  }
  if (launch && !problems.length) {
    report.browser_versions = platforms.binaryStatus(report.chrome);
    if (!report.browser_versions.ok) problems.push('请查看 browser_versions');
  }
  if (launch && !problems.length) {
    report.browser_launch = await launchCheck();
    for (const [engine, result] of Object.entries(report.browser_launch)) {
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

function inputJson(args) {
  return commandInput.readJsonInput(args.file, args, readAllStdin);
}

function parseBatchSteps(args, fileArg, inlineJson, label, suffix = '') {
  let payload;
  if (fileArg) {
    payload = commandInput.readJsonInput(fileArg, args, readAllStdin);
  } else if (inlineJson) {
    try {
      payload = JSON.parse(inlineJson);
    } catch (error) {
      throw new Error(`${label} JSON 解析失败：${error.message}${suffix}`);
    }
  } else {
    throw new Error(`${label} 需要 --file <步骤.json|-> 或内联 JSON 数组${suffix}`);
  }
  if (!Array.isArray(payload)) throw new Error(`${label} 输入必须是 JSON 数组${suffix}`);
  return payload;
}

function dispatchProject(args) {
  const action = args.action ?? null;
  if (action === 'create') {
    return [{ created: projects.createProject(args.name, args.url, args.category, args.id ?? null) }, 0];
  }
  if (action === 'list') return [{ projects: projects.listProjects() }, 0];
  if (action === 'show') return [projects.getProject(args.project), 0];
  const fields = {};
  for (const [argKey, fieldKey] of PROJECT_FIELD_MAP) {
    if (args[argKey] !== undefined && args[argKey] !== null) fields[fieldKey] = args[argKey];
  }
  if (args.environments) fields.environments = commandInput.readJsonInput(args.environments, args, readAllStdin);
  if (args.insecure_tls !== undefined && args.insecure_tls !== null) fields.ignore_https_errors = args.insecure_tls === 'on';
  return [projects.updateProject(args.project, fields), 0];
}

function dispatchContext(args) {
  const rawPrd = args.source_doc ?? args.prd ?? null;
  const prdPath = rawPrd ? commandInput.resolveInput(rawPrd, commandInput.baseDirectory(args)) : null;
  return [contextService.resolveContext(args.project, {
    limit: args.limit,
    cursor: args.cursor ?? null,
    allItems: Boolean(args.all_items),
    knowledgeLimit: args.knowledge_limit,
    knowledgeCursor: args.knowledge_cursor ?? null,
    prompt: args.requirement ?? args.prompt ?? '',
    prdPath,
  }), 0];
}

export async function waitForRun(runId, deadlineMs) {
  let lastRecover = performance.now();
  let finishedSince = null;
  let recoveredOnFinish = false;
  while (true) {
    const run = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    if (!run) throw new Error('运行不存在');
    const now = performance.now();
    let promptRecover = false;
    if (database.FINISHED.includes(run.status)) {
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


export async function settleRuns(target, waitSeconds, { assignAll = false, ensureReport = false } = {}) {
  if (!target.run_ids?.length) {
    return settledExitCode([], target.publication ?? target, false);
  }
  const deadlineMs = performance.now() + Math.max(0, Number(waitSeconds)) * 1000;
  let timedOut = false;
  const runsOut = [];
  const lastIndex = target.run_ids.length - 1;
  for (const [idx, runId] of target.run_ids.entries()) {
    const [run, oneTimeout] = await waitForRun(runId, deadlineMs);
    timedOut = timedOut || oneTimeout;
    if (!oneTimeout && run && database.FINISHED.includes(run.status)) {
      try {
        for (const [, , folder] of candidatePublication.designBindings(run)) {
          if (folder) plan.sync({ quiet: true, folder: String(folder), runId: run.id });
        }
      } catch {
        // Worker sync handles non-plan runs; ignore unmapped folders.
      }
    }
    const pubRun = await runner.publicRun(run);
    if (ensureReport && idx === lastIndex) {
      try {
        pubRun.test_report = !oneTimeout ? taskReports.forRun(runId) : taskReports.get(`run_${runId}`);
      } catch (error) {
        pubRun.test_report = { status: 'unavailable', reason: error.message };
      }
    }
    runsOut.push(runSummary(pubRun, { brief: true }));
  }
  target.runs = runsOut;
  const pub = candidatePublication.receipt(target.run_ids[lastIndex]);
  if (pub !== null) {
    if (assignAll) Object.assign(target, pub);
    target.status = pub.status ?? target.status;
    target.published_ids = [...(pub.published_ids ?? [])];
    target.unpublished = { ...(pub.unpublished ?? {}) };
    target.publication = pub;
  } else {
    target.publication ??= null;
    target.published_ids ??= [];
    target.unpublished ??= {};
  }
  target.timed_out = timedOut;
  return settledExitCode(runsOut, pub ?? target, timedOut);
}

async function dispatchCase(args) {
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
  const caseSubmission = await import('./case-submission.mjs');
  const result = await caseSubmission.submit(args.project, payload, {
    planCase: args.plan ?? null,
    updateCaseId: args.update_case_id ?? null,
    updateExpected: Boolean(args.update_expected),
    headed: args.headless ? false : (args.headed ? true : null),
    waitSeconds: null,
  });
  const code = args.wait !== null && args.wait !== undefined ? await settleRuns(result, args.wait) : 0;
  return [result, code];
}

function dispatchCases(args) {
  if (args.case_id) return [contextService.getCase(args.project, args.case_id), 0];
  return [contextService.cases(args.project, {
    limit: args.limit,
    cursor: args.cursor ?? null,
    allItems: Boolean(args.all_items),
    kind: args.kind ?? null,
    module: args.module ?? null,
    requirement: args.requirement ?? null,
    query: args.query || '',
  }), 0];
}

async function dispatchDelete(args) {
  const { deleteCasesPayload, deleteRunsPayload } = await import('./server/app.mjs');
  const result = args.action === 'case'
    ? deleteCasesPayload(args.case_ids.map((caseId) => ({ project_id: args.project, case_id: caseId })))
    : deleteRunsPayload(args.run_ids);
  return [result, result.errors.length ? 2 : 0];
}

async function dispatchKnowledge(args) {
  if (args.action === 'toc') {
    return [knowledgeFiles.toc(args.project, args.file ?? null), 0];
  }
  if (args.action === 'read') {
    return [contextService.readKnowledge(args.project, args.file, {
      offset: args.offset,
      length: args.length,
      contentRevision: args.revision ?? null,
      allItems: Boolean(args.all_items),
      sectionId: args.section ?? null,
      heading: args.heading ?? null,
    }), 0];
  }
  if (args.action === 'list') {
    return [contextService.knowledge(args.project, {
      limit: args.limit,
      cursor: args.cursor ?? null,
      allItems: Boolean(args.all_items),
      query: args.query || '',
    }), 0];
  }
  if (args.action === 'write') {
    const content = args.file === '-'
      ? readAllStdin()
      : commandInput.readTextAuto(commandInput.resolveInput(args.file, commandInput.baseDirectory(args)));
    const path = String(args.path).replace(/^knowledge\//, '');
    let revision = args.revision ?? null;
    if (revision === null && isFile(knowledgeFiles.filePath(args.project, path))) {
      revision = contextService.readKnowledge(args.project, `knowledge/${path}`, { length: 1 }).content_revision;
    }
    return [await knowledgeFiles.write(args.project, path, content, revision), 0];
  }
  return [knowledgeFiles.search(args.project, args.keyword, { limit: args.limit }), 0];
}

async function dispatchFailureContext(args) {
  const failureContext = await import('./failure-context.mjs');
  return [failureContext.read(args.project, {
    runId: args.run,
    executionAttemptId: args.execution_attempt,
    caseId: args.case_id,
  }), 0];
}

async function dispatchSchedule(args) {
  const jobs = await import('./server/jobs.mjs');
  const scheduler = await import('./server/scheduler.mjs');
  if (args.action === 'list') {
    return [scheduler.page(args.projects ?? null, { offset: args.offset, limit: args.limit, allItems: Boolean(args.all_items) }), 0];
  }
  if (args.action === 'create') {
    const spec = inputJson(args);
    spec.host ??= process.env.AUTOSKILL_HOST || 'generic';
    spec.host_session_id ??= process.env.AUTOSKILL_HOST_SESSION_ID || '';
    return [{ ...scheduler.create(spec), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  if (args.action === 'update') {
    return [{ ...scheduler.update(args.task, inputJson(args)), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  if (args.action === 'pause' || args.action === 'resume') {
    const result = scheduler.setEnabled(args.task, args.action === 'resume', { expectedRevision: args.expected_revision ?? null });
    return [{ ...result, ...(args.action === 'resume' ? { queue_dispatcher: jobs.ensureWorker() } : {}) }, 0];
  }
  if (args.action === 'delete') {
    scheduler.deleteTask(args.task);
    return [{ deleted: args.task }, 0];
  }
  if (args.action === 'run') {
    return [{ ...(await scheduler.runNow(args.task, { idempotencyKey: args.idempotency_key ?? null })), queue_dispatcher: jobs.ensureWorker() }, 0];
  }
  return [scheduler.get(args.task), 0];
}

function dispatchData(args) {
  const base = commandInput.baseDirectory(args);
  if (args.action === 'status') return [dataStore.status(), 0];
  if (args.action === 'import') {
    const source = commandInput.resolveInput(args.source, base);
    const original = resolve(base, paths.expandHome(args.source));
    const target = args.target ? resolve(base, paths.expandHome(args.target)) : null;
    return [dataStore.importData(source, target, resolve(source) !== original ? { originalSource: original } : {}), 0];
  }
  return [dataStore.exportData(args.destination ? resolve(base, paths.expandHome(args.destination)) : null), 0];
}

function dispatchSecret(args) {
  if (args.action === 'set') {
    secrets.setSecret(args.name, readSecretValue(args));
    return [{ saved: args.name, note: '已明文保存在本机；普通分享包仅在选择携带凭据时包含，完整包会包含凭据与保存的登录态' }, 0];
  }
  if (args.action === 'delete') {
    secrets.deleteSecret(args.name);
    return [{ deleted: args.name }, 0];
  }
  return [{ secrets: secrets.names() }, 0];
}

async function dispatchReport(args) {
  const reporting = await import('./reporting.mjs');
  let sheet = null;
  if (args.full) {
    try { sheet = plan.show({ projectId: args.project }); }
    catch (error) {
      if (!error.message.includes('还没有用例表')) throw error;
    }
  }
  const result = reporting.build(args.project, args.out ?? null, { allowPartial: Boolean(args.allow_partial), sheet });
  if (args.full && !result.scope.complete) {
    result.next_action = '检查 plan coverage、plan show --strict 以及 scope.incomplete_ids，补充未覆盖项或交付部分结果';
    return [result, 1];
  }
  return [result, 0];
}

async function dispatchTaskReport(args) {
  const result = args.retry ? taskReports.retry(args.report_id) : taskReports.get(args.report_id);
  const deliveryDir = args.deliver_to || paths.deliveryDir();
  if (deliveryDir !== null && deliveryDir !== undefined) {
    const deliverables = await import('./deliverables.mjs');
    result.delivery = await deliverables.reportReceipt(result.project_id, result.report_id, {
      workbookPath: result.excel,
      briefPath: result.markdown,
      bugsPath: result.bugs,
      requirement: args.requirement || result.requirement || '',
      force: Boolean(args.overwrite_delivery),
      deliveryDir,
    });
  }
  return [result, result.status === 'failed' ? 2 : 0];
}

async function dispatchPack(args) {
  const share = await import('./share.mjs');
  return [args.full ? share.packFull(args.out ?? null) : share.pack(args.out ?? null, args.projects?.length ? args.projects : null), 0];
}

async function dispatchSettings(args) {
  if (args.browser) {
    const ws = await import('./workspace-settings.mjs');
    ws.saveSettings({ browser: args.browser });
  }
  return [{ browser: browserConfig.browserInfo() }, 0];
}

async function dispatchQa(args) {
  if (args.action === 'start') {
    return [await qaCli.start(args.project, {
      planCase: args.plan ?? null,
      noLogin: Boolean(args.no_login),
      explicitHeaded: Boolean(args.headed),
    }), 0];
  }
  if (args.action === 'find') return [await qaCli.find(args.terms), 0];
  if (args.action === 'probe') return [await qaCli.probe(args.terms), 0];
  if (args.action === 'act') {
    return [await qaCli.act({
      click: args.click ?? null,
      fill: args.fill ?? null,
      value: args.value ?? null,
      press: args.press ?? null,
      openUrl: args.open_url ?? null,
      includeSnapshot: Boolean(args.snapshot),
    }), 0];
  }
  if (args.action === 'batch') {
    const payload = parseBatchSteps(args, args.file, args.steps, 'qa batch');
    const delta = Boolean(args.delta);
    return await qaCli.batch(payload, { includeSnapshot: Boolean(args.snapshot || delta), delta });
  }
  if (args.action === 'verify') {
    const res = await qaCli.verify({
      contains: args.contains,
      target: args.target ?? 'body',
      screenshot: args.screenshot ?? null,
    });
    return [res, res.passed ?? true ? 0 : 1];
  }
  if (args.action === 'finish') {
    const summary = await qaCli.finish({
      design: args.design,
      title: args.title,
      module: args.module || '',
      category: args.category || '',
      planCase: args.plan_case ?? null,
      wait: Boolean(args.wait),
    });
    const code = args.wait
      ? settledExitCode(summary.runs, summary.publication ?? summary, Boolean(summary.timed_out))
      : 0;
    return [summary, code];
  }
  throw new Error(`未知 qa 子命令：${args.action}`);
}

async function dispatchPlan(args) {
  const action = args.action ?? null;
  if (action === 'write') {
    const payload = inputJson(args);
    const normalized = coverage.normalizeDesign(payload, { strictStructure: true });
    if (args.expected_cases !== null && args.expected_cases !== undefined) {
      plan.validateCaseCount(normalized.cases, args.expected_cases);
      initializeWorkspace();
    }
    const rawSourceDoc = args.source_doc ?? args.prd ?? null;
    const sourceDoc = rawSourceDoc
      ? commandInput.resolveInput(rawSourceDoc, commandInput.baseDirectory(args))
      : null;
    const written = plan.write(args.project, payload, {
      delivery: !args.draft_markdown,
      sourceDoc,
      prdPath: sourceDoc,
      requirement: args.requirement ?? null,
      strictStructure: true,
    });
    if (args.draft_markdown) {
      const draft = join(written.skill, '用例草稿.md');
      const rows = plan.show({ recording: true }).cases;
      const parts = [`# ${args.requirement || args.project}`];
      for (const row of rows) {
        parts.push(
          `## ${row.id} ${row.title}`,
          `前置条件  ${row.preconditions || ''}`,
          `执行步骤\n\n${row.steps || ''}`,
          `预期结果  ${row.expected || ''}`,
        );
      }
      writeFileSync(draft, `${parts.join('\n\n')}\n`, 'utf8');
      const caseIds = rows.map((row) => row.id);
      const firstId = caseIds[0] || '';
      written.draft_markdown = draft;
      written.case_ids = caseIds;
      written.next_command = firstId ? `autoskill --session "${taskContext.sessionId()}" qa start ${args.project} --plan ${firstId} --no-login` : '';
      written.next = '将 case_ids 中的原编号传给 record start --plan，最终交付报告中的 Excel。';
    } else {
      const deliveryDir = args.deliver_to || paths.deliveryDir();
      if (deliveryDir !== null && deliveryDir !== undefined) {
        const deliverables = await import('./deliverables.mjs');
        written.delivery = await deliverables.planReceipt(args.project, {
          sourcePath: written.delivery_excel || written.excel,
          requirement: args.requirement || '',
          force: Boolean(args.overwrite_delivery),
          deliveryDir,
        });
      }
    }
    return [written, 0];
  }
  if (action === 'append') {
    const payload = inputJson(args);
    const rawSourceDoc = args.source_doc ?? args.prd ?? null;
    const sourceDoc = rawSourceDoc
      ? commandInput.resolveInput(rawSourceDoc, commandInput.baseDirectory(args))
      : null;
    const appended = plan.append(args.project, payload, {
      delivery: true,
      sourceDoc,
      prdPath: sourceDoc,
      requirement: args.requirement ?? null,
      strictStructure: true,
    });
    const deliveryDir = args.deliver_to || paths.deliveryDir();
    if (deliveryDir !== null && deliveryDir !== undefined) {
      const deliverables = await import('./deliverables.mjs');
      appended.delivery = await deliverables.planReceipt(args.project, {
        sourcePath: appended.delivery_excel || appended.excel,
        requirement: args.requirement || appended.requirement || '',
        force: Boolean(args.overwrite_delivery),
        deliveryDir,
      });
    }
    return [appended, 0];
  }
  if (action === 'retest') {
    return [planExecution.retest(projects.getProject(args.project).id, {
      taskId: args.task_id ?? null,
      requirement: args.requirement ?? null,
      caseIds: args.case ?? null,
    }), 0];
  }
  if (action === 'mark') {
    const proj = args.project ? projects.getProject(args.project).id : null;
    return [plan.mark(args.case, args.status, args.note || '', { manual: Boolean(args.manual), projectId: proj }), 0];
  }
  if (action === 'link') {
    const shown = plan.show();
    const view = casePlans.get(shown.project, taskContext.sessionId() || '');
    if (view.task_id !== shown.task_id || resolve(view.folder) !== resolve(shown.skill)) {
      throw new Error('当前会话设计表已变化，请重新读取 plan show 后关联');
    }
    const linked = casePlans.link(shown.project, args.case, args.replay_case, {
      session: view.session,
      expectedRevision: view.revision,
    });
    return [{
      case: args.case,
      replay: `${shown.project}/${args.replay_case}`,
      task_id: shown.task_id,
      delivery_excel: shown.delivery_excel,
      revision: linked.revision,
      next: `autoskill run ${shown.project} --case ${args.replay_case} 回放后，真实结果会写回本次用例表；继续使用同一 --session`,
    }, 0];
  }
  if (action === 'sync') return [plan.sync(), 0];
  if (action === 'coverage') {
    const proj = args.project ? projects.getProject(args.project).id : null;
    return [plan.checkCoverage(proj), 0];
  }
  const proj = args.project ? projects.getProject(args.project).id : null;
  const shown = plan.show({ projectId: proj, taskId: args.task_id ?? null });
  return [shown, args.strict && !shown.can_claim_done ? 1 : 0];
}

async function dispatchImport(args) {
  const share = await import('./share.mjs');
  const result = share.importPack(commandInput.resolveInput(args.file, commandInput.baseDirectory(args)), { overwrite: Boolean(args.overwrite) });
  return [result, result.errors?.length ? 2 : 0];
}

function dispatchLogs(args) {
  return [runtimeLog.readEntries({
    tail: args.tail,
    level: args.level ?? null,
    category: args.category ?? null,
    runId: args.run_id ?? null,
    projectId: args.project_id ?? null,
    sessionId: args.session_filter ?? null,
    since: args.since ?? null,
  }), 0];
}

async function dispatchDemo(args) {
  const demo = await import('./demo.mjs');
  return [{
    installed: demo.install(args.url),
    start_demo_site: 'node examples/ticket-desk/server.mjs --port 8790（在 Skill 目录下）',
  }, 0];
}

async function dispatchDoctor(args) {
  const report = await doctor(Boolean(args.launch));
  return [report, report.ok ? 0 : 1];
}

function dispatchVerify() {
  const report = verify();
  return [report, report.ok ? 0 : 1];
}

async function dispatchCaptcha(args) {
  const { solve } = await import('./captcha.mjs');
  const filePath = commandInput.resolveInput(args.file, commandInput.baseDirectory(args));
  if (!isFile(filePath)) throw new Error(`验证码图片不存在：${args.file}`);
  return [{ text: await solve(readFileSync(filePath)) }, 0];
}

async function dispatchExport(args) {
  if (args.action === 'postman') return [exportPostman(args.project, args.out ?? null), 0];
  const codegen = await import('./replay/codegen.mjs');
  return [await codegen.exportScripts(args.project, args.out ?? null), 0];
}

async function dispatchDashboard(args) {
  const server = await import('./server/app.mjs');
  await server.serve(args.port ?? null, { role: args.role ?? null, host: args.host ?? null });
  return [{ stopped: true }, 0];
}

async function dispatchCandidateRun(args) {
  if (args.mode || args.pool || args.parallel != null) throw new Error('候选验真使用已录制路径，入库后可选择回放模式和账号池');
  const task = candidatePublication.read(args.candidate);
  if (task.project_id !== args.project) throw new Error('候选任务属于其他项目');
  const taskIds = new Set(task.cases.map((c) => c.id));
  if (args.cases?.some((id) => !taskIds.has(id))) throw new Error('选择包含不在当前候选任务中的用例');
  const selected = task.cases
    .filter((c) => (!args.kind || c.kind === args.kind) && (!args.cases?.length || args.cases.includes(c.id)))
    .map((c) => c.id);
  if (!selected.length) throw new Error('没有符合条件的候选用例');
  const queued = await candidatePublication.queue(args.candidate, {
    caseIds: selected,
    engine: args.engine,
    apiOnly: Boolean(args.api_only),
    inputs: args.file ? inputJson(args) : null,
    start: Boolean(args.async),
  });
  if (args.async) {
    return [{
      ...queued,
      ...(queued.run_id ? { next: `autoskill run-status ${queued.run_id} --wait 60 --brief` } : {}),
    }, 0];
  }
  const completed = [];
  for (const runId of queued.run_ids) completed.push(await runner.execute(runId));
  const result = { ...queued, runs: completed.map((run) => runSummary(run)) };
  if (completed.length) {
    const receipt = candidatePublication.receipt(completed[completed.length - 1].id) || {};
    Object.assign(result, receipt, { publication: receipt });
  }
  return [result, settledExitCode(result.runs, result.publication ?? result, false)];
}

async function dispatchExecution(args) {
  if (args.command === 'run' && args.candidate) return dispatchCandidateRun(args);
  let run;
  let finalRun;
  if (args.command === 'login') {
    const auth = projects.auth(args.project);
    const chosen = ['ui_case', 'api_case'].map((k) => auth[k]).filter(Boolean);
    if (!chosen.length) {
      throw new Error(`项目还没有登录用例；用 autoskill record start ${args.project} --as-login 录制一次登录`);
    }
    run = await runner.create(args.project, chosen, 'playwright', { trigger: 'login', forceLogin: Boolean(args.force) });
    finalRun = await runner.execute(run.id, Boolean(args.force));
  } else {
    let chosen = args.cases ?? null;
    if (args.kind) {
      const cases = projects.cases(args.project);
      const activeIds = new Set(cases.map((c) => c.id));
      const missing = (args.cases ?? []).filter((id) => !activeIds.has(id));
      if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
      const pool = cases.filter((c) => c.kind === args.kind && ir.is_replayable(c));
      chosen = pool.filter((c) => !args.cases?.length || args.cases.includes(c.id)).map((c) => c.id);
      if (!chosen.length) throw new Error('没有符合条件的可回放用例');
    }
    const opts = {
      apiOnly: Boolean(args.api_only),
      inputs: args.file ? inputJson(args) : null,
      environmentId: args.environment ?? null,
      ...(args.account ? { accountId: args.account } : {}),
    };
    if (args.mode || args.pool || args.parallel != null) {
      if (args.api_only && args.mode && args.mode !== 'api') throw new Error('--api-only 不能和其他回放模式同时使用');
      if (args.parallel > 1 && !args.async) throw new Error('并发任务请使用 --async 在后台执行');
      const { queueFlow } = await import('./flow.mjs');
      const runs = await queueFlow(args.project, chosen, args.engine, {
        ...opts, mode: args.api_only ? 'api' : args.mode, pool: Boolean(args.pool), parallel: args.parallel ?? 1,
      });
      run = runs[0];
      if (runs.length > 1) {
        const worker = await (await import('./server/jobs.mjs')).ensureWorker();
        return [{ batch_id: run.batch_id, run_ids: runs.map(r => r.id), worker }, 0];
      }
    } else {
      run = await runner.create(args.project, chosen, args.engine, opts);
    }
    if (args.async) {
      const jobsMod = await import('./server/jobs.mjs');
      jobsMod.ensureWorker();
      return [{
        run_id: run.id,
        status: run.status,
        status_text: STATUS_TEXT[run.status] ?? run.status,
        total: Number(run.total || 0),
        next: `autoskill run-status ${run.id} --wait 60 --brief`,
      }, 0];
    }
    finalRun = await runner.execute(run.id);
  }
  const summary = runSummary(finalRun);
  if (args.command === 'run') {
    const written = plan.sync({ quiet: true, runId: run.id });
    if (written) summary.plan = written;
  }
  return [summary, finalRun.status === 'Pass' ? 0 : (finalRun.status === 'Fail' ? 1 : 2)];
}

export async function runStatus(runId, { wait = null, brief = false, ensureReport = false } = {}) {
  let timedOut = false;
  let run;
  if (wait !== null && wait !== undefined) {
    [run, timedOut] = await waitForRun(runId, performance.now() + Math.max(0, Number(wait)) * 1000);
  } else {
    run = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    if (!run) throw new Error('运行不存在');
  }
  const result = await runner.publicRun(run);
  try {
    result.test_report = ensureReport && !timedOut
      ? taskReports.forRun(runId)
      : taskReports.get(`run_${runId}`);
  } catch (error) {
    result.test_report = { status: 'unavailable', reason: error.message };
  }
  const summary = runSummary(result, { brief });
  if (timedOut) summary.timed_out = true;
  return summary;
}

async function dispatchRunStatus(args) {
  const wait = args.wait ?? null;
  const summary = await runStatus(args.run_id, { wait, brief: Boolean(args.brief) });
  const code = wait !== null
    ? settledExitCode([summary], summary.publication, Boolean(summary.timed_out))
    : 0;
  return [summary, code];
}

async function dispatchSync(args) {
  if (args.action === 'export') {
    const share = await import('./share.mjs');
    const outPath = args.out ?? join(paths.localPath(), 'exports', `autoskill-sync-${Date.now()}.zip`);
    return [share.packSync(outPath, args.projects?.length ? args.projects : null, {
      caseIds: args.cases?.length ? args.cases : null,
    }), 0];
  }
  const syncImport = await import('./sync-import.mjs');
  if (args.action === 'scan') {
    const folder = paths.syncDir();
    return [folder ? syncImport.scan(folder) : { scanned: 0, imported: [], deferred: [], skipped: [], errors: [], directory: null }, 0];
  }
  if (args.action === 'status') return [syncImport.status(), 0];
  const source = commandInput.resolveInput(args.file, commandInput.baseDirectory(args));
  const result = syncImport.importFile(source, { overwrite: Boolean(args.overwrite) });
  return [result, result.status === 'failed' ? 2 : 0];
}

function readBatchInvocation(args) {
  const rest = args.args.slice(1);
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
  let fileArg = null;
  let inlineJson = null;
  if (rest[0] === '--file') {
    if (rest.length < 2) throw new Error('browser batch --file 缺少文件路径或 -');
    fileArg = rest[1];
  } else if (rest[0]?.startsWith('--file=')) {
    fileArg = rest[0].slice('--file='.length);
  } else if (rest.length) {
    inlineJson = rest[0];
  }
  return {
    steps: parseBatchSteps(args, fileArg, inlineJson, 'browser batch', BATCH_EXAMPLE),
    includeSnapshot,
    delta,
  };
}

async function dispatchRecording(args) {
  const command = args.command;
  const action = args.action ?? null;
  if (command === 'record') {
    if (action === 'start') {
      return [await session.start(args.project, {
        login: !args.no_login,
        asLogin: Boolean(args.as_login),
        url: args.url ?? null,
        reuse: args.reuse ?? null,
        planCase: args.plan ?? null,
      }), 0];
    }
    if (action === 'stop') {
      if (args.design !== undefined && args.design !== null) {
        try {
          assertNoPostHocDesign(args.design);
        } catch (err) {
          throw new session.RecordError(err.message, { code: err.code || 'POST_HOC_DESIGN_FORBIDDEN' });
        }
      }
      const curRec = session.current(false);
      const hasPlanContext = Boolean(curRec?.plan_case_id || curRec?.planned_case || args.plan || curRec?.plan_at_start || curRec?.mode === 'explore');
      if (curRec && !curRec.as_login && !curRec.explore && hasPlanContext && Array.isArray(curRec.steps) && curRec.steps.some((s) => s?.assertion)) {
        try {
          assertFormalRecordingStop({
            rec: curRec,
            startBoundCase: curRec.plan_case_id || curRec.planned_case || null,
            planCase: args.plan ?? null,
          });
        } catch (err) {
          throw new session.RecordError(err.message, { code: err.code || 'DESIGN_GATE_FAILED' });
        }
      }
      const summary = await session.stop(args.title, {
        design: args.design,
        module: args.module || '',
        category: args.category || '',
        planCase: args.plan ?? null,
      });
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
    const nonFlagArgs = (args.args || []).filter((t) => t !== '--no-snapshot' && t !== '--delta');
    if (nonFlagArgs.length === 2 && nonFlagArgs[0] === 'snapshot' && nonFlagArgs[1] === '--help') {
      return [{ help: 'browser snapshot [-i] [-c] [--all] [-u] [-d <深度>] [-s <选择器>] [--delta | --full]' }, 0];
    }
    if (nonFlagArgs.length === 2 && nonFlagArgs[0] === 'diag' && nonFlagArgs[1] === '--help') {
      return [{ help: 'browser diag [--recent <N>]' }, 0];
    }
    if (nonFlagArgs[0] === 'diag') {
      const diagArgs = [...(args.args || [])];
      if (args.recent !== null && args.recent !== undefined && !diagArgs.includes('--recent') && !diagArgs.some((t) => String(t).startsWith('--recent='))) {
        diagArgs.push('--recent', String(args.recent));
      }
      return [await session.browser(diagArgs), 0];
    }
    if (args.args?.[0] === 'batch') {
      const { steps, includeSnapshot, delta } = readBatchInvocation(args);
      return await session.browserBatch(steps, { includeSnapshot, delta });
    }
    return [await session.browser(args.args), 0];
  }
  const options = {
    ...(args.timeout !== null && args.timeout !== undefined ? { timeoutSeconds: args.timeout } : {}),
    ...(args.stable_for !== null && args.stable_for !== undefined ? { stableForSeconds: args.stable_for } : {}),
    ...(args.mode !== null && args.mode !== undefined ? { mode: args.mode } : {}),
    ...(args.from_json ? { transitionFrom: JSON.parse(args.from_json) } : {}),
    ...(args.value_kind ? { valueKind: args.value_kind } : {}),
    ...(args.tolerance !== null && args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
    ...(args.pagination_json ? { pagination: JSON.parse(args.pagination_json) } : {}),
    ...(args.variables_targets_json ? { variablesTargets: JSON.parse(args.variables_targets_json) } : {}),
    ...(args.variables_json ? { variables: JSON.parse(args.variables_json) } : {}),
  };
  const result = await session.check(args.kind, args.target ?? null, args.expected ?? null, args.attribute ?? null, options);
  return [result, result.passed === false ? 1 : 0];
}

async function withAsyncSessionLock(callback, reportBusy) {
  const root = paths.workspace();
  const maintFile = maintenancePath(root);
  const sessFile = namedLockPath('session', taskContext.sessionId(), root);
  mkdirSync(dirname(maintFile), { recursive: true });
  mkdirSync(dirname(sessFile), { recursive: true });

  let maintRelease = tryLock(maintFile, false);
  while (!maintRelease) {
    await delay(50);
    maintRelease = tryLock(maintFile, false);
  }
  let sessRelease = null;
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

export async function dispatch(args) {
  const handlers = {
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
  const handler = handlers[args.command] || dispatchRecording;
  if (args.command === 'record' || args.command === 'browser' || args.command === 'check' || args.command === 'qa') {
    return withAsyncSessionLock(() => handler(args), args.command === 'record' && args.action === 'status');
  }
  return await handler(args);
}

async function delegate(args, argv, reason) {
  const bridge = await import('./bridge.mjs');
  const [port, why] = await bridge.service();
  if (port === null) return emit({ error: bridge.restrictedMessage(reason, why) }, 2);
  const [forwarded, stdinText, attachments] = commandInput.forBridge(args, argv, readAllStdin);
  const reply = await bridge.forward(port, forwarded, stdinText, {
    callerCwd: commandInput.baseDirectory(args),
    attachments,
  });
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  return Number(reply.exit ?? 2);
}

export function undoMsys(args) {
  return cliArguments.undoMsys(args, process.env.AUTOSKILL_MSYS_ROOT);
}

function initializeWorkspace() {
  dataStore.ensureInitialized();
  database.init();
}

function cliDoneLevel(args, ms) {
  if (args.command === 'run' || args.command === 'login' || args.command === 'dashboard') return 'info';
  if (args.command === 'record' && args.action === 'stop' && args.wait !== null && args.wait !== undefined) return 'info';
  if (args.command === 'qa' && args.action === 'finish' && args.wait) return 'info';
  if (args.command === 'case' && args.wait !== null && args.wait !== undefined) return 'info';
  const threshold = (args.command === 'record' || args.command === 'browser' || args.command === 'check' || args.command === 'qa') ? 15000 : 2000;
  return ms >= threshold ? 'warn' : 'info';
}

function logCli(args, argv, code, started, { exc = null, payload = null } = {}) {
  const ms = runtimeLog.elapsedMs(started);
  const cmd = runtimeLog.safeArgv(argv);
  if (exc !== null) {
    const known = exc.name === 'RecordError' || exc.name === 'AgentError' || exc.name === 'StepError' || exc instanceof TypeError === false;
    if (code === 2 && !known) {
      runtimeLog.error('cli', 'cli.error', { exc, status: code, ms, meta: { cmd } });
    } else {
      runtimeLog.warn('cli', 'cli.warn', { exc, status: code, ms, code: exc.code ?? null, meta: { cmd } });
    }
    return;
  }
  if (code !== 0) {
    const err = payload && typeof payload === 'object' ? payload.error ?? null : null;
    runtimeLog.warn('cli', 'cli.nonzero', { status: code, ms, err, meta: { cmd } });
    return;
  }
  if (TASK_COMMANDS.has(args.command) || ms >= 2000) {
    runtimeLog.emit(cliDoneLevel(args, ms), 'cli', 'cli.done', { status: 0, ms, meta: { cmd } });
  }
}

function isDataError(error) {
  return Boolean(error?.code && String(error.code).startsWith('E'))
    || String(error?.message || '').includes('SQLITE')
    || error?.name === 'DataError';
}

async function runMain(args, argv) {
  const started = performance.now();
  if (args.headless || args.headed) process.env.AUTOSKILL_HEADED = args.headless ? '0' : '1';
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  let result;
  let code;
  try {
    const mode = process.env.AUTOSKILL_BRIDGE || 'auto';
    const boundDataStatus = args.command === 'data' && args.action === 'status'
      && (args.runtime_context || process.env.AUTOSKILL_RUNTIME_CONTEXT);
    if (boundDataStatus && mode !== 'off') {
      return await delegate(args, argv, '当前命令已绑定 autoSkill 后台数据目录');
    }
    const localData = args.command === 'data' && mode !== 'on';
    if (args.command !== 'dashboard' && mode !== 'off' && !localData) {
      const reason = mode === 'on' ? '已设置 AUTOSKILL_BRIDGE=on' : paths.restricted();
      if (reason) return await delegate(args, argv, reason);
      const statefulCommand = args.command === 'record' || args.command === 'browser'
        || args.command === 'qa' || args.command === 'check'
        || args.command === 'run-status' || (args.command === 'run' && args.async);
      if (statefulCommand) {
        const bridge = await import('./bridge.mjs');
        const [port] = await bridge.service();
        if (port !== null) return await delegate(args, argv, '已检测到正在运行的 autoSkill 后台服务');
      }
    }
    const countedPlan = args.command === 'plan' && args.action === 'write'
      && args.expected_cases !== null && args.expected_cases !== undefined;
    if (args.command !== 'data' && args.command !== 'dashboard' && args.command !== 'captcha' && !countedPlan) {
      initializeWorkspace();
    }
    if (args.command !== 'dashboard') {
      process.stdout.write = (chunk, encoding, cb) => process.stderr.write(chunk, encoding, cb);
    }
    try {
      [result, code] = await dispatch(args);
    } finally {
      process.stdout.write = originalStdoutWrite;
    }
  } catch (error) {
    process.stdout.write = originalStdoutWrite;
    const isExpected = error instanceof session.RecordError
      || error instanceof agent.AgentError
      || error instanceof StepError
      || [
        'ScreenshotError', 'DataError', 'MissingVariablesError', 'ExecutionRequestError',
        'FolderConflictError', 'CaseEditConflictError', 'DeliveryConflictError', 'Error',
      ].includes(error?.name);
    if (isExpected && !(error instanceof TypeError) && !(error instanceof ReferenceError) && !(error instanceof SyntaxError) && !isDataError(error)) {
      logCli(args, argv, 2, started, { exc: error });
      return emit({ error: String(error.message || error), code: error.code || error.reason || 'validation_error', details: error.details || {} }, 2);
    }
    logCli(args, argv, 2, started, { exc: error });
    process.stderr.write(`${error?.stack || error}\n`);
    const reason = isDataError(error) && args.command !== 'data' ? paths.restricted() : '';
    const message = isDataError(error)
      ? `${reason ? `读写 autoSkill 数据失败（${reason}）` : '读写 autoSkill 数据失败'}：${error.name || 'Error'}: ${error.message}`
      : `autoSkill 内部错误：${error?.name || 'Error'}: ${error?.message || error}（详细信息在标准错误输出里）`;
    return emit({ error: message.slice(0, 600) }, 2);
  }
  logCli(args, argv, code, started, { payload: result });
  return emit(result, code);
}

export async function main(argv = null) {
  const rawArgv = cliArguments.hoistRootFlags(argv === null ? process.argv.slice(2) : argv);
  let args;
  try {
    args = cliArguments.parseCommand(rawArgv);
    commandInput.runtimeContext(args.runtime_context || process.env.AUTOSKILL_RUNTIME_CONTEXT);
    if (args.host_session !== undefined && args.host_session !== null) {
      process.env.AUTOSKILL_HOST_SESSION_ID = args.host_session;
    }
  } catch (error) {
    if (error instanceof cliArguments.CliHelp) {
      process.stdout.write(error.message);
      return 0;
    }
    return emit({ error: String(error?.message || error), code: 'validation_error' }, 2);
  }
  const identity = args.session !== undefined && args.session !== null ? args.session : taskContext.sessionId();
  return await taskContext.withSession(identity, () => runMain(args, rawArgv));
}

export const run_summary = runSummary;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
