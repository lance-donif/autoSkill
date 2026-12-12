import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const STATUS_MAP = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
};

const ROUTE_FILE_RE = /(?:^|\/)(?:routes?|router|pages?|views?)(?:\/|\.|$)/i;
const COMPONENT_FILE_RE = /(?:^|\/)(?:components?|widgets?|layouts?)(?:\/|\.)|\.(?:vue|jsx|tsx)$/i;
const SCHEMA_FILE_RE = /(?:^|\/)(?:schemas?|validators?|validation|forms?|models?)(?:\/|\.)/i;
const API_FILE_RE = /(?:^|\/)(?:api|apis|controllers?|handlers?|endpoints?|services?|server)(?:\/|\.)/i;
const OPENAPI_FILE_RE = /(?:openapi|swagger).*\.(?:json|ya?ml)$/i;
const REQ_FILE_RE = /(?:requirements?|prd|specs?)(?:\/|\.).*\.(?:md|txt|json)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const ROUTE_LINE_RE = /(?:path\s*[:=]\s*['"`]([^'"`]+)['"`]|router\.(?:get|post|put|patch|delete|use)\s*\(\s*['"`]([^'"`]+)['"`])/;
const API_LINE_RE = /\b(?:app|router|server)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`]+)['"`]/i;

export function classifyFileRole(filePath) {
  const normalized = String(filePath ?? '').replaceAll('\\', '/');
  if (!normalized) return 'other';
  if (TEST_FILE_RE.test(normalized)) return 'test';
  if (OPENAPI_FILE_RE.test(normalized)) return 'openapi';
  if (REQ_FILE_RE.test(normalized)) return 'requirement';
  if (API_FILE_RE.test(normalized)) return 'api';
  if (SCHEMA_FILE_RE.test(normalized)) return 'schema';
  if (ROUTE_FILE_RE.test(normalized)) return 'route';
  if (COMPONENT_FILE_RE.test(normalized)) return 'component';
  return 'other';
}

export function parseNameStatus(text) {
  const entries = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([AMDCR])(\d+)?\t+([^\t]+)(?:\t+([^\t]+))?$/.exec(line);
    if (!match) continue;
    const code = match[1];
    const status = STATUS_MAP[code] ?? 'modified';
    const isMove = code === 'R' || code === 'C';
    const path = isMove && match[4] ? match[4].trim() : match[3].trim();
    const oldPath = isMove && match[4] ? match[3].trim() : null;
    entries.push({
      path,
      old_path: oldPath,
      status,
      role: classifyFileRole(path),
      additions: 0,
      deletions: 0,
      added_lines: [],
      removed_lines: [],
    });
  }
  return entries;
}

function createFileEntry(path, oldPath = null) {
  return {
    path,
    old_path: oldPath,
    status: 'modified',
    role: classifyFileRole(path),
    additions: 0,
    deletions: 0,
    added_lines: [],
    removed_lines: [],
  };
}

function applyDiffHeaderLine(current, line) {
  if (line.startsWith('new file mode')) {
    current.status = 'added';
    return true;
  }
  if (line.startsWith('deleted file mode')) {
    current.status = 'deleted';
    return true;
  }
  if (line.startsWith('rename from ')) {
    current.old_path = line.slice('rename from '.length).trim();
    current.status = 'renamed';
    return true;
  }
  if (line.startsWith('rename to ')) {
    current.path = line.slice('rename to '.length).trim();
    current.role = classifyFileRole(current.path);
    current.status = 'renamed';
    return true;
  }
  return false;
}

function parseUnifiedDiff(diffText) {
  const files = [];
  let current = null;
  const lines = String(diffText ?? '').split(/\r?\n/);

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const nextPath = match ? match[2] : line.slice('diff --git '.length).trim();
      const prevPath = match && match[1] !== match[2] ? match[1] : null;
      current = createFileEntry(nextPath, prevPath);
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (applyDiffHeaderLine(current, line)) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@ ')) continue;
    if (line.startsWith('+')) {
      current.additions += 1;
      current.added_lines.push(line.slice(1));
    } else if (line.startsWith('-')) {
      current.deletions += 1;
      current.removed_lines.push(line.slice(1));
    }
  }
  return files;
}

function createBucket() {
  return { added: [], modified: [], deleted: [] };
}

function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function extractLineSymbols(lines, regex, formatter) {
  const found = [];
  for (const line of lines) {
    const match = regex.exec(line);
    if (!match) continue;
    const item = formatter(match);
    pushUnique(found, item);
  }
  return found;
}

function collectLineChanges(file, routes, apiHandlers) {
  const addedRoutes = extractLineSymbols(file.added_lines, ROUTE_LINE_RE, (m) => m[1] || m[2]);
  const removedRoutes = extractLineSymbols(file.removed_lines, ROUTE_LINE_RE, (m) => m[1] || m[2]);
  for (const item of addedRoutes) {
    pushUnique(removedRoutes.includes(item) ? routes.modified : routes.added, item);
  }
  for (const item of removedRoutes) {
    if (!addedRoutes.includes(item)) pushUnique(routes.deleted, item);
  }

  const addedApis = extractLineSymbols(file.added_lines, API_LINE_RE, (m) => `${m[1].toUpperCase()} ${m[2]}`);
  const removedApis = extractLineSymbols(file.removed_lines, API_LINE_RE, (m) => `${m[1].toUpperCase()} ${m[2]}`);
  for (const item of addedApis) {
    pushUnique(removedApis.includes(item) ? apiHandlers.modified : apiHandlers.added, item);
  }
  for (const item of removedApis) {
    if (!addedApis.includes(item)) pushUnique(apiHandlers.deleted, item);
  }
}

function bucketForStatus(bucket, status) {
  if (status === 'added') return bucket.added;
  if (status === 'deleted') return bucket.deleted;
  return bucket.modified;
}

function summarizeFiles(files) {
  const routes = createBucket();
  const components = createBucket();
  const schemas = createBucket();
  const apiHandlers = createBucket();
  const counts = { total_files: files.length, added: 0, modified: 0, deleted: 0, renamed: 0 };

  for (const file of files) {
    if (file.status === 'added') counts.added += 1;
    else if (file.status === 'deleted') counts.deleted += 1;
    else if (file.status === 'renamed') counts.renamed += 1;
    else counts.modified += 1;

    if (file.role === 'route') pushUnique(bucketForStatus(routes, file.status), file.path);
    else if (file.role === 'component') pushUnique(bucketForStatus(components, file.status), file.path);
    else if (file.role === 'schema') pushUnique(bucketForStatus(schemas, file.status), file.path);
    else if (file.role === 'api') pushUnique(bucketForStatus(apiHandlers, file.status), file.path);

    collectLineChanges(file, routes, apiHandlers);
  }

  return { routes, components, schemas, api_handlers: apiHandlers, summary: counts };
}

export function parseGitDiff(diffText) {
  const text = String(diffText ?? '');
  const files = text.includes('diff --git ') ? parseUnifiedDiff(text) : parseNameStatus(text);
  const categorized = summarizeFiles(files);
  return {
    source: 'git',
    files,
    ...categorized,
  };
}

function isSafeRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-');
}

function isDirectory(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function runGitDiff(repoPath, options) {
  const args = ['diff', '--unified=3', '--no-color'];
  if (options.staged) args.push('--cached');
  if (isSafeRef(options.baseRef)) {
    args.push(options.baseRef);
    if (isSafeRef(options.headRef)) args.push(options.headRef);
  }
  if (options.nameStatusOnly) {
    args.length = 0;
    args.push('diff', '--name-status', '--no-color');
    if (options.staged) args.push('--cached');
    if (isSafeRef(options.baseRef)) {
      args.push(options.baseRef);
      if (isSafeRef(options.headRef)) args.push(options.headRef);
    }
  }
  return execFileSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function analyzeGitChanges(input, options = {}) {
  if (input && typeof input === 'object') {
    if (typeof input.diffText === 'string') return parseGitDiff(input.diffText);
    if (typeof input.repoPath === 'string') {
      const diffText = runGitDiff(input.repoPath, { ...options, ...input });
      return { repo_path: input.repoPath, ...parseGitDiff(diffText) };
    }
  }
  if (typeof input === 'string' && !options.raw && isDirectory(input)) {
    const diffText = runGitDiff(input, options);
    return { repo_path: input, ...parseGitDiff(diffText) };
  }
  return parseGitDiff(typeof input === 'string' ? input : '');
}
