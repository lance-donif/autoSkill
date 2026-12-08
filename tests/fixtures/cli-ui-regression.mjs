import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as browserConfig from '../../skills/autoskill/app/autoskill/browser-config.mjs';
import { fixture } from './cli-regression-project.mjs';

const exec = promisify(execFile);
export async function uiProject(t, page) {
  const chrome = process.env.AUTOSKILL_CHROMIUM || browserConfig.chrome() || browserConfig.systemChrome();
  if (!chrome) { t.skip('Chromium required for live UI replay.'); return null; }
  const ctx = await fixture(t, (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(page(new URL(req.url, 'http://localhost')));
  });
  const click = { action: 'click', target: 'css=#go', timeout_seconds: 2 };
  const run = (path, assertions, actions = [click]) => ctx.cli(['case', 'submit', 'qa', '--headless', '--file', '-', '--wait', '30'], {
    kind: 'ui', title: '页面核对', no_login: true, start_url: path, steps: ['操作模拟页面并核对业务结果'],
    expected: '满足模拟业务要求', source: '模拟页面规范', actions, assertions,
  });
  async function pass(path, assertions, actions) {
    const r = await run(path, assertions, actions);
    assert.equal(r.code, 0, JSON.stringify(r.body));
    assert.equal(r.body.runs[0].status, 'Pass');
    assert.equal(r.body.published_ids.length, 1);
    return r.body.published_ids[0];
  }
  async function runExport(id) {
    const folder = join(ctx.root, 'exports');
    const r = await ctx.cli(['export', 'scripts', 'qa', '--out', folder]);
    assert.equal(r.code, 0, JSON.stringify(r.body));
    const modules = join(ctx.root, 'node_modules');
    if (!existsSync(modules)) symlinkSync(fileURLToPath(new URL('../../node_modules/', import.meta.url)), modules, 'junction');
    const script = join(folder, id.toLowerCase() + '_playwright.mjs');
    return exec(process.execPath, [script], { cwd: ctx.root, timeout: 25000, env: {
      ...process.env, HOME: ctx.root, USERPROFILE: ctx.root, CHROME_BINARY: chrome, HEADED: '0', TIMEOUT: '2', NO_PROXY: '127.0.0.1,localhost',
    } });
  }
  return { ...ctx, click, run, pass, runExport };
}
