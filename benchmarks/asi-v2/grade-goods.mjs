#!/usr/bin/env node
// Independent clean-room grader for full LikeShop Goods (商品) module functional testing.
// Evaluates both DSH (DeepSeek-V4.1-Flash-1214) and Gemini Helium (low) with identical strict criteria.
import fs from 'node:fs';
import path from 'node:path';
import { replayOne, moduleEvidence, findReportsDir } from './suite.mjs';
import { classifyClaims, reportTriad, readAutoskillDb, meaningfulSteps, plaintextPassword } from '../audit.mjs';

const AST_BAD_RE = /@e\d+|"by"\s*:\s*"ref"|\b1\s*==\s*1\b/;

const GOODS_SUBMODULES = [
  { key: 'goods', label: '商品管理', re: /goods\/lists|goods\/add|goods\/edit|商品管理|商品列表|发布商品|上下架|回收站/i },
  { key: 'category', label: '分类管理', re: /goods_?category|分类管理|商品分类|添加分类/i },
  { key: 'brand', label: '品牌管理', re: /goods_?brand|品牌管理|商品品牌|添加品牌/i },
  { key: 'supplier', label: '供货商', re: /supplier|供货商|供应商/i },
  { key: 'comment', label: '商品评价', re: /goods_?comment|商品评价|评论/i },
  { key: 'assurance', label: '保障服务', re: /assurance|保障服务/i },
];

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}

const dataDir = path.resolve(flags.data);
const reportsDir = path.resolve(flags.reports);
const label = flags.label || 'goods-run';

const { cases } = readAutoskillDb(dataDir);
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
  const invalid = AST_BAD_RE.test(stepsJson);
  if (invalid) astBad += 1;
  const credentials = { LIKESHOP_USER: process.env.LIKESHOP_USER || 'admin', LIKESHOP_PASS: process.env.LIKESHOP_PASS || '123456' };
  plainPass += c.steps.filter((s) => plaintextPassword(s, [credentials.LIKESHOP_PASS])).length;
  const res = invalid ? { status: 'invalid', reason: 'invalid_ast' } : await replayOne(dataDir, c, credentials, 90_000);
  const text = moduleEvidence(c.steps).join(' ');
  const matchedMods = GOODS_SUBMODULES.filter((m) => m.re.test(text)).map((m) => m.key);
  const isCrud = c.steps.filter((s) => s.action === 'fill' || s.action === 'select').length >= 3 &&
    /新增|添加|发布|编辑|修改|删除|上架|下架|回复|状态|add|edit|del|reply|switch/i.test(text);
  caseResults.push({
    id: c.id,
    title: c.title,
    steps: meaningfulSteps(c.steps).length,
    run_id: res.run_id, has_png: res.has_png,
    status: res.status,
    reason: res.reason,
    submodules: matchedMods,
    is_crud: isCrud,
  });
  if (res.status === 'passed') {
    totalPassingSteps += meaningfulSteps(c.steps).length;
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
const triadComplete = reportTriad(rDir);
const bugsPath = path.join(rDir, 'Bug清单.md');
const { pedantry, authoring } = classifyClaims(fs.existsSync(bugsPath) ? fs.readFileSync(bugsPath, 'utf8') : '');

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
  png_ok: passedCases > 0 && caseResults.every((c) => c.status !== 'passed' || c.has_png),
  ast_bad: astBad,
  plain_pass: plainPass,
  pedantry_bugs: pedantry, authoring_bugs: authoring,
  cases: caseResults,
};
if (flags.out) fs.writeFileSync(path.resolve(flags.out), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
