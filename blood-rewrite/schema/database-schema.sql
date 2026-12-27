
CREATE TABLE IF NOT EXISTS state_revision (
  id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO state_revision(id,revision) VALUES(1,0);
CREATE TABLE IF NOT EXISTS schema_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL DEFAULT '', table_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS platform_account_catalog (
  id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project_documents (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  metadata TEXT NOT NULL, config TEXT NOT NULL, auth TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cases (
  project_id TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'P1', category TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1, lifecycle TEXT NOT NULL DEFAULT 'active',
  replayable INTEGER NOT NULL DEFAULT 0, depends_on TEXT NOT NULL DEFAULT '[]',
  anchor_node_id TEXT NOT NULL DEFAULT '', case_key TEXT,
  created_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (project_id, case_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cases_by_created_at ON cases (created_at);
CREATE INDEX IF NOT EXISTS cases_by_archived_at ON cases (archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS cases_by_project_created_archived ON cases (project_id, created_at, archived_at, kind, replayable);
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
CREATE INDEX IF NOT EXISTS runs_by_project ON runs (project_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, project_id TEXT NOT NULL,
  case_id TEXT NOT NULL, case_title TEXT NOT NULL, kind TEXT NOT NULL, engine TEXT NOT NULL,
  status TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
  actual TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL,
  prerequisite INTEGER NOT NULL DEFAULT 0, case_revision INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS results_by_run ON results (run_id);
CREATE INDEX IF NOT EXISTS results_by_run_prereq_id ON results (run_id, prerequisite, id);
CREATE INDEX IF NOT EXISTS results_by_run_cover ON results (run_id, case_id) WHERE prerequisite = 0;
CREATE INDEX IF NOT EXISTS results_latest_cover ON results (project_id, case_id, id DESC, run_id) WHERE prerequisite = 0;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, engine TEXT NOT NULL,
  case_ids TEXT NOT NULL DEFAULT '[]', rule TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  next_due TEXT, last_run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks (project_id, enabled DESC, next_due, created_at DESC);
CREATE TABLE IF NOT EXISTS schedule_requests (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  response TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (scope, request_key)) WITHOUT ROWID;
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
  PRIMARY KEY(project_id, case_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deleted_runs (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS host_task_bindings (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, host_session_id TEXT NOT NULL,
  task_session_id TEXT NOT NULL, project_id TEXT, workflow_id TEXT, cycle_id TEXT, run_id TEXT,
  label TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS host_task_bindings_by_session ON host_task_bindings(host,host_session_id,created_at,id);
CREATE TABLE IF NOT EXISTS host_task_selections (
  host TEXT NOT NULL, host_session_id TEXT NOT NULL, selected_binding_id TEXT,
  revision INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(host,host_session_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS host_task_requests (
  host TEXT NOT NULL, host_session_id TEXT NOT NULL, request_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, response TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(host,host_session_id,request_key)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS execution_requests (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL, payload TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, UNIQUE(scope,idempotency_key));
CREATE TABLE IF NOT EXISTS inventory_pages (
  project_id TEXT NOT NULL, page_id TEXT NOT NULL, route_pattern TEXT NOT NULL,
  sample_url TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', module TEXT NOT NULL DEFAULT '',
  state_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'discovered',
  node_kind TEXT NOT NULL DEFAULT 'page', parent_page_id TEXT NOT NULL DEFAULT '',
  entry_actions_json TEXT NOT NULL DEFAULT '[]',
  first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (project_id, page_id));
CREATE INDEX IF NOT EXISTS inventory_pages_by_route ON inventory_pages(project_id, route_pattern);
CREATE INDEX IF NOT EXISTS inventory_pages_by_module ON inventory_pages(project_id, module, status);
CREATE TABLE IF NOT EXISTS inventory_features (
  project_id TEXT NOT NULL, feature_id TEXT NOT NULL, page_id TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'functional',
  status TEXT NOT NULL DEFAULT 'pending', source TEXT NOT NULL DEFAULT 'dom',
  constraints_json TEXT NOT NULL DEFAULT '{}', first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  PRIMARY KEY (project_id, feature_id));
CREATE INDEX IF NOT EXISTS inventory_features_by_page ON inventory_features(project_id, page_id);
CREATE INDEX IF NOT EXISTS inventory_features_by_status ON inventory_features(project_id, status, module);
CREATE TABLE IF NOT EXISTS inventory_controls (
  project_id TEXT NOT NULL, control_id TEXT NOT NULL, page_id TEXT NOT NULL,
  feature_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '',
  input_type TEXT NOT NULL DEFAULT '', control_kind TEXT NOT NULL DEFAULT '',
  selector TEXT NOT NULL DEFAULT '', click_target TEXT NOT NULL DEFAULT '',
  locator_json TEXT NOT NULL DEFAULT '{}', constraints_json TEXT NOT NULL DEFAULT '{}',
  frame_path TEXT, frame_selector TEXT, shadow_path TEXT,
  in_dialog INTEGER NOT NULL DEFAULT 0, in_global_nav INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'dom', last_seen_at TEXT NOT NULL,
  PRIMARY KEY (project_id, control_id));
CREATE INDEX IF NOT EXISTS inventory_controls_by_page ON inventory_controls(project_id, page_id);
CREATE INDEX IF NOT EXISTS inventory_controls_by_feature ON inventory_controls(project_id, feature_id);
CREATE TABLE IF NOT EXISTS inventory_transitions (
  project_id TEXT NOT NULL, transition_id TEXT NOT NULL, from_page_id TEXT NOT NULL,
  to_page_id TEXT NOT NULL, trigger_control_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT 'click', label TEXT NOT NULL DEFAULT '',
  condition_json TEXT NOT NULL DEFAULT '{}', observed_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (project_id, transition_id));
CREATE INDEX IF NOT EXISTS inventory_transitions_by_from ON inventory_transitions(project_id, from_page_id);
CREATE INDEX IF NOT EXISTS inventory_transitions_by_to ON inventory_transitions(project_id, to_page_id);
CREATE TABLE IF NOT EXISTS inventory_revisions (
  project_id TEXT NOT NULL, revision_id TEXT NOT NULL, summary_json TEXT NOT NULL DEFAULT '{}',
  diff_json TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'dom', created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision_id));
CREATE INDEX IF NOT EXISTS inventory_revisions_by_time ON inventory_revisions(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS inventory_sources (
  project_id TEXT NOT NULL, source_id TEXT NOT NULL, entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL, source_type TEXT NOT NULL, provenance TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 1.0, metadata_json TEXT NOT NULL DEFAULT '{}', recorded_at TEXT NOT NULL,
  PRIMARY KEY (project_id, source_id));
CREATE INDEX IF NOT EXISTS inventory_sources_by_entity ON inventory_sources(project_id, entity_type, entity_id);
CREATE TABLE IF NOT EXISTS task_lifecycles (
  project_id TEXT NOT NULL, session_id TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'init',
  design_version INTEGER NOT NULL DEFAULT 0, design_hash TEXT NOT NULL DEFAULT '',
  active_case_id TEXT NOT NULL DEFAULT '', state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, session_id));
CREATE INDEX IF NOT EXISTS task_lifecycles_by_phase ON task_lifecycles(project_id, phase, updated_at DESC);
CREATE TABLE IF NOT EXISTS coverage_snapshots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision_id TEXT NOT NULL DEFAULT '',
  metrics_json TEXT NOT NULL DEFAULT '{}', matrix_json TEXT NOT NULL DEFAULT '{}',
  gaps_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS coverage_snapshots_by_project ON coverage_snapshots(project_id, created_at DESC);
