import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fromBrowserLoopbackUrl,
  fromBrowserStorageState,
  isManagedLoopbackBlocked,
  toBrowserLoopbackUrl,
} from '../browser-config.mjs';

function locator(page, token) {
  if (/^@?(?:f\d+)?e\d+$/.test(token)) return page.locator('aria-ref=' + token.replace(/^@/, ''));
  if (token.startsWith('testid=')) return page.getByTestId(token.slice(7));
  if (token.startsWith('label=')) return page.getByLabel(token.slice(6));
  if (token.startsWith('placeholder=')) return page.getByPlaceholder(token.slice(12));
  return page.locator(token);
}

function option(args, ...names) {
  const index = args.findIndex((value) => names.includes(value));
  return index < 0 ? undefined : args[index + 1];
}

async function snapshot(state, args) {
  const selector = option(args, '-s', '--selector') || 'body';
  const depth = option(args, '-d', '--depth');
  const tree = await locator(state.page, selector).ariaSnapshot({ mode: 'ai', depth: depth ? Number(depth) : undefined });
  const interactive = args.includes('-i') || args.includes('--interactive');
  const refs = {};
  const lines = [];
  for (const line of tree.split('\n')) {
    const match = line.match(/^\s*- ([\w-]+)(?: "((?:\\.|[^"\\])*)")?.*?\[ref=((?:f\d+)?e\d+)\]/);
    if (interactive && !(/- (button|link|textbox|searchbox|combobox|checkbox|radio|menuitem\w*|option|tab|switch|slider|spinbutton|treeitem|listbox|iframe)\b|\[cursor=pointer\]/.test(line))) continue;
    if (match) refs[match[3]] = { role: match[1], name: (match[2] || '').replaceAll('\\"', '"') };
    lines.push(line);
  }
  const text = lines.length ? lines.join('\n') : tree;
  const unchanged = args.includes('--delta') && state.lastSnapshot === text;
  state.lastSnapshot = text;
  return { origin: fromBrowserLoopbackUrl(state.page.url()), refs, ...(unchanged ? { unchanged } : { snapshot: text, full: !args.includes('-s') }) };
}

async function tabCommand(state, command, value) {
  const { context, tabs } = state;
  if (command === 'new') {
    const page = await context.newPage();
    if (value) await page.goto(toBrowserLoopbackUrl(value), { waitUntil: 'domcontentloaded' });
  } else if (command && command !== 'list') {
    const target = command === 'close' || command === 'switch' ? value : command;
    const ids = await Promise.all(tabs.values());
    const page = target == null ? state.page : [...tabs.keys()][ids.includes(target) ? ids.indexOf(target) : Number(target)];
    if (!page) throw new Error('找不到指定标签页');
    if (command === 'close') {
      if (tabs.size <= 1) throw new Error('至少保留一个标签页，无法关闭最后一个标签页');
      await page.close();
    }
    else { await page.bringToFront(); state.page = page; }
  }
  return { tabs: await Promise.all([...tabs].map(async ([page, id], index) => ({
    index, tabId: await id, targetId: await id, title: await page.title(), url: fromBrowserLoopbackUrl(page.url()), active: state.page === page,
  }))) };
}

async function screenshot(page, args) {
  const dir = option(args, '--screenshot-dir') || '.';
  const format = option(args, '--screenshot-format');
  const quality = option(args, '--screenshot-quality');
  const positional = args.filter((arg, i) => !arg.startsWith('-') && !['--screenshot-dir', '--screenshot-format', '--screenshot-quality'].includes(args[i - 1]));
  let path = positional.pop() || join(dir, 'capture');
  const type = format === 'jpeg' || /\.jpe?g$/i.test(path) ? 'jpeg' : 'png';
  if (!/\.(png|jpe?g)$/i.test(path)) path += '.' + type;
  const options = { path, type, scale: 'css', ...(quality && type === 'jpeg' ? { quality: Number(quality) } : {}) };
  if (positional.length) await locator(page, positional[0]).screenshot(options);
  else await page.screenshot({ ...options, fullPage: args.includes('--full') || args.includes('-f') });
  return { path };
}

export async function perform(state, { args, stdinText }) {
  const { page, context, dialog } = state;
  const [op, a, b, c] = args;
  if (op === 'tab') return tabCommand(state, a, b);
  if (op === 'dialog') {
    if (a === 'status') return dialog ? { hasDialog: true, type: dialog.type(), message: dialog.message() } : { hasDialog: false };
    if (!dialog) throw new Error('当前没有浏览器对话框');
    state.dialog = null;
    return a === 'accept' ? dialog.accept(b) : dialog.dismiss();
  }
  if (op === 'state' && a === 'save') {
    if (isManagedLoopbackBlocked() && b) {
      const captured = await context.storageState();
      writeFileSync(b, JSON.stringify(fromBrowserStorageState(captured), null, 2), 'utf8');
    } else {
      await context.storageState({ path: b });
    }
    return { path: b };
  }
  if (op === 'get' && a === 'cdp-url') return { cdpUrl: state.cdpUrl };
  if (!page) throw new Error('请先打开页面');
  if (['open', 'navigate', 'goto', 'reload', 'back', 'forward'].includes(op)) {
    const options = { waitUntil: 'domcontentloaded' };
    const response = await ({
      reload: () => page.reload(options), back: () => page.goBack(options), forward: () => page.goForward(options),
    }[op] ?? (() => page.goto(toBrowserLoopbackUrl(a), options)))();
    if (response?.status() >= 500) throw new Error('主文档 HTTP ' + response.status() + ' ' + response.statusText() + '，请检查目标服务或网络');
    return { url: fromBrowserLoopbackUrl(page.url()), title: await page.title(), status: response?.status() };
  }
  if (op === 'eval') return { result: await page.evaluate(stdinText ?? a) };
  if (op === 'snapshot') return snapshot(state, args);
  if (op === 'screenshot') return screenshot(page, args.slice(1));
  if (op === 'set' && a === 'viewport') return page.setViewportSize({ width: Number(b), height: Number(c) });
  if (op === 'get' || op === 'is') {
    if (a === 'url') return { url: fromBrowserLoopbackUrl(page.url()) };
    if (a === 'title') return { title: await page.title() };
    const node = locator(page, b || 'body');
    if (a === 'attr' || a === 'attribute') return { [a]: await node.getAttribute(c) };
    const method = { text: 'innerText', html: 'innerHTML', value: 'inputValue', box: 'boundingBox', count: 'count',
      visible: 'isVisible', enabled: 'isEnabled', checked: 'isChecked', editable: 'isEditable' }[a];
    if (method) return { [a]: await node[method]() };
  }
  if (op === 'wait') {
    if (/^\d+$/.test(a)) return page.waitForTimeout(Number(a));
    if (a === '--load') return page.waitForLoadState(b);
    if (a === '--url') return page.waitForURL(typeof b === 'string' ? toBrowserLoopbackUrl(b) : b);
    if (a === '--text') return page.getByText(b).first().waitFor();
    return locator(page, a).waitFor();
  }
  if (op === 'mouse' && a === 'move') return page.mouse.move(Number(b), Number(c));
  if (op === 'mouse' && ['up', 'down'].includes(a)) return page.mouse[a]();
  if (op === 'scroll') {
    const delta = Number(b || 500) * (['up', 'left'].includes(a) ? -1 : 1);
    return ['up', 'down'].includes(a) ? page.mouse.wheel(0, delta) : page.mouse.wheel(delta, 0);
  }
  if (op === 'press') return b ? locator(page, a).press(b) : page.keyboard.press(a);
  const node = locator(page, a || 'body');
  if (['click', 'dblclick', 'hover', 'check', 'uncheck', 'focus'].includes(op)) return node[op]();
  if (op === 'scrollintoview') return node.scrollIntoViewIfNeeded();
  if (op === 'fill') return node.fill(b);
  if (op === 'type') return node.pressSequentially(b);
  if (op === 'select') return { values: await node.selectOption(args.slice(2)) };
  if (op === 'upload') return node.setInputFiles(args.slice(2));
  if (op === 'drag') return node.dragTo(locator(page, b));
  throw new Error('不支持的浏览器命令：' + op);
}
