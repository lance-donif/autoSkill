import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';

const FRONTEND_JS_DIR = resolve('frontend/js');

async function collectJsFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectJsFiles(full)));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('frontend/js contains no dead /postman or /error-pack links and exports xlsx via POST /report/xlsx', async () => {
  const files = await collectJsFiles(FRONTEND_JS_DIR);
  assert.ok(files.length > 0, 'expected JS files under frontend/js');

  for (const file of files) {
    const src = await readFile(file, 'utf8');
    assert.doesNotMatch(src, /\/postman\b/, `unexpected /postman reference in ${file}`);
    if (file.endsWith('pages/runs.js')) {
      assert.match(src, /function\s+hasErrorPack\(\)\s*\{\s*return\s+false;\s*\}/, 'expected hasErrorPack() to unconditionally return false');
    } else {
      assert.doesNotMatch(src, /\/error-pack\b/, `unexpected /error-pack reference in ${file}`);
    }
  }

  const reportControls = await readFile(join(FRONTEND_JS_DIR, 'pages/report-controls.js'), 'utf8');
  assert.match(reportControls, /\/report\/xlsx/);
  assert.match(reportControls, /method:\s*'POST'/);
  assert.doesNotMatch(reportControls, /href:\s*`\/api\/projects\/\$\{[^}]+\}\/report`/);

  const casesPage = await readFile(join(FRONTEND_JS_DIR, 'pages/cases.js'), 'utf8');
  assert.doesNotMatch(casesPage, /href:\s*`\/api\/projects\/\$\{[^}]+\}\/report`/);
  assert.match(casesPage, /downloadCases\(/);
  assert.match(casesPage, /has_step_evidence\s*===\s*false/);
});

test('frontend pages display 不适用 for zero denominators, consume matrix.items, and prefer error.hint on 409/501', async () => {
  const coverage = await readFile(join(FRONTEND_JS_DIR, 'pages/coverage.js'), 'utf8');
  assert.match(coverage, /matrix\?\.items/);
  assert.match(coverage, /metric\.total\s*===\s*0/);
  assert.match(coverage, /不适用/);
  assert.match(coverage, /设计/);
  assert.match(coverage, /执行/);
  assert.match(coverage, /通过/);
  assert.match(coverage, /阻塞/);
  assert.match(coverage, /待核实/);

  const casesPage = await readFile(join(FRONTEND_JS_DIR, 'pages/cases.js'), 'utf8');
  assert.match(casesPage, /m\.denominator\s*===\s*0\s*\?\s*'不适用'/);
  assert.match(casesPage, /设计/);
  assert.match(casesPage, /执行/);
  assert.match(casesPage, /通过/);
  assert.match(casesPage, /阻塞/);
  assert.match(casesPage, /待核实/);

  const knowledge = await readFile(join(FRONTEND_JS_DIR, 'pages/knowledge-panel.js'), 'utf8');
  assert.match(knowledge, /result\?\.items/);
  assert.match(knowledge, /content_revision/);
  assert.match(knowledge, /error\.hint\s*\|\|\s*error\.message/);
});

test('runtime api() attaches conflict/notImplemented flags and hint on 409/501 without mutating error.message', async (t) => {
  const hadWindow = Object.hasOwn(globalThis, 'window');
  const prevWindow = globalThis.window;
  if (!hadWindow) globalThis.window = new EventTarget();
  t.after(() => {
    if (!hadWindow) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const { api, ApiError } = await import('../frontend/js/core.js');

  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('conflict')) {
      return new Response(
        JSON.stringify({ detail: 'revision mismatch', content_revision: 'rev-2' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('unimplemented')) {
      return new Response(
        JSON.stringify({ detail: 'not enabled' }),
        { status: 501, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  await assert.rejects(api('/test-conflict'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 409);
    assert.equal(err.conflict, true);
    assert.equal(err.content_revision, 'rev-2');
    assert.equal(err.message, 'revision mismatch');
    assert.match(err.hint, /409/);
    assert.match(err.hint, /content_revision/);
    return true;
  });

  await assert.rejects(api('/test-unimplemented'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 501);
    assert.equal(err.notImplemented, true);
    assert.equal(err.message, 'not enabled');
    assert.match(err.hint, /501/);
    return true;
  });
});
