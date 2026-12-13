// Private Jev client: one typed choice per request (operation or element), never selectors, text or code.
import * as dataPreferences from './data-preferences.mjs';

const MODEL_RE = /^[a-zA-Z0-9_./-]{1,120}$/;
const RETRY_STATUS = new Set([429, 503, 529]);

let lastStatus = { state: 'idle', at: '', message: '' };

export class JevError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JevError';
    this.code = code;
  }
}

/** Effective configuration, or null when Jev is switched off or has no key/URL. Env values win over saved ones. */
export function config() {
  let saved;
  try {
    saved = dataPreferences.read().jev;
  } catch {
    saved = dataPreferences.jevSetting({});
  }
  if (!saved.enabled) return null;
  const fromEnv = process.env.AUTOSKILL_JEV_URL?.trim();
  const key = fromEnv ? process.env.AUTOSKILL_JEV_API_KEY?.trim() : saved.api_key;
  const url = fromEnv || saved.url;
  if (!key || !url) return null;
  return { key, url, model: saved.model, auto: saved.auto };
}

/** Whether Jev is usable right now: switched on, with a request URL and a key. */
export function available() {
  return config() !== null;
}

export function status() {
  return { ...lastStatus };
}

function remember(state, message = '') {
  lastStatus = { state, at: new Date().toISOString(), message };
}

function validAnswer(answer, criteria) {
  const ids = Object.keys(criteria);
  const probabilities = answer?.probabilities;
  if (answer?.type !== 'choice' || typeof answer.choice !== 'string' || !Object.hasOwn(criteria, answer.choice)
    || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1
    || !probabilities || typeof probabilities !== 'object') return false;
  const keys = Object.keys(probabilities);
  if (keys.length !== ids.length || keys.some((key) => !Object.hasOwn(criteria, key))) return false;
  const values = Object.values(probabilities);
  if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) return false;
  const sumTolerance = Math.max(0.02, ids.length * 5e-4);
  if (Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > sumTolerance) return false;
  const peak = values.reduce((max, value) => (value > max ? value : max), -Infinity);
  return probabilities[answer.choice] >= peak - 1e-6;
}

/**
 * Ask Jev one choice question. `criteria` maps choice ids to descriptions of what each choice means.
 * Returns { choice, confidence, probabilities, model, ms }.
 */
export async function decide({ goal, state, criteria, instructions, timeoutMs = 20000, cfg = config() }) {
  if (!cfg) throw new JevError('disabled', '未启用 Jev：在「回放设置」里打开 Jev 并填写请求地址和密钥');
  if (!MODEL_RE.test(cfg.model)) throw new JevError('config', 'Jev 模型名无效');
  const body = JSON.stringify({ model: cfg.model, state: { goal, browser: state }, questions: { next: { type: 'choice', instructions, criteria } } });
  if (body.includes(cfg.key)) throw new JevError('leak', '请求内容里出现了 Jev 密钥，已拒绝发送');
  const started = performance.now();
  const signal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetch(cfg.url, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
        body,
      });
    } catch (error) {
      const code = error?.cause?.code ?? error?.name ?? 'Error';
      if (attempt === 0 && code !== 'TimeoutError') continue;
      remember('network', `连不上 Jev 服务（${code}）`);
      throw new JevError('network', `连不上 Jev 服务（${code}）`);
    }
    if (RETRY_STATUS.has(response.status) && attempt === 0) {
      await new Promise((done) => setTimeout(done, 600));
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      remember('auth', 'Jev 密钥无效或没有权限');
      throw new JevError('auth', 'Jev 密钥无效或没有权限');
    }
    if (!response.ok) {
      remember('http', `Jev 服务返回 HTTP ${response.status}`);
      throw new JevError('http', `Jev 服务返回 HTTP ${response.status}`);
    }
    let result;
    try {
      result = await response.json();
    } catch {
      result = null;
    }
    const answer = result?.answers?.next;
    if (!validAnswer(answer, criteria) || typeof result.model !== 'string' || !MODEL_RE.test(result.model)) {
      remember('schema', 'Jev 返回格式不对');
      throw new JevError('schema', 'Jev 返回格式不对');
    }
    remember('ok');
    return {
      choice: answer.choice,
      confidence: answer.confidence,
      probabilities: answer.probabilities,
      model: result.model,
      ms: Math.round(performance.now() - started),
    };
  }
  remember('http', 'Jev 服务暂时不可用');
  throw new JevError('http', 'Jev 服务暂时不可用');
}
