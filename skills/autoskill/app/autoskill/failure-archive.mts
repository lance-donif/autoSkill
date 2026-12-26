// Build sanitized error-report ZIP packages for failed or blocked runs.
import { textOrEmpty } from './core/text.mts';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve as resolvePath } from 'node:path';
import * as dataRefs from './data-refs.mts';
import { now, one, rows } from './database.mts';
import { atomicWrite, isDirectory, isFile, isInside, isRecord, readJson, sha256, stableJson } from './files.mts';
import { errorDir, localPath, workspace } from './paths.mts';
import { getAccount } from './platform-accounts.mts';
import { cases as projectCases, projectDocuments } from './projects.mts';
import { sliceForRun } from './runtime-log.mts';
import { getSecret, references as secretReferences } from './secrets.mts';
import { stripPasswords } from './sync-conflicts.mts';
import { openZip, packZip } from './zip.mts';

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

interface RunRecord extends Record<string, unknown> {
  id: string;
  project_id?: string | null;
  status?: string | null;
  family?: string | null;
  trigger?: string | null;
  input_manifest?: string | null;
  account?: { account_id?: string | null } | null;
  account_id?: string | null;
  started_at?: string | null;
  created_at?: string | null;
  finished_at?: string | null;
}

interface EvidenceFile {
  full: string;
  rel: string;
}

interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

function safeSegment(value: unknown, fallback = 'item'): string {
  const cleaned = String(value || '').replace(SAFE_NAME, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function loadRunRow(runId: string, rootDir = workspace()): RunRecord {
  const row = one('SELECT * FROM runs WHERE id=?', [String(runId)], rootDir) as Record<string, unknown> | null;
  if (!row) throw new RunNotFoundError(`运行记录不存在：${runId}`);
  const payload = row.payload
    ? (isRecord(row.payload) ? row.payload : (JSON.parse(String(row.payload)) as Record<string, unknown>))
    : {};
  return {
    ...row,
    ...payload,
    id: String(row.id),
    project_id: row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
  };
}

function collectSecrets(runRecord: RunRecord, rootDir = workspace()): Set<string> {
  const secrets = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length >= 3) secrets.add(value);
  };
  const projectId = runRecord.project_id;
  if (projectId) {
    try {
      const docs = projectDocuments(projectId, rootDir) as {
        auth?: Record<string, unknown>;
        config?: Record<string, unknown>;
      };
      const auth = docs.auth || {};
      add(auth.password);
      const authSecrets = isRecord(auth.secrets) ? auth.secrets : {};
      for (const secretName of Object.values(authSecrets)) {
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
      let allCases: unknown[] = [];
      try {
        allCases = projectCases(projectId, { activeOnly: false, root: rootDir }) as unknown[];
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
        const creds = isRecord(manifest.credentials) ? manifest.credentials : {};
        for (const val of Object.values(creds)) {
          add(val);
        }
        const acctCreds = isRecord(manifest._account_credentials) ? manifest._account_credentials : {};
        for (const val of Object.values(acctCreds)) {
          if (typeof val === 'string') {
            add(val);
          } else if (isRecord(val)) {
            add(val.password);
            if (isRecord(val.variables)) {
              for (const item of Object.values(val.variables)) {
                add(item);
              }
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
      const acct = getAccount(accountId, { includePassword: true, root: rootDir }) as Record<string, unknown> | null;
      add(acct?.password);
    } catch {
      // Ignore missing platform account.
    }
  }
  return secrets;
}

function sanitizeText(text: unknown, secrets: Set<string>): string {
  let out = textOrEmpty(text);
  const orderedSecrets = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const secret of orderedSecrets) {
    if (out.includes(secret)) out = out.replaceAll(secret, '***');
  }
  out = out.replace(
    /((?:authorization|bearer|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token)\s+)?([^\s"',}\]]+)/gi,
    '$1***',
  );
  out = out.replace(/\b(bearer|basic)\s+[^\s"',}\]]+/gi, '$1 ***');
  return out;
}

function sanitizeValue<T>(value: T, secrets: Set<string>): T;
function sanitizeValue(value: unknown, secrets: Set<string>): unknown {
  if (typeof value === 'string') return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets));
  if (isRecord(value)) {
    const cleaned = stripPasswords(value) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cleaned)) {
      out[k] = sanitizeValue(v, secrets);
    }
    return out;
  }
  return value;
}

function collectEvidenceFiles(evidenceDir: string): EvidenceFile[] {
  if (!isDirectory(evidenceDir)) return [];
  const rootReal = resolvePath(evidenceDir);
  const found: EvidenceFile[] = [];
  const walk = (current: string): void => {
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

function runEvidenceDir(runId: string, rootDir = workspace()): string {
  return join(localPath(rootDir), 'runs', safeSegment(runId, 'run'));
}

export function hasErrorPack(runId: string, { root = workspace() } = {}): boolean {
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

export function buildZip(runId: string, outputPath: string | null = null, { root = workspace() } = {}) {
  const run = loadRunRow(runId, root);
  const secrets = collectSecrets(run, root);
  const safeRun = sanitizeValue(run, secrets);
  const entries: ZipEntry[] = [];
  const manifestFiles: ManifestFile[] = [];

  const addEntry = (name: string, data: Buffer | string): void => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    entries.push({ name, data: buf });
    manifestFiles.push({ path: name, size: buf.length, sha256: sha256(buf) });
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

export function archiveExternal(runId: string, { root = workspace() } = {}): string | null {
  const directory = errorDir(root);
  if (!directory) return null;
  const run = loadRunRow(runId, root);
  const status = String(run.status || '').toLowerCase();
  if ((run.family || 'replay') !== 'replay' || run.trigger === 'login'
      || !['fail', 'failed', 'error', 'blocked', 'flaky'].includes(status)) {
    return null;
  }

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
  ) as Array<Record<string, unknown>>;
  // The external directory is consumed by other processes. Never export free-form
  // reasons, expected/actual values, bodies, or headers to that boundary.
  const errors = evidence.map(({ failed_names: names, reason: _reason, ...item }) => ({
    ...item,
    reason: item.category === 'assertion_failed' ? '业务断言未通过' : '回放失败或受阻，请查看本机运行记录',
    assertion_paths: [...new Set((JSON.parse(typeof names === 'string' && names ? names : '[]') as unknown[])
      .map((name) => /^字段 (\/[A-Za-z0-9_~./-]{0,180})$/.exec(textOrEmpty(name))?.[1])
      .filter((p): p is string => Boolean(p)))],
  })) as Array<Record<string, unknown> & { reason: string; assertion_paths: string[] }>;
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
    lines.push('', `## ${String(item.case_id)} ${String(item.case_title)}`, '', `结果：${String(item.status)}`, '', item.reason || '未记录原因');
    if (item.assertion_paths.length) lines.push('', `断言字段：${item.assertion_paths.join('、')}`);
    if (item.request_method) lines.push('', `HTTP 请求方法：${String(item.request_method)}；响应状态：${String(item.response_status ?? '无')}；耗时：${String(item.duration_ms ?? '未知')} ms`);
  }
  if (summary.screenshots.length) lines.push('', '## 截图（运行证据相对路径）', '', ...summary.screenshots.map((path) => `- ${path}`));
  mkdirSync(output, { recursive: true });
  atomicWrite(join(output, 'errors.json'), stableJson(summary) + '\n');
  atomicWrite(join(output, 'errors.md'), lines.join('\n') + '\n');
  return output;
}

export function forRun(runId: string, { root = workspace(), rebuild = false } = {}) {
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

export const has_error_pack = hasErrorPack;
export const for_run = forRun;
