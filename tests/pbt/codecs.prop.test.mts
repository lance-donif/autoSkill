import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { decodeAndFlattenToRgb } from '../../skills/autoskill/app/autoskill/captcha.mts';
import { textOrEmpty } from '../../skills/autoskill/app/autoskill/core/text.mts';
import { stableJson } from '../../skills/autoskill/app/autoskill/files.mts';
interface ShopCaptchaModule {
  CAPTCHA_CHARSET: string;
  renderCaptchaPng: (code: string) => Buffer;
}
const shopCaptchaPath = '../../skills/autoskill/examples/shop-demo/captcha-png.mjs';
const { CAPTCHA_CHARSET, renderCaptchaPng } = (await import(shopCaptchaPath)) as ShopCaptchaModule;
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as dataRefs from '../../skills/autoskill/app/autoskill/data-refs.mts';
import * as paging from '../../skills/autoskill/app/autoskill/paging.mts';
import {
  columnIndexFromString,
  decodeXmlEntities,
  getColumnLetter,
  ILLEGAL_CHARACTERS_RE,
  loadWorkbook,
  Workbook,
} from '../../skills/autoskill/app/autoskill/xlsx.mts';
import {
  BadZipError,
  METHOD_DEFLATED,
  METHOD_STORED,
  normalizeZipPath,
  packZip,
  readZipEntries,
  ZipReader,
} from '../../skills/autoskill/app/autoskill/zip.mts';

const safeSegment = gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 8 });
const safeRelPath = gen.array(safeSegment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));

void describe('Layer 2 PBT — ZIP, XLSX, cursor paging, and portable path-ref invariants', () => {
  const zipEntryGen = gen.record({
    name: safeRelPath,
    data: gen.bytes({ minLength: 0, maxLength: 96 }),
    method: gen.constantFrom(METHOD_STORED, METHOD_DEFLATED),
  });

  propTest(
    'zip packZip -> readZipEntries preserves exact byte payloads across stored and deflated entries',
    property(
      gen.uniqueArray(zipEntryGen, { minLength: 0, maxLength: 8, by: (entry) => entry.name }),
      gen.bool(),
      (entries, useZip64, cx) => {
        cx.collect(entries.length === 0 ? 'empty-zip' : 'non-empty-zip');
        cx.collect(useZip64 ? 'zip64' : 'standard-zip');
        const archive = packZip(entries, { deterministic: true, useZip64 });
        const unpacked = readZipEntries(archive);
        assert.equal(unpacked.size, entries.length);
        for (const entry of entries) {
          const actual = unpacked.get(entry.name);
          assert.ok(actual, `missing entry ${entry.name}`);
          assert.equal(Buffer.compare(actual, Buffer.from(entry.data)), 0);
        }
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'normalizeZipPath deterministically rejects path traversal and absolute paths',
    property(
      safeRelPath,
      gen.constantFrom('../', '/etc/', 'C:/', 'sub/../../'),
      (tail, badPrefix) => {
        assert.throws(() => normalizeZipPath(`${badPrefix}${tail}`), BadZipError);
      },
    ).withOptions({ maxRuns: 40 }),
  );

  propTest(
    'xlsx column letter and 1-based column index form an exact bijection across 1..16384',
    property(gen.int({ min: 1, max: 16384 }), (colIndex, cx) => {
      const letter = getColumnLetter(colIndex);
      cx.collect(`len-${letter.length}`);
      assert.match(letter, /^[A-Z]{1,3}$/);
      assert.equal(columnIndexFromString(letter), colIndex);
    }).withOptions({ maxRuns: 100 }),
  );

  const cellValueGen = gen.oneOf(
    gen.string({ charset: 'ascii_printable', minLength: 0, maxLength: 32 }),
    gen.int({ min: -100_000, max: 100_000 }),
    gen.bool(),
  );

  propTest(
    'text conversion preserves native coercion, whitespace, missing values and exceptions',
    property(cellValueGen, gen.array(cellValueGen, { maxLength: 8 }), (value, items) => {
      for (const input of [value, items, { value }, null, undefined, -0, NaN, 0n, Symbol('x'), '  中文  ']) {
        assert.equal(textOrEmpty(input), String(input ?? ''));
      }
      const hints: string[] = [];
      const custom = { [Symbol.toPrimitive](hint: string) { hints.push(hint); return value; } };
      assert.equal(textOrEmpty(custom), String(value));
      assert.deepEqual(hints, ['string']);
      assert.throws(() => textOrEmpty(Object.create(null)), TypeError);
    }).withOptions({ maxRuns: 100 }),
  );

  propTest(
    'xlsx Workbook cell grid round-trips strings (including empty strings & XML entities), ints, and booleans',
    property(
      gen.array(gen.array(cellValueGen, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 6 }),
      (grid, cx) => {
        cx.collect(`rows-${grid.length}`);
        const wb = new Workbook();
        const ws = wb.active;
        assert.ok(ws, 'expected active worksheet');
        ws.title = '数据校验';
        for (let r = 0; r < grid.length; r += 1) {
          const row = grid[r];
          assert.ok(row !== undefined);
          for (let c = 0; c < row.length; c += 1) {
            ws.cell(r + 1, c + 1, row[c]);
          }
        }
        const buf = mkdtempSync(join(tmpdir(), 'autoskill-xlsx-pbt-'));
        try {
          const target = join(buf, 'roundtrip.xlsx');
          wb.save(target, { deterministic: true });
          const loaded = loadWorkbook(target);
          const sheet = loaded.getSheet('数据校验');
          for (let r = 0; r < grid.length; r += 1) {
            const loadedRow = grid[r];
            assert.ok(loadedRow !== undefined);
            for (let c = 0; c < loadedRow.length; c += 1) {
              const expectedRaw: string | number | boolean | undefined = loadedRow[c];
              const expected: string | number | boolean | undefined = typeof expectedRaw === 'string'
                ? expectedRaw.replace(ILLEGAL_CHARACTERS_RE, '')
                : expectedRaw;
              assert.equal(sheet.cell(r + 1, c + 1).value, expected);
            }
          }
        } finally {
          rmSync(buf, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 50 }),
  );

  propTest(
    'paging.select cursor walk reconstructs the exact list without loss or duplication and rejects expired revision',
    property(
      gen.array(gen.int({ min: 0, max: 50 }), { minLength: 0, maxLength: 25 }),
      gen.int({ min: 1, max: 7 }),
      (items, limit, cx) => {
        cx.collect(items.length === 0 ? 'empty' : items.length <= limit ? 'single-page' : 'multi-page');
        const rev = paging.revision(items);
        const query = { scope: 'pbt' };
        const collected: number[] = [];
        let cursor: string | null = null;
        let pages = 0;

        while (true) {
          const step: { selected: number[]; page: { has_more: boolean; next_cursor: string | null } } =
            paging.select(items, { contentRevision: rev, query, limit, cursor });
          pages += 1;
          for (const item of step.selected) {
            collected.push(item);
          }
          if (!step.page.has_more) {
            assert.equal(step.page.next_cursor, null);
            break;
          }
          assert.ok(step.page.next_cursor);
          cursor = step.page.next_cursor;
          assert.ok(pages <= items.length + 1);
        }
        assert.deepEqual(collected, items);

        if (items.length > limit) {
          const first = paging.select(items, { contentRevision: rev, query, limit });
          assert.throws(
            () => paging.select([...items, 999], {
              contentRevision: paging.revision([...items, 999]),
              query,
              limit,
              cursor: first.page.next_cursor,
            }),
            (err) => err instanceof paging.PageError && err.code === 'cursor_expired',
          );
        }
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'dataRefs.store and dataRefs.resolve round-trip any workspace-relative path and block parent escapes',
    property(safeRelPath, (rel) => {
      const root = mkdtempSync(join(tmpdir(), 'autoskill-refs-pbt-'));
      try {
        const full = join(root, ...rel.split('/'));
        const stored = dataRefs.store(full, root);
        assert.equal(stored, rel);
        // Windows TEMP may use an 8.3 alias. Resolve the directory, as the leaf need not exist.
        assert.equal(dataRefs.resolve(stored, root), join(realpathSync.native(root), ...rel.split('/')));
        assert.throws(() => dataRefs.resolve(`../${rel}`, root), /离开当前数据根|以外/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).withOptions({ maxRuns: 50 }),
  );

  function encodeTestPngChunk(type: string | Buffer, data: Buffer, rawCrc?: number): Buffer {
    const typeBuf = Buffer.isBuffer(type) ? type : Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    const crcVal = rawCrc !== undefined ? (rawCrc >>> 0) : (crc32(Buffer.concat([typeBuf, data])) >>> 0);
    crcBuf.writeUInt32BE(crcVal, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  function encodeTestPng(opts: {
    width: number;
    height: number;
    colorType: 0 | 2 | 3 | 4 | 6;
    pixelsRgba: Uint8Array;
    filters: number[];
    splitIdat?: boolean;
    trnsGray?: number;
    trnsRgb?: [number, number, number];
    palette?: Uint8Array;
    paletteTrns?: Uint8Array;
  }): { png: Buffer; expectedRgb: Uint8Array } {
    const { width, height, colorType, pixelsRgba, filters } = opts;
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
    const rowBytes = width * channels;
    const raw = Buffer.alloc(height * rowBytes);
    const expectedRgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      let r = pixelsRgba[i * 4] ?? 0;
      let g = pixelsRgba[i * 4 + 1] ?? 0;
      let b = pixelsRgba[i * 4 + 2] ?? 0;
      let a = pixelsRgba[i * 4 + 3] ?? 255;
      if (colorType === 0) {
        g = r;
        b = r;
        a = opts.trnsGray !== undefined && r === opts.trnsGray ? 0 : 255;
        raw[i] = r;
      } else if (colorType === 2) {
        a = opts.trnsRgb && r === opts.trnsRgb[0] && g === opts.trnsRgb[1] && b === opts.trnsRgb[2] ? 0 : 255;
        raw[i * 3] = r;
        raw[i * 3 + 1] = g;
        raw[i * 3 + 2] = b;
      } else if (colorType === 3 && opts.palette && opts.paletteTrns) {
        const idx = i % Math.max(1, Math.floor(opts.palette.length / 3));
        raw[i] = idx;
        r = opts.palette[idx * 3] ?? 0;
        g = opts.palette[idx * 3 + 1] ?? 0;
        b = opts.palette[idx * 3 + 2] ?? 0;
        a = idx < opts.paletteTrns.length ? (opts.paletteTrns[idx] ?? 255) : 255;
      } else if (colorType === 4) {
        g = r;
        b = r;
        raw[i * 2] = r;
        raw[i * 2 + 1] = a;
      } else {
        raw[i * 4] = r;
        raw[i * 4 + 1] = g;
        raw[i * 4 + 2] = b;
        raw[i * 4 + 3] = a;
      }
      if (a === 255) {
        expectedRgb[i * 3] = r;
        expectedRgb[i * 3 + 1] = g;
        expectedRgb[i * 3 + 2] = b;
      } else if (a === 0) {
        expectedRgb[i * 3] = 255;
        expectedRgb[i * 3 + 1] = 255;
        expectedRgb[i * 3 + 2] = 255;
      } else {
        const alpha = a / 255;
        const inv = 1 - alpha;
        expectedRgb[i * 3] = Math.round(r * alpha + 255 * inv);
        expectedRgb[i * 3 + 1] = Math.round(g * alpha + 255 * inv);
        expectedRgb[i * 3 + 2] = Math.round(b * alpha + 255 * inv);
      }
    }

    const filtered = Buffer.alloc(height * (rowBytes + 1));
    for (let y = 0; y < height; y += 1) {
      const f = filters[y % filters.length] ?? 0;
      const dstOff = y * (rowBytes + 1);
      filtered[dstOff] = f;
      const srcOff = y * rowBytes;
      for (let x = 0; x < rowBytes; x += 1) {
        const cur = raw[srcOff + x] ?? 0;
        const a = x >= channels ? (raw[srcOff + x - channels] ?? 0) : 0;
        const b = y > 0 ? (raw[srcOff - rowBytes + x] ?? 0) : 0;
        const c = y > 0 && x >= channels ? (raw[srcOff - rowBytes + x - channels] ?? 0) : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        filtered[dstOff + 1 + x] = (cur - pred) & 0xff;
      }
    }

    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    const chunks: Buffer[] = [sig, encodeTestPngChunk('IHDR', ihdr)];
    if (colorType === 3 && opts.palette) {
      chunks.push(encodeTestPngChunk('PLTE', Buffer.from(opts.palette)));
      if (opts.paletteTrns) chunks.push(encodeTestPngChunk('tRNS', Buffer.from(opts.paletteTrns)));
    } else if (colorType === 0 && opts.trnsGray !== undefined) {
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(opts.trnsGray, 0);
      chunks.push(encodeTestPngChunk('tRNS', trns));
    } else if (colorType === 2 && opts.trnsRgb) {
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE(opts.trnsRgb[0], 0);
      trns.writeUInt16BE(opts.trnsRgb[1], 2);
      trns.writeUInt16BE(opts.trnsRgb[2], 4);
      chunks.push(encodeTestPngChunk('tRNS', trns));
    }
    const deflated = deflateSync(filtered);
    if (opts.splitIdat && deflated.length > 2) {
      const mid = Math.floor(deflated.length / 2);
      chunks.push(encodeTestPngChunk('IDAT', deflated.subarray(0, mid)));
      chunks.push(encodeTestPngChunk('IDAT', deflated.subarray(mid)));
    } else {
      chunks.push(encodeTestPngChunk('IDAT', deflated));
    }
    chunks.push(encodeTestPngChunk('IEND', Buffer.alloc(0)));
    return { png: Buffer.concat(chunks), expectedRgb };
  }

  propTest(
    'PNG decoder round-trips color types 0/2/3/4/6, filters 0..4, multi-IDAT and tRNS alpha compositing',
    property(
      gen.int({ min: 1, max: 16 }),
      gen.int({ min: 1, max: 16 }),
      gen.constantFrom<0 | 2 | 3 | 4 | 6>(0, 2, 3, 4, 6),
      gen.array(gen.int({ min: 0, max: 4 }), { minLength: 1, maxLength: 16 }),
      gen.bool(),
      gen.bytes({ minLength: 1024, maxLength: 1024 }),
      (width, height, colorType, filters, splitIdat, seedBytes, cx) => {
        cx.collect(`ct-${colorType}`);
        const palette = new Uint8Array([0, 0, 0, 255, 0, 0, 0, 200, 50, 30, 60, 220]);
        const paletteTrns = new Uint8Array([0, 128, 255]);
        const trnsGray = colorType === 0 ? (seedBytes[0] ?? 0) : undefined;
        const trnsRgb: [number, number, number] | undefined = colorType === 2
          ? [seedBytes[0] ?? 0, seedBytes[1] ?? 0, seedBytes[2] ?? 0]
          : undefined;
        const { png, expectedRgb } = encodeTestPng({
          width,
          height,
          colorType,
          pixelsRgba: seedBytes,
          filters,
          splitIdat,
          trnsGray,
          trnsRgb,
          palette,
          paletteTrns,
        });
        const decoded = decodeAndFlattenToRgb(png);
        assert.equal(decoded.width, width);
        assert.equal(decoded.height, height);
        assert.deepEqual(decoded.data, expectedRgb);
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'PNG decoder handles shop-demo renderCaptchaPng across CAPTCHA_CHARSET with 168x56 dimensions',
    property(
      gen.array(gen.int({ min: 0, max: CAPTCHA_CHARSET.length - 1 }), { minLength: 4, maxLength: 4 }),
      (idxs) => {
        const code = idxs.map((i) => CAPTCHA_CHARSET[i] ?? '2').join('');
        const png = renderCaptchaPng(code);
        const decoded = decodeAndFlattenToRgb(png);
        assert.equal(decoded.width, 168);
        assert.equal(decoded.height, 56);
        assert.equal(decoded.data.length, 168 * 56 * 3);
      },
    ).withOptions({ maxRuns: 20 }),
  );

  propTest(
    'PNG decoder fail-closes on oversized dims, truncated IDAT, bad filter (>4), truncated IHDR, and OOB PLTE',
    property(
      gen.constantFrom<'oversized' | 'trunc_idat' | 'bad_filter' | 'trunc_ihdr' | 'oob_plte'>(
        'oversized',
        'trunc_idat',
        'bad_filter',
        'trunc_ihdr',
        'oob_plte',
      ),
      gen.int({ min: 5, max: 255 }),
      (kind, badFilter) => {
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        let png: Buffer;
        if (kind === 'oversized') {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(65535, 0);
          ihdr.writeUInt32BE(65535, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          png = Buffer.concat([sig, encodeTestPngChunk('IHDR', ihdr), encodeTestPngChunk('IDAT', deflateSync(Buffer.alloc(4))), encodeTestPngChunk('IEND', Buffer.alloc(0))]);
        } else if (kind === 'trunc_ihdr') {
          png = Buffer.concat([sig, encodeTestPngChunk('IHDR', Buffer.alloc(8)), encodeTestPngChunk('IEND', Buffer.alloc(0))]);
        } else if (kind === 'trunc_idat') {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(4, 0);
          ihdr.writeUInt32BE(4, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          png = Buffer.concat([sig, encodeTestPngChunk('IHDR', ihdr), encodeTestPngChunk('IDAT', deflateSync(Buffer.alloc(5))), encodeTestPngChunk('IEND', Buffer.alloc(0))]);
        } else if (kind === 'bad_filter') {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(2, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          const raw = Buffer.alloc(1 + 8);
          raw[0] = badFilter;
          png = Buffer.concat([sig, encodeTestPngChunk('IHDR', ihdr), encodeTestPngChunk('IDAT', deflateSync(raw)), encodeTestPngChunk('IEND', Buffer.alloc(0))]);
        } else {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(1, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = 3;
          const raw = Buffer.from([0, 5]); // index 5 out of 1-color PLTE
          png = Buffer.concat([sig, encodeTestPngChunk('IHDR', ihdr), encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3])), encodeTestPngChunk('IDAT', deflateSync(raw)), encodeTestPngChunk('IEND', Buffer.alloc(0))]);
        }
        assert.throws(
          () => decodeAndFlattenToRgb(png),
          (err: unknown) => err instanceof Error && !(err instanceof RangeError),
          `expected controlled Error (not RangeError) for ${kind}`,
        );
      },
    ).withOptions({ maxRuns: 50 }),
  );

  propTest(
    'PNG decoder rejects non-ASCII chunk types, bad CRC-32, PLTE/tRNS ordering or bounds violations, and missing/truncated IEND',
    property(
      gen.constantFrom<
        | 'non_ascii_type'
        | 'bad_crc'
        | 'plte_after_idat'
        | 'plte_bad_len'
        | 'plte_on_gray'
        | 'trns_after_idat'
        | 'trns_before_plte'
        | 'trns_on_rgba'
        | 'missing_iend'
        | 'truncated_iend'
      >(
        'non_ascii_type',
        'bad_crc',
        'plte_after_idat',
        'plte_bad_len',
        'plte_on_gray',
        'trns_after_idat',
        'trns_before_plte',
        'trns_on_rgba',
        'missing_iend',
        'truncated_iend',
      ),
      gen.int({ min: 1, max: 0xfe }),
      (kind, xorByte) => {
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const makeIhdr = (colorType: number): Buffer => {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(1, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = colorType;
          return ihdr;
        };
        const rawRgba = deflateSync(Buffer.from([0, 10, 20, 30, 255]));
        const rawGray = deflateSync(Buffer.from([0, 10]));
        const rawIdx = deflateSync(Buffer.from([0, 0]));
        let png: Buffer;
        if (kind === 'non_ascii_type') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk(Buffer.from([0x49 | 0x80, 0x48, 0x44, 0x52]), makeIhdr(6)),
            encodeTestPngChunk('IDAT', rawRgba),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'bad_crc') {
          const ihdr = makeIhdr(6);
          const goodCrc = crc32(Buffer.concat([Buffer.from('IHDR', 'ascii'), ihdr])) >>> 0;
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', ihdr, goodCrc ^ xorByte),
            encodeTestPngChunk('IDAT', rawRgba),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'plte_after_idat') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(3)),
            encodeTestPngChunk('IDAT', rawIdx),
            encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3])),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'plte_bad_len') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(3)),
            encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3, 4])),
            encodeTestPngChunk('IDAT', rawIdx),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'plte_on_gray') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(0)),
            encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3])),
            encodeTestPngChunk('IDAT', rawGray),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'trns_after_idat') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(3)),
            encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3])),
            encodeTestPngChunk('IDAT', rawIdx),
            encodeTestPngChunk('tRNS', Buffer.from([128])),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'trns_before_plte') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(3)),
            encodeTestPngChunk('tRNS', Buffer.from([128])),
            encodeTestPngChunk('PLTE', Buffer.from([1, 2, 3])),
            encodeTestPngChunk('IDAT', rawIdx),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'trns_on_rgba') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(6)),
            encodeTestPngChunk('tRNS', Buffer.from([128])),
            encodeTestPngChunk('IDAT', rawRgba),
            encodeTestPngChunk('IEND', Buffer.alloc(0)),
          ]);
        } else if (kind === 'missing_iend') {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(6)),
            encodeTestPngChunk('IDAT', rawRgba),
          ]);
        } else {
          png = Buffer.concat([
            sig,
            encodeTestPngChunk('IHDR', makeIhdr(6)),
            encodeTestPngChunk('IDAT', rawRgba),
            encodeTestPngChunk('IEND', Buffer.from([0x01])),
          ]);
        }
        assert.throws(
          () => decodeAndFlattenToRgb(png),
          (err: unknown) => err instanceof Error && !(err instanceof RangeError),
          `expected PNG decoder rejection for ${kind}`,
        );
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'JPEG decoder rejects SOF headers with oversized width, height, or pixel count',
    property(
      gen.constantFrom(0xc0, 0xc2),
      gen.int({ min: 4097, max: 10000 }),
      gen.int({ min: 1, max: 16 }),
      gen.bool(),
      (sofMarker, oversizedDim, smallDim, swapAxes) => {
        const height = swapAxes ? smallDim : oversizedDim;
        const width = swapAxes ? oversizedDim : smallDim;
        const jpegBuf = Buffer.from([
          0xff, 0xd8,
          0xff, sofMarker,
          0x00, 0x0b,
          0x08,
          (height >> 8) & 0xff, height & 0xff,
          (width >> 8) & 0xff, width & 0xff,
          0x01, 0x01, 0x11, 0x00,
          0xff, 0xd9,
        ]);
        assert.throws(
          () => decodeAndFlattenToRgb(jpegBuf),
          (err: unknown) => err instanceof Error && !(err instanceof RangeError),
          `expected JPEG SOF rejection for ${width}x${height} marker=0x${sofMarker.toString(16)}`,
        );
      },
    ).withOptions({ maxRuns: 20 }),
  );

  propTest(
    'ZIP rejects trailing backslash file payloads, "." path, and mismatched STORED compressedSize',
    property(
      safeSegment,
      gen.bytes({ minLength: 1, maxLength: 32 }),
      (seg, payload) => {
        assert.throws(
          () => packZip([{ name: `${seg}\\`, data: payload }]),
          BadZipError,
        );
        assert.throws(() => normalizeZipPath('.'), BadZipError);
        assert.throws(() => normalizeZipPath('./'), BadZipError);

        const storedZip = Buffer.from(packZip([{ name: `${seg}.txt`, data: payload, method: METHOD_STORED }], { deterministic: true }));
        // Corrupt the Central Directory compressedSize (offset 20 from CD header) so it disagrees with fileSize.
        const cdIdx = storedZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        assert.ok(cdIdx >= 0, 'expected central directory header');
        storedZip.writeUInt32LE(payload.length + 1, cdIdx + 20);
        const reader = new ZipReader(storedZip);
        assert.throws(
          () => reader.readEntry(`${seg}.txt`),
          BadZipError,
        );
      },
    ).withOptions({ maxRuns: 30 }),
  );

  propTest(
    'XLSX round-trips literal _xHHHH_ sequences, preserves "=..." literalString, and handles invalid XML code points',
    property(
      safeSegment,
      gen.constantFrom('0041', '000A', '005F', 'ABCD'),
      gen.int({ min: 1, max: 999 }),
      (prefix, hex4, num) => {
        const escapedLiteral = `${prefix}_x${hex4}_tail`;
        const formulaLikeLiteral = `=SUM(A${num}:B${num})`;
        const wb = new Workbook();
        const ws = wb.active;
        assert.ok(ws);
        ws.title = '转义往返';
        ws.cell(1, 1, escapedLiteral);
        const litCell = ws.cell(2, 1, formulaLikeLiteral);
        litCell.data_type = 's';
        litCell.literalString = true;

        const dir = mkdtempSync(join(tmpdir(), 'autoskill-xlsx-esc-'));
        try {
          const p1 = join(dir, 'pass1.xlsx');
          const p2 = join(dir, 'pass2.xlsx');
          wb.save(p1, { deterministic: true });
          const l1 = loadWorkbook(p1);
          const s1 = l1.getSheet('转义往返');
          assert.equal(s1.cell(1, 1).value, escapedLiteral);
          assert.equal(s1.cell(2, 1).value, formulaLikeLiteral);
          assert.equal(s1.cell(2, 1).literalString, true);
          l1.save(p2, { deterministic: true });
          const l2 = loadWorkbook(p2);
          const s2 = l2.getSheet('转义往返');
          assert.equal(s2.cell(1, 1).value, escapedLiteral);
          assert.equal(s2.cell(2, 1).value, formulaLikeLiteral);
          assert.equal(s2.cell(2, 1).literalString, true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        const decoded = decodeXmlEntities('ok&#x110000;&#xD800;&#xDFFF;&#99999999;end');
        assert.equal(decoded, 'okend');
      },
    ).withOptions({ maxRuns: 25 }),
  );

  propTest(
    'stableJson distinguishes Date, Set, Map, RegExp, and Uint8Array without collapsing to {}',
    property(
      gen.int({ min: 0, max: 1_800_000_000_000 }),
      safeSegment,
      (ts, token) => {
        const d = new Date(ts);
        const s = new Set([token]);
        const m = new Map([[token, ts]]);
        const r = new RegExp(token, 'i');
        const u = new Uint8Array([ts & 0xff, (ts >> 8) & 0xff]);
        const serialized = [d, s, m, r, u].map((v) => stableJson(v));
        for (const text of serialized) {
          assert.notEqual(text, '{}');
        }
        assert.equal(new Set(serialized).size, serialized.length);
        assert.notEqual(stableJson(new Set([token])), stableJson(new Set([`${token}!`])));
        assert.notEqual(stableJson(new Map([[token, ts]])), stableJson(new Map([[token, ts + 1]])));
      },
    ).withOptions({ maxRuns: 40 }),
  );

  propTest(
    'paging.position rejects explicit empty string cursor with PageError',
    property(safeSegment, (scope) => {
      const rev = paging.revision([scope]);
      assert.equal(paging.position(null, rev, { scope }), 0);
      assert.equal(paging.position(undefined, rev, { scope }), 0);
      assert.throws(() => paging.position('', rev, { scope }), paging.PageError);
    }).withOptions({ maxRuns: 20 }),
  );
});
