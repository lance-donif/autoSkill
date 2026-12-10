
CREATE TABLE IF NOT EXISTS state_revision (
  id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO state_revision(id,revision) VALUES(1,0);
CREATE TABLE IF NOT EXISTS schema_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL DEFAULT '', table_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS platform_account_catalog (
  id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_documents (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  metadata TEXT NOT NULL, config TEXT NOT NULL, auth TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cases (
  project_id TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'P1', category TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1, lifecycle TEXT NOT NULL DEFAULT 'active',
  replayable INTEGER NOT NULL DEFAULT 0, depends_on TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (project_id, case_id));
CREATE TABLE IF NOT EXISTS case_definitions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(project_id,case_id));
CREATE INDEX IF NOT EXISTS case_definitions_order ON case_definitions(project_id,kind,position);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, batch_id TEXT, project_id TEXT NOT NULL, engine TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'manual', task_id TEXT, status TEXT NOT NULL,
  case_ids TEXT NOT NULL DEFAULT '[]', total INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0,
  current TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', cancel INTEGER NOT NULL DEFAULT 0,
  pid INTEGER, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, headed INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT NOT NULL DEFAULT '', force_login INTEGER NOT NULL DEFAULT 0, session_id TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS runs_by_time ON runs (created_at);
CREATE INDEX IF NOT EXISTS runs_by_project ON runs (project_id, created_at);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, project_id TEXT NOT NULL,
  case_id TEXT NOT NULL, case_title TEXT NOT NULL, kind TEXT NOT NULL, engine TEXT NOT NULL,
  status TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
  actual TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL,
  prerequisite INTEGER NOT NULL DEFAULT 0, case_revision INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS results_by_run ON results (run_id);
CREATE INDEX IF NOT EXISTS results_by_time ON results (started_at);
CREATE INDEX IF NOT EXISTS results_by_case ON results (project_id, case_id, started_at);
CREATE INDEX IF NOT EXISTS results_by_project_case_id ON results (project_id, case_id, id DESC);
CREATE INDEX IF NOT EXISTS results_by_project_status ON results (project_id, status, started_at DESC);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, engine TEXT NOT NULL,
  case_ids TEXT NOT NULL DEFAULT '[]', rule TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  next_due TEXT, last_run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schedule_requests (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  response TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (scope, request_key));
CREATE TABLE IF NOT EXISTS schedule_occurrences (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, due_at TEXT NOT NULL,
  status TEXT NOT NULL, run_id TEXT, delivery_id TEXT, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  UNIQUE (task_id, revision, due_at));
CREATE TABLE IF NOT EXISTS host_outbox (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, occurrence_id TEXT NOT NULL UNIQUE, host TEXT NOT NULL,
  payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', owner TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '', lease_until TEXT, receipt TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS host_outbox_pending ON host_outbox (host, state, created_at);
CREATE TABLE IF NOT EXISTS deleted_cases (
  project_id TEXT NOT NULL, case_id TEXT NOT NULL, deleted_at TEXT NOT NULL,
  PRIMARY KEY(project_id, case_id));
CREATE TABLE IF NOT EXISTS deleted_runs (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS host_task_bindings (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, host_session_id TEXT NOT NULL,
  task_session_id TEXT NOT NULL, project_id TEXT, workflow_id TEXT, cycle_id TEXT, run_id TEXT,
  label TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS host_task_bindings_by_session ON host_task_bindings(host,host_session_id,created_at,id);
CREATE TABLE IF NOT EXISTS host_task_selections (
  host TEXT NOT NULL, host_session_id TEXT NOT NULL, selected_binding_id TEXT,
  revision INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(host,host_session_id));
CREATE TABLE IF NOT EXISTS host_task_requests (
  host TEXT NOT NULL, host_session_id TEXT NOT NULL, request_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, response TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(host,host_session_id,request_key));
CREATE TABLE IF NOT EXISTS execution_requests (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, payload TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, UNIQUE(scope,idempotency_key));

CREATE TABLE IF NOT EXISTS swarm_runs (
  id TEXT PRIMARY KEY, root_session_id TEXT NOT NULL, invocation_id TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'starting', created_at TEXT NOT NULL, UNIQUE(root_session_id,invocation_id));
CREATE TABLE IF NOT EXISTS swarm_members (
  run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL, session_id TEXT NOT NULL, parent_session_id TEXT, mode TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY(run_id,id), UNIQUE(run_id,session_id));
CREATE INDEX IF NOT EXISTS swarm_members_session ON swarm_members(session_id,run_id);
CREATE UNIQUE INDEX IF NOT EXISTS swarm_child_session ON swarm_members(session_id) WHERE role != 'coordinator';
CREATE TABLE IF NOT EXISTS swarm_posts (
  run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, author TEXT NOT NULL,
  recipients TEXT NOT NULL, mentions TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL,
  request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(run_id,seq), UNIQUE(run_id,author,request_id));
CREATE TABLE IF NOT EXISTS swarm_items (
  run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE, id TEXT NOT NULL, title TEXT NOT NULL,
  expected TEXT NOT NULL, assignee TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY(run_id,id));
