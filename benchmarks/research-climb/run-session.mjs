#!/usr/bin/env node
// Session orchestrator for AutoSkill Research Climb:
//   prepare <run_id> <target_id>   -> starts fresh container, captures beforeOracle, creates isolated data/report dirs
//   grade   <run_id> <target_id>   -> captures afterOracle, runs independent clean-room audit, writes target score JSON, stops container
//   commit  <run_id> --label ... --model ... --driver ... [--notes ...] -> aggregates all graded targets, appends history.jsonl, renders SVG + HTML dashboard
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reportTriad, readAutoskillDb, verifyExport, verifyStoredReplay, writeAsiResult } from '../audit.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_SPECS, ALL_TARGET_IDS } from './targets.mjs';
import { scoreTarget, cleanRoomReplayAudit, aggregateRun } from './score.mjs';
import { loadHistory, renderAll } from './render-chart.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RUNS_DIR = path.join(__dirname, 'runs');
const HISTORY_PATH = path.join(__dirname, 'history.jsonl');
const TRUSTED_DIR = process.env.ASIV2_TRUSTED_DIR || process.env.AUTOSKILL_GRADER_DIR || path.join(os.homedir(), '.local', 'share', 'autoskill-grader');
const SEAL_KEY_PATH = path.join(TRUSTED_DIR, 'seal.key');
const SESSIONS_SEAL_DIR = path.join(TRUSTED_DIR, 'climb-sessions');
const ATTEMPTS_PATH = process.env.AUTOSKILL_CLIMB_ATTEMPTS || path.join(TRUSTED_DIR, 'climb-attempts.jsonl');
const GENESIS_HASH = '0'.repeat(64);

// Note: On a single-UID host without OS container/UID separation, moving seals and
// keys to a 0700/0600 grader directory outside the workspace prevents accidental/agent
// session edits, but full tamper-proofing still requires OS-level sandbox isolation.
function ensureTrustedKey() {
  fs.mkdirSync(TRUSTED_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(SEAL_KEY_PATH)) {
    fs.writeFileSync(SEAL_KEY_PATH, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return fs.readFileSync(SEAL_KEY_PATH, 'utf8').trim();
}

function hmacHex(payload) {
  return createHmac('sha256', ensureTrustedKey()).update(payload).digest('hex');
}

function verifyHmacHex(payload, expectedHex) {
  if (typeof expectedHex !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const actual = Buffer.from(hmacHex(payload), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sealFilePath(runId, targetId, name) {
  fs.mkdirSync(SESSIONS_SEAL_DIR, { recursive: true, mode: 0o700 });
  return path.join(SESSIONS_SEAL_DIR, `${runId}__${targetId}__${name}.seal`);
}

function writeSeal(runId, targetId, name, data) {
  const digest = hmacHex(JSON.stringify(data));
  fs.writeFileSync(sealFilePath(runId, targetId, name), digest, { mode: 0o600 });
}

function verifySeal(runId, targetId, name, data) {
  const p = sealFilePath(runId, targetId, name);
  if (!fs.existsSync(p)) throw new Error(`Missing integrity seal for ${name} (${runId}/${targetId})`);
  const expected = fs.readFileSync(p, 'utf8').trim();
  if (!verifyHmacHex(JSON.stringify(data), expected)) {
    throw new Error(`Integrity seal mismatch for ${name} (${runId}/${targetId})`);
  }
}

function computeAttemptHash(entry) {
  const { entry_hash: _omit, ...body } = entry;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function readAttempts() {
  if (!fs.existsSync(ATTEMPTS_PATH)) return [];
  const rows = fs.readFileSync(ATTEMPTS_PATH, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  let prev = GENESIS_HASH;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].prev_hash !== prev || rows[i].entry_hash !== computeAttemptHash(rows[i])) {
      throw new Error(`Attempt ledger hash chain broken at line ${i + 1}`);
    }
    prev = rows[i].entry_hash;
  }
  return rows;
}

function appendAttempt(record) {
  fs.mkdirSync(path.dirname(ATTEMPTS_PATH), { recursive: true, mode: 0o700 });
  const existing = readAttempts();
  const prevHash = existing.length ? existing.at(-1).entry_hash : GENESIS_HASH;
  const body = { prev_hash: prevHash, ts: new Date().toISOString(), ...record };
  const entry = { ...body, entry_hash: computeAttemptHash(body) };
  fs.appendFileSync(ATTEMPTS_PATH, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  return entry;
}

function reconcileAttemptsWithRuns(runId) {
  const attempts = readAttempts();
  if (fs.existsSync(RUNS_DIR)) {
    const knownRunIds = new Set(attempts.map((a) => a.run_id));
    for (const ent of fs.readdirSync(RUNS_DIR, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === runId && !knownRunIds.has(runId)) {
        throw new Error(`Unrecorded run directory detected (missing attempt ledger entry): ${ent.name}`);
      }
    }
  }
  const failedForRun = attempts.filter((a) => a.run_id === runId && (a.event === 'grade_failed' || a.event === 'prepare_failed'));
  if (failedForRun.length > 0) {
    throw new Error(`Run ${runId} has failed/aborted attempt(s) in ledger and cannot be committed as clean`);
  }
}

function gitShortHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', cwd: __dirname }).trim();
  } catch {
    return 'unknown';
  }
}

function isGitDirty() {
  try {
    return execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: REPO_ROOT }).trim().length > 0;
  } catch {
    return true;
  }
}

function computeSkillHash() {
  const h = createHash('sha256');
  const skillRoot = path.join(REPO_ROOT, 'autoSkill');
  const files = [];
  const skillMd = path.join(skillRoot, 'SKILL.md');
  if (fs.existsSync(skillMd)) files.push(skillMd);
  const refsDir = path.join(skillRoot, 'references');
  if (fs.existsSync(refsDir)) {
    for (const f of fs.readdirSync(refsDir).sort()) {
      if (f.endsWith('.md')) files.push(path.join(refsDir, f));
    }
  }
  for (const f of files) {
    h.update(path.relative(skillRoot, f));
    h.update('\0');
    h.update(fs.readFileSync(f));
    h.update('\0');
  }
  return files.length ? h.digest('hex') : 'unknown';
}

function computeFileHash(filePath) {
  try {
    if (!filePath || !fs.statSync(filePath).isFile()) return 'unknown';
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });

  let beforeOracle;
  try {
    await spec.start();
    beforeOracle = spec.oracleSnapshot();
  } catch (error) {
    appendAttempt({ event: 'prepare_failed', run_id: runId, target_id: targetId, error: String(error.message || error) });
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
  fs.writeFileSync(path.join(tDir, 'session.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
  writeSeal(runId, targetId, 'session', meta);
  appendAttempt({ event: 'prepared', run_id: runId, target_id: targetId, started_at_ms: meta.started_at_ms });
  // Never print raw before_oracle contents or secrets to stdout.
  console.log(JSON.stringify({
    run_id: meta.run_id,
    target_id: meta.target_id,
    url: meta.url,
    credentials: meta.credentials,
    data_dir: meta.data_dir,
    reports_dir: meta.reports_dir,
    started_at_ms: meta.started_at_ms,
    before_oracle_captured: true,
  }, null, 2));
}

function readSession(tDir, runId, targetId) {
  const meta = JSON.parse(fs.readFileSync(path.join(tDir, 'session.json'), 'utf8'));
  verifySeal(runId, targetId, 'session', meta);
  if (meta.run_id !== runId || meta.target_id !== targetId || meta.data_dir !== path.join(tDir, 'data') ||
      meta.reports_dir !== path.join(tDir, 'reports') || !Number.isSafeInteger(meta.started_at_ms) ||
      meta.started_at_ms <= 0 || meta.started_at_ms >= Date.now()) throw new Error('Invalid session for ' + targetId);
  return meta;
}

async function cmdGrade(runId, targetId, flags) {
  const spec = TARGET_SPECS[targetId];
  if (!ALL_TARGET_IDS.includes(targetId)) throw new Error(`Unknown target: ${targetId}`);
  const tDir = path.join(RUNS_DIR, runId, targetId);
  const meta = readSession(tDir, runId, targetId);
  if (['audit.json', 'score.json', 'score.rejected.json'].some((f) => fs.existsSync(path.join(tDir, f)))) {
    throw new Error('Already graded. Use a fresh run_id.');
  }
  if ('wall-s' in flags || ('audit-replay' in flags && flags['audit-replay'] !== 'true')) {
    throw new Error('Elapsed time is measured and independent audit is mandatory');
  }
  const bin = flags['autoskill-bin'];
  if (!bin || !fs.statSync(bin).isFile()) throw new Error('Required --autoskill-bin PATH');
  if (flags['project-id'] && readAutoskillDb(meta.data_dir).cases.some((c) => c.project_id !== flags['project-id'])) {
    throw new Error('A project filter cannot exclude recorded cases');
  }
  const build = computeFileHash(bin);
  if (spec.credentials.password) process.env.ASI_PASSWORD = spec.credentials.password;
  try {
    gradePreparedSession({ spec, meta, bin, build, tDir });
  } catch (error) {
    appendAttempt({ event: 'grade_failed', run_id: runId, target_id: targetId, error: String(error.message || error) });
    throw error;
  } finally {
    if (flags['keep-running'] !== 'true') await spec.stop();
  }
}

function gradePreparedSession({ spec, meta, bin, build, tDir }) {
  // Snapshot before replay so the grader's own writes cannot earn model credit.
  const afterOracle = spec.oracleSnapshot();
  const cleanRoomAudit = cleanRoomReplayAudit({
    autoskillBin: bin,
    dataDir: meta.data_dir,
    startedAtMs: meta.started_at_ms,
  });
  const audit = { completed_at_ms: Date.now(), attempts: cleanRoomAudit };
  fs.writeFileSync(path.join(tDir, 'audit.json'), JSON.stringify(audit, null, 2), { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(tDir, 'after_oracle.json'), JSON.stringify(afterOracle, null, 2), { flag: 'wx', mode: 0o600 });
  writeSeal(meta.run_id, meta.target_id, 'audit', audit);
  writeSeal(meta.run_id, meta.target_id, 'after_oracle', afterOracle);
  const result = rebuildScore(meta, audit, afterOracle, bin, build);
  writeAsiResult(path.join(tDir, 'score.json'), 'target', result, bin);
  appendAttempt({ event: 'graded', run_id: meta.run_id, target_id: meta.target_id, asi: result.asi, audit_complete: result.audit_complete });
  console.log(JSON.stringify(result, null, 2));
}

function rebuildScore(meta, audit, afterOracle, bin, build) {
  if (!Number.isSafeInteger(audit.completed_at_ms) || audit.completed_at_ms > Date.now()) throw new Error('Invalid audit time');
  const wallSeconds = (audit.completed_at_ms - meta.started_at_ms) / 1000;
  const dbInfo = readAutoskillDb(meta.data_dir);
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
    if (reportTriad(d, dbInfo)) {
      resolvedReportsDir = d;
      break;
    }
  }

  const result = scoreTarget({
    targetId: meta.target_id,
    beforeOracle: meta.before_oracle,
    afterOracle,
    dataDir: meta.data_dir,
    reportsDir: resolvedReportsDir,
    wallSeconds,
    cleanRoomAudit: audit.attempts,
  });

  const files = [...new Set(candidateDirs)].flatMap((dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(dir, f.name)));
  result.exports_verified = result.verified_deep_cases.some((c) =>
    files.some((f) => /\.m?js$/.test(f) && verifyExport(bin, meta.data_dir, c, 'playwright', f)) &&
    files.some((f) => f.endsWith('.py') && verifyExport(bin, meta.data_dir, c, 'selenium', f)));
  return { ...result, run_id: meta.run_id, build };
}

function recheckTarget(dir, runId, id, bin, build) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const meta = readSession(dir, runId, id);
  const audit = read('audit.json');
  const afterOracle = read('after_oracle.json');
  verifySeal(runId, id, 'audit', audit);
  verifySeal(runId, id, 'after_oracle', afterOracle);
  const cases = readAutoskillDb(meta.data_dir).cases;
  for (const a of audit.attempts) {
    const c = cases.find((item) => item.project_id === a.project_id && item.id === a.case_id);
    const checked = c && verifyStoredReplay(meta.data_dir, c, a.run_id, a.exit, a, { startedAtMs: meta.started_at_ms });
    if (!checked || checked.status === 'invalid' || !isDeepStrictEqual(JSON.parse(JSON.stringify(checked)), a)) {
      throw new Error('Changed or missing replay evidence for ' + id);
    }
  }
  const rebuilt = rebuildScore(meta, audit, afterOracle, bin, build);
  if (!isDeepStrictEqual(rebuilt, read('score.json'))) throw new Error('Score or evidence changed for ' + id);
  return rebuilt;
}

async function cmdCommit(runId, flags) {
  const rDir = path.join(RUNS_DIR, runId);
  if (!fs.existsSync(rDir)) throw new Error(`Run dir not found: ${rDir}`);

  const bin = flags['autoskill-bin'];
  if (!bin || !fs.statSync(bin).isFile()) throw new Error('Required --autoskill-bin PATH');
  reconcileAttemptsWithRuns(runId);
  const build = computeFileHash(bin);
  const targetResults = ALL_TARGET_IDS.map((id) => recheckTarget(path.join(rDir, id), runId, id, bin, build));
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
    gitDirty: isGitDirty(),
    reasoningEffort: flags['reasoning-effort'] || 'unspecified',
    skillHash: computeSkillHash(),
    abBinHash: computeFileHash(flags['browser-cli-bin'] || process.env.AUTOSKILL_BROWSER_CLI_BIN || ''),
    replayBranchMode: 'off',
  });

  // Check the proposed ledger before writing, including cross-round evidence reuse.
  const lock = HISTORY_PATH + '.lock';
  const fd = fs.openSync(lock, 'wx');
  try {
    loadHistory(HISTORY_PATH, bin, entry);
    fs.appendFileSync(HISTORY_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
    appendAttempt({ event: 'committed', run_id: runId, total_asi: entry.total_asi });
    const rendered = renderAll({ historyPath: HISTORY_PATH, bin });
    console.log(JSON.stringify({ entry, rendered }, null, 2));
  } catch (error) {
    appendAttempt({ event: 'commit_rejected', run_id: runId, error: String(error.message || error) });
    throw error;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

async function main() {
  const [cmd, runId, arg3, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help') {
    console.log('Usage:\n  node run-session.mjs check-history --autoskill-bin PATH\n  node run-session.mjs prepare <run_id> <target_id>\n  node run-session.mjs grade <run_id> <target_id> --autoskill-bin PATH\n  node run-session.mjs commit <run_id> --autoskill-bin PATH --label "..." --model "..." --driver "..."');
    process.exit(0);
  }
  if (cmd === 'check-history') {
    const flags = parseFlags([runId, arg3, ...rest].filter(Boolean));
    const bin = flags['autoskill-bin'] ?? process.env.AUTOSKILL_BLOOD_BIN;
    if (!bin || !fs.statSync(bin).isFile()) throw new Error('Required --autoskill-bin PATH or AUTOSKILL_BLOOD_BIN');
    console.log('ASI history checked / ' + loadHistory(HISTORY_PATH, bin).length + ' rounds');
    return;
  }
  if (!runId || runId.length > 64 || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(runId)) throw new Error('Invalid run_id');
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
