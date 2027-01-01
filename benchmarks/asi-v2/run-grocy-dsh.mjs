#!/usr/bin/env node
/**
 * 4-shard concurrent DSH (DeepSeek-V4.1-Flash-1017) functional benchmark on Grocy Master Data & Stock.
 * Runs all 4 sub-modules concurrently in isolated sessions/data dirs, then clean-room replays & grades every case.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const HOME = process.env.HOME;
const LOCAL_BIN = path.join(HOME, '.local', 'bin');
const SKILL_DIR = path.join(HOME, '.dsh', 'skills', 'autoskill');
const BIN = path.join(SKILL_DIR, 'autoskill');
const outRoot = path.resolve('benchmarks/asi-v2/runs/grocy-dsh-1017');

// Load DSH env vars
const dshEnv = { ...process.env };
const envSh = path.join(HOME, '.dsh', 'env.sh');
if (fs.existsSync(envSh)) {
  for (const line of fs.readFileSync(envSh, 'utf8').split('\n')) {
    const m = line.match(/^export\s+([A-Z0-9_]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/);
    if (m) dshEnv[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
  }
}

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });

const shards = [
  {
    key: 'locations',
    caseId: 'grocy_locations_crud',
    name: 'Locations CRUD',
    desc: '登录 Grocy 后进入 Locations (/locations)，新增储位 DSH_Pantry_01，保存后刷新页面验证 DSH_Pantry_01 持久化显示，断言前截图。',
  },
  {
    key: 'units',
    caseId: 'grocy_units_crud',
    name: 'Quantity Units CRUD',
    desc: '登录 Grocy 后进入 Quantity Units (/quantityunits)，新增计量单位 DSH_Box_01，保存后刷新页面验证 DSH_Box_01 持久化显示，断言前截图。',
  },
  {
    key: 'products',
    caseId: 'grocy_products_crud',
    name: 'Products CRUD',
    desc: '登录 Grocy 后进入 Products (/products)，新增商品 DSH_Coffee_01（选择有效的储位与计量单位下拉项），保存后刷新页面验证 DSH_Coffee_01 持久化显示，断言前截图。',
  },
  {
    key: 'shopping',
    caseId: 'grocy_shopping_stock',
    name: 'Shopping List & Stock',
    desc: '登录 Grocy 后进入 Shopping List (/shoppinglist)，新增购物清单备注项 DSH_Need_Beans_01，保存后刷新页面验证 DSH_Need_Beans_01 持久化显示，断言前截图。',
  },
];

function runShard(shard) {
  return new Promise((resolve) => {
    const dir = path.join(outRoot, shard.key);
    const dataDir = path.join(dir, 'data');
    const repDir = path.join(dir, 'reports');
    const workDir = path.join(os.tmpdir(), `asiv2-grocy-dsh-${shard.key}`);
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(repDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const sess = `asiv2_grocy_dsh_${shard.key}`;
    const prompt = [
      `使用已安装的 autoskill 技能对开源库存系统 Grocy 执行功能测试（只用 autoskill CLI，禁明文密码入库）。`,
      `地址：http://127.0.0.1:19108 ，凭据已在环境变量 GROCY_USER=admin、GROCY_PASS=admin（录制 fill 必用单引号 '\${ENV:GROCY_USER}' 与 '\${ENV:GROCY_PASS}'）。`,
      `项目ID：grocy_stock ，用例ID：${shard.caseId}`,
      `测试目标：${shard.desc}`,
      `环境变量已就绪：AUTOSKILL_DATA_DIR=${dataDir}，AUTOSKILL_PW_SESSION=${sess}。`,
      `硬性要求：1) 用 pw 探查确认唯一选择器后，用 record steps 录制并净室回放 autoskill replay grocy_stock ${shard.caseId} run_${shard.key}_1 到 status=passed (exit 0)；2) 列表校验优先用 assert_text 查 table/body 含唯一名称，严禁对泛化首行 td 或 input 用 assert_text_exact；3) 最后 pw close 并运行 autoskill report grocy_stock ${repDir} 导出三件套。`,
    ].join('\n');

    const t0 = Date.now();
    process.stdout.write(`[grocy-dsh] Starting shard ${shard.key}...\n`);
    const child = spawn(
      path.join(LOCAL_BIN, 'dsh'),
      ['--profile', 'headless', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', prompt],
      {
        cwd: workDir,
        env: {
          ...dshEnv,
          PATH: `${SKILL_DIR}:${LOCAL_BIN}:/home/antigravity/.local/share/autoskill-tools/node/bin:${process.env.PATH}`,
          DSH_HOME: path.join(HOME, '.dsh'),
          DSH_AGENTS_HOME: path.join(HOME, '.dsh', 'agents'),
          AUTOSKILL_DATA_DIR: dataDir,
          AUTOSKILL_PKG_DIR: SKILL_DIR,
          AUTOSKILL_BROWSER_CLI_BIN: '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser',
          AUTOSKILL_BROWSER_PATH: '/usr/bin/google-chrome',
          AUTOSKILL_PW_SESSION: sess,
          GROCY_USER: 'admin',
          GROCY_PASS: 'admin',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000);
    }, 360_000);
    child.stdout.on('data', (c) => (out += c.toString()));
    child.stderr.on('data', (c) => (err += c.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      const wallS = Math.round((Date.now() - t0) / 100) / 10;
      fs.writeFileSync(path.join(dir, 'trace.jsonl'), out);
      if (err) fs.writeFileSync(path.join(dir, 'stderr.log'), err);
      process.stdout.write(`[grocy-dsh] Shard ${shard.key} done code=${code} timedOut=${timedOut} wall=${wallS}s\n`);
      resolve({ key: shard.key, caseId: shard.caseId, dataDir, repDir, code, timedOut, wallS });
    });
  });
}

async function gradeGrocyDir(label, dataDir, repDir) {
  const env = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dataDir,
    AUTOSKILL_PKG_DIR: SKILL_DIR,
    AUTOSKILL_BROWSER_CLI_BIN: '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser',
    AUTOSKILL_BROWSER_PATH: '/usr/bin/google-chrome',
    GROCY_USER: 'admin',
    GROCY_PASS: 'admin',
  };
  let cases = [];
  try {
    const { stdout } = await execFileAsync(BIN, ['case', 'list', 'grocy_stock'], { env, encoding: 'utf8', timeout: 15_000 });
    cases = JSON.parse(stdout).items || [];
  } catch {}
  const results = [];
  let passed = 0;
  let totalSteps = 0;
  for (const c of cases) {
    const rid = `audit_grocy_${Date.now().toString(36)}_${c.id}`.slice(0, 60);
    try {
      const { stdout } = await execFileAsync(BIN, ['replay', 'grocy_stock', c.id, rid], { env, encoding: 'utf8', timeout: 120_000 });
      const j = JSON.parse(stdout.trim().split('\n').pop());
      const ok = j.status === 'passed';
      if (ok) { passed += 1; totalSteps += Number(j.completed_steps || 0); }
      results.push({ case_id: c.id, status: j.status, steps: j.completed_steps || 0, reason: j.reason || '' });
    } catch (e) {
      const out = String(e.stdout || e.stderr || e.message).trim().split('\n').pop();
      results.push({ case_id: c.id, status: 'failed', steps: 0, reason: out.slice(0, 120) });
    }
  }
  const repFiles = fs.existsSync(repDir) ? fs.readdirSync(repDir) : [];
  const triad = repFiles.some((f) => f.includes('测试简报') || f.includes('测试报告')) && repFiles.some((f) => f.includes('测试用例')) && repFiles.some((f) => f.includes('Bug'));
  return { label, recorded: cases.length, passed, totalSteps, triad, results };
}

const tAll = Date.now();
const shardRuns = await Promise.all(shards.map(runShard));
const wallTotalS = Math.round((Date.now() - tAll) / 100) / 10;

// Grade sequentially in clean-room after all shards finish (no browser contention)
const graded = {};
let rec = 0, pass = 0, steps = 0, modulesCovered = 0;
for (const sr of shardRuns) {
  const g = await gradeGrocyDir(`dsh-1017-${sr.key}`, sr.dataDir, sr.repDir);
  graded[sr.key] = { ...g, wallS: sr.wallS, timedOut: sr.timedOut };
  rec += g.recorded;
  pass += g.passed;
  steps += g.totalSteps;
  if (g.passed > 0) modulesCovered += 1;
}

const summary = {
  label: 'grocy-dsh-1017-sharded',
  model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  wall_s: wallTotalS,
  cases_recorded: rec,
  cases_clean_passed: pass,
  case_pass_rate_pct: rec ? Math.round((pass / rec) * 1000) / 10 : 0,
  total_passing_steps: steps,
  modules_covered: modulesCovered,
  module_coverage_pct: Math.round((modulesCovered / 4) * 1000) / 10,
  shards: graded,
};
fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
