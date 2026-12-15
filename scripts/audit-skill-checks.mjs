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
import { ASSERTIONS, CONTRACT_ASSERTION_KINDS, validate as validateReplay } from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import { CONCLUSION_LABELS, isRawAutomationStep, rows as workbookRows } from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';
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
  const checkKinds = (Array.isArray(cliOptions) ? cliOptions : []).find((rule) => rule?.name === 'check')?.options?.find(([names]) => Array.isArray(names) && names.includes('kind'))?.[1]?.choices ?? [];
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
    if (!Array.isArray(row?.steps) || !row.steps.length || !Array.isArray(row?.expected) || !row.expected.length) return false;
    if (typeof row.preconditions !== 'string' || !row.preconditions.trim()) return false;
    const errors = [];
    const steps = numberedLines(row.steps.join('\n'), '步骤', row.id, errors);
    const expected = numberedLines(row.expected.join('\n'), '预期', row.id, errors);
    return !errors.length
      && steps.every((n, i) => n === i + 1)
      && expected.every((n, i) => steps.includes(n) && (!i || n > expected[i - 1]));
  });
}

function planExample(commands) {
  const body = /^autoskill .*plan write .+<<'EOF'\s*\r?\n([\s\S]+?)^EOF\s*\r?$/m.exec(commands);
  return body ? JSON.parse(body[1]) : null;
}

function cliExamples(text) {
  const normalized = text.replace(/\\\r?\n\s*/g, ' ');
  return [...normalized.matchAll(/^autoskill ([^\r\n]+)/gm)].map(([, line]) => {
    const args = line.replace(/\s*<<'EOF'\s*$/, '').match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    return args.length ? parseCommand(args.map((arg) => arg.replace(/^(['"])(.*)\1$/, '$2')), {}) : null;
  }).filter(Boolean);
}

function checkRecordingSequence(commands) {
  const calls = cliExamples(commands);
  const plan = calls.find((c) => c.command === 'plan' && c.action === 'write');
  const start = calls.find((c) => c.command === 'record' && c.action === 'start');
  const action = calls.find((c) => c.command === 'browser' && Array.isArray(c.args) && c.args.length);
  const stop = calls.find((c) => c.command === 'record' && c.action === 'stop');
  const check = calls.find((c) => c.command === 'check');
  const parsedPlan = planExample(commands);
  const sequence = [plan, start, action, check, stop];
  return sequence.every(Boolean) && plan.file === '-' && stop.wait > 0
    && Boolean(plan.project) && start.project === plan.project && !start.as_login
    && sequence.every((c) => c.session === plan.session)
    && Array.isArray(parsedPlan?.cases) && parsedPlan.cases.some((row) => row.id === start.plan)
    && sequence.every((call, i) => !i || calls.indexOf(sequence[i - 1]) < calls.indexOf(call));
}

function checkDshEnvelopes(skill) {
  const tasks = [...skill.matchAll(/autoskill_task\(\{([\s\S]*?)\}\)/g)];
  const ids = new Set();
  for (const [, args] of tasks) {
    const operation = /operation:\s*"([^"]+)"/.exec(args)?.[1];
    const key = /request_id:\s*"([^"]+)"/.exec(args)?.[1];
    if (!MODEL_TASK_OPERATIONS.includes(operation) || !key || ids.has(key)) return false;
    ids.add(key);
  }
  const reads = [...skill.matchAll(/autoskill_read\(\{([\s\S]*?)\}\)/g)]
    .map(([, args]) => /resource:\s*"([^"]+)"/.exec(args)?.[1]);
  return tasks.length > 0 && tasks.length === (skill.match(/autoskill_task\(\{/g)?.length ?? 0)
    && reads.length > 0 && reads.length === (skill.match(/autoskill_read\(\{/g)?.length ?? 0)
    && reads.every((resource) => READ_RESOURCES.includes(resource));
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
    ['pending_retry_order', () => /report\.build.*先验暂存.*无暂存.*重试.*受阻.*未发布.*禁.*update/.test(trouble)],
    ['report_blockers_and_pending', () => ['unsaved_steps', 'no_business_cases', 'coverage_incomplete', 'deferred_verify', 'reused_login']
      .every((code) => (skill + trouble).includes(code))],
    ['cli_plan_example_coverage', () => checkDesign(planExample(commands))],
    ['cli_recording_plan_binding', () => checkRecordingSequence(commands)],
    ['cli_and_replay_assertion_kinds', () => {
      const lists = [...recording.matchAll(/`([a-z_]+(?:\|[a-z_]+)+)`/g)].map(([, list]) => list.split('|'));
      const checks = jsonExamples(recording).flat().filter((item) => item?.check);
      return checks.length > 0 && checks.every((item) => corpus.checkKinds.includes(item.check))
        && [corpus.checkKinds, CONTRACT_ASSERTION_KINDS].every((kinds) =>
          lists.some((list) => list.length === kinds.length && kinds.every((kind) => list.includes(kind))));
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
    ['dsh_workbook_steps', () => {
      const steps = [...skill.matchAll(/steps:(\[[^\n]*?\]),expected:/g)].flatMap(([, value]) => JSON.parse(value));
      return /步骤.*控件名.*禁.*css=.*xpath=/.test(skill)
        && steps.length >= 2 && !steps.some(isRawAutomationStep);
    }],
    ['workbook_design_example_coverage', () => {
      const plans = jsonExamples(d['references/test-cases/SKILL.md']);
      return plans.length > 0 && plans.every(checkDesign);
    }],
    ['workbook_header_order', () => d['references/test-cases/references/workbook-rules.md'].includes(HEADERS.join('|'))],
    ['plan_count_vs_empty_workbook', () => /--expected-cases[^\n]*正整数/.test(wb)
      && !d['references/test-cases/SKILL.md'].includes('--expected-cases 0')],
    ['dsh_run_start_replay', () => /run\.start[\s\S]*family\s*:\s*"replay"/.test(skill) && /headed\s*:\s*true/.test(skill)],
    ['dsh_autoskill_read_contract', () => skill.includes('autoskill_read') && skill.includes('operation') && skill.includes('present')],
    ['dsh_case_submit_binding', () => /item\s*:/.test(skill) && skill.includes('published_ids') && !/payload\s*:\s*\{\s*idempotency_key\s*:/.test(skill)],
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
    ['ui_pagination_and_no_broad_body', () => !/"target"\s*:\s*"(?:css=)?(?:body|html)"/i.test(recording + skill)
      && recording.includes('require_single_page') && recording.includes('pagination')],
    ['api_json_pointer_and_observed_boundary', () => replay.includes('observed_api') && replay.includes('json_equals')
      && /"\/[a-zA-Z0-9_/-]+"/.test(replay) && replay.includes('postconditions')],
    ['record_no_pause_and_undo_caveat', () => !/record\s+pause/i.test(SKILL_FILES.map((rel) => d[rel]).join('\n'))
      && recording.includes('record undo') && /undo[^\n]*(?:context|页面|DOM|状态)/i.test(recording)],
    ['dsh_read_all_and_session_roles', () => /all:\s*true/.test(state + skill)
      && /runtime-context/.test(commands + state) && /host-session/.test(commands + state)],
    ['cmd_and_powershell_rules', () => /AUTOSKILL_SESSION/.test(commands) && /PowerShell/.test(commands + trouble)
      && /<<'EOF'/.test(commands) && /\$LASTEXITCODE/.test(commands) && /OutputEncoding/.test(commands)
      && ['0', '1', '2', '3'].every((code) => new RegExp(`\\b${code}\\b`).test(commands))],
    ['windows_browser_and_tabs_policy', () => /Chrome|Edge/.test(recording + replay) && /1920/.test(recording + replay)
      && /tab\s+(?:switch|new|close)/.test(recording) && /_blank|新标签/.test(recording)],
    ['crud_and_random_head_rules', () => /random_head/.test(skill + recording) && /extract/.test(flow + recording)
      && /CSS/.test(flow + recording) && /取消删除/.test(skill + recording)],
    ['iframe_and_shadow_limits', () => /frame/.test(recording) && /shadow/i.test(recording)
      && /2\s*层|两层/.test(recording) && /open/.test(recording)],
    ['captcha_fill_target', () => /captcha","auto"[^\n]*输入框[^\n]*图/.test(skill)],
    ['pre_auth_negative_case', () => /登录前[^\n]*no_login:true/.test(skill)],
    ['negative_partition_method', () => skill.includes('method:"equivalence"') && skill.includes('expect_outcome:"reject"')],
    ['review_failure_recovery', () => /approved:false[^\n]*validation\.issues/.test(skill)],
    ['noninteractive_page_oracles', () => /无控件.*表格.*图.*空白/.test(skill) && /未登记.*缺口/.test(skill)],
    ['freeze_concrete_oracles', () => /冻结前.*控件.*输入.*可观察.*预期/.test(skill)
      && /模板.*去重.*不适用.*依据/.test(skill)],
    ['entry_feature_identity', () => /各页.*inventory\.scan.*url.*feature_id/.test(skill) && /不同入口.*禁共用.*feature_id/.test(skill)],
    ['dynamic_entry_inventory', () => /异步.*分页.*去重.*入口/.test(skill)],
    ['dsh_discrete_controls', () => /枚举.*逐项.*开关.*开.*关/.test(skill)],
    ['partition_oracles', () => /等价类.*代表值/.test(skill) && /边界.*内.*外/.test(skill)],
    ['exhaust_executable_gaps', () => /可执行.*缺口.*继续.*清零.*report\.build/.test(skill)],
    ['case_evidence_reconciliation', () => /逐例.*断言.*证据.*回放/.test(skill) && /未测.*阻塞.*缺证.*禁报/.test(skill)],
    ['complete_batch_before_next', () => /每批.*入口.*子页.*再.*下批/.test(skill) && /禁先.*全.*导航/.test(skill)],
    ['navigation_separate_from_functions', () => /逐页.*实测.*子页功能/.test(skill) && /导航.*单列/.test(skill)],
    ['full_site_function_denominator', () => /完整测试.*子页.*等价类.*边界/.test(skill) && /可达.*不算功能/.test(skill)],
    ['saved_cases_in_open_receipt', () => /open[^\n]*回执[^\n]*saved_cases/.test(skill) && !READ_RESOURCES.includes('saved_cases')],
    ['drag_verify_destination', () => skill.includes('["drag","css=#from","css=#to"]') && /拖拽.*断言落点/.test(skill)],
    ['bind_dsh_before_action', () => /"open","[^"]+","--plan","TC-001"/.test(skill) && /case_id:"TC-001"/.test(skill)],
    ['interaction_requires_effect', () => /交互页.*执行动作.*后态.*正文.*不算/.test(skill)],
    ['full_site_business_outcomes', () => /分批.*冻结.*执行/.test(skill) && /实际结果.*焦点.*Esc/.test(skill)],
    ['scoped_design_count', () => /限量[^\n]*scope\.set/.test(skill) && /checklist\.remaining/.test(skill)],
    ['dsh_assertion_shapes', () => {
      const examples = [...skill.matchAll(/`(\["assert",[^\n`]+\])`/g)].map(([, code]) => JSON.parse(code));
      return ['contains', 'value', 'url_contains'].every((kind) => examples.some((args) => args[1] === kind))
        && examples.every(([, kind, ...args]) => {
          const [needsTarget, required] = ASSERTIONS[kind];
          return args.length === Number(needsTarget) + required.length && args.every((arg) => arg.trim());
        });
    }],
    ['assert_exact_message', () => /"assert","contains","text=([^"]+)","\1"/.test(skill)],
    ['auth_non_test_vs_no_login', () => /不测登录/.test(skill) && /no_login/.test(skill) && /as_login/.test(skill)],
    ['share_sync_and_concurrency_guards', () => ['export', 'pack', 'import', 'sync'].every((cmd) => replay.includes(cmd))
      && /overwrite/.test(replay) && /--pool/.test(flow)],
    ['wait_units_and_no_sleep', () => /2000\s*(?:毫秒|ms)/.test(flow) && /300/.test(flow) && /86400/.test(flow)
      && /sleep|wait\s+<ms>/i.test(recording + flow)],
    ['report_id_distinction_and_case_skill_note', () => /FT-/.test(wb) && /TC-/.test(wb + commands)
      && /report_id/.test(state + skill) && /task_id/.test(state + skill) && /AUTOSKILL_CASE_SKILL/.test(state)],
    ['known_target_snapshot', () => /已知目标.*--grep.*勿重复翻页/.test(skill)],
    ['snapshot_ondemand_bc_modes', () => ['--grep', '--offset', '--limit', '-s'].every((flag) => skill.includes(flag))
      && ['--full', '--grep', '--context', '--offset', '--limit', '-s', '--delta'].every((flag) => recording.includes(flag))],
    ['stale_ref_refresh_and_no_blind_write', () => skill.includes('stale_ref') && recording.includes('stale_ref')
      && /@eN/.test(recording) && /stale_ref[^\n]*(?:snapshot|--grep)/.test(recording)
      && /(?:写操作|写入)[^\n]*(?:禁|勿)[^\n]*盲猜/.test(recording)],
    ['coverage_gaps_filter_and_cursor', () => skill.includes('coverage.gaps')
      && ['feature_ids', 'priority', 'cursor'].every((field) => skill.includes(field))],
    ['dsh_knowledge_ondemand_and_upsert', () => READ_RESOURCES.includes('knowledge')
      && MODEL_TASK_OPERATIONS.includes('knowledge.upsert')
      && skill.includes('resource:"knowledge"')
      && skill.includes('operation:"knowledge.upsert"')],
    ['multi_step_effective_testing', () => {
      const bizSubmit = [...skill.matchAll(/case\.submit[\s\S]*?payload:\{([^\n]+)\}/g)]
        .find(([, p]) => !p.includes('as_login:true'))?.[1] || '';
      const stepsMatch = /steps:(\[[^\]]+\])/.exec(bizSubmit);
      const parsedSteps = stepsMatch ? JSON.parse(stepsMatch[1]) : [];
      return parsedSteps.length >= 3
        && /多步|闭环/.test(skill)
        && /(?:初始|前态)[\s\S]{0,60}(?:提交|触发)[\s\S]{0,60}后态/.test(skill)
        && /(?:静态标题|按钮文本|零交互)/.test(skill);
    }],
    ['dsh_batch_inventory_and_execution', () => /inventory\.scan[^\n]*urls/.test(skill)
      && /next_unscanned_urls/.test(skill)
      && /"run-cases"/.test(skill)
      && /"steps"/.test(skill)
      && !skill.includes('networkidle')],
    ['no_mid_task_pause_or_url_guessing', () => /(?:禁|勿)[^\n]*猜[^\n]*(?:URL|路径|网址)/i.test(skill)
      && /(?:禁|勿)[^\n]*(?:中途暂停|询问继续)/.test(skill)],
    ['test_cases_writing_rules_linked', () => existsSync(join(corpus.skillDir, 'references/test-cases/references/writing-rules.md'))
      && d['references/test-cases/SKILL.md'].includes('references/writing-rules.md')],
  ];
}

function buildHoldoutChecks(root, corpus) {
  const skill = corpus.docs['SKILL.md'];
  const flow = corpus.docs['references/flow.md'];
  const recording = corpus.docs['references/browser-recording.md'];
  const skillDir = join(root, 'skills/autoskill');
  return [
    ['holdout_authenticated_flow_still_requires_login', () => /需登录[^\n]*as_login:true/.test(skill)],
    ['holdout_dsh_freeze_and_publish', () => /approved:true[^\n]*design_hash/.test(skill)
      && /published_ids[^\n]*空列表勿报通过/.test(skill)],
    ['holdout_bundled_skills_load', async () => {
      const loaded = await bundledSkills(skillDir);
      return loaded.length >= 2
        && loaded[0].name === 'autoskill'
        && loaded[1].name === 'test-cases'
        && loaded[1].invocation?.userInvocable === true;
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
      const batches = jsonExamples(recording).filter((items) => Array.isArray(items) && items.some((item) => item?.actions || item?.assertions || item?.plan));
      return batches.length > 0 && batches.flat().every((item) => {
        validateReplay(item);
        return item?.plan && item.title && Array.isArray(item.actions) && item.actions.length
          && Array.isArray(item.assertions) && item.assertions.length && !/@e\d+/.test(JSON.stringify(item));
      });
    }],
    ['holdout_flow_routes_and_commands', () => {
      const routes = jsonExamples(flow).find((item) => item?.extensions?.flow)?.extensions?.flow;
      if (!routes) return false;
      validateRoutes(routes);
      const calls = cliExamples(flow);
      return calls.some((c) => c.command === 'run' && c.mode === 'mixed' && routes.mixed?.length > 1)
        && calls.some((c) => c.command === 'run' && c.pool && c.parallel > 1 && c.parallel <= 32 && c.async && !c.account)
        && calls.some((c) => c.command === 'run-status' && c.brief);
    }],
    ['holdout_fresh_ai_turn', () => {
      const steps = jsonExamples(flow).find((arr) => Array.isArray(arr) && arr.every(Array.isArray) && arr.filter(turnCommand).length === 3);
      if (!steps) return false;
      const [arm, wait, assertion] = steps.filter(turnCommand);
      return arm[2] === 'arm' && arm[3] && arm.length <= 7 && steps[0] === arm
        && steps.slice(1, steps.indexOf(wait)).some(([action]) => ['click', 'press'].includes(action))
        && wait[0] === 'wait' && wait.length === 3 && Number(wait[2]) > 0 && Number(wait[2]) <= 86400
        && assertion[0] === 'assert' && assertion.length === 3 && typeof assertion[2] === 'string' && assertion[2].trim()
        && steps.at(-2) === wait && steps.at(-1) === assertion;
    }],
    ['holdout_unknown_write_effects', () => /effects_unknown[^\n]*incomplete[^\n]*(?:停止|禁|勿)[^\n]*重试/.test(corpus.docs['references/diagnosis-knowledge.md'])],
    ['holdout_no_phantom_commands_or_heredoc_trap', () => {
      const all = SKILL_FILES.map((rel) => corpus.docs[rel]).join('\n');
      return !/record\s+pause|wait_ai_idle/.test(all) && /PowerShell[^\n]*(?:禁|勿)[^\n]*<<'EOF'/.test(corpus.docs['references/commands.md']);
    }],
    ['holdout_crud_and_extract_syntax', () => /"extract"\s*:\s*\{[^}]*"\//.test(flow)
      && /"extract"\s*:\s*\{[^}]*"#/.test(flow)],
    ['holdout_cli_cmd_ps_exit_codes', () => /\$LASTEXITCODE/.test(corpus.docs['references/commands.md'])
      && /退出码/.test(corpus.docs['references/commands.md'])],
    ['holdout_context_budget_and_ondemand', () => corpus.sizes['SKILL.md'] <= 8200 && corpus.totalBytes <= 24500
      && /按需/.test(skill)],
    ['holdout_snapshot_7modes_and_stale_ref_guard', () => /\["snapshot",\s*"--grep"/.test(skill)
      && /\["snapshot",\s*"--offset"[^\n]*"--limit"/.test(skill)
      && /B\/C/.test(recording)
      && /--grep[^\n]*--context/.test(recording)
      && /--offset[^\n]*--limit/.test(recording)
      && /(?:跨页|DOM)[^\n]*@eN/.test(recording)
      && findLongLines(recording, 210).length === 0],
    ['holdout_coverage_gaps_paginated_query', () => /coverage\.gaps[^\n]*feature_ids[^\n]*priority[^\n]*cursor/.test(skill)],
    ['holdout_multi_step_no_networkidle_or_target_leak', () => {
      const all = SKILL_FILES.map((rel) => corpus.docs[rel]).join('\n');
      const bizSubmit = [...skill.matchAll(/case\.submit[\s\S]*?payload:\{([^\n]+)\}/g)]
        .find(([, p]) => !p.includes('as_login:true'))?.[1] || '';
      const stepsMatch = /steps:(\[[^\]]+\])/.exec(bizSubmit);
      const parsedSteps = stepsMatch ? JSON.parse(stepsMatch[1]) : [];
      return !skill.includes('networkidle') && !/selenium|8799/i.test(all) && parsedSteps.length >= 3;
    }],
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
  const holdoutOk = (candidate?.holdout?.passed ?? 0) === (candidate?.holdout?.total ?? 0);
  const optDelta = (candidate?.optimization?.passed ?? 0) - (baseline?.optimization?.passed ?? 0);
  const bytesDelta = (candidate?.total_bytes ?? 0) - (baseline?.total_bytes ?? 0);
  const improved = optDelta > 0 || (optDelta === 0 && bytesDelta < 0);
  const accepted = regressions.length === 0 && holdoutOk && improved;
  return { accepted, regressions, holdout_ok: holdoutOk, opt_delta: optDelta, bytes_delta: bytesDelta };
}

function readArgOption(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : null;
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
