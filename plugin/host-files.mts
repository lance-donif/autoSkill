// Verify host-visible artifacts through the owning DSH filesystem, without presenting them.
import { createHash } from 'node:crypto';
import { problem } from './host-operations.mts';

export type ReportFormat = 'excel' | 'markdown' | 'bugs';
export type ReportFileKey = 'initial_excel' | ReportFormat;
export type ReportDelivery = 'initial' | 'final';

export interface HostFileStat {
  type?: string;
  size?: number;
  version?: string | number;
}

export interface HostByteRange {
  offset: number;
  length: number;
}

export interface HostFs {
  lstat: (path: string, opts: { cwd?: string }, signal?: AbortSignal) => Promise<HostFileStat | null | undefined>;
  resolve: (path: string, opts: { cwd?: string; signal?: AbortSignal }) => Promise<string>;
  stat: (target: string, signal?: AbortSignal) => Promise<HostFileStat | null | undefined>;
  readBytes: (target: string, signal?: AbortSignal, size?: number) => Promise<Uint8Array>;
  readByteRange?: (target: string, range: HostByteRange, signal?: AbortSignal) => Promise<Uint8Array>;
  processPath: (target: string) => string;
  processPathFromHostPath?: (hostPath: string) => string | null | undefined;
}

export interface ReportFilesContext {
  fs?: HostFs;
  cwd?: string;
  signal?: AbortSignal;
}

export interface ReportReceipt {
  status?: string;
  kind?: string;
  task_id?: string;
  canonical_task_id?: string;
  task_session_id?: string;
  project_id?: string;
  initial_excel?: string;
  delivery_excel?: string;
  excel?: string;
  markdown?: string;
  bugs?: string;
  sha256?: string;
  markdown_sha256?: string;
  bugs_sha256?: string;
  [key: string]: unknown;
}

export interface ReportFilesOptions {
  delivery?: ReportDelivery;
  task_id?: string;
}

export interface VerifiedReportFile {
  path: string;
  description: string;
}

export type ReportFilesResult =
  | { status: 'unavailable'; presented: false; reason?: string }
  | { status: 'verified'; presented: false; present_input: { files: VerifiedReportFile[] }; note: string };

export const REPORT_FORMATS: ReportFormat[] = ['excel', 'markdown', 'bugs'];
const descriptions: Readonly<Record<ReportFileKey, string>> = {
  initial_excel: '本任务首次交付的 14 列用例设计',
  excel: '本次测试用例与真实结果',
  markdown: '本次测试简报',
  bugs: '本轮测试 Bug 清单',
};
const READ_WINDOW = 1024 * 1024;

async function* chunksAt(
  fs: HostFs,
  target: string,
  size: number | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array, void, undefined> {
  if (typeof fs.readByteRange !== 'function') {
    yield await fs.readBytes(target, signal, size);
    return;
  }
  for (let offset = 0; ; offset += READ_WINDOW) {
    signal?.throwIfAborted();
    const length = size === undefined ? READ_WINDOW : Math.min(READ_WINDOW, size - offset + 1);
    const bytes = await fs.readByteRange(target, { offset, length }, signal);
    if (bytes.byteLength > length) throw problem('file_changed', '宿主返回的文件片段超过请求范围');
    yield bytes;
    if (bytes.byteLength < length) return;
  }
}

async function hashHostFile(
  path: string,
  { fs, cwd, signal }: { fs: HostFs; cwd?: string; signal?: AbortSignal },
): Promise<{ sha256: string; path: string }> {
  signal?.throwIfAborted();
  const entry = await fs.lstat(path, { cwd }, signal);
  if (entry?.type !== 'file') throw problem('file_unavailable', '宿主无法读取这个普通文件：' + path);
  const target = await fs.resolve(path, { cwd, signal });
  const info = await fs.stat(target, signal);
  if (info?.type !== 'file') throw problem('file_unavailable', '宿主文件已不可用：' + path);
  const digest = createHash('sha256');
  let size = 0;
  for await (const bytes of chunksAt(fs, target, info.size, signal)) {
    signal?.throwIfAborted();
    size += bytes.byteLength;
    if (info.size !== undefined && size > info.size) throw problem('file_changed', '读取期间宿主文件已增长：' + path);
    digest.update(bytes);
  }
  const after = await fs.stat(target, signal);
  signal?.throwIfAborted();
  if (after?.type !== 'file' || after.version !== info.version || (info.size !== undefined && size !== info.size) || (after.size !== undefined && size !== after.size)) {
    throw problem('file_changed', '读取期间宿主文件已变化：' + path);
  }
  return { sha256: digest.digest('hex'), path: fs.processPath(target) };
}

async function verifiedReportFile(
  receipt: ReportReceipt,
  format: ReportFileKey,
  context: { fs: HostFs; cwd?: string; signal?: AbortSignal },
): Promise<VerifiedReportFile> {
  const hostPath = receipt[format];
  const mapped = typeof hostPath === 'string' ? context.fs.processPathFromHostPath?.(hostPath) : undefined;
  if (!mapped) throw problem('file_unavailable', '报告路径不在当前宿主文件系统中');
  const actual = await hashHostFile(mapped, context);
  const checksum = format === 'initial_excel' || format === 'excel' ? 'sha256' : format + '_sha256';
  if (actual.sha256 !== receipt[checksum]) throw problem('file_changed', '宿主读取的报告与本次报告校验值不符');
  return { path: actual.path, description: descriptions[format] };
}

export async function reportFiles(
  receipt: ReportReceipt,
  context: ReportFilesContext,
  { delivery = 'final', task_id: taskId }: ReportFilesOptions = {},
): Promise<ReportFilesResult> {
  if (delivery !== 'initial' && delivery !== 'final') throw problem('validation_error', '报告交付阶段需要是 initial 或 final');
  const allowedTaskIds = [
    receipt.task_id,
    receipt.canonical_task_id,
    receipt.task_session_id,
    receipt.project_id,
    receipt.project_id ? `project-${receipt.project_id}` : undefined,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (taskId !== undefined && !allowedTaskIds.includes(taskId)) {
    throw problem('validation_error', '报告与指定任务编号不匹配');
  }
  if (receipt.status !== 'ready') return { status: 'unavailable', presented: false };
  const initial = delivery === 'initial';
  if (initial && (receipt.kind !== 'design' || !receipt.task_id || !receipt.initial_excel || receipt.initial_excel === receipt.delivery_excel)) {
    return {
      status: 'unavailable',
      presented: false,
      reason: '首版交付需要 plan write 返回的初始设计报告编号和冻结的 initial_excel。',
    };
  }
  const formats: ReportFileKey[] = initial ? ['initial_excel'] : REPORT_FORMATS;
  if (formats.some((format) => !receipt[format])) {
    return {
      status: 'unavailable',
      presented: false,
      reason: '报告回执缺少 Excel、简报或 Bug 清单；不能把旧的部分文件当成本轮完整交付。',
    };
  }
  if (!context.fs?.processPathFromHostPath) {
    return { status: 'unavailable', presented: false, reason: '宿主未提供文件映射；可使用同源下载入口' };
  }
  try {
    const files: VerifiedReportFile[] = [];
    const verifiedCtx = { fs: context.fs, cwd: context.cwd, signal: context.signal };
    for (const format of formats) {
      files.push(await verifiedReportFile(receipt, format, verifiedCtx));
    }
    return {
      status: 'verified',
      presented: false,
      present_input: { files },
      note: '文件已核验；需由当前 Agent 在打开的 turn 中调用实际 present 工具，尚未声明交付。',
    };
  } catch (error) {
    if (context.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'unavailable', presented: false, reason: message };
  }
}
