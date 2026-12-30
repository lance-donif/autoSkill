import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { inflateRawSync, crc32 } from 'node:zlib';
import { start } from './support/server.mjs';

const execFileAsync = promisify(execFile);
const REPORT_SCRIPT = resolve('skills/autoskill/scripts/export-report.mjs');

function unzipEntries(bytes) {
  const files = new Map();
  let i = 0;
  while (bytes.readUInt32LE(i) === 0x04034b50) {
    const start = i + 30 + bytes.readUInt16LE(i + 26);
    const end = start + bytes.readUInt32LE(i + 18);
    const raw = inflateRawSync(bytes.subarray(start, end));
    assert.equal(crc32(raw), bytes.readUInt32LE(i + 14));
    files.set(bytes.toString('utf8', i + 30, start), raw.toString('utf8'));
    i = end;
  }
  assert.equal(bytes.readUInt32LE(i), 0x02014b50);
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
  return files;
}

async function hasBloodBin() {
  const bin = process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood';
  try {
    await execFileAsync(bin, ['--help'], { timeout: 2000 });
    return true;
  } catch (err) {
    return err.code !== 'ENOENT';
  }
}

test('workbook download matches CLI and contains a single 14-column sheet', async (t) => {
  if (!(await hasBloodBin())) {
    t.skip('autoskill-blood binary not available in PATH');
    return;
  }
  const { api, dir } = await start(t);
  await api('projects', { id: 'p', name: '报表测试', base_url: 'http://localhost' });
  await api('cases', { project_id: 'p', id: 'c', title: '未执行用例', kind: 'api', api: { path: '/hello', expect_contains: ['hello'] } });
  await api('projects/unknown/report/xlsx', {}, 404);
  const { xlsx } = await api('projects/p/report/xlsx', {});
  const bytes = Buffer.from(xlsx, 'base64');
  await execFileAsync(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'),
    ['report', 'p', dir], { env: { ...process.env, AUTOSKILL_DATA_DIR: dir } });
  assert.deepEqual(await readFile(join(dir, '测试用例.xlsx')), bytes);
  const files = unzipEntries(bytes);
  assert.equal(files.get('xl/workbook.xml').match(/<sheet /g).length, 1);
  const sheet = files.get('xl/worksheets/sheet1.xml');
  assert.equal(sheet.match(/<c /g).length, 28);
  assert.match(sheet, /未执行用例/);
  assert.match(sheet, /关联缺陷/);
});

test('export-report --view-json renders without SQLite, rejects empty recording_id, counts blocked separately, and never guesses test_type', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-report-view-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const viewPath = join(dir, 'view.json');
  const outDir = join(dir, 'out');
  const view = {
    project: { id: 'p-view', name: '视图报表项目', base_url: 'http://example.test' },
    cases: [
      { id: 'c-0-empty-over', project_id: 'p-view', title: '包含0和空和超时的标题', kind: 'ui' },
      { id: 'c-explicit', project_id: 'p-view', title: '显式类型用例', kind: 'ui', test_type: '冒烟回归' },
      { id: 'c-blocked', project_id: 'p-view', title: '受阻用例', kind: 'ui' },
      { id: 'c-empty-rec', project_id: 'p-view', title: '空录制ID回放', kind: 'ui' },
    ],
    recordings: [
      { id: 'rec-pass', project_id: 'p-view', case_id: 'c-0-empty-over', status: 'finalized', steps: [{ action: 'goto', value: 'http://example.test/' }] },
      { id: 'rec-exp', project_id: 'p-view', case_id: 'c-explicit', status: 'finalized', steps: [{ action: 'click', target: '#ok' }] },
      { id: 'rec-blk', project_id: 'p-view', case_id: 'c-blocked', status: 'finalized', steps: [{ action: 'click', target: '#go' }] },
      { id: 'rec-empty', project_id: 'p-view', case_id: 'c-empty-rec', status: 'finalized', steps: [{ action: 'click', target: '#go' }] },
    ],
    runs: [
      { id: 'r-pass', project_id: 'p-view', case_id: 'c-0-empty-over', recording_id: 'rec-pass', status: 'passed', reason: '' },
      { id: 'r-exp', project_id: 'p-view', case_id: 'c-explicit', recording_id: 'rec-exp', status: 'failed', reason: 'assert_text_failed' },
      { id: 'r-blk', project_id: 'p-view', case_id: 'c-blocked', recording_id: 'rec-blk', status: 'blocked', reason: 'missing_secret' },
      { id: 'r-empty', project_id: 'p-view', case_id: 'c-empty-rec', recording_id: '', status: 'passed', reason: '' },
    ],
    inventory: [],
    knowledge: [],
  };
  await writeFile(viewPath, JSON.stringify(view), 'utf8');

  const { stdout } = await execFileAsync(process.execPath, [REPORT_SCRIPT, '--view-json', viewPath, '--out-dir', outDir]);
  const summary = JSON.parse(stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.project_id, 'p-view');
  assert.equal(summary.cases, 4);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.blocked, 1);
  assert.equal(summary.unrun, 1);
  assert.deepEqual(summary.reported_runs, ['r-pass', 'r-exp']);

  const summaryMd = await readFile(join(outDir, '测试简报.md'), 'utf8');
  assert.match(summaryMd, /阻塞 \*\*1\*\*/);
  assert.match(summaryMd, /未执行 \*\*1\*\*/);
  assert.match(summaryMd, /\| unspecified \|/);
  assert.match(summaryMd, /\| 冒烟回归 \|/);
  assert.doesNotMatch(summaryMd, /边界值/);

  const xlsxBytes = await readFile(join(outDir, '测试用例.xlsx'));
  const files = unzipEntries(xlsxBytes);
  const sheet = files.get('xl/worksheets/sheet1.xml');
  assert.match(sheet, /unspecified/);
  assert.match(sheet, /冒烟回归/);
  assert.match(sheet, /阻塞/);
  assert.match(sheet, /未执行/);
  assert.doesNotMatch(sheet, /边界值/);

  // Also verify --stdout-xlsx works with --view-json
  const { stdout: b64 } = await execFileAsync(process.execPath, [REPORT_SCRIPT, '--view-json', viewPath, '--stdout-xlsx']);
  assert.deepEqual(Buffer.from(b64, 'base64'), xlsxBytes);
});

test('export-report --view-json passes through precomputed verdict, evidence_status, test_type, and summary without recomputation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-report-precomputed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const viewPath = join(dir, 'precomputed-view.json');
  const outDir = join(dir, 'out');
  const view = {
    project: { id: 'p-pre', name: '预计算视图项目', base_url: 'http://example.test' },
    summary: {
      cases: 3,
      passed: 1,
      failed: 0,
      blocked: 1,
      unverified: 1,
      unrun: 0,
      total_ui_steps: 12,
      bugs: 0,
      locator_issues: 0,
      reported_runs: ['run-pre-1'],
    },
    cases: [
      { id: 'c1', project_id: 'p-pre', title: '预判通过', kind: 'ui', test_type: '核心回归', verdict: 'passed', evidence_status: 'verified' },
      { id: 'c2', project_id: 'p-pre', title: '预判阻塞', kind: 'ui', test_type: '权限校验', verdict: 'blocked', evidence_status: 'missing_secret' },
      { id: 'c3', project_id: 'p-pre', title: '预判过期证据', kind: 'ui', verdict: 'stale_evidence', evidence_status: 'stale_evidence' },
    ],
    // Deliberately conflicting raw runs to prove --view-json trusts precomputed verdict/summary directly
    recordings: [],
    runs: [
      { id: 'stale-run', project_id: 'p-pre', case_id: 'c1', recording_id: '', status: 'failed', reason: 'should_be_ignored' },
    ],
  };
  await writeFile(viewPath, JSON.stringify(view), 'utf8');

  const { stdout } = await execFileAsync(process.execPath, [REPORT_SCRIPT, '--view-json', viewPath, '--out-dir', outDir]);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.cases, 3);
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.blocked, 1);
  assert.equal(result.unverified, 1);
  assert.equal(result.unrun, 0);
  assert.equal(result.total_ui_steps, 12);
  assert.deepEqual(result.reported_runs, ['run-pre-1']);

  const summaryMd = await readFile(join(outDir, '测试简报.md'), 'utf8');
  assert.match(summaryMd, /通过 \*\*1\*\*/);
  assert.match(summaryMd, /阻塞 \*\*1\*\*/);
  assert.match(summaryMd, /待核实 \*\*1\*\*/);
  assert.match(summaryMd, /\| 核心回归 \|/);
  assert.match(summaryMd, /\| 权限校验 \|/);
  assert.match(summaryMd, /\| unspecified \|/);
  assert.match(summaryMd, /证据过期/);

  const xlsxBytes = await readFile(join(outDir, '测试用例.xlsx'));
  const files = unzipEntries(xlsxBytes);
  const sheet = files.get('xl/worksheets/sheet1.xml');
  assert.match(sheet, /证据状态：verified/);
  assert.match(sheet, /证据状态：missing_secret/);
  assert.match(sheet, /证据状态：stale_evidence/);
});

test('CLI report applies meta.json when both out_dir and meta.json are supplied', async (t) => {
  if (!(await hasBloodBin())) {
    t.skip('autoskill-blood binary not available in PATH');
    return;
  }
  const { api, dir } = await start(t);
  await api('projects', { id: 'p-meta', name: 'Meta测试', base_url: 'http://localhost' });
  await api('cases', { project_id: 'p-meta', id: 'c-meta', title: '元数据用例', kind: 'api', api: { path: '/hello', expect_contains: ['hello'] } });
  const outDir = join(dir, 'meta-out');
  const metaPath = join(dir, 'meta.json');
  await writeFile(metaPath, JSON.stringify({
    cases: [{ id: 'c-meta', display_id: 'TC-META-99', module: 'MetaModule', feature: 'MetaFeature' }],
  }), 'utf8');
  await execFileAsync(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'),
    ['report', 'p-meta', outDir, metaPath], { env: { ...process.env, AUTOSKILL_DATA_DIR: dir } });
  const summaryMd = await readFile(join(outDir, '测试简报.md'), 'utf8');
  assert.match(summaryMd, /TC-META-99/);
  assert.match(summaryMd, /MetaModule/);
  const files = unzipEntries(await readFile(join(outDir, '测试用例.xlsx')));
  const sheet = files.get('xl/worksheets/sheet1.xml');
  assert.match(sheet, /TC-META-99/);
  assert.match(sheet, /MetaModule/);
  assert.match(sheet, /MetaFeature/);
});
