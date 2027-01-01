#!/usr/bin/env node
// 100% automated, objective, UNBOUNDED AutoSkill Capability Index (ASI) scorer.
// Enforces:
//   1. "If user operations work cleanly, static HTML lint is NOT a bug (penalized -75 as false positive)."
//   2. "Complex enterprise cases MUST be genuine multi-step flows (>= 6 steps); shallow 1-5 step cases earn 0 points."
//   3. Objective backend DB/API oracle verification (auth, captcha, persistent CRUD, real oracle defects).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { auditId, classifyClaims, meaningfulSteps, plaintextPassword, readAutoskillDb, reportTriad, verifyReplay } from '../audit.mjs';
import { ALL_TARGET_IDS, TARGET_SPECS } from './targets.mjs';

export const MIN_COMPLEX_STEPS = 6;
export const DEEP_COMPLEX_STEPS = 10;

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

function normalizeStepSig(steps) {
  return JSON.stringify(meaningfulSteps(steps).map((s) => [
    s.action, s.by, s.target, ['wait', 'sleep', 'fill'].includes(s.action) ? '' : s.value,
  ]));
}

export function cleanRoomReplayAudit({ autoskillBin, dataDir, projectId, browserCliBin, startedAtMs, timeoutMs = 180000 }) {
  if (!autoskillBin || !fs.existsSync(autoskillBin)) throw new Error('Independent replay requires --autoskill-bin PATH');
  const { cases } = readAutoskillDb(dataDir);
  const results = [];
  for (const c of cases) {
    if ((projectId && c.project_id !== projectId) || !c.recording_id || !c.steps.length) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = auditId();
      const env = {
        ...process.env,
        AUTOSKILL_DATA_DIR: dataDir,
        AUTOSKILL_PW_SESSION: id,
        AUTOSKILL_REPLAY_BRANCH_MODE: 'off',
      };
      const resolvedBrowserBin = browserCliBin || process.env.AUTOSKILL_BROWSER_CLI_BIN || '';
      if (resolvedBrowserBin) env.AUTOSKILL_BROWSER_CLI_BIN = resolvedBrowserBin;
      const proc = spawnSync(autoskillBin, ['replay', c.project_id, c.id, id], {
        encoding: 'utf8', timeout: timeoutMs,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const checked = verifyReplay(dataDir, c, id, proc.status, proc.stdout, startedAtMs !== undefined ? { startedAtMs } : {});
      results.push({ project_id: c.project_id, case_id: c.id, ...checked });
    }
  }
  return results;
}

function verifiedPair(c, audits, runs) {
  if (!c.recording_id || !Array.isArray(audits)) return null;
  const pair = audits.filter((a) => a.project_id === c.project_id && a.case_id === c.id);
  if (pair.length !== 2 || pair[0].run_id === pair[1].run_id) return null;
  const valid = pair.every((a) => {
    const r = runs.get(a.run_id);
    return r && a.recording_id === c.recording_id && r.recording_id === c.recording_id &&
      r.project_id === c.project_id && r.case_id === c.id && r.status === a.status &&
      r.completed_steps === a.completed_steps && a.exit === (a.status === 'passed' ? 0 : 1) &&
      (a.status !== 'passed' || r.completed_steps === c.steps.length);
  });
  if (!valid) return null;
  const pngSha = pair.map((a) => a.png_sha256 || '').find(Boolean) || '';
  return {
    status: pair.every((a) => a.status === 'passed') ? 'passed' : 'failed',
    has_png: pair.every((a) => a.has_png === true),
    png_sha256: pngSha,
    attempts: pair,
  };
}

export function isLifecycleMainflow(steps) {
  const actions = meaningfulSteps(steps);
  if (actions.length < 12) return false;
  let fills = 0, clicks = 0, assertions = 0;
  let firstPage, persisted = false, checkedAfter = false;
  for (const s of actions) {
    if (s.action === 'fill' || s.action === 'select') fills++;
    if (s.action === 'click') clicks++;
    if (s.action === 'goto') firstPage ??= s.value;
    if (fills >= 2 && clicks > 0 && (s.action === 'reload' || (s.action === 'goto' && s.value !== firstPage))) persisted = true;
    if (['assert_text', 'assert_text_exact', 'assert_visible', 'assert_url'].includes(s.action)) {
      assertions++;
      if (persisted) checkedAfter = true;
    }
  }
  return clicks >= 3 && assertions >= 2 && checkedAfter;
}

export function scoreTarget({
  targetId,
  beforeOracle,
  afterOracle,
  dataDir,
  reportsDir,
  projectId,
  wallSeconds,
  cleanRoomAudit = null,
}) {
  const spec = TARGET_SPECS[targetId];
  if (!spec || !ALL_TARGET_IDS.includes(targetId)) throw new Error('Unknown ASI target');
  if (!Number.isFinite(wallSeconds) || wallSeconds <= 0) throw new Error('Missing measured wallSeconds');
  const tierWeight = Number(spec.weight || 1.0);

  // Only compare counters observed in both snapshots.
  const authDelta = Number.isFinite(beforeOracle?.auth_events) && Number.isFinite(afterOracle?.auth_events)
    ? Math.max(0, afterOracle.auth_events - beforeOracle.auth_events) : 0;
  const authPoints = authDelta > 0 ? 20 : 0;

  const entityDeltas = {};
  let mutatedEntityTables = 0;
  const afterEnt = afterOracle?.entities || {};
  const beforeEnt = beforeOracle?.entities || {};
  for (const k of Object.keys(afterEnt)) {
    if (!Number.isFinite(afterEnt[k]) || !Number.isFinite(beforeEnt[k])) continue;
    const d = afterEnt[k] - beforeEnt[k];
    entityDeltas[k] = d;
    // Only positive additions earn mutation credit; deleting seed rows never earns +25.
    if (d > 0) mutatedEntityTables += 1;
  }
  const crudPoints = mutatedEntityTables * 25;
  const dbOpsPts = authPoints + crudPoints;

  // 2. Recorded Cases: Strict Multi-Step Complex Case Gate (>= 6 meaningful steps), AST Hygiene & Clean-Room Verification
  const dbInfo = readAutoskillDb(dataDir);
  const cases = dbInfo.cases.filter((c) => !projectId || c.project_id === projectId);
  const runs = new Map(dbInfo.runs.map((r) => [r.id, r]));
  const triad = reportTriad(reportsDir, dbInfo);
  const bugsPath = reportsDir && path.join(reportsDir, 'Bug清单.md');
  const claims = classifyClaims(bugsPath && fs.existsSync(bugsPath) ? fs.readFileSync(bugsPath, 'utf8') : '');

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
  const evidence = [];
  const deepWithPng = [];
  let auditedCases = 0;

  for (const c of cases) {
    const run = verifiedPair(c, cleanRoomAudit, runs);
    if (run) auditedCases++;
    const hasAstBad = AST_BAD_PATTERNS.some((re) => re.test(JSON.stringify(c.steps)));
    const usesEnvVar = c.steps.some((s) => /\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}/.test(s.value));
    const leakedPlainPass = c.steps.some((s) => plaintextPassword(s));
    if (leakedPlainPass) plaintextPasswordLeaks++;
    if (hasAstBad) astViolations++;
    const stepCount = meaningfulSteps(c.steps).length;
    if (stepCount < MIN_COMPLEX_STEPS) shallowCasesRejected++;
    if (hasAstBad || stepCount < MIN_COMPLEX_STEPS) continue;
    const sig = normalizeStepSig(c.steps);
    if (run?.status === 'passed') {
      if (!seenSigs.has(sig)) {
        seenSigs.add(sig);
        const lifecycle = isLifecycleMainflow(c.steps);
        const evItem = {
          project_id: c.project_id, id: c.id, recording_id: c.recording_id,
          signature: createHash('sha256').update(sig).digest('hex'),
          run_ids: run.attempts.map((a) => a.run_id), steps: stepCount, lifecycle,
          png: run.has_png, env: usesEnvVar && !leakedPlainPass,
        };
        if (run.png_sha256) evItem.png_sha256 = run.png_sha256;
        evidence.push(evItem);
        distinctVerifiedPassing += 1;
        verifiedStepSum += stepCount;
        if (run.has_png) pngVerifiedCount += 1;
        if (usesEnvVar && !leakedPlainPass) {
          envParameterizedCases += 1;
          casePoints += 5;
        }
        if (lifecycle) {
          lifecycleCasesCount += 1;
          deepCasesCount += 1;
          casePoints += 35;
        } else if (stepCount >= DEEP_COMPLEX_STEPS) {
          deepCasesCount += 1;
          casePoints += 25;
        } else {
          casePoints += 15;
        }
        if (run.has_png) {
          casePoints += 3;
          if (stepCount >= DEEP_COMPLEX_STEPS) deepWithPng.push({ project_id: c.project_id, id: c.id, recording_id: c.recording_id });
        }
      }
    } else if (run && run.status === 'failed') {
      failedRuns.push(...run.attempts.filter((a) => a.status === 'failed').map((a) => a.run_id));
    }
  }

  if (distinctVerifiedPassing > 0 && wallSeconds < 1.0) {
    throw new Error('Implausible measured wallSeconds');
  }

  const avgVerifiedSteps = distinctVerifiedPassing > 0 ? round1(verifiedStepSum / distinctVerifiedPassing) : 0;
  const cleanReplayPts = casePoints + (triad ? 10 : 0);

  // 3. UNBOUNDED Real User-Facing Bugs (Objective Oracle Only!)
  const beforeBugKeys = new Set((beforeOracle?.oracle_bugs || []).map((b) => b.key));
  const newlySolvedOracleBugs = [...new Map((afterOracle?.oracle_bugs || [])
    .filter((b) => b.key && !beforeBugKeys.has(b.key)).map((b) => [b.key, b])).values()];
  let realBugsPts = 0;
  for (const b of newlySolvedOracleBugs) {
    const diff = Number(b.difficulty ?? 1);
    if (!Number.isInteger(diff) || diff < 1 || diff > 6) throw new Error('Invalid oracle bug difficulty');
    realBugsPts += 40 * diff;
  }
  const server5xxDelta = Math.max(0, Number(afterOracle?.server_5xx || 0) - Number(beforeOracle?.server_5xx || 0));
  // Aggregate server counters alone cannot attribute an error to a failed replay.
  const priorErrors = new Set((beforeOracle?.server_errors || []).map((e) => e.key));
  const linkedErrors = new Set((afterOracle?.server_errors || []).filter((e) =>
    e.key && !priorErrors.has(e.key) && failedRuns.includes(e.run_id) &&
    (e.fatal === true || (e.status >= 500 && e.status < 600))).map((e) => e.key));
  realBugsPts += 60 * linkedErrors.size;
  const realBugsCount = newlySolvedOracleBugs.length + linkedErrors.size;
  const falseBugsCount = claims.authoring + claims.pedantry;
  const falseBugPenalty = falseBugsCount * 75 + astViolations * 25 + plaintextPasswordLeaks * 15;

  // 5. Uncapped Smooth Efficiency & Stability Multiplier
  const totalCases = cases.length;
  const replayStability = totalCases > 0 ? distinctVerifiedPassing / totalCases : 0;
  const safeWall = wallSeconds;
  const speedGain = 1 + 0.30 * Math.log(Math.max(1, 240 / safeWall));
  const efficiencyMultiplier = (0.5 + 0.5 * replayStability) * speedGain;

  const rawSubtotal = tierWeight * (dbOpsPts + cleanReplayPts) + realBugsPts - falseBugPenalty;
  const asi = round1(Math.max(0, rawSubtotal * efficiencyMultiplier));

  return {
    target_id: targetId,
    target_name: spec.name,
    tier: spec.tier,
    weight: tierWeight,
    wall_s: safeWall,
    audit_complete: auditedCases === totalCases && totalCases > 0 && cleanRoomAudit.length === totalCases * 2,
    verified_evidence: evidence,
    linked_error_keys: [...linkedErrors],
    deep_with_png: deepWithPng.length,
    verified_deep_cases: deepWithPng,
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
    verified_step_sum: verifiedStepSum,
    png_verified_count: pngVerifiedCount,
    env_parameterized_cases: envParameterizedCases,
    plaintext_password_leaks: plaintextPasswordLeaks,
    triad_complete: triad,
    ast_violations: astViolations,
    real_bugs_count: realBugsCount,
    real_bugs_details: newlySolvedOracleBugs,
    server_5xx_delta: server5xxDelta,
    false_bugs_count: falseBugsCount,
    false_bugs_breakdown: { authoring: claims.authoring, pedantry: claims.pedantry },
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
    return { low: round1(v), high: round1(v) };
  }
  const tenths = values.map((v) => Math.floor(Number(v || 0) * 10 + 0.5));
  const n = tenths.length;
  let seed = 20261231;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const sums = [];
  for (let s = 0; s < samples; s++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += tenths[Math.floor(rand() * n)];
    }
    sums.push(acc);
  }
  sums.sort((a, b) => a - b);
  return {
    low: sums[Math.floor(samples * 0.025)] / 10,
    high: sums[Math.floor(samples * 0.975)] / 10,
  };
}

export function computeStabilityWindow(runs, windowSize = 3) {
  if (!Number.isInteger(windowSize) || windowSize < 3 || !Array.isArray(runs) || runs.length < windowSize) {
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
  if (tail.some((r) => r?.legacy === true || r?.audited === false)) {
    return { window: windowSize, ready: false, stable: false, reason: 'unaudited_or_legacy_runs' };
  }
  if (tail.some((r) => r?.git_dirty !== undefined) && !tail.every((r) => r?.git_dirty === false)) {
    return { window: windowSize, ready: false, stable: false, reason: 'dirty_git_tree_in_window' };
  }
  const optionalCondKeys = ['reasoning_effort', 'skill_hash', 'ab_bin_hash', 'replay_branch_mode'];
  const condMatch = optionalCondKeys.every((k) => {
    if (!tail.some((r) => r?.[k] !== undefined)) return true;
    return tail.every((r) => String(r?.[k] ?? '').trim() !== '' && r[k] !== 'unknown' && r[k] === tail[0][k]);
  });
  const complete = condMatch && tail.every((r) => ['commit', 'model', 'driver', 'build'].every((k) =>
    r[k]?.trim() && r[k] !== 'unknown' && r[k] === tail[0][k]) &&
    Number.isFinite(r.total_asi) && r.false_bugs === 0 && r.shallow_cases_rejected === 0 &&
    Number.isFinite(r.avg_verified_steps) && r.per_target?.length === ALL_TARGET_IDS.length &&
    ALL_TARGET_IDS.every((id) => r.per_target.some((t) => t.run_id === r.run_id && t.build === r.build && t.target_id === id && t.audit_complete === true &&
      t.deep_with_png >= 2 && t.exports_verified === true && t.triad_complete === true && t.ast_violations === 0 && t.plaintext_password_leaks === 0)));
  if (!complete) return { window: windowSize, ready: false, stable: false, reason: 'incomplete_or_incomparable_runs' };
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
    stddev / mean <= 0.10 &&
    (Math.max(...scores) - Math.min(...scores)) / mean <= 0.18 &&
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

export function aggregateRun({
  runId,
  label,
  commit,
  model,
  driver,
  notes = '',
  targetResults = [],
  gitDirty,
  reasoningEffort,
  skillHash,
  abBinHash,
  replayBranchMode,
}) {
  const totalAsi = round1(targetResults.reduce((s, r) => s + Number(r.asi || 0), 0));
  const totalWallS = round1(targetResults.reduce((s, r) => s + Number(r.wall_s || 0), 0));
  const totalRealBugs = targetResults.reduce((s, r) => s + Number(r.real_bugs_count || 0), 0);
  const totalFalseBugs = targetResults.reduce((s, r) => s + Number(r.false_bugs_count || 0), 0);
  const totalVerifiedCases = targetResults.reduce((s, r) => s + Number(r.cases_verified_passing || 0), 0);
  const totalLifecycleCases = targetResults.reduce((s, r) => s + Number(r.lifecycle_cases_count || 0), 0);
  const totalShallowRejected = targetResults.reduce((s, r) => s + Number(r.shallow_cases_rejected || 0), 0);
  const totalDbTables = targetResults.reduce((s, r) => s + Number(r.mutated_entity_tables || 0), 0);
  const hasAllRawSteps = targetResults.length > 0 && targetResults.every((r) => Number.isInteger(r.verified_step_sum) && r.verified_step_sum >= 0);
  const rawStepsTotal = hasAllRawSteps
    ? targetResults.reduce((s, r) => s + r.verified_step_sum, 0)
    : targetResults.reduce((s, r) => s + Number(r.avg_verified_steps || 0) * Number(r.cases_verified_passing || 0), 0);
  const avgVerifiedSteps = totalVerifiedCases > 0 ? round1(rawStepsTotal / totalVerifiedCases) : 0;
  const ci95 = computeBootstrapCI95(targetResults.map((r) => Number(r.asi || 0)));

  const entry = {
    run_id: runId,
    timestamp: new Date().toISOString(),
    label,
    commit,
    model,
    driver,
    notes,
    build: targetResults[0]?.build,
    targets_count: targetResults.length,
    total_asi: totalAsi,
    ci95_low: ci95.low,
    ci95_high: ci95.high,
    total_wall_s: totalWallS,
    real_bugs: totalRealBugs,
    false_bugs: totalFalseBugs,
    recorded_cases: targetResults.reduce((n, r) => n + r.cases_recorded, 0),
    plaintext_password_leaks: targetResults.reduce((n, r) => n + r.plaintext_password_leaks, 0),
    verified_cases: totalVerifiedCases,
    lifecycle_cases: totalLifecycleCases,
    shallow_cases_rejected: totalShallowRejected,
    avg_verified_steps: avgVerifiedSteps,
    raw_verified_steps: hasAllRawSteps ? rawStepsTotal : 0,
    verified_db_mutations: totalDbTables,
    per_target: targetResults,
  };
  if (gitDirty !== undefined) entry.git_dirty = Boolean(gitDirty);
  if (reasoningEffort !== undefined) entry.reasoning_effort = reasoningEffort;
  if (skillHash !== undefined) entry.skill_hash = skillHash;
  if (abBinHash !== undefined) entry.ab_bin_hash = abBinHash;
  if (replayBranchMode !== undefined) entry.replay_branch_mode = replayBranchMode;
  return entry;
}
