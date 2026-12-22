// Read a text captcha (letters and digits) with the bundled ONNX model. Runs locally; nothing is sent anywhere.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import * as ort from 'onnxruntime-web';
import { recoverLightText } from './captcha-image.mts';
import { readJsonStrict } from './files.mts';
import { SKILL } from './paths.mts';

interface CaptchaModelMeta {
  charset: string[];
  imageShape: [number, number, number];
}

export interface CaptchaModel {
  session: ort.InferenceSession;
  charset: string[];
  height: number;
  maxWidth: number;
}

export interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export const FOLDER = join(SKILL, 'models', 'captcha');
const NO_CHAR_ERROR = '没有从验证码图片里识别出字符；这类验证码（滑块、点选、算式）不在支持范围内';
const require = createRequire(import.meta.url);

let loaded: CaptchaModel | null = null;

function resolveWasmPaths(): string {
  const entry = require.resolve('onnxruntime-web');
  const distDir = `${dirname(entry)}/`;
  return pathToFileURL(distDir).href;
}

export async function loadModel(): Promise<CaptchaModel> {
  if (loaded) return loaded;
  let meta: CaptchaModelMeta;
  try {
    meta = readJsonStrict(join(FOLDER, 'captcha-ctc.json')) as CaptchaModelMeta;
  } catch {
    throw new Error('验证码识别模型配置文件缺失。请使用完整离线包');
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = resolveWasmPaths();
  const session = await ort.InferenceSession.create(join(FOLDER, 'captcha-ctc.onnx'), {
    executionProviders: ['wasm'],
    logSeverityLevel: 3,
  });
  loaded = {
    session,
    charset: meta.charset,
    height: meta.imageShape[1],
    maxWidth: meta.imageShape[2],
  };
  return loaded;
}

export const MAX_PNG_DIM = 4096;
export const MAX_PNG_PIXELS = 4_194_304;
const MAX_JPEG_RES_MP = 4;
const MAX_JPEG_MEM_MB = 64;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface PngIhdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filterMethod: number;
  interlace: number;
}

interface PngChunkState {
  seenIhdr: boolean;
  seenIend: boolean;
  ihdr: PngIhdr;
  palette: Buffer | null;
  trns: Buffer | null;
  idatChunks: Buffer[];
}

export function hasPngSignature(buf: Buffer): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function isAsciiAlphaByte(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

function readChunkTypeStrict(buf: Buffer, offset: number): string {
  const b0 = buf[offset] ?? 0;
  const b1 = buf[offset + 1] ?? 0;
  const b2 = buf[offset + 2] ?? 0;
  const b3 = buf[offset + 3] ?? 0;
  if (!isAsciiAlphaByte(b0) || !isAsciiAlphaByte(b1) || !isAsciiAlphaByte(b2) || !isAsciiAlphaByte(b3)) {
    throw new Error('PNG 块类型包含非法非 ASCII 字母字节');
  }
  return String.fromCharCode(b0, b1, b2, b3);
}

function verifyChunkCrc(buf: Buffer, typeOffset: number, dataEnd: number): void {
  const expected = crc32(buf.subarray(typeOffset, dataEnd)) >>> 0;
  const actual = buf.readUInt32BE(dataEnd);
  if (expected !== actual) {
    throw new Error('PNG 块 CRC-32 校验失败');
  }
}

function parseIhdrChunk(state: PngChunkState, chunk: Buffer): void {
  if (state.seenIhdr || chunk.length !== 13) {
    throw new Error('PNG 验证码 IHDR 块非法');
  }
  state.seenIhdr = true;
  state.ihdr = {
    width: chunk.readUInt32BE(0),
    height: chunk.readUInt32BE(4),
    bitDepth: chunk[8] ?? 0,
    colorType: chunk[9] ?? 0,
    compression: chunk[10] ?? 0,
    filterMethod: chunk[11] ?? 0,
    interlace: chunk[12] ?? 0,
  };
}

function validatePlteChunk(state: PngChunkState, chunk: Buffer): void {
  if (state.palette !== null) {
    throw new Error('PNG 验证码存在重复 PLTE 块');
  }
  if (state.idatChunks.length > 0) {
    throw new Error('PNG 验证码 PLTE 块必须位于 IDAT 之前');
  }
  const colorType = state.ihdr.colorType;
  if (colorType === 0 || colorType === 4) {
    throw new Error('PNG 灰度格式禁止携带 PLTE 块');
  }
  if (chunk.length < 3 || chunk.length > 768 || chunk.length % 3 !== 0) {
    throw new Error('PNG 调色板长度非法');
  }
  state.palette = chunk;
}

function validateTrnsChunk(state: PngChunkState, chunk: Buffer): void {
  if (state.trns !== null) {
    throw new Error('PNG 验证码存在重复 tRNS 块');
  }
  if (state.idatChunks.length > 0) {
    throw new Error('PNG 验证码 tRNS 块必须位于 IDAT 之前');
  }
  const colorType = state.ihdr.colorType;
  if (colorType === 4 || colorType === 6) {
    throw new Error('PNG 带透明通道格式禁止携带 tRNS 块');
  }
  if (colorType === 3 && state.palette === null) {
    throw new Error('PNG 索引色 tRNS 块必须位于 PLTE 之后');
  }
  state.trns = chunk;
}

function applyPngChunk(state: PngChunkState, type: string, chunk: Buffer): void {
  if (!state.seenIhdr && type !== 'IHDR') {
    throw new Error('PNG 验证码缺少首块 IHDR');
  }
  if (type === 'IHDR') {
    parseIhdrChunk(state, chunk);
  } else if (type === 'PLTE') {
    validatePlteChunk(state, chunk);
  } else if (type === 'tRNS') {
    validateTrnsChunk(state, chunk);
  } else if (type === 'IDAT') {
    state.idatChunks.push(chunk);
  } else if (type === 'IEND') {
    if (chunk.length !== 0) {
      throw new Error('PNG 验证码 IEND 块长度必须为 0');
    }
    state.seenIend = true;
  }
}

function parsePngChunks(buf: Buffer): PngChunkState {
  const state: PngChunkState = {
    seenIhdr: false,
    seenIend: false,
    ihdr: { width: 0, height: 0, bitDepth: 0, colorType: 0, compression: 0, filterMethod: 0, interlace: 0 },
    palette: null,
    trns: null,
    idatChunks: [],
  };
  let offset = 8;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new Error('PNG 验证码块头截断或末尾存在多余字节');
    }
    const length = buf.readUInt32BE(offset);
    const type = readChunkTypeStrict(buf, offset + 4);
    const dataStart = offset + 8;
    if (length > buf.length - dataStart - 4) {
      throw new Error('PNG 验证码块长度越界');
    }
    const dataEnd = dataStart + length;
    verifyChunkCrc(buf, offset + 4, dataEnd);
    applyPngChunk(state, type, buf.subarray(dataStart, dataEnd));
    offset = dataEnd + 4;
    if (state.seenIend) {
      if (offset !== buf.length) {
        throw new Error('PNG 验证码 IEND 后存在残留字节');
      }
      break;
    }
  }
  if (!state.seenIend) {
    throw new Error('PNG 验证码缺少合法结束块 IEND');
  }
  return state;
}

function pngChannelsForColorType(colorType: number): number {
  if (colorType === 6) return 4;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 0 || colorType === 3) return 1;
  return 0;
}

function validateIhdrHeader(state: PngChunkState): number {
  const { width, height, bitDepth, colorType, compression, filterMethod, interlace } = state.ihdr;
  const dimsInvalid =
    !state.seenIhdr
    || width <= 0
    || height <= 0
    || width > MAX_PNG_DIM
    || height > MAX_PNG_DIM
    || width * height > MAX_PNG_PIXELS;
  const formatInvalid = bitDepth !== 8 || compression !== 0 || filterMethod !== 0 || interlace !== 0;
  if (dimsInvalid || formatInvalid || state.idatChunks.length === 0) {
    throw new Error('不支持的 PNG 验证码尺寸或格式');
  }
  const channels = pngChannelsForColorType(colorType);
  if (channels === 0) {
    throw new Error('不支持的 PNG 颜色类型');
  }
  return channels;
}

function inflateIdatChunks(idatChunks: Buffer[], expectedLen: number): Buffer {
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: Math.max(1, expectedLen),
    });
  } catch {
    throw new Error('PNG 验证码像素解压失败或超过长度上限');
  }
  if (inflated.length !== expectedLen) {
    throw new Error('PNG 验证码像素数据不完整');
  }
  return inflated;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function applyRowFilter(filter: number, byte: number, a: number, b: number, c: number): number {
  if (filter === 1) return (byte + a) & 0xff;
  if (filter === 2) return (byte + b) & 0xff;
  if (filter === 3) return (byte + ((a + b) >> 1)) & 0xff;
  if (filter === 4) return (byte + paethPredictor(a, b, c)) & 0xff;
  return byte;
}

function unfilterRow(
  raw: Uint8Array,
  inflated: Buffer,
  y: number,
  rowBytes: number,
  channels: number,
): void {
  const filter = inflated[y * (rowBytes + 1)] ?? 255;
  if (filter < 0 || filter > 4) {
    throw new Error('不支持的 PNG 行滤波器类型');
  }
  const srcStart = y * (rowBytes + 1) + 1;
  const dstStart = y * rowBytes;
  const hasPrev = y > 0;
  for (let x = 0; x < rowBytes; x += 1) {
    const byte = inflated[srcStart + x] ?? 0;
    const a = x >= channels ? (raw[dstStart + x - channels] ?? 0) : 0;
    const b = hasPrev ? (raw[dstStart - rowBytes + x] ?? 0) : 0;
    const c = hasPrev && x >= channels ? (raw[dstStart - rowBytes + x - channels] ?? 0) : 0;
    raw[dstStart + x] = applyRowFilter(filter, byte, a, b, c);
  }
}

function unfilterScanlines(inflated: Buffer, height: number, rowBytes: number, channels: number): Uint8Array {
  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    unfilterRow(raw, inflated, y, rowBytes, channels);
  }
  return raw;
}

function decodeRgb2ToRgba(raw: Uint8Array, rgba: Uint8Array, pixelCount: number, trns: Buffer | null): void {
  const hasRgbKey = Boolean(trns && trns.length >= 6 && (trns[0] ?? 1) === 0 && (trns[2] ?? 1) === 0 && (trns[4] ?? 1) === 0);
  const keyR = hasRgbKey ? (trns?.[1] ?? -1) : -1;
  const keyG = hasRgbKey ? (trns?.[3] ?? -1) : -1;
  const keyB = hasRgbKey ? (trns?.[5] ?? -1) : -1;
  for (let i = 0, s = 0, d = 0; i < pixelCount; i += 1, s += 3, d += 4) {
    const r = raw[s] ?? 0;
    const g = raw[s + 1] ?? 0;
    const b = raw[s + 2] ?? 0;
    rgba[d] = r;
    rgba[d + 1] = g;
    rgba[d + 2] = b;
    rgba[d + 3] = hasRgbKey && r === keyR && g === keyG && b === keyB ? 0 : 255;
  }
}

function decodeGrayAlpha4ToRgba(raw: Uint8Array, rgba: Uint8Array, pixelCount: number): void {
  for (let i = 0, s = 0, d = 0; i < pixelCount; i += 1, s += 2, d += 4) {
    const g = raw[s] ?? 0;
    rgba[d] = g;
    rgba[d + 1] = g;
    rgba[d + 2] = g;
    rgba[d + 3] = raw[s + 1] ?? 255;
  }
}

function decodeGray0ToRgba(raw: Uint8Array, rgba: Uint8Array, pixelCount: number, trns: Buffer | null): void {
  const hasGrayKey = Boolean(trns && trns.length >= 2 && (trns[0] ?? 1) === 0);
  const keyGray = hasGrayKey ? (trns?.[1] ?? -1) : -1;
  for (let i = 0, d = 0; i < pixelCount; i += 1, d += 4) {
    const g = raw[i] ?? 0;
    rgba[d] = g;
    rgba[d + 1] = g;
    rgba[d + 2] = g;
    rgba[d + 3] = hasGrayKey && g === keyGray ? 0 : 255;
  }
}

function decodeIndexed3ToRgba(raw: Uint8Array, rgba: Uint8Array, pixelCount: number, palette: Buffer | null, trns: Buffer | null): void {
  if (!palette || palette.length < 3 || palette.length % 3 !== 0) {
    throw new Error('PNG 调色板缺失或长度非法');
  }
  for (let i = 0, d = 0; i < pixelCount; i += 1, d += 4) {
    const idx = raw[i] ?? 0;
    const pOff = idx * 3;
    if (pOff + 2 >= palette.length) {
      throw new Error('PNG 调色板索引越界');
    }
    rgba[d] = palette[pOff] ?? 0;
    rgba[d + 1] = palette[pOff + 1] ?? 0;
    rgba[d + 2] = palette[pOff + 2] ?? 0;
    rgba[d + 3] = trns && idx < trns.length ? (trns[idx] ?? 255) : 255;
  }
}

function convertRawToRgba(raw: Uint8Array, state: PngChunkState): Uint8Array {
  const { width, height, colorType } = state.ihdr;
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  if (colorType === 6) rgba.set(raw);
  else if (colorType === 2) decodeRgb2ToRgba(raw, rgba, pixelCount, state.trns);
  else if (colorType === 4) decodeGrayAlpha4ToRgba(raw, rgba, pixelCount);
  else if (colorType === 0) decodeGray0ToRgba(raw, rgba, pixelCount, state.trns);
  else if (colorType === 3) decodeIndexed3ToRgba(raw, rgba, pixelCount, state.palette, state.trns);
  return rgba;
}

export function decodePngToRgba(buf: Buffer): { width: number; height: number; data: Uint8Array } {
  if (!hasPngSignature(buf)) {
    throw new Error('无效的 PNG 文件签名');
  }
  const state = parsePngChunks(buf);
  const channels = validateIhdrHeader(state);
  const { width, height } = state.ihdr;
  const rowBytes = width * channels;
  const expectedLen = height * (rowBytes + 1);
  const inflated = inflateIdatChunks(state.idatChunks, expectedLen);
  const raw = unfilterScanlines(inflated, height, rowBytes, channels);
  return { width, height, data: convertRawToRgba(raw, state) };
}

function isJpegSofMarker(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xc3)
    || (marker >= 0xc5 && marker <= 0xc7)
    || (marker >= 0xc9 && marker <= 0xcb)
    || (marker >= 0xcd && marker <= 0xcf);
}

function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function readJpegSofDimensions(buf: Buffer, pos: number, segLen: number): { width: number; height: number } {
  if (segLen < 7) throw new Error('JPEG SOF 段长度非法');
  const height = buf.readUInt16BE(pos + 3);
  const width = buf.readUInt16BE(pos + 5);
  const outOfBounds =
    width <= 0
    || height <= 0
    || width > MAX_PNG_DIM
    || height > MAX_PNG_DIM
    || width * height > MAX_PNG_PIXELS;
  if (outOfBounds) throw new Error('JPEG 图片尺寸超过安全上限');
  return { width, height };
}

function skipJpegFillBytes(buf: Buffer, start: number): number {
  let pos = start;
  while (pos < buf.length && buf[pos] === 0xff) {
    pos += 1;
  }
  return pos;
}

export function validateJpegBounds(buf: Buffer): { width: number; height: number } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('无效的 JPEG 文件头');
  }
  let pos = 2;
  while (pos < buf.length) {
    pos = skipJpegFillBytes(buf, pos);
    if (pos >= buf.length) break;
    const marker = buf[pos] ?? 0;
    pos += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (isJpegStandaloneMarker(marker)) continue;
    if (pos + 2 > buf.length) throw new Error('JPEG 段长度截断');
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) throw new Error('JPEG 段长度越界');
    if (isJpegSofMarker(marker)) return readJpegSofDimensions(buf, pos, segLen);
    pos += segLen;
  }
  throw new Error('JPEG 缺少有效帧头（SOF）');
}

export function decodeAndFlattenToRgb(bytes: Buffer | Uint8Array | ArrayBufferLike): RgbImage {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : bytes instanceof Uint8Array
      ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Buffer.from(bytes);
  let width: number;
  let height: number;
  let rgba: Uint8Array | Buffer;

  // Full 8-byte PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (hasPngSignature(buf)) {
    const decoded = decodePngToRgba(buf);
    width = decoded.width;
    height = decoded.height;
    rgba = decoded.data;
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    validateJpegBounds(buf);
    const decoded = jpeg.decode(buf, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: MAX_JPEG_RES_MP,
      maxMemoryUsageInMB: MAX_JPEG_MEM_MB,
    });
    width = decoded.width;
    height = decoded.height;
    rgba = decoded.data;
  } else {
    throw new Error('不支持的验证码图片格式，仅支持 PNG 或 JPEG');
  }

  // Alpha-composite onto solid white background matching Pillow Image.alpha_composite.
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, s = 0, d = 0; i < width * height; i += 1, s += 4, d += 3) {
    const a = rgba[s + 3] ?? 255;
    const sr = rgba[s] ?? 0;
    const sg = rgba[s + 1] ?? 0;
    const sb = rgba[s + 2] ?? 0;
    if (a === 255) {
      rgb[d] = sr;
      rgb[d + 1] = sg;
      rgb[d + 2] = sb;
    } else if (a === 0) {
      rgb[d] = 255;
      rgb[d + 1] = 255;
      rgb[d + 2] = 255;
    } else {
      const alpha = a / 255;
      const inv = 1 - alpha;
      rgb[d] = Math.round(sr * alpha + 255 * inv);
      rgb[d + 1] = Math.round(sg * alpha + 255 * inv);
      rgb[d + 2] = Math.round(sb * alpha + 255 * inv);
    }
  }
  return { width, height, data: rgb };
}

function buildFilterWeights(inSize: number, outSize: number) {
  const scale = inSize / outSize;
  const filterScale = Math.max(1, scale);
  const support = filterScale;
  const kMax = Math.ceil(support * 2) + 2;
  const bounds = new Int32Array(outSize * 2);
  const weights = new Float64Array(outSize * kMax);

  for (let out = 0; out < outSize; out += 1) {
    const center = (out + 0.5) * scale;
    let xmin = Math.max(0, Math.round(center - support));
    let xmax = Math.min(inSize, Math.round(center + support));
    if (xmax <= xmin) {
      xmin = Math.min(inSize - 1, Math.max(0, Math.floor(center)));
      xmax = Math.min(inSize, xmin + 1);
    }
    let totalWeight = 0;
    const base = out * kMax;
    for (let x = xmin; x < xmax; x += 1) {
      const dx = Math.abs((x + 0.5 - center) / filterScale);
      const w = dx < 1 ? 1 - dx : 0;
      weights[base + (x - xmin)] = w;
      totalWeight += w;
    }
    if (totalWeight > 0) {
      for (let k = 0; k < xmax - xmin; k += 1) {
        weights[base + k] = (weights[base + k] ?? 0) / totalWeight;
      }
    } else {
      weights[base] = 1;
      xmax = xmin + 1;
    }
    bounds[out * 2] = xmin;
    bounds[out * 2 + 1] = xmax - xmin;
  }

  return { kMax, bounds, weights };
}

export function resizeBilinearRgb(image: RgbImage, targetWidth: number, targetHeight: number): Float32Array {
  const { width: srcW, height: srcH, data: src } = image;
  if (srcW === targetWidth && srcH === targetHeight) {
    return Float32Array.from(src);
  }

  // Two-pass separable Pillow-equivalent triangle/bilinear resampling.
  const horiz = buildFilterWeights(srcW, targetWidth);
  const temp = new Float64Array(targetWidth * srcH * 3);
  for (let y = 0; y < srcH; y += 1) {
    const srcRow = y * srcW * 3;
    const dstRow = y * targetWidth * 3;
    for (let x = 0; x < targetWidth; x += 1) {
      const xmin = horiz.bounds[x * 2] ?? 0;
      const count = horiz.bounds[x * 2 + 1] ?? 0;
      const wBase = x * horiz.kMax;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < count; k += 1) {
        const w = horiz.weights[wBase + k] ?? 0;
        const p = srcRow + (xmin + k) * 3;
        r += (src[p] ?? 0) * w;
        g += (src[p + 1] ?? 0) * w;
        b += (src[p + 2] ?? 0) * w;
      }
      const out = dstRow + x * 3;
      temp[out] = r;
      temp[out + 1] = g;
      temp[out + 2] = b;
    }
  }

  const vert = buildFilterWeights(srcH, targetHeight);
  const result = new Float32Array(targetWidth * targetHeight * 3);
  for (let y = 0; y < targetHeight; y += 1) {
    const ymin = vert.bounds[y * 2] ?? 0;
    const count = vert.bounds[y * 2 + 1] ?? 0;
    const wBase = y * vert.kMax;
    const dstRow = y * targetWidth * 3;
    for (let x = 0; x < targetWidth; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < count; k += 1) {
        const w = vert.weights[wBase + k] ?? 0;
        const p = ((ymin + k) * targetWidth + x) * 3;
        r += (temp[p] ?? 0) * w;
        g += (temp[p + 1] ?? 0) * w;
        b += (temp[p + 2] ?? 0) * w;
      }
      const out = dstRow + x * 3;
      result[out] = Math.round(r);
      result[out + 1] = Math.round(g);
      result[out + 2] = Math.round(b);
    }
  }
  return result;
}

export function buildTensor(pixelsRgb: Float32Array | Uint8Array, width: number, height: number, maxWidth: number): Float32Array {
  const tensor = new Float32Array(3 * height * maxWidth);
  const plane = height * maxWidth;
  const c0 = 0;
  const c1 = plane;
  const c2 = plane * 2;
  const scale = 127.5;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 3;
      const out = y * maxWidth + x;
      // BGR channel order scaled to [-1, 1] with right zero padding.
      tensor[c0 + out] = (pixelsRgb[p + 2] ?? 0) / scale - 1;
      tensor[c1 + out] = (pixelsRgb[p + 1] ?? 0) / scale - 1;
      tensor[c2 + out] = (pixelsRgb[p] ?? 0) / scale - 1;
    }
  }
  return tensor;
}

export function decodeCtc(framesData: ArrayLike<number>, seqLen: number, numClasses: number, charset: string[]): string {
  let out = '';
  let previous = 0;
  for (let t = 0; t < seqLen; t += 1) {
    const base = t * numClasses;
    let bestIdx = 0;
    let bestVal = framesData[base] ?? -Infinity;
    for (let c = 1; c < numClasses; c += 1) {
      const val = framesData[base + c] ?? -Infinity;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = c;
      }
    }
    if (bestIdx !== 0 && bestIdx !== previous) {
      out += charset[bestIdx] ?? '';
    }
    previous = bestIdx;
  }
  return out;
}

async function runModel(
  session: ort.InferenceSession,
  tensorData: Float32Array,
  height: number,
  maxWidth: number,
  charset: string[],
): Promise<string> {
  const inputName = session.inputNames[0];
  if (!inputName) throw new Error('验证码模型缺少输入节点');
  const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, height, maxWidth]);
  const outputs = await session.run({ [inputName]: inputTensor });
  const outputName = session.outputNames[0];
  if (!outputName) throw new Error('验证码模型缺少输出节点');
  const out = outputs[outputName];
  if (!out) throw new Error('验证码模型没有返回输出张量');
  const dims = out.dims;
  return decodeCtc(out.data as Float32Array, dims[1] ?? 0, dims[2] ?? 0, charset);
}

export async function solve(bytes: Buffer | Uint8Array | ArrayBufferLike, { model = null }: { model?: CaptchaModel | null } = {}): Promise<string> {
  const { session, charset, height, maxWidth } = model ?? await loadModel();
  const rgb = decodeAndFlattenToRgb(bytes);
  const width = Math.max(1, Math.min(maxWidth, Math.ceil((rgb.width * height) / rgb.height)));
  const resizedOriginal = resizeBilinearRgb(rgb, width, height);
  const originalTensor = buildTensor(resizedOriginal, width, height, maxWidth);
  const restored = recoverLightText(rgb, { data: originalTensor, dims: [1, 3, height, maxWidth] });

  let tensor = originalTensor;
  if (restored !== null) {
    const resizedRestored = resizeBilinearRgb(restored, width, height);
    tensor = buildTensor(resizedRestored, width, height, maxWidth);
  }

  let text = await runModel(session, tensor, height, maxWidth, charset);
  if (!text && restored !== null) {
    text = await runModel(session, originalTensor, height, maxWidth, charset);
  }
  if (!text) {
    throw new Error(NO_CHAR_ERROR);
  }
  return text;
}
