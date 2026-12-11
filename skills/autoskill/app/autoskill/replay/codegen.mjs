// Export UI cases as standalone Node 24 (.mjs) scripts that need only playwright-core or ChromeDriver, not autoSkill.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUIET_CHROME_ARGS } from '../browser-config.mjs';
import { pageNumberSeparators, parseNumericValue } from '../in-page-asserter.mjs';
import * as ir from './ir.mjs';
import { DOM_JS, seleniumRuntimeSupport } from './selenium-export.mjs';

const SECRET = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DYNAMIC_LITERAL_TOKEN = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}|\{\{(RAND|timestamp|timestamp_ms|random(?::\d+)?|uuid|run_seq|(?:random|timestamp|timestamp_ms|uuid)_head:\d+)\}\}/g;
export const EXPORT_ENGINES = ['playwright', 'selenium'];

export function lit(value) {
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
  const parts = [];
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

export function urlExpr(url) {
  return url.includes('://') ? lit(url) : `BASE_URL + ${lit(url.startsWith('/') ? url : `/${url}`)}`;
}

export function tabStepExpr(step) {
  const entries = [];
  for (const k of ['action', 'tab', 'active', 'url']) {
    if (Object.hasOwn(step, k)) {
      entries.push(`${JSON.stringify(k)}: ${k === 'url' ? urlExpr(step[k]) : lit(step[k])}`);
    }
  }
  return `{${entries.join(', ')}}`;
}

export function tabChangeExpr(change) {
  const opened = (change.opened ?? []).map(
    (item) => `{id: ${lit(item.id)}, url: ${item.url ? urlExpr(item.url) : JSON.stringify('')}}`,
  );
  return `{active: ${lit(change.active)}, closed: ${lit(change.closed ?? [])}, opened: [${opened.join(', ')}]}`;
}

function stepDefinition(step) {
  const definition = {};
  for (const [k, v] of Object.entries(step)) {
    if (k !== 'recording_result' && k !== 'selector' && k !== 'placeholder' && k !== 'role') {
      definition[k] = v;
    }
  }
  definition.name = step.name || ir.describe(step);
  definition.locators = ir.locators(step);
  return definition;
}

function assertionCall(step, browser) {
  const definition = stepDefinition(step);
  if (step.transition_from && ir.locators(step.transition_from).length) {
    definition.transition_from = stepDefinition(step.transition_from);
  }
  return `await verify(new AssertionDriver(${browser}), ${lit(definition)});`;
}

function actionCall(step, browser) {
  return `await execute(new AssertionDriver(${browser}), ${lit(stepDefinition(step))});`;
}

export function pwStep(step) {
  if (Object.hasOwn(step, 'action')) {
    const op = step.action;
    if (op.startsWith('tab_')) {
      return `page = await tabs.action(${tabStepExpr(step)}, TIMEOUT);`;
    }
    if (op === 'goto') {
      return `await page.goto(${urlExpr(step.url)}, { waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });`;
    }
    if (op === 'reload') {
      return "await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });";
    }
    return actionCall(step, 'page');
  }
  return assertionCall(step, 'page');
}

export function seStep(step) {
  if (Object.hasOwn(step, 'assertion')) {
    return assertionCall(step, 'driver');
  }
  const op = step.action;
  if (op.startsWith('tab_')) {
    return `await tabs.action(${tabStepExpr(step)}, TIMEOUT);`;
  }
  if (op === 'goto') {
    return `await driver.get(${urlExpr(step.url)});`;
  }
  if (op === 'reload') {
    return 'await driver.refresh();';
  }
  return actionCall(step, 'driver');
}

function sharedSupport() {
  return `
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
    const h = u.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan');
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
          if (Tabs.destination(await this.url(h)) === Tabs.destination(item.url)) matches.push(h);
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
  if (op === 'url') { const u = await driver.url(); return [u === expected, u]; }
  if (op === 'url_contains') { const u = await driver.url(); return [String(u).includes(String(expected)), u]; }
  if (op === 'title') { const t = await driver.title(); return [sameText(expected, t), t]; }
  const count = await driver.count(locator);
  if (op === 'count') return [count === Number(expected), count];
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
  if (op === 'wait_ai_idle') {
    const effectiveTimeout = Number(step.timeout_seconds) || Math.max(stepTimeout, 60);
    const quietMs = Number(step.quiet_ms) || 2000;
    const initialGraceMs = Math.min(quietMs, 1500);
    let locator = null;
    let fallback = 0;
    if (ir.locators(step).length > 0) {
      [locator, fallback] = await chooseLocator(driver, step, Math.min(stepTimeout, effectiveTimeout), false);
    }
    const startedAt = performance.now();
    const deadline = startedAt + effectiveTimeout * 1000;
    let initialText = null;
    let lastText = null;
    let sawBusy = false;
    let sawChange = false;
    let stableSince = null;
    while (true) {
      const state = await driver.readAiState(locator, { context: step.context ?? [], busyText: step.busy_text });
      const now = performance.now();
      if (initialText === null) {
        initialText = state.text;
        lastText = state.text;
      }
      if (state.busy) {
        sawBusy = true;
        stableSince = null;
      } else if (state.text !== lastText) {
        if (state.text !== initialText) sawChange = true;
        lastText = state.text;
        stableSince = now;
      } else {
        if (stableSince === null) stableSince = now;
        if (now - stableSince >= quietMs && (sawBusy || sawChange || now - startedAt >= initialGraceMs)) break;
      }
      if (now >= deadline) {
        throw new StepError(STEP_TIMEOUT, '等待 AI 回复完成超时：' + ir.describe(step));
      }
      await sleepMs(POLL * 1000);
    }
    return Boolean(fallback);
  }
  const actionDeadline = performance.now() + stepTimeout * 1000;
  const need = op !== 'wait_hidden';
  let [locator, fallback] = await chooseLocator(driver, step, stepTimeout, need);
  if (op === 'press') {
    await driver.press(locator, step.key);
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

const within = (promise, ms) => {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const frameHostState = async (frame) => {
  let host = null;
  try {
    host = await frame.frameElement();
    return await host.evaluate((el) => {
      const src = (el.getAttribute('src') || '').trim();
      return {
        shown: el.getClientRects().length > 0,
        named: Boolean(src) && !/^(about:|javascript:)/i.test(src) && el.getAttribute('loading') !== 'lazy',
      };
    });
  } catch {
    return null;
  } finally {
    if (host) await host.dispose().catch(() => {});
  }
};

// A child frame shows its buttons before its scripts have bound them: give its document time to finish loading, once.
const settleFrame = async (frame, watch, budgetMs, entered = false) => {
  const until = performance.now() + budgetMs;
  const left = () => Math.max(1, Math.ceil(until - performance.now()));
  const host = (await within(frameHostState(frame), Math.min(left(), 2000))) ?? { shown: true, named: false };
  if (!host.shown && !entered) return;
  try {
    const blank = () => !frame.url() || /^about:blank$/i.test(frame.url());
    const commitBy = performance.now() + Math.min(budgetMs, 2000);
    while (host.named && blank() && !frame.isDetached() && performance.now() < commitBy) await sleepMs(50);
    await frame.waitForLoadState('load', { timeout: left() });
    if (!watch.busy.has(frame)) {
      try {
        await frame.waitForLoadState('networkidle', { timeout: Math.min(left(), 5000) });
      } catch {
        watch.busy.add(frame);
      }
    }
  } catch {
    // Not loaded within the budget: the action goes ahead and reports what it finds.
  }
  if (!frame.isDetached()) watch.settled.add(frame);
};
const DOM_FIND_FN = new Function('root', 'locator', 'return (' + DOM_JS + ')(root).find(locator);');
const DEFAULT_AI_BUSY_PATTERN = '思考中|正在思考|处理中|正在生成|生成中|深度思考|努力思考|Thinking|Generating|停止生成|Stop generating';

function normalizeFramePath(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    return (new URL(trimmed, 'http://localhost/').pathname || '').replace(/\\/+$/, '');
  } catch {
    return trimmed.split(/[?#]/)[0].replace(/\\/+$/, '');
  }
}

function extractFrameIdentity(candidates, explicitFrameUrl) {
  let frameUrl = String(explicitFrameUrl || '').trim();
  let srcHint = '';
  let hasIdentity = Boolean(frameUrl);
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    if (!frameUrl && typeof cand.frame_url === 'string' && cand.frame_url.trim()) {
      frameUrl = cand.frame_url.trim();
      hasIdentity = true;
    }
    const val = String(cand.value || '');
    if (cand.by === 'testid') {
      hasIdentity = true;
      continue;
    }
    if (!srcHint) {
      const match = val.match(/(?:@src|\\[src[*^$]?)[\\s]*(?:=|,)[\\s]*['"]([^'"]+)['"]/i);
      if (match && match[1]) srcHint = match[1].trim();
    }
    if (/(?:iframe|frame)\\[[^\\]]*(?:@src|@id|@name|@data-testid)|(?:iframe|frame)(?:#|\\[(?:src|id|name|data-testid))/i.test(val)) {
      hasIdentity = true;
    }
  }
  const wantedPath = normalizeFramePath(frameUrl || srcHint);
  return { wantedPath, srcHint, hasIdentity: hasIdentity || Boolean(wantedPath) };
}

function buildAiBusyPattern(customList) {
  const extras = Array.isArray(customList)
    ? customList.filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'))
    : [];
  return extras.length ? DEFAULT_AI_BUSY_PATTERN + '|' + extras.join('|') : DEFAULT_AI_BUSY_PATTERN;
}

const READ_AI_STATE_FN = (target, busyPattern) => {
  const isDoc = target && target.nodeType === 9;
  const doc = isDoc ? target : (target && target.ownerDocument) || document;
  const win = doc.defaultView || window;
  const scope = isDoc ? (doc.body || doc.documentElement) : target;
  if (!scope) return { busy: false, text: '', length: 0 };
  const busyRe = new RegExp(busyPattern, 'i');
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  let busy = false;
  const busySelector = '[aria-busy="true"], [role="progressbar"], .loading, .thinking, .generating';
  if (scope.nodeType === 1 && scope.matches && scope.matches(busySelector) && isVisible(scope)) busy = true;
  if (!busy) {
    for (const el of scope.querySelectorAll(busySelector)) {
      if (isVisible(el)) { busy = true; break; }
    }
  }
  if (!busy) {
    for (const el of scope.querySelectorAll('button, [role="button"], [role="status"], span')) {
      if (!isVisible(el)) continue;
      const txt = (el.innerText || el.textContent || '').trim();
      if (txt && txt.length <= 40 && busyRe.test(txt)) { busy = true; break; }
    }
  }
  const text = (scope.innerText || scope.textContent || '').replace(/\\s+/g, ' ').trim();
  return { busy, text, length: text.length };
};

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

  async readAiState(locator = null, options = {}) {
    const busyPattern = buildAiBusyPattern(options.busyText);
    if (locator) {
      const node = await this._one(locator);
      try { return await node.evaluate(READ_AI_STATE_FN, busyPattern); } finally { await node.dispose(); }
    }
    const context = options.context || [];
    const [, root] = await this._root(context);
    let state;
    try { state = await root.evaluate(READ_AI_STATE_FN, busyPattern); } finally { await root.dispose(); }
    if (!context.length && this._frameStack.length === 0) {
      const main = this.page.mainFrame();
      const parts = state.text ? [state.text] : [];
      let busy = state.busy;
      for (const frame of this.page.frames()) {
        if (frame === main || frame.isDetached()) continue;
        try {
          const subRoot = await frame.evaluateHandle(() => document);
          try {
            const child = await subRoot.evaluate(READ_AI_STATE_FN, busyPattern);
            if (child.busy) busy = true;
            if (child.text && (child.busy || child.length > state.length)) parts.push(child.text);
          } finally { await subRoot.dispose(); }
        } catch {
          // Ignore detached or inaccessible child frames.
        }
      }
      const combined = parts.join('\\n');
      return { busy, text: combined, length: combined.length };
    }
    return state;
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
      if (what === 'value') return await node.inputValue();
      if (what === 'attribute') return await node.getAttribute(arg);
      return await node.evaluate((el) => el.innerText ?? el.textContent ?? '');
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
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity',
  // Top-level identifiers in generated Playwright and Selenium ESM scripts.
  'main', 'DOM_JS', 'BASE_URL', 'TIMEOUT', 'RAND', 'PlaywrightAction', 'WebDriverClient',
  'playwrightTabs', 'seleniumTabs', 'Tabs', 'ignoreHttpsErrors', 'resolveTemplate', 'readSecret',
  'pick', 'findInDom', 'matchText', 'sameOrigin', 'destinationUrl', 'safeRegex', 'urlExpr',
  'checkUrl', 'waitCondition', 'chromium', 'spawn', 'randomBytes', 'randomUUID', 'net', 'createInterface',
  'createBuiltins', 'resetBuiltins', 'builtinVar', 'parseTargetLoc', 'parseNumVal', 'parseDeclaredTotalVal',
  'calcTolerance', 'evalArithExpr', 'pageNumberSeparators', 'pendingDialogs', 'pageFrameStacks', 'pageFrameWatches', 'within', 'frameHostState', 'settleFrame',
  'ROLE_SHORTHAND_SET', 'ensureReady',
]);

function sanitizeCaseFnName(rawId, usedNames) {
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

function buildCaseFunction(caseObj, engine, usedNames) {
  const automation = caseObj.extensions.automation;
  const name = sanitizeCaseFnName(caseObj.id, usedNames);
  const [arg, opener, emit] = engine === 'playwright'
    ? ['page', 'await page.goto', pwStep]
    : ['driver', 'await driver.get', seStep];
  const factory = engine === 'playwright' ? 'playwrightTabs' : 'seleniumTabs';
  const flows = [...(automation.setup_cases ?? []).map((s) => s.automation), automation];
  const body = [
    `async function ${name}(${arg}) {`,
    ...`${caseObj.id} ${caseObj.title}`.split(/\r?\n/).map((line) => `  // ${line}`),
    `  const tabs = await ${factory}(${arg});`,
    engine === 'playwright'
      ? `  ${opener}(${urlExpr(flows[0].start_url)}, { waitUntil: 'domcontentloaded', timeout: TIMEOUT * 1000 });`
      : `  ${opener}(${urlExpr(flows[0].start_url)});`,
  ];
  if (engine === 'playwright') {
    body.push('  await page.bringToFront();');
  }
  for (let flowIdx = 0; flowIdx < flows.length; flowIdx += 1) {
    const flow = flows[flowIdx];
    if (flowIdx > 0 && engine === 'playwright') {
      body.push(`  await new AssertionDriver(${arg}).exitFrame('top');`);
    }
    for (const step of [...(flow.actions ?? []), ...(flow.assertions ?? [])]) {
      for (const line of ir.describe(step).split(/\r?\n/)) {
        body.push(`  // ${line}`);
      }
      if (engine === 'playwright' && step.action && step.tabs?.closed?.length) {
        body.push(`  {`);
        body.push(`    const __scope = new PlaywrightAction(page, tabs, ${tabChangeExpr(step.tabs)});`);
        body.push(`    try { ${emit(step)} } catch (__err) { if (!__scope.canSwallow(__err)) throw __err; }`);
        body.push(`  }`);
      } else {
        body.push(`  ${emit(step)}`);
      }
      if (step.tabs) {
        const prefix = engine === 'playwright' ? 'page = ' : '';
        body.push(`  ${prefix}await tabs.sync(${tabChangeExpr(step.tabs)}, TIMEOUT);`);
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

export function script(chain, baseUrl, engine, { config = null } = {}) {
  const usedNames = new Set();
  const functions = chain.map((c) => buildCaseFunction(c, engine, usedNames));
  const serializedChain = JSON.stringify(chain);
  const wanted = [...new Set(Array.from(serializedChain.matchAll(SECRET), (m) => m[1]))].sort();
  const notes = [
    `${chain.at(-1).id} ${chain.at(-1).title}`,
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
  try {
${calls}
  } finally {
    await browser.close();
  }
  process.stdout.write('PASS ${chain.at(-1).id}\\n');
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
  process.stdout.write('PASS ${chain.at(-1).id}\\n');
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\\n');
  process.exit(1);
});
`;
}

export async function exportScripts(projectId, out = null, { projectsMod = null, runnerMod = null } = {}) {
  const projects = projectsMod ?? await import('../projects.mjs');
  const runner = runnerMod ?? await import('../runner.mjs');
  const caseList = projects.cases(projectId);
  const casesById = Object.fromEntries(caseList.map((c) => [c.id, c]));
  const config = projects.config(projectId);
  const baseUrl = config.base_url;
  const folder = out ? String(out) : join(projects.path(projectId), 'scripts');
  mkdirSync(folder, { recursive: true });
  const written = [];
  const notes = [];
  for (const c of caseList) {
    if (c.kind !== 'ui' || !ir.is_replayable(c)) continue;
    let chain = runner.buildPlan([c.id], casesById).map(([cid]) => casesById[cid]);
    if (chain.some((item) => item.kind !== 'ui')) {
      notes.push(`${c.id} 的前置里有接口用例，独立脚本只包含页面步骤`);
      chain = chain.filter((item) => item.kind === 'ui');
    }
    for (const engine of EXPORT_ENGINES) {
      let source;
      try {
        source = script(chain, baseUrl, engine, { config });
      } catch (error) {
        notes.push(`${c.id} 未生成 ${engine} 脚本：${error.message}`);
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

export const pw_step = pwStep;
export const se_step = seStep;
export const url_expr = urlExpr;
export const tab_step_expr = tabStepExpr;
export const tab_change_expr = tabChangeExpr;
export { exportScripts as export };
