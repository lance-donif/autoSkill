// Build sanitized error-report ZIP packages for failed or blocked runs.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve as resolvePath } from 'node:path';
import * as dataRefs from './data-refs.mjs';
import { now, one, rows } from './database.mjs';
import { atomicWrite, isDirectory, isFile, isInside, isRecord, readJson, stableJson } from './files.mjs';
import { errorDir, localPath, workspace } from './paths.mjs';
import { getAccount } from './platform-accounts.mjs';
import { cases as projectCases, projectDocuments } from './projects.mjs';
import { sliceForRun } from './runtime-log.mjs';
import { getSecret, references as secretReferences } from './secrets.mjs';
import { stripPasswords } from './sync-conflicts.mjs';
import { openZip, packZip } from './zip.mjs';

export const SAFE_NAME = /[^A-Za-z0-9._-]+/g;

const SKIP_BASENAMES = new Set([
  'session.json',
  'storage-state.json',
  'credentials.json',
  'auth.json',
]);

const TEXT_EXTENSIONS = new Set([
  '.txt', '.log', '.json', '.jsonl', '.md', '.xml', '.html', '.htm', '.csv', '.yaml', '.yml', '.har', '.mjs', '.js',
]);

export class RunNotFoundError extends Error {}

function safeSegment(value, fallback = 'item') {
  const cleaned = String(value || '').replace(SAFE_NAME, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function loadRunRow(runId, rootDir = workspace()) {
  const row = one('SELECT * FROM runs WHERE id=?', [String(runId)], rootDir);
  if (!row) throw new RunNotFoundError(`运行记录不存在：${runId}`);
  const payload = row.payload ? (isRecord(row.payload) ? row.payload : JSON.parse(row.payload)) : {};
  return { ...row, ...payload, id: row.id, project_id: row.project_id };
}

function collectSecrets(runRecord, rootDir = workspace()) {
  const secrets = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.length >= 3) secrets.add(value);
  };
  const projectId = runRecord.project_id;
  if (projectId) {
    try {
      const docs = projectDocuments(projectId, rootDir);
      const auth = docs.auth || {};
      add(auth.password);
      for (const secretName of Object.values(auth.secrets || {})) {
        if (typeof secretName === 'string') {
          try {
            add(getSecret(secretName, rootDir));
          } catch {
            // Secret might not be configured locally.
          }
        }
      }
      const envs = docs.config?.environments;
      const envList = Array.isArray(envs) ? envs : (isRecord(envs) ? Object.values(envs) : []);
      for (const env of envList) {
        if (isRecord(env) && isRecord(env.variables)) {
          for (const [k, v] of Object.entries(env.variables)) {
            if (/pass|secret|token|key|auth/i.test(k)) add(v);
          }
        }
      }
      let allCases = [];
      try {
        allCases = projectCases(projectId, { activeOnly: false, root: rootDir });
      } catch {
        allCases = [];
      }
      for (const refName of secretReferences([docs.config, docs.auth, allCases])) {
        try {
          add(getSecret(refName, rootDir));
        } catch {
          // Ignore unconfigured secret references.
        }
      }
    } catch {
      // Project may have been deleted; continue with available run metadata.
    }
  }
  if (runRecord.input_manifest) {
    try {
      const manifestPath = dataRefs.resolve(runRecord.input_manifest, rootDir);
      const manifest = isFile(manifestPath) ? readJson(manifestPath) : null;
      if (isRecord(manifest)) {
        for (const val of Object.values(manifest.credentials || {})) add(val);
        for (const val of Object.values(manifest._account_credentials || {})) {
          if (typeof val === 'string') {
            add(val);
          } else if (isRecord(val)) {
            add(val.password);
            if (isRecord(val.variables)) {
              for (const item of Object.values(val.variables)) add(item);
            }
          }
        }
      }
    } catch {
      // Ignore missing or unmapped input manifests.
    }
  }
  const accountId = runRecord.account?.account_id || runRecord.account_id || '';
  if (accountId) {
    try {
      const acct = getAccount(accountId, { includePassword: true, root: rootDir });
      add(acct?.password);
    } catch {
      // Ignore missing platform account.
    }
  }
  return secrets;
}

function sanitizeText(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.replaceAll(secret, '***');
  }
  out = out.replace(/((?:authorization|bearer|password|passwd|secret|token)["']?\s*[:=]\s*["']?)([^\s"',}\]]+)/gi, '$1***');
  return out;
}

function sanitizeValue(value, secrets) {
  if (typeof value === 'string') return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets));
  if (isRecord(value)) {
    const cleaned = stripPasswords(value);
    const out = {};
    for (const [k, v] of Object.entries(cleaned)) {
      out[k] = sanitizeValue(v, secrets);
    }
    return out;
  }
  return value;
}

function collectEvidenceFiles(evidenceDir) {
  if (!isDirectory(evidenceDir)) return [];
  const rootReal = resolvePath(evidenceDir);
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (!isInside(rootReal, full)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SKIP_BASENAMES.has(entry.name.toLowerCase())) continue;
      const rel = relative(rootReal, full).replaceAll('\\', '/');
      if (rel.startsWith('..') || rel.includes('..')) continue;
      found.push({ full, rel });
    }
  };
  walk(rootReal);
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

function runEvidenceDir(runId, rootDir = workspace()) {
  return join(localPath(rootDir), 'runs', safeSegment(runId, 'run'));
}

export function hasErrorPack(runId, { root = workspace() } = {}) {
  try {
    const run = loadRunRow(runId, root);
    if (isFile(join(localPath(root), 'error-packs', `${safeSegment(runId)}.zip`))) return true;
    const status = String(run.status || '').toLowerCase();
    if (['fail', 'failed', 'error', 'blocked', 'flaky'].includes(status)) return true;
    return collectEvidenceFiles(runEvidenceDir(runId, root)).length > 0;
  } catch {
    return false;
  }
}

export function buildZip(runId, outputPath = null, { root = workspace() } = {}) {
  const run = loadRunRow(runId, root);
  const secrets = collectSecrets(run, root);
  const safeRun = sanitizeValue(run, secrets);
  const entries = [];
  const manifestFiles = [];

  const addEntry = (name, data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    entries.push({ name, data: buf });
    manifestFiles.push({ path: name, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex') });
  };

  addEntry('run.json', stableJson(safeRun));

  const logEntries = sliceForRun(runId, run.started_at || run.created_at || null, run.finished_at || null, { root });
  if (logEntries.length > 0) {
    const logText = logEntries.map((item) => stableJson(sanitizeValue(item, secrets))).join('\n') + '\n';
    addEntry('runtime-log.jsonl', logText);
  }

  const evidenceDir = runEvidenceDir(runId, root);
  for (const file of collectEvidenceFiles(evidenceDir)) {
    const ext = extname(file.rel).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
      const raw = readFileSync(file.full, 'utf8');
      if (ext === '.json') {
        try {
          const parsed = JSON.parse(raw);
          addEntry(`evidence/${file.rel}`, stableJson(sanitizeValue(parsed, secrets)));
          continue;
        } catch {
          // Fall back to line-level text sanitization for malformed JSON.
        }
      }
      addEntry(`evidence/${file.rel}`, sanitizeText(raw, secrets));
    } else {
      addEntry(`evidence/${file.rel}`, readFileSync(file.full));
    }
  }

  const manifest = {
    schema_version: 1,
    run_id: String(runId),
    project_id: String(run.project_id || ''),
    status: String(run.status || ''),
    created_at: now(),
    files: manifestFiles,
  };
  entries.push({ name: 'manifest.json', data: Buffer.from(stableJson(manifest), 'utf8') });

  const zipBytes = packZip(entries, { deterministic: true });
  const destination = outputPath
    ? resolvePath(String(outputPath))
    : join(localPath(root), 'error-packs', `${safeSegment(runId)}.zip`);
  mkdirSync(dirname(destination), { recursive: true });
  atomicWrite(destination, zipBytes);

  return {
    run_id: String(runId),
    project_id: String(run.project_id || ''),
    path: destination,
    size: zipBytes.length,
    files: manifestFiles.map((item) => item.path),
  };
}

export function archiveExternal(runId, { root = workspace() } = {}) {
  const directory = errorDir(root);
  if (!directory) return null;
  const run = loadRunRow(runId, root);
  const status = String(run.status || '').toLowerCase();
  if ((run.family || 'replay') !== 'replay' || run.trigger === 'login'
      || !['fail', 'failed', 'error', 'blocked', 'flaky'].includes(status)) return null;

  const secrets = collectSecrets(run, root);
  const evidence = rows(
    `SELECT case_id, case_title, kind, status, category, reason, duration_ms,
            CASE WHEN json_valid(detail) THEN json_extract(detail, '$.request.method') END AS request_method,
            CASE WHEN json_valid(detail) THEN json_extract(detail, '$.response.status') END AS response_status,
            CASE WHEN json_valid(detail) THEN json_extract(detail, '$.response.bytes') END AS response_bytes,
            (SELECT json_group_array(json_extract(j.value, '$.name'))
             FROM json_each(CASE WHEN json_valid(detail) THEN detail ELSE '{}' END, '$.assertions') j
             WHERE CASE WHEN json_valid(j.value) THEN json_extract(j.value, '$.passed') END = 0) AS failed_names
       FROM results WHERE run_id = ? AND lower(status) IN ('fail','failed','error','blocked','flaky')
       ORDER BY rowid`,
    [String(runId)], root,
  );
  // The external directory is consumed by other processes. Never export free-form
  // reasons, expected/actual values, bodies, or headers to that boundary.
  const errors = evidence.map(({ failed_names: names, reason: _reason, ...item }) => ({
    ...item,
    reason: item.category === 'assertion_failed' ? '业务断言未通过' : '回放失败或受阻，请查看本机运行记录',
    assertion_paths: [...new Set(JSON.parse(names || '[]')
      .map((name) => /^字段 (\/[A-Za-z0-9_~./-]{0,180})$/.exec(String(name ?? ''))?.[1])
      .filter(Boolean))],
  }));
  const recordedAt = String(run.finished_at || now());
  const day = /^\d{4}-\d{2}-\d{2}/.exec(recordedAt)?.[0] ?? String(now()).slice(0, 10);
  const output = join(directory, day, safeSegment(run.project_id, 'project'), safeSegment(runId, 'run'));
  const summary = sanitizeValue({
    run_id: String(runId),
    project_id: String(run.project_id || ''),
    status: run.status,
    errors,
    screenshots: collectEvidenceFiles(runEvidenceDir(runId, root))
      .filter((file) => /\.(?:png|jpe?g|webp)$/i.test(file.rel)).map((file) => file.rel),
  }, secrets);
  const lines = [`# 回放错误：${summary.run_id}`, '', `状态：${summary.status}`];
  for (const item of summary.errors) {
    lines.push('', `## ${item.case_id} ${item.case_title}`, '', `结果：${item.status}`, '', item.reason || '未记录原因');
    if (item.assertion_paths.length) lines.push('', `断言字段：${item.assertion_paths.join('、')}`);
    if (item.request_method) lines.push('', `HTTP 请求方法：${item.request_method}；响应状态：${item.response_status ?? '无'}；耗时：${item.duration_ms ?? '未知'} ms`);
  }
  if (summary.screenshots.length) lines.push('', '## 截图（运行证据相对路径）', '', ...summary.screenshots.map((path) => `- ${path}`));
  mkdirSync(output, { recursive: true });
  atomicWrite(join(output, 'errors.json'), stableJson(summary) + '\n');
  atomicWrite(join(output, 'errors.md'), lines.join('\n') + '\n');
  return output;
}

export function forRun(runId, { root = workspace(), rebuild = false } = {}) {
  const existing = join(localPath(root), 'error-packs', `${safeSegment(runId)}.zip`);
  if (!rebuild && isFile(existing)) {
    const run = loadRunRow(runId, root);
    const zip = openZip(existing);
    try {
      return {
        run_id: String(runId),
        project_id: String(run.project_id || ''),
        path: existing,
        size: statSync(existing).size,
        files: zip.namelist().filter((n) => n !== 'manifest.json'),
      };
    } finally {
      zip.close();
    }
  }
  return buildZip(runId, existing, { root });
}

export const build_zip = buildZip;
export const has_error_pack = hasErrorPack;
export const for_run = forRun;
