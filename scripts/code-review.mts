// Browse repository sources and run review rules against isolated validation data.
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInside } from './lib/path-utils.mts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OMIT = new Set(['.git', '.local', '.venv', '__pycache__', 'node_modules', 'vendor', 'workspace']);

interface ReviewFinding {
  rule: string;
  severity: 'error' | 'warning' | 'info';
  path: string;
  line: number;
  message: string;
}

interface RuleError {
  rule: string;
  type: string;
  message: string;
}

interface RuleSlot {
  findings: ReviewFinding[];
  error: RuleError | null;
}

interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

interface ViewLine {
  line: number;
  text: string;
}

interface ParsedCliOpts {
  help?: boolean;
  root: string;
  format: string;
  command: 'files' | 'view' | 'search' | 'check' | null;
  positional: string[];
  globs: string[];
  rules: string[];
  skipRules: string[];
  limit: number | null;
  start: number;
  end: number;
}

type RenderPayload = {
  lines?: ViewLine[];
  path?: string;
  matches?: SearchMatch[];
  total?: number;
  engine?: string;
  files?: string[];
  rule_errors?: RuleError[];
  ok?: boolean;
  error?: { type: string; message: string };
  [key: string]: unknown;
};

function isInsideReal(parent: string, child: string): boolean {
  return isInside(realpathSync(parent), realpathSync(child));
}

export function which(name: string): string | null {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return null;
}

export function sourcePath(root: string, name: string): string {
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, name);
  if (!isInside(rootResolved, target)) {
    throw new Error('文件必须位于所选仓库内');
  }
  if (!existsSync(target)) {
    throw new Error(`文件不存在：${name}`);
  }
  if (!isInsideReal(rootResolved, target)) {
    throw new Error('文件必须位于所选仓库内');
  }
  return target;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function fallbackInventory(root: string): string[] {
  const names: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (OMIT.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        names.push(relative(root, full).replaceAll('\\', '/'));
      }
    }
  };
  walk(root);
  return names;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function inventory(
  root: string,
  globs: string[] = [],
  { whichFn = which }: { whichFn?: (name: string) => string | null } = {},
): string[] {
  const rootResolved = resolve(root);
  if (!existsSync(rootResolved) || !statSync(rootResolved).isDirectory()) {
    throw new Error('仓库目录不存在');
  }
  const git = whichFn('git');
  let names: string[] | null = null;
  if (git) {
    const result = spawnSync(
      git,
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: rootResolved, encoding: 'utf8', windowsHide: true },
    );
    if (result.status === 0) {
      names = String(result.stdout || '').split('\0').filter(Boolean);
    } else if (!String(result.stderr || '').includes('not a git repository')) {
      throw new Error(String(result.stderr || '').trim() || 'Git 文件清单读取失败');
    }
  }
  if (names === null) {
    names = fallbackInventory(rootResolved);
  }
  const matchers = globs.map(globToRegex);
  const out = new Set<string>();
  for (const name of names) {
    const candidate = join(rootResolved, name);
    try {
      if (lstatSync(candidate).isSymbolicLink()) continue;
      if (!statSync(candidate).isFile()) continue;
      if (!isInsideReal(rootResolved, candidate)) continue;
      const normalized = name.replaceAll('\\', '/');
      if (!matchers.length || matchers.some((rx) => rx.test(normalized) || rx.test(basename(normalized)))) {
        out.add(normalized);
      }
    } catch {
      // Ignore vanished entries.
    }
  }
  return [...out].sort();
}

export function view(
  root: string,
  name: string,
  start: number = 1,
  end: number = 120,
): { path: string; total_lines: number; lines: ViewLine[] } {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new Error('行号必须从 1 开始，结束行不能早于开始行');
  }
  const file = sourcePath(root, name);
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  if (lines.length && lines.at(-1) === '') lines.pop();
  const selected: ViewLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    if (lineNo >= start && lineNo <= end) {
      selected.push({ line: lineNo, text: lines[i] ?? '' });
    }
  }
  return { path: name, total_lines: lines.length, lines: selected };
}

function isSearchable(name: string): boolean {
  const parts = name.split('/');
  return !parts.some((p) => OMIT.has(p) || p === 'reports' || p.startsWith('.env'));
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function rgSearch(
  root: string,
  executable: string,
  pattern: string,
  names: string[],
  limit: number,
): { engine: string; total: number; matches: SearchMatch[] } {
  const matches: SearchMatch[] = [];
  let total = 0;
  const batches: string[][] = [];
  for (let i = 0; i < names.length; i += 128) {
    batches.push(names.slice(i, i + 128));
  }
  if (!batches.length) batches.push([]);
  for (const batch of batches) {
    const args = ['--json', '--line-number', '--sort', 'path', '-e', pattern, '--', ...(batch.length ? batch : ['-'])];
    const result = spawnSync(executable, args, { cwd: root, input: '', encoding: 'utf8', windowsHide: true });
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(String(result.stderr || '').trim() || 'rg 搜索失败');
    }
    for (const line of String(result.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const item = JSON.parse(line) as {
        type?: string;
        data?: { path?: { text?: unknown }; lines?: { text?: unknown }; line_number?: number };
      };
      if (item.type !== 'match') continue;
      const data = item.data;
      if (typeof data?.path?.text !== 'string' || typeof data?.lines?.text !== 'string') continue;
      total += 1;
      if (matches.length < limit) {
        matches.push({
          path: data.path.text.replaceAll('\\', '/'),
          line: data.line_number ?? 0,
          text: data.lines.text.replace(/\r?\n$/, ''),
        });
      }
    }
  }
  return { engine: 'rg', total, matches };
}

export function search(
  root: string,
  pattern: string,
  globs: string[] = [],
  limit: number = 80,
  { whichFn = which }: { whichFn?: (name: string) => string | null } = {},
): { engine: string; total: number; matches: SearchMatch[] } {
  if (limit < 0) {
    throw new Error('limit 不能小于 0');
  }
  const names = inventory(root, globs, { whichFn }).filter(isSearchable);
  const rg = whichFn('rg');
  if (rg) {
    return rgSearch(resolve(root), rg, pattern, names, limit);
  }
  let expression: RegExp;
  try {
    expression = new RegExp(pattern);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`正则表达式无效：${msg}`);
  }
  const matches: SearchMatch[] = [];
  let total = 0;
  for (const name of names) {
    let content: string;
    try {
      const buf = readFileSync(sourcePath(root, name));
      if (buf.includes(0)) continue;
      content = buf.toString('utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    if (lines.length && lines.at(-1) === '') lines.pop();
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? '';
      if (expression.test(lineText)) {
        total += 1;
        if (matches.length < limit) {
          matches.push({ path: name, line: i + 1, text: lineText });
        }
      }
    }
  }
  return { engine: 'node', total, matches };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function validateFindings(value: unknown): ReviewFinding[] {
  if (!Array.isArray(value)) {
    throw new Error('规则必须返回 finding 列表');
  }
  for (const rawItem of value) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error('finding 缺少 rule/severity/path/line/message');
    }
    const item = rawItem as Record<string, unknown>;
    for (const key of ['rule', 'severity', 'path', 'line', 'message']) {
      if (!(key in item)) throw new Error('finding 缺少 rule/severity/path/line/message');
    }
    if (item.severity !== 'error' && item.severity !== 'warning' && item.severity !== 'info') {
      throw new Error('finding 的 severity 必须是 error/warning/info');
    }
    for (const key of ['rule', 'path', 'message']) {
      if (typeof item[key] !== 'string' || !item[key]) {
        throw new Error('finding 的 rule/path/message 必须是非空文本');
      }
    }
    if (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1) {
      throw new Error('finding 的 line 必须是正整数');
    }
  }
  return value as ReviewFinding[];
}

function buildRuleDriver(root: string, file: string): string {
  const ruleUrl = pathToFileURL(sourcePath(root, relative(root, file).replaceAll('\\', '/'))).href;
  return `
const origStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.stderr.write = () => true;
const mod = await import(${JSON.stringify(ruleUrl)});
const findings = await mod.run(${JSON.stringify(resolve(root))});
origStdoutWrite(JSON.stringify(findings));
`;
}

function runRuleIsolatedAsync(root: string, file: string): Promise<ReviewFinding[]> {
  const driver = buildRuleDriver(root, file);
  return new Promise<ReviewFinding[]>((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', driver], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectDone(new Error('规则执行超时'));
    }, 120_000);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectDone(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        const detail = (stderr || stdout || `exit ${code}`).trim();
        rejectDone(new Error(detail.slice(-1000) || '规则执行失败'));
        return;
      }
      try {
        resolveDone(validateFindings(JSON.parse(stdout)));
      } catch (parseErr: unknown) {
        rejectDone(parseErr);
      }
    });
  });
}

function selectRuleFiles(resolvedRoot: string, selected: string[], skip: string[]): string[] {
  const folder = join(resolvedRoot, 'scripts/review_rules');
  const allFiles = existsSync(folder)
    ? readdirSync(folder)
      .filter((name) => name.endsWith('.mts') && !name.startsWith('_'))
      .sort()
      .map((name) => join(folder, name))
    : [];
  const selectedSet = new Set(selected);
  const skipSet = new Set(skip);
  const base = selected.length
    ? allFiles.filter((file) => selectedSet.has(basename(file, '.mts')))
    : allFiles;
  const loadedNames = new Set(base.map((f) => basename(f, '.mts')));
  const unknown = selected.filter((name) => !loadedNames.has(name)).sort();
  const rules = base.filter((file) => !skipSet.has(basename(file, '.mts')));
  if (unknown.length || !rules.length) {
    throw new Error('没有可运行的规则或规则名称不存在：' + unknown.join(', '));
  }
  return rules;
}

export async function check(
  root: string,
  selected: string[] = [],
  { skip = [] }: { skip?: string[] } = {},
): Promise<{ rules: string[]; findings: ReviewFinding[]; rule_errors: RuleError[]; ok: boolean }> {
  const resolvedRoot = resolve(root);
  const rules = selectRuleFiles(resolvedRoot, selected, skip);
  const slots: Array<RuleSlot | undefined> = Array.from({ length: rules.length });
  const concurrency = Math.min(rules.length, Math.max(4, availableParallelism() * 2), 8);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < rules.length) {
      const idx = cursor;
      cursor += 1;
      const file = rules[idx];
      if (!file) continue;
      const stem = basename(file, '.mts');
      try {
        slots[idx] = { findings: await runRuleIsolatedAsync(resolvedRoot, file), error: null };
      } catch (error: unknown) {
        slots[idx] = {
          findings: [],
          error: {
            rule: stem,
            type: error instanceof Error ? error.name : 'Error',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const findings: ReviewFinding[] = [];
  const errors: RuleError[] = [];
  for (const slot of slots) {
    if (!slot) continue;
    findings.push(...slot.findings);
    if (slot.error) errors.push(slot.error);
  }
  return {
    rules: rules.map((file) => basename(file, '.mts')),
    findings,
    rule_errors: errors,
    ok: !errors.length && !findings.some((item) => item.severity === 'error'),
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function parseCliArgs(argv: string[]): ParsedCliOpts {
  const opts: ParsedCliOpts = {
    root: ROOT,
    format: 'json',
    command: null,
    positional: [],
    globs: [],
    rules: [],
    skipRules: [],
    limit: null,
    start: 1,
    end: 120,
  };
  const positional: string[] = [];
  const globs: string[] = [];
  const rules: string[] = [];
  const skipRules: string[] = [];
  let limit: number | null = null;
  let start = 1;
  let end = 120;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root 需要参数');
      opts.root = resolve(argv[++i] ?? '');
    } else if (arg.startsWith('--root=')) {
      opts.root = resolve(arg.slice('--root='.length));
    } else if (arg === '--format') {
      if (i + 1 >= argv.length) throw new Error('--format 需要参数');
      opts.format = argv[++i] ?? '';
    } else if (arg.startsWith('--format=')) {
      opts.format = arg.slice('--format='.length);
    } else if (arg === '--glob') {
      if (i + 1 >= argv.length) throw new Error('--glob 需要参数');
      globs.push(argv[++i] ?? '');
    } else if (arg === '--limit') {
      if (i + 1 >= argv.length) throw new Error('--limit 需要参数');
      limit = Number.parseInt(argv[++i] ?? '', 10);
    } else if (arg === '--start') {
      if (i + 1 >= argv.length) throw new Error('--start 需要参数');
      const raw = (argv[++i] ?? '').trim();
      start = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
    } else if (arg === '--end') {
      if (i + 1 >= argv.length) throw new Error('--end 需要参数');
      const raw = (argv[++i] ?? '').trim();
      end = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
    } else if (arg === '--rule') {
      if (i + 1 >= argv.length) throw new Error('--rule 需要参数');
      rules.push(argv[++i] ?? '');
    } else if (arg === '--skip-rule') {
      if (i + 1 >= argv.length) throw new Error('--skip-rule 需要参数');
      skipRules.push(argv[++i] ?? '');
    } else if (arg === '-h' || arg === '--help') {
      return { ...opts, help: true };
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!['json', 'text'].includes(opts.format)) {
    throw new Error(`无效的 --format：${opts.format}`);
  }
  const command = positional.shift();
  if (command !== 'files' && command !== 'view' && command !== 'search' && command !== 'check') {
    throw new Error('必须指定子命令：files / view / search / check');
  }
  opts.command = command;
  opts.positional = positional;
  opts.globs = globs;
  opts.rules = rules;
  opts.skipRules = skipRules;
  opts.limit = limit;
  opts.start = start;
  opts.end = end;
  return opts;
}

function render(result: RenderPayload, format: string, write: (s: string) => unknown = (s) => process.stdout.write(s + '\n')): void {
  if (format === 'text' && Array.isArray(result.lines)) {
    write(result.lines.map((item) => `${result.path ?? ''}:${item.line}: ${item.text}`).join('\n'));
  } else if (format === 'text' && Array.isArray(result.matches)) {
    write(result.matches.map((item) => `${item.path}:${item.line}: ${item.text}`).join('\n'));
    write(`匹配 ${result.total ?? 0} 行，搜索引擎：${result.engine ?? ''}`);
  } else if (format === 'text' && Array.isArray(result.files)) {
    write(result.files.join('\n'));
    write(`共 ${result.total ?? 0} 个文件`);
  } else {
    write(JSON.stringify(result, null, 2));
  }
}

export async function main(
  argv: string[] = process.argv.slice(2),
  {
    whichFn = which,
    write = (s: string) => process.stdout.write(s + '\n'),
  }: { whichFn?: (name: string) => string | null; write?: (s: string) => unknown } = {},
): Promise<number> {
  let opts: ParsedCliOpts;
  try {
    opts = parseCliArgs(argv);
  } catch (error: unknown) {
    render(
      {
        ok: false,
        error: {
          type: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
      },
      'json',
      write,
    );
    return 2;
  }
  if (opts.help) {
    write('用法: node scripts/code-review.mts [--root DIR] [--format json|text] {files|view|search|check}');
    return 0;
  }
  let result: RenderPayload;
  try {
    const limit = opts.limit ?? (opts.command === 'files' ? 200 : 80);
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error('limit 不能小于 0');
    }
    if (opts.command === 'files') {
      const names = inventory(opts.root, opts.globs, { whichFn });
      result = { total: names.length, files: names.slice(0, limit) };
    } else if (opts.command === 'view') {
      const firstPos = opts.positional[0];
      if (!firstPos) throw new Error('view 需要 path 参数');
      result = view(opts.root, firstPos, opts.start, opts.end);
    } else if (opts.command === 'search') {
      const firstPos = opts.positional[0];
      if (!firstPos) throw new Error('search 需要 pattern 参数');
      result = search(opts.root, firstPos, opts.globs, limit, { whichFn });
    } else {
      result = await check(opts.root, opts.rules, { skip: opts.skipRules });
    }
  } catch (error: unknown) {
    result = {
      ok: false,
      error: {
        type: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
    };
    render(result, opts.format, write);
    return 2;
  }
  render(result, opts.format, write);
  if (result.rule_errors?.length) return 2;
  return result.ok === false ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const code = await main();
  process.exit(code);
}
