#!/usr/bin/env node
// Renders publication-grade unbounded AutoSkill Research Climb wave curve (SVG + interactive HTML dashboard).
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { assertAsi } from '../audit.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeStabilityWindow } from './score.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = process.env.AUTOSKILL_CLIMB_HISTORY || path.join(__dirname, 'history.jsonl');
const OUT_SVG = process.env.AUTOSKILL_CLIMB_SVG || path.join(__dirname, 'curve.svg');
const OUT_HTML = process.env.AUTOSKILL_CLIMB_HTML || path.join(__dirname, 'dashboard.html');

// These nine pre-audit rows can be displayed but cannot establish stability.
// Pin their content, never exempt a record based only on its name or timestamp.
const ARCHIVE_HASH = '5ac05c5880dc1ffcf3f19a7a37b585ba18d3d1ff90169b2ad2bbedd00502793e';

export function loadHistory(filePath = HISTORY_PATH, bin, pending) {
  const tracked = path.resolve(filePath) === path.join(__dirname, 'history.jsonl');
  if (!tracked && !fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, 'utf8').replaceAll('\r\n', '\n');
  if (text && !text.endsWith('\n')) throw new Error('Incomplete ASI history line');
  const lines = text.split('\n').slice(0, -1);
  const legacy = createHash('sha256').update(lines.slice(0, 9).join('\n') + '\n').digest('hex') === ARCHIVE_HASH;
  if (tracked && !legacy) throw new Error('Historical ASI archive changed');
  if (pending) lines.push(JSON.stringify(pending));
  const ids = new Set();
  const replays = new Set();
  return lines.map((line, index) => {
    const row = JSON.parse(line);
    if (!row?.run_id || ids.has(row.run_id)) throw new Error('Missing or repeated ASI run_id');
    ids.add(row.run_id);
    if (!legacy || index >= 9) {
      assertAsi('round', row, bin);
      for (const t of row.per_target) for (const c of t.verified_evidence) for (const id of c.run_ids) {
        if (replays.has(id)) throw new Error('Reused ASI replay evidence');
        replays.add(id);
      }
    }
    return row;
  });
}

function ema(values, alpha = 0.45) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    out.push(i === 0 ? values[0] : alpha * values[i] + (1 - alpha) * out[i - 1]);
  }
  return out;
}

function bestSoFar(values) {
  const out = [];
  let best = -Infinity;
  for (const v of values) {
    best = Math.max(best, v);
    out.push(best);
  }
  return out;
}

function catmullRomPath(pts) {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildSvg(runs) {
  const W = 960;
  const H = 410;
  const pad = { top: 44, right: 44, bottom: 64, left: 68 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const scores = runs.map((r) => Number(r.total_asi || 0));
  const hiVals = runs.map((r) => Number(r.ci95_high ?? r.total_asi ?? 0));
  const loVals = runs.map((r) => Number(r.ci95_low ?? r.total_asi ?? 0));
  const maxYRaw = Math.max(100, ...hiVals, ...scores);
  // Dynamic unbounded headroom (+22%, rounded to nice step)
  const step = maxYRaw <= 250 ? 50 : maxYRaw <= 600 ? 100 : maxYRaw <= 1500 ? 250 : 500;
  const maxY = Math.ceil((maxYRaw * 1.22) / step) * step;

  const xOf = (i) =>
    runs.length <= 1 ? pad.left + plotW * 0.5 : pad.left + (i / (runs.length - 1)) * plotW;
  const yOf = (v) => pad.top + plotH - (Math.max(0, v) / maxY) * plotH;

  const rawPts = scores.map((v, i) => ({ x: xOf(i), y: yOf(v), v, run: runs[i] }));
  const smoothPts = ema(scores, 0.45).map((v, i) => ({ x: xOf(i), y: yOf(v) }));
  const frontierPts = bestSoFar(scores).map((v, i) => ({ x: xOf(i), y: yOf(v) }));

  // 95% CI Ribbon Polygon
  let ribbonPath = '';
  if (runs.length === 1) {
    const x = xOf(0);
    const yHi = yOf(hiVals[0]);
    const yLo = yOf(loVals[0]);
    ribbonPath = `<rect x="${(x - 24).toFixed(1)}" y="${yHi.toFixed(1)}" width="48" height="${Math.max(4, yLo - yHi).toFixed(1)}" rx="6" fill="url(#ciGrad)" opacity="0.55"/>`;
  } else if (runs.length > 1) {
    const topPts = hiVals.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' L ');
    const botPts = loVals
      .map((v, i) => ({ x: xOf(i), y: yOf(v) }))
      .reverse()
      .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(' L ');
    ribbonPath = `<path d="M ${topPts} L ${botPts} Z" fill="url(#ciGrad)" opacity="0.55"/>`;
  }

  // Area under raw wave curve
  let areaPath = '';
  if (rawPts.length > 1) {
    const base = pad.top + plotH;
    areaPath = `<path d="${catmullRomPath(rawPts)} L ${rawPts[rawPts.length - 1].x.toFixed(1)} ${base} L ${rawPts[0].x.toFixed(1)} ${base} Z" fill="url(#waveFill)" opacity="0.35"/>`;
  }

  // Frontier step path
  let frontierPath = '';
  if (frontierPts.length > 1) {
    let fd = `M ${frontierPts[0].x.toFixed(1)} ${frontierPts[0].y.toFixed(1)}`;
    for (let i = 1; i < frontierPts.length; i++) {
      fd += ` H ${frontierPts[i].x.toFixed(1)} V ${frontierPts[i].y.toFixed(1)}`;
    }
    frontierPath = `<path d="${fd}" fill="none" stroke="#10b981" stroke-width="2" stroke-dasharray="6 5" opacity="0.9"/>`;
  }

  // Gridlines
  const yTicks = [];
  for (let v = 0; v <= maxY; v += step) yTicks.push(v);
  const gridSvg = yTicks
    .map((v) => {
      const y = yOf(v).toFixed(1);
      return `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#1e293b" stroke-width="1"/>
<text x="${pad.left - 10}" y="${Number(y) + 4}" text-anchor="end" fill="#94a3b8" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${v}</text>`;
    })
    .join('\n');

  // Points & labels
  const pointsSvg = rawPts
    .map((p, i) => {
      const isPeak = i === 0 || p.v > Math.max(...scores.slice(0, i));
      const fill = isPeak ? '#38bdf8' : '#f59e0b';
      const label = esc(p.run.label || `Run #${i + 1}`);
      const shortLabel = label.length > 18 ? label.slice(0, 17) + '…' : label;
      return `<g class="climb-pt" data-idx="${i}">
  <line x1="${p.x.toFixed(1)}" y1="${yOf(loVals[i]).toFixed(1)}" x2="${p.x.toFixed(1)}" y2="${yOf(hiVals[i]).toFixed(1)}" stroke="#38bdf8" stroke-width="1.5" opacity="0.65"/>
  <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isPeak ? 6 : 5}" fill="${fill}" stroke="#0f172a" stroke-width="2"/>
  <text x="${p.x.toFixed(1)}" y="${(p.y - 12).toFixed(1)}" text-anchor="middle" fill="#e2e8f0" font-size="11.5" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${p.v.toFixed(1)}</text>
  <text x="${p.x.toFixed(1)}" y="${H - pad.bottom + 20}" text-anchor="middle" fill="#cbd5e1" font-size="11" font-family="system-ui,-apple-system,sans-serif">${shortLabel}</text>
  <text x="${p.x.toFixed(1)}" y="${H - pad.bottom + 36}" text-anchor="middle" fill="#64748b" font-size="10" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${esc(p.run.model || '')}</text>
</g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="AutoSkill Unbounded Research Climb Curve">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0b1120"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
    <linearGradient id="waveFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.0"/>
    </linearGradient>
    <linearGradient id="ciGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#818cf8" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.08"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" rx="14" fill="url(#bgGrad)"/>
  <text x="${pad.left}" y="26" fill="#f8fafc" font-size="14.5" font-weight="700" font-family="system-ui,-apple-system,sans-serif">AutoSkill Research Climb — Unbounded Capability Index (ASI, No Ceiling)</text>
  <g font-size="11" font-family="system-ui,-apple-system,sans-serif">
    <line x1="${W - 355}" y1="22" x2="${W - 337}" y2="22" stroke="#38bdf8" stroke-width="2.5"/><text x="${W - 331}" y="26" fill="#cbd5e1">Wave ASI</text>
    <line x1="${W - 260}" y1="22" x2="${W - 242}" y2="22" stroke="#a78bfa" stroke-width="2"/><text x="${W - 236}" y="26" fill="#cbd5e1">EMA Trend</text>
    <line x1="${W - 155}" y1="22" x2="${W - 137}" y2="22" stroke="#10b981" stroke-width="2" stroke-dasharray="5 3"/><text x="${W - 131}" y="26" fill="#cbd5e1">Best Frontier</text>
  </g>
  ${gridSvg}
  <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + plotH}" stroke="#334155" stroke-width="1.2"/>
  <line x1="${pad.left}" y1="${pad.top + plotH}" x2="${W - pad.right}" y2="${pad.top + plotH}" stroke="#334155" stroke-width="1.2"/>
  <text x="18" y="${pad.top + plotH / 2}" transform="rotate(-90 18 ${pad.top + plotH / 2})" text-anchor="middle" fill="#94a3b8" font-size="11" font-family="system-ui,-apple-system,sans-serif">ASI Score (Unbounded ↑)</text>
  ${ribbonPath}
  ${areaPath}
  ${frontierPath}
  ${smoothPts.length > 1 ? `<path d="${catmullRomPath(smoothPts)}" fill="none" stroke="#a78bfa" stroke-width="2.2" opacity="0.88"/>` : ''}
  ${rawPts.length > 1 ? `<path d="${catmullRomPath(rawPts)}" fill="none" stroke="#38bdf8" stroke-width="3" stroke-linecap="round"/>` : ''}
  ${pointsSvg}
</svg>`;
}

export function buildDashboardHtml(runs) {
  const svg = buildSvg(runs);
  const latest = runs[runs.length - 1] || null;
  const first = runs[0] || null;
  const best = runs.reduce((b, r) => (!b || r.total_asi > b.total_asi ? r : b), null);
  const deltaVsBase = latest && first ? (latest.total_asi - first.total_asi) : 0;
  const deltaStr = deltaVsBase >= 0 ? `+${deltaVsBase.toFixed(1)}` : deltaVsBase.toFixed(1);
  const stab = computeStabilityWindow(runs, 3);

  const perTargetCards = (latest?.per_target || [])
    .map((t) => {
      const authBadge = t.auth_verified
        ? '<span class="badge ok">Auth/DB Verified</span>'
        : '<span class="badge warn">No DB Auth Delta</span>';
      const bugBadge =
        t.real_bugs_count > 0
          ? `<span class="badge good">Real Bugs: ${t.real_bugs_count}</span>`
          : '<span class="badge muted">Real Bugs: 0</span>';
      const fpBadge =
        t.false_bugs_count > 0
          ? `<span class="badge bad">False Bugs: -${t.false_bugs_count * 75}</span>`
          : '<span class="badge ok">0 False Bugs</span>';
      const shallowBadge =
        t.shallow_cases_rejected > 0
          ? `<span class="badge warn">Shallow Rejected: ${t.shallow_cases_rejected}</span>`
          : '';
      return `<div class="target-card">
        <div class="t-head">
          <div>
            <div class="t-name">${esc(t.target_name)}</div>
            <div class="t-meta">Tier ${t.tier} (${t.weight}x) · ${t.wall_s}s · Verified Cases ${t.cases_verified_passing}/${t.cases_recorded} (avg ${t.avg_verified_steps || 0} steps)</div>
          </div>
          <div class="t-asi">${Number(t.asi).toFixed(1)}</div>
        </div>
        <div class="t-badges">${authBadge}${bugBadge}${fpBadge}${shallowBadge}</div>
        <div class="t-detail">DB Tables Mutated: <b>${t.mutated_entity_tables}</b> · Eff: <b>${t.points?.efficiency_multiplier ?? 1}x</b> · PNGs: <b>${t.png_verified_count || 0}</b> · Triad: <b>${t.triad_complete ? 'YES' : 'NO'}</b></div>
      </div>`;
    })
    .join('\n');

  const historyRows = [...runs]
    .reverse()
    .map((r, idx, arr) => {
      const prev = arr[idx + 1];
      const diff = prev ? r.total_asi - prev.total_asi : 0;
      const diffClass = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
      const diffTxt = prev ? (diff >= 0 ? `+${diff.toFixed(1)}` : diff.toFixed(1)) : 'Baseline';
      return `<tr>
        <td><b>${esc(r.label)}</b><div class="sub">${esc(r.timestamp?.slice(0, 19).replace('T', ' '))}</div></td>
        <td><code>${esc(r.commit || 'local')}</code></td>
        <td>${esc(r.model || '-')}</td>
        <td class="num"><b>${Number(r.total_asi).toFixed(1)}</b> <span class="ci">[${Number(r.ci95_low).toFixed(0)}, ${Number(r.ci95_high).toFixed(0)}]</span></td>
        <td class="num ${diffClass}">${diffTxt}</td>
        <td class="num">${r.verified_cases} <span class="ci">(${Number(r.avg_verified_steps || 0).toFixed(1)}st)</span></td>
        <td class="num">${r.verified_db_mutations}</td>
        <td class="num">${r.real_bugs} / <span class="${r.false_bugs > 0 ? 'down' : ''}">${r.false_bugs}</span></td>
        <td class="num">${Number(r.total_wall_s || 0).toFixed(0)}s</td>
      </tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>AutoSkill Research Climb — Unbounded ASI Benchmark</title>
<style>
  :root {
    --bg: #070b14; --panel: #0f172a; --border: #1e293b;
    --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8;
    --green: #10b981; --amber: #f59e0b; --red: #f43f5e; --purple: #a78bfa;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.5; }
  .wrap { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
  .header { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 12px; }
  h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
  .subtitle { color: var(--muted); font-size: 13px; margin-top: 4px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: var(--muted); }
  .kpi-val { font-size: 25px; font-weight: 800; margin-top: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .kpi-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px; overflow: hidden; }
  .card h2 { margin: 0 0 12px 0; font-size: 15px; color: #e2e8f0; }
  .chart-box svg { width: 100%; height: auto; display: block; }
  .target-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; }
  .target-card { background: #0b1222; border: 1px solid var(--border); border-radius: 11px; padding: 13px 14px; }
  .t-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .t-name { font-weight: 700; font-size: 14.5px; }
  .t-meta { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .t-asi { font-size: 22px; font-weight: 800; color: var(--accent); font-family: ui-monospace, monospace; }
  .t-badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 8px 0; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
  .badge.ok { background: rgba(16,185,129,0.16); color: #34d399; }
  .badge.good { background: rgba(56,189,248,0.18); color: #7dd3fc; }
  .badge.warn { background: rgba(245,158,11,0.16); color: #fbbf24; }
  .badge.bad { background: rgba(244,63,94,0.18); color: #fb7185; }
  .badge.muted { background: rgba(148,163,184,0.14); color: #94a3b8; }
  .t-detail { font-size: 12px; color: #cbd5e1; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  th { color: var(--muted); font-weight: 600; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.03em; }
  .num { text-align: right; font-family: ui-monospace, monospace; }
  .sub { font-size: 11px; color: var(--muted); }
  .ci { font-size: 11px; color: var(--muted); }
  .up { color: var(--green); font-weight: 700; }
  .down { color: var(--red); font-weight: 700; }
  .flat { color: var(--muted); }
  .formula { font-size: 12px; color: var(--muted); background: #0b1222; border-radius: 8px; padding: 10px 12px; border: 1px solid var(--border); }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <h1>AutoSkill Research Climb</h1>
      <div class="subtitle">无上限实战能力爬坡系统 · 5 个复杂真实开源系统 · 100% 客观数据库/API 探针验真 · 强制 ≥6 步复杂用例 · 拒绝静态代码洁癖误报</div>
    </div>
    <div class="subtitle">Total Runs: <b>${runs.length}</b> · Model Anchor: <b>${esc(latest?.model || 'N/A')}</b></div>
  </div>

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">Latest ASI (Unbounded)</div>
      <div class="kpi-val" style="color:var(--accent)">${latest ? Number(latest.total_asi).toFixed(1) : '0.0'}</div>
      <div class="kpi-sub">95% CI: [${latest ? Number(latest.ci95_low).toFixed(1) : '0'}, ${latest ? Number(latest.ci95_high).toFixed(1) : '0'}]</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">All-Time Frontier Peak</div>
      <div class="kpi-val" style="color:var(--green)">${best ? Number(best.total_asi).toFixed(1) : '0.0'}</div>
      <div class="kpi-sub">${esc(best?.label || '-')}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Climb Δ vs Baseline</div>
      <div class="kpi-val" style="color:${deltaVsBase >= 0 ? 'var(--green)' : 'var(--red)'}">${deltaStr}</div>
      <div class="kpi-sub">Avg Steps: <b>${latest?.avg_verified_steps ?? 0}</b> · Shallow Rej: <b>${latest?.shallow_cases_rejected ?? 0}</b></div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Objective Real Bugs</div>
      <div class="kpi-val" style="color:var(--purple)">${latest?.real_bugs ?? 0}</div>
      <div class="kpi-sub">False / Pedantry Bugs: ${latest?.false_bugs ?? 0}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">3-Run Stability Gate</div>
      <div class="kpi-val" style="color:${stab.stable ? 'var(--green)' : 'var(--amber)'}">${stab.stable ? 'STABLE' : (stab.ready ? `CV ${stab.cv_pct}%` : 'UNVERIFIED')}</div>
      <div class="kpi-sub">${stab.ready ? `Mean ${stab.mean_asi} ± ${stab.stddev_asi} (spread ${stab.spread_pct}%)` : 'Need three complete, comparable rounds'}</div>
    </div>
  </div>

  <div class="card chart-box">
    ${svg}
  </div>

  <div class="card">
    <h2>Latest Per-Target Objective Breakdown (${esc(latest?.label || 'No runs yet')})</h2>
    <div class="target-grid">
      ${perTargetCards || '<div class="subtitle">No target evaluations recorded yet.</div>'}
    </div>
  </div>

  <div class="card">
    <h2>Experiment Ledger (Append-Only)</h2>
    <table>
      <thead>
        <tr>
          <th>Iteration</th><th>Commit</th><th>Model</th>
          <th class="num">ASI [95% CI]</th><th class="num">Δ</th>
          <th class="num">Deep Cases (Steps)</th><th class="num">DB Tables</th>
          <th class="num">Real / False Bugs</th><th class="num">Wall</th>
        </tr>
      </thead>
      <tbody>${historyRows}</tbody>
    </table>
  </div>

  <div class="formula">
    <b>Scoring Rule (No Ceiling):</b>
    <code>ASI = Σ max(0, (TierWeight × (DB_Auth_Ops + DB_CRUD_Ops + DeepCases[≥6 steps] + PNG + Triad) + UnboundedRealBugs − 75×FalseBugs) × EfficiencyMultiplier)</code>
    — Shallow 1–5 step cases earn <b>0 pts</b>; static HTML lint with working user flow is penalized as a false bug (<b>−75</b>).
  </div>
</div>
</body>
</html>`;
}

export function renderAll({ historyPath = HISTORY_PATH, bin, outSvg = OUT_SVG, outHtml = OUT_HTML } = {}) {
  const runs = loadHistory(historyPath, bin);
  const svg = buildSvg(runs);
  const html = buildDashboardHtml(runs);
  fs.writeFileSync(outSvg, svg, 'utf8');
  fs.writeFileSync(outHtml, html, 'utf8');
  return { runs: runs.length, outSvg, outHtml };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = renderAll();
  console.log(JSON.stringify(res));
}
