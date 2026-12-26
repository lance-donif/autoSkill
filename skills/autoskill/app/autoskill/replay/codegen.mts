import { dragBetween } from './drag.mts';
import {
  extractFrameIdentity,
  frameHostState,
  normalizeFramePath,
  settleFrame,
  within,
} from './frame-helpers.mts';
import { exportedTurnSupport } from './ai-turn.mts';
// Export UI cases as standalone Node 24 (.mjs) scripts that need only playwright-core or ChromeDriver, not autoSkill.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUIET_CHROME_ARGS } from '../browser-config.mts';
import { readFormControlValueExpr, readSafeInputValueExpr } from '../core/target-semantics.mts';
import { pageNumberSeparators, parseNumericValue } from '../in-page-asserter.mts';
import * as ir from './ir.mts';
import { DOM_JS, seleniumRuntimeSupport } from './selenium-export.mts';

const SECRET = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DYNAMIC_LITERAL_TOKEN = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}|\{\{(RAND|timestamp|timestamp_ms|random(?::\d+)?|uuid|run_seq|(?:random|timestamp|timestamp_ms|uuid)_head:\d+)\}\}/g;
export const EXPORT_ENGINES = ['playwright', 'selenium'];

type CodegenRecord = Record<string, unknown>;

interface CodegenTabChange {
  active: string;
  closed?: string[];
  opened?: Array<{ id: string; url?: string }>;
}

interface CodegenFlow {
  start_url: string;
  actions?: CodegenRecord[];
  assertions?: CodegenRecord[];
  ensure_ready?: {
    enabled?: boolean;
    publish_actions?: CodegenRecord[];
    restock_actions?: CodegenRecord[];
    [key: string]: unknown;
  };
}

interface CodegenCase {
  id: string;
  title?: string;
  kind?: string;
  extensions: {
    automation: CodegenFlow & {
      setup_cases?: Array<{ automation: CodegenFlow }>;
    };
  };
}

interface CodegenProjectsMod {
  cases: (projectId: string) => CodegenCase[];
  config: (projectId: string) => { base_url: string; ignore_https_errors?: unknown; [key: string]: unknown };
  path: (projectId: string) => string;
}

interface CodegenRunnerMod {
  buildPlan: (ids: string[], casesById: Record<string, CodegenCase>) => Array<[string, ...unknown[]]>;
}

export function lit(value: unknown): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${lit(v)}`).join(', ')}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => lit(item)).join(', ')}]`;
  }
  if (typeof value !== 'string') {
    return JSON.stringify(value);
  }
  const matches = [...value.matchAll(DYNAMIC_LITERAL_TOKEN)];
  if (!matches.length) {
    return JSON.stringify(value);
  }
  const parts: string[] = [];
  let last = 0;
  for (const match of matches) {
    if (match.index > last) {
      parts.push(JSON.stringify(value.slice(last, match.index)));
    }
    if (match[1]) {
      parts.push(`env(${JSON.stringify(match[1])})`);
    } else if (match[2] === 'RAND') {
      parts.push('RAND');
    } else {
      parts.push(`builtinVar(${JSON.stringify(match[2])})`);
    }
    last = match.index + match[0].length;
  }
  if (last < value.length) {
    parts.push(JSON.stringify(value.slice(last)));
  }
  return parts.join(' + ');
}

export function urlExpr(url: string): string {
  return url.includes('://') ? lit(url) : `BASE_URL + ${lit(url.startsWith('/') ? url : `/${url}`)}`;
}

export function tabStepExpr(step: CodegenRecord): string {
  const entries: string[] = [];
  for (const k of ['action', 'tab', 'active', 'url']) {
    if (Object.hasOwn(step, k)) {
      entries.push(`${JSON.stringify(k)}: ${k === 'url' ? urlExpr(String(step[k] ?? '')) : lit(step[k])}`);
    }
  }
  return `{${entries.join(', ')}}`;
}

export function tabChangeExpr(change: CodegenTabChange): string {
  const opened = (change.opened ?? []).map(
    (item) => `{id: ${lit(item.id)}, url: ${item.url ? urlExpr(item.url) : JSON.stringify('')}}`,
  );
  return `{active: ${lit(change.active)}, closed: ${lit(change.closed ?? [])}, opened: [${opened.join(', ')}]}`;
}

function stepDefinition(step: CodegenRecord): CodegenRecord {
  const definition: CodegenRecord = {};
  for (const [k, v] of Object.entries(step)) {
    if (k !== 'recording_result' && k !== 'selector' && k !== 'placeholder' && k !== 'role') {
      definition[k] = v;
    }
  }
  definition.name = step.name || ir.describe(step);
  definition.locators = ir.locators(step);
  return definition;
}

function assertionCall(step: CodegenRecord, browser: string): string {
  const definition = stepDefinition(step);
  if (step.transition_from && ir.locators(step.transition_from).length) {
    definition.transition_from = stepDefinition(step.transition_from as CodegenRecord);
  }
  return `await verify(new AssertionDriver(${browser}), ${lit(definition)});`;
}

function actionCall(step: CodegenRecord, browser: string): string {
  return `await execute(new AssertionDriver(${browser}), ${lit(stepDefinition(step))});`;
}

export function pwStep(step: CodegenRecord): string {
  if (Object.hasOwn(step, 'action')) {
    const op = String(step.action ?? '');
    if (op.startsWith('tab_')) {
      return `page = await tabs.action(${tabStepExpr(step)}, TIMEOUT);`;
    }
    if (op === 'goto') {
      return `await page.goto(${urlExpr(String(step.url ?? ''))}, { waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });`;
    }
    if (op === 'reload') {
      return "await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });";
    }
    return actionCall(step, 'page');
  }
  return assertionCall(step, 'page');
}

export function seStep(step: CodegenRecord): string {
  if (Object.hasOwn(step, 'assertion')) {
    return assertionCall(step, 'driver');
  }
  const op = String(step.action ?? '');
  if (op.startsWith('tab_')) {
    return `await tabs.action(${tabStepExpr(step)}, TIMEOUT);`;
  }
  if (op === 'goto') {
    return `await driver.get(${urlExpr(String(step.url ?? ''))});`;
  }
  if (op === 'reload') {
    return 'await driver.refresh();';
  }
  return actionCall(step, 'driver');
}

function sharedSupport() {
  return `
${exportedTurnSupport()}
function env(name) {
  const value = process.env[name];
  if (value === undefined) throw new Error('缺少凭据环境变量：' + name);
  return value;
}

function createBuiltins(seq = 1) {
  const nowMs = Date.now();
  const randHex = (len = 6) => randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
  const cache = {
    timestamp: String(Math.floor(nowMs / 1000)),
    timestamp_ms: String(nowMs),
    random: randHex(6),
    uuid: randomUUID(),
    run_seq: String(seq),
  };
  return (name) => {
    if (Object.hasOwn(cache, name)) return cache[name];
    const head = /^(random|timestamp|timestamp_ms|uuid)_head:(\\d+)$/.exec(name);
    if (head) return cache[head[1]].slice(0, Number.parseInt(head[2], 10));
    const match = /^random:(\\d+)$/.exec(name);
    if (!match) return '{{' + name + '}}';
    const len = Math.max(1, Math.min(32, Number.parseInt(match[1], 10)));
    cache[name] = randHex(len);
    return cache[name];
  };
}

let __builtins = createBuiltins(1);
function resetBuiltins(seq = 1) {
  __builtins = createBuiltins(seq);
}
function builtinVar(name) {
  return __builtins(name);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ignoreHttpsErrors(config, url) {
  if (config && config.ignore_https_errors !== undefined && config.ignore_https_errors !== null) {
    return Boolean(config.ignore_https_errors);
  }
  const raw = url || (config && config.base_url) || '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !u.hostname) return false;
    const h = u.hostname.replace(/^\\[|\\]$/g, '').replace(/\\.+$/, '').toLowerCase();
    if (!h) return false;
    const ipv4Local = (a, b) => a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254);
    if (/^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(h)) {
      const parts = h.split('.').map(Number);
      if (parts.every((n) => n >= 0 && n <= 255)) return ipv4Local(parts[0], parts[1]);
    }
    if (h.includes(':')) {
      let addr = h.split('%')[0];
      if (addr.includes('.')) {
        const lastColon = addr.lastIndexOf(':');
        const [a = 0, b = 0, c = 0, d = 0] = addr.slice(lastColon + 1).split('.').map(Number);
        addr = addr.slice(0, lastColon + 1) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
      }
      const [before, after = ''] = addr.split('::');
      const toWords = (part) => (part ? part.split(':').map((w) => Number.parseInt(w, 16)) : []);
      const head = toWords(before);
      const tail = addr.includes('::') ? toWords(after) : [];
      const words = addr.includes('::')
        ? [...head, ...Array.from({ length: Math.max(0, 8 - head.length - tail.length) }, () => 0), ...tail]
        : head;
      if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
        const w6 = words[6] ?? 0;
        return ipv4Local(w6 >> 8, w6 & 0xff);
      }
      const w0 = words[0] ?? 0;
      return (words.length === 8 && words.slice(0, 7).every((w) => w === 0) && words[7] === 1)
        || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xfe00) === 0xfc00;
    }
    return !h.includes('.') || ['.localhost', '.local', '.internal', '.lan'].some((suffix) => h.endsWith(suffix));
  } catch {
    return false;
  }
}

const POLL = 0.1;
const PRIMARY_GRACE = 1.5;
const LOCATOR = 'locator_not_found';
const STEP_TIMEOUT = 'timeout';

class StepError extends Error {
  constructor(category, message) {
    super(message);
    this.name = 'StepError';
    this.category = category;
  }
}

const ir = {
  locators: (step) => Array.isArray(step.locators) ? step.locators : [],
  describe: (step) => step.name || step.assertion || step.action || '步骤',
  describeLocator: (loc) => loc.by === 'role' ? (loc.role + (loc.name ? '「' + loc.name + '」' : '')) : (loc.by + ' ' + loc.value),
  absoluteUrl: (u, baseUrl) => u.includes('://') ? u : new URL(u.replace(/^\\/+/, ''), baseUrl.replace(/\\/+$/, '') + '/').href,
};

async function promptCaptcha() {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question('请输入验证码：')).trim();
  } finally {
    rl.close();
  }
}

class Tabs {
  static destination(url) {
    const parsed = new URL(url);
    const sensitive = /token|secret|password|passwd|authorization|api.?key|credential|session|signature|^(code|key|ticket|state)$/i;
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!sensitive.test(k)) params.append(k, v);
    }
    const q = params.toString();
    return parsed.protocol + '//' + parsed.host + parsed.pathname + (q ? '?' + q : '');
  }

  constructor(handles, activate, create, close, url, ready, current) {
    this.handles = handles;
    this.activate = activate;
    this.create = create;
    this.close = close;
    this.url = url;
    this.ready = ready;
    this.known = { t1: current };
    this.current = current;
  }

  async select(tab, timeout) {
    const handle = this.known[tab];
    const live = await this.handles();
    if (!handle || !live.includes(handle)) throw new Error('标签页不存在或已关闭：' + tab);
    await this.activate(handle);
    this.current = handle;
    await this.ready(handle, timeout);
    return handle;
  }

  async action(step, timeout) {
    const op = step.action;
    const tab = step.tab;
    if (op === 'tab_new') {
      if (Object.hasOwn(this.known, tab)) throw new Error('标签页编号不能重复使用：' + tab);
      this.known[tab] = await this.create(step.url);
      return this.select(tab, timeout);
    }
    if (op === 'tab_close') {
      const handle = this.known[tab];
      const live = await this.handles();
      if (!handle || !live.includes(handle)) throw new Error('标签页不存在或已关闭：' + tab);
      if (step.active === tab || live.length <= 1) throw new Error('不能关闭最后一个标签页');
      await this.close(handle);
      return this.select(step.active, timeout);
    }
    if (op === 'tab_switch') return this.select(tab, timeout);
    return this.current;
  }

  async sync(change, timeout) {
    if (!change) return this.current;
    const deadline = performance.now() + timeout * 1000;
    const pending = [...(change.opened || [])];
    const closed = change.closed || [];
    if (closed.some((t) => !Object.hasOwn(this.known, t))) throw new Error('要关闭的标签页从未打开');
    while (true) {
      const live = await this.handles();
      const knownVals = new Set(Object.values(this.known));
      const unknown = live.filter((h) => !knownVals.has(h));
      for (const item of [...pending]) {
        const matches = [];
        for (const h of unknown) {
          if (!item.url) continue;
          const hUrl = await this.url(h);
          if (!hUrl) continue;
          try {
            if (Tabs.destination(hUrl) === Tabs.destination(item.url)) matches.push(h);
          } catch {
            // Skip transient unparseable tab URLs while navigation is initializing.
          }
        }
        let handle = null;
        if (matches.length === 1) handle = matches[0];
        else if (unknown.length === 1 && pending.length === 1) handle = unknown[0];
        else continue;
        if (Object.hasOwn(this.known, item.id)) throw new Error('标签页编号不能重复使用：' + item.id);
        this.known[item.id] = handle;
        pending.splice(pending.indexOf(item), 1);
        unknown.splice(unknown.indexOf(handle), 1);
      }
      const gone = closed.every((t) => !live.includes(this.known[t]));
      if (!pending.length && gone) {
        return this.select(change.active, Math.max(0.1, (deadline - performance.now()) / 1000));
      }
      if (performance.now() >= deadline) throw new Error('等待新标签页打开或关闭超时');
      await this.ready(null, 0.05);
    }
  }
}

async function chooseLocator(driver, step, timeout, need = true) {
  let candidates = ir.locators(step);
  if (step.context) {
    candidates = candidates.map((c) => ({ ...c, context: step.context }));
  }
  if (!candidates.length) return [null, 0];
  const start = performance.now();
  let lastError = null;
  while (true) {
    const elapsed = (performance.now() - start) / 1000;
    const pool = need && elapsed < PRIMARY_GRACE ? candidates.slice(0, 1) : candidates;
    for (let i = 0; i < pool.length; i += 1) {
      const loc = pool[i];
      try {
        if ((await driver.count(loc)) > (loc.nth ?? 0)) return [loc, i];
      } catch (err) {
        if (!need || !(err instanceof StepError)) throw err;
        lastError = err;
      }
    }
    if (!need || elapsed >= timeout) {
      if (need) {
        if (lastError) throw lastError;
        throw new StepError(LOCATOR, '页面上找不到：' + candidates.map(ir.describeLocator).join(' / '));
      }
      return [candidates[0], 0];
    }
    await sleepMs(POLL * 1000);
  }
}

function sameText(a, b) {
  const n = (v) => String(v ?? '').trim().split(/\\s+/).filter(Boolean).join(' ');
  return n(a) === n(b);
}

const ROLE_SHORTHAND_SET = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);

function parseTargetLoc(spec, context = null) {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const loc = { ...spec };
    if (Array.isArray(context) && context.length && !loc.context) loc.context = context;
    return loc;
  }
  const raw = String(spec ?? '').trim();
  const withCtx = (loc) => (Array.isArray(context) && context.length ? { ...loc, context } : loc);
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0) {
    const kind = raw.slice(0, eqIdx).trim();
    const rawStr = String(spec ?? '');
    const rawVal = rawStr.slice(rawStr.indexOf('=') + 1);
    const val = kind === 'text' ? rawVal : rawVal.trim();
    if (['testid', 'text', 'label', 'placeholder', 'xpath', 'css'].includes(kind) && val) return withCtx({ by: kind, value: val });
    if (ROLE_SHORTHAND_SET.has(kind) && val) return withCtx({ by: 'role', role: kind, name: val });
    if (kind === 'role' && val) {
      const bMatch = /^([a-z0-9_-]+)\\[\\s*name\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\]]*))\\s*\\]$/i.exec(val);
      if (bMatch) {
        const role = bMatch[1];
        const name = bMatch[2] ?? bMatch[3] ?? bMatch[4]?.trim() ?? null;
        return withCtx(name ? { by: 'role', role, name } : { by: 'role', role });
      }
      const cIdx = val.indexOf(':');
      const role = cIdx === -1 ? val : val.slice(0, cIdx);
      const name = cIdx === -1 ? null : (val.slice(cIdx + 1) || null);
      return withCtx(name !== null ? { by: 'role', role, name } : { by: 'role', role });
    }
  }
  if (raw.startsWith('//') || raw.startsWith('.//')) return withCtx({ by: 'xpath', value: raw });
  return withCtx({ by: 'css', value: raw });
}

const pageNumberSeparators = ${pageNumberSeparators.toString()};
const parseNumVal = ${parseNumericValue.toString()};

function parseDeclaredTotalVal(raw) {
  const direct = parseNumVal(raw, 'integer');
  if (direct !== null && direct >= 0) return direct;
  const text = String(raw ?? '').trim();
  const m = /(?:共|总计|总数|total)[:\\s]*([\\d,]+)/i.exec(text) || /([\\d,]+)\\s*(?:条|项|笔|行|记录)/.exec(text);
  if (!m) return null;
  const parsed = Number.parseInt(m[1].replace(/,/g, ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function calcTolerance(valueKind = 'currency', rowCount = 1, customTol = null) {
  if (typeof customTol === 'number' && Number.isFinite(customTol) && customTol >= 0) return customTol;
  if (valueKind === 'integer') return 0;
  if (valueKind === 'percentage') return 0.05;
  if (valueKind === 'percentage_sum') return Math.min(0.5, Number((0.01 * Math.max(1, rowCount)).toFixed(4)));
  return 0.01;
}

function evalArithExpr(expression, variables = {}, separators = null) {
  const expr = String(expression || '');
  const tokens = [];
  let idx = 0;
  while (idx < expr.length) {
    const ch = expr[idx];
    if (/\\s/.test(ch)) { idx += 1; continue; }
    if ('+-*/()'.includes(ch)) { tokens.push({ t: 'op', v: ch }); idx += 1; continue; }
    if (/\\d|\\./.test(ch)) {
      let num = ch;
      idx += 1;
      while (idx < expr.length && /[\\d.]/.test(expr[idx])) { num += expr[idx]; idx += 1; }
      const val = Number(num);
      if (!Number.isFinite(val)) throw new Error('Invalid number: ' + num);
      tokens.push({ t: 'num', v: val });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = ch;
      idx += 1;
      while (idx < expr.length && /[A-Za-z0-9_]/.test(expr[idx])) { ident += expr[idx]; idx += 1; }
      tokens.push({ t: 'var', v: ident });
      continue;
    }
    throw new Error('Unsupported token: ' + ch);
  }
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];
  function primary() {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of formula');
    if (tok.t === 'op' && (tok.v === '+' || tok.v === '-')) {
      consume();
      const v = primary();
      return tok.v === '-' ? -v : v;
    }
    if (tok.t === 'op' && tok.v === '(') {
      consume();
      const v = addSub();
      const close = consume();
      if (!close || close.v !== ')') throw new Error('Unmatched parenthesis');
      return v;
    }
    if (tok.t === 'num') { consume(); return tok.v; }
    if (tok.t === 'var') {
      consume();
      if (!Object.hasOwn(variables, tok.v)) throw new Error('Missing variable: ' + tok.v);
      const parsed = parseNumVal(variables[tok.v], 'currency', separators);
      if (parsed === null) throw new Error('Non-numeric variable: ' + tok.v);
      return parsed;
    }
    throw new Error('Unexpected token: ' + tok.v);
  }
  function mulDiv() {
    let left = primary();
    while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/')) {
      const op = consume().v;
      const right = primary();
      if (op === '/') {
        if (right === 0) throw new Error('Division by zero');
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }
  function addSub() {
    let left = mulDiv();
    while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
      const op = consume().v;
      const right = mulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  const out = addSub();
  if (pos < tokens.length) throw new Error('Unexpected trailing token: ' + tokens[pos].v);
  return out;
}

async function readNumericText(driver, locator) {
  const text = await driver.read(locator, 'text');
  if (String(text ?? '').trim()) return text;
  try {
    const val = await driver.read(locator, 'value');
    if (val !== null && val !== undefined && String(val).trim()) return String(val);
  } catch {
    // Non-input elements do not support value reads.
  }
  return text;
}

async function isLocatorVisible(driver, locator) {
  if ((await driver.count(locator)) <= (locator.nth ?? 0)) return false;
  try {
    return Boolean(await driver.read(locator, 'visible'));
  } catch (err) {
    if (err instanceof StepError && err.category === LOCATOR) return false;
    throw err;
  }
}

async function evaluateAssertion(driver, step, locator) {
  const op = step.assertion;
  const expected = step.expected;
  if (op === 'reply_contains' || op === 'reply_equals' || op === 'reply_json') {
    const reply = turnStates.get(driver.page ?? driver.wd ?? driver)?.reply;
    return [testReply(op, reply, expected), reply ?? '没有本轮回复'];
  }
  if (op === 'url') { const u = await driver.url(); return [u === expected, u]; }
  if (op === 'url_contains') { const u = await driver.url(); return [String(u).includes(String(expected)), u]; }
  if (op === 'title') { const t = await driver.title(); return [sameText(expected, t), t]; }
  const count = await driver.count(locator);
  if (op === 'count') {
    if (expected && typeof expected === 'object') {
      const eqOk = !Number.isInteger(expected.eq) || count === expected.eq;
      const minOk = !Number.isInteger(expected.min) || count >= expected.min;
      const maxOk = !Number.isInteger(expected.max) || count <= expected.max;
      return [eqOk && minOk && maxOk, count];
    }
    return [count === Number(expected), count];
  }
  if (op === 'min_count') return [count >= Number(expected), count];
  const stepCtx = locator?.context || step.context || null;
  if (op === 'table_sum_equals') {
    const rowValues = [];
    for (let i = 0; i < count; i += 1) {
      rowValues.push(await readNumericText(driver, { ...locator, nth: i }));
    }
    const summaryLoc = parseTargetLoc(step.summary_target, stepCtx);
    if ((await driver.count(summaryLoc)) <= (summaryLoc.nth ?? 0)) return [false, '未找到汇总元素'];
    const summaryText = await readNumericText(driver, summaryLoc);
    const pg = step.pagination && typeof step.pagination === 'object' ? step.pagination : {};
    let hasNext = Boolean(pg.has_next_page);
    if (pg.next_page_target) {
      const nextLoc = parseTargetLoc(pg.next_page_target, stepCtx);
      if ((await driver.count(nextLoc)) > (nextLoc.nth ?? 0)) {
        const vis = await driver.read(nextLoc, 'visible');
        const en = await driver.read(nextLoc, 'enabled');
        const ariaDis = await driver.read(nextLoc, 'attribute', 'aria-disabled');
        const cls = await driver.read(nextLoc, 'attribute', 'class');
        hasNext = vis !== false && en !== false && String(ariaDis ?? '').toLowerCase() !== 'true'
          && !(typeof cls === 'string' && /\\bdisabled\\b/i.test(cls));
      }
    }
    let declaredTotal = Number(pg.declared_total || 0);
    if (pg.total_count_target) {
      const totalLoc = parseTargetLoc(pg.total_count_target, stepCtx);
      if ((await driver.count(totalLoc)) > (totalLoc.nth ?? 0)) {
        const parsedTotal = parseDeclaredTotalVal(await driver.read(totalLoc, 'text'));
        if (parsedTotal !== null) declaredTotal = parsedTotal;
      }
    }
    const truncated = !pg.collect_all_pages && (hasNext || (declaredTotal > 0 && count < declaredTotal));
    if (truncated) {
      const mode = pg.mode || 'auto_detect';
      if (mode === 'require_single_page') {
        return [false, '当前页 ' + count + ' 条少于总计 ' + (declaredTotal || '未知') + ' 条，未加载全量数据'];
      }
      return [false, '当前页 ' + count + ' 条 < 总计 ' + (declaredTotal || '多页') + ' 条，未验证全表合计'];
    }
    const kind = step.value_kind || 'currency';
    const separators = await pageNumberSeparators(driver, parseTargetLoc('css=html', stepCtx));
    const parsedSummary = parseNumVal(summaryText, kind, separators);
    if (parsedSummary === null) return [false, String(summaryText ?? '')];
    let sum = 0;
    for (const cell of rowValues) {
      const v = parseNumVal(cell, kind, separators);
      if (v === null) return [false, String(cell ?? '')];
      sum += v;
    }
    const tol = calcTolerance(kind, rowValues.length, step.tolerance ?? null);
    const passed = kind === 'integer' ? Math.round(sum) === parsedSummary : Math.abs(sum - parsedSummary) <= tol + 1e-9;
    return [passed, parsedSummary];
  }
  if (op === 'hidden') {
    const vis = await isLocatorVisible(driver, locator);
    return [!vis, vis ? '可见' : '不可见'];
  }
  if (count <= (locator.nth ?? 0)) return [false, '未找到元素'];
  if (op === 'formula_equals') {
    const actualText = await readNumericText(driver, locator);
    const resolvedVars = { ...(step.variables || {}) };
    for (const [varName, targetSpec] of Object.entries(step.variables_targets || {})) {
      const varLoc = parseTargetLoc(targetSpec, stepCtx);
      if ((await driver.count(varLoc)) <= (varLoc.nth ?? 0)) return [false, '未找到变量元素：' + varName];
      resolvedVars[varName] = await readNumericText(driver, varLoc);
    }
    try {
      const kind = step.value_kind || 'currency';
      const separators = await pageNumberSeparators(driver, parseTargetLoc('css=html', stepCtx));
      const expectedVal = evalArithExpr(step.expression, resolvedVars, separators);
      const actualVal = parseNumVal(actualText, kind, separators);
      if (actualVal === null) return [false, String(actualText ?? '')];
      const tol = calcTolerance(kind, 1, step.tolerance ?? null);
      const passed = kind === 'integer' ? Math.round(expectedVal) === actualVal : Math.abs(expectedVal - actualVal) <= tol + 1e-9;
      return [passed, actualVal];
    } catch (err) {
      return [false, '公式计算失败：' + (err?.message || 'Error')];
    }
  }
  if (op === 'visible') {
    const vis = Boolean(await driver.read(locator, 'visible'));
    return [vis, vis ? '可见' : '不可见'];
  }
  if (op === 'enabled' || op === 'disabled') {
    const en = Boolean(await driver.read(locator, 'enabled'));
    return [op === 'enabled' ? en : !en, en ? '可用' : '禁用'];
  }
  if (op === 'checked') {
    const actual = await driver.read(locator, 'checked');
    return [actual === Boolean(expected ?? true), actual];
  }
  if (op === 'attribute') {
    const actual = await driver.read(locator, 'attribute', step.attribute);
    const wanted = String(expected);
    if (step.attribute === 'class' && actual !== null && actual !== undefined) {
      return [String(actual).split(/\\s+/).includes(wanted), actual];
    }
    return [actual !== null && actual !== undefined && String(actual) === wanted, actual];
  }
  const actual = await driver.read(locator, op === 'value' ? 'value' : 'text');
  if (op === 'contains') return [String(actual).includes(String(expected)), actual];
  if (op === 'not_contains') return [!String(actual).includes(String(expected)), actual];
  return [sameText(expected, actual), actual];
}

async function checkAssertion(driver, step, timeout) {
  const started = performance.now();
  const stable = Number(step.stable_for_seconds ?? 0);
  const budget = Math.max(Number(step.timeout_seconds ?? timeout), stable);
  const source = step.transition_from ? { locators: ir.locators(step), context: step.context || [], ...step.transition_from } : null;
  let phase = source ? 'transition_from' : 'postcondition';
  let since = null;
  let passed = false;
  let actual = null;
  let now = started;
  while (true) {
    const targetStep = phase === 'transition_from' ? source : step;
    try {
      const [loc] = await chooseLocator(driver, targetStep, 0, false);
      const [ok, val] = await evaluateAssertion(driver, targetStep, loc);
      passed = ok;
      actual = val;
    } catch (err) {
      passed = false;
      actual = '读取失败：' + (err instanceof StepError ? err.message : (err?.name || 'Error'));
    }
    now = performance.now();
    const elapsedSec = (now - started) / 1000;
    if (phase === 'transition_from') {
      if (passed) { phase = 'postcondition'; continue; }
    } else {
      since = passed ? (since === null ? now : since) : null;
      if (passed && (now - since) / 1000 >= stable) { phase = 'complete'; break; }
      if (!passed && step.mode === 'always') break;
    }
    if (elapsedSec >= budget) { passed = false; break; }
    await sleepMs(Math.min(POLL, Math.max(0, budget - elapsedSec)) * 1000);
  }
  const shownExpected = step.expected ?? (step.assertion === 'table_sum_equals' ? step.summary_target : (step.assertion === 'formula_equals' ? step.expression : true));
  return { name: step.name || ir.describe(step), passed, expected: shownExpected, actual, phase, elapsed_ms: Math.round(now - started) };
}

async function performAction(driver, step, baseUrl, timeout) {
  const op = step.action;
  const stepTimeout = Number(step.timeout_seconds ?? timeout);
  if (op === 'goto') { await driver.goto(ir.absoluteUrl(step.url, baseUrl)); return false; }
  if (op === 'reload') { await driver.reload(); return false; }
  if (op === 'dialog') { await driver.handleDialog(step.response, step.prompt_text ?? null); return false; }
  if (op === 'frame_enter') {
    const [locator, fallback] = await chooseLocator(driver, step, stepTimeout, false);
    await driver.enterFrame(locator, stepTimeout * 1000, step);
    return Boolean(fallback);
  }
  if (op === 'frame_exit') {
    await driver.exitFrame(step.to ?? 'top');
    return false;
  }
  if (op === 'ai_begin' || op === 'wait_ai_idle') {
    const result = await replayTurn(driver, step);
    if (result?.timedOut) throw new StepError(STEP_TIMEOUT, '未确认本轮回复完成，等待超时');
    return false;
  }
  const actionDeadline = performance.now() + stepTimeout * 1000;
  const need = op !== 'wait_hidden';
  let [locator, fallback] = await chooseLocator(driver, step, stepTimeout, need);
  if (op === 'press') {
    await driver.press(locator, step.key);
  } else if (op === 'drag') {
    const [destination, alt] = await chooseLocator(driver, { locators: step.destination, context: step.context ?? [] }, stepTimeout, true, { forAction: true });
    fallback ||= alt;
    await driver.act(locator, op, destination, actionDeadline);
  } else if (op === 'fill' || op === 'type' || op === 'select') {
    await driver.act(locator, op, step.value);
  } else if (op === 'upload') {
    await driver.act(locator, 'upload', Array.isArray(step.files) ? step.files : [step.files]);
  } else if (op === 'captcha') {
    await chooseLocator(driver, { locators: step.image, context: step.image_context || step.context || [] }, stepTimeout);
    await driver.act(locator, 'fill', await promptCaptcha());
  } else if (op === 'wait_visible' || op === 'wait_hidden') {
    const wanted = op === 'wait_visible';
    const deadline = performance.now() + stepTimeout * 1000;
    while (true) {
      const [cand, sel] = await chooseLocator(driver, step, 0, false);
      locator = cand;
      fallback = Math.max(fallback, sel);
      const vis = (await driver.count(locator)) > (locator.nth ?? 0) && Boolean(await driver.read(locator, 'visible'));
      if (vis === wanted) break;
      if (performance.now() >= deadline) throw new StepError(STEP_TIMEOUT, '等待超时：' + ir.describe(step));
      await sleepMs(POLL * 1000);
    }
  } else {
    await driver.act(locator, op, null, actionDeadline);
  }
  return Boolean(fallback);
}

async function execute(driver, step) {
  const fallback = await performAction(driver, step, BASE_URL, TIMEOUT);
  if (fallback) process.stdout.write('已使用备选定位\\n');
  return fallback;
}

async function verify(driver, step) {
  const result = await checkAssertion(driver, step, TIMEOUT);
  if (!result.passed) {
    throw new Error(
      result.name + '：期望 ' + JSON.stringify(result.expected) + '，实际 ' + JSON.stringify(result.actual)
      + '；阶段 ' + result.phase + '，已等待 ' + result.elapsed_ms + ' ms',
    );
  }
  return result;
}

async function ensureReady(driver, cfg) {
  if (!cfg || !cfg.enabled) return;
  if (cfg.status_target) {
    const loc = parseTargetLoc(cfg.status_target, []);
    const wanted = Array.isArray(cfg.target_status) && cfg.target_status.length ? cfg.target_status : ['已上架', '在售', '启用', 'active'];
    if ((await driver.count(loc)) > (loc.nth ?? 0)) {
      const cur = String((await driver.read(loc, 'text')) ?? '').trim().toLowerCase();
      const ok = wanted.some((w) => {
        const t = String(w ?? '').trim().toLowerCase();
        return t && (cur === t || (!cur.includes('inactive') && !cur.includes('未' + t) && cur.includes(t)));
      });
      if (!ok && Array.isArray(cfg.publish_actions)) {
        for (const act of cfg.publish_actions) await execute(driver, act);
      }
    }
  }
  if (cfg.stock_target) {
    const loc = parseTargetLoc(cfg.stock_target, []);
    const minStock = Number(cfg.min_stock ?? 1);
    if ((await driver.count(loc)) > (loc.nth ?? 0)) {
      const readStock = async () => {
        if ((await driver.count(loc)) <= (loc.nth ?? 0)) return null;
        return parseNumVal(await readNumericText(driver, loc), 'integer');
      };
      let actual = await readStock();
      if ((actual ?? 0) < minStock && Array.isArray(cfg.restock_actions) && cfg.restock_actions.length) {
        for (const act of cfg.restock_actions) await execute(driver, act);
        const deadline = performance.now() + Math.min(TIMEOUT, 3) * 1000;
        while (true) {
          actual = await readStock();
          if (actual !== null && actual >= minStock) break;
          if (performance.now() >= deadline) throw new Error('自动补库存兜底后库存仍不足：当前为 ' + (actual ?? '未读到') + '，要求至少 ' + minStock);
          await sleepMs(POLL * 1000);
        }
      }
    }
  }
}
`;
}

function playwrightRuntimeSupport() {
  return `
class PlaywrightAction {
  constructor(page, tabs, change) {
    this.page = page;
    this.tabs = tabs;
    this.change = change || {};
  }

  canSwallow(error) {
    const msg = String(error?.message ?? '');
    if (!msg.includes('Target page, context or browser has been closed') && error?.name !== 'TargetClosedError') return false;
    const closed = (this.change.closed || []).map((t) => this.tabs.known[t]);
    const active = this.tabs.known[this.change.active];
    const browser = this.page.context().browser();
    return Boolean(closed.includes(this.page) && this.page.isClosed() && browser && browser.isConnected()
      && active && active !== this.page && this.page.context().pages().includes(active) && !active.isClosed());
  }
}

async function playwrightTabs(page) {
  const context = page.context();
  for (const other of context.pages()) {
    if (other !== page) await other.close();
  }
  return new Tabs(
    () => context.pages(),
    (h) => h.bringToFront(),
    async (url) => { const c = await context.newPage(); await c.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 }); return c; },
    (h) => h.close(),
    (h) => h.url(),
    async (h, t) => { if (h === null) await sleepMs(t * 1000); else await h.waitForLoadState('domcontentloaded', { timeout: t * 1000 }); },
    page,
  );
}

const pendingDialogs = new WeakMap();
const pageFrameStacks = new WeakMap();
const pageFrameWatches = new WeakMap();

${within.toString()}

${frameHostState.toString()}

// A child frame shows its buttons before its scripts have bound them: give its document time to finish loading, once.
${settleFrame.toString()}
const DOM_FIND_FN = new Function('root', 'locator', 'return (' + DOM_JS + ')(root).find(locator);');
const READ_FORM_CONTROL_VALUE_FN = ${readFormControlValueExpr};
// sensitive_input_redacted: password, OTP, and payment (cc-*) inputs intentionally read as '' (no plaintext or length leaked).
const READ_SAFE_INPUT_VALUE_FN = ${readSafeInputValueExpr};

${normalizeFramePath.toString()}

${extractFrameIdentity.toString()}

${dragBetween.toString()}
class AssertionDriver {
  constructor(page) {
    this.page = page;
    this.timeoutMs = Math.round(TIMEOUT * 1000);
  }

  get _frameStack() {
    let stack = pageFrameStacks.get(this.page);
    if (!stack) {
      stack = [];
      pageFrameStacks.set(this.page, stack);
    }
    return stack;
  }

  set _frameStack(value) {
    pageFrameStacks.set(this.page, value);
  }

  _activeFrame() {
    const stack = this._frameStack;
    while (stack.length && stack.at(-1)?.isDetached?.()) stack.pop();
    return stack.length ? stack.at(-1) : this.page.mainFrame();
  }

  async _settleFrames(deadline = performance.now() + this.timeoutMs, only = null) {
    try {
      const page = this.page;
      let watch = pageFrameWatches.get(page);
      if (!watch) {
        watch = { settled: new WeakSet(), busy: new WeakSet() };
        pageFrameWatches.set(page, watch);
        page.on('framenavigated', (frame) => { watch.settled.delete(frame); });
      }
      const main = page.mainFrame();
      const fresh = (only ? [only] : page.frames()).filter((frame) => frame !== main && !frame.isDetached() && !watch.settled.has(frame));
      if (!fresh.length) return;
      const budget = Math.min(10000, deadline - performance.now() - 3000);
      if (budget <= 0) return;
      await Promise.all(fresh.map((frame) => settleFrame(frame, watch, budget, frame === only)));
    } catch {
      // Waiting is best-effort; the action itself reports what is wrong with the page.
    }
  }

  async goto(url) {
    this._frameStack = [];
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
  }

  async reload() {
    this._frameStack = [];
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
  }

  async enterFrame(locator, timeoutMs = 20000, step = null) {
    const deadline = performance.now() + Math.max(0, Number(timeoutMs) || 0);
    const candidates = [];
    if (locator) candidates.push(locator);
    for (const item of (step && step.locators) || []) {
      if (item !== locator) candidates.push(item);
    }
    const { wantedPath, srcHint, hasIdentity } = extractFrameIdentity(candidates, (locator && locator.frame_url) || (step && step.frame_url) || '');
    while (true) {
      const currentFrame = this._activeFrame();
      if (candidates.length) {
        let root = null;
        try {
          root = await currentFrame.evaluateHandle(() => document);
          for (const cand of candidates) {
            const matches = await AssertionDriver._query(root, cand);
            const wanted = cand.nth ?? 0;
            const node = matches.length > wanted ? matches[wanted] : null;
            for (const m of matches) { if (m !== node) await m.dispose(); }
            if (!node) continue;
            try {
              const target = await node.contentFrame();
              if (target && !target.isDetached()) {
                this._frameStack.push(target);
                await this._settleFrames(deadline, target);
                return;
              }
            } finally { await node.dispose(); }
          }
        } catch {
          // Retry or fall back to mounted child frames.
        } finally {
          if (root) await root.dispose().catch(() => {});
        }
      }
      const nonBlank = currentFrame.childFrames().filter((f) => !f.isDetached() && f.url() && !/^about:blank$/i.test(f.url()));
      if (wantedPath || srcHint) {
        const matched = nonBlank.find((f) => (
          (wantedPath && normalizeFramePath(f.url()) === wantedPath)
          || (srcHint && f.url().includes(srcHint))
        ));
        if (matched) { this._frameStack.push(matched); await this._settleFrames(deadline, matched); return; }
      }
      if (!hasIdentity && nonBlank.length === 1) { this._frameStack.push(nonBlank[0]); await this._settleFrames(deadline, nonBlank[0]); return; }
      if (performance.now() >= deadline) throw new StepError(LOCATOR, '找不到目标 iframe');
      await sleepMs(100);
    }
  }

  async exitFrame(to = 'top') {
    if (to === 'parent' && this._frameStack.length > 0) this._frameStack.pop();
    else this._frameStack = [];
  }

  static async _query(root, locator) {
    try {
      const result = await root.evaluateHandle(DOM_FIND_FN, locator);
      try {
        const props = await result.getProperties();
        const out = [];
        for (const h of props.values()) {
          const el = h.asElement();
          if (el) out.push(el);
          else await h.dispose();
        }
        return out;
      } finally {
        await result.dispose();
      }
    } catch (error) {
      let message = String(error?.message ?? error).split(/\\r?\\n/)[0];
      if (message.includes('业务目标不唯一：')) message = message.slice(message.indexOf('业务目标不唯一：'));
      throw new StepError(LOCATOR, '定位读取失败：' + message);
    }
  }

  async _root(path) {
    let frame = path.length === 0 ? this._activeFrame() : this.page.mainFrame();
    let root;
    try {
      root = await frame.evaluateHandle(() => document);
    } catch (error) {
      throw new StepError(LOCATOR, '定位上下文读取失败：' + ((error && error.name) || 'Error'));
    }
    try {
      for (let i = 0; i < path.length; i += 1) {
        const segment = path[i];
        let node = null;
        for (const cand of segment.locators) {
          const matches = await AssertionDriver._query(root, cand);
          const wanted = cand.nth ?? 0;
          node = matches.length > wanted ? matches[wanted] : null;
          for (const m of matches) { if (m !== node) await m.dispose(); }
          if (node !== null) break;
        }
        if (!node) throw new StepError(LOCATOR, '第 ' + (i + 1) + ' 层 ' + segment.kind + ' 上下文未找到');
        let nextRoot;
        try {
          if (segment.kind === 'frame') {
            frame = await node.contentFrame();
            if (!frame) throw new StepError(LOCATOR, '第 ' + (i + 1) + ' 层上下文不是已加载的 iframe');
            nextRoot = await frame.evaluateHandle(() => document);
          } else {
            nextRoot = await node.evaluateHandle((el) => el.shadowRoot);
            if (await nextRoot.evaluate((r) => r === null)) {
              await nextRoot.dispose();
              throw new StepError(LOCATOR, '第 ' + (i + 1) + ' 层没有开放的 Shadow DOM');
            }
          }
        } finally {
          await node.dispose();
        }
        await root.dispose();
        root = nextRoot;
      }
      return [frame, root];
    } catch (error) {
      await root.dispose();
      throw error;
    }
  }

  async _all(locator) {
    const context = locator.context || [];
    const hasFrameContext = context.some((seg) => seg && seg.kind === 'frame');
    let savedRootError = null;
    try {
      const [, root] = await this._root(context);
      try {
        const found = await AssertionDriver._query(root, locator);
        if (found.length > 0) return found;
        if (context.length && !hasFrameContext) return [];
      } finally { await root.dispose(); }
    } catch (error) {
      if (error instanceof StepError && error.category === LOCATOR && hasFrameContext) savedRootError = error;
      else throw error;
    }
    const main = this.page.mainFrame();
    for (const frame of this.page.frames()) {
      if (frame === main) continue;
      try {
        const subRoot = await frame.evaluateHandle(() => document);
        try {
          const found = await AssertionDriver._query(subRoot, locator);
          if (found.length > 0) return found;
        } finally { await subRoot.dispose(); }
      } catch {
        // Ignore detached frames during fallback scan.
      }
    }
    if (savedRootError) throw savedRootError;
    return [];
  }

  async _one(locator) {
    const found = await this._all(locator);
    const index = locator.nth ?? 0;
    const node = found.length > index ? found[index] : null;
    for (const item of found) { if (item !== node) await item.dispose(); }
    if (!node) throw new StepError(LOCATOR, '页面上找不到：' + ir.describeLocator(locator));
    return node;
  }

  async count(locator) {
    const found = await this._all(locator);
    try { return found.length; } finally { for (const n of found) await n.dispose(); }
  }

  async read(locator, what, arg = null) {
    const node = await this._one(locator);
    try {
      if (what === 'visible') return await node.isVisible();
      if (what === 'checked') return await node.isChecked();
      if (what === 'enabled') return await node.isEnabled();
      // sensitive_input_redacted: returns '' for password/OTP/cc-* inputs (never leaks plaintext or length).
      if (what === 'value') return await node.evaluate(READ_SAFE_INPUT_VALUE_FN);
      if (what === 'attribute') return await node.getAttribute(arg);
      return await node.evaluate(READ_FORM_CONTROL_VALUE_FN);
    } finally { await node.dispose(); }
  }

  async act(locator, op, value, deadline = performance.now() + this.timeoutMs) {
    await this._settleFrames(deadline);
    const node = await this._one(locator);
    const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
    try {
      await node.scrollIntoViewIfNeeded({ timeout: remaining() });
      if (op === 'fill') await node.fill(value);
      else if (op === 'type') await node.pressSequentially(value);
      else if (op === 'select') await node.selectOption(value);
      else if (op === 'drag') {
        const target = await this._one(value);
        try { await dragBetween(this.page, node, target); } finally { await target.dispose(); }
      }
      else if (op === 'upload') await node.setInputFiles(value);
      else await node[op]({ timeout: remaining() });
    } finally { await node.dispose(); }
  }

  async handleDialog(response, promptText = null) {
    pendingDialogs.set(this.page, { response, promptText });
  }

  async press(locator, key) {
    if (locator) {
      const node = await this._one(locator);
      try { await node.press(key); } finally { await node.dispose(); }
    } else {
      await this.page.keyboard.press(key);
    }
  }

  url() { return this.page.url(); }
  title() { return this.page.title(); }
}
`;
}

const RESERVED_CASE_FN_NAMES = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package',
  'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'arguments', 'eval', 'undefined', 'nan', 'infinity',
  // Top-level identifiers (lowercased) in generated Playwright and Selenium ESM scripts.
  'main', 'dom_js', 'base_url', 'timeout', 'rand', 'playwrightaction', 'webdriverclient',
  'playwrighttabs', 'seleniumtabs', 'tabs', 'ignorehttpserrors', 'resolvetemplate', 'readsecret',
  'pick', 'findindom', 'matchtext', 'sameorigin', 'destinationurl', 'saferegex', 'urlexpr',
  'checkurl', 'waitcondition', 'chromium', 'spawn', 'randombytes', 'randomuuid', 'net', 'createinterface',
  'createbuiltins', '__builtins', 'resetbuiltins', 'builtinvar', 'sleepms', 'poll', 'primary_grace',
  'locator', 'step_timeout', 'steperror', 'ir', 'env', 'promptcaptcha', 'chooselocator', 'sametext',
  'parsetargetloc', 'pagenumberseparators', 'parsenumval', 'parsedeclaredtotalval', 'calctolerance',
  'evalarithexpr', 'readnumerictext', 'islocatorvisible', 'evaluateassertion', 'checkassertion',
  'performaction', 'execute', 'verify', 'turnstates', 'readturn', 'waitforreply', 'testreply',
  'sampleturn', 'replayturn', 'pendingdialogs', 'pageframestacks', 'pageframewatches', 'wdframestacks',
  'within', 'framehoststate', 'settleframe', 'dom_find_fn', 'role_shorthand_set',
  'read_form_control_value_fn', 'read_safe_input_value_fn', 'normalizeframepath', 'extractframeidentity',
  'dragbetween', 'assertiondriver', 'ensureready', 'element_key', 'keys', 'findfreeport',
]);

function sanitizeCaseFnName(rawId: unknown, usedNames: Set<string>): string {
  let base = String(rawId ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!base || !/^[a-z_]/.test(base) || RESERVED_CASE_FN_NAMES.has(base)) {
    base = `case_${base || 'step'}`;
  }
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate) || RESERVED_CASE_FN_NAMES.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function buildCaseFunction(caseObj: CodegenCase, engine: string, usedNames: Set<string>): [string, string] {
  const automation = caseObj.extensions.automation;
  const name = sanitizeCaseFnName(caseObj.id, usedNames);
  const [arg, opener, emit]: [string, string, (step: CodegenRecord) => string] = engine === 'playwright'
    ? ['page', 'await page.goto', pwStep]
    : ['driver', 'await driver.get', seStep];
  const factory = engine === 'playwright' ? 'playwrightTabs' : 'seleniumTabs';
  const flows = [...(automation.setup_cases ?? []).map((s) => s.automation), automation];
  const firstFlow = flows[0];
  const body = [
    `async function ${name}(${arg}) {`,
    ...`${caseObj.id} ${caseObj.title ?? ''}`.split(/\r?\n/).map((line) => `  // ${line}`),
    `  const tabs = await ${factory}(${arg});`,
    engine === 'playwright'
      ? `  ${opener}(${urlExpr(firstFlow?.start_url ?? '')}, { waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });`
      : `  ${opener}(${urlExpr(firstFlow?.start_url ?? '')});`,
  ];
  if (engine === 'playwright') {
    body.push('  await page.bringToFront();');
  }
  for (let flowIdx = 0; flowIdx < flows.length; flowIdx += 1) {
    const flow = flows[flowIdx];
    if (!flow) continue;
    if (flowIdx > 0) {
      body.push(`  await new AssertionDriver(${arg}).exitFrame('top');`);
    }
    for (const step of [...(flow.actions ?? []), ...(flow.assertions ?? [])]) {
      for (const line of ir.describe(step).split(/\r?\n/)) {
        body.push(`  // ${line}`);
      }
      const tabs = step.tabs as CodegenTabChange | undefined;
      if (engine === 'playwright' && step.action && tabs?.closed?.length) {
        body.push(`  {`);
        body.push(`    const __scope = new PlaywrightAction(page, tabs, ${tabChangeExpr(tabs)});`);
        body.push(`    try { ${emit(step)} } catch (__err) { if (!__scope.canSwallow(__err)) throw __err; }`);
        body.push(`  }`);
      } else {
        body.push(`  ${emit(step)}`);
      }
      if (tabs) {
        const prefix = engine === 'playwright' ? 'page = ' : '';
        body.push(`  ${prefix}await tabs.sync(${tabChangeExpr(tabs)}, TIMEOUT);`);
      }
    }
    if (flow.ensure_ready?.enabled) {
      const normEr = {
        ...flow.ensure_ready,
        ...(Array.isArray(flow.ensure_ready.publish_actions) ? { publish_actions: flow.ensure_ready.publish_actions.map(stepDefinition) } : {}),
        ...(Array.isArray(flow.ensure_ready.restock_actions) ? { restock_actions: flow.ensure_ready.restock_actions.map(stepDefinition) } : {}),
      };
      body.push(`  await ensureReady(new AssertionDriver(${arg}), ${lit(normEr)});`);
    }
  }
  if (engine === 'playwright') {
    body.push('  return page;');
  }
  body.push('}');
  return [name, body.join('\n')];
}

export function script(
  chain: CodegenCase[],
  baseUrl: string,
  engine: string,
  { config = null }: { config?: { ignore_https_errors?: unknown } | null } = {},
): string {
  const usedNames = new Set<string>();
  const functions = chain.map((c) => buildCaseFunction(c, engine, usedNames));
  const serializedChain = JSON.stringify(chain);
  const wanted = [...new Set(Array.from(serializedChain.matchAll(SECRET), (m) => m[1]))].sort();
  const lastCase = chain.at(-1);
  const notes = [
    `${lastCase?.id ?? ''} ${lastCase?.title ?? ''}`,
    '',
    '由 autoSkill 根据录制生成的独立回放脚本；运行它不需要 autoSkill。',
    `浏览器默认显示，设置 HEADED=0 可隐藏。可用环境变量：BASE_URL、CHROME_BINARY、TIMEOUT${engine === 'selenium' ? '、CHROMEDRIVER' : ''}。`,
    '动作与断言使用共享的定位候选、XPath、iframe 与开放 Shadow DOM 上下文规则。',
    '断言使用与内置回放相同的轮询、来源状态和持续后置条件语义。',
    '差异：独立脚本遇到首个失败立即停止；内置回放会继续收集业务断言。',
    '验证码需要人工输入；登录态复用、运行历史和截图由内置执行器管理，不随脚本导出。',
  ];
  if (wanted.length) {
    notes.push(`运行前需要设置凭据环境变量：${wanted.join('、')}。`);
  }
  const commentBlock = notes.map((l) => `// ${l}`.trimEnd()).join('\n');
  const tlsConfig = config && Object.hasOwn(config, 'ignore_https_errors')
    ? { ignore_https_errors: config.ignore_https_errors }
    : {};

  if (engine === 'playwright') {
    const calls = functions.map(([fnName], idx) => `    resetBuiltins(${idx + 1});\n    page = await ${fnName}(page);`).join('\n');
    return `${commentBlock}
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { chromium } from 'playwright-core';

const BASE_URL = (process.env.BASE_URL || ${JSON.stringify(baseUrl)}).replace(/\\/+$/, '');
const TIMEOUT = Number(process.env.TIMEOUT || '90');
const RAND = process.env.RAND || randomBytes(3).toString('hex');
const DOM_JS = ${JSON.stringify(DOM_JS)};
${sharedSupport()}
${playwrightRuntimeSupport()}
${functions.map(([, src]) => src).join('\n\n')}

async function main() {
  const headless = process.env.HEADED === '0';
  const options = {
    headless,
    args: [...${JSON.stringify(QUIET_CHROME_ARGS)}, ...(headless ? [] : ['--start-maximized'])],
  };
  if (process.env.CHROME_BINARY) options.executablePath = process.env.CHROME_BINARY;
  const browser = await chromium.launch(options);
  try {
    const contextOptions = {
      ignoreHTTPSErrors: ignoreHttpsErrors(${JSON.stringify(tlsConfig)}, BASE_URL),
      ...(headless ? { viewport: { width: 1920, height: 1080 } } : { viewport: null }),
    };
    const context = await browser.newContext(contextOptions);
    context.on('dialog', (dialog) => {
      const source = dialog.page();
      const choice = pendingDialogs.get(source);
      pendingDialogs.delete(source);
      const decision = choice?.response === 'dismiss' ? dialog.dismiss() : dialog.accept(choice?.promptText ?? undefined);
      decision.catch(() => {});
    });
    context.setDefaultTimeout(TIMEOUT * 1000);
    let page = await context.newPage();
${calls}
  } finally {
    await browser.close();
  }
  process.stdout.write('PASS ${lastCase?.id ?? ''}\\n');
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\\n');
  process.exit(1);
});
`;
  }

  const calls = functions.map(([fnName], idx) => `    resetBuiltins(${idx + 1});\n    await ${fnName}(driver);`).join('\n');
  return `${commentBlock}
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { createInterface } from 'node:readline/promises';

const BASE_URL = (process.env.BASE_URL || ${JSON.stringify(baseUrl)}).replace(/\\/+$/, '');
const TIMEOUT = Number(process.env.TIMEOUT || '10');
const RAND = process.env.RAND || randomBytes(3).toString('hex');
const DOM_JS = ${JSON.stringify(DOM_JS)};
${sharedSupport()}
${seleniumRuntimeSupport()}
${functions.map(([, src]) => src).join('\n\n')}

async function main() {
  const headless = process.env.HEADED === '0';
  const driver = await WebDriverClient.launch({
    headless,
    ignoreHttpsErrors: ignoreHttpsErrors(${JSON.stringify(tlsConfig)}, BASE_URL),
    chromeBinary: process.env.CHROME_BINARY || '',
    chromedriver: process.env.CHROMEDRIVER || '',
    chromeArgs: ${JSON.stringify(QUIET_CHROME_ARGS)},
    timeoutSeconds: TIMEOUT,
  });
  try {
${calls}
  } finally {
    await driver.quit();
  }
  process.stdout.write('PASS ${lastCase?.id ?? ''}\\n');
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\\n');
  process.exit(1);
});
`;
}

export async function exportScripts(
  projectId: string,
  out: string | null = null,
  { projectsMod = null, runnerMod = null }: { projectsMod?: CodegenProjectsMod | null; runnerMod?: CodegenRunnerMod | null } = {},
): Promise<{ folder: string; scripts: string[]; notes: string[]; run: string }> {
  const projects = (projectsMod ?? await import('../projects.mts')) as CodegenProjectsMod;
  const runner = (runnerMod ?? await import('../runner.mts')) as CodegenRunnerMod;
  const caseList = projects.cases(projectId);
  const casesById = Object.fromEntries(caseList.map((c) => [c.id, c]));
  const config = projects.config(projectId);
  const baseUrl = config.base_url;
  const folder = out ? String(out) : join(projects.path(projectId), 'scripts');
  mkdirSync(folder, { recursive: true });
  const written: string[] = [];
  const notes: string[] = [];
  for (const c of caseList) {
    if (c.kind !== 'ui' || !ir.is_replayable(c)) continue;
    let chain = runner.buildPlan([c.id], casesById).map(([cid]) => casesById[cid]).filter((item): item is CodegenCase => Boolean(item));
    if (chain.some((item) => item.kind !== 'ui')) {
      notes.push(`${c.id} 的前置里有接口用例，独立脚本只包含页面步骤`);
      chain = chain.filter((item) => item.kind === 'ui');
    }
    for (const engine of EXPORT_ENGINES) {
      let source: string;
      try {
        source = script(chain, baseUrl, engine, { config });
      } catch (error) {
        notes.push(`${c.id} 未生成 ${engine} 脚本：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const filename = `${c.id.toLowerCase()}_${engine}.mjs`;
      writeFileSync(join(folder, filename), source, 'utf-8');
      written.push(filename);
    }
  }
  return {
    folder,
    scripts: written,
    notes,
    run: 'node <脚本>；需要本机已安装 playwright-core（Playwright 脚本）或可用的 ChromeDriver（Selenium 脚本），凭据通过同名环境变量提供',
  };
}

export { exportScripts as export };
