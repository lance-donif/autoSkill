import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BLOOD_BIN = process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood';
const EXPORT_SCRIPT = resolve('skills/autoskill/scripts/export-report.mjs');

function canonNetstringDigest(prefix, domain, fields) {
  let frame = `AUTOSKILL_CANON_V1\n${domain}\n${fields.length}\n`;
  for (const f of fields) {
    const s = String(f);
    frame += `${Buffer.byteLength(s, 'utf8')}:${s},`;
  }
  return `${prefix}:${createHash('sha256').update(frame, 'utf8').digest('hex')}`;
}

function canonCaseVer(c) {
  return canonNetstringDigest('cs1', 'case:v1', [
    c.project_id,
    c.id,
    (c.kind || 'ui').trim().toLowerCase(),
    String(c.oracle_status ?? 200),
    String(c.json_checks ?? 0),
    String(c.side_effects ?? 0),
    '',
  ]);
}

function canonRecVer(rec) {
  const fields = [rec.project_id, rec.case_id, String(rec.steps.length)];
  for (const st of rec.steps) {
    fields.push((st.action || '').trim().toLowerCase());
    fields.push((st.by || '').trim().toLowerCase());
    fields.push((st.target || '').trim());
    fields.push(st.value || '');
  }
  return canonNetstringDigest('rc1', 'recording:v1', fields);
}

function canonCfgVer(settings, proj) {
  return canonNetstringDigest('cfg1', 'config:v1', [
    settings.loopback_only ? 'true' : 'false',
    String(settings.default_timeout_ms ?? 30000),
    (settings.runner || 'agent-browser').trim().toLowerCase(),
    settings.headed ? 'true' : 'false',
    (settings.browser || 'system').trim(),
    proj.active_environment_id || '',
    proj.base_url || '',
    proj.active_account_id || '',
  ]);
}

function seedAutoskillDb(dataDir, state) {
  const dbPath = join(dataDir, 'autoskill.db');
  const db = new DatabaseSync(dbPath);
  try {
    const ddls = [
      "CREATE TABLE IF NOT EXISTS autoskill_schema_meta (schema_version INTEGER PRIMARY KEY CHECK(schema_version = 4), checkpoint_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', updated_at TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS autoskill_revisions (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '')",
      'CREATE TABLE IF NOT EXISTS autoskill_global_stats (id INTEGER PRIMARY KEY CHECK(id = 1), projects_n INTEGER NOT NULL DEFAULT 0, cases_n INTEGER NOT NULL DEFAULT 0, cases_ui_n INTEGER NOT NULL DEFAULT 0, cases_api_n INTEGER NOT NULL DEFAULT 0, runs_n INTEGER NOT NULL DEFAULT 0, runs_passed_n INTEGER NOT NULL DEFAULT 0, runs_failed_n INTEGER NOT NULL DEFAULT 0, runs_other_n INTEGER NOT NULL DEFAULT 0, knowledge_n INTEGER NOT NULL DEFAULT 0, recordings_n INTEGER NOT NULL DEFAULT 0, tasks_n INTEGER NOT NULL DEFAULT 0, tasks_enabled_n INTEGER NOT NULL DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS autoskill_project_stats (project_id TEXT PRIMARY KEY, cases_n INTEGER NOT NULL DEFAULT 0, cases_ui_n INTEGER NOT NULL DEFAULT 0, cases_api_n INTEGER NOT NULL DEFAULT 0, runs_n INTEGER NOT NULL DEFAULT 0, runs_passed_n INTEGER NOT NULL DEFAULT 0, runs_failed_n INTEGER NOT NULL DEFAULT 0, runs_other_n INTEGER NOT NULL DEFAULT 0, knowledge_n INTEGER NOT NULL DEFAULT 0, recordings_n INTEGER NOT NULL DEFAULT 0, tasks_n INTEGER NOT NULL DEFAULT 0, tasks_enabled_n INTEGER NOT NULL DEFAULT 0)',
      "CREATE TABLE IF NOT EXISTS autoskill_settings (id INTEGER PRIMARY KEY CHECK(id = 1), theme TEXT NOT NULL DEFAULT 'system', browser TEXT NOT NULL DEFAULT 'system', loopback_only INTEGER NOT NULL DEFAULT 1, default_timeout_ms INTEGER NOT NULL DEFAULT 30000, runner TEXT NOT NULL DEFAULT 'agent-browser', headed INTEGER NOT NULL DEFAULT 1, sync_dir TEXT NOT NULL DEFAULT '', error_dir TEXT NOT NULL DEFAULT '', dsh_compaction_enabled INTEGER NOT NULL DEFAULT 0, dsh_compaction_tier TEXT NOT NULL DEFAULT '128k', jev_enabled INTEGER NOT NULL DEFAULT 0, jev_url TEXT NOT NULL DEFAULT '', jev_model TEXT NOT NULL DEFAULT '', jev_auto INTEGER NOT NULL DEFAULT 1, jev_configured INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '', active_environment_id TEXT NOT NULL DEFAULT '', active_account_id TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_cases (project_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'ui', oracle_status INTEGER NOT NULL DEFAULT 200, json_checks INTEGER NOT NULL DEFAULT 0, side_effects INTEGER NOT NULL DEFAULT 0, folder_id TEXT NOT NULL DEFAULT '', has_api INTEGER NOT NULL DEFAULT 0, api_method TEXT NOT NULL DEFAULT '', api_url TEXT NOT NULL DEFAULT '', api_path TEXT NOT NULL DEFAULT '', case_version TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, id))",
      "CREATE TABLE IF NOT EXISTS autoskill_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL DEFAULT '', recording_id TEXT NOT NULL DEFAULT '', recording_version TEXT NOT NULL DEFAULT '', api_version TEXT NOT NULL DEFAULT '', config_version TEXT NOT NULL DEFAULT '', version_scheme TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'ui', completed_steps INTEGER NOT NULL DEFAULT 0, report_exported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_knowledge (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'general', title TEXT NOT NULL DEFAULT '', content_len INTEGER NOT NULL DEFAULT 0, content_hash TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_knowledge_bodies (id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS autoskill_recordings (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', browser_session TEXT NOT NULL DEFAULT '', activity_revision INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_recording_steps (recording_id TEXT NOT NULL, step_index INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, by_kind TEXT NOT NULL, target TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (recording_id, step_index))",
      "CREATE TABLE IF NOT EXISTS autoskill_recording_scripts (recording_id TEXT PRIMARY KEY, generated_script TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS autoskill_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, environment_id TEXT NOT NULL DEFAULT '', account_id TEXT NOT NULL DEFAULT '', headed INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, rule_kind TEXT NOT NULL DEFAULT 'manual', rule_minutes INTEGER NOT NULL DEFAULT 0, rule_time TEXT NOT NULL DEFAULT '', rule_days_csv TEXT NOT NULL DEFAULT '', rule_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', rule_at TEXT NOT NULL DEFAULT '', rule_text TEXT NOT NULL DEFAULT '', next_due TEXT NOT NULL DEFAULT '', next_due_ms INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT '', last_run_id TEXT NOT NULL DEFAULT '', last_finished TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', worker_status TEXT NOT NULL DEFAULT 'queued' CHECK(worker_status IN ('queued','claimed','running','passed','failed','blocked','cancelled','interrupted')), revision INTEGER NOT NULL DEFAULT 1, claim_token TEXT NOT NULL DEFAULT '', worker_id TEXT NOT NULL DEFAULT '', lease_until TEXT NOT NULL DEFAULT '', lease_until_ms INTEGER NOT NULL DEFAULT 0, last_heartbeat_ms INTEGER NOT NULL DEFAULT 0, completed_steps INTEGER NOT NULL DEFAULT 0, write_in_flight INTEGER NOT NULL DEFAULT 0, cleanup_pending INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0, issued_actions INTEGER NOT NULL DEFAULT 0)",
      'CREATE TABLE IF NOT EXISTS autoskill_run_steps (run_id TEXT NOT NULL, step_index INTEGER NOT NULL, parent_step_index INTEGER NOT NULL DEFAULT -1, role TEXT NOT NULL DEFAULT \'\', action TEXT NOT NULL, status TEXT NOT NULL, evidence_path TEXT NOT NULL DEFAULT \'\', error_code TEXT NOT NULL DEFAULT \'\', recorded_at TEXT NOT NULL DEFAULT \'\', PRIMARY KEY (run_id, step_index))',
    ];
    for (const ddl of ddls) db.exec(ddl);
    db.exec('PRAGMA user_version = 4');
    db.prepare("INSERT OR REPLACE INTO autoskill_schema_meta (schema_version, checkpoint_id, state, updated_at) VALUES (4, 'init', 'ready', '')").run();
    const s = state.settings || {};
    db.prepare(
      'INSERT OR REPLACE INTO autoskill_settings (id, theme, browser, loopback_only, default_timeout_ms, runner, headed, sync_dir, error_dir, dsh_compaction_enabled, dsh_compaction_tier, jev_enabled, jev_url, jev_model, jev_auto, jev_configured) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      s.theme || 'system',
      s.browser || 'system',
      s.loopback_only === false ? 0 : 1,
      Number(s.default_timeout_ms ?? 30000),
      s.runner || 'agent-browser',
      s.headed === false ? 0 : 1,
      s.sync_dir || '',
      s.error_dir || '',
      s.dsh_compaction?.enabled ? 1 : 0,
      s.dsh_compaction?.tier || '128k',
      s.jev?.enabled ? 1 : 0,
      s.jev?.url || '',
      s.jev?.model || '',
      s.jev?.auto === false ? 0 : 1,
      s.jev?.configured ? 1 : 0,
    );
    db.prepare("INSERT OR REPLACE INTO autoskill_revisions (id, revision, updated_at) VALUES (1, ?, '')").run(Number(state.revision || 0));
    const insProj = db.prepare('INSERT OR REPLACE INTO autoskill_projects (id, name, base_url, active_environment_id, active_account_id) VALUES (?, ?, ?, ?, ?)');
    for (const p of state.projects || []) insProj.run(p.id, p.name || '', p.base_url || '', p.active_environment_id || '', p.active_account_id || '');
    const insCase = db.prepare('INSERT OR REPLACE INTO autoskill_cases (project_id, id, title, kind, oracle_status, json_checks, side_effects, folder_id, case_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const c of state.cases || []) insCase.run(c.project_id || '', c.id, c.title || '', c.kind || 'ui', Number(c.oracle_status ?? 200), Number(c.json_checks ?? 0), Number(c.side_effects ?? 0), c.folder_id || '', canonCaseVer(c));
    const insRun = db.prepare('INSERT OR REPLACE INTO autoskill_runs (id, project_id, case_id, case_version, recording_id, recording_version, api_version, config_version, version_scheme, status, reason, kind, completed_steps, report_exported, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of state.runs || []) insRun.run(r.id, r.project_id || '', r.case_id || '', r.case_version || '', r.recording_id || '', r.recording_version || '', r.api_version || '', r.config_version || '', r.version_scheme || '', r.status || '', r.reason || '', r.kind || 'ui', Number(r.completed_steps || 0), r.report_exported ? 1 : 0, r.created_at || '');
    const insStep = db.prepare('INSERT OR REPLACE INTO autoskill_run_steps (run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const st of state.run_steps || []) insStep.run(st.run_id, Number(st.step_index), Number(st.parent_step_index ?? -1), st.role || '', st.action || '', st.status || '', st.evidence_path || '', st.error_code || '', st.recorded_at || '');
    const insKb = db.prepare('INSERT OR REPLACE INTO autoskill_knowledge (id, project_id, category, title, content_len) VALUES (?, ?, ?, ?, ?)');
    const insKbBody = db.prepare('INSERT OR REPLACE INTO autoskill_knowledge_bodies (id, content) VALUES (?, ?)');
    for (const k of state.knowledge || []) {
      const content = k.content || '';
      insKb.run(k.id, k.project_id || '', k.category || 'general', k.title || '', content.length);
      insKbBody.run(k.id, content);
    }
    const insRec = db.prepare('INSERT OR REPLACE INTO autoskill_recordings (id, project_id, case_id, title, status, browser_session, activity_revision, step_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insRecStep = db.prepare('INSERT OR REPLACE INTO autoskill_recording_steps (recording_id, step_index, label, action, by_kind, target, value) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insRecScript = db.prepare('INSERT OR REPLACE INTO autoskill_recording_scripts (recording_id, generated_script) VALUES (?, ?)');
    for (const rc of state.recordings || []) {
      const steps = rc.steps || [];
      insRec.run(rc.id, rc.project_id || '', rc.case_id || '', rc.title || '', rc.status || '', rc.browser_session || '', Number(rc.activity_revision || 0), steps.length);
      steps.forEach((st, idx) => insRecStep.run(rc.id, idx, st.label || '', st.action || '', st.by || '', st.target || '', st.value || ''));
      if (rc.generated_script) insRecScript.run(rc.id, rc.generated_script);
    }
    const insTask = db.prepare('INSERT OR REPLACE INTO autoskill_tasks (id, project_id, title, status, last_status) VALUES (?, ?, ?, ?, ?)');
    for (const t of state.tasks || []) insTask.run(t.id, t.project_id || '', t.title || '', t.last_status || '', t.last_status || '');

    // Populate global and per-project stats counters.
    const cases = state.cases || [];
    const runs = state.runs || [];
    const recs = state.recordings || [];
    const kbs = state.knowledge || [];
    const tasks = state.tasks || [];
    const cntCases = (arr) => [arr.length, arr.filter((c) => (c.kind || 'ui') !== 'api').length, arr.filter((c) => c.kind === 'api').length];
    const cntRuns = (arr) => {
      let passed = 0, failed = 0, other = 0;
      for (const r of arr) {
        if (r.status === 'passed') passed++;
        else if (r.status === 'failed') failed++;
        else other++;
      }
      return [arr.length, passed, failed, other];
    };
    const [gc, gcu, gca] = cntCases(cases);
    const [gr, grp, grf, gro] = cntRuns(runs);
    db.prepare('INSERT OR REPLACE INTO autoskill_global_stats (id, projects_n, cases_n, cases_ui_n, cases_api_n, runs_n, runs_passed_n, runs_failed_n, runs_other_n, knowledge_n, recordings_n, tasks_n, tasks_enabled_n) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      (state.projects || []).length, gc, gcu, gca, gr, grp, grf, gro, kbs.length, recs.length, tasks.length, tasks.filter((t) => t.enabled).length,
    );
    for (const p of state.projects || []) {
      const [pc, pcu, pca] = cntCases(cases.filter((c) => c.project_id === p.id));
      const [pr, prp, prf, pro] = cntRuns(runs.filter((r) => r.project_id === p.id));
      db.prepare('INSERT OR REPLACE INTO autoskill_project_stats (project_id, cases_n, cases_ui_n, cases_api_n, runs_n, runs_passed_n, runs_failed_n, runs_other_n, knowledge_n, recordings_n, tasks_n, tasks_enabled_n) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        p.id, pc, pcu, pca, pr, prp, prf, pro,
        kbs.filter((k) => k.project_id === p.id).length,
        recs.filter((rc) => rc.project_id === p.id).length,
        tasks.filter((t) => t.project_id === p.id).length,
        tasks.filter((t) => t.project_id === p.id && t.enabled).length,
      );
    }
  } finally {
    db.close();
  }
}

async function startServeWithDataDir(t, dataDir) {
  const child = spawn(BLOOD_BIN, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'close');
    }
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  const info = JSON.parse(line);
  return { base: `http://127.0.0.1:${info.port}` };
}

test('4-way consistency: HTTP coverage/matrix, report/view, and export-report --view-json agree on A1 regression snapshot', async (t) => {
  if (!existsSync(BLOOD_BIN)) {
    t.skip(`autoskill-blood binary not found at ${BLOOD_BIN}`);
    return;
  }

  const dataDir = await mkdtemp(join(tmpdir(), 'autoskill-verdict-diff-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const pid = 'p-a1-diff';
  const snapshot = {
    revision: 1,
    loads: [],
    projects: [
      {
        id: pid,
        name: 'A1 四端一致性回归',
        base_url: 'http://127.0.0.1:9999',
        environments: [],
        active_environment_id: '',
        active_account_id: '',
        accounts: [],
      },
    ],
    cases: [
      {
        id: 'c-pass',
        project_id: pid,
        title: '有效录制通过用例',
        kind: 'ui',
        oracle_status: 200,
        json_checks: 0,
        side_effects: 0,
        folder_id: '',
      },
      {
        id: 'c-stale-unrun',
        project_id: pid,
        title: '旧录制通过后改断言重定稿用例',
        kind: 'ui',
        oracle_status: 200,
        json_checks: 0,
        side_effects: 0,
        folder_id: '',
      },
      {
        id: 'c-blocked',
        project_id: pid,
        title: '环境受阻用例',
        kind: 'ui',
        oracle_status: 200,
        json_checks: 0,
        side_effects: 0,
        folder_id: '',
      },
      {
        id: 'c-empty-rec',
        project_id: pid,
        title: '空 recording_id 异常运行用例',
        kind: 'ui',
        oracle_status: 200,
        json_checks: 0,
        side_effects: 0,
        folder_id: '',
      },
      {
        id: 'c-legacy-unattr',
        project_id: pid,
        title: '旧版无版本字段历史通过用例',
        kind: 'ui',
        oracle_status: 200,
        json_checks: 0,
        side_effects: 0,
        folder_id: '',
      },
    ],
    recordings: [
      {
        id: 'rec-pass-v1',
        project_id: pid,
        case_id: 'c-pass',
        title: '有效录制',
        status: 'finalized',
        steps: [{ label: '打开首页', action: 'goto', by: 'url', target: '/', value: '/' }],
        generated_script: '',
        browser_session: '',
        activity_revision: 1,
      },
      {
        id: 'rec-stale-old-v1',
        project_id: pid,
        case_id: 'c-stale-unrun',
        title: '重定稿前旧录制',
        status: 'finalized',
        steps: [{ label: '旧断言', action: 'assert_text', by: 'text', target: 'body', value: 'old' }],
        generated_script: '',
        browser_session: '',
        activity_revision: 1,
      },
      {
        id: 'rec-stale-v2',
        project_id: pid,
        case_id: 'c-stale-unrun',
        title: '重定稿后新录制',
        status: 'finalized',
        steps: [{ label: '校验新断言', action: 'assert_text', by: 'text', target: 'body', value: 'ok' }],
        generated_script: '',
        browser_session: '',
        activity_revision: 2,
      },
      {
        id: 'rec-empty-v1',
        project_id: pid,
        case_id: 'c-empty-rec',
        title: '空录制引用基准',
        status: 'finalized',
        steps: [{ label: '点击提交', action: 'click', by: 'role', target: 'submit', value: '' }],
        generated_script: '',
        browser_session: '',
        activity_revision: 1,
      },
      {
        id: 'rec-legacy-v1',
        project_id: pid,
        case_id: 'c-legacy-unattr',
        title: '旧版录制',
        status: 'finalized',
        steps: [{ label: '打开', action: 'goto', by: 'url', target: '/', value: '/' }],
        generated_script: '',
        browser_session: '',
        activity_revision: 1,
      },
    ],
    runs: [],
    knowledge: [],
    inventory: [],
    folders: [],
    tasks: [],
    secrets: [],
    settings: {
      theme: 'system',
      browser: 'system',
      loopback_only: true,
      default_timeout_ms: 30000,
      runner: 'agent-browser',
      headed: true,
      sync_dir: '',
      error_dir: '',
      dsh_compaction: { enabled: false, tier: '128k' },
      jev: { enabled: false, url: '', model: '', auto: true, configured: false },
    },
  };

  const cfgVer = canonCfgVer(snapshot.settings, snapshot.projects[0]);
  const byCase = new Map(snapshot.cases.map((c) => [c.id, c]));
  const byRec = new Map(snapshot.recordings.map((rc) => [rc.id, rc]));
  snapshot.runs = [
    {
      id: 'run-pass-1',
      project_id: pid,
      case_id: 'c-pass',
      status: 'passed',
      reason: 'ok',
      kind: 'ui',
      recording_id: 'rec-pass-v1',
      completed_steps: 1,
      report_exported: false,
      case_version: canonCaseVer(byCase.get('c-pass')),
      recording_version: canonRecVer(byRec.get('rec-pass-v1')),
      api_version: '',
      config_version: cfgVer,
      version_scheme: 'AUTOSKILL_CANON_V1',
    },
    {
      id: 'run-stale-old-pass',
      project_id: pid,
      case_id: 'c-stale-unrun',
      status: 'passed',
      reason: 'ok',
      kind: 'ui',
      recording_id: 'rec-stale-old-v1',
      completed_steps: 1,
      report_exported: false,
      case_version: canonCaseVer(byCase.get('c-stale-unrun')),
      recording_version: canonRecVer(byRec.get('rec-stale-old-v1')),
      api_version: '',
      config_version: cfgVer,
      version_scheme: 'AUTOSKILL_CANON_V1',
    },
    {
      id: 'run-blocked-1',
      project_id: pid,
      case_id: 'c-blocked',
      status: 'blocked',
      reason: 'env_login_required',
      kind: 'ui',
      recording_id: '',
      completed_steps: 0,
      report_exported: false,
      case_version: canonCaseVer(byCase.get('c-blocked')),
      recording_version: '',
      api_version: '',
      config_version: cfgVer,
      version_scheme: 'AUTOSKILL_CANON_V1',
    },
    {
      id: 'run-empty-rec-1',
      project_id: pid,
      case_id: 'c-empty-rec',
      status: 'passed',
      reason: 'ok',
      kind: 'ui',
      recording_id: '',
      completed_steps: 1,
      report_exported: false,
      case_version: canonCaseVer(byCase.get('c-empty-rec')),
      recording_version: canonRecVer(byRec.get('rec-empty-v1')),
      api_version: '',
      config_version: cfgVer,
      version_scheme: 'AUTOSKILL_CANON_V1',
    },
    // Legacy pre-T01 run without version metadata -> MUST stay unattributed (never fake passed).
    {
      id: 'run-legacy-no-ver',
      project_id: pid,
      case_id: 'c-legacy-unattr',
      status: 'passed',
      reason: 'ok',
      kind: 'ui',
      recording_id: 'rec-legacy-v1',
      completed_steps: 1,
      report_exported: false,
    },
  ];
  snapshot.run_steps = [
    {
      run_id: 'run-pass-1',
      step_index: 0,
      parent_step_index: -1,
      role: 'default',
      action: 'goto',
      status: 'passed',
      evidence_path: '',
      error_code: '',
      recorded_at: '2026-12-29T00:00:00Z',
    },
  ];

  seedAutoskillDb(dataDir, snapshot);

  const { base } = await startServeWithDataDir(t, dataDir);

  // 1) Read HTTP coverage matrix
  const matrixRes = await fetch(`${base}/api/projects/${pid}/coverage/matrix`, {
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(matrixRes.status, 200);
  const matrix = await matrixRes.json();

  // 2) Read HTTP report/view
  const viewRes = await fetch(`${base}/api/projects/${pid}/report/view`, {
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(viewRes.status, 200);
  const view = await viewRes.json();

  // Verify coverage/matrix and report/view agree identically on all verdict counts.
  assert.equal(matrix.ok, true);
  assert.equal(view.ok, true);
  assert.equal(matrix.version_mode, 'canonical');
  assert.equal(view.version_mode, 'canonical');
  assert.equal(matrix.total, 5);
  assert.equal(view.total, 5);
  assert.equal(matrix.passed_count, 1);
  assert.equal(matrix.failed_count, 0);
  assert.equal(matrix.blocked_count, 1);
  assert.equal(matrix.unrun_count, 1);
  assert.equal(matrix.unverified_count, 2);

  assert.equal(view.verdict.passed, matrix.passed_count);
  assert.equal(view.verdict.failed, matrix.failed_count);
  assert.equal(view.verdict.blocked, matrix.blocked_count);
  assert.equal(view.verdict.unrun, matrix.unrun_count);
  assert.equal(view.verdict.unverified, matrix.unverified_count);
  assert.equal(view.blocked_count, matrix.blocked_count);
  assert.equal(view.unverified_count, matrix.unverified_count);

  const matrixByCase = new Map(matrix.items.map((it) => [it.case_id, it]));
  const viewByCase = new Map(view.items.map((it) => [it.case_id, it]));
  for (const cid of ['c-pass', 'c-stale-unrun', 'c-blocked', 'c-empty-rec', 'c-legacy-unattr']) {
    assert.equal(matrixByCase.get(cid).verdict, viewByCase.get(cid).verdict, `verdict mismatch on ${cid}`);
    assert.equal(matrixByCase.get(cid).evidence_status, viewByCase.get(cid).evidence_status, `evidence_status mismatch on ${cid}`);
    assert.equal(matrixByCase.get(cid).matched_run_id, viewByCase.get(cid).matched_run_id, `matched_run_id mismatch on ${cid}`);
    assert.equal(matrixByCase.get(cid).matched_recording_id, viewByCase.get(cid).matched_recording_id, `matched_recording_id mismatch on ${cid}`);
    assert.equal(matrixByCase.get(cid).case_version, viewByCase.get(cid).case_version, `case_version mismatch on ${cid}`);
  }
  assert.equal(matrixByCase.get('c-pass').verdict, 'passed');
  assert.equal(matrixByCase.get('c-pass').evidence_status, 'verified');
  assert.equal(matrixByCase.get('c-stale-unrun').verdict, 'unrun');
  assert.equal(matrixByCase.get('c-stale-unrun').evidence_status, 'stale_evidence');
  assert.equal(matrixByCase.get('c-stale-unrun').historical_passed_count, 1);
  assert.equal(matrixByCase.get('c-blocked').verdict, 'blocked');
  assert.equal(matrixByCase.get('c-empty-rec').verdict, 'unverified');
  assert.equal(matrixByCase.get('c-empty-rec').evidence_status, 'missing_recording');
  assert.equal(matrixByCase.get('c-empty-rec').matched_run_id, '');
  assert.equal(matrixByCase.get('c-legacy-unattr').verdict, 'unverified');
  assert.equal(matrixByCase.get('c-legacy-unattr').evidence_status, 'unattributed');
  assert.equal(matrixByCase.get('c-legacy-unattr').historical_passed_count, 1);

  // 3) Export report using live report/view JSON via --view-json
  const viewPath = join(dataDir, 'report-view.json');
  const outFromView = join(dataDir, 'export-from-view');
  await writeFile(viewPath, JSON.stringify(view), 'utf8');
  const { stdout: exportViewStdout } = await execFileAsync(process.execPath, [
    EXPORT_SCRIPT,
    '--view-json',
    viewPath,
    '--out-dir',
    outFromView,
  ]);
  const exportedView = JSON.parse(exportViewStdout);
  assert.equal(exportedView.ok, true);
  assert.equal(exportedView.cases, matrix.total);
  assert.equal(exportedView.passed, matrix.passed_count);
  assert.equal(exportedView.failed, matrix.failed_count);
  assert.equal(exportedView.blocked, matrix.blocked_count);
  assert.equal(exportedView.unverified, matrix.unverified_count);
  assert.equal(exportedView.unrun, matrix.unrun_count);

  const summaryMd = await readFile(join(outFromView, '测试简报.md'), 'utf8');
  assert.match(summaryMd, /通过 \*\*1\*\*/);
  assert.match(summaryMd, /阻塞 \*\*1\*\*/);
  assert.match(summaryMd, /待核实 \*\*2\*\*/);
  assert.match(summaryMd, /未执行 \*\*1\*\*/);

  // 4) Precomputed stale_evidence export check: old passed recording after re-finalization must not count as passed
  const staleViewPath = join(dataDir, 'stale-view.json');
  const outFromStale = join(dataDir, 'export-from-stale');
  const staleView = {
    project: view.project,
    summary: {
      cases: 3,
      passed: 0,
      failed: 0,
      blocked: 1,
      unverified: 1,
      unrun: 1,
      bugs: 0,
      locator_issues: 0,
      reported_runs: [],
    },
    cases: [
      { id: 'c-stale', project_id: pid, title: '旧录制通过后改断言重定稿', kind: 'ui', verdict: 'stale_evidence', evidence_status: 'stale_evidence' },
      { id: 'c-blk', project_id: pid, title: '阻塞用例', kind: 'ui', verdict: 'blocked', evidence_status: 'missing_recording' },
      { id: 'c-unv', project_id: pid, title: '空 recording_id 异常运行', kind: 'ui', verdict: 'unverified', evidence_status: 'missing_recording' },
    ],
    recordings: [],
    runs: [
      { id: 'run-old-pass', project_id: pid, case_id: 'c-stale', status: 'passed', recording_id: 'rec-old-v1' },
      { id: 'run-empty-rec', project_id: pid, case_id: 'c-unv', status: 'passed', recording_id: '' },
    ],
  };
  await writeFile(staleViewPath, JSON.stringify(staleView), 'utf8');
  const { stdout: exportStaleStdout } = await execFileAsync(process.execPath, [
    EXPORT_SCRIPT,
    '--view-json',
    staleViewPath,
    '--out-dir',
    outFromStale,
  ]);
  const exportedStale = JSON.parse(exportStaleStdout);
  assert.equal(exportedStale.ok, true);
  assert.equal(exportedStale.passed, 0);
  assert.equal(exportedStale.blocked, 1);
  assert.equal(exportedStale.unverified, 1);
  assert.equal(exportedStale.unrun, 1);
  assert.deepEqual(exportedStale.reported_runs, []);
});

test('T03 evidence parity: missing_evidence downgrades passed, corrupted_evidence flags anomalies, legacy rollback preserves raw rows', async (t) => {
  if (!existsSync(BLOOD_BIN)) {
    t.skip(`autoskill-blood binary not found at ${BLOOD_BIN}`);
    return;
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'autoskill-t03-parity-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const pid = 'p-t03-ev';
  const settings = {
    theme: 'system', browser: 'system', loopback_only: true, default_timeout_ms: 30000,
    runner: 'agent-browser', headed: true, sync_dir: '', error_dir: '',
    dsh_compaction: { enabled: false, tier: '128k' },
    jev: { enabled: false, url: '', model: '', auto: true, configured: false },
  };
  const project = { id: pid, name: 'T03 Evidence', base_url: 'http://127.0.0.1:9999', environments: [], active_environment_id: '', active_account_id: '', accounts: [] };
  const cMissing = { id: 'c-miss', project_id: pid, title: 'Missing steps pass', kind: 'ui', oracle_status: 200, json_checks: 0, side_effects: 0, folder_id: '' };
  const cCorrupt = { id: 'c-corr', project_id: pid, title: 'Corrupt cycle pass', kind: 'ui', oracle_status: 200, json_checks: 0, side_effects: 0, folder_id: '' };
  const rMiss = { id: 'rec-m', project_id: pid, case_id: 'c-miss', title: 'm', status: 'finalized', steps: [{ label: 'go', action: 'goto', by: 'url', target: '/', value: '/' }], generated_script: '', browser_session: '', activity_revision: 1 };
  const rCorr = { id: 'rec-c', project_id: pid, case_id: 'c-corr', title: 'c', status: 'finalized', steps: [{ label: 'go', action: 'goto', by: 'url', target: '/', value: '/' }], generated_script: '', browser_session: '', activity_revision: 1 };
  const cfgVer = canonCfgVer(settings, project);
  seedAutoskillDb(dataDir, {
    revision: 1,
    settings,
    projects: [project],
    cases: [cMissing, cCorrupt],
    recordings: [rMiss, rCorr],
    runs: [
      { id: 'run-miss', project_id: pid, case_id: 'c-miss', status: 'passed', reason: '', kind: 'ui', recording_id: 'rec-m', completed_steps: 0, report_exported: false, case_version: canonCaseVer(cMissing), recording_version: canonRecVer(rMiss), api_version: '', config_version: cfgVer, version_scheme: 'AUTOSKILL_CANON_V1' },
      { id: 'run-corr', project_id: pid, case_id: 'c-corr', status: 'passed', reason: '', kind: 'ui', recording_id: 'rec-c', completed_steps: 2, report_exported: false, case_version: canonCaseVer(cCorrupt), recording_version: canonRecVer(rCorr), api_version: '', config_version: cfgVer, version_scheme: 'AUTOSKILL_CANON_V1' },
    ],
    run_steps: [
      // Deliberate 2-cycle: 0 -> 1 -> 0
      { run_id: 'run-corr', step_index: 0, parent_step_index: 1, role: 'u', action: 'goto', status: 'passed' },
      { run_id: 'run-corr', step_index: 1, parent_step_index: 0, role: 'u', action: 'click', status: 'passed' },
    ],
  });

  // Canonical mode
  const { base } = await startServeWithDataDir(t, dataDir);
  const [mRes, rRes, tRes, vRes] = await Promise.all([
    fetch(`${base}/api/projects/${pid}/coverage/matrix`).then((r) => r.json()),
    fetch(`${base}/api/projects/${pid}/report`).then((r) => r.json()),
    fetch(`${base}/api/projects/${pid}/execution-tree`).then((r) => r.json()),
    fetch(`${base}/api/projects/${pid}/report/view`).then((r) => r.json()),
  ]);
  assert.equal(mRes.evidence_view_mode, 'canonical');
  assert.equal(mRes.passed_count, 0);
  assert.equal(mRes.unverified_count, 2);
  assert.equal(rRes.passed, 0);
  assert.equal(rRes.unverified, 2);
  assert.equal(vRes.verdict.passed, 0);
  assert.equal(vRes.verdict.unverified, 2);
  assert.equal(mRes.missing_step_evidence_count, 1);
  assert.equal(mRes.corrupted_evidence_count, 1);
  assert.equal(tRes.has_step_evidence, true);
  assert.equal(tRes.summary.cycle_break_count, 1);

  const byId = new Map(mRes.items.map((x) => [x.case_id, x]));
  assert.equal(byId.get('c-miss').verdict, 'unverified');
  assert.equal(byId.get('c-miss').evidence_status, 'missing_evidence');
  assert.equal(byId.get('c-corr').verdict, 'unverified');
  assert.equal(byId.get('c-corr').evidence_status, 'corrupted_evidence');

  // CLI report matches HTTP exactly
  const outCli = join(dataDir, 'cli-out');
  const { stdout: cliOut } = await execFileAsync(BLOOD_BIN, ['report', pid, outCli], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir },
  });
  const cliSum = JSON.parse(cliOut);
  assert.equal(cliSum.passed, 0);
  assert.equal(cliSum.unverified, 2);

  // Legacy rollback mode preserves raw rows and skips step downgrading
  const legChild = spawn(BLOOD_BIN, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: '', AUTOSKILL_EVIDENCE_VIEW_MODE: 'legacy' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (legChild.exitCode === null && legChild.pid) {
      legChild.kill();
      await once(legChild, 'close');
    }
  });
  const [legLine] = await once(createInterface({ input: legChild.stdout }), 'line', { signal: AbortSignal.timeout(8000) });
  const legBase = `http://127.0.0.1:${JSON.parse(legLine).port}`;
  const legMatrix = await fetch(`${legBase}/api/projects/${pid}/coverage/matrix`).then((r) => r.json());
  const legTree = await fetch(`${legBase}/api/projects/${pid}/execution-tree`).then((r) => r.json());
  assert.equal(legMatrix.evidence_view_mode, 'legacy');
  assert.equal(legMatrix.passed_count, 2);
  assert.equal(legTree.has_step_evidence, false);
  assert.deepEqual(legTree.tree, []);

  // Raw autoskill_run_steps rows MUST remain untouched after legacy rollback
  const dbCheck = new DatabaseSync(join(dataDir, 'autoskill.db'), { readOnly: true });
  const stepN = dbCheck.prepare('SELECT COUNT(*) AS n FROM autoskill_run_steps').get().n;
  dbCheck.close();
  assert.equal(stepN, 2);
});

