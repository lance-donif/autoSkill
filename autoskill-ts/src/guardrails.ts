export interface ProbeState {
  url: string;
  matched: boolean;
  misses: string[];
}

export interface RecordedStep {
  action?: string;
  assertion?: string;
  target?: string;
  url?: string;
  value?: string;
  expected?: string;
  passed?: boolean;
  recording_result?: { passed?: boolean };
}

export function normalizeUrl(url: string): string {
  const cleaned = (url || '').split('#', 1)[0].replace(/\/+$/, '');
  return cleaned || ((url || '').trim().startsWith('/') ? '/' : '');
}

export function normalizeTarget(raw: string): string {
  const val = (raw || '').trim();
  if (!val) throw new Error('目标不能为空');
  if (/^[@#./\[]/.test(val) || val.includes('=')) return val;
  if (/^(body|html|main|article|form|table|h[1-6]|button|input|a|svg)$/i.test(val)) return val;
  if (/[^\x00-\x7F]/.test(val) || val.includes(' ')) return `text=${val}`;
  return val;
}

export function assertValidPressKey(key: string): string {
  const val = (key || '').trim();
  if (!val || val.includes(' ') || val.startsWith('@')) {
    throw new Error(`press 只接受单个按键名（如 Enter），不能传 '${key}'`);
  }
  return val;
}

export function assertValidCheckTarget(target: string): string {
  const val = (target || '').trim();
  if (!val) throw new Error('断言缺少目标选择器，例如 body、#content 或 @e5');
  if (!val.startsWith('@') && !val.includes('=') && (/[^\x00-\x7F]/.test(val) || (val.includes(' ') && !/[#.>[\]:]/.test(val)))) {
    throw new Error(`目标 '${val}' 不是有效元素选择器；核对页面正文请用 target='body'`);
  }
  return val;
}

export function checkProbeGuard(lastProbe: ProbeState | null | undefined, currentUrl: string, approvedEntry = ''): void {
  if (!lastProbe || lastProbe.matched) return;
  if (normalizeUrl(lastProbe.url) === normalizeUrl(currentUrl)) {
    const back = approvedEntry ? ` 或返回授权入口 ${approvedEntry}` : '';
    throw new Error(`当前页经 probe 核对未命中 [${lastProbe.misses.join(', ')}]，请换候选链接${back}，不要在未命中页面写入正式断言`);
  }
}

function stepPassed(step: RecordedStep): boolean | null {
  if (!step.assertion) return null;
  if (step.recording_result && typeof step.recording_result.passed === 'boolean') return step.recording_result.passed;
  if (typeof step.passed === 'boolean') return step.passed;
  return true;
}

const WRITE_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'captcha']);

export function compactReplaySteps(steps: RecordedStep[], startUrl = '/', approvedEntry = ''): RecordedStep[] {
  let out = [...steps];
  if (!out.length) return out;
  const startNorm = normalizeUrl(startUrl);
  const entryNorm = normalizeUrl(approvedEntry);

  let lastResetIdx = -1;
  let seenPassingCheck = false;
  let seenWriteAction = false;
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    if (stepPassed(s) === true) seenPassingCheck = true;
    if (s.action && WRITE_ACTIONS.has(s.action)) seenWriteAction = true;
    if (!seenPassingCheck && !seenWriteAction && (s.action === 'goto' || s.action === 'open')) {
      const targetNorm = normalizeUrl(s.url || '');
      if (targetNorm && (targetNorm === startNorm || targetNorm === entryNorm)) {
        lastResetIdx = i;
      }
    }
  }
  if (lastResetIdx >= 0 && lastResetIdx + 1 < out.length) {
    out = out.slice(lastResetIdx + 1);
  }
  const hasPassingCheck = out.some((s) => stepPassed(s) === true);
  if (hasPassingCheck) {
    out = out.filter((s) => stepPassed(s) !== false);
  }
  return out;
}

export function lintCaseSource(source: string, filename: string): string[] {
  const errors: string[] = [];
  const lines = source.split(/\r?\n/);
  let hasTestFn = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/export\s+async\s+function\s+test_\w+\s*\(\s*ctx/.test(line)) {
      hasTestFn = true;
    }
    const urlMatch = line.match(/["'`](https?:\/\/[^"'`]+)["'`]/);
    if (urlMatch && !line.trim().startsWith('//')) {
      errors.push(`${filename}:${i + 1}: hardcoded URL '${urlMatch[1].slice(0, 40)}'; use ctx.uiUrl()/ctx.apiUrl()`);
    }
    if (/\bassert\s*\(\s*true\s*\)/.test(line)) {
      errors.push(`${filename}:${i + 1}: trivial assert(true) forbidden`);
    }
  }
  if (!hasTestFn) {
    errors.push(`${filename}: missing 'export async function test_*(ctx)'`);
  }
  if (!/export\s+const\s+meta\s*=/.test(source)) {
    errors.push(`${filename}: missing 'export const meta = { id, module, priority, title, expected }'`);
  }
  return errors;
}
