import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as actionContract from '../../skills/autoskill/app/autoskill/replay/action-contract.mts';

interface LocatorItem {
  by: string;
  value: string;
}

interface ActionStep {
  action?: string;
  assertion?: string;
  locators?: LocatorItem[];
  to?: string;
  timeout_ms?: number;
  [key: string]: unknown;
}

interface ScopedDriverState {
  visible: Map<string, boolean>;
  scope: 'top' | 'frame' | 'inner';
  netSeq: number;
  url: string;
}

function makeScopedDriver(state: ScopedDriverState) {
  const keyOf = (locator: { by?: string; value?: unknown }): string => `${state.scope}:${locator.by}:${String(locator.value ?? '')}`;
  return {
    url: () => state.url,
    count: async (locator: { by?: string; value?: unknown }) => (state.visible.get(keyOf(locator)) ? 1 : 0),
    read: async (locator: { by?: string; value?: unknown }, prop: string) => {
      const visible = Boolean(state.visible.get(keyOf(locator)));
      if (prop === 'visible' || prop === 'enabled') return visible;
      if (prop === 'text') return visible ? String(locator.value ?? '') : '';
      return null;
    },
    reload: async () => undefined,
    networkCursor: () => state.netSeq,
    responsesSince: () => [],
    inFlightCount: () => 0,
  };
}

function deletingFrameAutomation(targetSelector: string, timeoutMs = 150): { actions: ActionStep[] } {
  return {
    actions: [
      { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[@id='iframe1']" }] },
      { action: 'click', locators: [{ by: 'xpath', value: "//input[@id='killIframe']" }] },
      { action: 'frame_exit', to: 'top' },
      { assertion: 'disappears', locators: [{ by: 'css', value: targetSelector }], timeout_ms: timeoutMs },
    ],
  };
}

void describe('frame-scoped disappears replay contract', () => {
  for (const [name, visibleScope, exit, passed] of [
    ['does not borrow a visible parent while still inside the frame', 'top', 'stay', false],
    ['does not borrow a visible child after returning to top', 'frame', 'top', false],
    ['does not borrow the grandparent on a single parent exit', 'top', 'parent', false],
    ['restores the immediate parent on a single parent exit', 'frame', 'parent', true],
    ['skips the intermediate parent on a nested top exit', 'frame', 'nested-top', false],
    ['restores the outermost state on a nested top exit', 'top', 'nested-top', true],
  ] as const) {
    void it(name, async () => {
      const state: ScopedDriverState = {
        visible: new Map([[visibleScope + ':css:#shared', true]]),
        scope: 'top', netSeq: 1, url: 'https://example.test/',
      };
      const driver = makeScopedDriver(state);
      const automation = deletingFrameAutomation('#shared', 60);
      const [enter, click, leave, check] = automation.actions;
      const nested = exit === 'parent' || exit === 'nested-top';
      const actions = [enter!, ...(nested ? [enter!] : []), click!,
        ...(exit === 'stay' ? [] : [{ ...leave, to: exit === 'parent' ? 'parent' : 'top' }])];
      const tracker = actionContract.createContractTracker(driver, { actions, assertions: [check] });
      for (const [index, step] of actions.entries()) {
        const before = await actionContract.captureBeforeAction(driver, step, tracker);
        if (step.action === 'frame_enter') state.scope = index === 0 ? 'frame' : 'inner';
        if (step.action === 'click') state.visible.clear();
        if (step.action === 'frame_exit') state.scope = step.to === 'parent' ? 'frame' : 'top';
        await actionContract.verifyPostActionAndBuildEvidence(driver, step, index, before, tracker, 1, null, 0);
      }
      const result = await actionContract.evaluateStandaloneContractAssertion(driver, check!, tracker, 1, null);
      assert.equal(result?.passed, passed, String(result?.actual));
      if (!passed) assert.match(String(result?.actual), /从未出现/);
    });
  }

  void it('keeps top-document #iframe1 before-visible across an iframe-internal delete click', async () => {
    const state: ScopedDriverState = {
      visible: new Map([
        ['top:css:#iframe1', true],
        ['frame:xpath://input[@id=\'killIframe\']', true],
      ]),
      scope: 'top',
      netSeq: 1,
      url: 'https://example.test/selenium/web/frame_switching_tests/deletingFrame.html',
    };
    const driver = makeScopedDriver(state);
    const automation = deletingFrameAutomation('#iframe1');
    const tracker = actionContract.createContractTracker(driver, automation);

    const enterBefore = await actionContract.captureBeforeAction(driver, automation.actions[0]!, tracker);
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[0]!, 0, enterBefore, tracker, 2, null, 0);
    state.scope = 'frame';

    const clickBefore = await actionContract.captureBeforeAction(driver, automation.actions[1]!, tracker);
    state.visible.set('top:css:#iframe1', false);
    state.visible.set('frame:xpath://input[@id=\'killIframe\']', false);
    state.netSeq = 2;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[1]!, 1, clickBefore, tracker, 2, null, 0);

    const exitBefore = await actionContract.captureBeforeAction(driver, automation.actions[2]!, tracker);
    state.scope = 'top';
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[2]!, 2, exitBefore, tracker, 2, null, 0);

    const result = await actionContract.evaluateStandaloneContractAssertion(driver, automation.actions[3]!, tracker, 2, null);
    assert.ok(result);
    assert.equal(result.passed, true, String(result.actual));
    assert.match(String(result.actual), /已消失/);
    assert.ok(result.elapsed_ms < 500, `expected immediate transition pass, took ${result.elapsed_ms}ms`);
  });

  void it('still rejects disappears when the main-document target never appeared', async () => {
    const state: ScopedDriverState = {
      visible: new Map([
        ['top:css:#iframe1', true],
        ['frame:xpath://input[@id=\'killIframe\']', true],
      ]),
      scope: 'top',
      netSeq: 1,
      url: 'https://example.test/selenium/web/frame_switching_tests/deletingFrame.html',
    };
    const driver = makeScopedDriver(state);
    const automation = deletingFrameAutomation('#ghost', 120);
    const tracker = actionContract.createContractTracker(driver, automation);

    const b0 = await actionContract.captureBeforeAction(driver, automation.actions[0]!, tracker);
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[0]!, 0, b0, tracker, 1, null, 0);
    state.scope = 'frame';
    const b1 = await actionContract.captureBeforeAction(driver, automation.actions[1]!, tracker);
    state.visible.set('top:css:#iframe1', false);
    state.netSeq = 2;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[1]!, 1, b1, tracker, 1, null, 0);
    const b2 = await actionContract.captureBeforeAction(driver, automation.actions[2]!, tracker);
    state.scope = 'top';
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[2]!, 2, b2, tracker, 1, null, 0);

    const result = await actionContract.evaluateStandaloneContractAssertion(driver, automation.actions[3]!, tracker, 1, null);
    assert.ok(result);
    assert.equal(result.passed, false);
    assert.match(String(result.actual), /从未出现/);
  });

  void it('still rejects disappears when the target remains visible after the click', async () => {
    const state: ScopedDriverState = {
      visible: new Map([
        ['top:css:#iframe1', true],
        ['frame:xpath://input[@id=\'killIframe\']', true],
      ]),
      scope: 'top',
      netSeq: 1,
      url: 'https://example.test/selenium/web/frame_switching_tests/deletingFrame.html',
    };
    const driver = makeScopedDriver(state);
    const automation = deletingFrameAutomation('#iframe1', 120);
    const tracker = actionContract.createContractTracker(driver, automation);

    const b0 = await actionContract.captureBeforeAction(driver, automation.actions[0]!, tracker);
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[0]!, 0, b0, tracker, 1, null, 0);
    state.scope = 'frame';
    const b1 = await actionContract.captureBeforeAction(driver, automation.actions[1]!, tracker);
    state.netSeq = 2;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[1]!, 1, b1, tracker, 1, null, 0);
    const b2 = await actionContract.captureBeforeAction(driver, automation.actions[2]!, tracker);
    state.scope = 'top';
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[2]!, 2, b2, tracker, 1, null, 0);

    const result = await actionContract.evaluateStandaloneContractAssertion(driver, automation.actions[3]!, tracker, 1, null);
    assert.ok(result);
    assert.equal(result.passed, false);
    assert.match(String(result.actual), /仍存在且可见/);
  });
});
