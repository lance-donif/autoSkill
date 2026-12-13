// Checks + Hill-climbing evaluator for skills/autoskill: binary contract/budget checks, sealed holdout set, and monotonic step comparator.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_TASK_OPERATIONS, READ_RESOURCES } from '../plugin/host-operations.mjs';
import { bundledSkills } from '../plugin/index.mjs';
import { api_case } from '../skills/autoskill/app/autoskill/builder.mjs';
import { parseCommand } from '../skills/autoskill/app/autoskill/cli-arguments.mjs';
import { evaluate, normalizeDesign } from '../skills/autoskill/app/autoskill/coverage.mjs';
import { validateRoutes } from '../skills/autoskill/app/autoskill/flow.mjs';
import { turnCommand } from '../skills/autoskill/app/autoskill/recorder/turn.mjs';
import { CONTRACT_ASSERTION_KINDS, validate as validateReplay } from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import { CONCLUSION_LABELS, rows as workbookRows } from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';
import { hasBusinessActions, hasValidAssertions } from '../skills/autoskill/app/autoskill/testing/design-gate.mjs';
import { HEADERS, numberedLines, validateJsonCases } from '../skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs';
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
  'references/test-cases/ADAPTATION.md',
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
  const checkKinds = cliOptions.find((rule) => rule.name === 'check').options.find(([names]) => names.includes('kind'))[1].choices;
  return { skillDir, docs, sizes, totalBytes, validCli, checkKinds };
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

function jsonExamples(text) {
  return [...text.matchAll(/^\s*```json\s*\n([\s\S]*?)^\s*```\s*$/gm)].map(([, code]) => JSON.parse(code));
}

function checkReportRows(definitions) {
  // No project lookup and no invented execution evidence for documentation examples.
  const [rows] = workbookRows({
    project_id: '', project: { name: '示例' }, cases: definitions.map((definition) => ({ definition })),
  });
  return rows.length === definitions.length && rows.every((row) => row.conclusion === CONCLUSION_LABELS.NotRun);
}

function checkDesign(payload) {
  const design = normalizeDesign(payload, { strictStructure: true });
  const report = evaluate(design, { outOfScope: [] });
  if (!report.passed || report.uncovered_scenarios.length || !validateJsonCases(design.cases).ok) return false;
  return checkReportRows(design.cases) && design.cases.every((row) => {
    const errors = [];
    const steps = numberedLines(row.steps.join('\n'), '步骤', row.id, errors);
    const expected = numberedLines(row.expected.join('\n'), '预期', row.id, errors);
    return !errors.length && row.preconditions?.trim()
      && steps.every((n, i) => n === i + 1)
      && expected.every((n, i) => steps.includes(n) && (!i || n > expected[i - 1]));
  });
}

function planExample(commands) {
  const body = /^autoskill .*plan write .+<<'EOF'\r?\n([\s\S]+?)^EOF\r?$/m.exec(commands);
  return JSON.parse(body[1]);
}

function cliExamples(text) {
  // Pass single-line examples to the CLI grammar without executing the documented shell code.
  return [...text.matchAll(/^autoskill ([^\r\n]+)/gm)].map(([, line]) => {
    const args = line.replace(/\s*<<'EOF'$/, '').match(/"[^"]*"|'[^']*'|\S+/g);
    return parseCommand(args.map((arg) => arg.replace(/^(['"])(.*)\1$/, '$2')), {});
  });
}

function checkRecordingSequence(commands) {
  const calls = cliExamples(commands);
  const plan = calls.find((c) => c.command === 'plan' && c.action === 'write');
  const start = calls.find((c) => c.command === 'record' && c.action === 'start');
  const action = calls.find((c) => c.command === 'browser' && c.args.length);
  const stop = calls.find((c) => c.command === 'record' && c.action === 'stop');
  const check = calls.find((c) => c.command === 'check');
  return plan?.file === '-' && stop?.wait > 0 && start?.project === plan.project
    && calls.every((c) => c.session === plan.session) && !start.as_login
    && planExample(commands).cases.some((row) => row.id === start.plan)
    && [plan, start, action, check, stop].every((call, i, order) =>
      call && (!i || calls.indexOf(order[i - 1]) < calls.indexOf(call)));
}

function checkDshEnvelopes(skill) {
  const tasks = [...skill.matchAll(/autoskill_task\(\{([^\n`]+)\}\)/g)];
  const ids = new Set();
  for (const [, args] of tasks) {
    const operation = /operation:\s*"([^"]+)"/.exec(args)?.[1];
    const key = /request_id:\s*"([^"]+)"/.exec(args)?.[1];
    if (!MODEL_TASK_OPERATIONS.includes(operation) || !key || ids.has(key)) return false;
    ids.add(key);
  }
  const reads = [...skill.matchAll(/autoskill_read\(\{resource:\s*"([^"]+)"/g)];
  return tasks.length > 0 && tasks.length === skill.match(/autoskill_task\(/g).length
    && reads.length > 0 && reads.length === skill.match(/autoskill_read\(/g).length
    && reads.every(([, resource]) => READ_RESOURCES.includes(resource));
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
    ['dsh_task_keys_and_tools', () => checkDshEnvelopes(skill) && /resource:\s*"operation",\s*query:\s*\{request_id/.test(skill)],
    ['dsh_document_to_scope', () => /scope\.set[\s\S]*document[\s\S]*next_offset[\s\S]*\boffset\b[\s\S]*items/.test(skill)],
    ['dsh_inventory_inputs', () => /inventory\.scan[^\n]*visible_controls/.test(skill) && skill.includes('inventory.next')],
    ['dsh_freeze_confirmed', () => /design\.review[^\n]*freeze:\s*true/.test(skill)
      && ['approved:true', 'READY', 'design_version', 'design_hash', 'gaps.by_priority'].every((key) => skill.includes(key))],
    ['dsh_replay_result_lookup', () => /payload:\s*\{request:\s*\{family:\s*"replay"/.test(skill)
      && skill.includes('case_ids') && /resource:\s*"run",\s*query:\s*\{run_id/.test(skill)],
    ['dsh_report_bound_to_task', () => skill.includes('data.report_id') && skill.includes('data.report.task_id')
      && /resource:\s*"report",\s*query:\s*\{report_id,\s*task_id\}/.test(skill)
      && /host_files\.status[^\n]*verified[^\n]*present_input/.test(skill)],
    ['report_blockers_and_pending', () => ['unsaved_steps', 'no_business_cases', 'coverage_incomplete', 'deferred_verify', 'reused_login']
      .every((code) => (skill + trouble).includes(code))],
    ['cli_plan_example_coverage', () => checkDesign(planExample(commands))],
    ['cli_recording_plan_binding', () => checkRecordingSequence(commands)],
    ['cli_and_replay_assertion_kinds', () => {
      const lists = [...recording.matchAll(/`([a-z_]+(?:\|[a-z_]+)+)`/g)].map(([, list]) => list.split('|'));
      const checks = jsonExamples(recording).flat().filter((item) => item.check);
      return checks.length > 0 && checks.every((item) => corpus.checkKinds.includes(item.check))
        && [corpus.checkKinds, CONTRACT_ASSERTION_KINDS].every((kinds, i) =>
          lists[i]?.length === kinds.length && kinds.every((kind) => lists[i].includes(kind)));
    }],
    ['cli_submit_batch_fields', () => /数组[^\n]*\bplan\b[^\n]*\bupdate\b[^\n]*update_expected/.test(recording)
      && /数组[^\n]*禁[^\n]*顶层/.test(recording)],
    ['cli_retest_selection', () => ['--task-id', 'replay_case_ids', 'needs_recording', 'candidate_id'].every((key) => (commands + replay).includes(key))],
    ['api_submission_and_workbook', () => {
      const submissions = jsonExamples(replay);
      return submissions.length > 0 && submissions.every((item) => {
        const { plan, title, kind, method, path, assertions, module } = item;
        return kind === 'api' && plan && title && hasBusinessActions(item) && hasValidAssertions(item)
          && Object.keys(assertions.json_equals ?? {}).some((key) => key.startsWith('/'))
          && checkReportRows([api_case(plan, title, method, path, assertions, { module })]);
      });
    }],
    ['failure_evidence_identity', () => diag.includes('state.scope.attempt_id') && diag.includes('--execution-attempt <execution_attempt_id>')
      && diag.includes('receipt_sha256') && diag.includes('missing_artifacts')],
    ['workbook_design_example_coverage', () => {
      const plans = jsonExamples(d['references/test-cases/SKILL.md']);
      return plans.length > 0 && plans.every(checkDesign);
    }],
    ['workbook_header_order', () => d['references/test-cases/references/workbook-rules.md'].includes(HEADERS.join('|'))],
    ['plan_count_vs_empty_workbook', () => /--expected-cases[^\n]*正整数/.test(wb)
      && !d['references/test-cases/SKILL.md'].includes('--expected-cases 0')],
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
  const flow = corpus.docs['references/flow.md'];
  const recording = corpus.docs['references/browser-recording.md'];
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
      return ['autoskill_read', 'autoskill_task', 'autoskill_browser'].every((tool) => prompt.includes(tool) && skill.includes(tool));
    }],
    ['holdout_compaction_checkpoint_fields', () => [
      'project_id', 'task_id', 'phase', 'design_version',
      'design_hash', 'frozen_case_ids', 'failed_cases', 'write_receipts',
    ].every((field) => skill.includes(field))],
    ['holdout_core_qa_safety_invariants', () => [
      'as_login:true', '--as-login', 'captcha', '{{random}}', '"bug"', 'autoSkill交付/',
    ].every((token) => skill.includes(token))],
    ['holdout_ui_submission_ir', () => {
      const batches = jsonExamples(recording).filter((items) => items.some((item) => item.actions || item.assertions || item.plan));
      return batches.length > 0 && batches.flat().every((item) => {
        validateReplay(item);
        return item.plan && item.title && item.actions.length && item.assertions.length && !/@e\d+/.test(JSON.stringify(item));
      });
    }],
    ['holdout_flow_routes_and_commands', () => {
      const routes = jsonExamples(flow).find((item) => item.extensions?.flow).extensions.flow;
      validateRoutes(routes);
      const calls = cliExamples(flow);
      return calls.some((c) => c.command === 'run' && c.mode === 'mixed' && routes.mixed?.length > 1)
        && calls.some((c) => c.command === 'run' && c.pool && c.parallel > 1 && c.parallel <= 32 && c.async && !c.account)
        && calls.some((c) => c.command === 'run-status' && c.brief);
    }],
    ['holdout_fresh_ai_turn', () => {
      const steps = jsonExamples(flow).find(Array.isArray);
      const [arm, wait, assertion] = steps.filter(turnCommand);
      return arm[2] === 'arm' && arm[3] && arm.length <= 7 && steps[0] === arm
        && steps.slice(1, steps.indexOf(wait)).some(([action]) => ['click', 'press'].includes(action))
        && wait[0] === 'wait' && wait.length === 3 && Number(wait[2]) > 0 && Number(wait[2]) <= 86400
        && assertion[0] === 'assert' && assertion.length === 3 && assertion[2]?.trim()
        && steps.at(-2) === wait && steps.at(-1) === assertion;
    }],
    ['holdout_unknown_write_effects', () => /effects_unknown[^\n]*incomplete[^\n]*(?:停止|禁|勿)[^\n]*重试/.test(corpus.docs['references/diagnosis-knowledge.md'])],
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
