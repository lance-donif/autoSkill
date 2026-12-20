// Read a text captcha (letters and digits) with the bundled ONNX model. Runs locally; nothing is sent anywhere.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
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

const MAX_PNG_DIM = 4096;
const MAX_PNG_PIXELS = 4_194_304;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function hasPngSignature(buf: Buffer): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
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

function decodePngToRgba(buf: Buffer): { width: number; height: number; data: Uint8Array } {
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  let seenIhdr = false;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    if (length > buf.length - dataStart - 4) {
      throw new Error('PNG 验证码块长度越界');
    }
    const dataEnd = dataStart + length;
    const chunk = buf.subarray(dataStart, dataEnd);
    if (!seenIhdr && type !== 'IHDR') {
      throw new Error('PNG 验证码缺少首块 IHDR');
    }
    if (type === 'IHDR') {
      if (seenIhdr || chunk.length !== 13) {
        throw new Error('PNG 验证码 IHDR 块非法');
      }
      seenIhdr = true;
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8] ?? 0;
      colorType = chunk[9] ?? 0;
      compression = chunk[10] ?? 0;
      filterMethod = chunk[11] ?? 0;
      interlace = chunk[12] ?? 0;
    } else if (type === 'PLTE') {
      palette = chunk;
    } else if (type === 'tRNS') {
      trns = chunk;
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (
    !seenIhdr
    || width <= 0
    || height <= 0
    || width > MAX_PNG_DIM
    || height > MAX_PNG_DIM
    || width * height > MAX_PNG_PIXELS
    || bitDepth !== 8
    || compression !== 0
    || filterMethod !== 0
    || interlace !== 0
    || idatChunks.length === 0
  ) {
    throw new Error('不支持的 PNG 验证码尺寸或格式');
  }
  const channels =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (channels === 0) {
    throw new Error('不支持的 PNG 颜色类型');
  }
  const rowBytes = width * channels;
  const expectedLen = height * (rowBytes + 1);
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
  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (rowBytes + 1)] ?? 255;
    if (filter < 0 || filter > 4) {
      throw new Error('不支持的 PNG 行滤波器类型');
    }
    const srcStart = y * (rowBytes + 1) + 1;
    const dstStart = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const byte = inflated[srcStart + x] ?? 0;
      const a = x >= channels ? (raw[dstStart + x - channels] ?? 0) : 0;
      const b = y > 0 ? (raw[dstStart - rowBytes + x] ?? 0) : 0;
      const c = y > 0 && x >= channels ? (raw[dstStart - rowBytes + x - channels] ?? 0) : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      raw[dstStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(raw);
  } else if (colorType === 2) {
    const hasRgbKey = Boolean(trns && trns.length >= 6 && (trns[0] ?? 1) === 0 && (trns[2] ?? 1) === 0 && (trns[4] ?? 1) === 0);
    const keyR = hasRgbKey ? (trns?.[1] ?? -1) : -1;
    const keyG = hasRgbKey ? (trns?.[3] ?? -1) : -1;
    const keyB = hasRgbKey ? (trns?.[5] ?? -1) : -1;
    for (let i = 0, s = 0, d = 0; i < width * height; i += 1, s += 3, d += 4) {
      const r = raw[s] ?? 0;
      const g = raw[s + 1] ?? 0;
      const b = raw[s + 2] ?? 0;
      rgba[d] = r;
      rgba[d + 1] = g;
      rgba[d + 2] = b;
      rgba[d + 3] = hasRgbKey && r === keyR && g === keyG && b === keyB ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i += 1, s += 2, d += 4) {
      const g = raw[s] ?? 0;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = raw[s + 1] ?? 255;
    }
  } else if (colorType === 0) {
    const hasGrayKey = Boolean(trns && trns.length >= 2 && (trns[0] ?? 1) === 0);
    const keyGray = hasGrayKey ? (trns?.[1] ?? -1) : -1;
    for (let i = 0, d = 0; i < width * height; i += 1, d += 4) {
      const g = raw[i] ?? 0;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = hasGrayKey && g === keyGray ? 0 : 255;
    }
  } else if (colorType === 3) {
    if (!palette || palette.length < 3 || palette.length % 3 !== 0) {
      throw new Error('PNG 调色板缺失或长度非法');
    }
    for (let i = 0, d = 0; i < width * height; i += 1, d += 4) {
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
  return { width, height, data: rgba };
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
    const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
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
