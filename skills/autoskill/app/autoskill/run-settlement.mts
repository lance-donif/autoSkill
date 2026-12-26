// Run summary formatting, exit-code settlement, and run-completion waiting extracted from cli.mts to break SCC #2.
import { textOrEmpty } from './core/text.mts';
import { setTimeout as delay } from 'node:timers/promises';
import * as candidatePublication from './candidate-publication-core.mts';
import * as database from './database.mts';
import * as plan from './plan.mts';
import * as runner from './runner.mts';
import * as taskReports from './task-reports.mts';
import * as taskState from './task-state.mts';

type Rec = Record<string, unknown>;

const STATUS_TEXT: Readonly<Record<string, string>> = Object.freeze({
  Pass: '通过',
  Fail: '失败',
  Blocked: '阻塞',
  Cancelled: '已取消',
});

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'Error');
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
  const totals = taskState.runValues(
    run as Parameters<typeof taskState.runValues>[0],
    { results: rows as Parameters<typeof taskState.runValues>[1] extends { results?: infer R } ? R : never },
  ) as Rec;
  const recorded = (totals.recorded_counts && typeof totals.recorded_counts === 'object' ? totals.recorded_counts : {}) as Rec;
  const blocked = rows !== null
    ? rows.filter((item) => !item.prerequisite && item.status === 'Blocked').length
    : (run.status !== 'Cancelled' ? Number(recorded.blocked || 0) : 0);
  const passed = Number(totals.passed || 0);
  const failed = Number(totals.failed || 0);
  const notRun = Number(totals.not_run || 0);
  const total = Number(run.total || 0);
  const executed = total > 0 ? Math.min(total, passed + failed) : passed + failed;
  const statusStr = textOrEmpty(run.status);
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
  const rawWait = Number(waitSeconds);
  const clampedWait = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : 0;
  const deadlineMs = performance.now() + clampedWait * 1000;
  let timedOut = false;
  const runsOut: Rec[] = [];
  const lastIndex = runIds.length - 1;
  for (const [idx, runId] of runIds.entries()) {
    const [run, oneTimeout] = await waitForRun(runId, deadlineMs);
    timedOut = timedOut || oneTimeout;
    if (!oneTimeout && run && database.FINISHED.includes(String(run.status))) {
      try {
        const folders = new Set<string>();
        for (const [, , folder] of candidatePublication.designBindings(run as Parameters<typeof candidatePublication.designBindings>[0])) {
          if (folder) folders.add(String(folder));
        }
        for (const folder of folders) {
          plan.sync({ quiet: true, folder, runId: String(run.id) });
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
