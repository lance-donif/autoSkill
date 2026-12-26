import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import { closeWarmBrowserPool, PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import { PLACEHOLDER_QUALITY_RE } from '../../skills/autoskill/app/autoskill/task-workbook-data.mts';
import { startHttpServer } from '../support/http-harness.mts';

const HAS_CHROME = Boolean(chrome());

const TEST_PAGE_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body { margin: 0; font-family: sans-serif; }
    .row { position: relative; height: 50px; width: 320px; border: 1px solid #ccc; }
    .todomvc-toggle {
      position: absolute; left: 0; top: 5px;
      width: 40px; height: 40px; margin: 0;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
      z-index: 2;
    }
    .todomvc-label {
      display: block; padding-left: 50px; line-height: 50px;
    }
    .toggle-all-input {
      position: absolute; left: 0; top: 60px;
      width: 40px; height: 60px; margin: 0;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
      z-index: 2;
    }
    .toggle-all-visible-label {
      position: absolute; left: 45px; top: 60px;
      width: 80px; height: 60px; line-height: 60px; background: #eee;
    }
    .sr-only-label {
      position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .toggle-all-sr-input {
      position: absolute; left: 0; top: 130px;
      width: 40px; height: 60px; margin: 0;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
    }
    .covered-wrap { position: relative; top: 210px; width: 120px; height: 50px; }
    .covered-toggle {
      position: absolute; left: 0; top: 0; width: 40px; height: 40px; margin: 0;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
    }
    .modal-blocker {
      position: fixed; left: 0; top: 210px; width: 120px; height: 50px;
      background: rgba(0, 0, 0, 0.5); z-index: 99;
    }
    .invisible-btn {
      position: absolute; left: 0; top: 280px; width: 120px; height: 40px;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
    }
    .no-pointer-toggle {
      position: absolute; left: 0; top: 340px; width: 40px; height: 40px;
      opacity: 0; display: block; visibility: visible; pointer-events: none;
    }
    .zero-box-toggle {
      position: absolute; left: 60px; top: 340px; width: 0; height: 0; padding: 0; border: 0;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
    }
    .disabled-toggle {
      position: absolute; left: 120px; top: 340px; width: 40px; height: 40px;
      opacity: 0; display: block; visibility: visible; pointer-events: auto;
    }
  </style>
</head>
<body>
  <div class="row">
    <input class="todomvc-toggle" data-testid="todo-item-toggle" type="checkbox" />
    <label class="todomvc-label">Buy milk</label>
  </div>

  <input id="toggle-all-vis" class="toggle-all-input" data-testid="toggle-all-vis" type="checkbox" />
  <label for="toggle-all-vis" class="toggle-all-visible-label">All</label>

  <input id="toggle-all-sr" class="toggle-all-sr-input" data-testid="toggle-all-sr" type="checkbox" />
  <label for="toggle-all-sr" class="sr-only-label">Toggle all items</label>

  <div class="covered-wrap">
    <input class="covered-toggle" data-testid="covered-toggle" type="checkbox" />
    <div class="modal-blocker" role="dialog" aria-label="遮罩弹窗">阻挡层</div>
  </div>

  <button class="invisible-btn" data-testid="invisible-btn" type="button">Hidden Button</button>
  <input class="no-pointer-toggle" data-testid="no-pointer-toggle" type="checkbox" />
  <input class="zero-box-toggle" data-testid="zero-box-toggle" type="checkbox" />
  <input class="disabled-toggle" data-testid="disabled-toggle" type="checkbox" disabled />
</body>
</html>`;

async function assertStepErrorCategory(promise: Promise<unknown>, expectedCategory: string): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected StepError with category=${expectedCategory}, but action succeeded`);
  assert.equal((caught as { category?: unknown }).category, expectedCategory, String(caught));
}

void describe('Custom opacity:0 toggle actionability', () => {
  void it('allows TodoMVC-style and label[for] opacity:0 checkboxes while rejecting covered, disabled, non-toggle, pointer-events:none, and 0x0 targets', { skip: !HAS_CHROME }, async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(TEST_PAGE_HTML);
    });

    const driver = new PlaywrightDriver(
      { allowed_origins: [server.url], timeout_seconds: 5, page_load_seconds: 15, base_url: server.url },
      true,
    );

    try {
      await driver.reset(null, { targetUrl: server.url });
      await driver.goto(server.url);

      // 1. TodoMVC sibling-label opacity:0 checkbox (no id, no label[for])
      const itemToggle = { by: 'testid', value: 'todo-item-toggle' };
      await driver.act(itemToggle, 'check', null);
      assert.equal(await driver.read(itemToggle, 'checked'), true);
      await driver.act(itemToggle, 'uncheck', null);
      assert.equal(await driver.read(itemToggle, 'checked'), false);

      // 2. toggle-all with visible label[for]
      const toggleAllVis = { by: 'testid', value: 'toggle-all-vis' };
      await driver.act(toggleAllVis, 'check', null);
      assert.equal(await driver.read(toggleAllVis, 'checked'), true);

      // 3. toggle-all with sr-only (1x1 clipped) label[for]
      const toggleAllSr = { by: 'testid', value: 'toggle-all-sr' };
      await driver.act(toggleAllSr, 'check', null);
      assert.equal(await driver.read(toggleAllSr, 'checked'), true);

      // 4. opacity:0 checkbox covered by a modal overlay MUST throw target_occluded
      const coveredToggle = { by: 'testid', value: 'covered-toggle' };
      await assertStepErrorCategory(
        driver.act(coveredToggle, 'check', null, performance.now() + 800),
        'target_occluded',
      );
      assert.equal(await driver.read(coveredToggle, 'checked'), false);

      // 5. opacity:0 non-toggle button MUST remain target_not_actionable
      await assertStepErrorCategory(
        driver.act({ by: 'testid', value: 'invisible-btn' }, 'click', null, performance.now() + 800),
        'target_not_actionable',
      );

      // 6. opacity:0 checkbox with pointer-events:none MUST remain target_not_actionable
      await assertStepErrorCategory(
        driver.act({ by: 'testid', value: 'no-pointer-toggle' }, 'check', null, performance.now() + 800),
        'target_not_actionable',
      );

      // 7. opacity:0 checkbox with 0x0 box and no label MUST remain target_not_actionable
      await assertStepErrorCategory(
        driver.act({ by: 'testid', value: 'zero-box-toggle' }, 'check', null, performance.now() + 800),
        'target_not_actionable',
      );

      // 8. opacity:0 disabled checkbox MUST remain target_not_actionable (disabled)
      let disabledErr: unknown = null;
      try {
        await driver.act({ by: 'testid', value: 'disabled-toggle' }, 'check', null, performance.now() + 800);
      } catch (err) {
        disabledErr = err;
      }
      assert.ok(disabledErr);
      assert.equal((disabledErr as { category?: unknown }).category, 'target_not_actionable');
      assert.match(String(disabledErr), /禁用/);
    } finally {
      await driver.close();
      await closeWarmBrowserPool().catch(() => null);
      await server.close();
    }
  });

  void it('matches uppercase TODO/TBD placeholders without rejecting domain text like "New Todo Input"', () => {
    assert.equal(PLACEHOLDER_QUALITY_RE.test('【New Todo Input】'), false);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('todo item toggle'), false);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('tbd placeholder'), false);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('TODO: fill'), true);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('TBD'), true);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('待确认'), true);
    assert.equal(PLACEHOLDER_QUALITY_RE.test('待补充'), true);
  });
});
