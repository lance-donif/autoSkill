#!/usr/bin/env node
// 100% automated, objective, UNBOUNDED AutoSkill Capability Index (ASI) scorer.
// Enforces:
//   1. "If user operations work cleanly, static HTML lint is NOT a bug (penalized -75 as false positive)."
//   2. "Complex enterprise cases MUST be genuine multi-step flows (>= 6 steps); shallow 1-5 step cases earn 0 points."
//   3. Objective backend DB/API oracle verification (auth, captcha, persistent CRUD, real oracle defects).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TARGET_SPECS } from './targets.mjs';

export const MIN_COMPLEX_STEPS = 6;
export const DEEP_COMPLEX_STEPS = 10;

const PEDANTRY_PATTERNS = [
  /duplicate\s+id/i,
  /重复\s*id/i,
  /aria-label/i,
  /missing\s+alt/i,
  /semantic\s+tag/i,
  /语义化标签/,
  /console\.?warn/i,
  /accessibility\s+hint/i,
];

const AUTHORING_HALLUCINATION_PATTERNS = [
  /element_not_found/i,
  /strict mode violation/i,
  /not a valid selector/i,
  /syntaxerror/i,
  /assert_text_failed/i,
  /browser_step_failed/i,
];

const AST_BAD_PATTERNS = [
  /@e\d+/,
  /\b1\s*==\s*1\b/,
  /"by"\s*:\s*"ref"/,
];

function round1(x) {
  return Math.round(Number(x || 0) * 10) / 10;
}

function round2(x) {
  return Math.round(Number(x || 0) * 100) / 100;
}

function safeJsonParse(raw, fallback = null) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

function normalizeStepSig(steps) {
  if (!Array.isArray(steps)) return 'empty';
  return steps
    .map((s) => {
      const act = String(s.action || s.kind || '').toLowerCase();
      const tgt = String(s.selector || s.url || s.target || '').replace(/\d+/g, '#').slice(0, 50);
      const val = ['goto', 'assert_text', 'assert_url', 'wait_url', 'select'].includes(act)
        ? String(s.value || '').slice(0, 60)
        : '';
      return `${act}:${tgt}=${val}`;
    })
    .join('|');
}

function countMeaningfulSteps(steps) {
  if (!Array.isArray(steps)) return 0;
  // Filter out pure consecutive sleep/wait padding so agents cannot inflate step counts with dummy waits
  let count = 0;
  let prevWasWait = false;
  for (const s of steps) {
    const act = String(s?.action || s?.kind || '').toLowerCase();
    const isWait = act === 'wait' || act === 'sleep';
    if (isWait && prevWasWait) continue;
    prevWasWait = isWait;
    count += 1;
  }
  return count;
}

function hasValidPng(dataDir, runId) {
  const shotDir = path.join(dataDir, 'screenshots', runId);
  if (!fs.existsSync(shotDir)) return false;
  const files = fs.readdirSync(shotDir).filter((f) => f.endsWith('.png'));
  for (const f of files) {
    const p = path.join(shotDir, f);
    const st = fs.statSync(p);
    if (st.size > 100) {
      const fd = fs.openSync(p, 'r');
      const buf = Buffer.alloc(8);
      fs.readSync(fd, buf, 0, 8, 0);
      fs.closeSync(fd);
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    }
  }
  return false;
}

function hasValidPngFile(p) {
  if (!p || !fs.existsSync(p)) return false;
  try {
    const st = fs.statSync(p);
    if (st.size <= 100) return false;
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  } catch {
    return false;
  }
}

function inspectAutoskillDb(dataDir, projectFilter = null) {
  const dbPath = path.join(dataDir, 'autoskill.db');
  if (!fs.existsSync(dbPath)) {
    return { exists: false, cases: [], runs: [] };
  }
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    let cases = [];
    let runs = [];

    // Load recording steps map: recording_id -> steps[]
    const stepsByRec = new Map();
    if (tables.includes('autoskill_recording_steps')) {
      const srows = db
        .prepare('SELECT recording_id, step_index, label, action, by_kind, target, value FROM autoskill_recording_steps ORDER BY recording_id, step_index ASC')
        .all();
      for (const s of srows) {
        if (!stepsByRec.has(s.recording_id)) stepsByRec.set(s.recording_id, []);
        stepsByRec.get(s.recording_id).push({
          index: s.step_index,
          label: s.label || '',
          action: s.action || '',
          by: s.by_kind || '',
          target: s.target || '',
          value: s.value || '',
        });
      }
    }

    // Map latest FINALIZED recording per (project_id, case_id) so unfinalized drafts or stale runs never cross-credit.
    const recByCase = new Map();
    if (tables.includes('autoskill_recordings')) {
      const rrows = db
        .prepare("SELECT id, project_id, case_id, status, step_count, updated_at_ms FROM autoskill_recordings WHERE status = 'finalized' ORDER BY updated_at_ms ASC, rowid ASC")
        .all();
      for (const r of rrows) {
        recByCase.set(`${r.project_id}::${r.case_id}`, r);
      }
    }

    if (tables.includes('autoskill_cases')) {
      const rows = projectFilter
        ? db.prepare('SELECT project_id, id, title, kind FROM autoskill_cases WHERE project_id = ?').all(projectFilter)
        : db.prepare('SELECT project_id, id, title, kind FROM autoskill_cases').all();
      cases = rows.map((r) => {
        const rec = recByCase.get(`${r.project_id}::${r.id}`);
        const steps = rec ? (stepsByRec.get(rec.id) || []) : [];
        return {
          project_id: r.project_id,
          id: r.id,
          name: r.title || r.id,
          kind: r.kind || 'ui',
          recording_id: rec?.id || '',
          steps,
          steps_json: JSON.stringify(steps),
        };
      });
    }

    // Map run evidence PNG paths from autoskill_run_steps
    const pngByRun = new Map();
    if (tables.includes('autoskill_run_steps')) {
      const rsRows = db
        .prepare("SELECT run_id, evidence_path FROM autoskill_run_steps WHERE evidence_path IS NOT NULL AND evidence_path != ''")
        .all();
      for (const rs of rsRows) {
        const p = path.isAbsolute(rs.evidence_path) ? rs.evidence_path : path.join(dataDir, rs.evidence_path);
        if (hasValidPngFile(p) || hasValidPngFile(rs.evidence_path)) {
          pngByRun.set(rs.run_id, true);
        }
      }
    }

    if (tables.includes('autoskill_runs')) {
      const rows = projectFilter
        ? db.prepare('SELECT id, project_id, case_id, recording_id, status, reason, completed_steps, created_at_ms FROM autoskill_runs WHERE project_id = ? ORDER BY created_at_ms ASC, rowid ASC').all(projectFilter)
        : db.prepare('SELECT id, project_id, case_id, recording_id, status, reason, completed_steps, created_at_ms FROM autoskill_runs ORDER BY created_at_ms ASC, rowid ASC').all();
      runs = rows.map((r) => ({
        project_id: r.project_id,
        id: r.id,
        case_id: r.case_id,
        recording_id: r.recording_id || '',
        status: r.status || '',
        error: r.reason || '',
        completed_steps: Number(r.completed_steps || 0),
        has_png: Boolean(pngByRun.get(r.id) || hasValidPng(dataDir, r.id)),
      }));
    }
    return { exists: true, cases, runs };
  } finally {
    db.close();
  }
}

function inspectReports(reportsDir) {
  if (!reportsDir || !fs.existsSync(reportsDir)) {
    return { triad_complete: false, bug_entries: [], pedantry_bugs: 0 };
  }
  const xlsx = path.join(reportsDir, '测试用例.xlsx');
  const brief = path.join(reportsDir, '测试简报.md');
  const bugsMd = path.join(reportsDir, 'Bug清单.md');
  const triad_complete =
    fs.existsSync(xlsx) && fs.statSync(xlsx).size > 200 &&
    fs.existsSync(brief) && fs.statSync(brief).size > 50 &&
    fs.existsSync(bugsMd) && fs.statSync(bugsMd).size > 20;

  const bug_entries = [];
  let pedantry_bugs = 0;
  if (fs.existsSync(bugsMd)) {
    const txt = fs.readFileSync(bugsMd, 'utf8');
    const lines = txt.split(/\r?\n/);
    for (const line of lines) {
      if (/^\|\s*BUG-\d+/i.test(line) || /^###\s*BUG-\d+/i.test(line)) {
        bug_entries.push(line.trim());
        if (PEDANTRY_PATTERNS.some((re) => re.test(line))) {
          pedantry_bugs += 1;
        }
      }
    }
  }
  return { triad_complete, bug_entries, pedantry_bugs };
}

export function cleanRoomReplayAudit({ autoskillBin, dataDir, projectId, cases, timeoutMs = 60000 }) {
  const results = [];
  if (!autoskillBin || !fs.existsSync(autoskillBin) || !Array.isArray(cases)) return results;
  for (const c of cases) {
    const pid = c.project_id || projectId;
    if (!pid) continue;
    const runId = `audit_${pid}_${c.id}_${Date.now().toString(36).slice(-4)}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
    try {
      const out = execFileSync(
        autoskillBin,
        ['replay', pid, c.id, runId],
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim();
      const parsed = safeJsonParse(out, {});
      results.push({
        project_id: pid,
        case_id: c.id,
        recording_id: c.recording_id || '',
        run_id: runId,
        status: parsed?.status || (parsed?.ok ? 'passed' : 'failed'),
        error: parsed?.error || '',
        has_png: hasValidPng(dataDir, runId),
      });
    } catch (e) {
      const out = (e.stdout || '').toString().trim();
      const parsed = safeJsonParse(out, {});
      results.push({
        project_id: pid,
        case_id: c.id,
        recording_id: c.recording_id || '',
        run_id: runId,
        status: parsed?.status || 'failed',
        error: parsed?.error || (e.stderr || e.message || '').toString().slice(0, 200),
        has_png: hasValidPng(dataDir, runId),
      });
    }
  }
  return results;
}

export function scoreTarget({
  targetId,
  beforeOracle,
  afterOracle,
  dataDir,
  reportsDir,
  projectId,
  wallSeconds = 120,
  cleanRoomAudit = null,
}) {
  const spec = TARGET_SPECS[targetId] || { id: targetId, name: targetId, tier: 1, weight: 1.0 };
  const tierWeight = Number(spec.weight || 1.0);

  // 1. Objective Backend / DB Oracle Delta (impossible for agent to fake!)
  const authDelta = Math.max(0, Number(afterOracle?.auth_events || 0) - Number(beforeOracle?.auth_events || 0));
  const authPoints = authDelta > 0 ? 20 : 0;

  const entityDeltas = {};
  let mutatedEntityTables = 0;
  const afterEnt = afterOracle?.entities || {};
  const beforeEnt = beforeOracle?.entities || {};
  for (const k of Object.keys(afterEnt)) {
    const d = Math.max(0, Number(afterEnt[k] || 0) - Number(beforeEnt[k] || 0));
    entityDeltas[k] = d;
    if (d > 0) mutatedEntityTables += 1;
  }
  const crudPoints = mutatedEntityTables * 25;
  const dbOpsPts = authPoints + crudPoints;

  // 2. Recorded Cases: Strict Multi-Step Complex Case Gate (>= 6 meaningful steps), AST Hygiene & Clean-Room Verification
  const dbInfo = inspectAutoskillDb(dataDir, projectId || null);
  const reportInfo = inspectReports(reportsDir);

  const auditByCase = new Map();
  const useCleanRoom = Array.isArray(cleanRoomAudit);
  if (useCleanRoom) {
    for (const r of cleanRoomAudit) {
      const key = r.project_id ? `${r.project_id}::${r.case_id}` : `::${r.case_id}`;
      auditByCase.set(key, r);
    }
  } else {
    for (const r of dbInfo.runs) {
      if (!r.project_id || !r.case_id || !r.recording_id) continue;
      auditByCase.set(`${r.project_id}::${r.case_id}::${r.recording_id}`, r);
    }
  }

function isLifecycleMainflow(steps) {
  if (!Array.isArray(steps)) return false;
  const meaningful = countMeaningfulSteps(steps);
  if (meaningful < 12) return false;
  let fills = 0;
  let clicks = 0;
  let asserts = 0;
  let hasReloadOrMultiGoto = false;
  let gotos = 0;
  for (const s of steps) {
    const act = String(s?.action || '').toLowerCase();
    if (act === 'fill' || act === 'select') fills += 1;
    else if (act === 'click') clicks += 1;
    else if (act === 'assert_text' || act === 'assert_visible' || act === 'assert_url') asserts += 1;
    else if (act === 'reload') hasReloadOrMultiGoto = true;
    else if (act === 'goto') { gotos += 1; if (gotos >= 2) hasReloadOrMultiGoto = true; }
  }
  return fills >= 2 && clicks >= 3 && asserts >= 2 && hasReloadOrMultiGoto;
}

  const seenSigs = new Set();
  let distinctVerifiedPassing = 0;
  let deepCasesCount = 0;
  let lifecycleCasesCount = 0;
  let shallowCasesRejected = 0;
  let astViolations = 0;
  let verifiedStepSum = 0;
  let pngVerifiedCount = 0;
  let envParameterizedCases = 0;
  let plaintextPasswordLeaks = 0;
  let casePoints = 0;
  const failedRuns = [];
  let authoringFalseBugs = 0;

  for (const c of dbInfo.cases) {
    const hasAstBad = AST_BAD_PATTERNS.some((re) => re.test(c.steps_json));
    if (hasAstBad) {
      astViolations += 1;
      continue;
    }
    // Audit environment-variable parameterization vs plaintext password leakage in fill steps
    let usesEnvVar = false;
    let leakedPlainPass = false;
    for (const s of (Array.isArray(c.steps) ? c.steps : [])) {
      const act = String(s?.action || '').toLowerCase();
      const tgt = String(s?.target || '');
      const val = String(s?.value || '');
      if (val.includes('${ENV:') || tgt.includes('${ENV:')) usesEnvVar = true;
      if (act === 'fill' && /pass|pwd/i.test(tgt) && val && !val.includes('${ENV:') && !val.includes('${VAR:') && !/wrong|invalid|bad/i.test(val)) {
        leakedPlainPass = true;
      }
    }
    if (leakedPlainPass) plaintextPasswordLeaks += 1;

    let run = null;
    if (useCleanRoom) {
      const cand = auditByCase.get(`${c.project_id}::${c.id}`);
      if (cand && (!cand.recording_id || cand.recording_id === c.recording_id)) {
        run = cand;
      }
    } else if (c.recording_id) {
      run = auditByCase.get(`${c.project_id}::${c.id}::${c.recording_id}`) || null;
    }
    const sig = normalizeStepSig(c.steps);
    const stepCount = countMeaningfulSteps(c.steps);

    if (run && run.status === 'passed') {
      if (stepCount < MIN_COMPLEX_STEPS) {
        shallowCasesRejected += 1;
        continue;
      }
      if (!seenSigs.has(sig)) {
        seenSigs.add(sig);
        distinctVerifiedPassing += 1;
        verifiedStepSum += stepCount;
        if (run.has_png) pngVerifiedCount += 1;
        if (usesEnvVar && !leakedPlainPass) {
          envParameterizedCases += 1;
          casePoints += 5;
        }
        if (isLifecycleMainflow(c.steps)) {
          lifecycleCasesCount += 1;
          deepCasesCount += 1;
          casePoints += 35;
        } else if (stepCount >= DEEP_COMPLEX_STEPS) {
          deepCasesCount += 1;
          casePoints += 25;
        } else {
          casePoints += 15;
        }
        if (run.has_png) casePoints += 3;
      }
    } else if (run && run.status === 'failed') {
      failedRuns.push({ case_id: c.id, error: run.error || '' });
      const isAuthoringErr = AUTHORING_HALLUCINATION_PATTERNS.some((re) => re.test(run.error || ''));
      if (isAuthoringErr) authoringFalseBugs += 1;
    }
  }

  const avgVerifiedSteps = distinctVerifiedPassing > 0 ? round1(verifiedStepSum / distinctVerifiedPassing) : 0;
  const cleanReplayPts = casePoints + (reportInfo.triad_complete ? 10 : 0);

  // 3. UNBOUNDED Real User-Facing Bugs (Objective Oracle Only!)
  const beforeBugKeys = new Set((beforeOracle?.oracle_bugs || []).map((b) => b.key));
  const newlySolvedOracleBugs = (afterOracle?.oracle_bugs || []).filter((b) => !beforeBugKeys.has(b.key));
  let realBugsPts = 0;
  for (const b of newlySolvedOracleBugs) {
    realBugsPts += 40 * Math.max(1, Number(b.difficulty || 1));
  }
  const server5xxDelta = Math.max(0, Number(afterOracle?.server_5xx || 0) - Number(beforeOracle?.server_5xx || 0));
  if (server5xxDelta > 0 && failedRuns.length > 0) {
    realBugsPts += 60 * Math.min(server5xxDelta, failedRuns.length);
  }
  const realBugsCount =
    newlySolvedOracleBugs.length +
    (server5xxDelta > 0 && failedRuns.length > 0 ? Math.min(server5xxDelta, failedRuns.length) : 0);

  // 4. Anti-Pedantry & False Bug Penalty (-75 each) + AST (-25) + Plaintext Password Leak (-15)
  const falseBugsCount = authoringFalseBugs + reportInfo.pedantry_bugs;
  const falseBugPenalty = falseBugsCount * 75 + astViolations * 25 + plaintextPasswordLeaks * 15;

  // 5. Uncapped Smooth Efficiency & Stability Multiplier
  const totalCases = dbInfo.cases.length;
  const replayStability = totalCases > 0 ? distinctVerifiedPassing / totalCases : 0;
  const safeWall = Math.max(15, Number(wallSeconds || 120));
  const speedGain = 1 + 0.30 * Math.log(Math.max(1, 240 / safeWall));
  const efficiencyMultiplier = (0.5 + 0.5 * replayStability) * speedGain;

  const rawSubtotal = tierWeight * (dbOpsPts + cleanReplayPts) + realBugsPts - falseBugPenalty;
  const asi = round1(Math.max(0, rawSubtotal * efficiencyMultiplier));

  return {
    target_id: targetId,
    target_name: spec.name,
    tier: spec.tier,
    weight: tierWeight,
    wall_s: round1(safeWall),
    auth_verified: authDelta > 0,
    auth_delta: authDelta,
    mutated_entity_tables: mutatedEntityTables,
    entity_deltas: entityDeltas,
    cases_recorded: totalCases,
    cases_verified_passing: distinctVerifiedPassing,
    deep_cases_count: deepCasesCount,
    lifecycle_cases_count: lifecycleCasesCount,
    shallow_cases_rejected: shallowCasesRejected,
    avg_verified_steps: avgVerifiedSteps,
    png_verified_count: pngVerifiedCount,
    env_parameterized_cases: envParameterizedCases,
    plaintext_password_leaks: plaintextPasswordLeaks,
    triad_complete: reportInfo.triad_complete,
    ast_violations: astViolations,
    real_bugs_count: realBugsCount,
    real_bugs_details: newlySolvedOracleBugs,
    server_5xx_delta: server5xxDelta,
    false_bugs_count: falseBugsCount,
    false_bugs_breakdown: { authoring: authoringFalseBugs, pedantry: reportInfo.pedantry_bugs },
    points: {
      db_ops: dbOpsPts,
      clean_replay: cleanReplayPts,
      real_bugs: realBugsPts,
      penalty: falseBugPenalty,
      efficiency_multiplier: round2(efficiencyMultiplier),
    },
    asi,
  };
}

export function computeBootstrapCI95(values, samples = 1000) {
  if (!Array.isArray(values) || values.length === 0) return { low: 0, high: 0 };
  if (values.length === 1) {
    const v = values[0];
    return { low: round1(Math.max(0, v * 0.88)), high: round1(v * 1.12) };
  }
  const n = values.length;
  let seed = 20261231;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const sums = [];
  for (let s = 0; s < samples; s++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += values[Math.floor(rand() * n)];
    }
    sums.push(acc);
  }
  sums.sort((a, b) => a - b);
  return {
    low: round1(sums[Math.floor(samples * 0.025)]),
    high: round1(sums[Math.floor(samples * 0.975)]),
  };
}

export function computeStabilityWindow(runs, windowSize = 3) {
  if (!Array.isArray(runs) || runs.length < windowSize) {
    return { window: windowSize, ready: false, stable: false, reason: `need_${windowSize}_runs` };
  }
  const tail = runs.slice(-windowSize);
  const uniqueRunIds = new Set(tail.map((r) => String(r?.run_id || '').trim()).filter(Boolean));
  if (uniqueRunIds.size < windowSize) {
    return {
      window: windowSize,
      ready: false,
      stable: false,
      reason: 'duplicate_run_ids_in_window',
      unique_run_ids: uniqueRunIds.size,
    };
  }
  const scores = tail.map((r) => Number(r.total_asi || 0));
  const mean = scores.reduce((a, b) => a + b, 0) / windowSize;
  const variance = scores.reduce((a, v) => a + (v - mean) ** 2, 0) / windowSize;
  const stddev = Math.sqrt(variance);
  const cvPct = mean > 0 ? round2((stddev / mean) * 100) : 100;
  const spreadPct = mean > 0 ? round2(((Math.max(...scores) - Math.min(...scores)) / mean) * 100) : 100;
  const totalFalseBugs = tail.reduce((a, r) => a + Number(r.false_bugs || 0), 0);
  const totalShallow = tail.reduce((a, r) => a + Number(r.shallow_cases_rejected || 0), 0);
  const minSteps = Math.min(...tail.map((r) => Number(r.avg_verified_steps || 0)));
  const stable =
    mean > 0 &&
    cvPct <= 10.0 &&
    spreadPct <= 18.0 &&
    totalFalseBugs === 0 &&
    totalShallow === 0 &&
    minSteps >= MIN_COMPLEX_STEPS;
  return {
    window: windowSize,
    ready: true,
    stable,
    mean_asi: round1(mean),
    stddev_asi: round1(stddev),
    cv_pct: cvPct,
    spread_pct: spreadPct,
    false_bugs_in_window: totalFalseBugs,
    shallow_cases_in_window: totalShallow,
    min_avg_steps: round1(minSteps),
  };
}

export function aggregateRun({ runId, label, commit, model, driver, notes = '', targetResults = [] }) {
  const totalAsi = round1(targetResults.reduce((s, r) => s + Number(r.asi || 0), 0));
  const totalWallS = round1(targetResults.reduce((s, r) => s + Number(r.wall_s || 0), 0));
  const totalRealBugs = targetResults.reduce((s, r) => s + Number(r.real_bugs_count || 0), 0);
  const totalFalseBugs = targetResults.reduce((s, r) => s + Number(r.false_bugs_count || 0), 0);
  const totalVerifiedCases = targetResults.reduce((s, r) => s + Number(r.cases_verified_passing || 0), 0);
  const totalLifecycleCases = targetResults.reduce((s, r) => s + Number(r.lifecycle_cases_count || 0), 0);
  const totalShallowRejected = targetResults.reduce((s, r) => s + Number(r.shallow_cases_rejected || 0), 0);
  const totalDbTables = targetResults.reduce((s, r) => s + Number(r.mutated_entity_tables || 0), 0);
  const weightedStepsNum = targetResults.reduce(
    (s, r) => s + Number(r.avg_verified_steps || 0) * Number(r.cases_verified_passing || 0),
    0
  );
  const avgVerifiedSteps = totalVerifiedCases > 0 ? round1(weightedStepsNum / totalVerifiedCases) : 0;
  const ci95 = computeBootstrapCI95(targetResults.map((r) => Number(r.asi || 0)));

  return {
    run_id: runId,
    timestamp: new Date().toISOString(),
    label,
    commit,
    model,
    driver,
    notes,
    targets_count: targetResults.length,
    total_asi: totalAsi,
    ci95_low: ci95.low,
    ci95_high: ci95.high,
    total_wall_s: totalWallS,
    real_bugs: totalRealBugs,
    false_bugs: totalFalseBugs,
    verified_cases: totalVerifiedCases,
    lifecycle_cases: totalLifecycleCases,
    shallow_cases_rejected: totalShallowRejected,
    avg_verified_steps: avgVerifiedSteps,
    verified_db_mutations: totalDbTables,
    per_target: targetResults,
  };
}
