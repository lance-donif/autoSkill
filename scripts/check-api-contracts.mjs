#!/usr/bin/env node
// Static API contract guard: verifies every active frontend/js API call maps to a route in cli/serve.blood.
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

// Intentionally deferred/unwired legacy TS-era UI routes (do not fake 200 for these).
const ALLOWLIST_LEGACY = new Set([]);

// Known implemented route patterns in cli/serve.blood (checked by literal presence below).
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
  ['GET', '/api/projects/:id/execution-tree', '"/execution-tree"'],
  ['POST', '/api/projects/:id/design/generate', '"/design/generate"'],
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
  ['POST', '/api/cases/delete', '"/api/cases/delete"'],
  ['GET', '/api/case-definitions/:id/:id', '"/api/case-definitions/"'],
  ['GET', '/api/cases', '"/api/cases"'],
  ['GET', '/api/runs', '"/api/runs"'],
  ['GET', '/api/runs/:id', '"/api/runs/"'],
  ['GET', '/api/runs/:id/screenshots/:step', '"/screenshots/"'],
  ['POST', '/api/tasks', '"/api/tasks"'],
  ['GET', '/api/tasks', '"/api/tasks"'],
  ['PATCH', '/api/tasks/:id', '"/api/tasks/"'],
  ['DELETE', '/api/tasks/:id', '"/api/tasks/"'],
  ['POST', '/api/tasks/:id/run', 'ends_with("/run")'],
  ['GET', '/api/secrets', '"/api/secrets"'],
  ['GET', '/api/settings', '"/api/settings"'],
  ['PUT', '/api/settings', '"/api/settings"'],
  ['POST', '/api/projects/:id/report/xlsx', '"/report/xlsx"'],
  ['GET', '/api/data/status', '"/api/data/status"'],
  ['GET', '/api/data/export', '"/api/data/export"'],
  ['POST', '/api/data/import', '"/api/data/import"'],
  ['POST', '/api/data/clear', '"/api/data/clear"'],
  ['POST', '/api/load-tests', 'req.path == "/api/load-tests"'],
  ['GET', '/api/load-tests', '"/api/load-tests"'],
  ['GET', '/api/platform-accounts', '"/api/platform-accounts"'],
  ['GET', '/api/project-materials', '"/api/project-materials"'],
  ['GET', '/api/sync', '"/api/sync"'],
  ['GET', '/api/sync/conflicts', '"/api/sync/conflicts"'],
];

const bloodSrc = readFileSync('cli/serve.blood', 'utf8');
const knownKeys = new Set();
const brokenImpl = [];
for (const [method, path, marker] of BLOOD_ROUTES) {
  knownKeys.add(`${method} ${path}`);
  if (!bloodSrc.includes(marker)) brokenImpl.push(`${method} ${path} (missing marker ${marker})`);
}

const missing = [];
for (const file of walkJs('frontend/js')) {
  const txt = readFileSync(file, 'utf8');
  for (const m of txt.matchAll(/api\(\s*([`'"])(\/[^`'"\s]*)\1(?:\s*,\s*\{\s*method:\s*['"](\w+)['\"])?/g)) {
    const raw = m[2];
    const method = (m[3] || 'GET').toUpperCase();
    let norm = raw.split('?')[0].split('${scopeQuery')[0].replace(/\$\{[^}]+\}/g, ':id').replace(/\/+$/, '');
    if (!norm || norm === '/' || norm.startsWith('/api')) continue;
    const key = `${method} /api${norm}`;
    if (knownKeys.has(key) || ALLOWLIST_LEGACY.has(key)) continue;
    missing.push(`${key}  (${file})`);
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
console.log(`API_CONTRACTS_OK (verified=${BLOOD_ROUTES.length}, deferred_legacy=${ALLOWLIST_LEGACY.size})`);
