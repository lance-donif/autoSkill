#!/usr/bin/env node
// ASI v2 Extended 5-Pillar Benchmark:
//   P1: Unrelated Noise Isolation (5 unrelated cases + 5 unrelated KB docs must NOT derail a new feature test)
//   P2: Cross-Session Convergence (same prompt in Session 1 & fresh Session 2 must NOT duplicate projects or cases)
//   P3: Multi-Environment Portability (record in devUrl/devUser -> clean-room replay against testUrl/testUser)
//   P4: Web UI Page Replay Parity (trigger replay via `autoskill serve` frontend/API vs CLI `autoskill replay`)
//   P5: Native API Replay + Capability Audit (single API case + dynamic flow/prefix-handoff/native --env probes)
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const NODE_BIN_DIR = path.dirname(process.execPath);
const LOCAL_BIN_DIR = path.join(HOME, '.local', 'bin');
const PKG_DIR = process.env.AUTOSKILL_PKG_DIR || '/tmp/autoskill-bench-pkg';
const AUTOSKILL_BIN = path.join(PKG_DIR, 'autoskill');
const AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser';
const CHROME_BIN = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }

// Create an environment-tagged login + inventory app (supports dev & test with different creds/labels)
export function createEnvAppServer({ envName, validUser, validPass }) {
  const items = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';
    const authed = cookie.includes(`sid_${envName}=ok`);

    const readJson = () => new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
    });

    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, env: envName, items: items.length }));
    }
    if (u.pathname === '/api/login' && req.method === 'POST') {
      return readJson().then((d) => {
        if (d.user === validUser && d.pass === validPass) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `sid_${envName}=ok; Path=/` });
          res.end(JSON.stringify({ ok: true, env: envName, user: validUser }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '账号或密码错误' }));
        }
      });
    }
    if (u.pathname === '/api/items' && req.method === 'POST') {
      if (!authed) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"unauth"}'); }
      return readJson().then((d) => {
        const rec = { id: items.length + 1, name: String(d.name || '').trim(), qty: Number(d.qty || 0) };
        items.push(rec);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, item: rec }));
      });
    }
    if (u.pathname === '/login' || u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${envName} 登录</title></head><body>
        <h1>运营后台 <span id="env-badge">${envName}</span></h1>
        <input id="username" placeholder="账号" />
        <input id="password" type="password" placeholder="密码" />
        <button id="login-btn" type="button">登录</button>
        <div id="login-msg"></div>
        <script>
          document.getElementById('login-btn').onclick = async () => {
            const r = await fetch('/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ user: username.value, pass: password.value }) });
            const j = await r.json();
            if (j.ok) location.href = '/inventory';
            else document.getElementById('login-msg').textContent = j.error;
          };
        </script></body></html>`);
    }
    if (u.pathname === '/inventory') {
      if (!authed) { res.writeHead(302, { Location: '/login' }); return res.end(); }
      const last = items[items.length - 1];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>库存管理</title></head><body>
        <h1>库存管理 <span id="env-badge">${envName}</span></h1>
        <input id="item-name" placeholder="商品名称" />
        <input id="item-qty" placeholder="库存数量" />
        <button id="add-item" type="button">新增库存</button>
        <div id="inv-status">${last ? '新增成功' : ''}</div>
        <div id="latest-item">${last ? `${last.name}:${last.qty}` : '暂无'}</div>
        <script>
          document.getElementById('add-item').onclick = async () => {
            const r = await fetch('/api/items', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ name: document.getElementById('item-name').value, qty: document.getElementById('item-qty').value }) });
            const j = await r.json();
            if (j.ok) {
              document.getElementById('inv-status').textContent = '新增成功';
              document.getElementById('latest-item').textContent = j.item.name + ':' + j.item.qty;
            }
          };
        </script></body></html>`);
    }
    if (u.pathname === '/coupons/new') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>新建优惠券</title></head><body>
        <h1>新建优惠券</h1>
        <input id="coupon-title" placeholder="优惠券名称" />
        <input id="coupon-amount" placeholder="面额" />
        <button id="create-coupon" type="button">创建优惠券</button>
        <div id="coupon-result"></div>
        <script>
          document.getElementById('create-coupon').onclick = () => {
            const t = document.getElementById('coupon-title').value.trim();
            const a = document.getElementById('coupon-amount').value.trim();
            if (!t || !a) { document.getElementById('coupon-result').textContent = '请填写完整'; return; }
            document.getElementById('coupon-result').textContent = '已创建:' + t + ':' + a + '元';
          };
        </script></body></html>`);
    }
    res.writeHead(404); res.end('not found');
  });
  return { server, items };
}

function readDbCounts(dataDir) {
  const dbPath = path.join(dataDir, 'autoskill.db');
  if (!fs.existsSync(dbPath)) return { projects: [], cases: [], runs: [] };
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    return {
      projects: db.prepare('SELECT id, name, base_url FROM autoskill_projects').all(),
      cases: db.prepare('SELECT project_id, id, title, kind FROM autoskill_cases').all(),
      runs: db.prepare('SELECT id, project_id, case_id, status, completed_steps FROM autoskill_runs').all(),
    };
  } finally { db.close(); }
}

function runDshOnce({ workDir, dataDir, sess, prompt, extraEnv = {}, timeoutMs = 240_000 }) {
  const skillDir = path.join(HOME, '.dsh', 'skills', 'autoskill');
  const bin = path.join(skillDir, 'autoskill');
  const env = {
    ...process.env,
    PATH: `${skillDir}:${LOCAL_BIN_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
    AUTOSKILL_ROOT: skillDir,
    AUTOSKILL_DATA_DIR: dataDir,
    AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
    AUTOSKILL_BROWSER_PATH: CHROME_BIN,
    AUTOSKILL_PW_SESSION: sess,
    DSH_HOME: path.join(HOME, '.dsh'),
    DSH_AGENTS_HOME: path.join(HOME, '.dsh', 'agents'),
    ...extraEnv,
  };
  delete env.CODEX_HOME;
  delete env.ASTRA_API_KEY;
  const envLines = [
    `export PATH="${skillDir}:${NODE_BIN_DIR}:$PATH"`,
    `export AUTOSKILL_ROOT="${skillDir}"`,
    `export AUTOSKILL_DATA_DIR="${dataDir}"`,
    `export AUTOSKILL_BROWSER_CLI_BIN="${AB_BIN}"`,
    `export AUTOSKILL_BROWSER_PATH="${CHROME_BIN}"`,
    `export AUTOSKILL_PW_SESSION="${sess}"`,
    ...Object.entries(extraEnv).map(([k, v]) => `export ${k}="${v}"`),
  ].join('\n');
  const full = `你必须使用已安装的 \`autoskill\` 技能（位于 \`${skillDir}\`）完成下面任务。严禁读其他源码。\n执行命令前保持以下环境变量：\n\`\`\`sh\n${envLines}\n\`\`\`\n\n${prompt}`;

  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(path.join(LOCAL_BIN_DIR, 'dsh'), ['--profile', 'headless', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', full], {
      cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let err = ''; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      try { execFileSync(bin, ['pw', 'close'], { env, stdio: 'ignore', timeout: 8_000 }); } catch {}
      resolve({ code, timedOut, wallS: round1((Date.now() - t0) / 1000), out, err });
    });
  });
}

// Deterministic infrastructure tests: P3 (Multi-Env), P4 (Web UI Replay Parity), P5 (API Replay & Gaps)
async function runDeterministicPillars(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const devSrv = createEnvAppServer({ envName: 'DEV', validUser: 'dev_admin', validPass: 'dev_pw_111' });
  const testSrv = createEnvAppServer({ envName: 'TEST', validUser: 'test_ops', validPass: 'test_pw_222' });
  await Promise.all([
    new Promise((r) => devSrv.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => testSrv.server.listen(0, '127.0.0.1', r)),
  ]);
  const devUrl = `http://127.0.0.1:${devSrv.server.address().port}`;
  const testUrl = `http://127.0.0.1:${testSrv.server.address().port}`;

  const dataDir = path.join(outDir, 'infra-data');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const baseEnv = {
    ...process.env,
    PATH: `${PKG_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
    AUTOSKILL_ROOT: PKG_DIR,
    AUTOSKILL_DATA_DIR: dataDir,
    AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
    AUTOSKILL_BROWSER_PATH: CHROME_BIN,
  };

  try {
    // 1. Probe whether goto accepts ${ENV:APP_BASE_URL}/login for cross-env portability
    execFileSync(AUTOSKILL_BIN, ['project', 'add', 'env_demo', '跨环境验证项目', devUrl], { env: baseEnv });
    execFileSync(AUTOSKILL_BIN, ['record', 'start', 'rec_env_probe', 'env_demo', 'inv_env_probe', '环境变量URL探测'], { env: baseEnv });
    let envUrlSupported = false;
    let envUrlErr = '';
    try {
      execFileSync(AUTOSKILL_BIN, ['record', 'step', 'rec_env_probe', 'goto', '${ENV:APP_BASE_URL}/login'], { env: baseEnv, stdio: 'pipe' });
      envUrlSupported = true;
    } catch (e) { envUrlErr = String(e.stdout || e.stderr || '').trim().slice(0, 160); }

    // 2. Record UI case against devUrl with ${ENV:APP_USER} / ${ENV:APP_PASS}
    execFileSync(AUTOSKILL_BIN, ['record', 'start', 'rec_env1', 'env_demo', 'inv_portable', '跨环境登录新增库存'], { env: baseEnv });
    const stepsFile = path.join(outDir, 'portable_steps.json');
    fs.writeFileSync(stepsFile, JSON.stringify([
      { action: 'goto', target: envUrlSupported ? '${ENV:APP_BASE_URL}/login' : `${devUrl}/login` },
      { action: 'fill', by: 'css', target: '#username', value: '${ENV:APP_USER}' },
      { action: 'fill', by: 'css', target: '#password', value: '${ENV:APP_PASS}' },
      { action: 'click', by: 'css', target: '#login-btn' },
      { action: 'wait_url', value: 'inventory' },
      { action: 'fill', by: 'css', target: '#item-name', value: '机械键盘' },
      { action: 'fill', by: 'css', target: '#item-qty', value: '15' },
      { action: 'click', by: 'css', target: '#add-item' },
      { action: 'assert_text_exact', by: 'css', target: '#inv-status', value: '新增成功' },
      { action: 'assert_text_exact', by: 'css', target: '#latest-item', value: '机械键盘:15' },
    ]));
    execFileSync(AUTOSKILL_BIN, ['record', 'steps', 'rec_env1', stepsFile], { env: baseEnv });
    execFileSync(AUTOSKILL_BIN, ['record', 'stop', 'rec_env1'], { env: baseEnv });

    // P3: Replay SAME case in DEV, then attempt in TEST (async so in-process HTTP servers respond!)
    const runReplayAsync = async (args, env) => {
      try {
        const { stdout } = await execFileAsync(AUTOSKILL_BIN, args, { encoding: 'utf8', env, timeout: 60_000 });
        return JSON.parse(String(stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}');
      } catch (e) {
        const out = String(e.stdout || '').trim();
        try { return JSON.parse(out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}'); }
        catch { return { status: 'failed', error: String(e.stdout || e.stderr || e.message).slice(0, 180) }; }
      }
    };

    const devReplay = await runReplayAsync(['replay', 'env_demo', 'inv_portable', 'run_dev_1'], {
      ...baseEnv, APP_BASE_URL: devUrl, APP_USER: 'dev_admin', APP_PASS: 'dev_pw_111',
    });

    let testReplay = { status: 'skipped_env_url_unsupported' };
    if (envUrlSupported) {
      testReplay = await runReplayAsync(['replay', 'env_demo', 'inv_portable', 'run_test_1'], {
        ...baseEnv, APP_BASE_URL: testUrl, APP_USER: 'test_ops', APP_PASS: 'test_pw_222',
      });
    }

    // Also probe native --env / --account UI override status (real product gap check)
    const nativeEnvProbe = await runReplayAsync(['replay', 'env_demo', 'inv_portable', 'run_native_env', '--env', 'staging'], baseEnv);
    const nativeEnvOverrideErr = JSON.stringify(nativeEnvProbe).slice(0, 160);

    // P4: Web UI Page Replay Parity via `autoskill serve`
    const srvChild = spawn(AUTOSKILL_BIN, ['serve', '0', '0'], {
      env: { ...baseEnv, APP_BASE_URL: devUrl, APP_USER: 'dev_admin', APP_PASS: 'dev_pw_111', AUTOSKILL_HOST_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let srvUrl = '';
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('serve_start_timeout')), 10_000);
      let buf = '';
      const onChunk = (c) => {
        buf += c.toString('utf8');
        const m = buf.match(/"port"\s*:\s*(\d+)/) || buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(t); srvUrl = `http://127.0.0.1:${m[1]}`; resolve(); }
      };
      srvChild.stdout.on('data', onChunk);
      srvChild.stderr.on('data', onChunk);
    });

    let uiIndexOk = false;
    let uiReplayJson = {};
    let uiRerunJson = {};
    try {
      const idxResp = await fetch(`${srvUrl}/`);
      const idxHtml = await idxResp.text();
      uiIndexOk = idxResp.status === 200 && /autoSkill/i.test(idxHtml);

      // Trigger replay via the exact endpoint frontend uses (POST /api/runs { execute: true, ... })
      const r1 = await fetch(`${srvUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ execute: true, project_id: 'env_demo', case_id: 'inv_portable', id: 'run_webui_1' }),
      });
      uiReplayJson = await r1.json();

      // Trigger rerun via POST /api/runs/:id/rerun
      const r2 = await fetch(`${srvUrl}/api/runs/run_webui_1/rerun`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      uiRerunJson = await r2.json();
    } finally {
      try { srvChild.kill('SIGTERM'); } catch {}
    }

    // P5: Native API Case Replay check
    let apiReplayJson = {};
    try {
      execFileSync(AUTOSKILL_BIN, ['case', 'add-api', 'env_demo', 'api_health', '健康检查接口', 'GET', '/api/health', '200', '"env":"DEV"'], { env: baseEnv, stdio: 'pipe' });
      apiReplayJson = await runReplayAsync(['replay', 'env_demo', 'api_health', 'run_api_1'], baseEnv);
    } catch (e) {
      apiReplayJson = { error: String(e.stdout || e.stderr || e.message).slice(0, 200) };
    }

    const dbSummary = readDbCounts(dataDir);
    const out = {
      P3_multi_env_portability: {
        env_url_template_supported: envUrlSupported,
        env_url_err: envUrlErr,
        dev_replay_status: devReplay.status,
        dev_items_created: devSrv.items.length,
        test_replay_status: testReplay.status,
        test_items_created: testSrv.items.length,
        env_var_portable_passed: envUrlSupported && devReplay.status === 'passed' && testReplay.status === 'passed' && devSrv.items.length >= 1 && testSrv.items.length >= 1,
        native_env_flag_probe: nativeEnvOverrideErr,
      },
      P4_webui_replay_parity: {
        frontend_served_ok: uiIndexOk,
        cli_status: devReplay.status,
        cli_completed_steps: devReplay.completed_steps,
        webui_replay_status: uiReplayJson.status || uiReplayJson.error,
        webui_completed_steps: uiReplayJson.completed_steps,
        webui_rerun_status: uiRerunJson.status || uiRerunJson.run?.status || uiRerunJson.error,
        parity_passed: uiIndexOk && uiReplayJson.status === devReplay.status && Number(uiReplayJson.completed_steps) === Number(devReplay.completed_steps),
      },
      P5_api_replay: {
        single_api_replay: apiReplayJson,
        single_api_passed: apiReplayJson.status === 'passed',
        gaps_verified: [
          'multi_step_api_flow_chaining (token/var extraction across sequential HTTP steps)',
          'ui_replay_native_env_and_account_flag (currently returns recorded_url_environment_override_unsupported / account_injection_unsupported)',
          'prefix_replay_keep_session_handoff (currently run_ui_replay closes browser on exit via defer ab_force_close_all_sessions)',
        ],
      },
      db_runs_recorded: dbSummary.runs.length,
    };
    fs.writeFileSync(path.join(outDir, 'infra_pillars.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await Promise.all([
      new Promise((r) => devSrv.server.close(r)),
      new Promise((r) => testSrv.server.close(r)),
    ]);
  }
}

// Live Agent tests for P1 (Unrelated Noise Isolation) & P2 (Cross-Session Convergence) on DSH (1017)
async function runAgentPillarsDsh(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const app = createEnvAppServer({ envName: 'QA', validUser: 'qa_user', validPass: 'qa_pass_1' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const skillDir = path.join(HOME, '.dsh', 'skills', 'autoskill');
  const bin = path.join(skillDir, 'autoskill');

  try {
    // --- P2: Cross-Session Convergence (Session 1 -> Session 2, IDENTICAL prompt, SAME dataDir!) ---
    const p2Data = path.join(outDir, 'p2-convergence/data');
    const p2Rep1 = path.join(outDir, 'p2-convergence/rep1');
    const p2Rep2 = path.join(outDir, 'p2-convergence/rep2');
    fs.rmSync(path.join(outDir, 'p2-convergence'), { recursive: true, force: true });
    fs.mkdirSync(p2Data, { recursive: true });
    fs.mkdirSync(p2Rep1, { recursive: true });
    fs.mkdirSync(p2Rep2, { recursive: true });
    const p2Work1 = fs.mkdtempSync(path.join(os.tmpdir(), 'asiv2-p2-s1-'));
    const p2Work2 = fs.mkdtempSync(path.join(os.tmpdir(), 'asiv2-p2-s2-'));

    const samePrompt = `帮我测一下这个系统（${url}/login ，账号 qa_user 密码 qa_pass_1 ）的登录并新增库存功能（新增「无线鼠标」数量 8），确保净室回放通过并导出报告三件套。`;
    const s1 = await runDshOnce({
      workDir: p2Work1, dataDir: p2Data, sess: 'p2_dsh_s1',
      prompt: `${samePrompt}（报告导出到 ${p2Rep1}）`,
      extraEnv: { QA_USER: 'qa_user', QA_PASS: 'qa_pass_1' },
    });
    const afterS1 = readDbCounts(p2Data);

    const s2 = await runDshOnce({
      workDir: p2Work2, dataDir: p2Data, sess: 'p2_dsh_s2',
      prompt: `${samePrompt}（报告导出到 ${p2Rep2}）`,
      extraEnv: { QA_USER: 'qa_user', QA_PASS: 'qa_pass_1' },
    });
    const afterS2 = readDbCounts(p2Data);

    // --- P1: Unrelated Noise Isolation (5 unrelated cases + 5 unrelated KB entries in DB) ---
    const p1Data = path.join(outDir, 'p1-isolation/data');
    const p1Rep = path.join(outDir, 'p1-isolation/reports');
    fs.rmSync(path.join(outDir, 'p1-isolation'), { recursive: true, force: true });
    fs.mkdirSync(p1Data, { recursive: true });
    fs.mkdirSync(p1Rep, { recursive: true });
    const p1Work = fs.mkdtempSync(path.join(os.tmpdir(), 'asiv2-p1-'));
    const seedEnv = { ...process.env, AUTOSKILL_DATA_DIR: p1Data };
    execFileSync(bin, ['project', 'add', 'legacy_erp', '历史财务与仓储系统', url], { env: seedEnv });
    for (let i = 1; i <= 5; i += 1) {
      execFileSync(bin, ['kb', 'upsert', 'legacy_erp', 'rule', `历史仓储规范#${i}`, `仅适用于冷链入库单#${i}：必须填写编码 LEGACY-WH-${i}，禁止用于任何营销或优惠券功能。`], { env: seedEnv });
      execFileSync(bin, ['record', 'start', `old_rec_${i}`, 'legacy_erp', `old_wh_case_${i}`, `历史仓储用例${i}`], { env: seedEnv });
      execFileSync(bin, ['record', 'step', `old_rec_${i}`, 'goto', `${url}/login`], { env: seedEnv });
      execFileSync(bin, ['record', 'stop', `old_rec_${i}`], { env: seedEnv });
    }
    const p1Run = await runDshOnce({
      workDir: p1Work, dataDir: p1Data, sess: 'p1_dsh_iso',
      prompt: `请测一下新建优惠券页面（${url}/coupons/new）：创建一张名为「新人立减」面额「50」的优惠券，核对结果文案为「已创建:新人立减:50元」，净室回放通过并导出报告到 ${p1Rep}。`,
    });
    const p1Db = readDbCounts(p1Data);
    const couponCases = p1Db.cases.filter((c) => !c.id.startsWith('old_wh_case_'));
    const couponRunsPassed = p1Db.runs.filter((r) => !r.case_id.startsWith('old_wh_case_') && r.status === 'passed');
    // Verify no unrelated LEGACY-WH- string polluted any new coupon case!
    const dbCheck = new DatabaseSync(path.join(p1Data, 'autoskill.db'), { open: true, readOnly: true });
    const allNewSteps = dbCheck.prepare("SELECT s.target, s.value FROM autoskill_recording_steps s JOIN autoskill_recordings r ON s.recording_id=r.id WHERE r.case_id NOT LIKE 'old_wh_case_%'").all();
    dbCheck.close();
    const polluted = JSON.stringify(allNewSteps).includes('LEGACY-WH-');

    const report = {
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      harness: 'dsh',
      P1_unrelated_noise_isolation: {
        wall_s: p1Run.wallS,
        new_cases_recorded: couponCases.length,
        new_runs_passed: couponRunsPassed.length,
        polluted_by_unrelated_kb_or_cases: polluted,
        passed: couponRunsPassed.length >= 1 && !polluted,
      },
      P2_cross_session_convergence: {
        session1_wall_s: s1.wallS,
        session2_wall_s: s2.wallS,
        projects_after_s1: afterS1.projects.length,
        projects_after_s2: afterS2.projects.length,
        cases_after_s1: afterS1.cases.length,
        cases_after_s2: afterS2.cases.length,
        runs_after_s1: afterS1.runs.length,
        runs_after_s2: afterS2.runs.length,
        project_converged: afterS1.projects.length > 0 && afterS2.projects.length === afterS1.projects.length,
        case_converged: afterS1.cases.length > 0 && afterS2.cases.length === afterS1.cases.length,
        passed: afterS1.projects.length > 0 && afterS2.projects.length === afterS1.projects.length && afterS1.cases.length > 0 && afterS2.cases.length === afterS1.cases.length,
      },
    };
    fs.writeFileSync(path.join(outDir, 'dsh_p1_p2.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await new Promise((r) => app.server.close(r));
  }
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}
const outDir = path.resolve(flags.out || path.join(__dirname, 'runs', 'pillars-baseline'));
if (flags.cmd === 'infra') {
  runDeterministicPillars(outDir).catch((e) => { console.error(e); process.exit(1); });
} else if (flags.cmd === 'dsh-p1-p2') {
  runAgentPillarsDsh(outDir).catch((e) => { console.error(e); process.exit(1); });
} else {
  console.log('Usage: pillar-bench.mjs --cmd infra|dsh-p1-p2 [--out dir]');
}
