import { textOrEmpty } from '../core/text.mts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { shortSha256 } from '../files.mts';

export const LOCATOR_KINDS = ['testid', 'role', 'label', 'placeholder', 'text', 'css', 'xpath'];

export const CONTRACT_ASSERTION_KINDS = [
  'appears',
  'disappears',
  'changed',
  'transition',
  'persisted',
  'count',
  'delta',
  'response',
  'task_completed',
  'reply_completed',
];

export const CONTRACT_ASSERTIONS = {
  appears: [false, []],
  disappears: [false, []],
  changed: [true, []],
  transition: [false, []],
  persisted: [false, []],
  count: [false, []],
  delta: [true, []],
  response: [false, []],
  task_completed: [false, []],
  reply_completed: [false, []],
};

// Each entry is [needs a target, required field names].
export const ACTIONS = {
  goto: [false, ['url']],
  reload: [false, []],
  tab_new: [false, ['tab', 'url']],
  tab_switch: [false, ['tab']],
  tab_close: [false, ['tab', 'active']],
  tab_sync: [false, ['tabs']],
  fill: [true, ['value']],
  type: [true, ['value']],
  click: [true, []],
  drag: [true, ['destination']],
  dblclick: [true, []],
  hover: [true, []],
  press: [false, ['key']],
  check: [true, []],
  uncheck: [true, []],
  select: [true, ['value']],
  wait_visible: [true, []],
  wait_hidden: [true, []],
  captcha: [true, ['image']],
  upload: [true, ['files']],
  dialog: [false, ['response']],
  frame_enter: [true, []],
  frame_exit: [false, []],
  ai_begin: [false, ['reply_selector']],
  wait_ai_idle: [false, []],
};
export const ASSERTIONS = {
  ...CONTRACT_ASSERTIONS,
  reply_contains: [false, ['expected']],
  reply_equals: [false, ['expected']],
  reply_json: [false, ['expected']],
  visible: [true, []],
  hidden: [true, []],
  enabled: [true, []],
  disabled: [true, []],
  count: [true, ['expected']],
  min_count: [true, ['expected']],
  text: [true, ['expected']],
  contains: [true, ['expected']],
  not_contains: [true, ['expected']],
  value: [true, ['expected']],
  checked: [true, []],
  attribute: [true, ['attribute', 'expected']],
  url: [false, ['expected']],
  url_contains: [false, ['expected']],
  title: [false, ['expected']],
  table_sum_equals: [true, ['summary_target']],
  formula_equals: [true, ['expression']],
};
export const ACTION_NAMES = {
  goto: '打开', reload: '刷新页面', fill: '输入', type: '逐字输入', click: '点击',
  drag: '拖拽', dblclick: '双击', hover: '悬停', press: '按键', check: '勾选', uncheck: '取消勾选',
  select: '选择', wait_visible: '等待出现', wait_hidden: '等待消失', tab_new: '新建标签页',
  tab_switch: '切换标签页', tab_close: '关闭标签页', tab_sync: '跟随新窗口或关闭返回', captcha: '识别验证码并填入',
  upload: '上传文件', dialog: '处理弹窗',
  frame_enter: '进入 iframe', frame_exit: '离开 iframe', ai_begin: '记录本轮起点', wait_ai_idle: '等待 AI 回复完成',
};
export const ASSERTION_NAMES = {
  appears: '新出现', disappears: '消失', changed: '发生变化', transition: '状态跃迁', persisted: '刷新后仍保持',
  delta: '数量变化为', response: '接口业务响应通过', task_completed: '异步长任务完成', reply_completed: '本轮回复完成',
  reply_contains: '本轮回复包含', reply_equals: '本轮回复等于', reply_json: '本轮 JSON 包含',
  visible: '可见', hidden: '不可见', enabled: '可用', disabled: '禁用', count: '数量为', min_count: '数量至少为', text: '文本为', contains: '文本包含', not_contains: '文本不包含',
  value: '输入值为', checked: '勾选状态为', attribute: '属性', url: '地址为', url_contains: '地址包含', title: '页面标题为',
  table_sum_equals: '明细累加等于汇总', formula_equals: '公式计算等于',
};
export const LOCATOR_LABELS = { testid: '测试标识', label: '标签', placeholder: '占位提示', text: '文字', css: '选择器', xpath: 'XPath' };
export const RAND = '{{RAND}}';
const BUILTIN_DYNAMIC_RE = /^(timestamp|timestamp_ms|random(?::(\d+))?|uuid|run_seq|(?:random|timestamp|timestamp_ms|uuid)_head:\d+)$/;
// The first N characters of a builtin value: what a page shows when it cuts a generated name short.
const BUILTIN_HEAD_RE = /^(random|timestamp|timestamp_ms|uuid)_head:(\d+)$/;
export const VARIABLE = /\{\{([A-Za-z_][A-Za-z0-9_:]*)\}\}/g;
const SHORTHAND_ROLES = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);

type UnknownRecord = Record<string, unknown>;
type StepTable = Record<string, readonly [boolean, readonly string[]]>;

interface BuiltinVariables {
  timestamp: string;
  timestamp_ms: string;
  random: string;
  uuid: string;
  run_seq: string;
  resolve: (name: string) => string | null;
  [key: string]: unknown;
}

interface ExpansionStore {
  builtins?: BuiltinVariables;
  token?: unknown;
  variables?: UnknownRecord | null;
}

function createBuiltinVariables(seq: unknown = 1, seed: unknown = null): BuiltinVariables {
  const nowMs = Date.now();
  const randHex = (len = 6): string => randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
  const persisted = isObject(seed) && isNonemptyString(seed.uuid) && isNonemptyString(seed.timestamp_ms) ? seed : null;
  const cache: Record<string, string> = {
    timestamp: persisted && isNonemptyString(persisted.timestamp) ? persisted.timestamp : String(Math.floor(nowMs / 1000)),
    timestamp_ms: persisted ? String(persisted.timestamp_ms) : String(nowMs),
    random: persisted && isNonemptyString(persisted.random) ? persisted.random : randHex(6),
    uuid: persisted ? String(persisted.uuid) : randomUUID(),
    run_seq: persisted && isNonemptyString(persisted.run_seq) ? persisted.run_seq : String(seq),
  };
  if (persisted) {
    for (const [key, val] of Object.entries(persisted)) {
      if (/^random:\d+$/.test(key) && isNonemptyString(val)) cache[key] = val;
    }
  }
  return {
    timestamp: cache.timestamp ?? '',
    timestamp_ms: cache.timestamp_ms ?? '',
    random: cache.random ?? '',
    uuid: cache.uuid ?? '',
    run_seq: cache.run_seq ?? '',
    ...cache,
    resolve(name: string): string | null {
      if (Object.hasOwn(cache, name)) return cache[name] ?? null;
      const head = BUILTIN_HEAD_RE.exec(name);
      if (head && head[1] && head[2]) return (cache[head[1]] ?? '').slice(0, Number.parseInt(head[2], 10));
      const match = /^random:(\d+)$/.exec(name);
      if (!match || !match[1]) return null;
      const len = Math.max(1, Math.min(32, Number.parseInt(match[1], 10)));
      cache[name] = persisted
        ? shortSha256(`${String(persisted.uuid)}:${name}`, len)
        : randHex(len);
      return cache[name] ?? null;
    },
  };
}

class ValueError extends Error { override name = 'ValueError'; }
class PermissionError extends Error { override name = 'PermissionError'; }
class AttributeError extends Error { override name = 'AttributeError'; }
class KeyError extends Error { override name = 'KeyError'; }

const isObject = (value: unknown): value is UnknownRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonemptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
const strip = (value: string): string => value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, '');
const expansion = new AsyncLocalStorage<ExpansionStore>();

function typeName(value: unknown): string {
  if (value == null) return 'NoneType';
  if (Array.isArray(value)) return 'list';
  if (isObject(value)) return 'dict';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  return typeof value === 'string' ? 'str' : typeof value;
}

function requireHashable(value: unknown): void {
  if (value !== null && typeof value === 'object') throw new TypeError(`unhashable type: '${typeName(value)}'`);
}

function get(object: unknown, key: unknown, fallback: unknown = null): unknown {
  if (!isObject(object)) throw new AttributeError(`'${typeName(object)}' object has no attribute 'get'`);
  requireHashable(key);
  const prop = key as PropertyKey;
  return Object.hasOwn(object, prop) ? object[String(prop)] : fallback;
}

function startsWith(value: unknown, prefix: string): boolean {
  if (typeof value !== 'string') throw new AttributeError(`'${typeName(value)}' object has no attribute 'startswith'`);
  return value.startsWith(prefix);
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value) || Number.isNaN(value);
}

function quoted(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/[\p{C}\p{Z}\\'"]/gu, (char: string) => {
    if (char === quote || char === '\\') return '\\' + char;
    if (char === '\t') return '\\t';
    if (char === '\n') return '\\n';
    if (char === '\r') return '\\r';
    if (char === ' ' || char === '"' || char === "'") return char;
    const point = char.codePointAt(0) ?? 0;
    if (point < 256) return '\\x' + point.toString(16).padStart(2, '0');
    if (point < 65536) return '\\u' + point.toString(16).padStart(4, '0');
    return '\\U' + point.toString(16).padStart(8, '0');
  });
  return quote + escaped + quote;
}

// Use the legacy interpolation text for extracted JSON, including nested values.
function display(value: unknown, nested = false): string {
  if (value == null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'string') return nested ? quoted(value) : value;
  if (Array.isArray(value)) return '[' + value.map((item) => display(item, true)).join(', ') + ']';
  if (isObject(value)) {
    return '{' + Object.entries(value).map(([key, item]) => `${quoted(key)}: ${display(item, true)}`).join(', ') + '}';
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf';
    if (Object.is(value, -0)) return '-0.0';
    if (value !== 0 && Math.abs(value) < 1e-4) {
      return value.toExponential().replace(/e([+-])(\d)$/, (_match, sign: string, digit: string) => `e${sign}0${digit}`);
    }
  }
  return String(value);
}

export function with_expansion_scope<T>(callback: () => T, options: unknown = null): T {
  const opts = isObject(options) ? options : {};
  const seq = opts.seq !== undefined && opts.seq !== null ? opts.seq : 1;
  const builtins = isObject(opts.builtins) && typeof opts.builtins.resolve === 'function'
    ? (opts.builtins as BuiltinVariables)
    : createBuiltinVariables(seq, isObject(opts.builtins) ? opts.builtins : null);
  return expansion.run({ builtins }, callback);
}

export function set_rand(value: unknown): void {
  expansion.enterWith({ ...expansion.getStore(), token: value });
}

export function set_variables(values: unknown): void {
  expansion.enterWith({ ...expansion.getStore(), variables: truthy(values) && isObject(values) ? values : null });
}

export function expand(value: unknown): unknown {
  const store = expansion.getStore() ?? {};
  const { token, variables } = store;
  const builtins = store.builtins || createBuiltinVariables(1, variables);
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (isObject(item)) return Object.fromEntries(Object.entries(item).map(([key, child]): [string, unknown] => [key, visit(child)]));
    if (typeof item !== 'string') return item;
    let text = item;
    if (truthy(token)) {
      if (typeof token !== 'string') throw new TypeError(`replace() argument 2 must be str, not ${typeName(token)}`);
      text = text.replaceAll(RAND, () => token);
    }
    return text.replace(VARIABLE, (match, name: string) => {
      if (variables && Object.hasOwn(variables, name)) return display(variables[name]);
      if (builtins && BUILTIN_DYNAMIC_RE.test(name)) {
        const resolved = builtins.resolve(name);
        if (resolved !== null) return resolved;
      }
      return match;
    });
  };
  return visit(value);
}

export function variable_references(value: unknown): string[] {
  const found = new Set<string>();
  const pattern = new RegExp(VARIABLE, 'g');
  const visit = (item: unknown): void => {
    if (typeof item === 'string') {
      for (const match of item.matchAll(pattern)) {
        if (match[1]) found.add(match[1]);
      }
    } else if (Array.isArray(item) || isObject(item)) {
      for (const child of Object.values(item)) {
        visit(child);
      }
    }
  };
  visit(value);
  return [...found];
}

export function unresolved_variables(value: unknown): string[] {
  return variable_references(value).filter((name) => !BUILTIN_DYNAMIC_RE.test(name));
}

function iterable(value: unknown): Iterable<unknown> {
  if (typeof value === 'string' || Array.isArray(value)) return value;
  if (isObject(value)) return Object.keys(value);
  throw new TypeError(`'${typeName(value)}' object is not iterable`);
}

function copyLocator(value: unknown): UnknownRecord {
  if (isObject(value)) return normalizeObjectLocator(value);
  // Saved locators are objects. Legacy dict-style conversion also accepts key/value pairs.
  return Object.fromEntries(Array.from(iterable(value), (entry, index): [PropertyKey, unknown] => {
    if (entry == null || ['boolean', 'number'].includes(typeof entry)) {
      throw new TypeError(`cannot convert dictionary update sequence element #${index} to a sequence`);
    }
    const pair = [...iterable(entry)];
    if (pair.length !== 2) throw new ValueError(`dictionary update sequence element #${index} has length ${pair.length}; 2 is required`);
    requireHashable(pair[0]);
    return [pair[0] as PropertyKey, pair[1]];
  })) as UnknownRecord;
}

function copyLocatorExtras(source: UnknownRecord, target: UnknownRecord): UnknownRecord {
  for (const key of ['nth', 'unique', 'anchor', 'xpath_anchor', 'visible', 'fragile', 'conflict_role', 'context']) {
    if (Object.hasOwn(source, key)) target[key] = source[key];
  }
  return target;
}

function normalizeObjectLocator(obj: UnknownRecord): UnknownRecord {
  if (Object.hasOwn(obj, 'by')) {
    const loc: UnknownRecord = { by: obj.by };
    if (obj.by === 'role') {
      loc.role = obj.role ?? obj.value;
      if (Object.hasOwn(obj, 'name')) loc.name = obj.name;
    } else if (Object.hasOwn(obj, 'value')) {
      loc.value = obj.value;
    }
    return copyLocatorExtras(obj, loc);
  }
  if (isNonemptyString(obj.role)) {
    const loc: UnknownRecord = { by: 'role', role: obj.role };
    if (Object.hasOwn(obj, 'name')) loc.name = obj.name;
    return copyLocatorExtras(obj, loc);
  }
  for (const kind of ['testid', 'label', 'placeholder', 'text', 'css', 'xpath']) {
    if (Object.hasOwn(obj, kind)) return copyLocatorExtras(obj, { by: kind, value: obj[kind] });
  }
  if (Object.hasOwn(obj, 'selector') && typeof obj.selector === 'string') {
    const sel = obj.selector;
    const loc: UnknownRecord = sel.startsWith('xpath=') ? { by: 'xpath', value: sel.slice(6) } : { by: 'css', value: sel };
    return copyLocatorExtras(obj, loc);
  }
  return { ...obj };
}

function parseRoleExpression(value: string): UnknownRecord {
  const bracketMatch = /^([a-z0-9_-]+)\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*))\s*\]$/i.exec(value);
  if (bracketMatch) {
    const role = bracketMatch[1];
    const name = bracketMatch[2] ?? bracketMatch[3] ?? bracketMatch[4]?.trim() ?? null;
    return name ? { by: 'role', role, name } : { by: 'role', role };
  }
  const colonIdx = value.indexOf(':');
  const role = colonIdx === -1 ? value : value.slice(0, colonIdx);
  const name = colonIdx === -1 ? null : (value.slice(colonIdx + 1) || null);
  return name !== null ? { by: 'role', role, name } : { by: 'role', role };
}

export function parse_target_locator(spec: unknown): UnknownRecord {
  if (isObject(spec)) return normalizeObjectLocator(spec);
  if (typeof spec !== 'string') throw new ValueError('target 定位必须是字符串或对象');
  const raw = strip(spec);
  if (!raw) throw new ValueError('target 定位不能为空字符串');
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0) {
    const kind = strip(raw.slice(0, eqIdx));
    const rawVal = spec.slice(spec.indexOf('=') + 1);
    const value = kind === 'text' ? rawVal : strip(rawVal);
    if (['testid', 'text', 'label', 'placeholder', 'xpath', 'css'].includes(kind) && value) {
      return { by: kind, value };
    }
    if (SHORTHAND_ROLES.has(kind) && value) return { by: 'role', role: kind, name: value };
    if (kind === 'role' && value) return parseRoleExpression(value);
  }
  if (raw.startsWith('//') || raw.startsWith('.//')) return { by: 'xpath', value: raw };
  return { by: 'css', value: raw };
}

function targetLocatorsFromField(targetValue: unknown): UnknownRecord[] {
  if (Array.isArray(targetValue)) return targetValue.map((item) => parse_target_locator(item));
  return [parse_target_locator(targetValue)];
}

export function locators(step: unknown): UnknownRecord[] {
  const found: UnknownRecord[] = Array.from(iterable(get(step, 'locators', [])), copyLocator);
  if (isObject(step) && Object.hasOwn(step, 'target') && step.target !== null && step.target !== undefined) {
    found.push(...targetLocatorsFromField(step.target));
  }
  if (isObject(step) && Object.hasOwn(step, 'selector')) {
    const selector = step.selector;
    found.push(startsWith(selector, 'xpath=') ? { by: 'xpath', value: String(selector).slice(6) } : { by: 'css', value: selector });
  }
  if (!found.length && isObject(step) && isNonemptyString(step.by)) {
    found.push(normalizeObjectLocator(step));
  }
  if (isObject(step) && Object.hasOwn(step, 'placeholder')) found.push({ by: 'placeholder', value: step.placeholder });
  if (isObject(step) && Object.hasOwn(step, 'role')) found.push({ by: 'role', role: step.role, name: get(step, 'name') });
  return found;
}

export function describe_locator(locator: unknown): string {
  const kind = get(locator, 'by');
  const nth = isObject(locator) ? locator.nth : undefined;
  const suffix = Number.isInteger(nth) || typeof nth === 'boolean' ? ` 第${Number(nth) + 1}个` : '';
  if (kind === 'role') {
    const name = get(locator, 'name');
    return display(get(locator, 'role')) + (truthy(name) ? `「${display(name)}」` : '') + suffix;
  }
  return `${display(get(LOCATOR_LABELS, kind, kind))} ${display(get(locator, 'value'))}${suffix}`;
}

function describeActionStep(step: UnknownRecord, where: string): string {
  const op = step.action;
  const text = display(get(ACTION_NAMES, op, op));
  if (startsWith(op, 'tab_')) {
    const active = get(get(step, 'tabs', {}), 'active', '');
    return strip(`${text} ${display(get(step, 'tab', active))}`);
  }
  if (op === 'goto') return `${text} ${display(get(step, 'url'))}`;
  if (op === 'upload') {
    const files = Array.isArray(step.files) ? step.files.join('、') : display(get(step, 'files'));
    return `在 ${where} ${text}「${files}」`;
  }
  if (op === 'dialog') {
    const act = step.response === 'dismiss' ? '取消' : '确认';
    const extra = step.prompt_text ? `并输入「${display(step.prompt_text)}」` : '';
    return `${text}（${act}${extra}）`;
  }
  if (op === 'frame_enter') return where ? `进入 iframe：${where}` : '进入 iframe';
  if (op === 'frame_exit') return step.to === 'parent' ? '离开当前 iframe（返回上级）' : '离开 iframe（返回主页面）';
  if (op === 'wait_ai_idle') return describeWaitAiIdle(step, where, text);
  if (['fill', 'type', 'select'].includes(String(op))) return `在 ${where} ${text}「${display(get(step, 'value'))}」`;
  if (op === 'press') {
    const focus = where || (step.key_target === 'active' ? '当前焦点' : '');
    return `${text} ${display(get(step, 'key'))}` + (focus ? `（${focus}）` : '');
  }
  return strip(`${text} ${where}`);
}

function describeWaitAiIdle(step: UnknownRecord, where: string, text: string): string {
  const hasObs = Object.hasOwn(step, 'observed_seconds') && step.observed_seconds !== undefined;
  const hasTimeout = Object.hasOwn(step, 'timeout_seconds') && step.timeout_seconds !== undefined;
  let detail = '';
  if (hasObs && hasTimeout) detail = `（录制耗时 ${step.observed_seconds} 秒，超时 ${step.timeout_seconds} 秒）`;
  else if (hasTimeout) detail = `（最多 ${step.timeout_seconds} 秒）`;
  else if (hasObs) detail = `（录制耗时 ${step.observed_seconds} 秒）`;
  return where ? `${where} ${text}${detail}` : `${text}${detail}`;
}

export function describe(step: UnknownRecord): string {
  const [target] = locators(step);
  const where = target ? describe_locator(target) : '';
  if (Object.hasOwn(step, 'action')) return describeActionStep(step, where);
  const op = textOrEmpty(get(step, 'assertion'));
  const text = display(get(ASSERTION_NAMES, op, op));
  if (['visible', 'hidden', 'enabled', 'disabled', 'appears', 'disappears'].includes(op)) {
    const label = where || display(get(step, 'text', get(step, 'expected', '')));
    return strip(`${label} ${text}`);
  }
  if (op === 'transition' || op === 'response' || op === 'task_completed' || op === 'reply_completed') {
    return where ? `${where} ${text}` : text;
  }
  if (op === 'checked') return `${where} ${truthy(get(step, 'expected', true)) ? '已勾选' : '未勾选'}`;
  if (op === 'table_sum_equals') return `${where} ${text} ${display(get(step, 'summary_target'))}`;
  if (op === 'formula_equals') return `${where} ${text}「${display(get(step, 'expression'))}」`;
  if (op === 'delta') return `${where} ${text}「${display(get(step, 'expected', get(step, 'delta')))}」`;
  const expected = display(get(step, 'expected', get(step, 'to', '')));
  if (['url', 'url_contains', 'title'].includes(op)) return `${text}「${expected}」`;
  if (op === 'attribute') return `${where} 的属性 ${display(get(step, 'attribute'))} 为「${expected}」`;
  return strip(`${where} ${text}${expected !== 'None' && expected !== '' ? `「${expected}」` : ''}`);
}

function checkFieldIdentity(locator: UnknownRecord, where: string): void {
  if (locator.unique !== true || Object.hasOwn(locator, 'nth')) {
    throw new ValueError(`${where}：唯一控件定位需要带名称的角色，不能指定匹配序号`);
  }
  if (!isNonemptyString(locator.name)) throw new ValueError(`${where}：唯一控件定位缺少名称`);
  if (!Object.hasOwn(locator, 'anchor')) return;
  const { anchor } = locator;
  if (!isObject(anchor) || Object.keys(anchor).length !== 2 || !['css', 'testid'].includes(String(anchor.by)) || !isNonemptyString(anchor.value)) {
    throw new ValueError(`${where}：唯一控件的锚点需要有效的 CSS 或测试标识`);
  }
}

/** Validate a replay candidate or entry-point locator, tagging errors with the caller-supplied field label. */
export function _check_locator(locator: unknown, where: string): void {
  if (!isObject(locator) || !LOCATOR_KINDS.includes(String(locator.by))) {
    throw new ValueError(`${where}：定位方式必须是 ${LOCATOR_KINDS.join(' / ')} 之一`);
  }
  if (locator.by === 'role') {
    if (!isNonemptyString(locator.role)) throw new ValueError(`${where}：role 定位缺少 role`);
  } else if (!isNonemptyString(locator.value)) {
    throw new ValueError(`${where}：定位缺少 value`);
  }
  if (Object.hasOwn(locator, 'nth') && !isIndex(locator.nth)) throw new ValueError(`${where}：nth 必须是从 0 开始的整数`);
  if (Object.hasOwn(locator, 'context')) throw new ValueError(`${where}：context 应声明在步骤上，不能嵌入定位候选`);
  if (locator.by === 'role' && Object.hasOwn(locator, 'unique') && locator.unique !== false) {
    checkFieldIdentity(locator, where);
  }
  if (!Object.hasOwn(locator, 'xpath_anchor')) return;
  if (locator.by !== 'xpath' || typeof locator.xpath_anchor !== 'string' || !strip(locator.xpath_anchor)) {
    throw new ValueError(`${where}：xpath_anchor 必须是 XPath 的非空 CSS 元素锚点`);
  }
  if (!String(locator.value).startsWith('.')) throw new ValueError(`${where}：带元素锚点的 XPath 必须以 . 开始`);
}

function checkContext(context: unknown, where: string): void {
  if (!Array.isArray(context)) throw new ValueError(`${where}：context 必须是有序的 frame / shadow 路径数组`);
  for (const [index, segment] of context.entries()) {
    const layer = `第 ${index + 1} 层上下文`;
    if (!isObject(segment) || !['frame', 'shadow'].includes(String(segment.kind))) {
      throw new ValueError(`${where}：${layer}必须是 frame 或 shadow`);
    }
    if (!Array.isArray(segment.locators) || segment.locators.length === 0) {
      throw new ValueError(`${where}：${layer}缺少 locators`);
    }
    for (const locator of segment.locators) {
      _check_locator(locator, `${where} ${layer}`);
    }
  }
}

const SENSITIVE_UPLOAD_PATTERN = /(^|[\\/])(\.ssh|\.aws|\.gnupg|\.env(\..*)?|id_rsa|id_ed25519|secrets\.json|shadow|passwd)([\\/]|$)|[\\/]opt[\\/]antigravity[\\/]tokens([\\/]|$)/i;

export function is_safe_upload_path(filePath: unknown): boolean {
  const raw = textOrEmpty(filePath).trim();
  if (!raw || raw.includes('\0')) return false;
  return !SENSITIVE_UPLOAD_PATTERN.test(raw);
}

function checkUpload(step: UnknownRecord, where: string): void {
  const raw = step.files;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : null);
  if (!list || list.length === 0 || list.some((item) => !isNonemptyString(item))) {
    throw new ValueError(`${where}：upload 的 files 必须是非空路径或路径数组`);
  }
  for (const item of list) {
    if (!is_safe_upload_path(item)) {
      throw new PermissionError(`${where}：禁止上传敏感路径 ${item}`);
    }
  }
}

function checkDialog(step: UnknownRecord, where: string): void {
  if (!['accept', 'dismiss'].includes(String(step.response))) {
    throw new ValueError(`${where}：dialog 的 response 必须是 accept 或 dismiss`);
  }
  if (Object.hasOwn(step, 'prompt_text') && step.prompt_text !== null && typeof step.prompt_text !== 'string') {
    throw new ValueError(`${where}：dialog 的 prompt_text 必须是字符串`);
  }
}

function checkFrameEnter(step: UnknownRecord, where: string): void {
  if (Object.hasOwn(step, 'frame_url') && step.frame_url !== undefined && step.frame_url !== null && typeof step.frame_url !== 'string') {
    throw new ValueError(`${where}：frame_enter 的 frame_url 必须是字符串`);
  }
}

function checkFrameExit(step: UnknownRecord, where: string): void {
  if (Object.hasOwn(step, 'to') && step.to !== undefined && !['parent', 'top'].includes(String(step.to))) {
    throw new ValueError(`${where}：frame_exit 的 to 必须是 parent 或 top`);
  }
}

function checkWaitAiIdle(step: UnknownRecord, where: string): void {
  if (Object.hasOwn(step, 'timeout_seconds') && step.timeout_seconds !== undefined) {
    if (typeof step.timeout_seconds !== 'number' || !Number.isFinite(step.timeout_seconds) || step.timeout_seconds <= 0 || step.timeout_seconds > 86400) {
      throw new ValueError(`${where}：wait_ai_idle 的 timeout_seconds 必须在 (0, 86400] 之间`);
    }
  }
  if (Object.hasOwn(step, 'observed_seconds') && step.observed_seconds !== undefined) {
    if (typeof step.observed_seconds !== 'number' || !Number.isFinite(step.observed_seconds) || step.observed_seconds < 0) {
      throw new ValueError(`${where}：wait_ai_idle 的 observed_seconds 必须是有限的非负数字`);
    }
  }
  if (Object.hasOwn(step, 'quiet_ms') && step.quiet_ms !== undefined) {
    if (typeof step.quiet_ms !== 'number' || !Number.isFinite(step.quiet_ms) || step.quiet_ms < 200 || step.quiet_ms > 30000) {
      throw new ValueError(`${where}：wait_ai_idle 的 quiet_ms 必须在 200 到 30000 之间`);
    }
  }
}

function checkCaptcha(step: UnknownRecord, context: unknown, where: string): void {
  if (!Object.hasOwn(step, 'image')) throw new KeyError("'image'");
  if (!Array.isArray(step.image) || step.image.length === 0) {
    throw new ValueError(`${where}：验证码图片必须包含定位候选`);
  }
  for (const locator of step.image) {
    _check_locator(locator, where + ' 验证码图片');
  }
  checkContext(get(step, 'image_context', context), where + ' 验证码图片');
}

function isValidCountExpected(expected: unknown): boolean {
  const dynamic = typeof expected === 'string' && /^\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}$/.test(expected);
  if (isIndex(expected) || dynamic) return true;
  if (!isObject(expected)) return false;
  const keys = ['eq', 'min', 'max'].filter((k) => Object.hasOwn(expected, k) && expected[k] !== undefined && expected[k] !== null);
  return keys.length > 0 && keys.every((k) => isIndex(expected[k]));
}

function checkContractAssertionFields(spec: UnknownRecord, op: string, target: UnknownRecord[], where: string): void {
  if ((op === 'appears' || op === 'disappears') && target.length === 0 && !isNonemptyString(spec.text) && !isNonemptyString(spec.expected)) {
    throw new ValueError(`${where}（${op}）需要 target/locators 或 text`);
  }
  if (op === 'transition') {
    if (!isObject(spec.before) && !isObject(spec.after)) {
      throw new ValueError(`${where}（transition）需要 before 或 after 状态定义`);
    }
  }
  if (op === 'persisted' && target.length === 0 && !isObject(spec.after) && !isNonemptyString(spec.text)) {
    throw new ValueError(`${where}（persisted）需要 target/locators 或 after 状态`);
  }
  if (op === 'delta') {
    const rawDelta = Object.hasOwn(spec, 'delta') ? spec.delta : spec.expected;
    if (!Number.isInteger(rawDelta)) throw new ValueError(`${where}（delta）需要整数变化量 delta 或 expected`);
  }
}

function checkActionExpect(expectSpec: unknown, where: string): void {
  if (!isObject(expectSpec)) throw new ValueError(`${where}：expect 必须是结构化对象`);
  const kind = get(expectSpec, 'kind', get(expectSpec, 'assertion'));
  if (!isNonemptyString(kind) || !Object.hasOwn(ASSERTIONS, kind)) {
    throw new ValueError(`${where}：expect.kind 必须是受支持的断言类型（${CONTRACT_ASSERTION_KINDS.join(' / ')}）`);
  }
  const expLocators = locators(expectSpec);
  for (const loc of expLocators) {
    _check_locator(loc, `${where} expect`);
  }
  if (['changed', 'count', 'delta'].includes(kind) && expLocators.length === 0) {
    throw new ValueError(`${where}：expect（${kind}）需要 target 或 locators`);
  }
  if (kind === 'count') {
    const countVal = Object.hasOwn(expectSpec, 'expected')
      ? expectSpec.expected
      : (Object.hasOwn(expectSpec, 'count') ? expectSpec.count : { eq: expectSpec.eq, min: expectSpec.min, max: expectSpec.max });
    if (!isValidCountExpected(countVal)) throw new ValueError(`${where}：expect（count）需要非负整数或 { eq, min, max }`);
  }
  checkContractAssertionFields(expectSpec, kind, expLocators, `${where} expect`);
  checkTiming(expectSpec, 'expect', `${where} expect`);
}

function checkAiAndReplyFields(step: UnknownRecord, op: string, where: string): void {
  if (op === 'ai_begin') {
    for (const field of ['reply_selector', 'busy_selector', 'done_selector', 'error_selector']) {
      if (Object.hasOwn(step, field) && !isNonemptyString(step[field])) {
        throw new ValueError(`${where}：请填写有效的 ${field}`);
      }
    }
  }
  if (['reply_contains', 'reply_equals', 'reply_json'].includes(op) && !isNonemptyString(step.expected)) {
    throw new ValueError(`${where}：本轮预期不能为空`);
  }
}

function checkStep(step: unknown, table: StepTable, key: string, where: string): void {
  const op = isObject(step) ? get(step, key) : null;
  requireHashable(op);
  if (typeof op !== 'string' || !Object.hasOwn(table, op)) {
    const kind = key === 'action' ? '动作' : '断言';
    throw new ValueError(`${where}：不支持的${kind}；只接受 ${Object.keys(table).join(' / ')}`);
  }
  const entry = table[op];
  if (!entry || !isObject(step)) {
    throw new ValueError(`${where}：不支持的步骤`);
  }
  const [needsTarget, required] = entry;
  for (const field of required) {
    if (!Object.hasOwn(step, field)) throw new ValueError(`${where}（${op}）缺少 ${field}`);
  }
  const target = locators(step);
  if (needsTarget && target.length === 0) throw new ValueError(`${where}（${op}）缺少定位`);
  for (const locator of target) {
    _check_locator(locator, where);
  }
  const context = get(step, 'context', []);
  checkContext(context, where);
  if (step.action === 'drag') {
    if (!Array.isArray(step.destination) || !step.destination.length) throw new ValueError(where + ' 缺少拖拽终点定位');
    for (const dst of step.destination) {
      _check_locator(dst, where + ' 拖拽终点');
    }
  }
  if (step.action === 'captcha') checkCaptcha(step, context, where);
  if (step.action === 'upload') checkUpload(step, where);
  if (step.action === 'dialog') checkDialog(step, where);
  if (step.action === 'frame_enter') checkFrameEnter(step, where);
  if (step.action === 'frame_exit') checkFrameExit(step, where);
  checkAiAndReplyFields(step, op, where);
  if (step.action === 'wait_ai_idle') checkWaitAiIdle(step, where);
  if (op === 'count' && !isValidCountExpected(step.expected)) {
    throw new ValueError(`${where}：count 断言需要非负整数或 { eq, min, max }`);
  }
  if (op === 'min_count') {
    const dynamic = typeof step.expected === 'string' && /^\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}$/.test(step.expected);
    if (!isIndex(step.expected) && !dynamic) throw new ValueError(`${where}：count 断言需要非负整数`);
  }
  if (Object.hasOwn(CONTRACT_ASSERTIONS, op)) checkContractAssertionFields(step, op, target, where);
  if (op === 'table_sum_equals') checkTableSumStep(step, where);
  if (op === 'formula_equals') checkFormulaStep(step, where);
  if (key === 'action' && Object.hasOwn(step, 'expect') && step.expect !== null && step.expect !== undefined) {
    checkActionExpect(step.expect, where);
  }
  checkTiming(step, key, where);
  checkTabFields(step, where);
}

function checkTargetSpec(spec: unknown, where: string, fieldName: string): void {
  if (typeof spec === 'string') {
    if (!strip(spec)) throw new ValueError(`${where}：${fieldName} 必须是非空选择器字符串或定位对象`);
    return;
  }
  if (isObject(spec)) {
    _check_locator(parse_target_locator(spec), `${where} ${fieldName}`);
    return;
  }
  throw new ValueError(`${where}：${fieldName} 必须是非空选择器字符串或定位对象`);
}

function checkTableSumStep(step: UnknownRecord, where: string): void {
  checkTargetSpec(step.summary_target, where, 'summary_target');
  if (Object.hasOwn(step, 'pagination') && step.pagination !== undefined) {
    if (!isObject(step.pagination)) throw new ValueError(`${where}：table_sum_equals 的 pagination 必须是对象`);
    if (step.pagination.next_page_target !== undefined && step.pagination.next_page_target !== null) {
      checkTargetSpec(step.pagination.next_page_target, where, 'pagination.next_page_target');
    }
    if (step.pagination.total_count_target !== undefined && step.pagination.total_count_target !== null) {
      checkTargetSpec(step.pagination.total_count_target, where, 'pagination.total_count_target');
    }
  }
}

function checkFormulaStep(step: UnknownRecord, where: string): void {
  if (typeof step.expression !== 'string' || !strip(step.expression)) {
    throw new ValueError(`${where}：formula_equals 的 expression 必须是非空公式字符串`);
  }
  if (Object.hasOwn(step, 'variables_targets') && step.variables_targets !== undefined) {
    if (!isObject(step.variables_targets)) {
      throw new ValueError(`${where}：formula_equals 的 variables_targets 必须是对象`);
    }
    for (const [varName, spec] of Object.entries(step.variables_targets)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
        throw new ValueError(`${where}：variables_targets 变量名 ${varName} 无效`);
      }
      checkTargetSpec(spec, where, `variables_targets.${varName}`);
    }
  }
}

const TIMING_FIELDS = ['timeout_seconds', 'stable_for_seconds', 'timeout_ms', 'stable_for_ms'];

function checkTiming(step: UnknownRecord, key: string, where: string): void {
  for (const field of TIMING_FIELDS) {
    const val = step[field];
    if (Object.hasOwn(step, field) && val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
      throw new ValueError(`${where}：${field} 必须是有限的非负数值`);
    }
  }
  if (key !== 'assertion') return;
  if (!['eventually', 'always'].includes(String(get(step, 'mode', 'eventually')))) {
    throw new ValueError(`${where}：mode 只能是 eventually 或 always`);
  }
  if (!Object.hasOwn(step, 'transition_from')) return;
  const source = step.transition_from;
  if (!isObject(source) || ['transition_from', 'mode', ...TIMING_FIELDS].some((field) => Object.hasOwn(source, field))) {
    throw new ValueError(`${where}：transition_from 必须是没有时间配置的普通断言`);
  }
  checkStep({ locators: locators(step), context: get(step, 'context', []), ...source }, ASSERTIONS as unknown as StepTable, 'assertion', where + ' 的来源状态');
}

function checkDecimalLength(length: number): void {
  const limit = 4300;
  if (length > limit) {
    throw new ValueError(`Exceeds the limit (${limit} digits) for integer string conversion: value has ${length} digits; use sys.set_int_max_str_digits() to increase the limit`);
  }
}

function isTabId(value: unknown): boolean {
  if (typeof value !== 'string' || !/^t[0-9]+$/.test(value)) return false;
  checkDecimalLength(value.length - 1);
  return /[1-9]/.test(value);
}

function checkTabFields(step: UnknownRecord, where: string): void {
  for (const field of ['tab', 'active']) {
    if (Object.hasOwn(step, field) && !isTabId(step[field])) {
      throw new ValueError(`${where}：标签页编号必须是 t1、t2 这样的格式`);
    }
  }
  if (!Object.hasOwn(step, 'tabs')) return;
  const { tabs } = step;
  if (!isObject(tabs) || !isTabId(tabs.active)) throw new ValueError(`${where}：标签页变化缺少有效的 active`);
  const opened = get(tabs, 'opened', []);
  const closed = get(tabs, 'closed', []);
  if (!Array.isArray(opened)) throw new ValueError(`${where}：opened 必须为数组`);
  if (!Array.isArray(closed)) throw new ValueError(`${where}：closed 必须为数组`);
  for (const item of opened) {
    if (!isObject(item) || !isTabId(item.id) || typeof get(item, 'url', '') !== 'string') {
      throw new ValueError(`${where}：新标签页格式无效`);
    }
  }
  if (!closed.every(isTabId)) throw new ValueError(`${where}：关闭标签页格式无效`);
}

function validateTurnSequence(actions: unknown[], assertions: unknown[]): void {
  let turn = 'none';
  let sawBusinessAction = false;
  for (const rawStep of [...actions, ...assertions]) {
    const step = isObject(rawStep) ? rawStep : null;
    if (step?.action === 'ai_begin') {
      if (turn === 'pending') throw new ValueError('上一轮缺少等待步骤');
      turn = 'pending';
    } else if (step?.action === 'wait_ai_idle') {
      if (turn !== 'pending') throw new ValueError('等待前缺少本轮起点 ai_begin，请重新录制');
      turn = 'ready';
    } else if (step?.assertion === 'reply_completed') {
      if (turn === 'pending') turn = 'ready';
      else if (turn !== 'ready' && !sawBusinessAction) {
        throw new ValueError('本轮断言前必须记录起点并等待回复完成');
      }
    } else if (['reply_contains', 'reply_equals', 'reply_json'].includes(String(step?.assertion))) {
      if (turn !== 'ready') throw new ValueError('本轮断言前必须记录起点并等待回复完成');
    } else if (step?.action) {
      sawBusinessAction = true;
      const expectObj = isObject(step.expect) ? step.expect : null;
      if (expectObj?.kind === 'reply_completed' && turn === 'pending') turn = 'ready';
      else if (turn === 'ready') turn = 'none';
    }
  }
  if (turn === 'pending') throw new ValueError('本轮缺少 wait_ai_idle');
}

function validateEnsureReady(er: unknown): void {
  if (!isObject(er)) throw new ValueError('ensure_ready 必须是对象');
  if (Object.hasOwn(er, 'status_target') && er.status_target !== null && er.status_target !== undefined) {
    checkTargetSpec(er.status_target, 'ensure_ready', 'status_target');
  }
  if (Object.hasOwn(er, 'stock_target') && er.stock_target !== null && er.stock_target !== undefined) {
    checkTargetSpec(er.stock_target, 'ensure_ready', 'stock_target');
  }
  const fields: Array<[string, string]> = [
    ['publish_actions', 'ensure_ready.publish_actions'],
    ['restock_actions', 'ensure_ready.restock_actions'],
  ];
  for (const [field, label] of fields) {
    const val = er[field];
    if (Object.hasOwn(er, field) && val !== null && val !== undefined) {
      if (!Array.isArray(val)) throw new ValueError(`${label} 必须是动作数组`);
      for (const [idx, actStep] of val.entries()) {
        checkStep(actStep, ACTIONS as unknown as StepTable, 'action', `${label}[${idx + 1}]`);
      }
    }
  }
}

export function validate(automation: unknown): void {
  if (!isObject(automation)) throw new ValueError('用例没有可回放的自动化步骤');
  if (!isNonemptyString(automation.start_url)) throw new ValueError('自动化步骤缺少 start_url');
  const actions = get(automation, 'actions', []);
  const assertions = get(automation, 'assertions', []);
  if (!Array.isArray(actions) || !Array.isArray(assertions)) throw new ValueError('actions 与 assertions 必须是数组');
  validateTurnSequence(actions, assertions);
  for (const [index, step] of actions.entries()) {
    const where = `第 ${index + 1} 步`;
    if (isObject(step) && Object.hasOwn(step, 'assertion')) checkStep(step, ASSERTIONS as unknown as StepTable, 'assertion', where);
    else {
      checkStep(step, ACTIONS as unknown as StepTable, 'action', where);
    }
  }
  for (const [index, step] of assertions.entries()) {
    checkStep(step, ASSERTIONS as unknown as StepTable, 'assertion', `第 ${index + 1} 条断言`);
  }
  const setup = get(automation, 'setup_cases', []);
  if (!Array.isArray(setup)) throw new ValueError('setup_cases 必须是按执行顺序排列的已保存用例版本');
  for (const item of setup) {
    if (!isObject(item) || !isNonemptyString(item.case_id) || !isIndex(item.revision) || item.revision < 1
      || typeof item.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(item.content_hash)) {
      throw new ValueError('前置用例需要编号、版本和内容哈希');
    }
    validate_setup(item.automation);
  }
  if (Object.hasOwn(automation, 'ensure_ready') && automation.ensure_ready !== null && automation.ensure_ready !== undefined) {
    validateEnsureReady(automation.ensure_ready);
  }
}

export function validate_setup(automation: unknown): void {
  if (isObject(automation) && Object.hasOwn(automation, 'setup_cases')) {
    throw new ValueError('前置用例的所有阶段需按执行顺序保存');
  }
  validate(automation);
  const actions = get(automation, 'actions', []) as unknown[];
  const assertions = get(automation, 'assertions', []) as unknown[];
  if (actions.some((step) => startsWith(get(step, 'action', ''), 'tab_') || (isObject(step) && truthy(step.tabs)))) {
    throw new ValueError('同页前置用例暂只支持单标签页操作');
  }
  const hasExplicitAssertion = [...actions, ...assertions].some(
    (step) => isObject(step) && (
      (Object.hasOwn(step, 'assertion') && get(get(step, 'oracle', {}), 'source') !== 'observation')
      || (isObject(step.expect) && get(get(step.expect, 'oracle', {}), 'source') !== 'observation')
    ),
  );
  if (!hasExplicitAssertion) {
    throw new ValueError('前置用例需要独立页面断言');
  }
}

export function is_replayable(caseObject: unknown): boolean {
  if (get(caseObject, 'kind') === 'api') return true;
  try {
    validate(get(get(caseObject, 'extensions', {}), 'automation'));
    return true;
  } catch (error) {
    if (error instanceof ValueError) return false;
    throw error;
  }
}

const WEB_SCHEMES = ['http', 'https'];
const RELATIVE_SCHEMES = new Set(['', 'ftp', 'http', 'gopher', 'nntp', 'imap', 'wais', 'file', 'https', 'shttp', 'mms',
  'prospero', 'rtsp', 'rtsps', 'rtspu', 'sftp', 'svn', 'svn+ssh', 'ws', 'wss']);
const AUTHORITY_SCHEMES = new Set([...RELATIVE_SCHEMES, 'telnet', 'snews', 'rsync', 'nfs', 'git', 'git+ssh', 'itms-services']);
const PARAMETER_SCHEMES = new Set(['', 'ftp', 'hdl', 'prospero', 'http', 'imap', 'https', 'shttp', 'rtsp', 'rtsps',
  'rtspu', 'sip', 'sips', 'mms', 'sftp', 'tel']);

interface ParsedUrl {
  scheme: string;
  authority: string;
  path: string;
  query: string;
  fragment: string;
}

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return index === -1 ? [text, ''] : [text.slice(0, index), text.slice(index + separator.length)];
}

function hostPort(authority: string): string {
  return authority.slice(authority.lastIndexOf('@') + 1);
}

function ipVersion(host: string): number {
  const [address, zone] = splitOnce(host, '%');
  if (!host.includes('%')) return isIP(address);
  return zone && !zone.includes('%') && isIP(address) === 6 ? 6 : 0;
}

function checkBracketedAuthority(authority: string): void {
  if (!authority.includes('[') || !authority.includes(']')) throw new ValueError('Invalid IPv6 URL');
  const hostInfo = hostPort(authority);
  let host: string;
  if (hostInfo.includes('[')) {
    if (!hostInfo.startsWith('[')) throw new ValueError('Invalid IPv6 URL');
    const [name, remainder] = splitOnce(hostInfo.slice(1), ']');
    if (remainder && !remainder.startsWith(':')) throw new ValueError('Invalid IPv6 URL');
    host = name;
  } else {
    [host] = splitOnce(hostInfo, ':');
  }
  if (host.startsWith('v')) {
    if (!/^v[0-9a-fA-F]+\..+$/s.test(host)) throw new ValueError('IPvFuture address is invalid');
    return;
  }
  const version = ipVersion(host);
  if (version === 4) throw new ValueError('An IPv4 address cannot be in brackets');
  if (version !== 6) throw new ValueError(`${quoted(host)} does not appear to be an IPv4 or IPv6 address`);
}

function checkAuthority(authority: string): void {
  if (/[[\]]/.test(authority)) checkBracketedAuthority(authority);
  const comparable = authority.replace(/[@:#?]/g, '');
  const normalized = comparable.normalize('NFKC');
  if (normalized !== comparable && /[/?#@:]/.test(normalized)) {
    throw new ValueError(`netloc '${hostPort(authority)}' contains invalid characters under NFKC normalization`);
  }
}

function splitUrl(value: string, defaultScheme = ''): ParsedUrl {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  let rest = value.replace(/^[\x00-\x20]+|[\t\n\r]/g, '');
  const prefix = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(rest)?.[0];
  const scheme = prefix ? prefix.slice(0, -1).toLowerCase() : defaultScheme;
  if (prefix) rest = rest.slice(prefix.length);
  let authority = '';
  if (rest.startsWith('//')) {
    authority = /^\/\/([^/?#]*)/.exec(rest)?.[1] ?? '';
    rest = rest.slice(2 + authority.length);
    checkAuthority(authority);
  }
  const [beforeFragment, fragment] = splitOnce(rest, '#');
  const [path, query] = splitOnce(beforeFragment, '?');
  return { scheme, authority, path, query, fragment };
}

function assembleUrl({ scheme, authority, path, query, fragment }: ParsedUrl, params = ''): string {
  let result = path + (params ? ';' + params : '');
  if (authority) result = `//${authority}` + (result && !result.startsWith('/') ? '/' + result : result);
  else if (result.startsWith('//') || (scheme && AUTHORITY_SCHEMES.has(scheme) && (!result || result.startsWith('/')))) {
    result = '//' + result;
  }
  return (scheme ? scheme + ':' : '') + result + (query ? '?' + query : '') + (fragment ? '#' + fragment : '');
}

function pathParams({ scheme, path }: Pick<ParsedUrl, 'scheme' | 'path'>): [string, string] {
  const index = PARAMETER_SCHEMES.has(scheme) ? path.indexOf(';', Math.max(0, path.lastIndexOf('/'))) : -1;
  return index === -1 ? [path, ''] : [path.slice(0, index), path.slice(index + 1)];
}

function joinRelative(baseUrl: string, relativeUrl: string): string {
  if (!relativeUrl) return baseUrl;
  const base = splitUrl(baseUrl);
  const parts = splitUrl(relativeUrl, base.scheme);
  if (parts.scheme !== base.scheme || !RELATIVE_SCHEMES.has(parts.scheme)) return relativeUrl;
  const [path, params] = pathParams(parts);
  if (AUTHORITY_SCHEMES.has(parts.scheme)) {
    if (parts.authority) return assembleUrl({ ...parts, path }, params);
    parts.authority = base.authority;
  }
  const [basePath, baseParams] = pathParams(base);
  if (!path && !params) return assembleUrl({ ...parts, path: basePath, query: parts.query || base.query }, baseParams);

  const directory = basePath.split('/');
  if (directory.at(-1)) directory.pop();
  const segments = path.startsWith('/') ? path.split('/') : [...directory, ...path.split('/')]
    .filter((segment, index, all) => segment || index === 0 || index === all.length - 1);
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === '..') resolved.pop();
    else if (segment !== '.') resolved.push(segment);
  }
  const lastSeg = segments.at(-1);
  if (lastSeg === '.' || lastSeg === '..') resolved.push('');
  return assembleUrl({ ...parts, path: resolved.join('/') || '/' }, params);
}

const WINDOWS_DRIVE_URL = /^#?[A-Za-z]:[\\/]/;
const WEB_DOC_EXT_RE = /\.(?:html|htm|xhtml|php|jsp|asp|aspx)$/i;

interface BasePrefixInfo {
  scheme: string;
  authority: string;
  pathPrefix: string;
  hasTrailingSlash: boolean;
  isFilePath: boolean;
  baseDir: string;
}

function splitBasePrefix(url: string): BasePrefixInfo {
  const parts = splitUrl(url.trim());
  const rawPath = parts.path || '';
  if (!parts.scheme && !parts.authority && rawPath && !rawPath.includes('/')) {
    return { scheme: '', authority: rawPath.toLowerCase(), pathPrefix: '', hasTrailingSlash: false, isFilePath: false, baseDir: '' };
  }
  const authority = parts.authority.toLowerCase();
  const hasTrailingSlash = rawPath.endsWith('/') && rawPath !== '/';
  const stripped = rawPath.replace(/\/+$/, '');
  const pathPrefix = stripped && stripped !== '/' ? (stripped.startsWith('/') ? stripped : '/' + stripped) : '';
  const lastSeg = pathPrefix ? pathPrefix.slice(pathPrefix.lastIndexOf('/') + 1) : '';
  const isFilePath = !hasTrailingSlash && Boolean(lastSeg) && WEB_DOC_EXT_RE.test(lastSeg);
  const baseDir = isFilePath ? pathPrefix.slice(0, pathPrefix.lastIndexOf('/')) : pathPrefix;
  return { scheme: parts.scheme, authority, pathPrefix, hasTrailingSlash, isFilePath, baseDir };
}

function matchesPrefixBoundary(path: string, prefix: string): { matched: boolean; remainder: string } {
  const normPath = path || '/';
  if (!prefix) return { matched: true, remainder: normPath };
  if (normPath === prefix) return { matched: true, remainder: '' };
  if (normPath.startsWith(prefix + '/')) return { matched: true, remainder: normPath.slice(prefix.length) };
  return { matched: false, remainder: '' };
}

function rebasePathPrefix(path: string, fromPrefix: string, toBase: BasePrefixInfo): string | null {
  const { matched, remainder } = matchesPrefixBoundary(path, fromPrefix);
  if (!matched) return null;
  if (remainder === '' || remainder === '/') {
    if (toBase.isFilePath) return toBase.pathPrefix;
    if (!toBase.pathPrefix) return '/';
    return toBase.hasTrailingSlash ? `${toBase.pathPrefix}/` : toBase.pathPrefix;
  }
  const targetDir = toBase.isFilePath ? toBase.baseDir : toBase.pathPrefix;
  return `${targetDir}${remainder}`;
}

function joinBaseRelative(baseUrl: string, relativeUrl: string): string {
  if (!relativeUrl) return baseUrl;
  const parts = splitUrl(relativeUrl);
  if (parts.authority) return joinRelative(baseUrl, relativeUrl);
  const base = splitBasePrefix(baseUrl);
  if (!base.pathPrefix) {
    return joinRelative(baseUrl.replace(/\/+$/, '') + '/', relativeUrl.replace(/^\/+/, ''));
  }
  const targetOrigin = `${base.scheme}://${base.authority}`;
  if (!parts.path || parts.path === '/') {
    if (base.isFilePath || !base.hasTrailingSlash) {
      return assembleUrl({
        scheme: base.scheme,
        authority: base.authority,
        path: base.pathPrefix,
        query: parts.query,
        fragment: parts.fragment,
      });
    }
    return joinRelative(`${targetOrigin}${base.pathPrefix}/`, relativeUrl.replace(/^\/+/, ''));
  }
  const resolveDir = base.isFilePath ? base.baseDir : base.pathPrefix;
  return joinRelative(`${targetOrigin}${resolveDir}/`, relativeUrl.replace(/^\/+/, ''));
}

function normalizeRebaseEntries(rebase: unknown): BasePrefixInfo[] {
  const list = Array.isArray(rebase) ? rebase : (rebase ? [rebase] : []);
  const seen = new Set<string>();
  const entries: BasePrefixInfo[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const trimmed = item.trim();
    const rec = splitUrl(trimmed);
    const isWeb = WEB_SCHEMES.includes(rec.scheme) && Boolean(rec.authority);
    const isBareAuth = !rec.scheme && !rec.authority && Boolean(rec.path) && !rec.path.includes('/');
    if (!isWeb && !isBareAuth) continue;
    const info = splitBasePrefix(trimmed);
    const key = `${info.authority}|${info.pathPrefix}|${info.isFilePath ? 'f' : 'd'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(info);
  }
  return entries.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length || b.authority.length - a.authority.length);
}

function isSameTargetPrefix(entry: BasePrefixInfo, target: BasePrefixInfo): boolean {
  return entry.authority === target.authority
    && entry.pathPrefix === target.pathPrefix
    && entry.isFilePath === target.isFilePath;
}

function findBestEntryMatch(
  path: string,
  entries: readonly BasePrefixInfo[],
  { requireNonRoot = false, target = null }: { requireNonRoot?: boolean; target?: BasePrefixInfo | null } = {},
): { entry: BasePrefixInfo; fromPrefix: string; remainder: string; viaBaseDir: boolean } | null {
  for (const entry of entries) {
    if (requireNonRoot && !entry.pathPrefix) continue;
    const direct = matchesPrefixBoundary(path, entry.pathPrefix);
    if (direct.matched) {
      return { entry, fromPrefix: entry.pathPrefix, remainder: direct.remainder, viaBaseDir: false };
    }
  }
  // Secondary match: sibling routes sharing a file-path base's non-root directory (e.g. /examples/polymer/orders for /examples/polymer/index.html).
  const dirCandidates = entries
    .filter((entry) => entry.isFilePath && entry.baseDir !== '' && !(target && entry.authority === target.authority && entry.baseDir === target.baseDir))
    .sort((a, b) => b.baseDir.length - a.baseDir.length);
  for (const entry of dirCandidates) {
    const dir = matchesPrefixBoundary(path, entry.baseDir);
    if (dir.matched && dir.remainder && dir.remainder !== '/') {
      return { entry, fromPrefix: entry.baseDir, remainder: dir.remainder, viaBaseDir: true };
    }
  }
  return null;
}

function rebaseWithAuthority(
  parts: ParsedUrl,
  target: BasePrefixInfo,
  rebase: unknown,
  baseUrl: string,
): string | null {
  const urlAuth = parts.authority.toLowerCase();
  const entries = normalizeRebaseEntries(rebase);
  if (urlAuth !== target.authority) {
    const authEntries = entries.filter((entry) => entry.authority === urlAuth);
    const hit = findBestEntryMatch(parts.path, authEntries, { target });
    if (!hit) return null;
    const rebasedPath = rebasePathPrefix(parts.path, hit.fromPrefix, target) ?? (parts.path || '/');
    return assembleUrl({ ...parts, scheme: target.scheme, authority: target.authority, path: rebasedPath });
  }
  // On same origin, only match non-root rebase prefixes; check target prefix too so nested prefixes don't double-rebase.
  const candidates = target.pathPrefix
    ? normalizeRebaseEntries([...(Array.isArray(rebase) ? rebase : (rebase ? [rebase] : [])), baseUrl])
    : entries;
  const authEntries = candidates.filter((entry) => entry.authority === urlAuth);
  const hit = findBestEntryMatch(parts.path, authEntries, { requireNonRoot: true, target });
  if (!hit) return null;
  if (!hit.viaBaseDir && isSameTargetPrefix(hit.entry, target)) {
    if (parts.scheme && parts.scheme !== target.scheme) {
      return assembleUrl({ ...parts, scheme: target.scheme, authority: target.authority });
    }
    return null;
  }
  const rebasedPath = rebasePathPrefix(parts.path, hit.fromPrefix, target);
  if (rebasedPath === null) return null;
  return assembleUrl({ ...parts, scheme: target.scheme, authority: target.authority, path: rebasedPath });
}

export function rebase_origins(config: unknown): string[] | null {
  if (!isObject(config)) return null;
  const env = isObject(config._environment) ? config._environment : {};
  const list = [
    env.recorded_base_url,
    ...(Array.isArray(env.recorded_origins) ? env.recorded_origins : []),
    ...(Array.isArray(config.recorded_origins) ? config.recorded_origins : []),
  ].filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .map((item) => item.trim());
  if (!list.length) return null;
  return [...new Set(list)].sort((a, b) => (
    splitBasePrefix(b).pathPrefix.length - splitBasePrefix(a).pathPrefix.length
    || b.length - a.length
  ));
}

export function absolute_url(url: string, base_url: string | null | undefined, rebase: unknown = null): string {
  if (typeof url === 'string' && WINDOWS_DRIVE_URL.test(url.trim())) {
    throw new ValueError(
      '检测到本机路径风格的地址（常见于 Git Bash/MSYS 自动路径转换）；'
      + '请传入完整 URL（如 http://127.0.0.1:8792/#/cart）或设置 MSYS_NO_PATHCONV=1 后重试',
    );
  }
  const parts = splitUrl(url);
  if (parts.scheme) {
    if (base_url && WEB_SCHEMES.includes(parts.scheme) && parts.authority) {
      const target = splitBasePrefix(base_url);
      if (WEB_SCHEMES.includes(target.scheme) && target.authority) {
        const rebased = rebaseWithAuthority(parts, target, rebase, base_url);
        if (rebased !== null) return rebased;
      }
    }
    return url;
  }
  if (!base_url) throw new ValueError('用例使用了相对地址，但项目没有设置目标地址');
  const target = splitBasePrefix(base_url);
  if (parts.authority && WEB_SCHEMES.includes(target.scheme) && target.authority) {
    const rebased = rebaseWithAuthority(parts, target, rebase, base_url);
    if (rebased !== null) return rebased;
    return joinBaseRelative(base_url, url);
  }
  if (parts.path.startsWith('/') && WEB_SCHEMES.includes(target.scheme) && target.authority) {
    const combined = target.pathPrefix
      ? normalizeRebaseEntries([...(Array.isArray(rebase) ? rebase : (rebase ? [rebase] : [])), base_url])
      : normalizeRebaseEntries(rebase);
    const hit = findBestEntryMatch(parts.path, combined, { requireNonRoot: true });
    if (hit) {
      if ((!hit.viaBaseDir && isSameTargetPrefix(hit.entry, target)) || (hit.viaBaseDir && hit.entry.baseDir === target.baseDir)) {
        return assembleUrl({ ...parts, scheme: target.scheme, authority: target.authority });
      }
      const rebasedPath = rebasePathPrefix(parts.path, hit.fromPrefix, target);
      if (rebasedPath !== null) {
        return assembleUrl({ ...parts, scheme: target.scheme, authority: target.authority, path: rebasedPath });
      }
    }
  }
  return joinBaseRelative(base_url, url);
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalize_case_url(
  url: string,
  base_url: string | null | undefined,
  rebase: unknown = null,
): string {
  if (typeof url !== 'string') return url;
  const trimmed = url.trim();
  if (!trimmed) return trimmed;
  const parts = splitUrl(trimmed);
  if (!parts.scheme || !WEB_SCHEMES.includes(parts.scheme) || !parts.authority) {
    return trimmed;
  }
  const extra = Array.isArray(rebase) ? rebase : (rebase ? [rebase] : []);
  const entries = normalizeRebaseEntries([base_url, ...extra]);
  const urlAuth = parts.authority.toLowerCase();
  const authEntries = entries.filter((entry) => entry.authority === urlAuth);
  if (!authEntries.length) return trimmed;
  const hasNonRootForAuth = authEntries.some((entry) => entry.pathPrefix !== '');
  const hit = findBestEntryMatch(parts.path, authEntries, { requireNonRoot: hasNonRootForAuth });
  if (!hit) return trimmed;
  const path = hit.fromPrefix ? (hit.remainder || '/') : (parts.path || '/');
  const query = parts.query ? `?${parts.query}` : '';
  const fragment = parts.fragment ? `#${parts.fragment}` : '';
  return `${path}${query}${fragment}`;
}

export function normalize_url_assertion(
  expected: string,
  base_url: string | null | undefined,
  rebase: unknown = null,
): string {
  if (typeof expected !== 'string' || !expected) return expected;
  const extra = Array.isArray(rebase) ? rebase : (rebase ? [rebase] : []);
  const entries = normalizeRebaseEntries([base_url, ...extra]);
  if (!entries.length) return expected;
  if (splitUrl(expected).scheme) {
    const stripped = normalize_case_url(expected, base_url, rebase);
    if (stripped !== expected) return stripped;
    // If scheme URL shares authority with a non-root prefix entry but didn't match prefix boundary, keep it intact.
    const expParts = splitUrl(expected);
    if (entries.some((e) => e.authority === expParts.authority.toLowerCase() && e.pathPrefix !== '')) {
      return expected;
    }
  }
  const authsWithNonRoot = new Set(entries.filter((e) => e.pathPrefix !== '').map((e) => e.authority));
  for (const entry of entries) {
    const escAuth = escapeRegExpLiteral(entry.authority);
    if (entry.pathPrefix) {
      const prefixes = entry.isFilePath && entry.baseDir ? [entry.pathPrefix, entry.baseDir] : [entry.pathPrefix];
      for (const matchPrefix of prefixes) {
        const escPrefix = escapeRegExpLiteral(matchPrefix);
        const suffixLookahead = matchPrefix === entry.baseDir && matchPrefix !== entry.pathPrefix ? '(?=\\/[^?#]+)' : '(?=[/?#]|$)';
        const fullPathPattern = `${escAuth}${escPrefix}${suffixLookahead}`;
        for (const prefixRe of [
          new RegExp(`^https?:\\/\\/${fullPathPattern}`, 'i'),
          new RegExp(`^\\/\\/${fullPathPattern}`, 'i'),
          new RegExp(`^${fullPathPattern}`, 'i'),
        ]) {
          if (prefixRe.test(expected)) {
            return expected.replace(prefixRe, '') || '/';
          }
        }
      }
      continue;
    }
    if (authsWithNonRoot.has(entry.authority)) continue;
    const originRe = new RegExp(`^https?:\\/\\/${escAuth}(?=[/?#]|$)`, 'i');
    if (originRe.test(expected)) {
      return expected.replace(originRe, '') || '/';
    }
    const protoRelRe = new RegExp(`^\\/\\/${escAuth}(?=[/?#]|$)`, 'i');
    if (protoRelRe.test(expected)) {
      return expected.replace(protoRelRe, '') || '/';
    }
    const bareAuthRe = new RegExp(`^${escAuth}(?=[/?#]|$)`, 'i');
    if (bareAuthRe.test(expected)) {
      return expected.replace(bareAuthRe, '') || '/';
    }
  }
  return expected;
}

export interface LoginCredentialStepMatch {
  index: number;
  locText: string;
  value: string;
}

export interface LoginCredentialSteps {
  fills: LoginCredentialStepMatch[];
  user: LoginCredentialStepMatch | null;
  pass: LoginCredentialStepMatch | null;
}

export function locate_login_credential_steps(
  actions: unknown,
  { allowPositionalFallback = true }: { allowPositionalFallback?: boolean } = {},
): LoginCredentialSteps {
  if (!Array.isArray(actions) || !actions.length) return { fills: [], user: null, pass: null };
  const fills: LoginCredentialStepMatch[] = [];
  for (let i = 0; i < actions.length; i += 1) {
    const step = actions[i];
    if (!isObject(step) || (step.action !== 'fill' && step.action !== 'type')) continue;
    const locText = JSON.stringify(locators(step));
    if (/captcha|验证码|图形码|verify[_-]?code|check[_-]?code/i.test(locText)) continue;
    const rawVal = step.value === null || step.value === undefined ? '' : String(step.value);
    fills.push({ index: i, locText, value: rawVal });
  }
  if (!fills.length) return { fills: [], user: null, pass: null };

  const isPassHint = (entry: LoginCredentialStepMatch): boolean => (
    /type\s*=\s*['\\"]?password|password|passwd|pwd|密码|口令/i.test(entry.locText)
    || /^\$\{ENV:.*(?:PASS|PWD|SECRET)/i.test(entry.value)
  );
  const isUserHint = (entry: LoginCredentialStepMatch): boolean => (
    /user|account|login|email|phone|mobile|账号|用户名|手机|邮箱|工号/i.test(entry.locText)
  );

  let pass: LoginCredentialStepMatch | null = fills.find(isPassHint) ?? null;
  if (!pass && allowPositionalFallback && fills.length >= 2) pass = fills[1] ?? null;

  let user: LoginCredentialStepMatch | null = fills.find((e) => e !== pass && isUserHint(e)) ?? null;
  if (!user && allowPositionalFallback) {
    const remaining = fills.filter((e) => e !== pass);
    const firstRem = remaining[0];
    if (firstRem && (!pass || firstRem.index < pass.index || fills.length >= 2)) {
      user = firstRem;
    }
  }
  return { fills, user, pass };
}

function targetExpectedPrefix(target: BasePrefixInfo): string {
  if (target.isFilePath) return target.pathPrefix;
  if (!target.pathPrefix) return '';
  return target.hasTrailingSlash ? `${target.pathPrefix}/` : target.pathPrefix;
}

function replaceRootExpected(
  expected: string,
  pattern: RegExp,
  replacementOrigin: string,
  target: BasePrefixInfo,
): string | null {
  const m = pattern.exec(expected);
  if (!m) return null;
  const matchedPath = m[1] ?? '';
  const tail = expected.slice(m[0].length);
  if (!matchedPath) {
    return `${replacementOrigin}${targetExpectedPrefix(target)}${tail}`;
  }
  const rebasedPath = rebasePathPrefix(matchedPath, '', target) ?? matchedPath;
  return `${replacementOrigin}${rebasedPath}${tail}`;
}

function rebaseMatchedFragment(
  expected: string,
  prefixMatchRe: RegExp,
  fromPrefix: string,
  target: BasePrefixInfo,
  replacementOrigin: string,
): string {
  const m = prefixMatchRe.exec(expected);
  if (!m) return expected;
  const matchedPath = m[1] ?? '';
  const tail = expected.slice(m[0].length);
  const rebasedPath = rebasePathPrefix(matchedPath, fromPrefix, target) ?? matchedPath;
  const normalizedPath = !target.pathPrefix && !fromPrefix && matchedPath === '' ? '' : rebasedPath;
  return `${replacementOrigin}${normalizedPath}${tail}`;
}

export function rebase_expected_url(expected: string, base_url: string | null | undefined, rebase: unknown = null): string {
  if (typeof expected !== 'string' || !expected || !base_url) return expected;
  const target = splitBasePrefix(base_url);
  if (!WEB_SCHEMES.includes(target.scheme) || !target.authority) return expected;
  const entries = normalizeRebaseEntries(rebase);
  if (!entries.length) return expected;
  if (splitUrl(expected).scheme) {
    const fullRebased = absolute_url(expected, base_url, rebase);
    if (fullRebased !== expected) return fullRebased;
  }
  const candidates = target.pathPrefix
    ? normalizeRebaseEntries([...(Array.isArray(rebase) ? rebase : (rebase ? [rebase] : [])), base_url])
    : entries;

  // Check absolute / protocol-relative / bare-authority expectations with prefix awareness.
  for (const entry of candidates) {
    const sameOrigin = entry.authority === target.authority;
    if (sameOrigin && !entry.pathPrefix) continue;
    if (sameOrigin && isSameTargetPrefix(entry, target)) {
      const escAuth = escapeRegExpLiteral(entry.authority);
      const escPrefix = escapeRegExpLiteral(entry.pathPrefix);
      const alreadyTarget = new RegExp(`^(?:https?:\\/\\/|\\/\\/)?${escAuth}${escPrefix}(?=[/?#]|$)|^${escPrefix}(?=[/?#]|$)`, 'i');
      if (alreadyTarget.test(expected)) return expected;
      continue;
    }
    const escAuth = escapeRegExpLiteral(entry.authority);
    if (entry.pathPrefix) {
      const prefixes = entry.isFilePath && entry.baseDir && !(sameOrigin && entry.baseDir === target.baseDir)
        ? [entry.pathPrefix, entry.baseDir]
        : [entry.pathPrefix];
      for (const matchPrefix of prefixes) {
        const escPrefix = escapeRegExpLiteral(matchPrefix);
        const pathTail = matchPrefix === entry.baseDir && matchPrefix !== entry.pathPrefix ? '\\/[^?#]+' : '(?:\\/[^?#]*)?';
        const originWithPath = new RegExp(`^https?:\\/\\/${escAuth}(${escPrefix}${pathTail})(?=[?#]|$)`, 'i');
        if (originWithPath.test(expected)) {
          return rebaseMatchedFragment(expected, originWithPath, matchPrefix, target, `${target.scheme}://${target.authority}`);
        }
        const protoRelWithPath = new RegExp(`^\\/\\/${escAuth}(${escPrefix}${pathTail})(?=[?#]|$)`, 'i');
        if (protoRelWithPath.test(expected)) {
          return rebaseMatchedFragment(expected, protoRelWithPath, matchPrefix, target, `//${target.authority}`);
        }
        const bareWithPath = new RegExp(`^${escAuth}(${escPrefix}${pathTail})(?=[?#]|$)`, 'i');
        if (bareWithPath.test(expected)) {
          return rebaseMatchedFragment(expected, bareWithPath, matchPrefix, target, target.authority);
        }
      }
      continue;
    }
    const originRe = new RegExp(`^https?:\\/\\/${escAuth}(\\/[^?#]*)?(?=[?#]|$)`, 'i');
    const originReplaced = replaceRootExpected(expected, originRe, `${target.scheme}://${target.authority}`, target);
    if (originReplaced !== null) return originReplaced;
    const protoRelRe = new RegExp(`^\\/\\/${escAuth}(\\/[^?#]*)?(?=[?#]|$)`, 'i');
    const protoReplaced = replaceRootExpected(expected, protoRelRe, `//${target.authority}`, target);
    if (protoReplaced !== null) return protoReplaced;
    const bareAuthRe = new RegExp(`^${escAuth}(\\/[^?#]*)?(?=[?#]|$)`, 'i');
    const bareReplaced = replaceRootExpected(expected, bareAuthRe, target.authority, target);
    if (bareReplaced !== null) return bareReplaced;
  }

  // Relative path fragment (e.g. /examples/react/dist/#/active or /examples/react/dist/)
  if (expected.startsWith('/') && !expected.startsWith('//')) {
    const expParts = splitUrl(expected);
    const hit = findBestEntryMatch(expParts.path, candidates, { requireNonRoot: true, target });
    if (hit && (hit.viaBaseDir || !isSameTargetPrefix(hit.entry, target))) {
      const rebasedPath = rebasePathPrefix(expParts.path, hit.fromPrefix, target);
      if (rebasedPath !== null) {
        return assembleUrl({ scheme: '', authority: '', path: rebasedPath, query: expParts.query, fragment: expParts.fragment });
      }
    }
  }

  return expected;
}

export function origin_of(url: string): string {
  const { scheme, authority } = splitUrl(url);
  return `${scheme}://${authority}`;
}

function hostDetails(authority: string): { hostname: string; port: string } {
  const hostInfo = hostPort(authority);
  const bracket = hostInfo.indexOf('[');
  let [host, port] = splitOnce(hostInfo, ':');
  if (bracket !== -1) {
    const [bracketed, remainder] = splitOnce(hostInfo.slice(bracket + 1), ']');
    host = bracketed;
    [, port] = splitOnce(remainder, ':');
  }
  const zone = host.indexOf('%');
  return { hostname: zone === -1 ? host.toLowerCase() : host.slice(0, zone).toLowerCase() + host.slice(zone), port };
}

function ipv4Local(first: number, second: number): boolean {
  return first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254);
}

function ipv6Words(host: string): number[] {
  let [address] = splitOnce(host, '%');
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const [a = 0, b = 0, c = 0, d = 0] = address.slice(lastColon + 1).split('.').map(Number);
    address = address.slice(0, lastColon + 1) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [before, after] = splitOnce(address, '::');
  const words = (part: string): number[] => (part ? part.split(':').map((word) => Number.parseInt(word, 16)) : []);
  const head = words(before);
  const tail = words(after);
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}

export function ignore_https_errors(config: UnknownRecord, url: string | null = null): boolean {
  const explicit = get(config, 'ignore_https_errors');
  if (explicit != null) return truthy(explicit);
  const { scheme, authority } = splitUrl(url || textOrEmpty(config.base_url));
  const host = hostDetails(authority).hostname.replace(/\.+$/, '').toLowerCase();
  if (scheme !== 'https' || !host) return false;
  const version = ipVersion(host);
  if (version === 0) return !host.includes('.') || ['.localhost', '.local', '.internal', '.lan'].some((suffix) => host.endsWith(suffix));
  if (version === 4) {
    const [first = 0, second = 0] = host.split('.').map(Number);
    return ipv4Local(first, second);
  }
  const words = ipv6Words(host);
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const w6 = words[6] ?? 0;
    return ipv4Local(w6 >> 8, w6 & 0xff);
  }
  const w0 = words[0] ?? 0;
  return (words.slice(0, 7).every((word) => word === 0) && words[7] === 1)
    || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xfe00) === 0xfc00;
}

export function check_origin(url: string, _allowed?: unknown): void {
  const { scheme, authority } = splitUrl(url);
  if (['about', 'data', 'blob'].includes(scheme)) return;
  const { hostname, port } = hostDetails(authority);
  const at = authority.lastIndexOf('@');
  const [user, password] = splitOnce(at === -1 ? '' : authority.slice(0, at), ':');
  if (WEB_SCHEMES.includes(scheme) && hostname && !user && !password) return;
  let shown = `${scheme}:`;
  if (hostname) {
    if (port && !/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as ${quoted(port)}`);
    checkDecimalLength(port.length);
    if (Number(port) > 65535) throw new ValueError('Port out of range 0-65535');
    shown += `//${hostname}` + (Number(port) ? `:${Number(port)}` : '');
  }
  throw new PermissionError(`地址 ${shown} 格式无效或含内嵌凭据`);
}
