// Read a text captcha (letters and digits) with the bundled ONNX model. Runs locally; nothing is sent anywhere.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import jpeg from 'jpeg-js';
import * as ort from 'onnxruntime-web';
import { recoverLightText } from './captcha-image.mts';
import { readJsonStrict } from './files.mts';
import { SKILL } from './paths.mts';

interface PngDecoded {
  width: number;
  height: number;
  data: Buffer;
}

interface PngModule {
  PNG: {
    sync: {
      read(buffer: Buffer): PngDecoded;
    };
  };
}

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
const { PNG } = require('pngjs') as PngModule;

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

export function decodeAndFlattenToRgb(bytes: Buffer | Uint8Array | ArrayBufferLike): RgbImage {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : bytes instanceof Uint8Array
      ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Buffer.from(bytes);
  let width: number;
  let height: number;
  let rgba: Uint8Array | Buffer;

  // PNG magic: 89 50 4E 47 0D 0A 1A 0A
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const decoded = PNG.sync.read(buf);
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
