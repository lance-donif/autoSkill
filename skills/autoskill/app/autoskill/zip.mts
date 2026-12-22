// Pure Node 24 ZIP reader and writer using node:zlib (STORED + DEFLATE + Zip64 + CRC32).
import { readFileSync } from 'node:fs';
import { isAbsolute, posix } from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export class BadZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadZipError';
  }
}

export interface ZipEntryInput {
  name: string;
  data?: Buffer | Uint8Array | string | null;
  isDirectory?: boolean;
  compress?: boolean;
  method?: number;
  forceZip64?: boolean;
  mtime?: Date | number | string | null;
  mode?: number;
  createSystem?: number;
}

export interface PackZipOptions {
  deterministic?: boolean;
  compressLevel?: number;
  useZip64?: boolean;
}

export interface ZipEntryInfo {
  filename: string;
  isDir: boolean;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  fileSize: number;
  localHeaderOffset: number;
  externalAttr: number;
  createSystem: number;
  dosTime: number;
  dosDate: number;
  dateTime: Date;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const UTF8_FLAG = 0x0800;

export const METHOD_STORED = 0;
export const METHOD_DEFLATED = 8;

const DETERMINISTIC_DOS_TIME = 0; // 00:00:00
const DETERMINISTIC_DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1; // 1980-01-01

function toDosDateTime(date: Date | number | string | null | undefined = null): { time: number; date: number } {
  if (!date) return { time: DETERMINISTIC_DOS_TIME, date: DETERMINISTIC_DOS_DATE };
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  if (!Number.isFinite(year) || year < 1980) {
    return { time: DETERMINISTIC_DOS_TIME, date: DETERMINISTIC_DOS_DATE };
  }
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date: dosDate };
}

function fromDosDateTime(dosTime: number, dosDate: number): Date {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = ((dosDate >> 5) & 0x0f) - 1;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  return new Date(year, Math.max(0, month), Math.max(1, day), hours, minutes, seconds);
}

export function normalizeZipPath(name: unknown): string {
  if (typeof name !== 'string' || !name || name.includes('\0')) {
    throw new BadZipError(`无效的 ZIP 路径：${String(name)}`);
  }
  const slash = name.replaceAll('\\', '/');
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash) || isAbsolute(slash)) {
    throw new BadZipError(`ZIP 路径不能是绝对路径：${name}`);
  }
  const hadTrailingSlash = slash.endsWith('/');
  const normalized = posix.normalize(slash);
  if (
    !normalized
    || normalized === '.'
    || normalized === './'
    || normalized === '..'
    || normalized.startsWith('../')
    || slash.split('/').some((seg) => seg === '..')
  ) {
    throw new BadZipError(`ZIP 路径无效或存在越界跳转：${name}`);
  }
  return hadTrailingSlash && !normalized.endsWith('/') ? `${normalized}/` : normalized;
}

function writeZip64Extra(uncompressedSize: bigint, compressedSize: bigint, localHeaderOffset: bigint, includeOffset: boolean): Buffer {
  const parts: bigint[] = [];
  if (uncompressedSize >= 0xffffffffn) parts.push(uncompressedSize);
  if (compressedSize >= 0xffffffffn) parts.push(compressedSize);
  if (includeOffset && localHeaderOffset >= 0xffffffffn) parts.push(localHeaderOffset);
  if (!parts.length) return Buffer.alloc(0);
  const buf = Buffer.alloc(4 + parts.length * 8);
  buf.writeUInt16LE(ZIP64_EXTRA_ID, 0);
  buf.writeUInt16LE(parts.length * 8, 2);
  let pos = 4;
  for (const val of parts) {
    buf.writeBigUInt64LE(val, pos);
    pos += 8;
  }
  return buf;
}

export function packZip(entries: Iterable<ZipEntryInput>, { deterministic = false, compressLevel = 6, useZip64 = false }: PackZipOptions = {}): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0n;
  let count = 0n;

  for (const rawEntry of entries) {
    const rawName = String(rawEntry.name);
    const normalizedName = normalizeZipPath(rawName);
    const endsWithSlash = normalizedName.endsWith('/');
    const dataBuf = (rawEntry.data === undefined || rawEntry.data === null)
      ? Buffer.alloc(0)
      : Buffer.isBuffer(rawEntry.data)
        ? rawEntry.data
        : rawEntry.data instanceof Uint8Array
          ? Buffer.from(rawEntry.data)
          : Buffer.from(String(rawEntry.data), 'utf8');
    if (!rawEntry.isDirectory && endsWithSlash && dataBuf.length > 0) {
      throw new BadZipError(`ZIP 目录路径不能携带非空文件数据：${rawName}`);
    }
    const isDir = Boolean(rawEntry.isDirectory || endsWithSlash);
    const entryName = isDir && !endsWithSlash ? `${normalizedName}/` : normalizedName;
    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawData = isDir ? Buffer.alloc(0) : dataBuf;
    const uncompressedSize = BigInt(rawData.length);
    const crc = crc32(rawData) >>> 0;
    const compress = !isDir && rawEntry.compress !== false && rawEntry.method !== METHOD_STORED;
    const method = compress ? METHOD_DEFLATED : METHOD_STORED;
    const payload = compress ? deflateRawSync(rawData, { level: compressLevel }) : rawData;
    const compressedSize = BigInt(payload.length);

    const useZip64Sizes = uncompressedSize >= 0xffffffffn || compressedSize >= 0xffffffffn || Boolean(rawEntry.forceZip64 || useZip64);
    const useZip64Offset = offset >= 0xffffffffn;
    const { time: dosTime, date: dosDate } = deterministic ? toDosDateTime(null) : toDosDateTime(rawEntry.mtime);

    const localExtra = useZip64Sizes
      ? writeZip64Extra(0xffffffffn, 0xffffffffn, 0n, false) // placeholder replaced right below
      : Buffer.alloc(0);
    if (useZip64Sizes) {
      localExtra.writeBigUInt64LE(uncompressedSize, 4);
      localExtra.writeBigUInt64LE(compressedSize, 12);
    }

    const versionNeeded = (useZip64Sizes || useZip64Offset) ? 45 : 20;
    const flags = UTF8_FLAG;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    lfh.writeUInt16LE(versionNeeded, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(useZip64Sizes ? 0xffffffff : Number(compressedSize), 18);
    lfh.writeUInt32LE(useZip64Sizes ? 0xffffffff : Number(uncompressedSize), 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(localExtra.length, 28);

    localChunks.push(lfh, nameBuf, localExtra, payload);

    const cdExtraParts: bigint[] = [];
    if (useZip64Sizes) cdExtraParts.push(uncompressedSize, compressedSize);
    if (useZip64Offset) cdExtraParts.push(offset);
    let cdExtra = Buffer.alloc(0);
    if (cdExtraParts.length) {
      cdExtra = Buffer.alloc(4 + cdExtraParts.length * 8);
      cdExtra.writeUInt16LE(ZIP64_EXTRA_ID, 0);
      cdExtra.writeUInt16LE(cdExtraParts.length * 8, 2);
      let p = 4;
      for (const val of cdExtraParts) {
        cdExtra.writeBigUInt64LE(val, p);
        p += 8;
      }
    }

    const mode = typeof rawEntry.mode === 'number' && Number.isInteger(rawEntry.mode) ? (rawEntry.mode & 0o7777) : (isDir ? 0o755 : 0o644);
    const unixType = isDir ? 0o040000 : 0o100000;
    const dosAttr = isDir ? 0x10 : 0x00;
    const externalAttr = (((unixType | mode) << 16) | dosAttr) >>> 0;
    const createSystem = deterministic ? 0 : (rawEntry.createSystem ?? 3);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(CENTRAL_DIR_SIG, 0);
    cdh.writeUInt16LE((createSystem << 8) | versionNeeded, 4);
    cdh.writeUInt16LE(versionNeeded, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(useZip64Sizes ? 0xffffffff : Number(compressedSize), 20);
    cdh.writeUInt32LE(useZip64Sizes ? 0xffffffff : Number(uncompressedSize), 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(cdExtra.length, 30);
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attr
    cdh.writeUInt32LE(externalAttr, 38);
    cdh.writeUInt32LE(useZip64Offset ? 0xffffffff : Number(offset), 42);

    centralChunks.push(cdh, nameBuf, cdExtra);
    offset += BigInt(lfh.length + nameBuf.length + localExtra.length + payload.length);
    count += 1n;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const centralSize = BigInt(centralDirBuf.length);
  const centralOffset = offset;
  const needZip64Eocd = count >= 0xffffn || centralSize >= 0xffffffffn || centralOffset >= 0xffffffffn;

  const trailerChunks: Buffer[] = [];
  if (needZip64Eocd) {
    const z64Offset = centralOffset + centralSize;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE((3 << 8) | 45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(count, 24);
    z64.writeBigUInt64LE(count, 32);
    z64.writeBigUInt64LE(centralSize, 40);
    z64.writeBigUInt64LE(centralOffset, 48);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(ZIP64_LOCATOR_SIG, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(z64Offset, 8);
    loc.writeUInt32LE(1, 16);
    trailerChunks.push(z64, loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count >= 0xffffn ? 0xffff : Number(count), 8);
  eocd.writeUInt16LE(count >= 0xffffn ? 0xffff : Number(count), 10);
  eocd.writeUInt32LE(centralSize >= 0xffffffffn ? 0xffffffff : Number(centralSize), 12);
  eocd.writeUInt32LE(centralOffset >= 0xffffffffn ? 0xffffffff : Number(centralOffset), 16);
  eocd.writeUInt16LE(0, 20);
  trailerChunks.push(eocd);

  return Buffer.concat([...localChunks, centralDirBuf, ...trailerChunks]);
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  throw new BadZipError('不是有效的 ZIP 文件（缺少中央目录结束标记）');
}

function parseZip64Extra(extraBuf: Buffer, needUncomp: boolean, needComp: boolean, needOffset: boolean): { uncomp: number | null; comp: number | null; offset: number | null } {
  let pos = 0;
  let uncomp: number | null = null;
  let comp: number | null = null;
  let offset: number | null = null;
  while (pos + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(pos);
    const size = extraBuf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extraBuf.length) break;
    if (id === ZIP64_EXTRA_ID) {
      let inner = pos;
      if (needUncomp && inner + 8 <= pos + size) {
        uncomp = Number(extraBuf.readBigUInt64LE(inner));
        inner += 8;
      }
      if (needComp && inner + 8 <= pos + size) {
        comp = Number(extraBuf.readBigUInt64LE(inner));
        inner += 8;
      }
      if (needOffset && inner + 8 <= pos + size) {
        offset = Number(extraBuf.readBigUInt64LE(inner));
      }
      break;
    }
    pos += size;
  }
  return { uncomp, comp, offset };
}

export const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;

export interface ZipReaderOptions {
  maxEntryBytes?: number;
}

interface ReaderState {
  buf: Buffer;
  entries: ZipEntryInfo[];
  byName: Map<string, ZipEntryInfo>;
  maxEntryBytes: number;
}

// Keep the archive bytes and size limits inaccessible to JavaScript callers.
const readerStates = new WeakMap<ZipReader, ReaderState>();

function readerState(reader: ZipReader): ReaderState {
  const state = readerStates.get(reader);
  if (!state) throw new TypeError('Invalid ZipReader receiver');
  return state;
}

function parseCentralDirectory(state: ReaderState): void {
  const buf = state.buf;
  if (buf.length < 22) throw new BadZipError('ZIP 文件过小或已损坏');
  const eocdOffset = findEocdOffset(buf);
  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIG) {
    const z64Offset = Number(buf.readBigUInt64LE(eocdOffset - 12));
    if (z64Offset >= 0 && z64Offset + 56 <= buf.length && buf.readUInt32LE(z64Offset) === ZIP64_EOCD_SIG) {
      totalEntries = Number(buf.readBigUInt64LE(z64Offset + 32));
      cdSize = Number(buf.readBigUInt64LE(z64Offset + 40));
      cdOffset = Number(buf.readBigUInt64LE(z64Offset + 48));
    }
  }

  if (cdOffset < 0 || cdOffset + cdSize > eocdOffset) {
    throw new BadZipError('ZIP 中央目录偏移或大小越界');
  }

  let pos = cdOffset;
  const end = cdOffset + cdSize;
  for (let i = 0; i < totalEntries && pos < end; i += 1) {
    if (pos + 46 > end || buf.readUInt32LE(pos) !== CENTRAL_DIR_SIG) {
      throw new BadZipError('ZIP 中央目录条目损坏');
    }
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const dosTime = buf.readUInt16LE(pos + 12);
    const dosDate = buf.readUInt16LE(pos + 14);
    const crc = buf.readUInt32LE(pos + 16);
    let compressedSize = buf.readUInt32LE(pos + 20);
    let uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    let localOffset = buf.readUInt32LE(pos + 42);

    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > end) throw new BadZipError('ZIP 中央目录条目长度越界');

    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen);
    const encoding: BufferEncoding = (flags & UTF8_FLAG) ? 'utf8' : 'latin1';
    const filename = normalizeZipPath(nameBuf.toString(encoding));

    if (extraLen > 0 && (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff)) {
      const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      const z64 = parseZip64Extra(
        extraBuf,
        uncompressedSize === 0xffffffff,
        compressedSize === 0xffffffff,
        localOffset === 0xffffffff,
      );
      if (z64.uncomp !== null) uncompressedSize = z64.uncomp;
      if (z64.comp !== null) compressedSize = z64.comp;
      if (z64.offset !== null) localOffset = z64.offset;
    }

    const info: ZipEntryInfo = {
      filename,
      isDir: filename.endsWith('/'),
      method,
      flags,
      crc32: crc,
      compressedSize,
      fileSize: uncompressedSize,
      localHeaderOffset: localOffset,
      externalAttr,
      createSystem: (versionMadeBy >> 8) & 0xff,
      dosTime,
      dosDate,
      dateTime: fromDosDateTime(dosTime, dosDate),
    };
    state.entries.push(info);
    state.byName.set(filename, info);
    pos = nextPos;
  }
}

export class ZipReader {
  constructor(bufferOrPath: Buffer | Uint8Array | string, { maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES }: ZipReaderOptions = {}) {
    const buf = Buffer.isBuffer(bufferOrPath)
      ? bufferOrPath
      : bufferOrPath instanceof Uint8Array
        ? Buffer.from(bufferOrPath)
        : readFileSync(bufferOrPath);
    const limit = Number.isFinite(maxEntryBytes) && maxEntryBytes >= 0 ? maxEntryBytes : DEFAULT_MAX_ENTRY_BYTES;
    const state: ReaderState = { buf, maxEntryBytes: limit, entries: [], byName: new Map() };
    parseCentralDirectory(state);
    readerStates.set(this, state);
  }

  entries(): ZipEntryInfo[] {
    return [...readerState(this).entries];
  }

  namelist(): string[] {
    return readerState(this).entries.map((entry) => entry.filename);
  }

  has(name: string): boolean {
    return readerState(this).byName.has(name);
  }

  getInfo(name: string): ZipEntryInfo {
    const info = readerState(this).byName.get(name);
    if (!info) throw new BadZipError(`ZIP 中缺少条目：${name}`);
    return info;
  }

  readEntry(nameOrInfo: string | ZipEntryInfo): Buffer {
    const { buf, maxEntryBytes } = readerState(this);
    const info = typeof nameOrInfo === 'string' ? this.getInfo(nameOrInfo) : nameOrInfo;
    if (info.flags & 0x01) {
      throw new BadZipError(`不支持加密 ZIP 条目：${info.filename}`);
    }
    if (!Number.isSafeInteger(info.fileSize) || info.fileSize < 0 || info.fileSize > maxEntryBytes) {
      throw new BadZipError(`ZIP 条目解压大小超过上限（${maxEntryBytes} 字节）：${info.filename}`);
    }
    if (!Number.isSafeInteger(info.compressedSize) || info.compressedSize < 0 || info.compressedSize > maxEntryBytes) {
      throw new BadZipError(`ZIP 条目压缩大小超过上限（${maxEntryBytes} 字节）：${info.filename}`);
    }
    if (info.method === METHOD_STORED && info.compressedSize !== info.fileSize) {
      throw new BadZipError(`ZIP STORED 条目压缩大小与解压大小不一致：${info.filename}`);
    }
    const off = info.localHeaderOffset;
    if (off < 0 || off + 30 > buf.length || buf.readUInt32LE(off) !== LOCAL_FILE_HEADER_SIG) {
      throw new BadZipError(`ZIP 本地文件头损坏：${info.filename}`);
    }
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    if (dataStart > buf.length || info.compressedSize > buf.length - dataStart) {
      throw new BadZipError(`ZIP 条目数据截断：${info.filename}`);
    }
    const dataEnd = dataStart + info.compressedSize;
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (info.method === METHOD_STORED) {
      data = Buffer.from(compressed);
    } else if (info.method === METHOD_DEFLATED) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, Math.min(maxEntryBytes, info.fileSize)) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new BadZipError(`ZIP 解压失败（${info.filename}）：${message}`);
      }
    } else {
      throw new BadZipError(`不支持的 ZIP 压缩方式 ${info.method}：${info.filename}`);
    }
    if (data.length !== info.fileSize) {
      throw new BadZipError(`ZIP 条目大小校验失败：${info.filename}`);
    }
    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== info.crc32) {
      throw new BadZipError(`ZIP 条目 CRC32 校验失败：${info.filename}`);
    }
    return data;
  }

  readText(nameOrInfo: string | ZipEntryInfo, encoding: BufferEncoding = 'utf8'): string {
    return this.readEntry(nameOrInfo).toString(encoding);
  }

  read(nameOrInfo: string | ZipEntryInfo): Buffer {
    return this.readEntry(nameOrInfo);
  }

  testZip(): string | null {
    for (const info of readerState(this).entries) {
      if (info.isDir) continue;
      try {
        this.readEntry(info);
      } catch {
        return info.filename;
      }
    }
    return null;
  }

  close(): void { /* noop */ }
}

export function openZip(bufferOrPath: Buffer | Uint8Array | string, options?: ZipReaderOptions): ZipReader {
  return new ZipReader(bufferOrPath, options);
}

export function readZipEntries(bufferOrPath: Buffer | Uint8Array | string, options?: ZipReaderOptions): Map<string, Buffer> {
  const reader = new ZipReader(bufferOrPath, options);
  const result = new Map<string, Buffer>();
  for (const info of reader.entries()) {
    const safeName = normalizeZipPath(info.filename);
    if (!info.isDir) {
      result.set(safeName, reader.readEntry(info));
    }
  }
  return result;
}
