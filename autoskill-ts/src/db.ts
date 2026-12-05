import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
// Node.js 24 native built-in SQLite (zero C++ build dependencies)
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: any };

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

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA temp_store=MEMORY;
PRAGMA cache_size=-32000;

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  total_cases INTEGER NOT NULL,
  pass_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  blocked_count INTEGER NOT NULL,
  not_run_count INTEGER NOT NULL,
  flaky_count INTEGER NOT NULL,
  unverified_count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_proj_time ON runs(project_id, finished_at DESC);

CREATE TABLE IF NOT EXISTS case_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  case_id TEXT NOT NULL,
  title TEXT NOT NULL,
  module TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  message TEXT NOT NULL,
  evidence_path TEXT NOT NULL,
  executed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_proj_case ON case_results(project_id, case_id, id DESC);

CREATE TABLE IF NOT EXISTS case_latest_state (
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  case_id TEXT NOT NULL,
  title TEXT NOT NULL,
  module TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  last_run_id TEXT NOT NULL,
  message TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, env_name, case_id)
);
CREATE INDEX IF NOT EXISTS idx_latest_proj_env_status ON case_latest_state(project_id, env_name, status);

CREATE TABLE IF NOT EXISTS daily_project_metrics (
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  stat_date TEXT NOT NULL,
  run_count INTEGER NOT NULL DEFAULT 0,
  pass_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  avg_duration_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, env_name, stat_date)
);

CREATE TABLE IF NOT EXISTS bugs (
  bug_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  case_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  expected TEXT NOT NULL,
  actual TEXT NOT NULL,
  evidence_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bugs_proj_time ON bugs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS load_runs (
  load_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  engine TEXT NOT NULL,
  url TEXT NOT NULL,
  users INTEGER NOT NULL,
  duration_s INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  rps REAL NOT NULL,
  p50_ms REAL NOT NULL,
  p95_ms REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
  schedule_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  env_name TEXT NOT NULL,
  interval_min INTEGER NOT NULL,
  scope TEXT NOT NULL DEFAULT 'verified',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`;

export class StateStore {
  private readonly db: any;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  recordRun(input: RunRecordInput): void {
    const counts = { pass: 0, fail: 0, blocked: 0, not_run: 0, flaky: 0, unverified: 0 };
    for (const r of input.results) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const statDate = input.finishedAt.slice(0, 10);

    const insRun = this.db.prepare(
      'INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const insRes = this.db.prepare(
      'INSERT INTO case_results(run_id,project_id,env_name,case_id,title,module,priority,status,duration_ms,message,evidence_path,executed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const upLatest = this.db.prepare(
      'INSERT OR REPLACE INTO case_latest_state VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const upBug = this.db.prepare(
      'INSERT OR REPLACE INTO bugs VALUES (?,?,?,?,?,?,?,?,?,\'open\',?)',
    );
    const upDaily = this.db.prepare(`
      INSERT INTO daily_project_metrics VALUES (?,?,?,1,?,?,?,?)
      ON CONFLICT(project_id, env_name, stat_date) DO UPDATE SET
        run_count = run_count + 1,
        pass_count = pass_count + excluded.pass_count,
        fail_count = fail_count + excluded.fail_count,
        blocked_count = blocked_count + excluded.blocked_count,
        avg_duration_ms = (avg_duration_ms * run_count + excluded.avg_duration_ms) / (run_count + 1)
    `);

    this.db.exec('BEGIN');
    try {
      insRun.run(
        input.runId, input.projectId, input.envName, input.startedAt, input.finishedAt,
        input.durationMs, input.results.length, counts.pass, counts.fail, counts.blocked,
        counts.not_run, counts.flaky, counts.unverified,
      );
      for (const r of input.results) {
        insRes.run(
          input.runId, input.projectId, input.envName, r.caseId, r.title, r.module,
          r.priority, r.status, r.durationMs, r.message, r.evidencePath || '', input.finishedAt,
        );
        upLatest.run(
          input.projectId, input.envName, r.caseId, r.title, r.module, r.priority,
          r.status, r.status === 'pass' ? 1 : 0, r.durationMs, input.runId, r.message, input.finishedAt,
        );
        if (r.status === 'fail' || r.status === 'blocked') {
          upBug.run(
            `BUG-${r.caseId}-${input.runId.slice(-6)}`, input.projectId, input.envName,
            r.caseId, input.runId, r.title, r.expected || '', r.message, r.evidencePath || '', input.finishedAt,
          );
        }
      }
      upDaily.run(input.projectId, input.envName, statDate, counts.pass, counts.fail, counts.blocked, input.durationMs);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private buildWhere(projectId?: string, envName?: string, status?: string): { clause: string; params: any[] } {
    const conds: string[] = [];
    const params: any[] = [];
    if (projectId) { conds.push('project_id = ?'); params.push(projectId); }
    if (envName) { conds.push('env_name = ?'); params.push(envName); }
    if (status) { conds.push('status = ?'); params.push(status); }
    return { clause: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
  }

  getOverview(projectId?: string, envName?: string): Record<string, any> {
    const { clause, params } = this.buildWhere(projectId, envName);
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(status = 'pass'), 0) AS passCount,
             COALESCE(SUM(status = 'fail'), 0) AS failCount,
             COALESCE(SUM(status = 'blocked'), 0) AS blockedCount,
             COALESCE(SUM(verified = 1), 0) AS verifiedCount
      FROM case_latest_state ${clause}
    `).get(...params);
    const recentRuns = this.db.prepare(
      `SELECT run_id AS runId, project_id AS projectId, env_name AS envName, total_cases AS totalCases, pass_count AS passCount, fail_count AS failCount, duration_ms AS durationMs, finished_at AS finishedAt FROM runs ${clause} ORDER BY finished_at DESC LIMIT 10`,
    ).all(...params);
    const dailyMetrics = this.db.prepare(
      `SELECT stat_date AS statDate, run_count AS runCount, pass_count AS passCount, fail_count AS failCount, blocked_count AS blockedCount, avg_duration_ms AS avgDurationMs FROM daily_project_metrics ${clause} ORDER BY stat_date DESC LIMIT 14`,
    ).all(...params);
    return { summary: { ...row }, recentRuns, dailyMetrics };
  }

  listCasesPaginated(opts: { projectId?: string; envName?: string; status?: string; page?: number; pageSize?: number }) {
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = Math.max(1, opts.pageSize ?? 20);
    const { clause, params } = this.buildWhere(opts.projectId, opts.envName, opts.status);
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM case_latest_state ${clause}`).get(...params).c);
    const items = this.db.prepare(`
      SELECT project_id AS projectId, env_name AS envName, case_id AS caseId, title, module, priority,
             status, verified, duration_ms AS durationMs, last_run_id AS lastRunId, message, updated_at AS updatedAt
      FROM case_latest_state ${clause} ORDER BY case_id LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize);
    return { total, page, pageSize, items };
  }

  listRunsPaginated(projectId?: string, page = 1, pageSize = 20) {
    const { clause, params } = this.buildWhere(projectId);
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM runs ${clause}`).get(...params).c);
    const items = this.db.prepare(`
      SELECT run_id AS runId, project_id AS projectId, env_name AS envName, total_cases AS totalCases,
             pass_count AS passCount, fail_count AS failCount, blocked_count AS blockedCount,
             duration_ms AS durationMs, finished_at AS finishedAt
      FROM runs ${clause} ORDER BY finished_at DESC LIMIT ? OFFSET ?
    `).all(...params, pageSize, (Math.max(1, page) - 1) * pageSize);
    return { total, page, pageSize, items };
  }

  listBugs(projectId?: string) {
    const { clause, params } = this.buildWhere(projectId);
    return this.db.prepare(`
      SELECT bug_id AS bugId, project_id AS projectId, env_name AS envName, case_id AS caseId,
             run_id AS runId, title, expected, actual, evidence_path AS evidencePath, status, created_at AS createdAt
      FROM bugs ${clause} ORDER BY created_at DESC LIMIT 100
    `).all(...params);
  }

  recordLoadRun(projectId: string, envName: string, summary: LoadRunSummary): void {
    this.db.prepare('INSERT INTO load_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      summary.loadId, projectId, envName, summary.engine, summary.url, summary.users,
      summary.durationS, summary.requests, summary.failures, summary.rps, summary.p50Ms, summary.p95Ms,
      new Date().toISOString(),
    );
  }

  listLoadRuns(projectId?: string) {
    const { clause, params } = this.buildWhere(projectId);
    return this.db.prepare(`
      SELECT load_id AS loadId, project_id AS projectId, env_name AS envName, engine, url, users,
             duration_s AS durationS, requests, failures, rps, p50_ms AS p50Ms, p95_ms AS p95Ms, created_at AS createdAt
      FROM load_runs ${clause} ORDER BY created_at DESC LIMIT 50
    `).all(...params);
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
    this.db.prepare('INSERT INTO schedules VALUES (?,?,?,?,?,1,?)').run(
      item.scheduleId, item.projectId, item.envName, item.intervalMin, item.scope, item.createdAt,
    );
    return item;
  }

  listSchedules(projectId?: string): ScheduleItem[] {
    const { clause, params } = this.buildWhere(projectId);
    return this.db.prepare(`
      SELECT schedule_id AS scheduleId, project_id AS projectId, env_name AS envName,
             interval_min AS intervalMin, scope, enabled, created_at AS createdAt
      FROM schedules ${clause} ORDER BY created_at DESC
    `).all(...params).map((r: any) => ({ ...r, enabled: Boolean(r.enabled) }));
  }

  deleteSchedule(scheduleId: string): void {
    this.db.prepare('DELETE FROM schedules WHERE schedule_id = ?').run(scheduleId);
  }
}
