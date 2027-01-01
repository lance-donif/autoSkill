#!/usr/bin/env node
// Session orchestrator for AutoSkill Research Climb:
//   prepare <run_id> <target_id>   -> starts fresh container, captures beforeOracle, creates isolated data/report dirs
//   grade   <run_id> <target_id>   -> captures afterOracle, runs independent clean-room audit, writes target score JSON, stops container
//   commit  <run_id> --label ... --model ... --driver ... [--notes ...] -> aggregates all graded targets, appends history.jsonl, renders SVG + HTML dashboard
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
  if (!spec) throw new Error(`Unknown target: ${targetId}`);
  const tDir = path.join(RUNS_DIR, runId, targetId);
  const dataDir = path.join(tDir, 'data');
  const reportsDir = path.join(tDir, 'reports');
  fs.rmSync(tDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  await spec.start();
  const beforeOracle = spec.oracleSnapshot();
  const meta = {
    run_id: runId,
    target_id: targetId,
    url: spec.url,
    credentials: spec.credentials,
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
  if (!spec) throw new Error(`Unknown target: ${targetId}`);
  const tDir = path.join(RUNS_DIR, runId, targetId);
  const metaPath = path.join(tDir, 'session.json');
  if (!fs.existsSync(metaPath)) throw new Error(`Missing session.json at ${metaPath}`);
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

  const afterOracle = spec.oracleSnapshot();
  const wallSeconds = flags['wall-s']
    ? Number(flags['wall-s'])
    : Math.max(1, (Date.now() - Number(meta.started_at_ms || Date.now())) / 1000);

  let cleanRoomAudit = null;
  if (flags['autoskill-bin'] && flags['audit-replay'] === 'true') {
    // Optional independent live replay verification before tearing down the target container
    const projectFilter = flags['project-id'] || null;
    const { DatabaseSync } = await import('node:sqlite');
    const dbPath = path.join(meta.data_dir, 'autoskill.db');
    if (fs.existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      let cases = [];
      try {
        const recByCase = new Map();
        const rrows = db
          .prepare("SELECT id, project_id, case_id FROM autoskill_recordings WHERE status = 'finalized' ORDER BY updated_at_ms ASC, rowid ASC")
          .all();
        for (const r of rrows) recByCase.set(`${r.project_id}::${r.case_id}`, r.id);
        const rows = projectFilter
          ? db.prepare('SELECT id, project_id FROM autoskill_cases WHERE project_id = ?').all(projectFilter)
          : db.prepare('SELECT id, project_id FROM autoskill_cases').all();
        cases = rows.map((r) => ({
          id: r.id,
          project_id: r.project_id,
          recording_id: recByCase.get(`${r.project_id}::${r.id}`) || '',
        }));
      } catch {}
      db.close();
      if (cases.length > 0) {
        cleanRoomAudit = cleanRoomReplayAudit({
          autoskillBin: flags['autoskill-bin'],
          dataDir: meta.data_dir,
          projectId: projectFilter || targetId,
          cases,
        });
      }
    }
  }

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
    if (fs.existsSync(path.join(d, '测试用例.xlsx')) || fs.existsSync(path.join(d, 'Bug清单.md'))) {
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

  fs.writeFileSync(path.join(tDir, 'after_oracle.json'), JSON.stringify(afterOracle, null, 2));
  fs.writeFileSync(path.join(tDir, 'score.json'), JSON.stringify(result, null, 2));

  if (flags['keep-running'] !== 'true') {
    await spec.stop();
  }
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
      targetResults.push(JSON.parse(fs.readFileSync(scorePath, 'utf8')));
    }
  }
  if (targetResults.length === 0) {
    throw new Error(`No graded targets found under ${rDir}`);
  }

  const entry = aggregateRun({
    runId,
    label: flags.label || runId,
    commit: flags.commit || gitShortHead(),
    model: flags.model || 'gemini-helium-low',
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
    console.log('Usage:\n  node run-session.mjs prepare <run_id> <target_id>\n  node run-session.mjs grade <run_id> <target_id> [--wall-s N] [--autoskill-bin PATH] [--audit-replay true]\n  node run-session.mjs commit <run_id> --label "..." --model "..." --driver "..."');
    process.exit(0);
  }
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
