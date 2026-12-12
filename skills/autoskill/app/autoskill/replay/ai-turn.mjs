// These functions are also embedded in standalone exports. Keep them free of host globals.
export function readTurn(root, spec) {
  const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
  const messages = root.querySelectorAll(spec.reply_selector);
  const last = messages[messages.length - 1];
  const matches = (scope, css) => Boolean(css && scope &&
    ((scope.matches?.(css) && visible(scope)) || [...scope.querySelectorAll(css)].some(visible)));
  return {
    count: messages.length,
    id: last?.getAttribute('data-message-id') || last?.id || '',
    text: last && visible(last) ? (last.innerText ?? last.textContent ?? '').trim() : '',
    busy: matches(root, spec.busy_selector || '[aria-busy="true"],[data-streaming="true"],.generating,.thinking'),
    done: matches(last, spec.done_selector),
    failed: matches(last, spec.error_selector),
  };
}

export async function waitForReply(read, options = {}) {
  const { baseline, timeoutSeconds = 300, quietMs = 2000, check = () => undefined,
    now = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = options;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86400) throw new Error('等待上限应在 0 到 86400 秒之间');
  const start = now();
  const deadline = start + timeoutSeconds * 1000;
  let previous;
  let stableSince;
  let sawBusy = false;
  let firstMs = null;
  let turn;
  for (;;) {
    check();
    const state = await read();
    check();
    const tick = now();
    const elapsedMs = Math.round(tick - start);
    const stats = { elapsedMs, firstMs, sawBusy, quietMs,
      observedSeconds: Math.max(1, Math.ceil(elapsedMs / 1000)) };
    if (tick >= deadline) return { ...stats, timedOut: true };
    if (state.busy) sawBusy = true;
    if (baseline && state.count > baseline.count + 1) throw new Error('等待期间出现多条回复，无法确认本轮结果');
    const fresh = !baseline || state.count > baseline.count ||
      (state.count === baseline.count && state.id && baseline.id && state.id !== baseline.id);
    if (baseline && fresh) {
      const key = state.id || state.count;
      if (turn != null && turn !== key) throw new Error('等待期间出现多条回复，无法确认本轮结果');
      if (state.count > baseline.count + 1) throw new Error('本轮出现多个回复，请缩小回复选择范围');
      turn = key;
      if (state.failed) throw new Error('本轮任务返回失败状态');
    }
    if (fresh && state.text && firstMs === null) firstMs = elapsedMs;
    const ended = options.requireDone ? state.done : sawBusy;
    if (!fresh || !state.text || state.busy || !ended) stableSince = undefined;
    else if (previous !== state.text || stableSince === undefined) stableSince = tick;
    else if (tick - stableSince >= quietMs) return { ...stats, timedOut: false, reply: state.text };
    previous = state.text;
    await sleep(Math.min(300, deadline - tick));
  }
}

export function testReply(kind, actual, expected) {
  if (typeof actual !== 'string' || !actual || typeof expected !== 'string' || !expected.trim()) return false;
  if (kind === 'reply_contains') return actual.includes(expected);
  if (kind === 'reply_equals') return actual === expected;
  if (kind === 'reply_json') {
    try {
      const value = JSON.parse(actual);
      const fields = JSON.parse(expected);
      return fields && typeof fields === 'object' && !Array.isArray(fields) && Object.keys(fields).length > 0 &&
        Object.entries(fields).every(([key, v]) => Object.hasOwn(value, key) && JSON.stringify(value[key]) === JSON.stringify(v));
    } catch { return false; }
  }
  return false;
}

export async function sampleTurn(driver, spec) {
  if (driver.wd) {
    const host = await driver._root(spec.context ?? []);
    return driver.wd.executeScript('return (' + readTurn.toString() + ')(arguments[0] ? arguments[0].shadowRoot : document, arguments[1])', host, spec);
  }
  const [, root] = await driver._root(spec.context ?? []);
  try { return await root.evaluate(readTurn, spec); } finally { await root.dispose(); }
}

export async function replayTurn(driver, step, check) {
  const target = driver.page ?? driver.wd ?? driver;
  if (step.action === 'ai_begin') {
    driver.lastWait = null;
    turnStates.delete(target);
    const baseline = await sampleTurn(driver, step);
    if (baseline.busy) throw new Error('上一轮仍在生成，未发送新消息');
    turnStates.set(target, { baseline, spec: step });
    return null;
  }
  const pending = turnStates.get(target);
  turnStates.delete(target);
  if (!pending?.spec) throw new Error('等待前缺少本轮起点');
  const { baseline, spec } = pending;
  const result = await waitForReply(() => sampleTurn(driver, spec), {
    baseline, requireDone: Boolean(spec.done_selector),
    timeoutSeconds: step.timeout_seconds, quietMs: step.quiet_ms, check,
  });
  if (!result.timedOut && spec) turnStates.set(target, { reply: result.reply });
  return result;
}

export const turnStates = new WeakMap();

export function exportedTurnSupport() {
  return ['const turnStates = new WeakMap();', readTurn, waitForReply, testReply, sampleTurn, replayTurn].join('\n');
}
