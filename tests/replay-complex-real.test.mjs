import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { holdFlock } from './support/flock-holder.mjs';

const execFileAsync = promisify(execFile);
const BIN = process.env.AUTOSKILL_BLOOD_BIN ? resolve(process.env.AUTOSKILL_BLOOD_BIN) : '';
const EXPORT_SCRIPT = resolve(process.cwd(), 'autoSkill/scripts/export-report.mjs');
const REAL_AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '';
const REAL_CHROME = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

async function startFixtureServer() {
  const cleanupHits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const cookies = parseCookies(req.headers.cookie || '');
    const role = cookies.session_role || 'guest';

    if (url.pathname === '/login') {
      const r = url.searchParams.get('role') || 'user';
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `session_role=${encodeURIComponent(r)}; Path=/`,
      });
      res.end(`<!doctype html><html><body>
        <h1>Login ${r}</h1>
        <label for="role-select">AccountRole</label>
        <select id="role-select">
          <option value="user">user</option>
          <option value="admin">admin</option>
        </select>
        <div id="role-badge">${r}</div>
        <div id="select-val">user</div>
        <script>
          const s = document.getElementById('role-select');
          s.addEventListener('change', () => { document.getElementById('select-val').textContent = s.value; });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === '/order') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <div id="whoami">role:${role}</div>
        <span data-testid="order-id">ORD-9001</span>
        <input id="target-input" type="text" value="" />
        <div id="echo-val"></div>
        <div id="hidden-box" style="display:none">HiddenText</div>
        <div id="visible-box">VisibleReady</div>
        <button id="cleanup-btn" type="button">Delete Order</button>
        <div id="cleanup-status">idle</div>
        <dialog open id="promo-modal" aria-modal="true"><p>Notice</p><button id="close-modal-btn" type="button">关闭</button></dialog>
        <script>
          const inp = document.getElementById('target-input');
          inp.addEventListener('input', () => { document.getElementById('echo-val').textContent = inp.value; });
          document.getElementById('close-modal-btn').addEventListener('click', () => {
            document.getElementById('promo-modal').removeAttribute('open');
          });
          document.getElementById('cleanup-btn').addEventListener('click', async () => {
            await fetch('/api/cleanup', { method: 'POST' });
            document.getElementById('cleanup-status').textContent = 'cleaned';
          });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === '/dialog') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <input id="keep" type="text" value="" />
        <button id="hide-btn" type="button">Hide</button>
        <button id="probe-btn" type="button">Probe</button>
        <div id="probe-out">idle</div>
        <button id="confirm-btn" type="button">Delete</button>
        <div id="confirm-out">idle</div>
        <button id="prompt-btn" type="button">Rename</button>
        <div id="prompt-out">idle</div>
        <script>
          const keep = document.getElementById('keep');
          document.getElementById('hide-btn').addEventListener('click', () => { keep.style.display = 'none'; });
          document.getElementById('probe-btn').addEventListener('click', () => {
            document.getElementById('probe-out').textContent = 'value:' + keep.value;
          });
          document.getElementById('confirm-btn').addEventListener('click', () => {
            document.getElementById('confirm-out').textContent = confirm('Sure?') ? 'confirmed' : 'cancelled';
          });
          document.getElementById('prompt-btn').addEventListener('click', () => {
            const v = prompt('Name?');
            document.getElementById('prompt-out').textContent = v === null ? 'prompt-null' : 'prompt:' + v;
          });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === '/item') {
      const id = String(Number(url.searchParams.get('id') || '0'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><h1 id="item">item-${id}</h1></body></html>`);
      return;
    }

    if (url.pathname === '/frames') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Outer Host</h1>
        <iframe id="outer" src="/frame-outer" width="400" height="200"></iframe>
      </body></html>`);
      return;
    }

    if (url.pathname === '/frame-outer') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <button id="outer-btn" type="button">OuterAction</button>
        <span id="outer-result">outer-pending</span>
        <iframe id="inner" src="/frame-inner" width="350" height="150"></iframe>
        <script>
          document.getElementById('outer-btn').addEventListener('click', () => {
            document.getElementById('outer-result').textContent = 'frame-clicked-ok';
          });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === '/frame-inner') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <button id="inside-btn" type="button">InsideAction</button>
        <span id="inside-result">pending</span>
        <script>
          document.getElementById('inside-btn').addEventListener('click', () => {
            document.getElementById('inside-result').textContent = 'frame-clicked-ok';
          });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === '/api/cleanup' && req.method === 'POST') {
      cleanupHits.push({ role, cookie: req.headers.cookie || '' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, role }));
      return;
    }

    if (url.pathname === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 10,
        msg: 'ok2',
        target: 'x',
        null_field: null,
        q: url.searchParams.get('q') || '',
      }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    cleanupHits,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function runCli(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(BIN, args, { env, timeout: 60000 });
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { code: 0, stdout, stderr, json };
  } catch (err) {
    const stdout = err.stdout || '';
    const stderr = err.stderr || '';
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { code: typeof err.code === 'number' ? err.code : 1, stdout, stderr, json };
  }
}

async function recordAndStop(dir, env, recId, pid, cid, title, steps) {
  assert.equal((await runCli(['record', 'start', recId, pid, cid, title], env)).code, 0);
  const sf = join(dir, `${recId}-steps.json`);
  await writeFile(sf, JSON.stringify(steps), 'utf8');
  const sr = await runCli(['record', 'steps', recId, sf], env);
  assert.equal(sr.code, 0, `record steps failed: ${sr.stdout} ${sr.stderr}`);
  const fr = await runCli(['record', 'stop', recId], env);
  assert.equal(fr.code, 0, `record stop failed: ${fr.stdout} ${fr.stderr}`);
}

function queryDb(dataDir, sql, params = []) {
  const db = new DatabaseSync(join(dataDir, 'autoskill.db'), { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function execDb(dataDir, sql, params = []) {
  const db = new DatabaseSync(join(dataDir, 'autoskill.db'));
  try {
    return db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

test('T08 real Chrome E2E: multi-role isolation, 0600 state, extract_var, per-role cleanup, branch on/off rollback, frame batch, assertions, dash safety, modal dismiss, and label select', async (t) => {
  if (!BIN || !existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set or does not exist');
    return;
  }
  if (!REAL_AB_BIN) {
    t.skip('AUTOSKILL_BROWSER_CLI_BIN is not set');
    return;
  }
  const srv = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-t08-real-'));
  t.after(async () => {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseEnv = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dir,
    AUTOSKILL_BROWSER_CLI_BIN: REAL_AB_BIN,
    AUTOSKILL_BROWSER_PATH: REAL_CHROME,
    AUTOSKILL_RUNTIME_SECRET_T08: 'CANARY_RT_SECRET_8421',
  };

  assert.equal((await runCli(['project', 'add', 'p1', 'ComplexDemo', srv.baseUrl], baseEnv)).code, 0);

  // 1. Multi-role + var passing + label select + dismiss_modal + value="--help" + per-role cleanup
  await recordAndStop(dir, baseEnv, 'rec-multi', 'p1', 'c-multi', 'Multi Role Order Flow', [
    { action: 'setup', by: '', target: 'BASE', value: srv.baseUrl },
    { action: 'goto', by: '', target: '', value: '${VAR:BASE}/login?role=maker' },
    { action: 'select', by: 'label', target: 'AccountRole', value: 'admin' },
    { action: 'assert_text', by: 'css', target: '#select-val', value: 'admin' },
    { action: 'goto', by: '', target: '', value: '${VAR:BASE}/order' },
    { action: 'dismiss_modal', by: '', target: '', value: '' },
    { action: 'extract_var', by: 'testid', target: 'order-id', value: 'ORDER_ID' },
    { action: 'cleanup', by: 'css', target: '#cleanup-btn', value: '' },
    { action: 'fill', by: 'css', target: '#target-input', value: '--help' },
    { action: 'assert_text', by: 'css', target: '#echo-val', value: '--help' },
    { action: 'switch_role', by: '', target: '', value: 'reviewer' },
    { action: 'goto', by: '', target: '', value: '${VAR:BASE}/login?role=reviewer' },
    { action: 'goto', by: '', target: '', value: '${VAR:BASE}/order' },
    { action: 'assert_text', by: 'css', target: '#whoami', value: 'role:reviewer' },
    { action: 'fill', by: 'css', target: '#target-input', value: '${VAR:ORDER_ID}' },
    { action: 'assert_text', by: 'css', target: '#echo-val', value: 'ORD-9001' },
  ]);

  const multiRes = await runCli(['replay', 'p1', 'c-multi', 'run-multi-1'], {
    ...baseEnv,
    AUTOSKILL_REPLAY_BRANCH_MODE: 'off',
  });
  assert.equal(multiRes.code, 0, `multi-role replay failed: ${multiRes.stdout} ${multiRes.stderr}`);
  assert.equal(multiRes.json?.status, 'passed');

  // Verify saved state file permissions are strictly 0600
  const savedStateFile = join(dir, 'browser-states', 'p1', 'run-multi-1', 'role-default.json');
  const st = await stat(savedStateFile);
  assert.equal(st.mode & 0o777, 0o600, `expected 0600 on state file, got ${(st.mode & 0o777).toString(8)}`);

  // Verify cleanup executed under ORIGINAL role session ('default' / 'maker' cookie!)
  assert.ok(srv.cleanupHits.length >= 1, 'expected cleanup endpoint to be hit');
  assert.equal(srv.cleanupHits[0].role, 'maker', `expected cleanup to run with maker cookie, got ${JSON.stringify(srv.cleanupHits)}`);
  const clRows = queryDb(dir, "SELECT role, action, status, error_code FROM autoskill_run_steps WHERE run_id = ? AND action = 'cleanup_exec'", ['run-multi-1']);
  assert.equal(clRows.length, 1);
  assert.equal(clRows[0].role, 'default');
  assert.equal(clRows[0].status, 'passed');

  // 2. Real iframe chain executed via single-process batch-stdin
  await recordAndStop(dir, baseEnv, 'rec-frame', 'p1', 'c-frame', 'Frame Batch Flow', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/frames` },
    { action: 'click', by: 'css', target: 'iframe#outer >> #outer-btn', value: '' },
    { action: 'assert_text', by: 'css', target: 'iframe#outer >> #outer-result', value: 'frame-clicked-ok' },
  ]);
  const frameRes = await runCli(['replay', 'p1', 'c-frame', 'run-frame-1'], baseEnv);
  assert.equal(frameRes.code, 0, `frame replay failed: ${frameRes.stdout} ${frameRes.stderr}`);
  assert.equal(frameRes.json?.status, 'passed');

  // Verify nested 2-level same-origin iframe succeeds via pw_locator_js scoped eval fallback
  await recordAndStop(dir, baseEnv, 'rec-frame-nested', 'p1', 'c-frame-nested', 'Nested Frame Flow', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/frames` },
    { action: 'click', by: 'css', target: 'iframe#outer >> iframe#inner >> #inside-btn', value: '' },
    { action: 'assert_text', by: 'css', target: 'iframe#outer >> iframe#inner >> #inside-result', value: 'frame-clicked-ok' },
  ]);
  const frameNestedRes = await runCli(['replay', 'p1', 'c-frame-nested', 'run-frame-nested'], baseEnv);
  assert.equal(frameNestedRes.code, 0, `nested frame replay failed: ${frameNestedRes.stdout} ${frameNestedRes.stderr}`);
  assert.equal(frameNestedRes.json?.status, 'passed');

  // Verify genuinely missing iframe fails honestly as iframe_context_timeout
  await recordAndStop(dir, baseEnv, 'rec-frame-missing', 'p1', 'c-frame-missing', 'Missing Frame Classification', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/frames` },
    { action: 'click', by: 'css', target: 'iframe#does-not-exist >> #inside-btn', value: '' },
    { action: 'assert_text', by: 'css', target: 'iframe#does-not-exist >> #inside-result', value: 'frame-clicked-ok' },
  ]);
  const frameMissingRes = await runCli(['replay', 'p1', 'c-frame-missing', 'run-frame-missing'], baseEnv);
  assert.equal(frameMissingRes.code, 1);
  assert.ok(frameMissingRes.json?.reason.includes('iframe_context_timeout'), frameMissingRes.stdout);

  // 3. Assertion honesty: assert_text mismatch & assert_visible hidden MUST fail
  await recordAndStop(dir, baseEnv, 'rec-bad-txt', 'p1', 'c-bad-txt', 'Bad Text Assert', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'assert_text', by: 'css', target: '#visible-box', value: 'NEVER_MATCHES_12345' },
  ]);
  const badTxtRes = await runCli(['replay', 'p1', 'c-bad-txt', 'run-bad-txt'], baseEnv);
  assert.equal(badTxtRes.code, 1);
  assert.equal(badTxtRes.json?.status, 'failed');
  assert.ok(badTxtRes.json?.reason.includes('assert_text_failed'), badTxtRes.stdout);

  await recordAndStop(dir, baseEnv, 'rec-bad-vis', 'p1', 'c-bad-vis', 'Bad Visible Assert (CSS)', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'assert_visible', by: 'css', target: '#hidden-box', value: '' },
  ]);
  const badVisRes = await runCli(['replay', 'p1', 'c-bad-vis', 'run-bad-vis'], baseEnv);
  assert.equal(badVisRes.code, 1);
  assert.equal(badVisRes.json?.status, 'failed');
  assert.ok(
    badVisRes.json?.reason.includes('assert_visible_failed') || badVisRes.json?.reason.includes('agent_browser_timeout'),
    badVisRes.stdout,
  );

  await recordAndStop(dir, baseEnv, 'rec-bad-vis-sem', 'p1', 'c-bad-vis-sem', 'Bad Visible Assert (Semantic)', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'assert_visible', by: 'text', target: 'HiddenText', value: '' },
  ]);
  const badVisSemRes = await runCli(['replay', 'p1', 'c-bad-vis-sem', 'run-bad-vis-sem'], baseEnv);
  assert.equal(badVisSemRes.code, 1);
  assert.equal(badVisSemRes.json?.status, 'failed');
  assert.ok(badVisSemRes.json?.reason.includes('assert_visible_failed'), badVisSemRes.stdout);

  // 4. press "--help" rejected at validation
  const badPressFile = join(dir, 'bad-press.json');
  await writeFile(badPressFile, JSON.stringify([{ action: 'press', by: '', target: '', value: '--help' }]), 'utf8');
  assert.equal((await runCli(['record', 'start', 'rec-bp', 'p1', 'c-bp', 'Bad Press'], baseEnv)).code, 0);
  const bpRes = await runCli(['record', 'steps', 'rec-bp', badPressFile], baseEnv);
  assert.notEqual(bpRes.code, 0, 'press --help must be rejected');

  // 5. Missing ${VAR:} fails closed
  await recordAndStop(dir, baseEnv, 'rec-miss-var', 'p1', 'c-miss-var', 'Missing Var', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'fill', by: 'css', target: '#target-input', value: '${VAR:NOT_DEFINED_T08}' },
    { action: 'assert_visible', by: 'css', target: '#visible-box', value: '' },
  ]);
  const missVarRes = await runCli(['replay', 'p1', 'c-miss-var', 'run-miss-var'], baseEnv);
  assert.equal(missVarRes.code, 1);
  assert.ok(missVarRes.json?.reason.includes('unresolved_var:NOT_DEFINED_T08'), missVarRes.stdout);

  // 6. bounded_branch: AUTOSKILL_REPLAY_BRANCH_MODE=on vs off rollback drill + nested reject
  const nestedBranchFile = join(dir, 'nested-branch.json');
  await writeFile(nestedBranchFile, JSON.stringify([{
    action: 'bounded_branch',
    by: '',
    target: '',
    value: JSON.stringify({
      cond_by: 'var',
      cond_var: 'FLAG',
      cond_equals: 'yes',
      then_steps: [{ action: 'bounded_branch', by: '', target: '', value: '{}' }],
      else_steps: [],
    }),
  }]), 'utf8');
  assert.equal((await runCli(['record', 'start', 'rec-nb', 'p1', 'c-nb', 'Nested Branch'], baseEnv)).code, 0);
  assert.notEqual((await runCli(['record', 'steps', 'rec-nb', nestedBranchFile], baseEnv)).code, 0, 'nested bounded_branch must be rejected');

  const branchSpec = JSON.stringify({
    cond_by: 'var',
    cond_var: 'FLAG',
    cond_equals: 'yes',
    then_steps: [
      { action: 'fill', by: 'css', target: '#target-input', value: 'branch-taken' },
      { action: 'assert_text', by: 'css', target: '#echo-val', value: 'branch-taken' },
    ],
    else_steps: [
      { action: 'fill', by: 'css', target: '#target-input', value: 'else-taken' },
    ],
  });
  await recordAndStop(dir, baseEnv, 'rec-br', 'p1', 'c-br', 'Bounded Branch Flow', [
    { action: 'setup', by: '', target: 'FLAG', value: 'yes' },
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'bounded_branch', by: '', target: '', value: branchSpec },
    { action: 'assert_text', by: 'css', target: '#echo-val', value: 'branch-taken' },
  ]);

  const brOn = await runCli(['replay', 'p1', 'c-br', 'run-br-on'], {
    ...baseEnv,
    AUTOSKILL_REPLAY_BRANCH_MODE: 'on',
  });
  assert.equal(brOn.code, 0, `branch on failed: ${brOn.stdout} ${brOn.stderr}`);
  const brSteps = queryDb(dir, "SELECT step_index, parent_step_index, action FROM autoskill_run_steps WHERE run_id = ? ORDER BY step_index ASC", ['run-br-on']);
  const brParent = brSteps.find((s) => s.action === 'bounded_branch');
  assert.ok(brParent, 'bounded_branch parent step must be persisted');
  assert.ok(brSteps.some((s) => s.parent_step_index === brParent.step_index && s.action === 'fill'), 'branch child step must link to parent_step_index');

  const brOff = await runCli(['replay', 'p1', 'c-br', 'run-br-off'], {
    ...baseEnv,
    AUTOSKILL_REPLAY_BRANCH_MODE: 'off',
  });
  assert.equal(brOff.code, 1);
  assert.ok(brOff.json?.reason.includes('branch_mode_disabled'), `expected branch_mode_disabled, got ${brOff.stdout}`);

  // 7. Corrupt state file load failure must NOT switch session
  const corruptRunId = 'run-corrupt-sw';
  const corruptDir = join(dir, 'browser-states', 'p1', corruptRunId);
  await import('node:fs/promises').then(fs => fs.mkdir(corruptDir, { recursive: true }));
  await writeFile(join(corruptDir, 'role-badrole.json'), '{not-valid-json!!!', 'utf8');
  await recordAndStop(dir, baseEnv, 'rec-sw-fail', 'p1', 'c-sw-fail', 'Corrupt Role Load', [
    { action: 'goto', by: '', target: '', value: `${srv.baseUrl}/order` },
    { action: 'switch_role', by: '', target: '', value: 'badrole' },
    { action: 'assert_visible', by: 'css', target: '#visible-box', value: '' },
  ]);
  const swFailRes = await runCli(['replay', 'p1', 'c-sw-fail', corruptRunId], baseEnv);
  assert.equal(swFailRes.code, 1);
  assert.ok(swFailRes.json?.reason.includes('switch_role_failed'), swFailRes.stdout);
});

test('T08 API fail-closed, .kb.lock busy decoupling, DB report export zero canary leak, /api/runs/cancel executed, and 1005-node tree truncation', async (t) => {
  if (!BIN || !existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set or does not exist');
    return;
  }
  const srv = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-t08-int-'));
  t.after(async () => {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dir,
    AUTOSKILL_BROWSER_CLI_BIN: REAL_AB_BIN,
    AUTOSKILL_BROWSER_PATH: REAL_CHROME,
    API_Q_VAL: 'hello-q',
    RT_CANARY_ENV: 'CANARY_RT_ENV_7711',
  };

  assert.equal((await runCli(['project', 'add', 'p2', 'Proj {{SECRET:CANARY_META_1', `${srv.baseUrl}/?token=CANARY_URL_2`], env)).code, 0);

  // Seed API case with ${ENV:} in path/expect_json_value and check strict JSON + empty expect_contains
  assert.equal((await runCli(['case', 'add-api', 'p2', 'c-api-ok', 'API OK', 'GET', `${srv.baseUrl}/api/info`, '200', 'ok2'], env)).code, 0);
  execDb(dir, `UPDATE autoskill_cases SET json_checks = 1, has_api = 1, api_method = 'GET', api_url = ?, api_path = '' WHERE project_id = 'p2' AND id = ?`, [
    `${srv.baseUrl}/api/info?q=\${ENV:API_Q_VAL}`,
    'c-api-ok',
  ]);
  execDb(dir, `INSERT OR REPLACE INTO autoskill_case_api_specs (project_id, case_id, method, url, path, headers_json, body, expect_status, expect_contains_json, expect_json_key, expect_json_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    'p2', 'c-api-ok', 'GET', `${srv.baseUrl}/api/info?q=\${ENV:API_Q_VAL}`, '', '[]', '', 200, JSON.stringify(['ok2']), 'q', '${ENV:API_Q_VAL}',
  ]);
  const apiOkRes = await runCli(['replay', 'p2', 'c-api-ok', 'run-api-ok'], env);
  assert.equal(apiOkRes.code, 0, apiOkRes.stdout + apiOkRes.stderr);

  // API fail-closed on empty expect_contains [""]
  assert.equal((await runCli(['case', 'add-api', 'p2', 'c-api-empty', 'API Empty', 'GET', `${srv.baseUrl}/api/info`, '200', 'ok2'], env)).code, 0);
  execDb(dir, `UPDATE autoskill_cases SET json_checks = 0, has_api = 1, api_method = 'GET', api_url = ?, api_path = '' WHERE project_id = 'p2' AND id = ?`, [
    `${srv.baseUrl}/api/info`,
    'c-api-empty',
  ]);
  execDb(dir, `INSERT OR REPLACE INTO autoskill_case_api_specs (project_id, case_id, method, url, path, headers_json, body, expect_status, expect_contains_json, expect_json_key, expect_json_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    'p2', 'c-api-empty', 'GET', `${srv.baseUrl}/api/info`, '', '[]', '', 200, JSON.stringify(['']), '', '',
  ]);
  const apiEmptyRes = await runCli(['replay', 'p2', 'c-api-empty', 'run-api-empty'], env);
  assert.equal(apiEmptyRes.code, 1);
  assert.ok(apiEmptyRes.json?.reason.includes('api_expect_contains_empty'), apiEmptyRes.stdout);

  // .kb.lock busy decoupling: hold exclusive flock via flock(1) while failing API replay runs
  assert.equal((await runCli(['case', 'add-api', 'p2', 'c-kb-busy', 'KB Busy', 'GET', `${srv.baseUrl}/api/info`, '200', 'ok2'], env)).code, 0);
  execDb(dir, `UPDATE autoskill_cases SET json_checks = 1, has_api = 1, api_method = 'GET', api_url = ?, api_path = '' WHERE project_id = 'p2' AND id = ?`, [
    `${srv.baseUrl}/api/info`,
    'c-kb-busy',
  ]);
  execDb(dir, `INSERT OR REPLACE INTO autoskill_case_api_specs (project_id, case_id, method, url, path, headers_json, body, expect_status, expect_contains_json, expect_json_key, expect_json_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    'p2', 'c-kb-busy', 'GET', `${srv.baseUrl}/api/info`, '', '[]', '', 200, '[]', 'code', '1',
  ]);
  // Run a priming replay to obtain exact canonical case_version, then seed an adopted row with that version
  const primeBusy = await runCli(['replay', 'p2', 'c-kb-busy', 'run-kb-prime'], env);
  assert.equal(primeBusy.code, 1);
  const primeRunRows = queryDb(dir, "SELECT case_version FROM autoskill_runs WHERE id = 'run-kb-prime'");
  const primeCaseVer = String(primeRunRows[0].case_version || '');
  assert.ok(primeCaseVer.length > 0, 'expected non-empty canonical case_version on run');
  // Seed an adopted row so executed linkage MUST fire even when .kb.lock is busy
  execDb(dir, `INSERT INTO autoskill_knowledge_usage (event_id, task_id, period, project_id, knowledge_id, knowledge_version, snippet_id, case_id, case_version, run_id, action_kind, run_status, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    'ev-adopt-busy', 'dt-1', '2026-12', 'p2', 'kb-1', 'v1', 'sn-1', 'c-kb-busy', primeCaseVer, '', 'adopted', '', '2026-12-29T00:00:00Z',
  ]);
  const lockPath = join(dir, '.kb.lock');
  await writeFile(lockPath, '', 'utf8');
  const locker = await holdFlock(lockPath);
  try {
    const busyRes = await runCli(['replay', 'p2', 'c-kb-busy', 'run-kb-busy'], env);
    assert.equal(busyRes.code, 1, `expected exit 1 (not 3), got ${busyRes.code}: ${busyRes.stdout}`);
    assert.equal(busyRes.json?.status, 'failed');
    assert.equal(busyRes.json?.kb_warning, 'kb_busy');
    const execRows = queryDb(dir, "SELECT run_id, action_kind, run_status FROM autoskill_knowledge_usage WHERE run_id = 'run-kb-busy' AND action_kind = 'executed'");
    assert.equal(execRows.length, 1, 'T06 executed row must be written even when .kb.lock is busy');
    assert.equal(execRows[0].run_status, 'failed');
  } finally {
    await locker.release();
  }

  // Insert an agent_browser_timeout run & cleanup_failed step + secret canaries, then test DB export-report.mjs
  execDb(dir, `INSERT INTO autoskill_runs (id, project_id, case_id, status, reason, kind, completed_steps) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    'run-ab-to', 'p2', 'c-api-ok', 'failed', 'agent_browser_timeout: Cookie: a=CANARY_CK_A; b=CANARY_CK_B', 'api', 1,
  ]);
  execDb(dir, `INSERT INTO autoskill_run_steps (run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    'run-ab-to', 0, -1, 'maker', 'cleanup_exec', 'failed', '', 'cleanup_failed', '2026-12-29T00:00:00Z',
  ]);
  const metaPath = join(dir, 'meta.json');
  await writeFile(metaPath, JSON.stringify({
    cases: [{
      id: 'c-kb-busy',
      display_id: 'TC-CANARY-{{SECRET:CANARY_ID_3',
      module: 'X-API-Key: CANARY_MOD_4',
      feature: 'Basic CANARY_FEAT_5',
      precondition: 'Set-Cookie: sid=CANARY_PRE_6; extra=CANARY_PRE_7',
      bug_title: '{"password":"CANARY_BUG_8"}',
      severity: '高',
    }],
  }), 'utf8');
  const repDir = join(dir, 'rep-out');
  const { stdout: repOut } = await execFileAsync(process.execPath, [EXPORT_SCRIPT, dir, 'p2', repDir, metaPath], { timeout: 15000 });
  const repJson = JSON.parse(repOut);
  assert.equal(repJson.ok, true);
  assert.ok(repJson.locator_issues >= 1, `expected agent_browser_timeout in locator_issues: ${repOut}`);
  const summaryMd = await readFile(join(repDir, '测试简报.md'), 'utf8');
  const bugMd = await readFile(join(repDir, 'Bug清单.md'), 'utf8');
  assert.ok(summaryMd.includes('步骤执行树与角色轨迹'), 'DB report should include step tree section');
  assert.ok(summaryMd.includes('cleanup_failed'), 'DB report should surface cleanup_failed');
  assert.ok(summaryMd.includes('(maker)'), 'DB report should show step role');
  const combinedReport = `${summaryMd}\n${bugMd}`;
  for (const canary of [
    'CANARY_META_1', 'CANARY_URL_2', 'CANARY_ID_3', 'CANARY_MOD_4',
    'CANARY_FEAT_5', 'CANARY_PRE_6', 'CANARY_PRE_7', 'CANARY_BUG_8',
    'CANARY_CK_A', 'CANARY_CK_B',
  ]) {
    assert.ok(!combinedReport.includes(canary), `secret canary leaked in exported report: ${canary}`);
  }

  // Seed 1005 step rows into autoskill_run_steps and test live serve:
  //   (a) GET /api/projects/p2/execution-tree strictly truncates at 1000 (omitted=5, truncated=true)
  //   (b) POST /api/runs/cancel writes T06 'executed' row
  const insStep = new DatabaseSync(join(dir, 'autoskill.db'));
  try {
    insStep.exec('BEGIN');
    insStep.prepare('INSERT INTO autoskill_runs (id, project_id, case_id, status, reason, kind, completed_steps) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'run-tree-big', 'p2', 'c-api-ok', 'passed', '', 'ui', 1005,
    );
    const st = insStep.prepare('INSERT INTO autoskill_run_steps (run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 1005; i++) {
      st.run('run-tree-big', i, -1, 'default', 'click', 'passed', '', '', '2026-12-29T00:00:00Z');
    }
    insStep.exec('COMMIT');
  } finally {
    insStep.close();
  }

  const srvProc = spawn(BIN, ['serve', '0', '0', dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const portLine = await new Promise((resolve, reject) => {
      let buf = '';
      srvProc.stdout.on('data', (d) => {
        buf += d.toString();
        const m = buf.match(/127\.0\.0\.1:(\d+)/) || buf.match(/"port"\s*:\s*(\d+)/);
        if (m) resolve(m[1]);
      });
      srvProc.stderr.on('data', (d) => { buf += d.toString(); });
      srvProc.once('exit', (c) => reject(new Error(`serve exited ${c}: ${buf}`)));
      setTimeout(() => reject(new Error(`serve timed out: ${buf}`)), 8000);
    });
    const apiBase = `http://127.0.0.1:${portLine}`;

    // (a) execution-tree 1005-node truncation (plus earlier steps in p2)
    const totalP2Steps = queryDb(dir, "SELECT COUNT(*) AS cnt FROM autoskill_run_steps s JOIN autoskill_runs r ON r.id = s.run_id WHERE r.project_id = 'p2'")[0].cnt;
    assert.ok(totalP2Steps > 1000, `expected > 1000 steps in p2, got ${totalP2Steps}`);
    const treeRes = await fetch(`${apiBase}/api/projects/p2/execution-tree`);
    assert.equal(treeRes.status, 200);
    const treeJson = await treeRes.json();
    assert.equal(treeJson.summary.tree_nodes, 1000);
    assert.equal(treeJson.summary.omitted_nodes, totalP2Steps - 1000);
    assert.equal(treeJson.summary.truncated, true);

    // (b) POST /api/runs/cancel inserts T06 'executed' row
    const startRes = await fetch(`${apiBase}/api/runs/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'run-cancel-ku', project_id: 'p2', case_id: 'c-kb-busy', case_version: primeCaseVer, status: 'running', reason: '', kind: 'api' }),
    });
    assert.equal(startRes.status, 200);
    const cancelRes = await fetch(`${apiBase}/api/runs/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'run-cancel-ku' }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelExec = queryDb(dir, "SELECT run_id, action_kind, run_status FROM autoskill_knowledge_usage WHERE run_id = 'run-cancel-ku' AND action_kind = 'executed'");
    assert.equal(cancelExec.length, 1, 'POST /api/runs/cancel must write T06 executed row');
    assert.equal(cancelExec[0].run_status, 'cancelled');
  } finally {
    srvProc.kill('SIGKILL');
  }
});

test('Real Chrome: dialog accept/dismiss/prompt, wait_hidden keeps input value, query-param navigation, and negative cases fail', async (t) => {
  if (!BIN || !existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set or does not exist');
    return;
  }
  if (!REAL_AB_BIN) {
    t.skip('AUTOSKILL_BROWSER_CLI_BIN is not set');
    return;
  }
  const srv = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-real-dialog-'));
  t.after(async () => {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dir,
    AUTOSKILL_BROWSER_CLI_BIN: REAL_AB_BIN,
    AUTOSKILL_BROWSER_PATH: REAL_CHROME,
  };
  assert.equal((await runCli(['project', 'add', 'pd', 'DialogDemo', srv.baseUrl], env)).code, 0);
  const step = (action, by, target, value) => ({ action, by, target, value });
  const gotoDialog = step('goto', '', '', `${srv.baseUrl}/dialog`);
  const cases = [
    {
      id: 'c-dlg-accept',
      expect: 'passed',
      steps: [
        gotoDialog,
        step('fill', 'css', '#keep', 'keepme'),
        step('click', 'css', '#hide-btn', ''),
        step('wait_hidden', 'css', '#keep', ''),
        step('click', 'css', '#probe-btn', ''),
        step('assert_text', 'css', '#probe-out', 'value:keepme'),
        step('dialog', '', '', 'accept'),
        step('click', 'css', '#confirm-btn', ''),
        step('assert_text', 'css', '#confirm-out', 'confirmed'),
        step('dialog', '', 'neo', 'accept'),
        step('click', 'css', '#prompt-btn', ''),
        step('assert_text', 'css', '#prompt-out', 'prompt:neo'),
      ],
    },
    {
      id: 'c-dlg-dismiss',
      expect: 'passed',
      steps: [
        gotoDialog,
        step('dialog', '', '', 'dismiss'),
        step('click', 'css', '#confirm-btn', ''),
        step('assert_text', 'css', '#confirm-out', 'cancelled'),
      ],
    },
    {
      id: 'c-dlg-neg',
      expect: 'failed',
      steps: [
        gotoDialog,
        step('dialog', '', '', 'dismiss'),
        step('click', 'css', '#confirm-btn', ''),
        step('assert_text', 'css', '#confirm-out', 'confirmed'),
      ],
    },
    {
      id: 'c-query-nav',
      expect: 'passed',
      steps: [
        step('goto', '', '', `${srv.baseUrl}/item?id=1`),
        step('assert_text', 'css', '#item', 'item-1'),
        step('goto', '', '', `${srv.baseUrl}/item?id=2`),
        step('assert_url', '', '', '/item?id=2'),
        step('assert_text', 'css', '#item', 'item-2'),
      ],
    },
    {
      id: 'c-query-nav-neg',
      expect: 'failed',
      steps: [
        step('goto', '', '', `${srv.baseUrl}/item?id=1`),
        step('goto', '', '', `${srv.baseUrl}/item?id=2`),
        step('assert_text', 'css', '#item', 'item-1'),
      ],
    },
  ];
  for (const c of cases) {
    await recordAndStop(dir, env, `rec-${c.id}`, 'pd', c.id, c.id, c.steps);
    const res = await runCli(['replay', 'pd', c.id, `run-${c.id}`], env);
    assert.equal(res.json?.status, c.expect, `${c.id}: ${res.stdout} ${res.stderr}`);
    if (c.expect === 'passed') assert.equal(res.code, 0, `${c.id} exit: ${res.stdout}`);
    else assert.equal(res.code, 1, `${c.id} must exit 1: ${res.stdout}`);
  }
});
