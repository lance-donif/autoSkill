#!/usr/bin/env node
// Static API contract guard: verifies every active frontend/js API call (literal api(),
// dynamically concatenated api(), this.endpoint + ..., fetch('/api/...'), and href="/api/...")
// maps to an explicit route in cli/serve.blood (either implemented or explicitly returning 501).
// Zero dependencies. Run in CI to prevent 404/mismatch drift between frontend/ and cli/serve.blood.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walkJs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'vendor') continue;
      walkJs(full, out);
    } else if (name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

// Routes that honestly return HTTP 501 JSON with error_code: "not_implemented" in cli/serve.blood.
// Do NOT list fake 200 routes here; frontend legacy links (e.g. /postman, /error-pack) are tracked explicitly.
const NOT_IMPLEMENTED_501_ROUTES = [
  ['GET', '/api/projects/:id/postman', 'postman_export_not_implemented'],
  ['GET', '/api/runs/:id/error-pack', 'error_pack_not_implemented'],
  ['POST', '/api/project-materials/:id/knowledge/raw', 'raw_material_upload_not_implemented'],
  ['PUT', '/api/platform-accounts/:id', 'platform_account_update_not_implemented'],
  ['POST', '/api/data/export', 'zip_export_unsupported_use_get_api_data_export'],
  ['POST', '/api/sync/export', 'endpoint_unsupported_in_blood_cli'],
  ['POST', '/api/sync/import', 'endpoint_unsupported_in_blood_cli'],
  ['POST', '/api/sync/scan', 'endpoint_unsupported_in_blood_cli'],
  ['POST', '/api/system/apply-patch', 'endpoint_unsupported_in_blood_cli'],
];

// Known implemented route patterns in cli/serve.blood (checked by literal marker presence).
const BLOOD_ROUTES = [
  ['GET', '/api/status', '"/api/status"'],
  ['GET', '/api/diagnostics', '"/api/diagnostics"'],
  ['POST', '/api/diagnostics', 'req.path == "/api/diagnostics"'],
  ['GET', '/api/diagnostics/logs/download', '"/api/diagnostics/logs/download"'],
  ['GET', '/api/diagnostics/:id', '"/api/diagnostics/"'],
  ['GET', '/api/dashboard', '"/api/dashboard"'],
  ['GET', '/api/state-revision', '"/api/state-revision"'],
  ['GET', '/api/system/patch-status', '"/api/system/patch-status"'],
  ['GET', '/api/projects', '"/api/projects"'],
  ['GET', '/api/projects/:id', '"/api/projects/"'],
  ['PATCH', '/api/projects/:id', 'm == "PATCH"'],
  ['DELETE', '/api/projects/:id/session', '"/session"'],
  ['GET', '/api/projects/:id/inventory', '"/inventory"'],
  ['GET', '/api/projects/:id/coverage/matrix', '"/coverage/matrix"'],
  ['GET', '/api/projects/:id/coverage/gaps', '"/coverage/gaps"'],
  ['GET', '/api/projects/:id/execution-tree', 'build_execution_tree_json'],
  ['POST', '/api/projects/:id/design/generate', 'design_generate_core'],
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
  ['GET', '/api/projects/:id/report', 'extract_project_subpath(p, "/report")'],
  ['GET', '/api/projects/:id/report/view', 'build_report_view_json'],
  ['POST', '/api/projects/:id/report/xlsx', '"/report/xlsx"'],
  ['POST', '/api/cases/delete', '"/api/cases/delete"'],
  ['GET', '/api/case-definitions/:id/:id', '"/api/case-definitions/"'],
  ['GET', '/api/cases', '"/api/cases"'],
  ['GET', '/api/runs', '"/api/runs"'],
  ['GET', '/api/runs/:id', '"/api/runs/"'],
  ['GET', '/api/runs/:id/screenshots/:id', '"/screenshots/"'],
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
  ['GET', '/api/secrets', '"/api/secrets"'],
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

// Known frontend-only legacy or unimplemented dynamic expressions that are NOT active Blood CLI routes.
const KNOWN_DEFERRED_CALLS = new Set([
  'GET /api/projects/:id/postman', // explicitly returns 501 not_implemented
  'GET /api/runs/:id/error-pack', // explicitly returns 501 not_implemented
  'POST /api/project-materials/:id/knowledge/raw', // explicitly returns 501 not_implemented
  'PUT /api/platform-accounts/:id', // explicitly returns 501 not_implemented
]);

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

// Parse a simple JS string-concatenation expression into a normalized path pattern.
function parseConcatExpr(expr, endpointVars = new Map()) {
  const parts = expr.split(/\s*\+\s*/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (i > 0 && (/^['"`]\?/.test(part) || /^query\b/.test(part) || /^scopeQuery\b/.test(part))) {
      break;
    }
    const lit = part.match(/^([`'"])([\s\S]*)\1$/);
    if (lit) {
      let val = lit[2];
      if (val.includes('?')) {
        out += val.split('?')[0];
        break;
      }
      out += val;
      continue;
    }
    if (endpointVars.has(part)) {
      out += endpointVars.get(part);
      continue;
    }
    if (part.startsWith('encodeURIComponent(') || /^[A-Za-z_][\w.]*$/.test(part)) {
      if (i === 0) return null; // bare variable without leading path literal
      out += ':id';
      continue;
    }
    // Unsupported complex expression
    return null;
  }
  return out ? normalizePath(out) : null;
}

function extractEndpointVars(txt) {
  const vars = new Map();
  // Match: this.endpoint = '/project-materials/' + encodeURIComponent(...) + '/knowledge'
  for (const m of txt.matchAll(/(this\.[A-Za-z_]\w*)\s*=\s*([`'"]\/[^;]+);/g)) {
    const lhs = m[1];
    const rhs = m[2].trim();
    const norm = parseConcatExpr(rhs);
    if (norm) vars.set(lhs, norm.replace(/^\/api/, ''));
  }
  return vars;
}

function extractMethod(optsRaw) {
  if (!optsRaw) return 'GET';
  const m = optsRaw.match(/method\s*:\s*['"]([A-Za-z]+)['"]/);
  return m ? m[1].toUpperCase() : 'GET';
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

function scanFileCalls(file, txt) {
  const found = [];
  const endpointVars = extractEndpointVars(txt);

  // 1) api(<literal or concat expr> [, { method: ... }])
  for (const m of txt.matchAll(/\bapi\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[1] || '';
    if (!arg || arg === 'path' || arg === 'caseUrl') continue;
    if (/^`\$\{/.test(arg)) continue;
    if (arg.includes('?') && !arg.match(/^[`'"]/)) continue;
    const norm = parseConcatExpr(arg, endpointVars);
    if (!norm || norm === '/api') continue;
    found.push({ method: extractMethod(opts), path: norm, file, source: arg });
  }

  // 2) deleteSelection(this.endpoint + '/' + encodeURIComponent(item.id), ...)
  for (const m of txt.matchAll(/\bdeleteSelection\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    if (!arg.startsWith('this.')) continue;
    const norm = parseConcatExpr(arg, endpointVars);
    if (!norm || norm === '/api') continue;
    found.push({ method: 'DELETE', path: norm, file, source: arg });
  }

  // 3) fetch('/api/...' or `/api/...` or '/api/' + ...)
  for (const m of txt.matchAll(/\bfetch\(/g)) {
    const args = extractCallArgs(txt, m.index + m[0].length - 1);
    const arg = (args[0] || '').trim();
    const opts = args[1] || '';
    if (!/^[`'"]\/api\//.test(arg)) continue;
    const norm = parseConcatExpr(arg, endpointVars);
    if (!norm || norm === '/api') continue;
    found.push({ method: extractMethod(opts), path: norm, file, source: arg });
  }

  // 4) href="/api/..." or href: '/api/...' or href: `/api/...`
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

const missing = [];
const deferredSeen = new Set();
let scannedCalls = 0;

for (const file of walkJs('frontend/js')) {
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

if (brokenImpl.length || missing.length) {
  if (brokenImpl.length) {
    console.error('BROKEN BLOOD ROUTE MARKERS:\n  ' + brokenImpl.join('\n  '));
  }
  if (missing.length) {
    console.error('UNMAPPED FRONTEND API CALLS:\n  ' + [...new Set(missing)].sort().join('\n  '));
  }
  process.exit(1);
}

console.log(
  `API_CONTRACTS_OK (verified=${BLOOD_ROUTES.length}, explicit_501=${NOT_IMPLEMENTED_501_ROUTES.length}, scanned_calls=${scannedCalls}, deferred_known=${deferredSeen.size})`
);
