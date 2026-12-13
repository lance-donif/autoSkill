// Checks + Hill-climbing evaluator for skills/autoskill: binary contract/budget checks, sealed holdout set, and monotonic step comparator.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledSkills } from '../plugin/index.mjs';
import { blindPrompt } from './dsh-harness.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const SKILL_FILES = Object.freeze([
  'SKILL.md',
  'references/commands.md',
  'references/browser-recording.md',
  'references/flow.md',
  'references/replay-and-assets.md',
  'references/diagnosis-knowledge.md',
  'references/state-contract.md',
  'references/troubleshooting.md',
  'references/test-cases/SKILL.md',
  'references/test-cases/references/workbook-rules.md',
]);

const SUBCOMMAND_PARENTS = new Set([
  'project', 'knowledge', 'secret', 'plan', 'case', 'qa',
  'record', 'export', 'schedule', 'data', 'delete', 'sync',
]);

const BANNED_LEGACY_COMMANDS = [
  'project env', 'project account', 'schedule add', 'schedule remove',
  'data migrate', 'workflow status', 'workflow next',
];

function loadSkillCorpus(root) {
  const skillDir = join(root, 'skills/autoskill');
  const docs = {};
  const sizes = {};
  let totalBytes = 0;
  for (const rel of SKILL_FILES) {
    const content = readFileSync(join(skillDir, rel), 'utf8');
    const size = Buffer.byteLength(content, 'utf8');
    docs[rel] = content;
    sizes[rel] = size;
    totalBytes += size;
  }
  const cliOptions = JSON.parse(readFileSync(join(skillDir, 'app/autoskill/cli-options.json'), 'utf8'));
  const validCli = new Set(cliOptions.map((item) => item.name).filter(Boolean));
  return { skillDir, docs, sizes, totalBytes, validCli };
}

function findLongLines(text, maxChars, { skipCodeBlocks = false } = {}) {
  const bad = [];
  let inCode = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (skipCodeBlocks && line.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    const len = [...line].length;
    if (!inCode && len > maxChars) bad.push(`${i + 1}(${len})`);
  }
  return bad;
}

function checkProgressiveLinks(corpus) {
  const required = [
    'references/commands.md',
    'references/browser-recording.md',
    'references/flow.md',
    'references/replay-and-assets.md',
    'references/diagnosis-knowledge.md',
    'references/state-contract.md',
    'references/troubleshooting.md',
    'references/test-cases/SKILL.md',
  ];
  for (const link of required) {
    if (!corpus.docs['SKILL.md'].includes(`(${link})`)) return false;
  }
  for (const rel of SKILL_FILES) {
    const base = dirname(join(corpus.skillDir, rel));
    for (const match of corpus.docs[rel].matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
      if (/^(?:https?:|mailto:)/i.test(match[1])) continue;
      if (!existsSync(resolve(base, match[1]))) return false;
    }
  }
  return true;
}

function checkZeroPhantomCli(corpus) {
  const allText = SKILL_FILES.map((rel) => corpus.docs[rel]).join('\n');
  if (BANNED_LEGACY_COMMANDS.some((cmd) => allText.includes(cmd))) return false;
  for (const match of allText.matchAll(/\bautoskill[ \t]+([a-z][a-z-]+)(?:[ \t]+([a-z][a-z-]+))?/g)) {
    const top = match[1];
    const sub = match[2];
    if (!corpus.validCli.has(top)) return false;
    if (sub && SUBCOMMAND_PARENTS.has(top) && !corpus.validCli.has(`${top} ${sub}`)) return false;
  }
  return true;
}

function buildOptimizationChecks(corpus) {
  const d = corpus.docs;
  const skill = d['SKILL.md'];
  const commands = d['references/commands.md'];
  const recording = d['references/browser-recording.md'];
  const flow = d['references/flow.md'];
  const replay = d['references/replay-and-assets.md'];
  const diag = d['references/diagnosis-knowledge.md'];
  const state = d['references/state-contract.md'];
  const trouble = d['references/troubleshooting.md'];
  const wb = `${d['references/test-cases/SKILL.md']}\n${d['references/test-cases/references/workbook-rules.md']}`;

  return [
    ['dsh_run_start_replay', () => /run\.start[\s\S]*family\s*:\s*"replay"/.test(skill) && /headed\s*:\s*true/.test(skill)],
    ['dsh_autoskill_read_contract', () => skill.includes('autoskill_read') && skill.includes('operation') && skill.includes('present')],
    ['dsh_case_submit_binding', () => /item\s*:/.test(skill) && skill.includes('published_ids') && !skill.includes('payload:{idempotency_key:')],
    ['progressive_disclosure_links', () => checkProgressiveLinks(corpus)],
    ['skill_md_budget_and_line_cap', () => corpus.sizes['SKILL.md'] <= 8200 && findLongLines(skill, 210).length === 0],
    ['cli_failure_context_flags', () => [commands, diag].every((t) => t.includes('--run') && t.includes('--execution-attempt') && t.includes('--case'))],
    ['cli_case_submit_update_guard', () => commands.includes('--update-expected') && recording.includes('--update-expected')],
    ['sandbox_bridge_anchor', () => /^##\s+在受限沙箱里/m.test(commands) && commands.includes('AUTOSKILL_BRIDGE')],
    ['zero_phantom_cli_subcommands', () => checkZeroPhantomCli(corpus)],
    ['replay_7stage_and_10_assertions', () => [
      'appears', 'disappears', 'changed', 'transition', 'persisted',
      'count', 'delta', 'response', 'task_completed', 'reply_completed',
      'target_ambiguous', 'target_occluded',
    ].every((token) => recording.includes(token))],
    ['kernel_error_codes_troubleshooting', () => [
      'DESIGN_NOT_FROZEN', 'MISSING_DESIGN_BINDING', 'DESIGN_GATE_FAILED',
      'COMPLETION_GATE_BLOCKED', 'EXECUTED_CASES_MISSING_ASSERTIONS',
      'target_ambiguous', 'target_occluded',
    ].every((code) => trouble.includes(code))],
    ['nine_state_lifecycle_and_null_evidence', () => [
      'INITIALIZED', 'DISCOVERING', 'DESIGNING', 'REVIEWING', 'READY',
      'EXECUTING', 'VERIFYING', 'AUDITING', 'COMPLETED', 'null',
    ].every((token) => state.includes(token))],
    ['stability_and_regression_layers', () => [
      'Draft', 'Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked',
      'prerequisite', 'last_failed', 'last_blocked', 'directly_impacted', 'dependency_impacted', 'reusable',
    ].every((token) => replay.includes(token))],
    ['flow_debloated_and_complete', () => corpus.sizes['references/flow.md'] <= 2800
      && !flow.includes('wait_ai_idle')
      && [
        'extensions', 'depends_on', 'extract', 'AUTOSKILL_MAX_PARALLEL', 'arm',
        '300', '86400', '2000', 'reply_contains', 'reply_equals', 'reply_json',
        'AUTOSKILL_JEV_URL', 'AUTOSKILL_JEV_API_KEY',
      ].every((token) => flow.includes(token))],
    ['workbook_14col_and_3_companion_sheets', () => ['覆盖率矩阵', '未覆盖缺口', '执行证据'].every((sheet) => wb.includes(sheet))],
    ['reference_line_cap_and_package_budget', () => {
      const refLong = SKILL_FILES.slice(1).some((rel) => findLongLines(d[rel], 230, { skipCodeBlocks: true }).length > 0);
      return !refLong && corpus.totalBytes <= 24_500;
    }],
  ];
}

function buildHoldoutChecks(root, corpus) {
  const skill = corpus.docs['SKILL.md'];
  const skillDir = join(root, 'skills/autoskill');
  return [
    ['holdout_bundled_skills_load', async () => {
      const loaded = await bundledSkills(skillDir);
      return loaded.length >= 2
        && loaded[0].name === 'autoskill'
        && loaded[1].name === 'test-cases'
        && loaded[1].invocation?.userInvocable === false;
    }],
    ['holdout_dsh_blind_prompt', () => {
      const prompt = blindPrompt();
      return ['autoskill_read', 'autoskill_task', 'autoskill_browser'].every((tool) => prompt.includes(tool));
    }],
    ['holdout_compaction_checkpoint_fields', () => [
      'project_id', 'task_id', 'phase', 'design_version',
      'design_hash', 'frozen_case_ids', 'failed_cases', 'write_receipts',
    ].every((field) => skill.includes(field))],
    ['holdout_core_qa_safety_invariants', () => [
      'as_login:true', '--as-login', 'captcha', '{{random}}', '"bug"', 'autoSkill交付/',
    ].every((token) => skill.includes(token))],
  ];
}

async function runCheckGroup(specs) {
  const results = [];
  let passed = 0;
  for (const [id, fn] of specs) {
    let ok = false;
    try {
      ok = Boolean(await fn());
    } catch {
      ok = false;
    }
    if (ok) passed += 1;
    results.push({ id, ok });
  }
  return { passed, total: specs.length, results };
}

export async function evaluateSkillChecks({ root = ROOT } = {}) {
  const corpus = loadSkillCorpus(resolve(root));
  const optimization = await runCheckGroup(buildOptimizationChecks(corpus));
  const holdout = await runCheckGroup(buildHoldoutChecks(resolve(root), corpus));
  return {
    ok: optimization.passed === optimization.total && holdout.passed === holdout.total,
    optimization,
    holdout,
    skill_md_bytes: corpus.sizes['SKILL.md'],
    total_bytes: corpus.totalBytes,
    sizes: corpus.sizes,
  };
}

/** Hill-climbing acceptance gate: keep candidate iff zero check regressions, all holdouts pass, and score improves (or ties with smaller byte footprint). */
export function compareHillClimb(baseline, candidate) {
  const priorPassed = new Set([
    ...(baseline?.optimization?.results ?? []).filter((r) => r.ok).map((r) => `opt:${r.id}`),
    ...(baseline?.holdout?.results ?? []).filter((r) => r.ok).map((r) => `hold:${r.id}`),
  ]);
  const currentMap = new Map([
    ...(candidate?.optimization?.results ?? []).map((r) => [`opt:${r.id}`, Boolean(r.ok)]),
    ...(candidate?.holdout?.results ?? []).map((r) => [`hold:${r.id}`, Boolean(r.ok)]),
  ]);
  const regressions = [];
  for (const key of priorPassed) {
    if (!currentMap.get(key)) regressions.push(key);
  }
  const holdoutOk = candidate.holdout.passed === candidate.holdout.total;
  const optDelta = candidate.optimization.passed - baseline.optimization.passed;
  const bytesDelta = candidate.total_bytes - baseline.total_bytes;
  const improved = optDelta > 0 || (optDelta === 0 && bytesDelta < 0);
  const accepted = regressions.length === 0 && holdoutOk && improved;
  return { accepted, regressions, holdout_ok: holdoutOk, opt_delta: optDelta, bytes_delta: bytesDelta };
}

function readArgOption(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

function formatHumanReport(report, climb) {
  const lines = [];
  for (const item of report.optimization.results) {
    lines.push(`[${item.ok ? 'PASS' : 'FAIL'}] opt:${item.id}`);
  }
  for (const item of report.holdout.results) {
    lines.push(`[${item.ok ? 'PASS' : 'FAIL'}] holdout:${item.id}`);
  }
  lines.push(
    `Skill Checks: opt=${report.optimization.passed}/${report.optimization.total}, `
    + `holdout=${report.holdout.passed}/${report.holdout.total}, `
    + `SKILL.md=${report.skill_md_bytes}B, total=${report.total_bytes}B`,
  );
  if (climb) {
    lines.push(
      `Hill-climb verdict: ${climb.accepted ? 'ACCEPT' : 'REJECT'} `
      + `(opt_delta=${climb.opt_delta}, bytes_delta=${climb.bytes_delta}, regressions=${climb.regressions.length})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function main(argv = process.argv.slice(2)) {
  const report = await evaluateSkillChecks();
  const saveFile = readArgOption(argv, '--save-baseline');
  if (saveFile) writeFileSync(resolve(saveFile), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const compareFile = readArgOption(argv, '--compare');
  const climb = compareFile
    ? compareHillClimb(JSON.parse(readFileSync(resolve(compareFile), 'utf8')), report)
    : null;
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(climb ? { ...report, hill_climb: climb } : report)}\n`);
  } else {
    process.stdout.write(formatHumanReport(report, climb));
  }
  if (climb) return climb.accepted ? 0 : 1;
  return report.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
