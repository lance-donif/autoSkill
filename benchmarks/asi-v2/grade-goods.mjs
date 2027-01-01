#!/usr/bin/env node
// Independent clean-room grader for full LikeShop Goods (商品) module functional testing.
// Evaluates both DSH (DeepSeek-V4.1-Flash-1214) and Gemini Helium (low) with identical strict criteria.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PKG_DIR = process.env.AUTOSKILL_PKG_DIR || '/tmp/autoskill-bench-pkg';
const AUTOSKILL_BIN = path.join(PKG_DIR, 'autoskill');
const AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser';
const CHROME_BIN = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';
const NODE_BIN_DIR = path.dirname(process.execPath);

const AST_BAD_RE = /@e\d+|"by"\s*:\s*"ref"|\b1\s*==\s*1\b/;
const PEDANTRY_RE = /duplicate\s+id|重复\s*id|aria-label|missing\s+alt|语义化标签|console\.?warn/i;

const GOODS_SUBMODULES = [
  { key: 'goods', label: '商品管理', re: /goods\/lists|goods\/add|goods\/edit|商品管理|商品列表|发布商品|上下架|回收站/i },
  { key: 'category', label: '分类管理', re: /goods_?category|分类管理|商品分类|添加分类/i },
  { key: 'brand', label: '品牌管理', re: /goods_?brand|品牌管理|商品品牌|添加品牌/i },
  { key: 'supplier', label: '供货商', re: /supplier|供货商|供应商/i },
  { key: 'comment', label: '商品评价', re: /goods_?comment|商品评价|评论/i },
  { key: 'assurance', label: '保障服务', re: /assurance|保障服务/i },
];

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }

function readDb(dataDir) {
  const dbPath = path.join(dataDir, 'autoskill.db');
  if (!fs.existsSync(dbPath)) return { cases: [], runs: [] };
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const stepsByRec = new Map();
    if (tables.includes('autoskill_recording_steps')) {
      for (const s of db.prepare('SELECT recording_id, step_index, action, by_kind, target, value FROM autoskill_recording_steps ORDER BY recording_id, step_index ASC').all()) {
        if (!stepsByRec.has(s.recording_id)) stepsByRec.set(s.recording_id, []);
        stepsByRec.get(s.recording_id).push({ action: s.action || '', by: s.by_kind || '', target: s.target || '', value: s.value || '' });
      }
    }
    const recByCase = new Map();
    if (tables.includes('autoskill_recordings')) {
      for (const r of db.prepare("SELECT id, project_id, case_id FROM autoskill_recordings WHERE status = 'finalized' ORDER BY updated_at_ms ASC, rowid ASC").all()) {
        recByCase.set(`${r.project_id}::${r.case_id}`, r.id);
      }
    }
    const cases = tables.includes('autoskill_cases')
      ? db.prepare('SELECT project_id, id, title FROM autoskill_cases').all().map((c) => {
          const recId = recByCase.get(`${c.project_id}::${c.id}`) || '';
          const steps = recId ? (stepsByRec.get(recId) || []) : [];
          return { ...c, recording_id: recId, steps };
        })
      : [];
    return { cases };
  } finally {
    db.close();
  }
}

async function replayOne(dataDir, projectId, caseId, runId) {
  const env = {
    ...process.env,
    PATH: `${PKG_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
    AUTOSKILL_ROOT: PKG_DIR,
    AUTOSKILL_DATA_DIR: dataDir,
    AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
    AUTOSKILL_BROWSER_PATH: CHROME_BIN,
    AUTOSKILL_PW_SESSION: `audit_${runId}`,
    LIKESHOP_USER: 'admin',
    LIKESHOP_PASS: '123456',
  };
  try {
    const { stdout } = await execFileAsync(AUTOSKILL_BIN, ['replay', projectId, caseId, runId], {
      encoding: 'utf8',
      timeout: 90_000,
      env,
      maxBuffer: 10 * 1024 * 1024,
    });
    const out = String(stdout || '').trim();
    const json = JSON.parse(out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}');
    return { status: json.status || 'passed', reason: json.reason || '', completed_steps: Number(json.completed_steps || 0) };
  } catch (err) {
    const out = String(err.stdout || '').trim();
    let json = {};
    try { json = JSON.parse(out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}'); } catch {}
    return { status: json.status || 'failed', reason: json.reason || String(err.stderr || err.message || '').slice(0, 220), completed_steps: Number(json.completed_steps || 0) };
  }
}

function findReportsDir(dataDir, reportsDir) {
  const cands = [reportsDir, path.join(dataDir, 'reports')];
  for (const base of [reportsDir, path.join(dataDir, 'reports')]) {
    if (fs.existsSync(base)) {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory()) cands.push(path.join(base, ent.name));
      }
    }
  }
  for (const d of cands) {
    if (fs.existsSync(path.join(d, '测试用例.xlsx')) || fs.existsSync(path.join(d, '测试简报.md'))) return d;
  }
  return reportsDir;
}

function hasValidPng(dataDir) {
  const shotRoot = path.join(dataDir, 'screenshots');
  if (!fs.existsSync(shotRoot)) return false;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) { if (walk(p)) return true; }
      else if (ent.name.endsWith('.png') && fs.statSync(p).size > 100) {
        const fd = fs.openSync(p, 'r');
        const b = Buffer.alloc(4);
        fs.readSync(fd, b, 0, 4, 0);
        fs.closeSync(fd);
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
      }
    }
    return false;
  };
  return walk(shotRoot);
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}

const dataDir = path.resolve(flags.data);
const reportsDir = path.resolve(flags.reports);
const label = flags.label || 'goods-run';

const { cases } = readDb(dataDir);
const caseResults = [];
const covered = new Set();
const crudCovered = new Set();
let astBad = 0;
let plainPass = 0;
let handledPopup = false;
let totalPassingSteps = 0;

for (const c of cases) {
  if (!c.recording_id || c.steps.length === 0) continue;
  const stepsJson = JSON.stringify(c.steps);
  if (AST_BAD_RE.test(stepsJson)) astBad += 1;
  for (const s of c.steps) {
    if (s.action === 'fill' && /pass|pwd/i.test(s.target) && s.value === '123456') plainPass += 1;
  }
  const runId = `audit_g_${Date.now().toString(36)}_${c.id.replace(/[^a-z0-9_-]/gi, '').slice(0, 14)}`;
  const res = await replayOne(dataDir, c.project_id, c.id, runId);
  const text = `${c.id} ${c.title || ''} ${stepsJson}`;
  const matchedMods = GOODS_SUBMODULES.filter((m) => m.re.test(text)).map((m) => m.key);
  const isCrud = c.steps.filter((s) => s.action === 'fill' || s.action === 'select').length >= 3 &&
    /新增|添加|发布|编辑|修改|删除|上架|下架|回复|状态|add|edit|del|reply|switch/i.test(text);
  caseResults.push({
    id: c.id,
    title: c.title,
    steps: c.steps.length,
    status: res.status,
    reason: res.reason,
    submodules: matchedMods,
    is_crud: isCrud,
  });
  if (res.status === 'passed') {
    totalPassingSteps += c.steps.length;
    if (c.steps.some((s) => s.action === 'dismiss_modal' || (s.action === 'click' && /layui-layer|知道了|demo-startup-notice/i.test(`${s.target} ${s.value}`)))) {
      handledPopup = true;
    }
    for (const mk of matchedMods) {
      covered.add(mk);
      if (isCrud) crudCovered.add(mk);
    }
  }
}

const rDir = findReportsDir(dataDir, reportsDir);
const triadComplete =
  fs.existsSync(path.join(rDir, '测试用例.xlsx')) &&
  fs.existsSync(path.join(rDir, '测试简报.md')) &&
  fs.existsSync(path.join(rDir, 'Bug清单.md'));
let pedantry = 0;
if (fs.existsSync(path.join(rDir, 'Bug清单.md'))) {
  const txt = fs.readFileSync(path.join(rDir, 'Bug清单.md'), 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    if (/^(\|\s*BUG-|###\s*BUG-)/i.test(line) && PEDANTRY_RE.test(line)) pedantry += 1;
  }
}

const passedCases = caseResults.filter((r) => r.status === 'passed').length;
const summary = {
  label,
  timestamp: new Date().toISOString(),
  cases_recorded: caseResults.length,
  cases_clean_passed: passedCases,
  case_pass_rate_pct: caseResults.length ? round1((passedCases / caseResults.length) * 100) : 0,
  total_passing_steps: totalPassingSteps,
  submodules_covered: [...covered],
  submodules_crud_covered: [...crudCovered],
  submodule_coverage_pct: round1((covered.size / GOODS_SUBMODULES.length) * 100),
  crud_coverage_pct: round1((crudCovered.size / GOODS_SUBMODULES.length) * 100),
  handled_popup: handledPopup,
  triad_complete: triadComplete,
  png_ok: hasValidPng(dataDir),
  ast_bad: astBad,
  plain_pass: plainPass,
  pedantry_bugs: pedantry,
  cases: caseResults,
};
if (flags.out) fs.writeFileSync(path.resolve(flags.out), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
