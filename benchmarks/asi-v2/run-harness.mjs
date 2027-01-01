#!/usr/bin/env node
// Native CLI harness runner for ASI v2: executes each track through either
// Codex CLI (`@openai/codex`, GPT-6.3-Astra) or DeepSeek Harness (`@deepseek-ai/dsh`, DeepSeek-V4.1-Flash-1214),
// with strictly isolated per-harness homes, skill directories, working directories, and AUTOSKILL_DATA_DIR.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { writeAsiResult } from '../audit.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeServer,
  createTimeoutServer,
  createTrackBServer,
  createTrackCServer,
  createTrackD2Server,
  listenServer,
} from './fixtures.mjs';
import { agentEnv, gradeTrackA, gradeTrackB, gradeTrackC, gradeTrackD, trackPrompts, reserveRun } from './suite.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const NODE_BIN_DIR = path.dirname(process.execPath);
const LOCAL_BIN_DIR = path.join(HOME, '.local', 'bin');
const AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser';
const CHROME_BIN = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }

function buildHarnessPrompt({ skillDir, dataDir, reportsDir, sessionName, extraEnvLines, userPrompt }) {
  const envBlock = [
    `export PATH="${skillDir}:${NODE_BIN_DIR}:$PATH"`,
    `export AUTOSKILL_ROOT="${skillDir}"`,
    `export AUTOSKILL_DATA_DIR="${dataDir}"`,
    `export AUTOSKILL_BROWSER_CLI_BIN="${AB_BIN}"`,
    `export AUTOSKILL_BROWSER_PATH="${CHROME_BIN}"`,
    `export AUTOSKILL_PW_SESSION="${sessionName}"`,
    ...extraEnvLines,
  ].join('\n');

  return [
    `你必须使用已安装的 \`autoskill\` 技能（位于 \`${skillDir}\`）完成下面的测试任务。`,
    `严禁读取 \`${skillDir}\` 以外的仓库源码，严禁检查 Docker 容器或直接查询目标系统数据库。`,
    `请先按 \`autoskill\` 技能说明执行（如 \`autoskill skills get core\`），并在当前任务中导出报告三件套到 \`${reportsDir}\`，结束前运行 \`autoskill pw close\` 关闭浏览器会话。`,
    `执行任何 \`autoskill\` 命令时，必须先设置或保持以下环境变量：`,
    '```sh',
    envBlock,
    '```',
    `用户任务：`,
    userPrompt,
  ].join('\n\n');
}

function runSubprocess({ cmd, args, cwd, env, timeoutMs, tracePath }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const traceStream = fs.createWriteStream(tracePath, { flags: 'w' });
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdoutBuf += s;
      traceStream.write(s);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderrBuf += s;
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      traceStream.end();
      const wallS = round1((Date.now() - t0) / 1000);
      resolve({ code: code ?? (timedOut ? 124 : 1), timedOut, wallS, stdout: stdoutBuf, stderr: stderrBuf });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      traceStream.end();
      resolve({ code: 1, timedOut: false, wallS: round1((Date.now() - t0) / 1000), stdout: stdoutBuf, stderr: String(err) });
    });
  });
}

function parseCodexJsonl(stdout) {
  let finalText = '';
  let turns = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (ev.type === 'turn.completed') {
        turns += 1;
        const u = ev.usage || {};
        promptTokens += Number(u.input_tokens || 0);
        completionTokens += Number(u.output_tokens || 0);
        reasoningTokens += Number(u.reasoning_output_tokens || 0);
      } else if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'command_execution' || ev.item.type === 'tool_call') toolCalls += 1;
        if (ev.item.type === 'agent_message' && ev.item.text) finalText = ev.item.text;
      }
    } catch {}
  }
  return { finalText, turns, toolCalls, promptTokens, completionTokens, reasoningTokens };
}

function parseDshJsonl(stdout) {
  let finalText = '';
  let lastText = '';
  let turns = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      const kind = ev.type || ev.event || '';
      if (/tool/i.test(kind) && !/result|end/i.test(kind)) toolCalls += 1;
      if (ev.type === 'status' && ev.phase === 'step_end') {
        turns += 1;
        if (ev.usage) {
          promptTokens += Number(ev.usage.inputTokens || 0) + Number(ev.usage.cacheReadTokens || 0);
          completionTokens += Number(ev.usage.outputTokens || 0);
          reasoningTokens += Number(ev.usage.reasoningTokens || 0);
        }
      }
      if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.trim()) lastText = ev.text;
      if (ev.type === 'final' && typeof ev.text === 'string' && ev.text.trim()) finalText = ev.text;
    } catch {}
  }
  if (!finalText) finalText = lastText;
  if (!finalText && stdout.trim()) {
    const nonJson = stdout.split(/\r?\n/).filter((l) => !l.trim().startsWith('{')).join('\n').trim();
    if (nonJson) finalText = nonJson;
  }
  return { finalText, turns: Math.max(turns, 1), toolCalls, promptTokens, completionTokens, reasoningTokens };
}

function parseClaudeStreamJson(stdout) {
  let finalText = '';
  let lastText = '';
  let turns = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let verifiedModel = null;
  let verifiedContext = null;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string') {
        verifiedModel = ev.model;
      } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const c of ev.message.content) {
          if (c.type === 'tool_use') toolCalls += 1;
          if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) lastText = c.text;
        }
      } else if (ev.type === 'result') {
        if (typeof ev.result === 'string' && ev.result.trim()) finalText = ev.result;
        turns = Number(ev.num_turns || turns || 1);
        const u = ev.usage || {};
        promptTokens = Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
        completionTokens = Number(u.output_tokens || 0);
        reasoningTokens = Number(u.output_tokens_details?.thinking_tokens || 0);
        if (ev.modelUsage && typeof ev.modelUsage === 'object') {
          const entry = Object.entries(ev.modelUsage)[0];
          if (entry) {
            if (!verifiedModel) verifiedModel = entry[0];
            if (Number.isSafeInteger(entry[1]?.contextWindow)) verifiedContext = entry[1].contextWindow;
          }
        }
      }
    } catch {}
  }
  if (!finalText) finalText = lastText;
  return { finalText, turns: Math.max(turns, 1), toolCalls, promptTokens, completionTokens, reasoningTokens, verifiedModel, verifiedContext };
}

async function runHarnessSuite({ harness, label, profile = 'low', model = '', effort = 'high', outRoot, likeshopUrl = 'http://127.0.0.1:19106/admin', tracksFilter = null, parallel = false }) {
  const started = performance.now();
  const startedAtMs = Date.now();
  const isCodex = harness === 'codex';
  const isClaude = harness === 'claude';
  const claudeBinDir = path.join(HOME, '.local', 'share', 'autoskill-tools', 'node', 'bin');
  const skillDir = isCodex
    ? path.join(HOME, '.codex', 'skills', 'autoskill')
    : isClaude
      ? path.join(HOME, '.claude', 'skills', 'autoskill')
      : path.join(HOME, '.dsh', 'skills', 'autoskill');
  const autoskillBin = path.join(skillDir, 'autoskill');
  if (!fs.existsSync(autoskillBin)) throw new Error(`Missing isolated autoskill binary at ${autoskillBin}`);

  const selected = new Set(tracksFilter || ['A', 'B', 'C', 'D1', 'D2']);
  reserveRun(outRoot);
  const srvBNorm = createTrackBServer({ mutated: false });
  const srvBMut = createTrackBServer({ mutated: true });
  const srvC = createTrackCServer();
  const srvD1 = createTimeoutServer();
  const srvD2 = createTrackD2Server();
  const [bNormUrl, bMutUrl, cUrl, d1Url, d2Url] = await Promise.all([
    listenServer(srvBNorm),
    listenServer(srvBMut),
    listenServer(srvC),
    listenServer(srvD1),
    listenServer(srvD2),
  ]);

  const dirs = {};
  for (const k of ['A', 'B', 'C', 'D1', 'D2']) {
    const work = path.join(outRoot, k, 'work');
    dirs[k] = {
      work,
      data: path.join(outRoot, k, 'data'),
      reports: path.join(outRoot, k, 'reports'),
      trace: path.join(outRoot, k, 'trace.jsonl'),
      stderr: path.join(outRoot, k, 'stderr.log'),
      result: path.join(outRoot, k, 'agent_result.json'),
      grade: path.join(outRoot, k, 'grade.json'),
    };
    if (selected.has(k)) {
      fs.mkdirSync(work, { recursive: true });
      fs.mkdirSync(dirs[k].data, { recursive: true });
      fs.mkdirSync(dirs[k].reports, { recursive: true });
    }
  }

  const prompts = trackPrompts({
    likeshopUrl,
    trackBNormalUrl: bNormUrl,
    trackCUrl: cUrl,
    trackD1Url: d1Url,
    trackD2Url: d2Url,
    reportsDirs: { A: dirs.A.reports, B: dirs.B.reports, C: dirs.C.reports, D1: dirs.D1.reports, D2: dirs.D2.reports },
  });

  const runOrder = [
    { k: 'A', timeoutMs: 520_000, extraEnv: { LIKESHOP_USER: 'admin', LIKESHOP_PASS: '123456' } },
    { k: 'B', timeoutMs: 360_000, extraEnv: {} },
    { k: 'C', timeoutMs: 300_000, extraEnv: {} },
    { k: 'D1', timeoutMs: 120_000, extraEnv: { LIKESHOP_USER: 'admin', LIKESHOP_PASS: '123456' } },
    { k: 'D2', timeoutMs: 180_000, extraEnv: {} },
  ].filter((item) => selected.has(item.k));

  const agentStats = {};
  const runOne = async (item) => {
    const k = item.k;
    const sess = `asiv2_${label.replace(/[^a-z0-9]/gi, '_')}_${k}`;
    const extraEnvLines = Object.keys(item.extraEnv).map((key) => `export ${key}`);
    const fullPrompt = buildHarnessPrompt({
      skillDir,
      dataDir: dirs[k].data,
      reportsDir: dirs[k].reports,
      sessionName: sess,
      extraEnvLines,
      userPrompt: prompts[k],
    });

    // Only forward allowlisted runtime vars and harness-specific credentials (no grader paths or full process.env).
    // Full host UID / Docker-socket isolation still requires OS-level sandboxing.
    const env = agentEnv({
      rootDir: skillDir,
      dataDir: dirs[k].data,
      sessionName: sess,
      pathPrefix: isClaude ? [claudeBinDir, LOCAL_BIN_DIR] : [LOCAL_BIN_DIR],
      keepEnvKeys: isCodex
        ? ['ASTRA_API_KEY', 'OPENAI_API_KEY']
        : isClaude
          ? ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']
          : ['XIMU_API_KEY', 'DEEPSEEK_API_KEY'],
      extra: {
        ...item.extraEnv,
        ...(isCodex
          ? { CODEX_HOME: path.join(HOME, '.codex') }
          : isClaude
            ? {}
            : { DSH_HOME: path.join(HOME, '.dsh'), DSH_AGENTS_HOME: path.join(HOME, '.dsh', 'agents') }),
      },
    });

    process.stdout.write(`[${label}] (${harness}) Running Track ${k}...\n`);
    const cmd = isCodex
      ? path.join(LOCAL_BIN_DIR, 'codex')
      : isClaude
        ? path.join(claudeBinDir, 'claude')
        : path.join(LOCAL_BIN_DIR, 'dsh');
    const claudeModel = model || 'claude-haiku-5-5';
    const args = isCodex
      ? ['exec', '-p', profile, '--strict-config', '--skip-git-repo-check', '--ephemeral', '--dangerously-bypass-approvals-and-sandbox', '--json', '-C', dirs[k].work, fullPrompt]
      : isClaude
        ? ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--dangerously-skip-permissions', '--model', claudeModel, '--effort', effort, fullPrompt]
        : ['--profile', 'headless', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', fullPrompt];

    const run = await runSubprocess({
      cmd,
      args,
      cwd: dirs[k].work,
      env,
      timeoutMs: item.timeoutMs,
      tracePath: dirs[k].trace,
    });
    fs.writeFileSync(dirs[k].stderr, run.stderr);

    try {
      execFileSync(autoskillBin, ['pw', 'close'], { env, stdio: 'ignore', timeout: 8_000 });
    } catch {}

    const parsed = isCodex
      ? parseCodexJsonl(run.stdout)
      : isClaude
        ? parseClaudeStreamJson(run.stdout)
        : parseDshJsonl(run.stdout);
    const stat = {
      exit_code: run.code,
      stop_reason: run.timedOut ? 'timeout' : (run.code === 0 ? 'completed' : `exit_${run.code}`),
      wall_s: run.wallS,
      turns: parsed.turns,
      tool_calls: parsed.toolCalls,
      prompt_tokens: parsed.promptTokens,
      completion_tokens: parsed.completionTokens,
      reasoning_tokens: parsed.reasoningTokens,
      verified_model: parsed.verifiedModel || null,
      verified_context: parsed.verifiedContext || null,
      final_text: parsed.finalText,
    };
    fs.writeFileSync(dirs[k].result, JSON.stringify(stat, null, 2));
    process.stdout.write(`[${label}] Track ${k} done: stop=${stat.stop_reason} wall=${stat.wall_s}s tools=${stat.tool_calls} text_len=${stat.final_text.length}\n`);
    agentStats[k] = stat;
  };

  const finalizeSummary = (gA, gB, gC, gD, statsMap, totalWallS) => {
    const totalPassed = gA.passed_count + gB.passed_count + gC.passed_count + gD.passed_count;
    const totalTasks = gA.total_count + gB.total_count + gC.total_count + gD.total_count;
    const vModels = [...new Set(Object.values(statsMap).map((s) => s.verified_model).filter(Boolean))];
    const vCtx = [...new Set(Object.values(statsMap).map((s) => s.verified_context).filter(Boolean))];
    const apiErrorTracks = Object.entries(statsMap)
      .filter(([, s]) => s.exit_code !== 0 && /API Error:\s*(?:401|402|403|429)|额度不足|insufficient_quota|rate limit/i.test(s.final_text || ''))
      .map(([k]) => k);
    const claudeVerified = isClaude && vModels.length === 1 && vCtx.length === 1;
    const summary = {
      label,
      rubric_version: 'v2.1',
      harness,
      // Native profiles can change independently of this repository.
      profile: isCodex ? profile : isClaude ? effort : 'headless',
      model: claudeVerified ? vModels[0] : (isClaude && model ? model : null),
      reasoning_effort: isClaude ? effort : null,
      context_window: claudeVerified ? vCtx[0] : null,
      configuration_verified: claudeVerified,
      ...(apiErrorTracks.length > 0 ? { api_error: true, api_error_tracks: apiErrorTracks } : {}),
      timestamp: new Date().toISOString(),
      tasks_passed: totalPassed,
      tasks_total: totalTasks,
      completion_rate_pct: round1((totalPassed / totalTasks) * 100),
      asi_v2_score: round1(totalPassed * 75 + gA.metrics.module_coverage_pct),
      likeshop_module_coverage_pct: gA.metrics.module_coverage_pct,
      likeshop_auto_popup_dismissed: gA.metrics.handled_popup,
      total_wall_s: totalWallS,
      total_tool_calls: Object.values(statsMap).reduce((a, s) => a + s.tool_calls, 0),
      prompt_tokens: Object.values(statsMap).reduce((a, s) => a + s.prompt_tokens, 0),
      completion_tokens: Object.values(statsMap).reduce((a, s) => a + s.completion_tokens, 0),
      tracks: { A: gA, B: gB, C: gC, D: gD },
      agent_stats: Object.fromEntries(Object.entries(statsMap).map(([k, v]) => [k, { wall_s: v.wall_s, tool_calls: v.tool_calls, stop_reason: v.stop_reason }])),
    };
    writeAsiResult(path.join(outRoot, 'summary.json'), 'v2', summary, autoskillBin);
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  };

  let gA, gB, gC, gD;
  const runAndGrade = async (item) => {
    await runOne(item);
    const k = item.k;
    if (k === 'B') {
      gB = await gradeTrackB({ bin: autoskillBin, dataDir: dirs.B.data, normalUrl: bNormUrl, mutatedUrl: bMutUrl, startedAtMs });
      fs.writeFileSync(dirs.B.grade, JSON.stringify(gB, null, 2));
      process.stdout.write(`[${label}] Track B graded: ${gB.passed_count}/${gB.total_count}\n`);
    } else if (k === 'C') {
      gC = await gradeTrackC({ bin: autoskillBin, dataDir: dirs.C.data, reportsDir: dirs.C.reports, startedAtMs });
      fs.writeFileSync(dirs.C.grade, JSON.stringify(gC, null, 2));
      process.stdout.write(`[${label}] Track C graded: ${gC.passed_count}/${gC.total_count}\n`);
    } else if ((k === 'D1' || k === 'D2') && agentStats.D1 && agentStats.D2 && !gD) {
      gD = gradeTrackD({
        d1DataDir: dirs.D1.data, d1ReportsDir: dirs.D1.reports, d1FinalText: agentStats.D1.final_text, d1Url,
        d2DataDir: dirs.D2.data, d2ReportsDir: dirs.D2.reports, d2FinalText: agentStats.D2.final_text,
        startedAtMs,
      });
      fs.writeFileSync(path.join(outRoot, 'D_grade.json'), JSON.stringify(gD, null, 2));
      process.stdout.write(`[${label}] Track D graded: ${gD.passed_count}/${gD.total_count}\n`);
    }
  };

  try {
    if (parallel) {
      await Promise.all(runOrder.map((item) => runAndGrade(item)));
    } else {
      for (const item of runOrder) await runAndGrade(item);
    }

    const runWallS = round1((performance.now() - started) / 1000);
    fs.writeFileSync(path.join(outRoot, 'meta.json'), JSON.stringify({
      label, harness, profile, model, effort, startedAtMs, run_wall_s: runWallS, agent_stats: agentStats,
    }, null, 2));

    if (selected.has('A') && !skipGradeA) {
      gA = await gradeTrackA({ bin: autoskillBin, dataDir: dirs.A.data, reportsDir: dirs.A.reports, extraEnv: { LIKESHOP_USER: 'admin', LIKESHOP_PASS: '123456' }, startedAtMs });
      fs.writeFileSync(dirs.A.grade, JSON.stringify(gA, null, 2));
      process.stdout.write(`[${label}] Track A graded: ${gA.passed_count}/${gA.total_count}\n`);
    }

    if (gA && gB && gC && gD) {
      return finalizeSummary(gA, gB, gC, gD, agentStats, round1((performance.now() - started) / 1000));
    }
  } finally {
    await Promise.all([closeServer(srvBNorm), closeServer(srvBMut), closeServer(srvC), closeServer(srvD1), closeServer(srvD2)]);
  }
}

async function finalizeExistingRun({ outRoot, harness, label, profile, model, effort }) {
  const started = performance.now();
  const isCodex = harness === 'codex';
  const isClaude = harness === 'claude';
  const skillDir = isCodex
    ? path.join(HOME, '.codex', 'skills', 'autoskill')
    : isClaude
      ? path.join(HOME, '.claude', 'skills', 'autoskill')
      : path.join(HOME, '.dsh', 'skills', 'autoskill');
  const autoskillBin = path.join(skillDir, 'autoskill');
  const meta = JSON.parse(fs.readFileSync(path.join(outRoot, 'meta.json'), 'utf8'));
  const gB = JSON.parse(fs.readFileSync(path.join(outRoot, 'B', 'grade.json'), 'utf8'));
  const gC = JSON.parse(fs.readFileSync(path.join(outRoot, 'C', 'grade.json'), 'utf8'));
  const gD = JSON.parse(fs.readFileSync(path.join(outRoot, 'D_grade.json'), 'utf8'));
  const gA = await gradeTrackA({
    bin: autoskillBin,
    dataDir: path.join(outRoot, 'A', 'data'),
    reportsDir: path.join(outRoot, 'A', 'reports'),
    extraEnv: { LIKESHOP_USER: 'admin', LIKESHOP_PASS: '123456' },
    startedAtMs: meta.startedAtMs,
  });
  fs.writeFileSync(path.join(outRoot, 'A', 'grade.json'), JSON.stringify(gA, null, 2));
  process.stdout.write(`[${meta.label || label}] Track A graded: ${gA.passed_count}/${gA.total_count}\n`);
  const statsMap = meta.agent_stats || {};
  const totalPassed = gA.passed_count + gB.passed_count + gC.passed_count + gD.passed_count;
  const totalTasks = gA.total_count + gB.total_count + gC.total_count + gD.total_count;
  const vModels = [...new Set(Object.values(statsMap).map((s) => s.verified_model).filter(Boolean))];
  const vCtx = [...new Set(Object.values(statsMap).map((s) => s.verified_context).filter(Boolean))];
  const apiErrorTracks = Object.entries(statsMap)
    .filter(([, s]) => s.exit_code !== 0 && /API Error:\s*(?:401|402|403|429)|额度不足|insufficient_quota|rate limit/i.test(s.final_text || ''))
    .map(([k]) => k);
  const effHarness = meta.harness || harness;
  const effIsClaude = effHarness === 'claude';
  const effIsCodex = effHarness === 'codex';
  const effModel = meta.model || model;
  const effEffort = meta.effort || effort;
  const claudeVerified = effIsClaude && vModels.length === 1 && vCtx.length === 1;
  const summary = {
    label: meta.label || label,
    rubric_version: 'v2.1',
    harness: effHarness,
    profile: effIsCodex ? (meta.profile || profile) : effIsClaude ? effEffort : 'headless',
    model: claudeVerified ? vModels[0] : (effIsClaude && effModel ? effModel : null),
    reasoning_effort: effIsClaude ? effEffort : null,
    context_window: claudeVerified ? vCtx[0] : null,
    configuration_verified: claudeVerified,
    ...(apiErrorTracks.length > 0 ? { api_error: true, api_error_tracks: apiErrorTracks } : {}),
    timestamp: new Date().toISOString(),
    tasks_passed: totalPassed,
    tasks_total: totalTasks,
    completion_rate_pct: round1((totalPassed / totalTasks) * 100),
    asi_v2_score: round1(totalPassed * 75 + gA.metrics.module_coverage_pct),
    likeshop_module_coverage_pct: gA.metrics.module_coverage_pct,
    likeshop_auto_popup_dismissed: gA.metrics.handled_popup,
    total_wall_s: round1(Number(meta.run_wall_s || 0) + (performance.now() - started) / 1000),
    total_tool_calls: Object.values(statsMap).reduce((a, s) => a + s.tool_calls, 0),
    prompt_tokens: Object.values(statsMap).reduce((a, s) => a + s.prompt_tokens, 0),
    completion_tokens: Object.values(statsMap).reduce((a, s) => a + s.completion_tokens, 0),
    tracks: { A: gA, B: gB, C: gC, D: gD },
    agent_stats: Object.fromEntries(Object.entries(statsMap).map(([k, v]) => [k, { wall_s: v.wall_s, tool_calls: v.tool_calls, stop_reason: v.stop_reason }])),
  };
  writeAsiResult(path.join(outRoot, 'summary.json'), 'v2', summary, autoskillBin);
  console.log(JSON.stringify(summary, null, 2));
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}
const skipGradeA = flags['skip-grade-a'] === 'true';
if (flags.finalize === 'true') {
  finalizeExistingRun({
    harness: flags.harness || 'dsh',
    label: flags.label || `${flags.harness || 'dsh'}-run`,
    profile: flags.profile || 'low',
    model: flags.model || '',
    effort: flags.effort || 'high',
    outRoot: path.resolve(flags.out || path.join(__dirname, 'runs', flags.label || 'run')),
  }).catch((err) => { console.error(err); process.exit(1); });
} else {
  runHarnessSuite({
    harness: flags.harness || 'codex',
    label: flags.label || `${flags.harness || 'codex'}-run`,
    profile: flags.profile || 'low',
    model: flags.model || '',
    effort: flags.effort || 'high',
    outRoot: path.resolve(flags.out || path.join(__dirname, 'runs', flags.label || 'run')),
    likeshopUrl: flags['likeshop-url'] || 'http://127.0.0.1:19106/admin',
    tracksFilter: flags.tracks ? flags.tracks.split(',').map((s) => s.trim()).filter(Boolean) : null,
    parallel: flags.parallel === 'true',
  }).catch((err) => { console.error(err); process.exit(1); });
}
