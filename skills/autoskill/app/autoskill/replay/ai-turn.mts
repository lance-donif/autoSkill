// These functions are also embedded in standalone exports. Keep them free of host globals.
interface TurnNode {
  id: string;
  innerText?: string;
  textContent?: string | null;
  getAttribute: (name: string) => string | null;
  getClientRects: () => ArrayLike<unknown>;
  matches?: (css: string) => boolean;
  querySelectorAll: (css: string) => Iterable<TurnNode>;
}

interface TurnSpec {
  reply_selector: string;
  busy_selector?: string;
  done_selector?: string;
  error_selector?: string;
  context?: unknown[];
  action?: string;
  timeout_seconds?: number;
  quiet_ms?: number;
}

interface TurnItem {
  index: number;
  id: string;
  turnId: string;
  status: string;
  visible: boolean;
  text: string;
}

export interface TurnSnapshot {
  count: number;
  id: string;
  turnId: string;
  messageIds: string[];
  turnIds: string[];
  items: TurnItem[];
  text: string;
  lastText: string;
  busy: boolean;
  paused: boolean;
  done: boolean;
  failed: boolean;
}

interface WaitOptions {
  baseline?: TurnSnapshot;
  requireDone?: boolean;
  timeoutSeconds?: number;
  quietMs?: number;
  check?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

export type WaitReplyResult =
  | {
    elapsedMs: number;
    firstMs: number | null;
    sawBusy: boolean;
    quietMs: number;
    observedSeconds: number;
    timedOut: true;
  }
  | {
    elapsedMs: number;
    firstMs: number | null;
    sawBusy: boolean;
    quietMs: number;
    observedSeconds: number;
    timedOut: false;
    reply: string;
    messageId: string;
    turnId: string;
  };

interface TurnState {
  baseline?: TurnSnapshot;
  spec?: TurnSpec;
  reply?: string;
  messageId?: string;
  turnId?: string;
  consumed?: boolean;
}

interface TurnDriver {
  page?: object;
  wd?: {
    executeScript: (script: string, host: unknown, spec: TurnSpec) => Promise<TurnSnapshot>;
  };
  lastWait?: unknown;
  _root: (context: unknown[]) => Promise<unknown>;
}

export function readTurn(root: TurnNode, spec: TurnSpec): TurnSnapshot {
  const g = globalThis as unknown as { getComputedStyle: (el: TurnNode) => { visibility: string } };
  const visible = (node: TurnNode): boolean => node.getClientRects().length > 0 && g.getComputedStyle(node).visibility !== 'hidden';
  const messages = [...root.querySelectorAll(spec.reply_selector)];
  const last = messages[messages.length - 1];
  const matches = (scope: TurnNode | undefined, css: string | undefined): boolean => Boolean(css && scope && (
    (scope.matches?.(css) && visible(scope)) || [...scope.querySelectorAll(css)].some(visible)
  ));
  const defaultBusy = [
    '[aria-busy="true"]',
    '[data-streaming="true"]',
    '[data-turn-status="streaming"]',
    '[data-turn-status="paused"]',
    '[data-turn-status="reconnecting"]',
    '.generating',
    '.thinking',
  ].join(',');
  const items: TurnItem[] = messages.map((node, index) => ({
    index,
    id: node.getAttribute('data-message-id') || node.id || '',
    turnId: node.getAttribute('data-turn-id') || '',
    status: node.getAttribute('data-turn-status') || '',
    visible: visible(node),
    // biome-ignore lint/performance/useDomNodeTextContent: rendered text required
    text: visible(node) ? (node.innerText ?? node.textContent ?? '').trim() : '',
  }));
  const lastTurnId = last?.getAttribute('data-turn-id') || '';
  const sameTurn = lastTurnId ? items.filter((item) => item.turnId === lastTurnId && item.visible) : [];
  const joinedTurnText = sameTurn.length > 1 ? sameTurn.map((item) => item.text).filter(Boolean).join('\n') : '';
  // biome-ignore lint/performance/useDomNodeTextContent: rendered text required
  const lastText = last && visible(last) ? (last.innerText ?? last.textContent ?? '').trim() : '';
  return {
    count: messages.length,
    id: last?.getAttribute('data-message-id') || last?.id || '',
    turnId: lastTurnId,
    messageIds: items.map((item) => item.id).filter(Boolean),
    turnIds: [...new Set(items.map((item) => item.turnId).filter(Boolean))],
    items,
    text: joinedTurnText || lastText,
    lastText,
    busy: matches(root, spec.busy_selector || defaultBusy),
    paused: matches(root, '[data-turn-status="paused"]'),
    done: matches(last, spec.done_selector) || last?.getAttribute('data-turn-status') === 'completed',
    failed: matches(last, spec.error_selector) || last?.getAttribute('data-turn-status') === 'failed',
  };
}

export async function waitForReply(read: () => Promise<TurnSnapshot>, options: WaitOptions = {}): Promise<WaitReplyResult> {
  const {
    baseline,
    timeoutSeconds = 300,
    quietMs = 2000,
    check = () => undefined,
    now = () => performance.now(),
    sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86400) {
    throw new Error('等待上限应在 0 到 86400 秒之间');
  }
  const start = now();
  const deadline = start + timeoutSeconds * 1000;
  const baseMsgIds = new Set(Array.isArray(baseline?.messageIds) ? baseline.messageIds : (baseline?.id ? [baseline.id] : []));
  const baseTurnIds = new Set(Array.isArray(baseline?.turnIds) ? baseline.turnIds : (baseline?.turnId ? [baseline.turnId] : []));
  let previous: string | undefined;
  let stableSince: number | undefined;
  let sawBusy = false;
  let firstMs: number | null = null;
  let turn: string | number | undefined;
  for (;;) {
    check();
    const state = await read();
    check();
    const tick = now();
    const elapsedMs = Math.round(tick - start);
    const stats = {
      elapsedMs,
      firstMs,
      sawBusy,
      quietMs,
      observedSeconds: Math.max(1, Math.ceil(elapsedMs / 1000)),
    };
    if (tick >= deadline) return { ...stats, timedOut: true };
    if (state.busy) sawBusy = true;
    const hasGroupedTurn = Boolean(state.turnId && !baseTurnIds.has(state.turnId));
    if (baseline && !hasGroupedTurn && state.count > baseline.count + 1) {
      throw new Error('等待期间出现多条回复，无法确认本轮结果');
    }
    const fresh = !baseline
      || hasGroupedTurn
      || state.count > baseline.count
      || (state.count === baseline.count && Boolean(state.id) && Boolean(baseline.id) && state.id !== baseline.id && !baseMsgIds.has(state.id));
    if (baseline && fresh) {
      const key = hasGroupedTurn ? `turn:${state.turnId}` : (state.id || state.count);
      if (turn != null && turn !== key) throw new Error('等待期间出现多条回复，无法确认本轮结果');
      turn = key;
      if (state.failed) throw new Error('本轮任务返回失败状态');
    }
    if (fresh && state.text && firstMs === null) firstMs = elapsedMs;
    const ended = options.requireDone ? state.done : (sawBusy || state.done);
    if (!fresh || !state.text || state.busy || !ended) stableSince = undefined;
    else if (previous !== state.text || stableSince === undefined) stableSince = tick;
    else if (tick - stableSince >= quietMs) {
      return {
        ...stats,
        timedOut: false,
        reply: state.text,
        messageId: state.id || '',
        turnId: state.turnId || '',
      };
    }
    previous = state.text;
    await sleep(Math.min(300, Math.max(20, deadline - tick)));
  }
}

export function testReply(kind: string, actual: unknown, expected: unknown): boolean {
  if (typeof actual !== 'string' || !actual) return false;
  if (kind === 'reply_completed') {
    if (expected === undefined || expected === null || expected === true || expected === '') return true;
    if (typeof expected === 'string') return actual.includes(expected);
    if (Array.isArray(expected)) return expected.every((item) => actual.includes(String(item)));
    return false;
  }
  if (typeof expected !== 'string' || !expected.trim()) return false;
  if (kind === 'reply_contains') return actual.includes(expected);
  if (kind === 'reply_equals') return actual === expected;
  if (kind === 'reply_json') {
    try {
      const value = JSON.parse(actual) as Record<string, unknown>;
      const fields = JSON.parse(expected) as unknown;
      return Boolean(
        fields
        && typeof fields === 'object'
        && !Array.isArray(fields)
        && Object.keys(fields).length > 0
        && Object.entries(fields).every(([key, v]) => Object.hasOwn(value, key) && JSON.stringify(value[key]) === JSON.stringify(v)),
      );
    } catch {
      return false;
    }
  }
  return false;
}

export async function sampleTurn(driver: TurnDriver, spec: TurnSpec): Promise<TurnSnapshot> {
  if (driver.wd) {
    const host = await driver._root(spec.context ?? []);
    return driver.wd.executeScript(
      'return (' + readTurn.toString() + ')(arguments[0] ? arguments[0].shadowRoot : document, arguments[1])',
      host,
      spec,
    );
  }
  const [, root] = (await driver._root(spec.context ?? [])) as [
    unknown,
    { evaluate: (fn: typeof readTurn, arg: TurnSpec) => Promise<TurnSnapshot>; dispose: () => Promise<void> },
  ];
  try {
    return await root.evaluate(readTurn, spec);
  } finally {
    await root.dispose();
  }
}

export async function replayTurn(driver: TurnDriver, step: TurnSpec, check?: () => void): Promise<WaitReplyResult | null> {
  const target: object = driver.page ?? driver.wd ?? driver;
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
    baseline,
    requireDone: Boolean(spec.done_selector),
    timeoutSeconds: step.timeout_seconds,
    quietMs: step.quiet_ms,
    check,
  });
  if (!result.timedOut && spec) {
    turnStates.set(target, {
      reply: result.reply,
      messageId: result.messageId,
      turnId: result.turnId,
      baseline,
      spec,
    });
  }
  return result;
}

export const turnStates = new WeakMap<object, TurnState>();

export function exportedTurnSupport(): string {
  return ['const turnStates = new WeakMap();', readTurn, waitForReply, testReply, sampleTurn, replayTurn].join('\n');
}
