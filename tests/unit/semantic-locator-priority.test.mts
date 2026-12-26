import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import { closeWarmBrowserPool, PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import { chooseLocator, type UiDriver, type UiLocator } from '../../skills/autoskill/app/autoskill/replay/ui-locator.mts';
import { startHttpServer } from '../support/http-harness.mts';

const HAS_CHROME = Boolean(chrome());
const DOM_JS = readFileSync(
  join(process.cwd(), 'skills/autoskill/app/autoskill/replay/dom.js'),
  'utf-8',
);

const BASE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body>
  <label for="email-input">电子邮箱</label>
  <input id="email-input" type="email" placeholder="请输入邮箱" data-testid="email-testid" />

  <label for="phone-input">手机号</label>
  <input id="phone-input" type="tel" placeholder="请输入手机号" aria-label="手机号码输入" data-testid="phone-testid" />

  <input id="task-input" type="text" placeholder="What needs to be done?" aria-label="New Todo Input" data-testid="text-input" />

  <button id="save-btn" type="button" data-testid="save-button">保存提交</button>
  <div id="status-chip" data-testid="status-chip">已上架</div>

  <ul id="rows">
    <li data-row-key="row-alpha">
      <span>Alpha Item</span>
      <button type="button" class="del-btn">删除</button>
    </li>
    <li data-row-key="row-beta">
      <span>Beta Item</span>
      <button type="button" class="del-btn">删除</button>
    </li>
  </ul>
</body>
</html>`;

interface TestDomElement {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
}
interface TestDomScope {
  document: { querySelector(selector: string): TestDomElement | null };
}

async function describeBySelector(driver: PlaywrightDriver, selector: string): Promise<{ locators: UiLocator[] }> {
  const page = driver.page;
  assert.ok(page);
  return page.evaluate(
    ({ domSource, sel }) => {
      const g = globalThis as unknown as TestDomScope;
      const factory = new Function(`return (${domSource})();`) as () => {
        describe(el: TestDomElement): { locators: Array<Record<string, unknown>> };
      };
      const el = g.document.querySelector(sel);
      if (!el) throw new Error(`Missing element: ${sel}`);
      return factory().describe(el);
    },
    { domSource: DOM_JS, sel: selector },
  ) as Promise<{ locators: UiLocator[] }>;
}

void describe('Shopify-style human-visible semantic locator priority', () => {
  void it('orders human-visible anchors before data-testid, survives refactors, preserves row scoping, and derives CSS fallbacks without #', { skip: !HAS_CHROME }, async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(BASE_HTML);
    });

    const driver = new PlaywrightDriver(
      { allowed_origins: [server.url], timeout_seconds: 5, page_load_seconds: 15, base_url: server.url },
      true,
    );

    try {
      await driver.reset(null, { targetUrl: server.url });
      await driver.goto(server.url);
      const uiDriver = driver as unknown as UiDriver;

      // 1. Input with visible <label>, placeholder, and data-testid: label -> placeholder -> role -> testid
      const emailDesc = await describeBySelector(driver, '#email-input');
      const emailOrder = emailDesc.locators.map((l) => l.by);
      assert.deepEqual(emailOrder.slice(0, 4), ['label', 'placeholder', 'role', 'testid']);
      assert.equal(emailDesc.locators[0]?.value, '电子邮箱');
      assert.equal(emailDesc.locators[1]?.value, '请输入邮箱');
      assert.equal(emailDesc.locators[3]?.value, 'email-testid');

      // 2. Input with visible <label>, placeholder, overriding aria-label, and data-testid: placeholder -> role -> label(aria) -> testid
      const phoneDesc = await describeBySelector(driver, '#phone-input');
      const phoneOrder = phoneDesc.locators.map((l) => l.by);
      assert.deepEqual(phoneOrder.slice(0, 4), ['placeholder', 'role', 'label', 'testid']);
      assert.equal(phoneDesc.locators[0]?.value, '请输入手机号');
      assert.equal(phoneDesc.locators[2]?.value, '手机号码输入');
      assert.equal(phoneDesc.locators[3]?.value, 'phone-testid');

      // 3. Input with placeholder, aria-label, and data-testid (no visible <label>): placeholder -> role -> label(aria) -> testid
      const taskDesc = await describeBySelector(driver, '#task-input');
      const taskOrder = taskDesc.locators.map((l) => l.by);
      assert.deepEqual(taskOrder.slice(0, 4), ['placeholder', 'role', 'label', 'testid']);
      assert.equal(taskDesc.locators[0]?.value, 'What needs to be done?');
      assert.equal(taskDesc.locators[2]?.value, 'New Todo Input');
      assert.equal(taskDesc.locators[3]?.value, 'text-input');

      // 4. Button with visible text and data-testid: role=button before testid
      const btnDesc = await describeBySelector(driver, '#save-btn');
      const btnOrder = btnDesc.locators.map((l) => l.by);
      assert.deepEqual(btnOrder.slice(0, 2), ['role', 'testid']);
      assert.equal(btnDesc.locators[0]?.role, 'button');
      assert.equal(btnDesc.locators[0]?.name, '保存提交');
      assert.equal(btnDesc.locators[1]?.value, 'save-button');

      // 5. Role-less element with visible text and data-testid: text before testid
      const chipDesc = await describeBySelector(driver, '#status-chip');
      const chipOrder = chipDesc.locators.map((l) => l.by);
      assert.deepEqual(chipOrder.slice(0, 2), ['text', 'testid']);
      assert.equal(chipDesc.locators[0]?.value, '已上架');
      assert.equal(chipDesc.locators[1]?.value, 'status-chip');

      // 6. Repeated button keeps row-scoped businessLocator identity
      const rowBetaDel = await describeBySelector(driver, 'li[data-row-key="row-beta"] button.del-btn');
      assert.equal(rowBetaDel.locators.length, 1);
      assert.equal(rowBetaDel.locators[0]?.by, 'xpath');
      assert.match(String(rowBetaDel.locators[0]?.value), /row-beta/);

      // 7. Refactor A: data-testid and aria-label renamed while visible placeholder & button text remain -> primary semantic hits cleanly!
      const page = driver.page;
      assert.ok(page);
      await page.evaluate(() => {
        const g = globalThis as unknown as TestDomScope;
        const input = g.document.querySelector('#task-input');
        input?.setAttribute('data-testid', 'refactored-task-input');
        input?.setAttribute('aria-label', 'Renamed Task Input');
        const btn = g.document.querySelector('#save-btn');
        btn?.setAttribute('data-testid', 'refactored-save-btn');
      });
      const [resolvedTask, taskIdx] = await chooseLocator(uiDriver, { locators: taskDesc.locators }, 2, true, { forAction: true });
      assert.equal(taskIdx, 0);
      assert.equal(resolvedTask?.by, 'placeholder');
      assert.equal(resolvedTask?.value, 'What needs to be done?');

      const [resolvedBtn, btnIdx] = await chooseLocator(uiDriver, { locators: btnDesc.locators }, 2, true, { forAction: true });
      assert.equal(btnIdx, 0);
      assert.equal(resolvedBtn?.by, 'role');
      assert.equal(resolvedBtn?.name, '保存提交');

      // 8. Refactor B: visible button text changed while data-testid stays identical -> chooseLocator falls back to data-testid!
      await page.evaluate(() => {
        const g = globalThis as unknown as TestDomScope;
        const btn = g.document.querySelector('#save-btn');
        if (btn) {
          btn.setAttribute('data-testid', 'save-button');
          btn.textContent = '立即保存';
        }
      });
      const [fallbackBtn, fallbackIdx] = await chooseLocator(uiDriver, { locators: btnDesc.locators }, 2.5, true, { forAction: true });
      assert.ok(fallbackIdx > 0);
      assert.equal(fallbackBtn?.by, 'testid');
      assert.equal(fallbackBtn?.value, 'save-button');

      // 9. deriveSemanticFallbackCandidates extracts [placeholder], [aria-label], and [data-testid] from css selectors WITHOUT '#'
      const cssOnlyPhStep = {
        locators: [{ by: 'css', value: 'input.missing-class[placeholder="What needs to be done?"]' }],
      };
      const [derivedPh, derivedPhIdx] = await chooseLocator(uiDriver, cssOnlyPhStep, 2, true, { forAction: true });
      assert.equal(derivedPhIdx, 1);
      assert.equal(derivedPh?.by, 'placeholder');
      assert.equal(derivedPh?.value, 'What needs to be done?');

      const cssOnlyTidStep = {
        locators: [{ by: 'css', value: 'button.missing-class[data-testid="save-button"]' }],
      };
      const [derivedTid, derivedTidIdx] = await chooseLocator(uiDriver, cssOnlyTidStep, 2, true, { forAction: true });
      assert.equal(derivedTidIdx, 1);
      assert.equal(derivedTid?.by, 'testid');
      assert.equal(derivedTid?.value, 'save-button');
    } finally {
      await driver.close();
      await closeWarmBrowserPool().catch(() => null);
      await server.close();
    }
  });
});
