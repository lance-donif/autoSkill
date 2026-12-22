// Pure leaf primitives shared by browser-draft.mts and recorder/session-*.mts.
import { textOrEmpty } from '../core/text.mts';
import { isRecord } from '../files.mts';

type JsonRecord = Record<string, unknown>;

export interface RecordErrorOptions {
  code?: string;
  details?: JsonRecord | null;
}

export class RecordError extends Error {
  code: string;
  details: JsonRecord;

  constructor(message: string, { code = 'validation_error', details = null }: RecordErrorOptions = {}) {
    super(message);
    this.name = 'RecordError';
    this.code = code;
    this.details = details ?? {};
  }
}

export interface SnapshotArgsObject {
  interactive?: boolean;
  compact?: boolean;
  urls?: boolean;
  delta?: boolean;
  full?: boolean;
  partial?: boolean;
  depth?: number | string | null;
  selector?: string | null;
  grep?: string | boolean | null;
  context?: number | string | null;
  offset?: number | string | null;
  limit?: number | string | null;
}

export interface ParsedSnapshotArgs {
  argv: string[];
  interactive: boolean;
  compact: boolean;
  urls: boolean;
  delta: boolean;
  full: boolean;
  partial: boolean;
  depth: number | null;
  selector: string | null;
  grep: string | null;
  context: number;
  offset: number | null;
  limit: number | null;
}

export function parseSnapshotPositiveInt(raw: unknown, label: string, noun = '深度'): number {
  const text = textOrEmpty(raw).trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new RecordError(`snapshot ${label} 需要正整数${noun}`);
  }
  return parsed;
}

export function parseSnapshotNonNegInt(raw: unknown, label: string): number {
  const text = textOrEmpty(raw).trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed < 0) {
    throw new RecordError(`snapshot ${label} 需要非负整数`);
  }
  return parsed;
}

export function parseSnapshotSelector(raw: unknown, label: string): string {
  const trimmed = textOrEmpty(raw).trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空 CSS 选择器`);
  return trimmed;
}

export function parseSnapshotGrep(raw: unknown, label = '--grep'): string {
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  return trimmed;
}

export function parseSnapshotArgs(input: boolean | readonly unknown[] | SnapshotArgsObject = true): ParsedSnapshotArgs {
  let spec: SnapshotArgsObject = {};
  if (typeof input === 'boolean') {
    spec = { interactive: input };
  } else if (Array.isArray(input)) {
    let explicitInteractive = false;
    let sawAll = false;
    for (let idx = 0; idx < input.length; idx += 1) {
      const tok = String(input[idx]);
      if (tok === '--all') {
        spec.interactive = false;
        sawAll = true;
      }
      else if (tok === '-i' || tok === '--interactive') {
        spec.interactive = true;
        explicitInteractive = true;
      }
      else if (tok === '-c' || tok === '--compact') spec.compact = true;
      else if (tok === '-u' || tok === '--urls') spec.urls = true;
      else if (tok === '--delta') spec.delta = true;
      else if (tok === '--full') spec.full = true;
      else if (tok === '-d' || tok === '--depth' || tok.startsWith('--depth=')) {
        spec.depth = parseSnapshotPositiveInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '-d/--depth', '深度');
      } else if (tok === '-s' || tok === '--selector' || tok.startsWith('--selector=')) {
        spec.selector = parseSnapshotSelector(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '-s/--selector');
      } else if (tok === '--grep' || tok.startsWith('--grep=')) {
        spec.grep = parseSnapshotGrep(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--grep');
      } else if (tok === '--context' || tok === '-C' || tok.startsWith('--context=') || tok.startsWith('-C=')) {
        spec.context = parseSnapshotNonNegInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--context/-C');
      } else if (tok === '--offset' || tok.startsWith('--offset=')) {
        spec.offset = parseSnapshotNonNegInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--offset');
      } else if (tok === '--limit' || tok.startsWith('--limit=')) {
        spec.limit = parseSnapshotPositiveInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--limit', '行数');
      } else {
        throw new RecordError(`未知 snapshot 参数 ${tok}；支持 -i -c --all -u -d <n> -s <selector> --delta --full --grep <pattern> --context/-C <n> --offset <n> --limit <n>`);
      }
    }
    if (spec.compact && !explicitInteractive && !sawAll) spec.interactive = false;
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    spec = { ...(input as SnapshotArgsObject) };
    if (spec.depth !== undefined && spec.depth !== null) spec.depth = parseSnapshotPositiveInt(spec.depth, 'depth', '深度');
    if (spec.selector !== undefined && spec.selector !== null) spec.selector = parseSnapshotSelector(spec.selector, 'selector');
    if (spec.grep !== undefined && spec.grep !== null) spec.grep = parseSnapshotGrep(spec.grep, '--grep');
    if (spec.context !== undefined && spec.context !== null) spec.context = parseSnapshotNonNegInt(spec.context, '--context');
    if (spec.offset !== undefined && spec.offset !== null) spec.offset = parseSnapshotNonNegInt(spec.offset, '--offset');
    if (spec.limit !== undefined && spec.limit !== null) spec.limit = parseSnapshotPositiveInt(spec.limit, '--limit', '行数');
  }
  const compact = Boolean(spec.compact);
  const interactive = Object.hasOwn(spec, 'interactive') ? Boolean(spec.interactive) : !compact;
  const urls = Boolean(spec.urls);
  const delta = Boolean(spec.delta);
  const depth = typeof spec.depth === 'number' ? spec.depth : null;
  const selector = typeof spec.selector === 'string' ? spec.selector : null;
  const grep = typeof spec.grep === 'string' ? spec.grep : null;
  const context = typeof spec.context === 'number' ? spec.context : 0;
  const offset = typeof spec.offset === 'number' ? spec.offset : null;
  const limit = typeof spec.limit === 'number' ? spec.limit : null;
  const partial = Boolean(spec.partial || grep !== null || offset !== null || limit !== null);
  const full = partial ? false : Boolean(spec.full);
  const argv = ['snapshot'];
  if (interactive) argv.push('-i');
  if (compact) argv.push('-c');
  if (urls) argv.push('-u');
  if (depth !== null) argv.push('-d', String(depth));
  if (selector !== null) argv.push('-s', selector);
  if (delta) argv.push('--delta');
  if (full) argv.push('--full');
  if (grep !== null) argv.push('--grep', grep);
  if (context > 0) argv.push('--context', String(context));
  if (offset !== null) argv.push('--offset', String(offset));
  if (limit !== null) argv.push('--limit', String(limit));
  return { argv, interactive, compact, urls, delta, full, partial, depth, selector, grep, context, offset, limit };
}

function normalizeIncomingRefs<RefT>(refs: unknown): Record<string, RefT> {
  if (!isRecord(refs)) return {};
  const normalized: Record<string, RefT> = {};
  for (const [key, val] of Object.entries(refs)) {
    normalized[String(key).replace(/^@/, '')] = val as RefT;
  }
  return normalized;
}

export function mergeDeltaRefs<RefT = Record<string, unknown>>(
  rec: { refs?: Record<string, RefT> },
  data: JsonRecord | null | undefined,
  parsed: Partial<ParsedSnapshotArgs> = {},
): Record<string, RefT> {
  const incoming = normalizeIncomingRefs<RefT>(data?.refs);
  if (data?.unchanged === true && !Object.keys(incoming).length) {
    rec.refs = rec.refs && typeof rec.refs === 'object' ? rec.refs : {};
    return rec.refs;
  }
  const isPartial = Boolean(parsed?.partial || data?.partial);
  const isScoped = Boolean(parsed?.delta || parsed?.selector || isPartial);
  if (!isScoped || (!isPartial && (parsed?.full || data?.full === true))) {
    rec.refs = incoming;
    return rec.refs;
  }
  const merged: Record<string, RefT> = { ...rec.refs };
  const removed = Array.isArray(data?.removedRefs)
    ? data.removedRefs
    : (Array.isArray(data?.removed_refs) ? data.removed_refs : []);
  for (const key of removed) {
    Reflect.deleteProperty(merged, String(key).replace(/^@/, ''));
  }
  Object.assign(merged, incoming);
  rec.refs = merged;
  return rec.refs;
}

export interface CompactableStep {
  action?: string;
  assertion?: unknown;
  recording_result?: { passed?: unknown } | null;
  passed?: unknown;
  context?: unknown;
  locators?: unknown[];
  selector?: string;
  target?: string;
  url?: string;
  tabs?: unknown;
}

export function normUrl(url: string): string {
  const cleaned = (url || '').split('#', 1)[0]?.replace(/\/+$/, '') ?? '';
  return cleaned || ((url || '').trim().startsWith('/') ? '/' : '');
}

export function stepPassed(step: CompactableStep): boolean | null {
  if (!step.assertion) return null;
  if (step.recording_result && typeof step.recording_result === 'object' && Object.hasOwn(step.recording_result, 'passed')) {
    return Boolean(step.recording_result.passed);
  }
  return Object.hasOwn(step, 'passed') ? Boolean(step.passed) : true;
}

export function fillTargetSignature(step: CompactableStep): string | null {
  if (step?.action !== 'fill') return null;
  const ctx = JSON.stringify(step.context ?? []);
  if (Array.isArray(step.locators) && step.locators.length > 0) return `loc:${ctx}:${JSON.stringify(step.locators)}`;
  if (!Array.isArray(step.locators) || step.locators.length === 0) {
    if (typeof step.selector === 'string' && step.selector.trim()) return `sel:${ctx}:${step.selector.trim()}`;
    if (typeof step.target === 'string' && step.target.trim()) return `tgt:${ctx}:${step.target.trim()}`;
  }
  return null;
}

export function compactReplaySteps<StepT extends CompactableStep>(
  rec: { steps?: StepT[]; start_url?: string | null; approved_entry?: string | null },
): StepT[] {
  let steps = [...(rec.steps ?? [])];
  if (!steps.length) return steps;
  const startRel = normUrl(rec.start_url ?? '');
  const approved = normUrl(rec.approved_entry ?? '');
  const writeActions = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'captcha', 'upload', 'dialog']);
  let lastResetIdx = -1;
  let seenPassingCheck = false;
  let seenWriteAction = false;
  steps.forEach((step, idx) => {
    if (stepPassed(step) === true) seenPassingCheck = true;
    if (step.action && writeActions.has(step.action)) seenWriteAction = true;
    if (!seenPassingCheck && !seenWriteAction && (step.action === 'goto' || step.action === 'open')) {
      const tgt = normUrl(step.url ?? '');
      if (tgt && (tgt === startRel || tgt === approved)) lastResetIdx = idx;
    }
  });
  if (lastResetIdx >= 0 && lastResetIdx + 1 < steps.length) steps = steps.slice(lastResetIdx + 1);
  if (steps.some((step) => stepPassed(step) === true)) steps = steps.filter((step) => stepPassed(step) !== false);
  const compacted: StepT[] = [];
  for (const step of steps) {
    const prev = compacted.at(-1);
    if (prev) {
      const prevFill = fillTargetSignature(prev);
      if (prevFill !== null && prevFill === fillTargetSignature(step)) {
        compacted[compacted.length - 1] = step;
        continue;
      }
      if ((prev.action === 'goto' || prev.action === 'open') && (step.action === 'goto' || step.action === 'open') && !prev.tabs && !step.tabs) {
        const prevUrl = normUrl(prev.url ?? '');
        if (prevUrl && prevUrl === normUrl(step.url ?? '')) {
          compacted[compacted.length - 1] = step;
          continue;
        }
      }
    }
    compacted.push(step);
  }
  return compacted;
}
