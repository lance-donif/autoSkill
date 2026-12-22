// Offline deterministic SSE + polling arena for multi-turn chat and >300s async long tasks.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJsonBody, sendJson } from '../http-harness.mts';
import { resolveChatScenario, resolveJobScenario, type ChatScenario, type JobScenarioPayload } from './scenarios.mts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(THIS_DIR, 'index.html');
const APP_JS_PATH = join(THIS_DIR, 'app.js');

interface ArenaMessage {
  message_id: string;
  turn_id: string;
  role: string;
  text: string;
  status: string;
  created_at: string;
}

interface ArenaTurn {
  turn_id: string;
  prompt: string;
  mode: string;
  status: string;
  user_message_id: string;
  message_ids: string[];
  started_at: string;
  finished_at: string | null;
}

interface ArenaArtifact {
  file_name: string;
  file_path: string;
  size_bytes: number;
  sha256: string;
  content_type: string;
  download_url: string;
  checksum_tag: string;
}

interface ArenaJob {
  job_id: string;
  name: string;
  scenario: string;
  duration_ms: number;
  status: string;
  progress: number;
  error: string | null;
  artifact: ArenaArtifact | null;
  started_at: string;
  started_epoch_ms: number;
  finished_at: string | null;
}

interface ArenaEvent {
  seq: number;
  type: string;
  payload: unknown;
}

type TurnStep =
  | { kind: 'new_bubble'; delayMs: number }
  | { kind: 'chunk'; bubbleIndex: number; chunkIndex: number; text: string; delayMs: number };

interface TurnController {
  turn: ArenaTurn;
  plan: ChatScenario;
  promptKey: string;
  currentMessage: ArenaMessage;
  steps: TurnStep[];
  index: number;
  paused: boolean;
  pausedOnce: boolean;
  droppedOnce: boolean;
  cancelled: boolean;
  timer: NodeJS.Timeout | null;
}

interface JobTimerEntry {
  handles: NodeJS.Timeout[];
  jobKey: string;
}

interface ArenaStats {
  duplicate_submissions: number;
  chat_submissions: number;
  job_submissions: number;
  sse_connections: number;
  sse_drops_triggered: number;
}

interface ArenaState {
  artifactRoot: string;
  seq: number;
  turnCounter: number;
  messageCounter: number;
  jobCounter: number;
  turns: ArenaTurn[];
  messages: ArenaMessage[];
  jobs: ArenaJob[];
  events: ArenaEvent[];
  sseClients: Set<ServerResponse>;
  timers: Set<NodeJS.Timeout>;
  seenRequestIds: Set<string>;
  inFlightChatPrompts: Set<string>;
  inFlightJobNames: Set<string>;
  turnControllers: Map<string, TurnController>;
  jobTimers: Map<string, JobTimerEntry>;
  stats: ArenaStats;
}

function createArenaState(artifactRoot: string): ArenaState {
  return {
    artifactRoot,
    seq: 0,
    turnCounter: 0,
    messageCounter: 0,
    jobCounter: 0,
    turns: [],
    messages: [],
    jobs: [],
    events: [],
    sseClients: new Set(),
    timers: new Set(),
    seenRequestIds: new Set(),
    inFlightChatPrompts: new Set(),
    inFlightJobNames: new Set(),
    turnControllers: new Map(),
    jobTimers: new Map(),
    stats: {
      duplicate_submissions: 0,
      chat_submissions: 0,
      job_submissions: 0,
      sse_connections: 0,
      sse_drops_triggered: 0,
    },
  };
}

function scheduleTimer(state: ArenaState, fn: () => void, delayMs: number): NodeJS.Timeout {
  const handle = setTimeout(() => {
    state.timers.delete(handle);
    fn();
  }, Math.max(0, delayMs));
  state.timers.add(handle);
  return handle;
}

function clearAllTimers(state: ArenaState): void {
  for (const timer of state.timers) {
    clearTimeout(timer);
  }
  state.timers.clear();
  state.jobTimers.clear();
  state.turnControllers.clear();
}

function formatSseFrame(seq: number, type: string, payload: unknown): string {
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, payload })}\n\n`;
}

function emitEvent(state: ArenaState, type: string, payload: unknown): ArenaEvent {
  state.seq += 1;
  const entry: ArenaEvent = { seq: state.seq, type, payload };
  state.events.push(entry);
  if (state.events.length > 500) state.events.shift();
  const frame = formatSseFrame(entry.seq, type, payload);
  for (const client of state.sseClients) {
    try {
      client.write(frame);
    } catch {
      state.sseClients.delete(client);
    }
  }
  return entry;
}

function dropActiveSseClients(state: ArenaState): void {
  state.stats.sse_drops_triggered += 1;
  for (const client of Array.from(state.sseClients)) {
    state.sseClients.delete(client);
    try {
      client.end();
      client.destroy();
    } catch {
      // Ignore already closed socket.
    }
  }
}

function publicSnapshot(state: ArenaState) {
  return {
    seq: state.seq,
    turns: state.turns,
    messages: state.messages,
    jobs: state.jobs,
    stats: {
      ...state.stats,
      turns_total: state.turns.length,
      jobs_total: state.jobs.length,
    },
  };
}

function checkDuplicateWrite(state: ArenaState, requestId: unknown, inFlightSet: Set<string>, key: string): boolean {
  const cleanId = typeof requestId === 'string' ? requestId.trim() : '';
  if (cleanId) {
    if (state.seenRequestIds.has(cleanId)) {
      state.stats.duplicate_submissions += 1;
      return true;
    }
    state.seenRequestIds.add(cleanId);
  }
  if (key && inFlightSet.has(key)) {
    state.stats.duplicate_submissions += 1;
    return true;
  }
  return false;
}

function createMessage(
  state: ArenaState,
  { turnId, role, text, status }: { turnId: string; role: string; text: string; status: string },
): ArenaMessage {
  state.messageCounter += 1;
  const msg: ArenaMessage = {
    message_id: `msg-${state.messageCounter}`,
    turn_id: turnId,
    role,
    text,
    status,
    created_at: new Date().toISOString(),
  };
  state.messages.push(msg);
  return msg;
}

function updateTurnMessagesStatus(state: ArenaState, turnId: string, status: string): void {
  for (const msg of state.messages) {
    if (msg.turn_id === turnId && msg.role === 'assistant') {
      msg.status = status;
    }
  }
}

function buildTurnSteps(plan: ChatScenario): TurnStep[] {
  const steps: TurnStep[] = [];
  for (let bIdx = 0; bIdx < plan.bubbles.length; bIdx += 1) {
    const bubble = plan.bubbles[bIdx]!;
    if (bIdx > 0) {
      steps.push({ kind: 'new_bubble', delayMs: bubble.delayBeforeMs });
    }
    for (let cIdx = 0; cIdx < bubble.chunks.length; cIdx += 1) {
      const delayMs = bIdx === 0 && cIdx === 0
        ? plan.initialDelayMs + bubble.delayBeforeMs
        : bubble.chunkIntervalMs;
      steps.push({
        kind: 'chunk',
        bubbleIndex: bIdx,
        chunkIndex: cIdx,
        text: bubble.chunks[cIdx]!,
        delayMs,
      });
    }
  }
  return steps;
}

function finishTurn(state: ArenaState, turn: ArenaTurn, promptKey: string): void {
  turn.status = 'completed';
  turn.finished_at = new Date().toISOString();
  updateTurnMessagesStatus(state, turn.turn_id, 'completed');
  state.inFlightChatPrompts.delete(promptKey);
  state.turnControllers.delete(turn.turn_id);
  emitEvent(state, 'turn_completed', { turn, snapshot: publicSnapshot(state) });
}

function runNextTurnStep(state: ArenaState, ctrl: TurnController): void {
  if (ctrl.cancelled || ctrl.paused) return;
  if (ctrl.index >= ctrl.steps.length) {
    finishTurn(state, ctrl.turn, ctrl.promptKey);
    return;
  }
  const step = ctrl.steps[ctrl.index]!;
  ctrl.timer = scheduleTimer(state, () => {
    if (ctrl.cancelled || ctrl.paused) return;
    ctrl.index += 1;
    if (step.kind === 'new_bubble') {
      const appended = createMessage(state, {
        turnId: ctrl.turn.turn_id,
        role: 'assistant',
        text: '',
        status: 'streaming',
      });
      ctrl.currentMessage = appended;
      ctrl.turn.message_ids.push(appended.message_id);
      emitEvent(state, 'message_appended', { turn: ctrl.turn, message: appended });
      runNextTurnStep(state, ctrl);
      return;
    }
    ctrl.currentMessage.text += step.text;
    emitEvent(state, 'turn_chunk', {
      turn_id: ctrl.turn.turn_id,
      message_id: ctrl.currentMessage.message_id,
      chunk: step.text,
      text: ctrl.currentMessage.text,
      status: ctrl.turn.status,
    });
    if (ctrl.plan.dropSseAfterChunk === step.chunkIndex && step.bubbleIndex === 0 && !ctrl.droppedOnce) {
      ctrl.droppedOnce = true;
      dropActiveSseClients(state);
    }
    if (ctrl.plan.pauseAfterChunk === step.chunkIndex && step.bubbleIndex === 0 && !ctrl.pausedOnce) {
      ctrl.pausedOnce = true;
      pauseTurnInternal(state, ctrl, ctrl.plan.autoResumeMs);
      return;
    }
    runNextTurnStep(state, ctrl);
  }, step.delayMs);
}

function pauseTurnInternal(state: ArenaState, ctrl: TurnController | undefined, autoResumeMs = 0): boolean {
  if (!ctrl || ctrl.turn.status === 'completed') return false;
  ctrl.paused = true;
  if (ctrl.timer) {
    clearTimeout(ctrl.timer);
    state.timers.delete(ctrl.timer);
    ctrl.timer = null;
  }
  ctrl.turn.status = 'paused';
  updateTurnMessagesStatus(state, ctrl.turn.turn_id, 'paused');
  emitEvent(state, 'turn_paused', { turn: ctrl.turn });
  if (autoResumeMs > 0) {
    scheduleTimer(state, () => {
      resumeTurnInternal(state, ctrl.turn.turn_id);
    }, autoResumeMs);
  }
  return true;
}

function resumeTurnInternal(state: ArenaState, turnId: string): boolean {
  const ctrl = state.turnControllers.get(turnId);
  if (!ctrl?.paused) return false;
  ctrl.paused = false;
  ctrl.turn.status = 'streaming';
  updateTurnMessagesStatus(state, turnId, 'streaming');
  emitEvent(state, 'turn_resumed', { turn: ctrl.turn });
  runNextTurnStep(state, ctrl);
  return true;
}

function startChatTurn(state: ArenaState, body: Record<string, unknown>) {
  const prompt = String(body.prompt ?? '').trim();
  const promptKey = `chat:${prompt}`;
  state.stats.chat_submissions += 1;
  checkDuplicateWrite(state, body.request_id, state.inFlightChatPrompts, promptKey);
  state.inFlightChatPrompts.add(promptKey);

  state.turnCounter += 1;
  const turnIndex = state.turnCounter;
  const turnId = `turn-${turnIndex}`;
  const plan = resolveChatScenario(prompt, turnIndex);

  const userMsg = createMessage(state, {
    turnId,
    role: 'user',
    text: prompt,
    status: 'completed',
  });
  const firstAssistant = createMessage(state, {
    turnId,
    role: 'assistant',
    text: '',
    status: 'streaming',
  });
  const turn: ArenaTurn = {
    turn_id: turnId,
    prompt,
    mode: plan.mode,
    status: 'streaming',
    user_message_id: userMsg.message_id,
    message_ids: [firstAssistant.message_id],
    started_at: new Date().toISOString(),
    finished_at: null,
  };
  state.turns.push(turn);
  emitEvent(state, 'turn_started', { turn, user_message: userMsg, assistant_message: firstAssistant });

  const ctrl: TurnController = {
    turn,
    plan,
    promptKey,
    currentMessage: firstAssistant,
    steps: buildTurnSteps(plan),
    index: 0,
    paused: false,
    pausedOnce: false,
    droppedOnce: false,
    cancelled: false,
    timer: null,
  };
  state.turnControllers.set(turnId, ctrl);
  runNextTurnStep(state, ctrl);
  return { ok: true, turn_id: turnId, message_id: firstAssistant.message_id, turn };
}

function materializeJobArtifact(state: ArenaState, job: ArenaJob): ArenaArtifact {
  mkdirSync(state.artifactRoot, { recursive: true });
  const fileName = `${job.job_id}-result.json`;
  const filePath = join(state.artifactRoot, fileName);
  const finishedAt = new Date().toISOString();
  const elapsedMs = Math.max(0, Date.now() - job.started_epoch_ms);
  const contentObj = {
    job_id: job.job_id,
    name: job.name,
    scenario: job.scenario,
    status: 'succeeded',
    configured_duration_ms: job.duration_ms,
    elapsed_ms: elapsedMs,
    records_processed: 128,
    checksum_tag: `VERIFIED_${job.job_id.toUpperCase().replaceAll('-', '_')}`,
    generated_at: finishedAt,
  };
  const buf = Buffer.from(`${JSON.stringify(contentObj, null, 2)}\n`, 'utf8');
  writeFileSync(filePath, buf);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {
    file_name: fileName,
    file_path: filePath,
    size_bytes: buf.byteLength,
    sha256,
    content_type: 'application/json',
    download_url: `/api/jobs/${job.job_id}/artifact`,
    checksum_tag: contentObj.checksum_tag,
  };
}

function submitAsyncJob(state: ArenaState, body: Record<string, unknown>) {
  const plan = resolveJobScenario(body as JobScenarioPayload);
  const jobKey = `job:${plan.name}`;
  state.stats.job_submissions += 1;
  checkDuplicateWrite(state, body.request_id, state.inFlightJobNames, jobKey);
  state.inFlightJobNames.add(jobKey);

  state.jobCounter += 1;
  const jobId = `job-${state.jobCounter}`;
  const job: ArenaJob = {
    job_id: jobId,
    name: plan.name,
    scenario: plan.scenario,
    duration_ms: plan.durationMs,
    status: 'running',
    progress: 0,
    error: null,
    artifact: null,
    started_at: new Date().toISOString(),
    started_epoch_ms: Date.now(),
    finished_at: null,
  };
  state.jobs.push(job);
  emitEvent(state, 'job_updated', { job });

  const handles: NodeJS.Timeout[] = [];
  for (const ms of plan.milestones) {
    const timer = scheduleTimer(state, () => {
      if (job.status === 'cancelled' || job.status === 'failed' || job.status === 'succeeded') return;
      job.progress = ms.progress;
      job.status = ms.status;
      if (ms.dropSse) dropActiveSseClients(state);
      if (ms.status === 'failed') {
        job.error = ms.error || '任务执行失败';
        job.finished_at = new Date().toISOString();
        state.inFlightJobNames.delete(jobKey);
        state.jobTimers.delete(jobId);
      } else if (ms.status === 'succeeded') {
        job.artifact = materializeJobArtifact(state, job);
        job.finished_at = new Date().toISOString();
        state.inFlightJobNames.delete(jobKey);
        state.jobTimers.delete(jobId);
      }
      emitEvent(state, 'job_updated', { job });
    }, ms.atMs);
    handles.push(timer);
  }
  state.jobTimers.set(jobId, { handles, jobKey });
  return { ok: true, job_id: jobId, job };
}

function cancelAsyncJob(state: ArenaState, jobId: string): ArenaJob | null {
  const job = state.jobs.find((item) => item.job_id === jobId);
  if (!job) return null;
  if (job.status === 'running' || job.status === 'queued') {
    const tracked = state.jobTimers.get(jobId);
    for (const h of tracked?.handles ?? []) {
      clearTimeout(h);
      state.timers.delete(h);
    }
    if (tracked?.jobKey) state.inFlightJobNames.delete(tracked.jobKey);
    state.jobTimers.delete(jobId);
    job.status = 'cancelled';
    job.finished_at = new Date().toISOString();
    emitEvent(state, 'job_updated', { job });
  }
  return job;
}

function seedStateIfRequested(state: ArenaState, body: Record<string, unknown>): void {
  if (body?.seed_previous_turn) {
    const text = typeof body.seed_previous_turn === 'string'
      ? body.seed_previous_turn
      : '历史轮次结论：LEGACY_KEYWORD_TOKEN';
    state.turnCounter += 1;
    const turnId = `turn-${state.turnCounter}`;
    const uMsg = createMessage(state, { turnId, role: 'user', text: '历史提问', status: 'completed' });
    const aMsg = createMessage(state, { turnId, role: 'assistant', text, status: 'completed' });
    state.turns.push({
      turn_id: turnId,
      prompt: '历史提问',
      mode: 'stream',
      status: 'completed',
      user_message_id: uMsg.message_id,
      message_ids: [aMsg.message_id],
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    });
  }
  if (body?.seed_completed_job) {
    state.jobCounter += 1;
    const jobId = `job-${state.jobCounter}`;
    const seededJob: ArenaJob = {
      job_id: jobId,
      name: typeof body.seed_completed_job === 'string' ? body.seed_completed_job : '历史已完成批处理',
      scenario: 'standard',
      duration_ms: 100,
      status: 'succeeded',
      progress: 100,
      error: null,
      artifact: null,
      started_at: new Date().toISOString(),
      started_epoch_ms: Date.now() - 100,
      finished_at: new Date().toISOString(),
    };
    seededJob.artifact = materializeJobArtifact(state, seededJob);
    state.jobs.push(seededJob);
  }
}

function resetArenaState(state: ArenaState, body: Record<string, unknown> = {}): void {
  clearAllTimers(state);
  state.seq = 0;
  state.turnCounter = 0;
  state.messageCounter = 0;
  state.jobCounter = 0;
  state.turns = [];
  state.messages = [];
  state.jobs = [];
  state.events = [];
  state.seenRequestIds.clear();
  state.inFlightChatPrompts.clear();
  state.inFlightJobNames.clear();
  state.stats = {
    duplicate_submissions: 0,
    chat_submissions: 0,
    job_submissions: 0,
    sse_connections: state.sseClients.size,
    sse_drops_triggered: 0,
  };
  seedStateIfRequested(state, body);
  emitEvent(state, 'reset', publicSnapshot(state));
}

function handleSseRequest(state: ArenaState, urlObj: URL, req: IncomingMessage, res: ServerResponse): void {
  const cursor = Number.parseInt(urlObj.searchParams.get('cursor') || '0', 10) || 0;
  state.stats.sse_connections += 1;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write(formatSseFrame(state.seq, 'snapshot', publicSnapshot(state)));
  for (const ev of state.events) {
    if (ev.seq > cursor) {
      res.write(formatSseFrame(ev.seq, ev.type, ev.payload));
    }
  }
  state.sseClients.add(res);
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      state.sseClients.delete(res);
    }
  }, 5000);
  req.on('close', () => {
    clearInterval(heartbeat);
    state.sseClients.delete(res);
  });
}

function serveArtifactDownload(state: ArenaState, jobId: string, res: ServerResponse): void {
  const job = state.jobs.find((item) => item.job_id === jobId);
  if (!job?.artifact) {
    sendJson(res, 404, { ok: false, error: '结果文件尚未生成' });
    return;
  }
  const content = readFileSync(job.artifact.file_path);
  res.writeHead(200, {
    'Content-Type': job.artifact.content_type,
    'Content-Length': String(content.byteLength),
    'Content-Disposition': `attachment; filename="${job.artifact.file_name}"`,
    'X-Artifact-Sha256': job.artifact.sha256,
    'Cache-Control': 'no-store',
  });
  res.end(content);
}

async function dispatchPostRoute(
  state: ArenaState,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const body = await readJsonBody(req);
  if (pathname === '/api/reset') {
    resetArenaState(state, body);
    sendJson(res, 200, { ok: true, state: publicSnapshot(state) });
    return true;
  }
  if (pathname === '/api/debug/drop-sse') {
    dropActiveSseClients(state);
    sendJson(res, 200, { ok: true, sse_drops_triggered: state.stats.sse_drops_triggered });
    return true;
  }
  if (pathname === '/api/chat/send') {
    sendJson(res, 200, startChatTurn(state, body));
    return true;
  }
  const chatAction = pathname.match(/^\/api\/chat\/(turn-\d+)\/(pause|resume)$/);
  if (chatAction) {
    const turnId = chatAction[1]!;
    const act = chatAction[2]!;
    const ok = act === 'pause'
      ? pauseTurnInternal(state, state.turnControllers.get(turnId), 0)
      : resumeTurnInternal(state, turnId);
    sendJson(res, ok ? 200 : 409, { ok, turn_id: turnId });
    return true;
  }
  if (pathname === '/api/jobs/submit') {
    sendJson(res, 200, submitAsyncJob(state, body));
    return true;
  }
  const cancelMatch = pathname.match(/^\/api\/jobs\/(job-\d+)\/cancel$/);
  if (cancelMatch) {
    const cancelled = cancelAsyncJob(state, cancelMatch[1]!);
    sendJson(res, cancelled ? 200 : 404, cancelled ? { ok: true, job: cancelled } : { ok: false, error: '未找到任务' });
    return true;
  }
  return false;
}

function dispatchGetRoute(state: ArenaState, urlObj: URL, req: IncomingMessage, res: ServerResponse): boolean {
  const { pathname } = urlObj;
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(INDEX_HTML_PATH, 'utf8'));
    return true;
  }
  if (pathname === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(APP_JS_PATH, 'utf8'));
    return true;
  }
  if (pathname === '/api/events') {
    handleSseRequest(state, urlObj, req, res);
    return true;
  }
  if (pathname === '/api/state') {
    sendJson(res, 200, publicSnapshot(state));
    return true;
  }
  if (pathname === '/api/stats') {
    sendJson(res, 200, publicSnapshot(state).stats);
    return true;
  }
  const artMatch = pathname.match(/^\/api\/jobs\/(job-\d+)\/artifact$/);
  if (artMatch) {
    serveArtifactDownload(state, artMatch[1]!, res);
    return true;
  }
  return false;
}

export interface StartAsyncDemoServerOptions {
  port?: number;
  host?: string;
  artifactDir?: string | null;
}

export async function startAsyncDemoServer({
  port = 8793,
  host = '127.0.0.1',
  artifactDir = null,
}: StartAsyncDemoServerOptions = {}) {
  const ownsArtifactDir = !artifactDir;
  const resolvedArtifactDir = artifactDir || mkdtempSync(join(tmpdir(), 'autoskill-async-demo-'));
  const state = createArenaState(resolvedArtifactDir);

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${host}`);
      const handled = req.method === 'POST'
        ? await dispatchPostRoute(state, urlObj.pathname, req, res)
        : dispatchGetRoute(state, urlObj, req, res);
      if (!handled) sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    port: actualPort,
    url,
    artifactDir: resolvedArtifactDir,
    getState: () => publicSnapshot(state),
    resetState: (seed: Record<string, unknown> = {}) => resetArenaState(state, seed),
    dropSse: () => dropActiveSseClients(state),
    close: async () => {
      clearAllTimers(state);
      dropActiveSseClients(state);
      await new Promise<void>((done) => server.close(() => done()));
      if (ownsArtifactDir) {
        rmSync(resolvedArtifactDir, { recursive: true, force: true });
      }
    },
  };
}

function parseCliPort(argv: string[]): number {
  const idx = argv.indexOf('--port');
  const next = idx !== -1 ? argv[idx + 1] : undefined;
  if (next) {
    const parsed = Number.parseInt(next, 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return 8793;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cliPort = parseCliPort(process.argv.slice(2));
  const started = await startAsyncDemoServer({ port: cliPort });
  process.stdout.write(`async-demo listening on ${started.url}\n`);
}
