// Runtime resolution for the autoSkill v3 plugin: where the data root is, which Python runs the dashboard,
// how the bundled skill is read, and a compact JSONL log for diagnosing plugin problems.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The skill lives in `autoskill_v3/` in both a source checkout and the offline package. */
export function findSkillDir(root = PACKAGE_ROOT) {
  const candidates = [join(root, 'autoskill_v3')];
  return candidates.find((dir) => existsSync(join(dir, 'SKILL.md'))) ?? candidates[0];
}

export function defaultWorkspace(env = process.env, platform = process.platform, home = homedir()) {
  return resolve(env.AUTOSKILL_WORKSPACE || join(platform === 'win32' ? env.USERPROFILE || home : home, 'autoSkill-data'));
}

/** Python HTTPX needs bare IPv6; keep DSH's separate undici environment unchanged. */
export function pythonProxyEnvironment(environment = process.env) {
  const current = environment.no_proxy ?? environment.NO_PROXY;
  if (current === undefined) return {};
  const entries = current.split(',').map((entry) => {
    const value = entry.trim();
    const literal = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!literal || isIP(literal[1]) !== 6) return value;
    return literal[2] ? `all://[${literal[1]}]:${literal[2]}` : literal[1];
  }).filter(Boolean);
  const bypass = [...new Set(entries)].join(',');
  return { NO_PROXY: bypass, no_proxy: bypass };
}

function systemPython() {
  for (const cmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return cmd; } catch { /* try the next candidate */ }
  }
  return null;
}

/**
 * Native bundled Python (offline package) or an explicitly provisioned source venv; never download at startup.
 * `AUTOSKILL_DEV_PYTHON` overrides the search so a source checkout can point at a prepared interpreter.
 */
export function runtimeSpec(config = {}, skillDir = findSkillDir()) {
  const port = config.port ?? 8787;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('autoSkill port must be 1024-65535');
  const target = process.platform === 'linux' ? `linux-${process.arch}` : 'windows-x64';
  const bundled = join(skillDir, 'vendor', target, 'python', ...(process.platform === 'linux' ? ['bin', 'python3'] : ['python.exe']));
  const bundledBrowsers = join(skillDir, 'vendor', target, 'browsers');
  const venv = join(skillDir, '..', '..', '.venv', ...(process.platform === 'linux' ? ['bin', 'python'] : ['Scripts', 'python.exe']));
  const python = config.python ?? process.env.AUTOSKILL_DEV_PYTHON
    ?? (existsSync(bundled) ? bundled : existsSync(venv) ? venv : systemPython());
  const env = {
    ...pythonProxyEnvironment(),
    PYTHONPATH: skillDir,
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    DO_NOT_TRACK: '1',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    PIP_NO_INDEX: '1',
  };
  if (python === bundled) env.PYTHONNOUSERSITE = '1';
  if (existsSync(bundledBrowsers)) env.PLAYWRIGHT_BROWSERS_PATH = bundledBrowsers;
  if (config.workspace || process.env.AUTOSKILL_WORKSPACE) {
    env.AUTOSKILL_WORKSPACE = resolve(config.workspace || process.env.AUTOSKILL_WORKSPACE);
  }
  const workspace = defaultWorkspace({ ...process.env, ...env });
  return {
    port, python, bundled, env, workspace,
    origin: `http://127.0.0.1:${port}`,
    cwd: skillDir,
    args: ['-m', 'autoskill_v3.cli', '--project-dir', workspace, 'serve', '--port', String(port)],
  };
}

/** Read the bundled skill and tell the agent where its CLI entry points are. */
export async function readSkill(skillDir = findSkillDir(), guidance = '') {
  const path = join(skillDir, 'SKILL.md');
  const text = await readFile(path, 'utf8');
  const split = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!split) throw new Error('Invalid bundled Skill');
  const field = (key) => {
    const match = split[1].match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
    if (!match) throw new Error('Missing Skill ' + key);
    return match[1].trim();
  };
  const id = field('name');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('Invalid Skill id');
  const where = `> 本技能目录：\`${dirname(path)}\`。下文的 \`autoskill\` 指这个目录里的 \`autoskill.cmd\`（PowerShell / cmd）或 \`autoskill\`（Linux / UOS / Git Bash）。\n\n`;
  const host = guidance ? '> ' + guidance.replaceAll('\n', '\n> ') + '\n\n' : '';
  return {
    name: id,
    description: field('description'),
    content: where + host + split[2],
    source: 'bundled',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
  };
}

const LEVELS = { info: 10, warn: 20, error: 30, off: 99 };
const SENSITIVE = new Set(['password', 'passwd', 'secret', 'token', 'authorization', 'cookie', 'set-cookie', 'api_key', 'apikey', 'credential', 'credentials']);

function scrub(value, limit) {
  const text = String(value)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|token|secret|api_key|apikey)=)([^\s&'"]+)/gi, '$1[REDACTED]');
  return limit && text.length > limit ? text.slice(0, limit - 3) + '...' : text;
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SENSITIVE.has(key.toLowerCase()) ? '[REDACTED]' : redact(item)]));
  }
  return typeof value === 'string' ? scrub(value) : value;
}

/** Append one JSONL record under the data root; logging must never break a plugin operation. */
export function emitRuntimeLog(workspace, level, event, fields = {}) {
  const configured = (process.env.AUTOSKILL_LOG_LEVEL || 'info').trim().toLowerCase();
  if ((LEVELS[configured] ?? LEVELS.info) >= LEVELS.off || (LEVELS[level] ?? LEVELS.info) < (LEVELS[configured] ?? LEVELS.info)) return;
  // Only an absolute data root may create folders; a relative value must never litter the working directory.
  if (!workspace || !isAbsolute(workspace)) return;
  try {
    const folder = join(workspace, '.local', 'logs');
    mkdirSync(folder, { recursive: true });
    const record = { ts: new Date().toISOString(), lvl: level, cat: 'plugin', ev: event, pid: process.pid };
    for (const key of ['run_id', 'status', 'code', 'ms']) {
      const value = fields[key];
      if (value !== undefined && value !== null && value !== '') record[key] = typeof value === 'string' ? scrub(value) : value;
    }
    if (fields.err) record.err = scrub(fields.err, 300);
    if (fields.meta && typeof fields.meta === 'object' && Object.keys(fields.meta).length > 0) record.meta = redact(fields.meta);
    appendFileSync(join(folder, 'runtime.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  } catch { /* fail-open */ }
}
