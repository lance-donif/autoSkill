// Recover light CAPTCHA ink when sparse dark lines form a separate color layer.

interface MultiOtsuResult {
  t1: number;
  t2: number;
  nonzero_levels: number;
  exact_candidates: number;
  score_tolerance: number;
}

interface PaletteDetails extends MultiOtsuResult {
  a0: number;
  a1: number;
  a2: number;
  global_mode?: number;
  remaining_peak?: number;
  low_mode_columns?: number;
  middle_mode_columns?: number;
  width?: number;
  low_mode_coverage?: number;
  middle_mode_coverage?: number;
}

interface TensorLike {
  data: Float32Array | ArrayLike<number>;
  dims?: readonly number[];
}

interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

function rint(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return (floor % 2 === 0) ? floor : floor + 1;
}

export function rgbToGrayBt601(rgbData: ArrayLike<number>, width: number, height: number): Uint8Array {
  const total = width * height;
  const gray = new Uint8Array(total);
  for (let i = 0, p = 0; i < total; i += 1, p += 3) {
    gray[i] = ((rgbData[p] ?? 0) * 19595 + (rgbData[p + 1] ?? 0) * 38470 + (rgbData[p + 2] ?? 0) * 7471 + 0x8000) >> 16;
  }
  return gray;
}

export function grayToRgb(grayData: ArrayLike<number>, width: number, height: number): Uint8Array {
  const total = width * height;
  const rgb = new Uint8Array(total * 3);
  for (let i = 0, p = 0; i < total; i += 1, p += 3) {
    const g = grayData[i] ?? 0;
    rgb[p] = g;
    rgb[p + 1] = g;
    rgb[p + 2] = g;
  }
  return rgb;
}

export function histogram256(grayData: ArrayLike<number>): Int32Array {
  const hist = new Int32Array(256);
  for (let i = 0; i < grayData.length; i += 1) {
    const bucket = grayData[i] ?? 0;
    hist[bucket] = (hist[bucket] ?? 0) + 1;
  }
  return hist;
}

export function multiOtsuThree(histogram: ArrayLike<number>): MultiOtsuResult | null {
  const levels: number[] = [];
  for (let i = 0; i < 256; i += 1) {
    if ((histogram[i] ?? 0) > 0) levels.push(i);
  }
  if (levels.length < 3) return null;

  const n = levels.length;
  const counts = new Int32Array(n);
  const sums = new Int32Array(n);
  let count = 0;
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    const gray = levels[i] ?? 0;
    const value = Number(histogram[gray] ?? 0);
    count += value;
    total += gray * value;
    counts[i] = count;
    sums[i] = total;
  }

  const pairCount = ((n - 1) * (n - 2)) / 2;
  const first = new Int32Array(pairCount);
  const second = new Int32Array(pairCount);
  const scores = new Float64Array(pairCount);
  let maxScore = -Infinity;
  let idx = 0;
  for (let i = 0; i < n - 2; i += 1) {
    const w0 = counts[i] ?? 0;
    const s0 = sums[i] ?? 0;
    for (let j = i + 1; j < n - 1; j += 1) {
      const cj = counts[j] ?? 0;
      const sj = sums[j] ?? 0;
      const w1 = cj - w0;
      const s1 = sj - s0;
      const w2 = count - cj;
      const s2 = total - sj;
      const score = (s0 * s0) / w0 + (s1 * s1) / w1 + (s2 * s2) / w2;
      first[idx] = i;
      second[idx] = j;
      scores[idx] = score;
      if (score > maxScore) maxScore = score;
      idx += 1;
    }
  }

  const tolerance = 16 * Number.EPSILON * count * 255 * 255;
  const cutoff = maxScore - tolerance;
  let exactCandidates = 0;
  let bestNum = 0n;
  let bestDen = 0n;
  let bestT1 = 0;
  let bestT2 = 0;
  let hasBest = false;

  for (let k = 0; k < pairCount; k += 1) {
    if ((scores[k] ?? -Infinity) < cutoff) continue;
    exactCandidates += 1;
    const low = first[k] ?? 0;
    const middle = second[k] ?? 0;
    const cLow = counts[low] ?? 0;
    const cMid = counts[middle] ?? 0;
    const sLow = sums[low] ?? 0;
    const sMid = sums[middle] ?? 0;
    const a = BigInt(cLow);
    const b = BigInt(cMid - cLow);
    const c = BigInt(count - cMid);
    const x = BigInt(sLow);
    const y = BigInt(sMid - sLow);
    const z = BigInt(total - sMid);
    const numerator = x * x * b * c + y * y * a * c + z * z * a * b;
    const denominator = a * b * c;
    if (!hasBest || numerator * bestDen > bestNum * denominator) {
      hasBest = true;
      bestNum = numerator;
      bestDen = denominator;
      bestT1 = levels[low] ?? 0;
      bestT2 = levels[middle] ?? 0;
    }
  }

  return {
    t1: bestT1,
    t2: bestT2,
    nonzero_levels: n,
    exact_candidates: exactCandidates,
    score_tolerance: tolerance,
  };
}

function argmaxRange(arr: ArrayLike<number>, start: number, end: number): number {
  let bestIdx = 0;
  let bestVal = arr[start] ?? -Infinity;
  for (let i = start + 1; i < end; i += 1) {
    const val = arr[i] ?? -Infinity;
    if (val > bestVal) {
      bestVal = val;
      bestIdx = i - start;
    }
  }
  return bestIdx;
}

export function paletteValidation(
  rgbData: ArrayLike<number>,
  grayData: ArrayLike<number>,
  width: number,
  height: number,
  histogram: Int32Array,
  thresholds: MultiOtsuResult,
): [string | null, PaletteDetails] {
  const { t1, t2 } = thresholds;
  const a0 = argmaxRange(histogram, 0, t1 + 1);
  const a1 = argmaxRange(histogram, t1 + 1, t2 + 1) + t1 + 1;
  const a2 = argmaxRange(histogram, t2 + 1, 256) + t2 + 1;
  const details: PaletteDetails = { ...thresholds, a0, a1, a2 };
  if (!(a0 < a1 && a1 < a2)) {
    return ['modes_not_ordered', details];
  }
  const globalMode = argmaxRange(histogram, 0, 256);
  details.global_mode = globalMode;
  if (a2 !== globalMode) {
    return ['background_not_global_mode', details];
  }
  const remaining = new Int32Array(histogram);
  remaining[a0] = 0;
  remaining[a2] = 0;
  const peak = argmaxRange(remaining, 0, 256);
  details.remaining_peak = peak;
  if (!(t1 < peak && peak <= t2)) {
    return ['remaining_peak_outside_middle', details];
  }

  let lowColumns = 0;
  let middleColumns = 0;
  for (let x = 0; x < width; x += 1) {
    let hasLow = false;
    let hasMid = false;
    for (let y = 0; y < height; y += 1) {
      const idx = y * width + x;
      const g = grayData[idx] ?? 0;
      if (g !== a0 && g !== a1) continue;
      const p = idx * 3;
      const r = rgbData[p] ?? 0;
      const gr = rgbData[p + 1] ?? 0;
      const b = rgbData[p + 2] ?? 0;
      const maxC = r >= gr ? (Math.max(r, b)) : (Math.max(gr, b));
      const minC = r <= gr ? (Math.min(r, b)) : (Math.min(gr, b));
      if (maxC - minC <= 16) {
        if (g === a0) hasLow = true;
        if (g === a1) hasMid = true;
        if (hasLow && hasMid) break;
      }
    }
    if (hasLow) lowColumns += 1;
    if (hasMid) middleColumns += 1;
  }

  details.low_mode_columns = lowColumns;
  details.middle_mode_columns = middleColumns;
  details.width = width;
  details.low_mode_coverage = lowColumns / width;
  details.middle_mode_coverage = middleColumns / width;
  if (lowColumns * 10 < width * 9) {
    return ['low_mode_not_fullwidth', details];
  }
  if (middleColumns * 10 >= width * 9) {
    return ['middle_mode_fullwidth', details];
  }
  return [null, details];
}

export function restorePixels(
  grayData: ArrayLike<number>,
  thresholds: { t1: number },
  a1: number,
  a2: number,
): Uint8Array {
  const recovered = new Uint8Array(grayData.length);
  const t1 = thresholds.t1;
  const span = a2 - a1;
  for (let i = 0; i < grayData.length; i += 1) {
    const g = grayData[i] ?? 0;
    if (g <= t1) {
      recovered[i] = 255;
      continue;
    }
    const scaled = (255 * (g - a1)) / span;
    const clamped = scaled < 0 ? 0 : Math.min(scaled, 255);
    recovered[i] = rint(clamped);
  }
  return recovered;
}

export function sparseGrayLine(tensor: Float32Array | TensorLike, height = 48, maxWidth = 320): boolean {
  const data = tensor instanceof Float32Array ? tensor : tensor.data;
  const dims = tensor instanceof Float32Array ? undefined : tensor.dims;
  const h = dims?.[2] ?? height;
  const w = dims?.[3] ?? maxWidth;
  const plane = h * w;
  const c0 = 0;
  const c1 = plane;
  const c2 = plane * 2;

  const valid = new Uint8Array(w);
  let columns = 0;
  for (let x = 0; x < w; x += 1) {
    let anyNonZero = false;
    for (let y = 0; y < h; y += 1) {
      const off = y * w + x;
      if ((data[c0 + off] ?? 0) !== 0 || (data[c1 + off] ?? 0) !== 0 || (data[c2 + off] ?? 0) !== 0) {
        anyNonZero = true;
        break;
      }
    }
    if (anyNonZero) {
      valid[x] = 1;
      columns += 1;
    }
  }
  if (!columns) return false;

  let covered = 0;
  let pixels = 0;
  const scale = Math.fround(127.5);
  for (let x = 0; x < w; x += 1) {
    if (!valid[x]) continue;
    let colDark = false;
    for (let y = 0; y < h; y += 1) {
      const off = y * w + x;
      const r0 = rint(scale * ((data[c0 + off] ?? 0) + 1));
      const r1 = rint(scale * ((data[c1 + off] ?? 0) + 1));
      const r2 = rint(scale * ((data[c2 + off] ?? 0) + 1));
      const maxR = r0 >= r1 ? (Math.max(r0, r2)) : (Math.max(r1, r2));
      const minR = r0 <= r1 ? (Math.min(r0, r2)) : (Math.min(r1, r2));
      if (maxR < 128 && (maxR - minR) <= 16) {
        pixels += 1;
        colDark = true;
      }
    }
    if (colDark) covered += 1;
  }

  return covered * 10 >= columns * 9 && pixels * 2 <= columns * h;
}

export function recoverLightText(image: RgbImage, tensor: Float32Array | TensorLike): { width: number; height: number; data: Uint8Array } | null {
  if (!sparseGrayLine(tensor)) return null;
  const { width, height, data: rgbData } = image;
  const gray = rgbToGrayBt601(rgbData, width, height);
  const histogram = histogram256(gray);
  const thresholds = multiOtsuThree(histogram);
  if (!thresholds) return null;
  const [reason, details] = paletteValidation(rgbData, gray, width, height, histogram, thresholds);
  if (reason || details.a1 < 128) return null;
  const restoredGray = restorePixels(gray, thresholds, details.a1, details.a2);
  return { width, height, data: grayToRgb(restoredGray, width, height) };
}

