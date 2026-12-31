// Generate crisp alphanumeric PNG CAPTCHAs for the built-in shop-demo target.
import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0;
    rgba.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

export const CAPTCHA_CHARSET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const STROKE_RADIUS = 1.9;
const CANVAS_W = 168;
const CANVAS_H = 56;

// Normalized glyph strokes in [0, 1] x [0, 1]: { lines: [[x1,y1,x2,y2]...], arcs: [[cx,cy,rx,ry,a0,a1]...] }.
const GLYPHS = {
  2: {
    lines: [[0.85, 0.42, 0.14, 0.96], [0.14, 0.96, 0.88, 0.96]],
    arcs: [[0.5, 0.28, 0.36, 0.24, Math.PI * 1.05, Math.PI * 2.18]],
  },
  3: {
    lines: [],
    arcs: [
      [0.48, 0.27, 0.36, 0.23, Math.PI * 1.12, Math.PI * 2.52],
      [0.48, 0.72, 0.38, 0.25, Math.PI * 1.48, Math.PI * 2.9],
    ],
  },
  4: {
    lines: [[0.72, 0.04, 0.12, 0.68], [0.12, 0.68, 0.92, 0.68], [0.72, 0.04, 0.72, 0.96]],
    arcs: [],
  },
  5: {
    lines: [[0.84, 0.05, 0.2, 0.05], [0.2, 0.05, 0.18, 0.46]],
    arcs: [[0.48, 0.68, 0.38, 0.28, Math.PI * 1.32, Math.PI * 2.86]],
  },
  6: {
    lines: [],
    arcs: [
      [0.54, 0.5, 0.4, 0.46, Math.PI * 0.6, Math.PI * 1.88],
      [0.52, 0.71, 0.36, 0.25, 0, Math.PI * 2],
    ],
  },
  7: {
    lines: [[0.14, 0.05, 0.88, 0.05], [0.88, 0.05, 0.36, 0.96]],
    arcs: [],
  },
  8: {
    lines: [],
    arcs: [
      [0.5, 0.27, 0.32, 0.23, 0, Math.PI * 2],
      [0.5, 0.72, 0.37, 0.25, 0, Math.PI * 2],
    ],
  },
  9: {
    lines: [],
    arcs: [
      [0.48, 0.29, 0.36, 0.25, 0, Math.PI * 2],
      [0.46, 0.5, 0.4, 0.46, -Math.PI * 0.42, Math.PI * 0.85],
    ],
  },
  A: {
    lines: [[0.5, 0.04, 0.12, 0.96], [0.5, 0.04, 0.88, 0.96], [0.24, 0.66, 0.76, 0.66]],
    arcs: [],
  },
  B: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.18, 0.04, 0.54, 0.04], [0.18, 0.48, 0.56, 0.48], [0.18, 0.96, 0.56, 0.96]],
    arcs: [
      [0.54, 0.26, 0.3, 0.22, -Math.PI * 0.5, Math.PI * 0.5],
      [0.56, 0.72, 0.32, 0.24, -Math.PI * 0.5, Math.PI * 0.5],
    ],
  },
  C: {
    lines: [],
    arcs: [[0.56, 0.5, 0.42, 0.46, Math.PI * 0.24, Math.PI * 1.76]],
  },
  D: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.18, 0.04, 0.48, 0.04], [0.18, 0.96, 0.48, 0.96]],
    arcs: [[0.48, 0.5, 0.38, 0.46, -Math.PI * 0.5, Math.PI * 0.5]],
  },
  E: {
    lines: [[0.2, 0.04, 0.2, 0.96], [0.2, 0.04, 0.84, 0.04], [0.2, 0.49, 0.74, 0.49], [0.2, 0.96, 0.86, 0.96]],
    arcs: [],
  },
  F: {
    lines: [[0.2, 0.04, 0.2, 0.96], [0.2, 0.04, 0.84, 0.04], [0.2, 0.49, 0.74, 0.49]],
    arcs: [],
  },
  G: {
    lines: [[0.58, 0.56, 0.88, 0.56], [0.88, 0.56, 0.88, 0.82]],
    arcs: [[0.54, 0.5, 0.4, 0.46, Math.PI * 0.16, Math.PI * 1.78]],
  },
  H: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.82, 0.04, 0.82, 0.96], [0.18, 0.5, 0.82, 0.5]],
    arcs: [],
  },
  J: {
    lines: [[0.76, 0.04, 0.76, 0.7]],
    arcs: [[0.46, 0.7, 0.3, 0.26, 0, Math.PI * 0.92]],
  },
  K: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.84, 0.04, 0.22, 0.54], [0.32, 0.46, 0.86, 0.96]],
    arcs: [],
  },
  L: {
    lines: [[0.2, 0.04, 0.2, 0.95], [0.2, 0.95, 0.84, 0.95]],
    arcs: [],
  },
  M: {
    lines: [[0.12, 0.96, 0.12, 0.04], [0.12, 0.04, 0.5, 0.62], [0.5, 0.62, 0.88, 0.04], [0.88, 0.04, 0.88, 0.96]],
    arcs: [],
  },
  N: {
    lines: [[0.18, 0.96, 0.18, 0.04], [0.18, 0.04, 0.82, 0.96], [0.82, 0.96, 0.82, 0.04]],
    arcs: [],
  },
  P: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.18, 0.04, 0.56, 0.04], [0.18, 0.52, 0.56, 0.52]],
    arcs: [[0.56, 0.28, 0.3, 0.24, -Math.PI * 0.5, Math.PI * 0.5]],
  },
  Q: {
    lines: [[0.56, 0.68, 0.92, 0.98]],
    arcs: [[0.48, 0.48, 0.36, 0.44, 0, Math.PI * 2]],
  },
  R: {
    lines: [[0.18, 0.04, 0.18, 0.96], [0.18, 0.04, 0.56, 0.04], [0.18, 0.5, 0.56, 0.5], [0.5, 0.5, 0.86, 0.96]],
    arcs: [[0.56, 0.27, 0.3, 0.23, -Math.PI * 0.5, Math.PI * 0.5]],
  },
  S: {
    lines: [],
    arcs: [
      [0.5, 0.27, 0.34, 0.23, Math.PI * 0.5, Math.PI * 1.9],
      [0.5, 0.72, 0.36, 0.24, -Math.PI * 0.5, Math.PI * 0.9],
    ],
  },
  T: {
    lines: [[0.1, 0.05, 0.9, 0.05], [0.5, 0.05, 0.5, 0.96]],
    arcs: [],
  },
  U: {
    lines: [[0.18, 0.04, 0.18, 0.66], [0.82, 0.04, 0.82, 0.66]],
    arcs: [[0.5, 0.66, 0.32, 0.3, 0, Math.PI]],
  },
  V: {
    lines: [[0.14, 0.04, 0.5, 0.96], [0.86, 0.04, 0.5, 0.96]],
    arcs: [],
  },
  W: {
    lines: [[0.08, 0.04, 0.28, 0.96], [0.28, 0.96, 0.5, 0.32], [0.5, 0.32, 0.72, 0.96], [0.72, 0.96, 0.92, 0.04]],
    arcs: [],
  },
  X: {
    lines: [[0.14, 0.04, 0.86, 0.96], [0.86, 0.04, 0.14, 0.96]],
    arcs: [],
  },
  Y: {
    lines: [[0.14, 0.04, 0.5, 0.52], [0.86, 0.04, 0.5, 0.52], [0.5, 0.52, 0.5, 0.96]],
    arcs: [],
  },
  Z: {
    lines: [[0.14, 0.05, 0.86, 0.05], [0.86, 0.05, 0.14, 0.95], [0.14, 0.95, 0.88, 0.95]],
    arcs: [],
  },
};

function expandGlyphSegments(ch, ox, oy, gw, gh, tilt) {
  const glyph = GLYPHS[ch] || GLYPHS['8'];
  const toCanvas = (nx, ny) => [ox + nx * gw + (0.5 - ny) * tilt * gw, oy + ny * gh];
  const segments = glyph.lines.map(([x1, y1, x2, y2]) => [...toCanvas(x1, y1), ...toCanvas(x2, y2)]);
  for (const [cx, cy, rx, ry, a0, a1] of glyph.arcs) {
    const steps = 16;
    for (let i = 0; i < steps; i += 1) {
      const t0 = a0 + ((a1 - a0) * i) / steps;
      const t1 = a0 + ((a1 - a0) * (i + 1)) / steps;
      segments.push([
        ...toCanvas(cx + Math.cos(t0) * rx, cy + Math.sin(t0) * ry),
        ...toCanvas(cx + Math.cos(t1) * rx, cy + Math.sin(t1) * ry),
      ]);
    }
  }
  return segments;
}

function pointToSegDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function paintCapsule(png, x1, y1, x2, y2, radius, color) {
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - radius - 2));
  const maxX = Math.min(png.width - 1, Math.ceil(Math.max(x1, x2) + radius + 2));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - radius - 2));
  const maxY = Math.min(png.height - 1, Math.ceil(Math.max(y1, y2) + radius + 2));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dist = pointToSegDist(x + 0.5, y + 0.5, x1, y1, x2, y2);
      const alpha = Math.max(0, Math.min(1, radius + 0.65 - dist));
      if (alpha <= 0) continue;
      const idx = (y * png.width + x) * 4;
      const inv = 1 - alpha;
      png.data[idx] = Math.round(png.data[idx] * inv + color[0] * alpha);
      png.data[idx + 1] = Math.round(png.data[idx + 1] * inv + color[1] * alpha);
      png.data[idx + 2] = Math.round(png.data[idx + 2] * inv + color[2] * alpha);
    }
  }
}

function fillBackground(png) {
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      const idx = (y * png.width + x) * 4;
      const wave = ((x + y) % 13) === 0 ? -4 : 0;
      png.data[idx] = 245 + wave;
      png.data[idx + 1] = 247 + wave;
      png.data[idx + 2] = 251 + wave;
      png.data[idx + 3] = 255;
    }
  }
}

export function generateCode(length = 4) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CAPTCHA_CHARSET[randomInt(0, CAPTCHA_CHARSET.length)];
  }
  return out;
}

export function renderCaptchaPng(code) {
  const text = String(code || '').trim().toUpperCase();
  const png = { width: CANVAS_W, height: CANVAS_H, data: Buffer.alloc(CANVAS_W * CANVAS_H * 4) };
  fillBackground(png);

  // Two light subtle background noise lines that never obscure or bridge glyphs.
  paintCapsule(png, 8, 15, CANVAS_W - 8, 22, 0.55, [214, 222, 232]);
  paintCapsule(png, 10, CANVAS_H - 16, CANVAS_W - 10, CANVAS_H - 23, 0.55, [216, 224, 234]);

  const inkPalette = [
    [25, 39, 58],
    [34, 48, 72],
    [22, 46, 68],
    [38, 42, 60],
  ];
  const stepX = 35;
  const startX = 16;
  const glyphW = 23;
  const glyphH = 32;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const jitterY = randomInt(-2, 3);
    const tilt = randomInt(-5, 6) / 100;
    const segments = expandGlyphSegments(ch, startX + i * stepX, 11 + jitterY, glyphW, glyphH, tilt);
    const ink = inkPalette[i % inkPalette.length];
    for (const [x1, y1, x2, y2] of segments) {
      paintCapsule(png, x1, y1, x2, y2, STROKE_RADIUS, ink);
    }
  }

  return encodeRgbaPng(png.width, png.height, png.data);
}
