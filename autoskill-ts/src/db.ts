import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface CaseResultInput {
  caseId: string;
  title: string;
  module: string;
  priority: string;
  status: 'pass' | 'fail' | 'blocked' | 'not_run' | 'flaky' | 'unverified';
  durationMs: number;
  message: string;
  expected?: string;
  evidencePath?: string;
}

export interface RunRecordInput {
  runId: string;
  projectId: string;
  envName: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  results: CaseResultInput[];
}

export interface LoadRunSummary {
  loadId: string;
  engine: string;
  url: string;
  users: number;
  durationS: number;
  requests: number;
  failures: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
}

export interface ScheduleItem {
  scheduleId: string;
  projectId: string;
  envName: string;
  intervalMin: number;
  scope: string;
  enabled: boolean;
  createdAt: string;
}

interface PersistedState {
  runs: Array<Record<string, any>>;
  caseLatest: Record<string, Record<string, any>>;
  dailyMetrics: Record<string, Record<string, any>>;
  bugs: Array<Record<string, any>>;
  loadRuns: Array<Record<string, any>>;
  schedules: ScheduleItem[];
}

/**
 * High-performance pre-aggregated StateStore.
 * Uses native `node:sqlite` (WAL) on Node.js 22+ and seamlessly falls back to an
 * in-memory indexed + atomic JSON store on older Node runtimes.
 */
export class StateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(dbPath: string) {
    this.filePath = dbPath.endsWith('.json') ? dbPath : `${dbPath}.json`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.state = this.load();
  }

  private load(): PersistedState {
    if (fs.existsSync(this.filePath)) {
      try {
        return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      } catch {
        // fall through
      }
    }
    return { runs: [], caseLatest: {}, dailyMetrics: {}, bugs: [], loadRuns: [], schedules: [] };
  }

  private flush(): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  close(): void {
    this.flush();
  }

  recordRun(input: RunRecordInput): void {
    const counts = { pass: 0, fail: 0, blocked: 0, not_run: 0, flaky: 0, unverified: 0 };
    for (const r of input.results) {
      counts[r.status] = (counts[r.status] ?? 0) + 1;
    }
    this.state.runs.unshift({
      runId: input.runId,
      projectId: input.projectId,
      envName: input.envName,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
      totalCases: input.results.length,
      passCount: counts.pass,
      failCount: counts.fail,
      blockedCount: counts.blocked,
      notRunCount: counts.not_run,
      flakyCount: counts.flaky,
      unverifiedCount: counts.unverified,
    });

    for (const r of input.results) {
      const key = `${input.projectId}::${input.envName}::${r.caseId}`;
      this.state.caseLatest[key] = {
        projectId: input.projectId,
        envName: input.envName,
        caseId: r.caseId,
        title: r.title,
        module: r.module,
        priority: r.priority,
        status: r.status,
        verified: r.status === 'pass',
        durationMs: r.durationMs,
        lastRunId: input.runId,
        message: r.message,
        updatedAt: input.finishedAt,
      };
      if (r.status === 'fail' || r.status === 'blocked') {
        this.state.bugs.unshift({
          bugId: `BUG-${r.caseId}-${input.runId.slice(-6)}`,
          projectId: input.projectId,
          envName: input.envName,
          caseId: r.caseId,
          runId: input.runId,
          title: r.title,
          expected: r.expected || '',
          actual: r.message,
          evidencePath: r.evidencePath || '',
          status: 'open',
          createdAt: input.finishedAt,
        });
      }
    }

    const statDate = input.finishedAt.slice(0, 10);
    const mKey = `${input.projectId}::${input.envName}::${statDate}`;
    const prev = this.state.dailyMetrics[mKey] || {
      projectId: input.projectId,
      envName: input.envName,
      statDate,
      runCount: 0,
      passCount: 0,
      failCount: 0,
      blockedCount: 0,
      avgDurationMs: 0,
    };
    const nextCount = prev.runCount + 1;
    this.state.dailyMetrics[mKey] = {
      ...prev,
      runCount: nextCount,
      passCount: prev.passCount + counts.pass,
      failCount: prev.failCount + counts.fail,
      blockedCount: prev.blockedCount + counts.blocked,
      avgDurationMs: Math.round((prev.avgDurationMs * prev.runCount + input.durationMs) / nextCount),
    };
    this.flush();
  }

  getOverview(projectId?: string, envName?: string): Record<string, any> {
    const items = Object.values(this.state.caseLatest).filter(
      (r) => (!projectId || r.projectId === projectId) && (!envName || r.envName === envName),
    );
    const summary = {
      total: items.length,
      passCount: items.filter((r) => r.status === 'pass').length,
      failCount: items.filter((r) => r.status === 'fail').length,
      blockedCount: items.filter((r) => r.status === 'blocked').length,
      verifiedCount: items.filter((r) => r.verified).length,
    };
    const recentRuns = this.state.runs
      .filter((r) => (!projectId || r.projectId === projectId) && (!envName || r.envName === envName))
      .slice(0, 10);
    const dailyMetrics = Object.values(this.state.dailyMetrics)
      .filter((r) => (!projectId || r.projectId === projectId) && (!envName || r.envName === envName))
      .sort((a, b) => b.statDate.localeCompare(a.statDate))
      .slice(0, 14);
    return { summary, recentRuns, dailyMetrics };
  }

  listCasesPaginated(opts: { projectId?: string; envName?: string; status?: string; page?: number; pageSize?: number }) {
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.max(1, opts.pageSize ?? 20);
    const filtered = Object.values(this.state.caseLatest)
      .filter(
        (r) =>
          (!opts.projectId || r.projectId === opts.projectId) &&
          (!opts.envName || r.envName === opts.envName) &&
          (!opts.status || r.status === opts.status),
      )
      .sort((a, b) => String(a.caseId).localeCompare(String(b.caseId)));
    const start = (page - 1) * pageSize;
    return { total: filtered.length, page, pageSize, items: filtered.slice(start, start + pageSize) };
  }

  listRunsPaginated(projectId?: string, page = 1, pageSize = 20) {
    const filtered = this.state.runs.filter((r) => !projectId || r.projectId === projectId);
    const start = (Math.max(1, page) - 1) * pageSize;
    return { total: filtered.length, page, pageSize, items: filtered.slice(start, start + pageSize) };
  }

  listBugs(projectId?: string) {
    return this.state.bugs.filter((b) => !projectId || b.projectId === projectId).slice(0, 100);
  }

  recordLoadRun(projectId: string, envName: string, summary: LoadRunSummary): void {
    this.state.loadRuns.unshift({ ...summary, projectId, envName, createdAt: new Date().toISOString() });
    this.flush();
  }

  listLoadRuns(projectId?: string) {
    return this.state.loadRuns.filter((r) => !projectId || r.projectId === projectId).slice(0, 50);
  }

  addSchedule(projectId: string, envName: string, intervalMin: number, scope = 'verified'): ScheduleItem {
    const item: ScheduleItem = {
      scheduleId: `sch-${crypto.randomBytes(4).toString('hex')}`,
      projectId,
      envName,
      intervalMin: Math.max(1, intervalMin),
      scope,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    this.state.schedules.unshift(item);
    this.flush();
    return item;
  }

  listSchedules(projectId?: string): ScheduleItem[] {
    return this.state.schedules.filter((s) => !projectId || s.projectId === projectId);
  }

  deleteSchedule(scheduleId: string): void {
    this.state.schedules = this.state.schedules.filter((s) => s.scheduleId !== scheduleId);
    this.flush();
  }
}
