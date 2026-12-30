#!/usr/bin/env node
// Static API contract guard: verifies every active frontend/js API call (api(),
// operationRequest(), fetchOptional(), deleteSelection(), fetch('/api/...'), and href="/api/...")
// maps to an explicit route in cli/serve.blood, and verifies zero rr_not_implemented calls remain.
// Zero dependencies. Run in CI to prevent 404/mismatch drift between frontend/ and cli/serve.blood.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walkFiles(dir, ext, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'vendor') continue;
      walkFiles(full, ext, out);
    } else if (name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

// Retired 501 stub routes: kept empty; repo-wide rr_not_implemented must stay at zero.
const NOT_IMPLEMENTED_501_ROUTES = [];

// Known implemented route patterns in cli/serve.blood (checked by literal marker presence).
const BLOOD_ROUTES = [
  ['GET', '/api/status', '"/api/status"'],
  ['GET', '/api/diagnostics', '"/api/diagnostics"'],
  ['POST', '/api/diagnostics', 'req.path == "/api/diagnostics"'],
  ['GET', '/api/diagnostics/logs/download', '"/api/diagnostics/logs/download"'],
  ['GET', '/api/diagnostics/:id', '"/api/diagnostics/"'],
  ['GET', '/api/dashboard', '"/api/dashboard"'],
  ['GET', '/api/state-revision', '"/api/state-revision"'],
  ['GET', '/api/events', '"/api/events"'],
  ['GET', '/api/system/patch-status', '"/api/system/patch-status"'],
  ['GET', '/api/projects', '"/api/projects"'],
  ['POST', '/api/projects', '"/api/projects"'],
  ['GET', '/api/projects/:id', '"/api/projects/"'],
  ['PATCH', '/api/projects/:id', 'm == "PATCH"'],
  ['DELETE', '/api/projects/:id/session', '"/session"'],
  ['GET', '/api/projects/:id/inventory', '"/inventory"'],
  ['PUT', '/api/projects/:id/inventory', '"/inventory"'],
  ['GET', '/api/projects/:id/coverage/matrix', '"/coverage/matrix"'],
  ['GET', '/api/projects/:id/coverage/gaps', '"/coverage/gaps"'],
  ['GET', '/api/projects/:id/execution-tree', 'ev_execution_tree_json'],
  ['POST', '/api/projects/:id/design/generate', 'design_generate_core'],
  ['GET', '/api/projects/:id/active-context', '"/active-context"'],
  ['PUT', '/api/projects/:id/active-context', '"/active-context"'],
  ['PUT', '/api/projects/:id/environments', '"/environments"'],
  ['GET', '/api/projects/:id/folders', '"/folders"'],
  ['POST', '/api/projects/:id/folders', 'FolderCreateBody'],
  ['PATCH', '/api/projects/:id/folders/:id', '"/folders/"'],
  ['DELETE', '/api/projects/:id/folders/:id', '"/folders/"'],
  ['POST', '/api/projects/:id/folders/move-cases', '"/folders/move-cases"'],
  ['GET', '/api/projects/:id/cases/:id', '"/cases/"'],
  ['PUT', '/api/projects/:id/cases/:id', '"/cases/"'],
  ['DELETE', '/api/projects/:id/cases/:id', '"/cases/"'],
  ['GET', '/api/projects/:id/cases/:id/script', '"/script"'],
  ['GET', '/api/projects/:id/knowledge', 'extract_project_subpath(p, "/knowledge")'],
  ['GET', '/api/projects/:id/knowledge/metrics', '"/knowledge/metrics"'],
  ['GET', '/api/projects/:id/knowledge-search', '"/knowledge-search"'],
  ['GET', '/api/projects/:id/report', 'extract_project_subpath(req.path, "/report")'],
  ['GET', '/api/projects/:id/report/view', 'ev_report_view_json'],
  ['POST', '/api/projects/:id/report/xlsx', '"/report/xlsx"'],
  ['POST', '/api/cases', '"/api/cases"'],
  ['POST', '/api/cases/delete', '"/api/cases/delete"'],
  ['GET', '/api/case-definitions/:id/:id', '"/api/case-definitions/"'],
  ['GET', '/api/cases', '"/api/cases"'],
  ['GET', '/api/candidates/:id/cases/:id', '"/api/candidates/"'],
  ['GET', '/api/runs', '"/api/runs"'],
  ['POST', '/api/runs', 'req.path == "/api/runs"'],
  ['GET', '/api/results', '"/api/results"'],
  ['POST', '/api/runs/start', '"/api/runs/start"'],
  ['POST', '/api/runs/finish', '"/api/runs/finish"'],
  ['POST', '/api/runs/cancel', '"/api/runs/cancel"'],
  ['POST', '/api/runs/delete', '"/api/runs/delete"'],
  ['POST', '/api/runs/:id/rerun', 'ends_with("/rerun")'],
  ['GET', '/api/runs/:id', '"/api/runs/"'],
  ['DELETE', '/api/runs/:id', '"/api/runs/"'],
  ['GET', '/api/runs/:id/screenshots/:id', '"/screenshots/"'],
  ['POST', '/api/browser/run-pw', '"/api/browser/run-pw"'],
  ['POST', '/api/tasks', '"/api/tasks"'],
  ['GET', '/api/tasks', '"/api/tasks"'],
  ['PATCH', '/api/tasks/:id', '"/api/tasks/"'],
  ['GET', '/api/tasks/:id', '"/api/tasks/"'],
  ['DELETE', '/api/tasks/:id', '"/api/tasks/"'],
  ['POST', '/api/tasks/:id/run', 'ends_with("/run")'],
  ['GET', '/api/tasks/queue', '"/api/tasks/queue"'],
  ['GET', '/api/tasks/jobs/:id', '"/api/tasks/jobs/"'],
  ['POST', '/api/tasks/jobs/:id/cancel', '"/api/tasks/jobs/"'],
  ['POST', '/api/tasks/jobs/:id/reconcile', '"/api/tasks/jobs/"'],
  ['GET', '/api/tasks/:id/status', 'ends_with("/status")'],
  ['POST', '/api/tasks/:id/cancel', 'ends_with("/cancel")'],
  ['POST', '/api/tasks/:id/reconcile', 'ends_with("/reconcile")'],
  ['POST', '/api/tasks/:id/pause', 'ends_with("/pause")'],
  ['POST', '/api/tasks/:id/resume', 'ends_with("/resume")'],
  ['POST', '/api/tasks/:id/recover', 'ends_with("/recover")'],
  ['POST', '/api/tasks/worker/pause', '"/api/tasks/worker/pause"'],
  ['POST', '/api/tasks/worker/resume', '"/api/tasks/worker/resume"'],
  ['GET', '/api/knowledge', '"/api/knowledge"'],
  ['GET', '/api/recordings', '"/api/recordings"'],
  ['GET', '/api/secrets', '"/api/secrets"'],
  ['POST', '/api/secrets', '"/api/secrets"'],
  ['GET', '/api/secrets/:id', '"/api/secrets/"'],
  ['PUT', '/api/secrets/:id', '"/api/secrets/"'],
  ['DELETE', '/api/secrets/:id', '"/api/secrets/"'],
  ['GET', '/api/settings', '"/api/settings"'],
  ['PUT', '/api/settings', '"/api/settings"'],
  ['GET', '/api/data/status', '"/api/data/status"'],
  ['GET', '/api/data/export', '"/api/data/export"'],
  ['POST', '/api/data/import', '"/api/data/import"'],
  ['POST', '/api/data/clear', '"/api/data/clear"'],
  ['POST', '/api/load-tests', 'req.path == "/api/load-tests"'],
  ['GET', '/api/load-tests', '"/api/load-tests"'],
  ['GET', '/api/platform-accounts', '"/api/platform-accounts"'],
  ['GET', '/api/project-materials', '"/api/project-materials"'],
  ['GET', '/api/project-materials/:id', '"/api/project-materials/"'],
  ['GET', '/api/project-materials/:id/knowledge', 'knowledge_list_json'],
  ['POST', '/api/project-materials/:id/knowledge', 'PmKnowledgeCreateBody'],
  ['GET', '/api/project-materials/:id/knowledge/:id', 'PmKnowledgeUpdateBody'],
  ['PUT', '/api/project-materials/:id/knowledge/:id', 'PmKnowledgeUpdateBody'],
  ['DELETE', '/api/project-materials/:id/knowledge/:id', 'PmKnowledgeDeleteBody'],
  ['GET', '/api/sync', '"/api/sync"'],
  ['GET', '/api/sync/conflicts', '"/api/sync/conflicts"'],
];

// Deferred frontend calls: target is zero.
const KNOWN_DEFERRED_CALLS = new Set([]);

function normalizePath(raw) {
  let s = raw
    .split('?')[0]
    .split('${scopeQuery')[0]
    .replace(/\$\{[^}]+\}/g, ':id')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '');
  if (!s.startsWith('/')) s = '/' + s;
  if (s === '/') return '';
  if (!s.startsWith('/api/')) s = '/api' + s;
  return s;
}

// Split top-level '+' outside quotes/parens/braces.
function splitTopLevelPlus(expr) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < expr.length) {
        cur += expr[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1;
      cur += ch;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1;
      cur += ch;
    } else if (ch === '+' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function unwrapParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    let depth = 0;
    let quote = '';
    let wrapsAll = true;
    for (let i = 0; i < t.length; i += 1) {
      const ch = t[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < t.length - 1) { wrapsAll = false; break; }
      }
    }
    if (!wrapsAll) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

function splitTopLevelTernary(expr) {
  const s = unwrapParens(expr);
  let depth = 0;
  let quote = '';
  let qIdx = -1;
  let colonIdx = -1;
  let nested = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    else if (depth === 0 && ch === '?') {
      if (s[i + 1] === '?' || s[i + 1] === '.') { i += 1; continue; }
      if (qIdx === -1) qIdx = i;
      else nested += 1;
    } else if (depth === 0 && ch === ':' && qIdx !== -1) {
      if (nested === 0) { colonIdx = i; break; }
      nested -= 1;
    }
  }
  if (qIdx === -1 || colonIdx === -1) return null;
  return [s.slice(qIdx + 1, colonIdx).trim(), s.slice(colonIdx + 1).trim()];
}

function stripTemplateVars(val) {
  return val.split('${scopeQuery')[0].split('?')[0].replace(/\$\{[^}]+\}/g, ':id');
}

function expandPathExpr(expr, endpointVars = new Map()) {
  const t = unwrapParens(expr);
  const tern = splitTopLevelTernary(t);
  if (tern) {
    return [...expandPathExpr(tern[0], endpointVars), ...expandPathExpr(tern[1], endpointVars)];
  }
  const parts = splitTopLevelPlus(t);
  if (!parts.length) return [];
  let prefixes = [''];
  for (let i = 0; i < parts.length; i += 1) {
    const part = unwrapParens(parts[i]);
    if (i > 0 && (/^['"`]\?/.test(part) || /^query\b/.test(part) || /^scopeQuery\b/.test(part))) {
      break;
    }
    const innerTern = splitTopLevelTernary(part);
    if (innerTern) {
      const a = expandRawPart(innerTern[0], endpointVars);
      const b = expandRawPart(innerTern[1], endpointVars);
      const alts = [...a, ...b];
      if (!alts.length) return [];
      const next = [];
      for (const p of prefixes) for (const alt of alts) next.push(p + alt);
      prefixes = next;
      continue;
    }
    const lit = part.match(/^([`'"])([\s\S]*)\1$/);
    if (lit) {
      let val = lit[2];
      const cutScope = val.indexOf('${scopeQuery');
      if (cutScope >= 0) {
        prefixes = prefixes.map((p) => p + stripTemplateVars(val.slice(0, cutScope)));
        break;
      }
      if (val.includes('?')) {
        val = val.split('?')[0];
        prefixes = prefixes.map((p) => p + stripTemplateVars(val));
        break;
      }
      val = stripTemplateVars(val);
      prefixes = prefixes.map((p) => p + val);
      continue;
    }
    if (endpointVars.has(part)) {
      const v = endpointVars.get(part);
      prefixes = prefixes.map((p) => p + v);
      continue;
    }
    if (part.startsWith('encodeURIComponent(') || /^[A-Za-z_][\w.]*$/.test(part)) {
      if (i === 0) return []; // bare variable without leading path literal
      prefixes = prefixes.map((p) => p + ':id');
      continue;
    }
    return [];
  }
  return prefixes.map((p) => normalizePath(p)).filter((p) => p && p !== '/api');
}

function expandRawPart(part, endpointVars) {
  const p = unwrapParens(part);
  const subParts = splitTopLevelPlus(p);
  if (subParts.length > 1) {
    let acc = [''];
    for (const sp of subParts) {
      const items = expandRawPart(sp, endpointVars);
      if (!items.length) return [];
      const next = [];
      for (const a of acc) for (const b of items) next.push(a + b);
      acc = next;
    }
    return acc;
  }
  const lit = p.match(/^([`'"])([\s\S]*)\1$/);
  if (lit) return [stripTemplateVars(lit[2])];
  if (endpointVars.has(p)) return [endpointVars.get(p)];
  if (p.startsWith('encodeURIComponent(') || /^[A-Za-z_][\w.]*$/.test(p)) return [':id'];
  return [];
}

function extractEndpointVars(txt) {
  const vars = new Map();
  // Match: this.endpoint = '/project-materials/' + encodeURIComponent(...) + '/knowledge'
  for (const m of txt.matchAll(/(this\.[A-Za-z_]\w*)\s*=\s*([`'"]\/[^;]+);/g)) {
    const lhs = m[1];
    const expanded = expandPathExpr(m[2].trim());
    if (expanded.length === 1) vars.set(lhs, expanded[0].replace(/^\/api/, ''));
  }
  return vars;
}

// Strict method extractor: never silently downgrades unknown dynamic methods to GET.
function extractMethods(optsRaw, defaultMethod = 'GET') {
  if (!optsRaw || !/\bmethod\s*:/.test(optsRaw)) return [defaultMethod];
  const prop = optsRaw.match(/\bmethod\s*:\s*([^,}\n]+)/);
  if (!prop) return ['UNKNOWN'];
  const rhs = prop[1].trim();
  const lit = rhs.match(/^['"]([A-Za-z]+)['"]$/);
  if (lit) return [lit[1].toUpperCase()];
  const tern = splitTopLevelTernary(rhs);
  if (tern) {
    const m1 = tern[0].match(/^['"]([A-Za-z]+)['"]$/);
    const m2 = tern[1].match(/^['"]([A-Za-z]+)['"]$/);
    if (m1 && m2) return [m1[1].toUpperCase(), m2[1].toUpperCase()];
  }
  return ['UNKNOWN'];
}

function extractCallArgs(txt, openParenIdx) {
  let depth = 1;
  let i = openParenIdx + 1;
  let argStart = i;
  const args = [];
  let quote = '';
  while (i < txt.length && depth > 0) {
    const ch = txt[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        args.push(txt.slice(argStart, i).trim());
        break;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(txt.slice(argStart, i).trim());
      argStart = i + 1;
    }
    i += 1;
  }
  return args;
}

function pushExpanded(found, methods, paths, file, source) {
  if (methods.length === 2 && paths.length === 2) {
    found.push({ method: methods[0], path: paths[0], file, source });
    found.push({ method: methods[1], path: paths[1], file, source });
    return;
  }
  for (const path of paths) {
    for (const method of methods) {
      found.push({ method, path, file, source });
    }
  }
}

function scanFileCalls(file, txt) {
  const found = [];
  const endpointVars = extractEndpointVars(txt);

  // 1) api(<expr> [, { method: ... }])
  for (const m of txt.matchAll(/\bapi\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[1] || '';
    if (!arg || arg === 'path' || arg === 'caseUrl') continue;
    if (/^`\$\{/.test(arg)) continue;
    const paths = expandPathExpr(arg, endpointVars);
    if (!paths.length) continue;
    pushExpanded(found, extractMethods(opts, 'GET'), paths, file, arg);
  }

  // 2) operationRequest(<expr>, body, ...) -> default POST
  for (const m of txt.matchAll(/\boperationRequest\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    if (!arg) continue;
    const paths = expandPathExpr(arg, endpointVars);
    if (!paths.length) continue;
    pushExpanded(found, ['POST'], paths, file, arg);
  }

  // 3) fetchOptional(<expr> [, { method: ... }]) -> default GET
  for (const m of txt.matchAll(/\bfetchOptional\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[1] || '';
    if (!arg) continue;
    const paths = expandPathExpr(arg, endpointVars);
    if (!paths.length) continue;
    pushExpanded(found, extractMethods(opts, 'GET'), paths, file, arg);
  }

  // 4) deleteSelection(<expr>, items [, { method: ... }]) -> default DELETE
  for (const m of txt.matchAll(/\bdeleteSelection\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[2] || '';
    if (!arg) continue;
    const paths = expandPathExpr(arg, endpointVars);
    if (!paths.length) continue;
    pushExpanded(found, extractMethods(opts, 'DELETE'), paths, file, arg);
  }

  // 5) fetch('/api/...' or `/api/...` or '/api/' + ...)
  for (const m of txt.matchAll(/\bfetch\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[1] || '';
    if (!/^[`'"]\/api\//.test(arg)) continue;
    const paths = expandPathExpr(arg, endpointVars);
    if (!paths.length) continue;
    pushExpanded(found, extractMethods(opts, 'GET'), paths, file, arg);
  }

  // 6) href="/api/..." or href: '/api/...' or href: `/api/...`
  for (const m of txt.matchAll(/\bhref\s*[:=]\s*([`'"])(\/api\/[^`'"]*)\1/g)) {
    const norm = normalizePath(m[2]);
    if (!norm || norm === '/api') continue;
    found.push({ method: 'GET', path: norm, file, source: m[2] });
  }

  return found;
}

const bloodSrc = readFileSync('cli/serve.blood', 'utf8');
const knownKeys = new Set();
const brokenImpl = [];

for (const [method, path, marker] of BLOOD_ROUTES) {
  knownKeys.add(`${method} ${path}`);
  if (!bloodSrc.includes(marker)) brokenImpl.push(`${method} ${path} (missing marker ${marker})`);
}

for (const [method, path, marker] of NOT_IMPLEMENTED_501_ROUTES) {
  knownKeys.add(`${method} ${path}`);
  if (!bloodSrc.includes(marker)) brokenImpl.push(`${method} ${path} (missing 501 marker ${marker})`);
}

// Verify zero rr_not_implemented references remain anywhere in cli/.
const notImplHits = [];
for (const file of walkFiles('cli', '.blood')) {
  const txt = readFileSync(file, 'utf8');
  if (txt.includes('rr_not_implemented')) {
    notImplHits.push(file);
  }
}

const missing = [];
const deferredSeen = new Set();
let scannedCalls = 0;

for (const file of walkFiles('frontend/js', '.js')) {
  const txt = readFileSync(file, 'utf8');
  for (const call of scanFileCalls(file, txt)) {
    scannedCalls += 1;
    const key = `${call.method} ${call.path}`;
    if (KNOWN_DEFERRED_CALLS.has(key)) {
      deferredSeen.add(key);
      continue;
    }
    if (knownKeys.has(key)) continue;
    missing.push(`${key}  (${file}: ${call.source})`);
  }
}

if (brokenImpl.length || missing.length || notImplHits.length || deferredSeen.size > 0) {
  if (brokenImpl.length) {
    console.error('BROKEN BLOOD ROUTE MARKERS:\n  ' + brokenImpl.join('\n  '));
  }
  if (notImplHits.length) {
    console.error('RESIDUAL rr_not_implemented REFERENCES:\n  ' + notImplHits.join('\n  '));
  }
  if (missing.length) {
    console.error('UNMAPPED FRONTEND API CALLS:\n  ' + [...new Set(missing)].sort().join('\n  '));
  }
  if (deferredSeen.size > 0) {
    console.error('DEFERRED CALLS REMAINING:\n  ' + [...deferredSeen].sort().join('\n  '));
  }
  process.exit(1);
}

console.log(
  `API_CONTRACTS_OK (verified=${BLOOD_ROUTES.length}, explicit_501=${NOT_IMPLEMENTED_501_ROUTES.length}, rr_not_implemented=0, scanned_calls=${scannedCalls}, deferred_known=${deferredSeen.size})`
);
