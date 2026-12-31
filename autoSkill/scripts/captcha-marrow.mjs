#!/usr/bin/env node
// Local alphanumeric CAPTCHA reader backed by codepawl/marrow (pure Blood CPU .pt2 runner).
// Uses only Node.js stdlib (zero npm deps). Authorized test targets only — never bypass anti-bot challenges.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..');
const MODEL_DIR = resolve(SKILL_ROOT, 'models', 'captcha');
const DEFAULT_PT2 = join(MODEL_DIR, 'captcha-ctc.pt2');
const DEFAULT_META = join(MODEL_DIR, 'captcha-ctc.json');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DIM = 4096;

function findMarrowBin() {
  const exeName = process.platform === 'win32' ? 'marrow_run.exe' : 'marrow_run';
  const candidates = [
    process.env.AUTOSKILL_MARROW_BIN,
    process.env.AUTOSKILL_ROOT ? join(process.env.AUTOSKILL_ROOT, exeName) : '',
    join(SKILL_ROOT, exeName),
    join(SKILL_ROOT, 'marrow_run'),
    join(REPO_ROOT, exeName),
    join(REPO_ROOT, 'marrow_run'),
    '/tmp/autoskill-marrow-run',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const p = join(dir, exeName);
    if (existsSync(p)) return p;
  }
  return null;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngToRgb(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('unsupported_image_format_expected_png');
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (!width || !height || width > MAX_DIM || height > MAX_DIM) throw new Error('invalid_png_dimensions');
      if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported_png_depth_or_interlace');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error('unsupported_png_color_type');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[pos++];
      const a = x >= channels ? pixels[rowStart + x - channels] : 0;
      const b = y > 0 ? pixels[rowStart - stride + x] : 0;
      const c = y > 0 && x >= channels ? pixels[rowStart - stride + x - channels] : 0;
      if (filter === 0) pixels[rowStart + x] = v;
      else if (filter === 1) pixels[rowStart + x] = (v + a) & 255;
      else if (filter === 2) pixels[rowStart + x] = (v + b) & 255;
      else if (filter === 3) pixels[rowStart + x] = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) pixels[rowStart + x] = (v + paeth(a, b, c)) & 255;
      else throw new Error('unsupported_png_filter');
    }
  }
  // Flatten alpha onto white background
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    let r = 255, g = 255, b = 255, a = 255;
    if (colorType === 6) {
      r = pixels[i * 4]; g = pixels[i * 4 + 1]; b = pixels[i * 4 + 2]; a = pixels[i * 4 + 3];
    } else if (colorType === 2) {
      r = pixels[i * 3]; g = pixels[i * 3 + 1]; b = pixels[i * 3 + 2];
    } else if (colorType === 4) {
      r = g = b = pixels[i * 2]; a = pixels[i * 2 + 1];
    } else if (colorType === 0) {
      r = g = b = pixels[i];
    } else if (colorType === 3 && palette) {
      const idx = pixels[i];
      r = palette[idx * 3] ?? 255; g = palette[idx * 3 + 1] ?? 255; b = palette[idx * 3 + 2] ?? 255;
      a = trns && idx < trns.length ? trns[idx] : 255;
    }
    const af = a / 255;
    rgb[i * 3] = Math.round(r * af + 255 * (1 - af));
    rgb[i * 3 + 1] = Math.round(g * af + 255 * (1 - af));
    rgb[i * 3 + 2] = Math.round(b * af + 255 * (1 - af));
  }
  return { width, height, data: rgb };
}

function resizeBilinear(src, targetW, targetH) {
  const out = new Float32Array(targetW * targetH * 3);
  const xRatio = src.width / targetW;
  const yRatio = src.height / targetH;
  for (let y = 0; y < targetH; y++) {
    const sy = Math.max(0, Math.min(src.height - 1, (y + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const dy = sy - y0;
    for (let x = 0; x < targetW; x++) {
      const sx = Math.max(0, Math.min(src.width - 1, (x + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const dx = sx - x0;
      const dst = (y * targetW + x) * 3;
      for (let c = 0; c < 3; c++) {
        const p00 = src.data[(y0 * src.width + x0) * 3 + c];
        const p10 = src.data[(y0 * src.width + x1) * 3 + c];
        const p01 = src.data[(y1 * src.width + x0) * 3 + c];
        const p11 = src.data[(y1 * src.width + x1) * 3 + c];
        const top = p00 + (p10 - p00) * dx;
        const bot = p01 + (p11 - p01) * dx;
        out[dst + c] = top + (bot - top) * dy;
      }
    }
  }
  return out;
}

function writeNpyF32(path, shape, f32) {
  const hdrBase = `{'descr': '<f4', 'fortran_order': False, 'shape': (${shape.join(', ')}), }`;
  const pad = (64 - ((10 + hdrBase.length + 1) % 64)) % 64;
  const hdr = Buffer.from(hdrBase + ' '.repeat(pad) + '\n', 'ascii');
  const prefix = Buffer.alloc(10);
  prefix.write('\x93NUMPY', 0, 'latin1');
  prefix[6] = 1;
  prefix[7] = 0;
  prefix.writeUInt16LE(hdr.length, 8);
  const raw = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
  writeFileSync(path, Buffer.concat([prefix, hdr, raw]));
}

function readNpyF32(path) {
  const b = readFileSync(path);
  const maj = b[6];
  const hlen = maj === 1 ? b.readUInt16LE(8) : b.readUInt32LE(8);
  const hstart = maj === 1 ? 10 : 12;
  const hdr = b.subarray(hstart, hstart + hlen).toString('ascii');
  const m = hdr.match(/'shape':\s*\(([^)]*)\)/);
  const shape = m ? m[1].split(',').map((s) => s.trim()).filter(Boolean).map(Number) : [];
  const data = b.subarray(hstart + hlen);
  const out = new Float32Array(data.byteLength / 4);
  data.copy(Buffer.from(out.buffer));
  return { shape, data: out };
}

function decodeCtc(shape, data, charset) {
  const seqLen = shape.length === 3 ? shape[1] : shape[0];
  const nCls = shape.length === 3 ? shape[2] : shape[1];
  let out = '';
  let prev = 0;
  for (let t = 0; t < seqLen; t++) {
    const base = t * nCls;
    let bestIdx = 0;
    let bestVal = data[base];
    for (let c = 1; c < nCls; c++) {
      const v = data[base + c];
      if (v > bestVal) {
        bestVal = v;
        bestIdx = c;
      }
    }
    if (bestIdx !== 0 && bestIdx !== prev) {
      out += charset[bestIdx] ?? '';
    }
    prev = bestIdx;
  }
  return out;
}

const imgArg = process.argv[2];
if (!imgArg) {
  console.log(JSON.stringify({ ok: false, error: 'usage: captcha-marrow.mjs <image.png>' }));
  process.exit(2);
}
const marrowBin = findMarrowBin();
if (!marrowBin) {
  console.log(JSON.stringify({
    ok: false,
    error: 'marrow_run_not_found',
    hint: 'Build marrow_run from https://github.com/codepawl/marrow (tools/marrow_run) and set AUTOSKILL_MARROW_BIN',
  }));
  process.exit(3);
}
const pt2Path = process.env.AUTOSKILL_CAPTCHA_PT2 || DEFAULT_PT2;
if (!existsSync(pt2Path) || !existsSync(DEFAULT_META)) {
  console.log(JSON.stringify({ ok: false, error: 'captcha_pt2_model_missing', path: pt2Path }));
  process.exit(3);
}

const tmp = mkdtempSync(join(tmpdir(), 'autoskill-captcha-'));
try {
  const meta = JSON.parse(readFileSync(DEFAULT_META, 'utf8'));
  const [, H, maxW] = meta.imageShape;
  const imgBuf = readFileSync(imgArg);
  const rgb = decodePngToRgb(imgBuf);
  const w = Math.max(1, Math.min(maxW, Math.ceil((rgb.width * H) / rgb.height)));
  const resized = resizeBilinear(rgb, w, H);
  const tensor = new Float32Array(3 * H * maxW);
  const plane = H * maxW;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const o = y * maxW + x;
      tensor[o] = resized[p + 2] / 127.5 - 1.0;
      tensor[plane + o] = resized[p + 1] / 127.5 - 1.0;
      tensor[2 * plane + o] = resized[p] / 127.5 - 1.0;
    }
  }
function trySolveMathCaptcha(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const norm = s
    .replace(/[＝=？?\s]+$/g, '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/([0-9])[xX]([0-9])/g, '$1*$2')
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1');
  const m = norm.match(/^(\d{1,3})\s*([+\-*/])\s*(\d{1,3})$/);
  if (!m) return null;
  const a = Number(m[1]);
  const op = m[2];
  const b = Number(m[3]);
  let ans = null;
  if (op === '+') ans = a + b;
  else if (op === '-') ans = a - b;
  else if (op === '*') ans = a * b;
  else if (op === '/' && b !== 0 && a % b === 0) ans = a / b;
  if (ans === null || !Number.isFinite(ans)) return null;
  return { math_expr: `${a}${op}${b}`, answer: String(ans) };
}

  const inPath = join(tmp, 'in.npy');
  const outPath = join(tmp, 'out.npy');
  writeNpyF32(inPath, [1, 3, H, maxW], tensor);
  const benchRaw = execFileSync(marrowBin, [pt2Path, '--in', inPath, '--out', outPath, '--bench'], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const { shape, data } = readNpyF32(outPath);
  const text = decodeCtc(shape, data, meta.charset);
  if (!text) {
    console.log(JSON.stringify({ ok: false, error: 'no_characters_recognized' }));
    process.exit(1);
  }
  let bench = null;
  try { bench = JSON.parse(benchRaw); } catch {}
  const math = trySolveMathCaptcha(text);
  console.log(JSON.stringify({
    ok: true,
    text,
    ...(math ? { answer: math.answer, math_expr: math.math_expr } : {}),
    engine: 'marrow',
    load_ms: bench?.load_ms ?? null,
    infer_ms: bench?.median_ms ?? null,
  }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 240) }));
  process.exit(1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
