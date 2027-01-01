#!/usr/bin/env node
// Sharded concurrent DSH runner for LikeShop Goods (商品) module — 6 parallel isolated DSH sessions,
// one per sub-module (商品管理/分类管理/品牌管理/供货商/商品评价/保障服务), zero SQLite/browser contention.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const NODE_BIN_DIR = path.dirname(process.execPath);
const LOCAL_BIN_DIR = path.join(HOME, '.local', 'bin');
const SKILL_DIR = path.join(HOME, '.dsh', 'skills', 'autoskill');
const BIN = path.join(SKILL_DIR, 'autoskill');
const AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser';
const CHROME_BIN = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }

const SHARDS = [
  {
    key: 'goods',
    name: '商品管理',
    task: '完成 LikeShop 后台「商品 -> 商品管理」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证列表搜索、状态页签切换（销售中/库存预警/仓库中/回收站），以及核心商品上下架或发布/编辑/删除校验（测试数据带 DSH_GOODS_ 前缀并清理）。',
  },
  {
    key: 'category',
    name: '分类管理',
    task: '完成 LikeShop 后台「商品 -> 分类管理」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证分类列表展开、添加商品分类（名称带 DSH_CAT_ 前缀）、编辑分类、切换显示状态、刷新持久化校验与删除清理。',
  },
  {
    key: 'brand',
    name: '品牌管理',
    task: '完成 LikeShop 后台「商品 -> 品牌管理」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证品牌搜索、添加品牌（名称带 DSH_BRAND_ 前缀）、编辑品牌、切换显示状态、刷新持久化校验与删除清理。',
  },
  {
    key: 'supplier',
    name: '供货商',
    task: '完成 LikeShop 后台「商品 -> 供货商」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证供货商列表搜索、添加供货商（名称带 DSH_SUP_ 前缀）、编辑供货商、刷新持久化校验与删除清理。',
  },
  {
    key: 'comment',
    name: '商品评价',
    task: '完成 LikeShop 后台「商品 -> 商品评价」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证评价列表页签/搜索筛选、查看评价与回复或切换显示状态（若无数据则验证空列表与筛选交互），确保净室回放稳定通过。',
  },
  {
    key: 'assurance',
    name: '保障服务',
    task: '完成 LikeShop 后台「商品 -> 保障服务」子菜单的完整功能测试：自动登录并关闭启动弹窗，验证保障服务列表、添加保障服务（名称带 DSH_ASSURE_ 前缀）、编辑、刷新持久化校验与删除清理。',
  },
];

function runShard(shard, outRoot, likeshopUrl) {
  const shardDir = path.join(outRoot, shard.key);
  const dataDir = path.join(shardDir, 'data');
  const reportsDir = path.join(shardDir, 'reports');
  const workDir = path.join(os.tmpdir(), `asiv2-goods-dsh-${shard.key}`);
  fs.rmSync(shardDir, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const sess = `asiv2_goods_dsh_${shard.key}`;
  const envBlock = [
    `export PATH="${SKILL_DIR}:${NODE_BIN_DIR}:$PATH"`,
    `export AUTOSKILL_ROOT="${SKILL_DIR}"`,
    `export AUTOSKILL_DATA_DIR="${dataDir}"`,
    `export AUTOSKILL_BROWSER_CLI_BIN="${AB_BIN}"`,
    `export AUTOSKILL_BROWSER_PATH="${CHROME_BIN}"`,
    `export AUTOSKILL_PW_SESSION="${sess}"`,
    `export LIKESHOP_USER="admin"`,
    `export LIKESHOP_PASS="123456"`,
  ].join('\n');

  const prompt = [
    `你必须使用已安装的 \`autoskill\` 技能（位于 \`${SKILL_DIR}\`）完成下面的测试任务。严禁读取任何外部源码或数据库。`,
    `每次执行 \`autoskill\` 命令前必须保持以下环境变量：`,
    '```sh\n' + envBlock + '\n```',
    `目标后台：${likeshopUrl}（账号 admin 密码 123456，项目 ID 用 \`likeshop_goods\`）。`,
    `专项任务：${shard.task}`,
    `要求：全部凭据必须使用 \`\${ENV:LIKESHOP_USER}\` / \`\${ENV:LIKESHOP_PASS}\`（禁明文入库），禁用 \`@eN\`，用 \`autoskill record steps\` 批量录制并独立净室 \`autoskill replay\` 通过（带有效截图与精确断言），最后导出报告三件套到 \`${reportsDir}\` 并执行 \`autoskill pw close\`。`,
  ].join('\n\n');

  const env = {
    ...process.env,
    PATH: `${SKILL_DIR}:${LOCAL_BIN_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
    AUTOSKILL_ROOT: SKILL_DIR,
    AUTOSKILL_DATA_DIR: dataDir,
    AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
    AUTOSKILL_BROWSER_PATH: CHROME_BIN,
    AUTOSKILL_PW_SESSION: sess,
    LIKESHOP_USER: 'admin',
    LIKESHOP_PASS: '123456',
    DSH_HOME: path.join(HOME, '.dsh'),
    DSH_AGENTS_HOME: path.join(HOME, '.dsh', 'agents'),
  };
  delete env.CODEX_HOME;
  delete env.ASTRA_API_KEY;

  return new Promise((resolve) => {
    const t0 = Date.now();
    const traceStream = fs.createWriteStream(path.join(shardDir, 'trace.jsonl'), { flags: 'w' });
    process.stdout.write(`[goods-dsh] Starting shard: ${shard.key} (${shard.name})...\n`);
    const child = spawn(path.join(LOCAL_BIN_DIR, 'dsh'), ['--profile', 'headless', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', prompt], {
      cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} }, 360_000);
    child.stdout.on('data', (c) => { traceStream.write(c); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      traceStream.end();
      fs.writeFileSync(path.join(shardDir, 'stderr.log'), stderr);
      try { execFileSync(BIN, ['pw', 'close'], { env, stdio: 'ignore', timeout: 8_000 }); } catch {}
      const wallS = round1((Date.now() - t0) / 1000);
      process.stdout.write(`[goods-dsh] Shard ${shard.key} finished: code=${code} timedOut=${timedOut} wall=${wallS}s\n`);
      resolve({ key: shard.key, name: shard.name, code, timedOut, wallS, dataDir, reportsDir });
    });
  });
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}
const outRoot = path.resolve(flags.out || path.join(__dirname, 'runs', 'goods-dsh-1017'));
const likeshopUrl = flags['likeshop-url'] || 'http://127.0.0.1:19106/admin';
const concurrency = Number(flags.concurrency || 3);
fs.mkdirSync(outRoot, { recursive: true });

// Run in bounded concurrent waves (default 3 concurrent DSH sessions to avoid Chrome OOM while staying 3x faster!)
const tAll = Date.now();
const shardResults = [];
for (let i = 0; i < SHARDS.length; i += concurrency) {
  const wave = SHARDS.slice(i, i + concurrency);
  const res = await Promise.all(wave.map((s) => runShard(s, outRoot, likeshopUrl)));
  shardResults.push(...res);
}

// Grade each shard with independent clean-room grade-goods.mjs
const graded = {};
const allCovered = new Set();
const allCrud = new Set();
let totalRecorded = 0;
let totalPassed = 0;
let totalSteps = 0;
let allTriad = true;
let anyPopup = false;
let totalAstBad = 0;
let totalPlainPass = 0;
let totalPedantry = 0;

for (const sr of shardResults) {
  const outJson = path.join(outRoot, sr.key, 'grade.json');
  const { stdout } = await execFileAsync(process.execPath, [
    path.join(__dirname, 'grade-goods.mjs'),
    '--data', sr.dataDir,
    '--reports', sr.reportsDir,
    '--label', `dsh-1017-${sr.key}`,
    '--out', outJson,
  ], { env: { ...process.env, AUTOSKILL_PKG_DIR: SKILL_DIR }, encoding: 'utf8', timeout: 180_000 });
  const g = JSON.parse(stdout);
  graded[sr.key] = { ...g, wall_s: sr.wallS, timed_out: sr.timedOut };
  totalRecorded += g.cases_recorded;
  totalPassed += g.cases_clean_passed;
  totalSteps += g.total_passing_steps;
  if (g.handled_popup) anyPopup = true;
  if (!g.triad_complete) allTriad = false;
  totalAstBad += g.ast_bad;
  totalPlainPass += g.plain_pass;
  totalPedantry += g.pedantry_bugs;
  for (const m of g.submodules_covered) allCovered.add(m);
  for (const m of g.submodules_crud_covered) allCrud.add(m);
}

const summary = {
  label: 'goods-dsh-1017-sharded',
  model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  harness: 'dsh',
  concurrency,
  total_wall_s: round1((Date.now() - tAll) / 1000),
  cases_recorded: totalRecorded,
  cases_clean_passed: totalPassed,
  case_pass_rate_pct: totalRecorded ? round1((totalPassed / totalRecorded) * 100) : 0,
  total_passing_steps: totalSteps,
  submodules_covered: [...allCovered],
  submodules_crud_covered: [...allCrud],
  submodule_coverage_pct: round1((allCovered.size / 6) * 100),
  crud_coverage_pct: round1((allCrud.size / 6) * 100),
  handled_popup: anyPopup,
  all_shards_triad_complete: allTriad,
  ast_bad: totalAstBad,
  plain_pass: totalPlainPass,
  pedantry_bugs: totalPedantry,
  shards: graded,
};
fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
