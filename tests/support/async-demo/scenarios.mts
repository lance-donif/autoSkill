// Offline deterministic scenarios for multi-turn chat, streaming, append bubbles, pause/resume, SSE drop, and long jobs.

export interface PromptDirectives {
  text: string;
  isAppend: boolean;
  isPauseAuto: boolean;
  isPauseManual: boolean;
  isDropSse: boolean;
  isJson: boolean;
  isRound1Keyword: boolean;
  isRound2Plain: boolean;
  initialDelayMs: number;
}

export interface ScenarioBubble {
  delayBeforeMs: number;
  chunkIntervalMs: number;
  chunks: string[];
}

export interface ChatScenario {
  mode: 'append' | 'stream';
  initialDelayMs: number;
  pauseAfterChunk: number | null;
  autoResumeMs: number;
  dropSseAfterChunk: number | null;
  bubbles: ScenarioBubble[];
}

export interface JobScenarioPayload {
  name?: string;
  scenario?: string;
  duration_ms?: number | string;
}

export interface JobMilestone {
  atMs: number;
  progress: number;
  status: string;
  error?: string;
  dropSse?: boolean;
}

export interface JobScenario {
  name: string;
  scenario: string;
  durationMs: number;
  milestones: JobMilestone[];
}

export function parsePromptDirectives(rawPrompt: unknown): PromptDirectives {
  const text = String(rawPrompt ?? '').trim();
  const delayMatch = text.match(/\[delay(?::(\d+))?\]/i);
  return {
    text,
    isAppend: /\[append\]/i.test(text),
    isPauseAuto: /\[pause-auto\]/i.test(text),
    isPauseManual: /\[pause-manual\]/i.test(text),
    isDropSse: /\[drop-sse\]/i.test(text),
    isJson: /\[json\]/i.test(text),
    isRound1Keyword: /\[round1-keyword\]/i.test(text),
    isRound2Plain: /\[round2-plain\]/i.test(text),
    initialDelayMs: delayMatch ? Number.parseInt(delayMatch[1] || '650', 10) : 40,
  };
}

function buildAppendBubbles(turnIndex: number): ScenarioBubble[] {
  return [
    {
      delayBeforeMs: 30,
      chunkIntervalMs: 45,
      chunks: [`第 ${turnIndex} 轮第一段分析：`, '上下文基线核对完毕。'],
    },
    {
      delayBeforeMs: 110,
      chunkIntervalMs: 45,
      chunks: ['第二段追加消息：', '多气泡聚合校验通过 [APPEND-OK]。'],
    },
  ];
}

function buildSingleBubbleChunks(directives: PromptDirectives, turnIndex: number): string[] {
  if (directives.isJson) {
    return [`{"verdict":"approved","turn":${turnIndex},`, '"source":"async-demo","ok":true}'];
  }
  if (directives.isRound1Keyword) {
    return ['第一轮专属核验报告：', '签名令牌 ALPHA_ONLY_ROUND_1 已确认。'];
  }
  if (directives.isRound2Plain) {
    return ['第二轮常规摘要：', '本轮仅汇报常规进度，不含历史签名。'];
  }
  if (directives.isPauseAuto) {
    return ['暂停前首段流式输出 -> ', '暂停恢复后完整结论 [PAUSE-RESUME-OK]。'];
  }
  if (directives.isPauseManual) {
    return ['等待手动恢复首段 -> ', '手动恢复后完整结论 [MANUAL-RESUME-OK]。'];
  }
  if (directives.isDropSse) {
    return ['SSE 断线前首段 -> ', '断线期间服务端持续生成 -> ', '重连后完整恢复 [SSE-RECONNECT-OK]。'];
  }
  if (directives.initialDelayMs >= 200) {
    return ['延迟思考已完成：', `第 ${turnIndex} 轮延迟回复送达 [DELAY-OK]。`];
  }
  return [`收到第 ${turnIndex} 轮输入（${directives.text || '空'}）：`, '离线流式回复已完成 [STREAM-OK]。'];
}

export function resolveChatScenario(rawPrompt: unknown, turnIndex: number): ChatScenario {
  const directives = parsePromptDirectives(rawPrompt);
  if (directives.isAppend) {
    return {
      mode: 'append',
      initialDelayMs: directives.initialDelayMs,
      pauseAfterChunk: null,
      autoResumeMs: 0,
      dropSseAfterChunk: null,
      bubbles: buildAppendBubbles(turnIndex),
    };
  }
  return {
    mode: 'stream',
    initialDelayMs: directives.initialDelayMs,
    pauseAfterChunk: directives.isPauseAuto || directives.isPauseManual ? 0 : null,
    autoResumeMs: directives.isPauseAuto ? 420 : 0,
    dropSseAfterChunk: directives.isDropSse ? 0 : null,
    bubbles: [
      {
        delayBeforeMs: 0,
        chunkIntervalMs: 55,
        chunks: buildSingleBubbleChunks(directives, turnIndex),
      },
    ],
  };
}

function defaultDurationForScenario(scenario: string): number {
  if (scenario === 'long-305s') return 305_000;
  if (scenario === 'cancellable') return 15_000;
  if (scenario === 'drop-sse') return 900;
  if (scenario === 'fail') return 450;
  return 600;
}

export function resolveJobScenario(payload: JobScenarioPayload = {}): JobScenario {
  const name = String(payload.name ?? '默认离线批处理任务').trim() || '默认离线批处理任务';
  let scenario = String(payload.scenario ?? 'standard').trim().toLowerCase();
  if (/\[fail\]/i.test(name)) scenario = 'fail';
  else if (/\[drop-sse\]/i.test(name)) scenario = 'drop-sse';
  else if (/\[long-305s\]/i.test(name)) scenario = 'long-305s';
  else if (/\[cancel\]/i.test(name)) scenario = 'cancellable';

  const rawDuration = Number(payload.duration_ms);
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0
    ? Math.round(rawDuration)
    : defaultDurationForScenario(scenario);

  if (scenario === 'fail') {
    return {
      name,
      scenario,
      durationMs,
      milestones: [
        { atMs: Math.max(20, Math.round(durationMs * 0.35)), progress: 30, status: 'running' },
        {
          atMs: durationMs,
          progress: 30,
          status: 'failed',
          error: '离线任务校验失败（ERR_OFFLINE_JOB_FAILED）',
        },
      ],
    };
  }

  return {
    name,
    scenario,
    durationMs,
    milestones: [
      {
        atMs: Math.max(20, Math.round(durationMs * 0.3)),
        progress: 30,
        status: 'running',
        dropSse: scenario === 'drop-sse',
      },
      {
        atMs: Math.max(40, Math.round(durationMs * 0.7)),
        progress: 70,
        status: 'running',
      },
      {
        atMs: durationMs,
        progress: 100,
        status: 'succeeded',
      },
    ],
  };
}
