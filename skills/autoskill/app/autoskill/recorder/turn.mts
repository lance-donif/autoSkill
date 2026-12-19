// Record only selectors and expectations. The message identity is sampled afresh on every replay.
import { readTurn, testReply, waitForReply } from '../replay/ai-turn.mts';
import type { TurnSnapshot } from '../replay/ai-turn.mts';

const REPLY_ASSERTIONS = new Set(['reply_contains', 'reply_equals', 'reply_json', 'reply_completed']);

interface TurnBeginStep {
  action: 'ai_begin';
  context: readonly unknown[];
  reply_selector: string;
  done_selector?: string;
  busy_selector?: string;
  error_selector?: string;
}

interface TurnBaseline {
  count: number;
  id: string;
  turnId: string;
  messageIds: string[];
  turnIds: string[];
}

interface TurnSample {
  busy: boolean;
  count: number;
  id: string;
  turnId?: string;
  messageIds?: string[];
  turnIds?: string[];
}

interface TurnWaitResult {
  timedOut: boolean;
  observedSeconds: number;
  quietMs: number;
  reply?: string;
  messageId?: string;
  turnId?: string;
  elapsedMs: number;
  firstMs: number | null;
}

export interface TurnState {
  reply?: string;
  messageId?: string;
  turnId?: string;
  baseline?: TurnBaseline;
  spec?: TurnBeginStep;
}

export interface TurnRecord {
  context?: readonly unknown[];
  turn?: TurnState;
}

interface TurnPage {
  evaluate: <T>(fn: (...fnArgs: never[]) => T, ...fnArgs: unknown[]) => Promise<T>;
}

export function turnCommand(args: readonly string[]): boolean {
  const first = args[0];
  const second = args[1];
  if (first === 'assert') return typeof second === 'string' && REPLY_ASSERTIONS.has(second);
  return first === 'wait' && second === 'ai';
}

export async function recordTurn(
  args: readonly string[],
  record: TurnRecord,
  connect: <T>(fn: (page: TurnPage) => Promise<T>) => Promise<T>,
  check: () => void = () => undefined,
): Promise<Record<string, unknown>> {
  const context = record.context ?? [];
  if (args[0] === 'assert') {
    const [, assertion, expected] = args;
    const actual = record.turn?.reply;
    if (!actual || !expected?.trim() || args.length !== 3 || !assertion) throw new Error('请先等待本轮回复，再提供一个非空预期');
    const passed = testReply(assertion, actual, expected);
    const step = {
      assertion,
      expected,
      timeout_seconds: 0,
      oracle: { source: 'explicit' },
      recording_result: { passed, actual },
    };
    return { step, turn: record.turn, data: { passed, actual } };
  }
  if (args[2] === 'arm') {
    const [, , , reply, done, busy, error] = args;
    if (!reply?.trim() || args.length > 7) throw new Error('请提供助手消息的 CSS 选择器');
    const step: TurnBeginStep = { action: 'ai_begin', context, reply_selector: reply };
    if (done && done !== '-') step.done_selector = done;
    if (busy && busy !== '-') step.busy_selector = busy;
    if (error && error !== '-') step.error_selector = error;
    const sampled = await connect((page) => page.evaluate(readTurn as (...fnArgs: never[]) => TurnSample, step, context));
    if (sampled.busy) throw new Error('上一轮仍在生成');
    const baseline: TurnBaseline = {
      count: sampled.count,
      id: sampled.id,
      turnId: sampled.turnId || '',
      messageIds: sampled.messageIds || [],
      turnIds: sampled.turnIds || [],
    };
    return { step, turn: { baseline, spec: step }, data: { ready: true } };
  }
  if (!record.turn?.baseline || !record.turn.spec) throw new Error('发送前请先用 wait ai arm 标记本轮回复起点，请勿重复发送');
  if (args.length > 3) throw new Error('本轮等待只能指定超时秒数');
  const { baseline, spec } = record.turn;
  const timeout = Number(args[2] ?? 300);
  const result = await connect((page) => waitForReply(
    () => page.evaluate(readTurn as (...fnArgs: never[]) => TurnSnapshot, spec, spec.context),
    {
      baseline: baseline as unknown as TurnSnapshot,
      timeoutSeconds: timeout,
      requireDone: Boolean(spec.done_selector),
      check,
    },
  ) as Promise<TurnWaitResult>);
  if (result.timedOut) throw new Error('等待超时，未确认本轮回复完成。请核对原任务，勿重复发送');
  const step = { action: 'wait_ai_idle', observed_seconds: result.observedSeconds, timeout_seconds: timeout, quiet_ms: result.quietMs };
  return {
    step,
    turn: { reply: result.reply, messageId: result.messageId || '', turnId: result.turnId || '' },
    data: { reply: result.reply, elapsed_ms: result.elapsedMs, first_ms: result.firstMs },
  };
}
