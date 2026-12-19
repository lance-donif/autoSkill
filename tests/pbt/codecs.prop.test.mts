import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as dataRefs from '../../skills/autoskill/app/autoskill/data-refs.mts';
import * as paging from '../../skills/autoskill/app/autoskill/paging.mts';
import {
  columnIndexFromString,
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
} from '../../skills/autoskill/app/autoskill/zip.mts';

const safeSegment = gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 8 });
const safeRelPath = gen.array(safeSegment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));

describe('Layer 2 PBT — ZIP, XLSX, cursor paging, and portable path-ref invariants', () => {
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
          for (const item of step.selected) collected.push(item);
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
});
