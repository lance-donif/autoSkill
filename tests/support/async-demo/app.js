// Frontend SSE + automatic cursor reconnect + polling reconciliation for async-demo workbench.

const uiState = {
  cursor: 0,
  sseConnected: false,
  reconnecting: false,
  turns: [],
  messages: [],
  jobs: [],
  stats: { duplicate_submissions: 0 },
  eventSource: null,
};

const els = {
  sseStatus: document.querySelector('#sse-status'),
  dupCounter: document.querySelector('#dup-counter'),
  chatStatus: document.querySelector('#chat-status'),
  chatInput: document.querySelector('#chat-input'),
  chatSendBtn: document.querySelector('#chat-send-btn'),
  chatPauseBtn: document.querySelector('#chat-pause-btn'),
  chatResumeBtn: document.querySelector('#chat-resume-btn'),
  chatMessages: document.querySelector('#chat-messages'),
  jobNameInput: document.querySelector('#job-name-input'),
  jobScenarioSelect: document.querySelector('#job-scenario-select'),
  jobDurationInput: document.querySelector('#job-duration-input'),
  jobSubmitBtn: document.querySelector('#job-submit-btn'),
  jobList: document.querySelector('#job-list'),
  artifactPreview: document.querySelector('#artifact-preview'),
};

function setSseBadge(status) {
  els.sseStatus.dataset.sseStatus = status;
  els.sseStatus.textContent = status === 'connected' ? 'SSE 已连接' : 'SSE 重连同步中';
}

function activeTurn() {
  for (let i = uiState.turns.length - 1; i >= 0; i -= 1) {
    const t = uiState.turns[i];
    if (t.status === 'streaming' || t.status === 'paused') return t;
  }
  return uiState.turns.at(-1) ?? null;
}

function renderChatStatus() {
  const current = activeTurn();
  if (!current) {
    els.chatStatus.dataset.turnStatus = 'idle';
    els.chatStatus.setAttribute('aria-busy', 'false');
    els.chatStatus.textContent = '当前对话状态: 空闲';
    return;
  }
  const effectiveStatus = uiState.reconnecting && current.status !== 'completed'
    ? 'reconnecting'
    : current.status;
  const isBusy = effectiveStatus === 'streaming' || effectiveStatus === 'paused' || effectiveStatus === 'reconnecting';
  els.chatStatus.dataset.turnStatus = effectiveStatus;
  els.chatStatus.setAttribute('aria-busy', isBusy ? 'true' : 'false');
  els.chatStatus.textContent = `当前轮次: ${current.turn_id} | 状态: ${effectiveStatus}`;
}

function renderMessages() {
  els.chatMessages.replaceChildren();
  for (const msg of uiState.messages) {
    const card = document.createElement('article');
    card.className = 'msg-card';
    card.dataset.cardRole = msg.role;

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${msg.role === 'assistant' ? 'AI 回复' : '用户'} · ${msg.turn_id} · ${msg.message_id} · ${msg.status}`;

    const body = document.createElement('div');
    body.className = 'msg-body';
    body.dataset.role = msg.role;
    body.dataset.messageRole = msg.role;
    body.dataset.messageId = msg.message_id;
    body.dataset.turnId = msg.turn_id;
    body.dataset.turnStatus = msg.status;
    body.dataset.testid = `msg-text-${msg.message_id}`;
    if (msg.role === 'assistant') body.classList.add('assistant-message');
    body.textContent = msg.text;

    card.append(meta, body);
    els.chatMessages.append(card);
  }
}

async function previewArtifact(downloadUrl) {
  const resp = await fetch(downloadUrl, { cache: 'no-store' });
  const text = await resp.text();
  els.artifactPreview.hidden = false;
  els.artifactPreview.textContent = text.trim();
}

function buildArtifactNode(job) {
  const box = document.createElement('div');
  box.className = 'artifact-box';
  box.dataset.jobArtifact = job.artifact.file_name;

  const link = document.createElement('a');
  link.href = job.artifact.download_url;
  link.download = job.artifact.file_name;
  link.dataset.testid = 'job-artifact-link';
  link.textContent = `下载结果文件 (${job.artifact.file_name})`;

  const info = document.createElement('div');
  info.textContent = `字节: ${job.artifact.size_bytes} | SHA256: ${job.artifact.sha256.slice(0, 16)} | 标记: ${job.artifact.checksum_tag}`;

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'secondary';
  previewBtn.textContent = '校验结果文件';
  previewBtn.addEventListener('click', () => {
    previewArtifact(job.artifact.download_url);
  });

  box.append(link, info, previewBtn);
  return box;
}

function renderJobs() {
  els.jobList.replaceChildren();
  for (const job of uiState.jobs) {
    const card = document.createElement('article');
    card.className = 'job-card';
    card.dataset.jobId = job.job_id;
    card.dataset.jobStatus = job.status;
    card.dataset.jobProgress = String(job.progress);

    const header = document.createElement('div');
    header.textContent = `${job.job_id} · ${job.name} · 状态: ${job.status} · 进度: ${job.progress}%`;
    card.append(header);

    if (job.error) {
      const errNode = document.createElement('div');
      errNode.dataset.testid = `job-error-${job.job_id}`;
      errNode.textContent = `错误: ${job.error}`;
      card.append(errNode);
    }

    if (job.status === 'running' || job.status === 'queued') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'secondary';
      cancelBtn.textContent = '取消任务';
      cancelBtn.addEventListener('click', async () => {
        await fetch(`/api/jobs/${job.job_id}/cancel`, { method: 'POST' });
        await syncFullState();
      });
      card.append(cancelBtn);
    }

    if (job.artifact) {
      card.append(buildArtifactNode(job));
    }
    els.jobList.append(card);
  }
}

function renderAll() {
  els.dupCounter.textContent = `重复提交: ${uiState.stats.duplicate_submissions ?? 0}`;
  renderChatStatus();
  renderMessages();
  renderJobs();
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (typeof snap.seq === 'number' && snap.seq > uiState.cursor) {
    uiState.cursor = snap.seq;
  }
  uiState.turns = Array.isArray(snap.turns) ? snap.turns : uiState.turns;
  uiState.messages = Array.isArray(snap.messages) ? snap.messages : uiState.messages;
  uiState.jobs = Array.isArray(snap.jobs) ? snap.jobs : uiState.jobs;
  if (snap.stats) uiState.stats = snap.stats;
  renderAll();
}

async function syncFullState() {
  try {
    const resp = await fetch('/api/state', { cache: 'no-store' });
    if (!resp.ok) return;
    const snap = await resp.json();
    applySnapshot(snap);
  } catch {
    // Polling fallback retries on next tick.
  }
}

function upsertById(list, item, key) {
  const idx = list.findIndex((entry) => entry[key] === item[key]);
  if (idx === -1) list.push(item);
  else list[idx] = item;
}

const EVENT_HANDLERS = {
  turn_started: (payload) => {
    upsertById(uiState.turns, payload.turn, 'turn_id');
    upsertById(uiState.messages, payload.user_message, 'message_id');
    upsertById(uiState.messages, payload.assistant_message, 'message_id');
  },
  message_appended: (payload) => {
    upsertById(uiState.turns, payload.turn, 'turn_id');
    upsertById(uiState.messages, payload.message, 'message_id');
  },
  turn_chunk: (payload) => {
    const msg = uiState.messages.find((m) => m.message_id === payload.message_id);
    if (!msg) {
      syncFullState();
      return;
    }
    msg.text = payload.text;
    msg.status = payload.status;
  },
  turn_paused: (payload) => applyTurnStatusPayload(payload.turn),
  turn_resumed: (payload) => applyTurnStatusPayload(payload.turn),
  job_updated: (payload) => upsertById(uiState.jobs, payload.job, 'job_id'),
};

function applyTurnStatusPayload(turn) {
  upsertById(uiState.turns, turn, 'turn_id');
  for (const m of uiState.messages) {
    if (m.turn_id === turn.turn_id && m.role === 'assistant') m.status = turn.status;
  }
}

function handleEventPayload(envelope) {
  if (!envelope || typeof envelope !== 'object') return;
  if (typeof envelope.seq === 'number' && envelope.seq > uiState.cursor) {
    uiState.cursor = envelope.seq;
  }
  const { type, payload } = envelope;
  if (type === 'snapshot' || type === 'reset') {
    applySnapshot(payload);
    return;
  }
  if (type === 'turn_completed') {
    applySnapshot(payload.snapshot);
    return;
  }
  const fn = EVENT_HANDLERS[type];
  if (fn) fn(payload);
  renderAll();
}

function connectSse() {
  if (uiState.eventSource) {
    uiState.eventSource.close();
    uiState.eventSource = null;
  }
  const es = new EventSource(`/api/events?cursor=${uiState.cursor}`);
  uiState.eventSource = es;

  es.addEventListener('open', () => {
    uiState.sseConnected = true;
    uiState.reconnecting = false;
    setSseBadge('connected');
    syncFullState();
  });

  const eventTypes = [
    'snapshot',
    'reset',
    'turn_started',
    'message_appended',
    'turn_chunk',
    'turn_paused',
    'turn_resumed',
    'turn_completed',
    'job_updated',
  ];
  for (const evName of eventTypes) {
    es.addEventListener(evName, (event) => {
      try {
        handleEventPayload(JSON.parse(event.data));
      } catch {
        syncFullState();
      }
    });
  }

  es.addEventListener('error', () => {
    uiState.sseConnected = false;
    uiState.reconnecting = true;
    setSseBadge('reconnecting');
    renderChatStatus();
    es.close();
    setTimeout(() => {
      syncFullState().finally(() => connectSse());
    }, 180);
  });
}

els.chatSendBtn.addEventListener('click', async () => {
  const prompt = els.chatInput.value.trim();
  if (!prompt) return;
  els.chatInput.value = '';
  await fetch('/api/chat/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  await syncFullState();
});

els.chatPauseBtn.addEventListener('click', async () => {
  const current = activeTurn();
  if (!current) return;
  await fetch(`/api/chat/${current.turn_id}/pause`, { method: 'POST' });
  await syncFullState();
});

els.chatResumeBtn.addEventListener('click', async () => {
  const current = activeTurn();
  if (!current) return;
  await fetch(`/api/chat/${current.turn_id}/resume`, { method: 'POST' });
  await syncFullState();
});

els.jobSubmitBtn.addEventListener('click', async () => {
  const name = els.jobNameInput.value.trim() || '离线批处理任务';
  const scenario = els.jobScenarioSelect.value;
  const rawDur = els.jobDurationInput.value.trim();
  const payload = {
    name,
    scenario,
    ...(rawDur ? { duration_ms: Number(rawDur) } : {}),
  };
  await fetch('/api/jobs/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await syncFullState();
});

setInterval(() => {
  const hasActiveWork = uiState.reconnecting
    || uiState.turns.some((t) => t.status === 'streaming' || t.status === 'paused')
    || uiState.jobs.some((j) => j.status === 'running' || j.status === 'queued');
  if (hasActiveWork) syncFullState();
}, 400);

await syncFullState();
connectSse();
