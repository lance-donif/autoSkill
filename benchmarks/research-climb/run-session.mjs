#!/usr/bin/env node
// Session orchestrator for AutoSkill Research Climb:
//   prepare <run_id> <target_id>   -> starts fresh container, captures beforeOracle, creates isolated data/report dirs
//   grade   <run_id> <target_id>   -> captures afterOracle, runs independent clean-room audit, writes target score JSON, stops container
//   commit  <run_id> --label ... --model ... --driver ... [--notes ...] -> aggregates all graded targets, appends history.jsonl, renders SVG + HTML dashboard
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { reportTriad, readAutoskillDb, verifyExport } from '../audit.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_SPECS, ALL_TARGET_IDS } from './targets.mjs';
import { scoreTarget, cleanRoomReplayAudit, aggregateRun } from './score.mjs';
import { renderAll } from './render-chart.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(__dirname, 'runs');
const HISTORY_PATH = path.join(__dirname, 'history.jsonl');

function gitShortHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', cwd: __dirname }).trim();
  } catch {
    return 'unknown';
  }
}

function parseFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
      out[k] = v;
    }
  }
  return out;
}

async function cmdPrepare(runId, targetId) {
  const spec = TARGET_SPECS[targetId];
  if (!ALL_TARGET_IDS.includes(targetId)) throw new Error(`Unknown target: ${targetId}`);
  const tDir = path.join(RUNS_DIR, runId, targetId);
  const dataDir = path.join(tDir, 'data');
  const reportsDir = path.join(tDir, 'reports');
  if (fs.existsSync(tDir)) throw new Error('Session already exists. Use a fresh run_id.');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  let beforeOracle;
  try {
    await spec.start();
    beforeOracle = spec.oracleSnapshot();
  } catch (error) {
    await spec.stop();
    throw error;
  }
  const meta = {
    run_id: runId,
    target_id: targetId,
    url: spec.url,
    credentials: spec.credentials.password
      ? { username: spec.credentials.username, password: '${ENV:ASI_PASSWORD}' }
      : spec.credentials,
    data_dir: dataDir,
    reports_dir: reportsDir,
    started_at_ms: Date.now(),
    before_oracle: beforeOracle,
  };
  fs.writeFileSync(path.join(tDir, 'session.json'), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

async function cmdGrade(runId, targetId, flags) {
  const spec = TARGET_SPECS[targetId];
  if (!ALL_TARGET_IDS.includes(targetId)) throw new Error(`Unknown target: ${targetId}`);
  const tDir = path.join(RUNS_DIR, runId, targetId);
  const metaPath = path.join(tDir, 'session.json');
  if (!fs.existsSync(metaPath)) throw new Error(`Missing session.json at ${metaPath}`);
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

  if (meta.run_id !== runId || meta.target_id !== targetId || fs.existsSync(path.join(tDir, 'score.json'))) {
    throw new Error('Session mismatch or already graded');
  }
  if ('wall-s' in flags || ('audit-replay' in flags && flags['audit-replay'] !== 'true')) {
    throw new Error('Elapsed time is measured and independent audit is mandatory');
  }
  const bin = flags['autoskill-bin'];
  if (!bin || !fs.statSync(bin).isFile()) throw new Error('Required --autoskill-bin PATH');
  if (flags['project-id'] && readAutoskillDb(meta.data_dir).cases.some((c) => c.project_id !== flags['project-id'])) {
    throw new Error('A project filter cannot exclude recorded cases');
  }
  const build = createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
  if (spec.credentials.password) process.env.ASI_PASSWORD = spec.credentials.password;
  try {
    await gradePreparedSession({ spec, meta, bin, build, runId, targetId, tDir, flags });
  } finally {
    if (flags['keep-running'] !== 'true') await spec.stop();
  }
}

async function gradePreparedSession({ spec, meta, bin, build, runId, targetId, tDir, flags }) {
  // Snapshot before replay so the grader's own writes cannot earn model credit.
  const afterOracle = spec.oracleSnapshot();
  const cleanRoomAudit = cleanRoomReplayAudit({ autoskillBin: bin, dataDir: meta.data_dir });
  const wallSeconds = (Date.now() - meta.started_at_ms) / 1000;
  fs.writeFileSync(path.join(tDir, 'audit.json'), JSON.stringify(cleanRoomAudit, null, 2));

  // Locate actual reports directory (agent may export directly to reportsDir or reportsDir/<projectId> or dataDir/reports/<projectId>)
  let resolvedReportsDir = meta.reports_dir;
  const candidateDirs = [meta.reports_dir];
  if (fs.existsSync(meta.reports_dir)) {
    for (const sub of fs.readdirSync(meta.reports_dir)) {
      const p = path.join(meta.reports_dir, sub);
      if (fs.statSync(p).isDirectory()) candidateDirs.push(p);
    }
  }
  const dataReports = path.join(meta.data_dir, 'reports');
  if (fs.existsSync(dataReports)) {
    candidateDirs.push(dataReports);
    for (const sub of fs.readdirSync(dataReports)) {
      const p = path.join(dataReports, sub);
      if (fs.statSync(p).isDirectory()) candidateDirs.push(p);
    }
  }
  for (const d of candidateDirs) {
    if (fs.existsSync(path.join(d, 'Bug清单.md'))) resolvedReportsDir = d;
    if (reportTriad(d)) {
      resolvedReportsDir = d;
      break;
    }
  }

  const result = scoreTarget({
    targetId,
    beforeOracle: meta.before_oracle,
    afterOracle,
    dataDir: meta.data_dir,
    reportsDir: resolvedReportsDir,
    projectId: flags['project-id'] || null,
    wallSeconds,
    cleanRoomAudit,
  });

  const files = [...new Set(candidateDirs)].flatMap((dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(dir, f.name)));
  result.exports_verified = result.verified_deep_cases.some((c) =>
    files.some((f) => /\.m?js$/.test(f) && verifyExport(bin, meta.data_dir, c, 'playwright', f)) &&
    files.some((f) => f.endsWith('.py') && verifyExport(bin, meta.data_dir, c, 'selenium', f)));
  Object.assign(result, { run_id: runId, build });
  fs.writeFileSync(path.join(tDir, 'after_oracle.json'), JSON.stringify(afterOracle, null, 2));
  fs.writeFileSync(path.join(tDir, 'score.json'), JSON.stringify(result, null, 2));

  console.log(JSON.stringify(result, null, 2));
}

async function cmdCommit(runId, flags) {
  const rDir = path.join(RUNS_DIR, runId);
  if (!fs.existsSync(rDir)) throw new Error(`Run dir not found: ${rDir}`);

  if (fs.existsSync(HISTORY_PATH)) {
    const existing = fs
      .readFileSync(HISTORY_PATH, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
    if (existing.some((e) => e.run_id === runId)) {
      throw new Error(`Duplicate run_id already committed in history.jsonl: ${runId}`);
    }
  }

  const targetResults = [];
  for (const id of ALL_TARGET_IDS) {
    const scorePath = path.join(rDir, id, 'score.json');
    if (fs.existsSync(scorePath)) {
      const row = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
      if (row.run_id !== runId || row.target_id !== id || !row.build) throw new Error('Mismatched score for ' + id);
      targetResults.push(row);
    }
  }
  if (targetResults.length !== ALL_TARGET_IDS.length || new Set(targetResults.map((r) => r.build)).size !== 1) {
    throw new Error('Commit requires all five targets on one build');
  }
  if (!flags.model?.trim() || flags.model === 'true') {
    throw new Error('Specify the actual --model and reasoning configuration');
  }

  const entry = aggregateRun({
    runId,
    label: flags.label || runId,
    commit: gitShortHead(),
    model: flags.model,
    driver: flags.driver || 'standalone-skill',
    notes: flags.notes || '',
    targetResults,
  });

  fs.appendFileSync(HISTORY_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
  const rendered = renderAll({ historyPath: HISTORY_PATH });
  console.log(JSON.stringify({ entry, rendered }, null, 2));
}

async function main() {
  const [cmd, runId, arg3, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help') {
    console.log('Usage:\n  node run-session.mjs prepare <run_id> <target_id>\n  node run-session.mjs grade <run_id> <target_id> --autoskill-bin PATH\n  node run-session.mjs commit <run_id> --label "..." --model "..." --driver "..."');
    process.exit(0);
  }
  if (!runId || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(runId)) throw new Error('Invalid run_id');
  if (cmd === 'prepare') {
    await cmdPrepare(runId, arg3);
  } else if (cmd === 'grade') {
    await cmdGrade(runId, arg3, parseFlags(rest));
  } else if (cmd === 'commit') {
    const allFlags = parseFlags([arg3, ...rest].filter(Boolean));
    await cmdCommit(runId, allFlags);
  } else {
    throw new Error(`Unknown subcommand: ${cmd}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
