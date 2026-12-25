import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { canonicalPath, isInside, isRecord, sha256, stripBom } from './files.mts';
import { expandHome } from './paths.mts';

interface CommandArgsLike {
  input_base?: string;
  action?: string | null;
  command?: string;
  file?: string;
  args?: string[];
  source?: string;
  source_doc?: string;
  prd?: string;
  value?: unknown;
  [key: string]: unknown;
}

interface AttachmentFileEntry {
  path: string;
  mode: number;
  sha256: string;
  data: string;
}

interface AttachmentBundle {
  source: string;
  directory: boolean;
  files: AttachmentFileEntry[];
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const UTF16LE = new TextDecoder('utf-16le');
const UTF16BE = new TextDecoder('utf-16be');
const GB18030 = new TextDecoder('gb18030');

function looksLikeUtf16LeNoBom(buf: Buffer): boolean {
  if (buf.length < 4 || buf.length % 2 !== 0) return false;
  const sample = Math.min(buf.length, 256);
  let oddZeros = 0;
  let evenNonZeros = 0;
  for (let i = 0; i < sample; i += 2) {
    if (buf[i] !== 0) evenNonZeros += 1;
    if (buf[i + 1] === 0) oddZeros += 1;
  }
  const pairs = sample / 2;
  return evenNonZeros >= pairs * 0.6 && oddZeros >= pairs * 0.4;
}

export function decodeTextBuffer(raw: string | Buffer | Uint8Array | null | undefined): string {
  if (typeof raw === 'string') return raw.replace(/^\uFEFF+/, '');
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '');
  if (!buf.length) return '';
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return UTF16LE.decode(buf.subarray(2)).replace(/^\uFEFF+/, '');
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return UTF16BE.decode(buf.subarray(2)).replace(/^\uFEFF+/, '');
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return UTF8.decode(buf.subarray(3)).replace(/^\uFEFF+/, '');
  }
  if (looksLikeUtf16LeNoBom(buf)) {
    return UTF16LE.decode(buf).replace(/^\uFEFF+/, '');
  }
  try {
    return UTF8.decode(buf).replace(/^\uFEFF+/, '');
  } catch {
    return GB18030.decode(buf).replace(/^\uFEFF+/, '');
  }
}

export function readTextAuto(filePath: string): string {
  return decodeTextBuffer(readFileSync(filePath));
}
const BASE64 = /^[+/_a-zA-Z0-9-]*={0,2}$/;

export function decodeBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || !BASE64.test(value) || value.replace(/=+$/, '').length % 4 === 1) {
    throw new Error('Base64 编码无效');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64url') !== value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')) {
    throw new Error('Base64 编码无效');
  }
  return decoded;
}

export function decodeUtf8Base64(value: unknown): string {
  return UTF8.decode(decodeBase64(value));
}

export function binding(token: string | null | undefined): { workspace: string; port: number; host: string } | null {
  if (!token) return null;
  let context: unknown;
  try {
    context = JSON.parse(decodeUtf8Base64(token));
  } catch (error) {
    throw new Error('运行上下文无效；请重新加载 autoSkill 插件', { cause: error });
  }
  if (!isRecord(context) || context.version !== 1 || typeof context.workspace !== 'string') {
    throw new Error('运行上下文缺少有效的数据目录');
  }
  const { port } = context;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('运行上下文端口无效');
  const host = Object.hasOwn(context, 'host') ? context.host : 'generic';
  if (typeof host !== 'string' || !host) throw new Error('运行上下文宿主标识无效');
  return { workspace: canonicalPath(expandHome(context.workspace)), port, host };
}

export function baseDirectory(args: CommandArgsLike = {}, env: NodeJS.ProcessEnv = process.env): string {
  return canonicalPath(String(args.input_base || env.AUTOSKILL_CALLER_CWD || process.cwd()));
}

export function resolveInput(value: string, base = baseDirectory(), env: NodeJS.ProcessEnv = process.env): string {
  const original = canonicalPath(resolve(base, expandHome(value)));
  const mapping = Object.entries(JSON.parse(env.AUTOSKILL_INPUT_MAP || '{}') as Record<string, string>);
  mapping.sort(([a], [b]) => b.length - a.length);
  for (const [source, target] of mapping) {
    if (isInside(source, original)) return join(target, relative(source, original));
  }
  return original;
}

export function readInput(file: string, args: CommandArgsLike, stdin: () => string | Buffer, env: NodeJS.ProcessEnv = process.env): string {
  const raw = file === '-' ? stdin() : readFileSync(resolveInput(file, baseDirectory(args, env), env));
  return decodeTextBuffer(raw);
}

export function readJsonInput(file: string, args: CommandArgsLike, stdin: () => string | Buffer, env: NodeJS.ProcessEnv = process.env): unknown {
  const trimmed = file.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { /* fall back to file path */ }
  }
  try {
    return JSON.parse(readInput(file, args, stdin, env));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`输入不是有效 JSON：${error.message}`, { cause: error });
  }
}

function childPath(root: string, value: unknown): string {
  if (typeof value !== 'string' || !value || /[\0:]/.test(value) || isAbsolute(value) || win32.isAbsolute(value)) {
    throw new Error('输入附件的相对路径无效');
  }
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => part === '..' || !part) || parts.every((part) => part === '.')) {
    throw new Error('输入附件的相对路径无效');
  }
  const path = resolve(root, ...parts);
  if (path === root || !isInside(root, canonicalPath(path))) throw new Error('输入附件的相对路径无效');
  return path;
}

function writeAttachment(root: string, item: unknown): string {
  if (!isRecord(item) || typeof item.data !== 'string') throw new Error('输入附件文件条目无效');
  const path = childPath(root, item.path);
  const data = decodeBase64(item.data);
  if (sha256(data) !== item.sha256) throw new Error('输入附件内容校验失败');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: 'wx', mode: typeof item.mode === 'number' && Number.isInteger(item.mode) ? item.mode & 0o777 : 0o600 });
  return path;
}

export function materializeAttachments(attachments: unknown, folder: string): Record<string, string> {
  if (!Array.isArray(attachments)) throw new Error('输入附件格式无效');
  const mapped: Record<string, string> = Object.create(null);
  for (const [index, item] of attachments.entries()) {
    if (!isRecord(item) || typeof item.source !== 'string' || !Array.isArray(item.files)) throw new Error('输入附件格式无效');
    if (Object.hasOwn(mapped, item.source)) throw new Error('输入附件来源重复');
    if (!item.directory && item.files.length !== 1) throw new Error('单文件附件需要恰好一个文件');
    const root = join(folder, String(index));
    const target = item.directory ? childPath(root, basename(item.source) || 'input') : root;
    mkdirSync(target, { recursive: true });
    const files = item.files.map((entry) => writeAttachment(target, entry));
    mapped[item.source] = item.directory ? target : files[0]!;
  }
  return mapped;
}

export function runtimeContext(token: string | null | undefined) {
  const parsed = binding(token);
  if (!parsed) return null;
  process.env.AUTOSKILL_WORKSPACE = parsed.workspace;
  process.env.AUTOSKILL_BRIDGE_PORT = String(parsed.port);
  process.env.AUTOSKILL_HOST = parsed.host;
  return parsed;
}

function collectFilesRecursive(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...collectFilesRecursive(full));
    else if (entry.isFile()) found.push(full);
  }
  return found.sort();
}

function makeAttachment(source: string): AttachmentBundle {
  const path = resolve(String(source));
  if (!existsSync(path)) throw new Error(`输入文件不存在：${source}`);
  const st = statSync(path);
  const files = st.isDirectory() ? collectFilesRecursive(path) : [path];
  const entries: AttachmentFileEntry[] = files.map((file) => {
    const data = readFileSync(file);
    return {
      path: st.isDirectory() ? relative(path, file).replaceAll('\\', '/') : basename(file),
      mode: statSync(file).mode & 0o777,
      sha256: sha256(data),
      data: data.toString('base64'),
    };
  });
  return { source: path, directory: st.isDirectory(), files: entries };
}

function fileStdin(argv: string[], option = '--file'): string[] {
  const result = [...argv];
  for (let index = 0; index < result.length; index += 1) {
    const arg = result[index]!;
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (flag.startsWith('--') && flag.length > 2 && option.startsWith(flag)) {
      if (eq >= 0) result[index] = `${option}=-`;
      else if (index + 1 < result.length) {
        result[index] = option;
        result[index + 1] = '-';
      }
    }
  }
  return result;
}

export function forBridge(
  args: CommandArgsLike,
  argv: string[],
  stdinReader: () => string = () => readFileSync(0, 'utf8'),
): [string[], string | null, AttachmentBundle[]] {
  const root = baseDirectory(args);
  const action = args?.action ?? null;
  let forwarded = [...argv];
  let stdinText: string | null = null;
  const files = new Set<string>();
  const jsonCommands = new Set(['plan', 'case', 'schedule', 'run', 'qa']);
  if (args?.file && typeof args.command === 'string' && jsonCommands.has(args.command)) {
    const payload = readJsonInput(args.file, args, stdinReader);
    stdinText = JSON.stringify(payload);
    forwarded = fileStdin(forwarded, args.command === 'run' ? '--inputs' : '--file');
  } else if (args?.command === 'browser' && Array.isArray(args.args) && args.args[0] === 'batch') {
    const rest = args.args.slice(1);
    while (rest.length && (rest[0] === '--no-snapshot' || rest[0] === '--delta')) {
      rest.shift();
    }
    let fileArg: string | null = null;
    if (rest[0] === '--file' && rest.length >= 2) fileArg = rest[1] ?? null;
    else if (rest[0]?.startsWith('--file=')) fileArg = rest[0].slice('--file='.length);
    if (fileArg !== null) {
      const payload = readJsonInput(fileArg, args, stdinReader);
      stdinText = JSON.stringify(payload);
      forwarded = fileStdin(forwarded, '--file');
    }
  } else if (args?.command === 'knowledge' && action === 'write' && args.file) {
    stdinText = args.file === '-' ? stdinReader() : stripBom(readFileSync(resolveInput(args.file, root), 'utf8'));
    forwarded = fileStdin(forwarded, '--file');
  } else if (args?.command === 'import' && args.file) {
    files.add(resolveInput(args.file, root));
  }
  if (args?.source) files.add(resolveInput(args.source, root));
  if (args?.source_doc) files.add(resolveInput(args.source_doc, root));
  if (args?.prd) files.add(resolveInput(args.prd, root));
  if (args?.command === 'secret' && action === 'set' && args.value == null) {
    stdinText = stdinReader().split(/\r?\n/, 1)[0] ?? '';
  }
  return [forwarded, stdinText, [...files].sort().map(makeAttachment)];
}

