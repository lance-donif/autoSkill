#!/usr/bin/env node
// Zero-dependency hill-climbing ledger, plateau detector, stability checker, and SVG/HTML chart renderer.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const VALID_STATUS = new Set(['baseline', 'keep', 'pivot', 'discard', 'verify']);
const GENESIS_HASH = '0'.repeat(64);

function computeEntryHash(entry) {
  const { entry_hash: _omit, ...body } = entry;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }
function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      out[k] = next !== undefined && !next.startsWith('--') ? argv[++i] : 'true';
    }
  }
  return out;
}

function gitShortSha(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function verifyHistoryChain(entries) {
  let chainStarted = false;
  let prevExpected = GENESIS_HASH;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const hasChainField = e && (e.prev_hash !== undefined || e.entry_hash !== undefined);
    if (!chainStarted && !hasChainField) continue;
    if (!hasChainField) throw new Error(`Ledger hash chain broken at line ${i + 1}: missing hash fields`);
    if (typeof e.prev_hash !== 'string' || typeof e.entry_hash !== 'string') {
      throw new Error(`Ledger hash chain broken at line ${i + 1}: invalid hash types`);
    }
    if (e.prev_hash !== prevExpected) {
      throw new Error(`Ledger hash chain broken at line ${i + 1}: prev_hash mismatch`);
    }
    if (e.entry_hash !== computeEntryHash(e)) {
      throw new Error(`Ledger hash chain broken at line ${i + 1}: entry_hash mismatch`);
    }
    chainStarted = true;
    prevExpected = e.entry_hash;
  }
}

export function loadHistory(dir) {
  const p = path.join(dir, 'history.jsonl');
  if (!fs.existsSync(p)) return [];
  const entries = fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  verifyHistoryChain(entries);
  return entries;
}

export function loadMeta(dir) {
  const p = path.join(dir, 'meta.json');
  const defaults = { title: 'ASI Climb Progress', metric: 'Score', unit: '' };
  if (!fs.existsSync(p)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch {
    return defaults;
  }
}

export function summarizeClimb(entries, windowSize = 3) {
  let bestScore = null;
  let bestRunId = '';
  let baselineScore = null;
  let keepCount = 0;
  let pivotCount = 0;
  let discardCount = 0;
  let plateauStreak = 0;
  const bestSeries = [];

  for (const e of entries) {
    const ok = e.correctness === 'pass';
    const eff = ok ? Number(e.score) : 0;
    if (baselineScore === null && e.status === 'baseline' && ok) baselineScore = eff;
    if (e.status === 'keep') keepCount += 1;
    else if (e.status === 'pivot') pivotCount += 1;
    else if (e.status === 'discard') discardCount += 1;

    const improved = ok && ['baseline', 'keep', 'pivot'].includes(e.status) && (bestScore === null || eff > bestScore);
    if (improved) {
      bestScore = eff;
      bestRunId = e.run_id;
      plateauStreak = 0;
    } else if (e.status !== 'baseline' && e.status !== 'verify') {
      plateauStreak += 1;
    }
    bestSeries.push(bestScore ?? 0);
  }

  const latest = entries.length > 0 ? entries[entries.length - 1] : null;
  const deltaPct = baselineScore && baselineScore > 0 && bestScore !== null
    ? round1(((bestScore - baselineScore) / baselineScore) * 100)
    : null;

  // Never cherry-pick successful samples across a failure or a different experiment.
  if (!Number.isInteger(windowSize) || windowSize < 3) throw new Error('Need at least 3 verification runs');
  const tail = entries.slice(-windowSize);
  const last = tail.at(-1);
  const sameCandidate = tail.length === windowSize && tail.every((e) =>
    e.status === 'verify' && e.correctness === 'pass' && Number.isFinite(e.score) && e.score >= 0 &&
    e.candidate?.trim() && e.candidate === last.candidate && e.protocol?.trim() && e.protocol === last.protocol &&
    e.commit === last.commit && e.run_id?.trim());
  let stability = { window: windowSize, ready: false, stable: false, reason: 'need_consecutive_matching_verifications' };
  if (sameCandidate) {
    const uniq = new Set(tail.map((e) => e.run_id.trim()));
    const vals = tail.map((e) => e.score);
    const mean = vals.reduce((a, b) => a + b, 0) / windowSize;
    const std = Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / windowSize);
    const cv = mean > 0 ? std / mean * 100 : 100;
    const spread = mean > 0 ? (Math.max(...vals) - Math.min(...vals)) / mean * 100 : 100;
    stability = {
      window: windowSize, ready: true, candidate: last.candidate, protocol: last.protocol,
      stable: uniq.size === windowSize && mean > 0 && cv <= 10 && spread <= 18,
      mean: round1(mean), stddev: round1(std), cv_pct: round2(cv), spread_pct: round2(spread),
      all_correctness_pass: true, unique_runs: uniq.size,
    };
  }

  return {
    runs: entries.length,
    baseline_score: baselineScore,
    best_score: bestScore,
    best_run_id: bestRunId,
    latest_score: latest ? Number(latest.score) : null,
    delta_pct: deltaPct,
    keep_count: keepCount,
    pivot_count: pivotCount,
    discard_count: discardCount,
    plateau_streak: plateauStreak,
    recommend_pivot: plateauStreak >= 2 && !stability.stable,
    stability,
    best_series: bestSeries,
  };
}

export function renderSvg(entries, meta, summary) {
  const W = 920;
  const H = 400;
  const pad = { top: 68, right: 36, bottom: 64, left: 74 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const scores = entries.map((e) => (e.correctness === 'pass' ? Number(e.score) : 0));
  const allY = [0, ...scores, ...summary.best_series];
  for (const e of entries) {
    if (Number.isFinite(e.ci_high)) allY.push(Number(e.ci_high));
  }
  const yMax = meta.unit === '%' && Math.max(...allY) <= 100 ? 100 : Math.max(10, Math.max(...allY) * 1.15);
  const xAt = (i) => (entries.length <= 1 ? pad.left + plotW / 2 : pad.left + (i / (entries.length - 1)) * plotW);
  const yAt = (v) => pad.top + plotH - (Math.max(0, v) / yMax) * plotH;

  // EMA trend over effective scores.
  const emaVals = [];
  for (let i = 0; i < scores.length; i += 1) {
    emaVals.push(i === 0 ? scores[0] : 0.45 * scores[i] + 0.55 * emaVals[i - 1]);
  }
  const toLine = (arr) => arr.map((v, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(v).toFixed(1)}`).join(' ');

  const gridLines = [];
  for (let t = 0; t <= 4; t += 1) {
    const val = (yMax * t) / 4;
    const y = yAt(val).toFixed(1);
    gridLines.push(
      `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#1e293b" stroke-width="1"/>` +
      `<text x="${pad.left - 10}" y="${Number(y) + 4}" text-anchor="end" fill="#94a3b8" font-size="11">${round1(val)}</text>`,
    );
  }

  const colorFor = (e) => {
    if (e.correctness !== 'pass') return '#f43f5e';
    if (e.status === 'pivot') return '#a855f7';
    if (e.status === 'verify') return '#22d3ee';
    if (e.status === 'keep') return '#10b981';
    if (e.status === 'baseline') return '#38bdf8';
    return '#64748b';
  };

  const markers = entries.map((e, i) => {
    const cx = xAt(i);
    const cy = yAt(scores[i]);
    const col = colorFor(e);
    const parts = [];
    if (Number.isFinite(e.ci_low) && Number.isFinite(e.ci_high)) {
      const y1 = yAt(e.ci_low).toFixed(1);
      const y2 = yAt(e.ci_high).toFixed(1);
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${y1}" x2="${cx.toFixed(1)}" y2="${y2}" stroke="${col}" stroke-opacity="0.45" stroke-width="1.5"/>`);
    }
    if (e.correctness !== 'pass') {
      parts.push(`<path d="M ${(cx - 5).toFixed(1)} ${(cy - 5).toFixed(1)} L ${(cx + 5).toFixed(1)} ${(cy + 5).toFixed(1)} M ${(cx + 5).toFixed(1)} ${(cy - 5).toFixed(1)} L ${(cx - 5).toFixed(1)} ${(cy + 5).toFixed(1)}" stroke="${col}" stroke-width="2.2"/>`);
    } else if (e.status === 'pivot') {
      parts.push(`<polygon points="${cx.toFixed(1)},${(cy - 7).toFixed(1)} ${(cx + 7).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + 7).toFixed(1)} ${(cx - 7).toFixed(1)},${cy.toFixed(1)}" fill="${col}" stroke="#0f172a" stroke-width="1.5"/>`);
    } else {
      const fill = e.status === 'discard' ? '#0f172a' : col;
      parts.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="${fill}" stroke="${col}" stroke-width="2"/>`);
    }
    const shortLabel = esc((e.label || e.run_id).split(' (')[0].slice(0, 18));
    parts.push(`<text x="${cx.toFixed(1)}" y="${H - pad.bottom + 20}" text-anchor="middle" fill="#94a3b8" font-size="10">${shortLabel}</text>`);
    parts.push(`<text x="${cx.toFixed(1)}" y="${(cy - 10).toFixed(1)}" text-anchor="middle" fill="${col}" font-size="10" font-weight="600">${e.correctness === 'pass' ? round1(e.score) : 'FAIL'}</text>`);
    return parts.join('');
  }).join('\n  ');

  const unit = meta.unit ? ` ${meta.unit}` : '';
  const deltaTxt = summary.delta_pct === null ? 'n/a' : `${summary.delta_pct >= 0 ? '+' : ''}${summary.delta_pct}%`;
  const stabBadge = meta.mixed_workloads ? 'Mixed workloads' : summary.stability.stable
    ? `3-Run Stable (CV ${summary.stability.cv_pct}%)`
    : summary.recommend_pivot
      ? `Plateau x${summary.plateau_streak} -> PIVOT`
      : `Runs: ${summary.runs}`;
  const badgeCol = summary.stability.stable ? '#10b981' : summary.recommend_pivot ? '#a855f7' : '#38bdf8';

  const paths = meta.mixed_workloads ? '' : entries.length > 0
    ? [
        `<path d="${toLine(summary.best_series)}" fill="none" stroke="#10b981" stroke-width="2.2" stroke-opacity="0.9"/>`,
        `<path d="${toLine(scores)}" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-opacity="0.8"/>`,
        `<path d="${toLine(emaVals)}" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="5 4" stroke-opacity="0.85"/>`,
      ].join('\n  ')
    : `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="#64748b" font-size="14">No runs logged yet</text>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">
  <rect width="${W}" height="${H}" rx="12" fill="#0f172a"/>
  <text x="${pad.left}" y="30" fill="#f8fafc" font-size="17" font-weight="700">${esc(meta.title)}</text>
  <text x="${pad.left}" y="49" fill="#94a3b8" font-size="12">${meta.mixed_workloads ? 'Task completion (%) · Each point represents a different experiment' : `Metric: ${esc(meta.metric)} | Best: ${summary.best_score ?? 'n/a'}${esc(unit)} (${deltaTxt} vs baseline)`}</text>
  <rect x="${W - 236}" y="18" width="200" height="26" rx="13" fill="${badgeCol}" fill-opacity="0.16" stroke="${badgeCol}" stroke-opacity="0.5"/>
  <text x="${W - 136}" y="35" text-anchor="middle" fill="${badgeCol}" font-size="11" font-weight="600">${esc(stabBadge)}</text>
  ${gridLines.join('\n  ')}
${paths}
  ${markers}
  <g font-size="11" fill="#cbd5e1"${meta.mixed_workloads ? ' display="none"' : ''}>
    <line x1="${pad.left}" y1="${H - 16}" x2="${pad.left + 16}" y2="${H - 16}" stroke="#10b981" stroke-width="2.2"/>
    <text x="${pad.left + 22}" y="${H - 12}">Best Frontier</text>
    <line x1="${pad.left + 115}" y1="${H - 16}" x2="${pad.left + 131}" y2="${H - 16}" stroke="#38bdf8" stroke-width="1.8"/>
    <text x="${pad.left + 137}" y="${H - 12}">Run Score</text>
    <line x1="${pad.left + 215}" y1="${H - 16}" x2="${pad.left + 231}" y2="${H - 16}" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="4 3"/>
    <text x="${pad.left + 237}" y="${H - 12}">EMA Trend</text>
    <polygon points="${pad.left + 325},${H - 21} ${pad.left + 330},${H - 16} ${pad.left + 325},${H - 11} ${pad.left + 320},${H - 16}" fill="#a855f7"/>
    <text x="${pad.left + 336}" y="${H - 12}">Bold Pivot</text>
    <circle cx="${pad.left + 412}" cy="${H - 16}" r="4" fill="#0f172a" stroke="#64748b" stroke-width="2"/>
    <text x="${pad.left + 422}" y="${H - 12}">Discard</text>
    <text x="${pad.left + 485}" y="${H - 12}" fill="#f43f5e">× Gate 0 Fail</text>
  </g>
</svg>
`;
}

export function renderHtml(entries, meta, summary, svg) {
  const unit = meta.unit ? ` ${meta.unit}` : '';
  const deltaTxt = summary.delta_pct === null ? '—' : `${summary.delta_pct >= 0 ? '+' : ''}${summary.delta_pct}%`;
  const rows = entries.map((e, idx) => {
    const badge = e.correctness !== 'pass' ? 'fail' : e.status;
    return `<tr>
      <td>${idx + 1}</td>
      <td><code>${esc(e.run_id)}</code></td>
      <td>${esc(e.label)}</td>
      <td><span class="badge b-${badge}">${esc(badge)}</span></td>
      <td>${esc(e.correctness)}</td>
      <td class="num">${e.correctness === 'pass' ? round1(e.score) : '0 (FAIL)'}${esc(unit)}</td>
      <td class="num">${e.wall_s ?? '—'}</td>
      <td><code>${esc(e.commit || '—')}</code></td>
      <td>${esc(e.note || '')}</td>
    </tr>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(meta.title)}</title>
<style>
  body { margin: 0; padding: 24px; background: #020617; color: #e2e8f0; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  .wrap { max-width: 1020px; margin: 0 auto; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 14px 16px; }
  .card .k { color: #94a3b8; font-size: 12px; }
  .card .v { font-size: 22px; font-weight: 700; margin-top: 4px; color: #f8fafc; }
  .chart { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 12px; margin-bottom: 18px; overflow-x: auto; }
  .chart svg { width: 100%; height: auto; display: block; }
  table { width: 100%; border-collapse: collapse; background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; overflow: hidden; }
  th, td { padding: 9px 11px; border-bottom: 1px solid #1e293b; text-align: left; font-size: 13px; }
  th { background: #111c33; color: #94a3b8; font-weight: 600; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; text-transform: uppercase; }
  .b-baseline { background: #0c4a6e; color: #7dd3fc; }
  .b-verify { background: #164e63; color: #a5f3fc; }
  .b-keep { background: #064e3b; color: #6ee7b7; }
  .b-pivot { background: #4c1d95; color: #d8b4fe; }
  .b-discard { background: #1e293b; color: #94a3b8; }
  .b-fail { background: #4c0519; color: #fda4af; }
</style>
</head>
<body>
<div class="wrap">
  <div class="kpis">
    <div class="card"><div class="k">Best ${esc(meta.metric)}</div><div class="v">${summary.best_score === null ? '—' : summary.best_score + esc(unit)}</div></div>
    <div class="card"><div class="k">vs Baseline</div><div class="v">${esc(deltaTxt)}</div></div>
    <div class="card"><div class="k">Keep / Pivot / Discard</div><div class="v">${summary.keep_count} / ${summary.pivot_count} / ${summary.discard_count}</div></div>
    <div class="card"><div class="k">Plateau / Stability</div><div class="v">${meta.mixed_workloads ? 'UNVERIFIED' : summary.stability.stable ? 'STABLE' : summary.recommend_pivot ? `PIVOT (${summary.plateau_streak})` : `Streak ${summary.plateau_streak}`}</div></div>
  </div>
  <div class="chart">${svg}</div>
  <table>
    <thead><tr><th>#</th><th>Run</th><th>Label</th><th>Status</th><th>Gate 0</th><th class="num">Score</th><th class="num">Wall (s)</th><th>Commit</th><th>Notes / Hypothesis</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="9" style="text-align:center;color:#64748b">No runs logged yet</td></tr>'}</tbody>
  </table>
</div>
</body>
</html>
`;
}

function summarizeLedger(entries, meta) {
  const summary = summarizeClimb(entries);
  if (meta.mixed_workloads) {
    summary.stability = { ready: false, stable: false, reason: 'mixed_workloads' };
    summary.best_score = summary.delta_pct = summary.baseline_score = null;
    summary.best_series = [];
    summary.best_run_id = '';
    summary.recommend_pivot = false;
    summary.plateau_streak = 0;
  }
  return summary;
}

export function writeCharts(dir) {
  const entries = loadHistory(dir);
  const meta = loadMeta(dir);
  const summary = summarizeLedger(entries, meta);
  const svg = renderSvg(entries, meta, summary);
  const html = renderHtml(entries, meta, summary, svg);
  fs.mkdirSync(dir, { recursive: true });
  const svgPath = path.join(dir, 'curve.svg');
  const htmlPath = path.join(dir, 'dashboard.html');
  fs.writeFileSync(svgPath, svg, 'utf8');
  fs.writeFileSync(htmlPath, html, 'utf8');
  return { svgPath, htmlPath, summary };
}

export function logRun(dir, flags) {
  const runId = String(flags.run || '').trim();
  if (!runId || runId === 'true') throw new Error('Missing --run <id>');
  const score = Number(flags.score);
  if (!String(flags.score ?? '').trim() || !Number.isFinite(score) || score < 0) throw new Error(`Invalid --score: ${flags.score}`);
  const correctness = String(flags.correctness || '').toLowerCase();
  if (correctness !== 'pass' && correctness !== 'fail') {
    throw new Error(`Invalid --correctness: ${correctness} (expected pass|fail)`);
  }
  let status = String(flags.status || 'keep').toLowerCase();
  if (!VALID_STATUS.has(status)) throw new Error(`Invalid --status: ${status}`);
  const candidate = String(flags.candidate || '').trim();
  const protocol = String(flags.protocol || '').trim();
  if (status === 'verify' && (!candidate || !protocol || candidate === 'true' || protocol === 'true')) {
    throw new Error('Verification requires --candidate <build-id> and --protocol <workload-model-config>');
  }
  if (correctness === 'fail') status = 'discard';
  const wall = flags['wall-s'] === undefined ? null : Number(flags['wall-s']);
  if (wall !== null && !(Number.isFinite(wall) && wall > 0)) throw new Error('Invalid --wall-s');
  const low = flags['ci-low'] === undefined ? null : Number(flags['ci-low']);
  const high = flags['ci-high'] === undefined ? null : Number(flags['ci-high']);
  if ((low !== null || high !== null) && !(Number.isFinite(low) && Number.isFinite(high) && low <= high)) {
    throw new Error('Expected ordered --ci-low and --ci-high');
  }

  if (loadMeta(dir).mixed_workloads) throw new Error('Historical mixed workloads are read-only');
  const existing = loadHistory(dir);
  if (existing.some((e) => String(e.run_id || '').trim() === runId)) {
    throw new Error(`Duplicate run_id already logged: ${runId}`);
  }
  const lastEntry = existing.at(-1);
  const prevHash = lastEntry?.entry_hash ? lastEntry.entry_hash : GENESIS_HASH;

  const entryBody = {
    prev_hash: prevHash,
    run_id: runId,
    timestamp: new Date().toISOString(),
    label: String(flags.label || runId),
    score: correctness === 'pass' ? score : 0,
    raw_score: score,
    candidate, protocol,
    status,
    correctness,
    wall_s: wall, ci_low: low, ci_high: high,
    commit: String(flags.commit || gitShortSha()),
    note: String(flags.note || ''),
  };
  const entry = { ...entryBody, entry_hash: computeEntryHash(entryBody) };

  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'history.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  const { svgPath, htmlPath, summary } = writeCharts(dir);
  return { entry, svgPath, htmlPath, summary };
}

function main() {
  const [cmd, dir, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || !dir) {
    process.stdout.write([
      'Usage:',
      '  node climb-chart.mjs init <dir> [--title "..."] [--metric "..."] [--unit "..."]',
      '  node climb-chart.mjs log <dir> --run <id> --score <n> --status <baseline|keep|pivot|discard|verify> --correctness pass|fail [--candidate <id> --protocol <id>] [--label "..."] [--wall-s <n>] [--ci-low <n>] [--ci-high <n>] [--commit <sha>] [--note "..."]',
      '  node climb-chart.mjs render <dir>',
      '  node climb-chart.mjs status <dir>',
      '',
    ].join('\n'));
    process.exit(cmd === '--help' ? 0 : 2);
  }
  const flags = parseFlags(rest);
  if (cmd === 'init') {
    if (loadHistory(dir).length) throw new Error('Use a new directory for a different scoring contract');
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      title: flags.title || 'ASI Climb Progress',
      metric: flags.metric || 'Score',
      unit: flags.unit || '',
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    if (!fs.existsSync(path.join(dir, 'history.jsonl'))) fs.writeFileSync(path.join(dir, 'history.jsonl'), '', 'utf8');
    const out = writeCharts(dir);
    process.stdout.write(`${JSON.stringify({ ok: true, dir, meta, ...out }, null, 2)}\n`);
  } else if (cmd === 'log') {
    const out = logRun(dir, flags);
    process.stdout.write(`${JSON.stringify({ ok: true, ...out }, null, 2)}\n`);
  } else if (cmd === 'render') {
    const out = writeCharts(dir);
    process.stdout.write(`${JSON.stringify({ ok: true, ...out }, null, 2)}\n`);
  } else if (cmd === 'status') {
    const summary = summarizeLedger(loadHistory(dir), loadMeta(dir));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}
