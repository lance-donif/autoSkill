// Sample data for the static preview. Shapes match autoSkill v3's real responses
// (`/api/overview`, `/api/cases`, `/api/runs`, `/api/bugs`, `/api/load-tests`, `/api/schedules`, `/api/host/state`).
// Nothing here is a real run: the preview never connects to a service.
// Classic script on purpose: ES modules do not load from file://, and this page must open by double click.
window.AUTOSKILL_PREVIEW_SAMPLE = {
  project: {
    name: '示例商城',
    default_env: 'default',
    environments: [
      { name: 'default', ui_base_url: 'https://shop.example.test', api_base_url: 'https://shop.example.test/api', insecure_tls: false, headless: true, timeout_ms: 15000 },
      { name: 'staging', ui_base_url: 'https://staging.shop.example.test', api_base_url: 'https://staging.shop.example.test/api', insecure_tls: true, headless: true, timeout_ms: 20000 },
    ],
  },
  overview: {
    summary: { total: 18, pass_count: 15, fail_count: 2, blocked_count: 1, verified_count: 15 },
    recent_runs: [
      { run_id: 'run-20261204142000-a1b2c3', env_name: 'default', total_cases: 18, pass_count: 15, fail_count: 2, blocked_count: 1, duration_ms: 41200, finished_at: '2026-12-04T14:20:00+00:00' },
      { run_id: 'run-20261204093000-d4e5f6', env_name: 'staging', total_cases: 12, pass_count: 12, fail_count: 0, blocked_count: 0, duration_ms: 26800, finished_at: '2026-12-04T09:30:00+00:00' },
    ],
  },
  cases: [
    { case_id: 'TC-001', env_name: 'default', module: '登录', status: 'pass', duration_ms: 820, message: 'OK', verified: 1 },
    { case_id: 'TC-002', env_name: 'default', module: '登录', status: 'pass', duration_ms: 640, message: 'OK', verified: 1 },
    { case_id: 'TC-003', env_name: 'default', module: '购物车', status: 'fail', duration_ms: 1520, message: 'AssertionError: 结算金额应为 199.00，实际 219.00', verified: 0 },
    { case_id: 'TC-004', env_name: 'default', module: '订单', status: 'blocked', duration_ms: 0, message: '缺少测试账号凭据：AUTOSKILL_SECRET_BUYER_PASS', verified: 0 },
    { case_id: 'TC-005', env_name: 'staging', module: '搜索', status: 'pass', duration_ms: 990, message: 'OK', verified: 1 },
    { case_id: 'TC-006', env_name: 'staging', module: '搜索', status: 'fail', duration_ms: 1210, message: 'TimeoutError: 等待结果列表超时', verified: 0 },
  ],
  runs: [
    { run_id: 'run-20261204142000-a1b2c3', env_name: 'default', total_cases: 18, pass_count: 15, fail_count: 2, blocked_count: 1, duration_ms: 41200, finished_at: '2026-12-04T14:20:00+00:00', trigger: 'dsh' },
    { run_id: 'run-20261204093000-d4e5f6', env_name: 'staging', total_cases: 12, pass_count: 12, fail_count: 0, blocked_count: 0, duration_ms: 26800, finished_at: '2026-12-04T09:30:00+00:00', trigger: 'schedule' },
    { run_id: 'run-20261203181500-99aabb', env_name: 'default', total_cases: 16, pass_count: 16, fail_count: 0, blocked_count: 0, duration_ms: 33500, finished_at: '2026-12-03T18:15:00+00:00', trigger: 'cli' },
  ],
  bugs: [
    { bug_id: 'BUG-TC-003-a1b2c3', case_id: 'TC-003', env_name: 'default', run_id: 'run-20261204142000-a1b2c3', title: '结算金额与购物车合计不一致', expected: '结算金额应为 199.00', actual: '实际 219.00', status: 'open' },
    { bug_id: 'BUG-TC-006-d4e5f6', case_id: 'TC-006', env_name: 'staging', run_id: 'run-20261204093000-d4e5f6', title: '搜索结果列表偶发超时', expected: '2 秒内出现结果列表', actual: 'TimeoutError: 等待结果列表超时', status: 'open' },
  ],
  load_tests: [
    { load_id: 'load-7f21c9a4', engine: 'locust', url: 'https://shop.example.test/api/health', users: 20, duration_s: 30, requests: 4120, failures: 0, rps: 137.3, p50_ms: 82, p95_ms: 210 },
    { load_id: 'load-3b8e01d2', engine: 'http-pool', url: 'https://shop.example.test/api/search?q=book', users: 10, duration_s: 20, requests: 980, failures: 12, rps: 49.0, p50_ms: 140, p95_ms: 620 },
  ],
  schedules: [
    { schedule_id: 'sch-4f2a91c8', env_name: 'default', interval_min: 60, scope: 'verified', enabled: 1, last_run_at: '2026-12-04T14:20:00+00:00', next_run_at: '2026-12-04T15:20:00+00:00' },
    { schedule_id: 'sch-9d0c77e1', env_name: 'staging', interval_min: 240, scope: 'all', enabled: 0, last_run_at: '2026-12-03T22:00:00+00:00', next_run_at: '2026-12-04T02:00:00+00:00' },
  ],
  scheduler: { running: true, tick_seconds: 15, last_tick_at: '2026-12-04T14:20:15+00:00', last_error: '', dispatched: 7 },
  inflight: [
    { run_id: 'run-20261204142500-77ccdd', state: 'running', env_name: 'default', scope: 'verified', trigger: { source: 'dsh', ref: 'session-demo' } },
  ],
  deliverables: [
    { name: '功能测试用例.xlsx', bytes: 5322, modified_at: '2026-12-04T14:20:03+00:00' },
    { name: '测试报告-20261204-1420.md', bytes: 400, modified_at: '2026-12-04T14:20:03+00:00' },
    { name: 'Bug清单-20261204-1420.md', bytes: 78, modified_at: '2026-12-04T14:20:03+00:00' },
  ],
};
