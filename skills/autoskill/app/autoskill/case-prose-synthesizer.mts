import { textOrEmpty } from './core/text.mts';
import { isRecord } from './files.mts';
// Deterministic synthesizer v2 converting executable IR actions/assertions into senior-QA Chinese case prose (Zero-Padding).
import * as ir from './replay/ir.mts';

type Rec = Record<string, unknown>;
type ControlLabels = Map<string, string> | Record<string, string> | null | undefined;
type ProseContext = {
  startUrl: string;
  title: string;
  pageTitle: string;
  controlLabels: ControlLabels;
};
type LocatorLike = {
  by?: string;
  role?: string;
  name?: string;
  value?: string;
  [key: string]: unknown;
};

const ROLE_NOUNS: Readonly<Record<string, string>> = Object.freeze({
  button: '按钮',
  link: '链接',
  textbox: '输入框',
  searchbox: '搜索框',
  combobox: '下拉框',
  listbox: '下拉列表',
  checkbox: '复选框',
  radio: '单选框',
  switch: '开关',
  tab: '标签页',
  menuitem: '菜单项',
  menuitemcheckbox: '菜单勾选项',
  option: '选项',
  dialog: '弹窗',
  heading: '标题',
  img: '图片',
  slider: '滑块',
  progressbar: '进度条',
  treeitem: '树节点',
  region: '区域',
  alert: '提示条',
  status: '状态栏',
});

const TAG_NOUNS: Readonly<Record<string, string>> = Object.freeze({
  input: '输入框',
  textarea: '文本域',
  select: '下拉框',
  button: '按钮',
  a: '链接',
  checkbox: '复选框',
  radio: '单选框',
  form: '表单',
  table: '表格',
  iframe: '内嵌区域',
  details: '折叠面板',
  summary: '折叠标题',
  dialog: '对话框',
});

const ACTION_FALLBACK_NOUNS: Readonly<Record<string, string>> = Object.freeze({
  fill: '目标输入框',
  type: '目标输入框',
  select: '目标下拉框',
  click: '目标按钮',
  dblclick: '目标元素',
  hover: '目标区域',
  check: '目标复选框',
  uncheck: '目标复选框',
  upload: '文件上传控件',
  captcha: '验证码输入框',
  frame_enter: '内嵌区域',
});

const WORD_GLOSSARY: Readonly<Record<string, string>> = Object.freeze({
  email: '邮箱',
  mail: '邮箱',
  password: '密码',
  passwd: '密码',
  pwd: '密码',
  username: '用户名',
  user: '用户',
  account: '账号',
  phone: '手机号',
  mobile: '手机号',
  tel: '电话',
  age: '年龄',
  name: '名称',
  title: '标题',
  text: '文本',
  desc: '描述',
  description: '描述',
  search: '搜索',
  query: '查询',
  keyword: '关键词',
  submit: '提交',
  save: '保存',
  confirm: '确认',
  ok: '确定',
  cancel: '取消',
  close: '关闭',
  delete: '删除',
  remove: '移除',
  edit: '编辑',
  add: '新增',
  create: '创建',
  login: '登录',
  signin: '登录',
  register: '注册',
  signup: '注册',
  logout: '退出',
  next: '下一步',
  prev: '上一步',
  back: '返回',
  reset: '重置',
  clear: '清空',
  agree: '同意协议',
  terms: '服务条款',
  check: '勾选框',
  checky: '勾选框',
  checkbox: '复选框',
  radio: '单选框',
  select: '下拉框',
  selectomatic: '下拉选择框',
  file: '文件',
  upload: '上传',
  captcha: '验证码',
  code: '验证码',
  price: '价格',
  amount: '金额',
  count: '数量',
  qty: '数量',
  quantity: '数量',
  status: '状态',
  date: '日期',
  time: '时间',
  address: '地址',
  city: '城市',
  country: '国家',
  comment: '备注',
  remark: '备注',
  note: '备注',
  notes: '备注',
  message: '消息',
  content: '内容',
  result: '结果',
  list: '列表',
  item: '条目',
  btn: '按钮',
  button: '按钮',
  input: '输入框',
  field: '输入框',
  greeting: '提示语',
  oneline: '单行文本',
  line: '文本行',
  adder: '添加',
  prompt: '输入弹窗',
  alert: '警告弹窗',
  dialog: '弹窗',
  modal: '弹窗',
  box: '区域',
  panel: '面板',
  section: '区域',
  header: '页头',
  footer: '页脚',
  banner: '横幅',
  nav: '导航',
  menu: '菜单',
  tab: '标签页',
  table: '表格',
  row: '行',
  cell: '单元格',
  frame: '内嵌框架',
  iframe: '内嵌框架',
  link: '链接',
  error: '错误提示',
  warning: '警告提示',
  success: '成功提示',
  info: '信息提示',
  notice: '通知',
  toast: '提示条',
  badge: '徽标',
  counter: '计数器',
  total: '合计',
  filter: '筛选',
  sort: '排序',
  page: '页面',
  form: '表单',
  summary: '折叠标题',
  details: '折叠面板',
  toggle: '切换',
  switch: '开关',
  slider: '滑块',
  progress: '进度',
  progressbar: '进度条',
  volume: '音量',
  choice: '选项',
  many: '多选列表',
  small: '小号',
  large: '大号',
  disabled: '禁用',
  readonly: '只读',
  hidden: '隐藏',
  visible: '可见',
  shown: '可见文本',
  closed: '折叠项',
  open: '展开项',
  typer: '新标签文本',
  butter: '异步状态提示区',
  color: '颜色',
  red: '红色',
  green: '绿色',
  slow: '延迟',
  double: '连续',
  default: '默认',
  empty: '空白',
  notifications: '通知',
  wrap: '自动换行',
  bold: '加粗',
  help: '帮助',
  docs: '文档',
  home: '首页',
  send: '发送',
  folder: '文件夹',
  sidebar: '侧边栏',
  scores: '成绩表',
});

const PAGE_SLUG_GLOSSARY: Readonly<Record<string, string>> = Object.freeze({
  login: '登录页面',
  signin: '登录页面',
  register: '注册页面',
  signup: '注册页面',
  cart: '购物车页面',
  checkout: '结算页面',
  order: '订单页面',
  orders: '订单列表页面',
  profile: '个人中心页面',
  settings: '设置页面',
  dashboard: '工作台页面',
  home: '首页',
  index: '首页',
  search: '搜索页面',
  form: '表单页面',
  forms: '表单页面',
  webform: '表单页面',
  'web-form': '表单页面',
  web_form: '表单页面',
  clicktest_testclicksasurroundingstrongtag: '加粗链接点击页',
  '001-headings-and-landmarks': '标题与地标结构页',
  '002-text-and-inline': '正文与行内语义页',
  '003-links-and-buttons': '链接与按钮交互页',
  '004-form-controls': '表单控件综合页',
  '005-lists': '列表结构展示页',
  '006-tables': '表格与数据网格页',
  '007-images-and-figures': '图片与图表说明页',
  '008-hidden-content': '显隐与折叠内容页',
  '009-names-and-descriptions': '无障碍名称与说明页',
  '010-generic-and-presentation': '通用容器与展示角色页',
  '011-details-and-dialog': '折叠详情与对话框页',
  '012-shadow-dom': '组件插槽与嵌套视图页',
  '013-aria-owns': '关联列表与组合框页',
  '014-iframe': '内嵌框架页面',
  '015-widgets': '复合交互组件页',
  '016-whitespace-and-generated-content': '空白与装饰文案页',
  ajaxy_page: '异步标签提交页',
  alerts: '原生弹窗测试页',
  attributes: '元素属性展示页',
  xhtmltest: 'XHTML 测试目标页',
  simpletest: '基础测试目标页',
  resultpage: '结果目标页',
});

const ATTRIBUTE_GLOSSARY: Readonly<Record<string, string>> = Object.freeze({
  'aria-expanded': '展开状态',
  'aria-selected': '选中状态',
  'aria-checked': '勾选状态',
  'aria-pressed': '按下状态',
  'aria-hidden': '隐藏标记',
  'aria-valuenow': '当前数值',
  'aria-valuetext': '可读数值',
  'aria-label': '可读名称',
  'aria-level': '标题层级',
  disabled: '禁用状态',
  readonly: '只读状态',
  open: '展开状态',
  href: '跳转地址',
  title: '悬停提示',
  alt: '图片替代说明',
  placeholder: '占位提示文案',
  value: '当前值',
  colspan: '跨列合并数',
  rowspan: '跨行合并数',
  class: '样式标记',
});

const BOOLEAN_ATTR_PHRASES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  'aria-expanded': { true: '已展开', false: '已收起' },
  'aria-selected': { true: '已选中', false: '未选中' },
  'aria-checked': { true: '已勾选', false: '未勾选', mixed: '部分选中' },
  'aria-pressed': { true: '已按下', false: '未按下' },
  'aria-hidden': { true: '对辅助阅读隐藏', false: '对辅助阅读可见' },
  open: { '': '已展开', true: '已展开', false: '已收起' },
});

const GENERIC_TARGET_NAMES = new Set(['body', 'html', 'document', 'page', 'main', 'app', 'root', '页面']);
const LOCATOR_PREFIX_RE = /^(?:css|xpath|testid|role|label|placeholder|text)=/i;
const ATTR_SELECTOR_RE = /^([a-z][a-z0-9]*)?\[([a-zA-Z_][\w-]*)(?:[*^$|~]?=["']?([^"'\]]+)["']?)?\]/i;
const XPATH_TEXT_RE = /text\(\)\s*=\s*["']([^"']+)["']/;
const XPATH_ATTR_RE = /@(?:aria-label|placeholder|title|name|data-testid|id)\s*=\s*["']([^"']+)["']/i;
const RAW_REF_RE = /^@e\d+$/i;
const HEX_COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function asRec(value: unknown): Rec | null {
  return isRecord(value) ? (value as Rec) : null;
}

function hasProseValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && item.trim().length > 0);
  return false;
}

export function needsProseSynthesis(caseLike: unknown): boolean {
  const rec = asRec(caseLike);
  if (!rec) return true;
  const extensions = asRec(rec.extensions);
  const doc = extensions ? asRec(extensions.test_case_document) : null;
  const hasSteps = hasProseValue(rec.steps) || hasProseValue(doc?.steps);
  const hasExpected = hasProseValue(rec.expected) || hasProseValue(doc?.expected);
  return !hasSteps || !hasExpected;
}

function sanitizeProseFragment(raw: unknown): string {
  let text = textOrEmpty(raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  text = text.replace(/\b(?:css|xpath|testid|placeholder|role)=/gi, '');
  text = text.replace(/(?<!:)\/\/[a-zA-Z*][\w[\]@='"-]{2,}/g, '页面元素');
  text = text.replace(/(?<![A-Za-z0-9._%+-])@e\d+(?![A-Za-z0-9._-])/gi, '目标控件');
  text = text.replace(/\b(?:input|select|textarea|button|form|a|div|span|label|li|ul|table|tr|td|th|img|iframe|option|p|h[1-6])\[[^\]]*\]/gi, '页面控件');
  text = text.replace(/\[(?:type|name|placeholder|data-testid|data-test|data-cy|aria-label|role|href|value|for|id|class)[*^$|~]?=[^\]]*\]/gi, '');
  text = text.replace(/\bqa_val_[a-z0-9_]+\b/gi, '测试输入值');
  text = text.replace(/\b(?:EQUIVALENCE\.[A-Z_]+|BOUNDARY\.[A-Z_]+|url_contains|url_equals|min_count|not_contains|text_contains|frame_enter|frame_exit|wait_visible|wait_hidden)\b/gi, '');
  text = text.replace(/\b(?:document\.querySelector(?:All)?|window\.alert|shadowRoot|innerHTML|outerHTML)\b/gi, '页面元素');
  text = text.replace(/(?<![A-Za-z0-9_/:.?=&-])#([a-zA-Z][\w-]*)/g, (full, id: string) => (HEX_COLOR_RE.test(id) ? full : id));
  return text.replace(/\s+/g, ' ').trim();
}

function humanizeToken(raw: unknown): string {
  const cleaned = textOrEmpty(raw).replace(/^#/, '').replace(/^\./, '').trim();
  if (!cleaned) return '';
  const direct = WORD_GLOSSARY[cleaned.toLowerCase()];
  if (direct) return direct;
  const words = cleaned
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_.\s/]+/)
    .filter(Boolean);
  if (!words.length) return '';
  const mapped = words.map((word) => WORD_GLOSSARY[word.toLowerCase()] ?? word);
  return mapped.join('');
}

function appendNounIfMissing(label: string, noun: string): string {
  const cleanNoun = String(noun ?? '').replace(/^目标/, '');
  if (!label) return cleanNoun;
  if (!cleanNoun || label.endsWith(cleanNoun)) return label;
  if (/(?:框|钮|链|接|项|页|栏|表|单|域|关|件|区|语|本|示|条|知|标|器|计|架|航|格|行|面|块|点)$/.test(label)) return label;
  if (/[A-Za-z0-9]$/.test(label) && /^[\u4e00-\u9fa5]/.test(cleanNoun)) return `${label} ${cleanNoun}`;
  return `${label}${cleanNoun}`;
}

function extractAttrSelectorLabel(raw: string, action: string): string {
  const match = ATTR_SELECTOR_RE.exec(raw);
  if (!match) return '';
  const tag = (match[1] ?? '').toLowerCase();
  const attr = (match[2] ?? '').toLowerCase();
  const val = (match[3] ?? '').trim();
  const noun = TAG_NOUNS[tag] ?? ACTION_FALLBACK_NOUNS[action] ?? '控件';
  if (!val) return noun;
  if (attr === 'type' && TAG_NOUNS[val.toLowerCase()]) return TAG_NOUNS[val.toLowerCase()] ?? noun;
  const readable = humanizeToken(val);
  return appendNounIfMissing(readable, noun);
}

function extractXpathLabel(raw: string, action: string): string {
  const textMatch = XPATH_TEXT_RE.exec(raw);
  if (textMatch?.[1]) return sanitizeProseFragment(textMatch[1]);
  const attrMatch = XPATH_ATTR_RE.exec(raw);
  if (attrMatch?.[1]) {
    const noun = ACTION_FALLBACK_NOUNS[action] ?? '控件';
    return appendNounIfMissing(humanizeToken(attrMatch[1]), noun);
  }
  return ACTION_FALLBACK_NOUNS[action] ?? '页面元素';
}

function humanizeSelector(raw: unknown, action: string): string {
  const trimmed = textOrEmpty(raw).trim();
  if (!trimmed || RAW_REF_RE.test(trimmed)) return ACTION_FALLBACK_NOUNS[action] ?? '页面目标控件';
  if (trimmed.startsWith('//') || trimmed.startsWith('.//') || /^xpath=/i.test(trimmed)) {
    return extractXpathLabel(trimmed.replace(/^xpath=/i, ''), action);
  }
  const stripped = trimmed.replace(LOCATOR_PREFIX_RE, '').trim();
  const attrLabel = extractAttrSelectorLabel(stripped, action);
  if (attrLabel) return attrLabel;
  if (stripped.startsWith('#') || stripped.startsWith('.')) {
    const first = stripped.split(/[\s>+~:[]/)[0] ?? '';
    const token = humanizeToken(first);
    return appendNounIfMissing(token, ACTION_FALLBACK_NOUNS[action] ?? '');
  }
  const tagKey = stripped.toLowerCase().split(/[\s>+~:.[#]/)[0] ?? '';
  if (TAG_NOUNS[tagKey] && stripped.includes('[')) {
    const inner = extractAttrSelectorLabel(stripped.slice(stripped.indexOf('[')), action);
    return inner || (TAG_NOUNS[tagKey] ?? '控件');
  }
  if (TAG_NOUNS[stripped.toLowerCase()]) return TAG_NOUNS[stripped.toLowerCase()] ?? '控件';
  return sanitizeProseFragment(stripped) || ACTION_FALLBACK_NOUNS[action] || '页面元素';
}

function safeLocators(step: Rec): LocatorLike[] {
  try {
    return ir.locators(step as Parameters<typeof ir.locators>[0]) as LocatorLike[];
  } catch {
    return [];
  }
}

function lookupControlLabel(keys: string[], controlLabels: ControlLabels): string {
  if (!controlLabels) return '';
  const isMap = controlLabels instanceof Map;
  for (const key of keys) {
    if (!key) continue;
    const found = isMap ? controlLabels.get(key) : controlLabels[key];
    if (typeof found === 'string' && found.trim()) return sanitizeProseFragment(found);
  }
  return '';
}

function collectRawTargetKeys(step: Rec, locs: LocatorLike[]): string[] {
  const keys: string[] = [];
  for (const field of ['target', 'selector', 'ref', 'element_ref']) {
    const value = step[field];
    if (typeof value === 'string' && value.trim()) keys.push(value.trim());
  }
  for (const loc of locs) {
    if (typeof loc.value === 'string' && loc.value.trim()) {
      keys.push(loc.value.trim());
      if (loc.by) keys.push(`${loc.by}=${loc.value.trim()}`);
    }
    if (typeof loc.name === 'string' && loc.name.trim()) keys.push(loc.name.trim());
  }
  return keys;
}

function labelFromLocator(loc: LocatorLike | null, action: string): string {
  if (!loc) return '';
  if (loc.by === 'label' || loc.by === 'placeholder' || loc.by === 'text') {
    return sanitizeProseFragment(loc.value);
  }
  if (loc.by === 'role') {
    const noun = ROLE_NOUNS[String(loc.role ?? '').toLowerCase()] ?? '控件';
    const name = sanitizeProseFragment(loc.name ?? '');
    return name ? appendNounIfMissing(name, noun) : noun;
  }
  if (loc.by === 'testid') {
    return appendNounIfMissing(humanizeToken(loc.value), ACTION_FALLBACK_NOUNS[action] ?? '');
  }
  return humanizeSelector(loc.value, action);
}

const LOCATOR_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  label: 0,
  role: 1,
  placeholder: 2,
  text: 3,
  testid: 4,
  css: 5,
  xpath: 6,
});

function pickBestLocator(locs: LocatorLike[]): LocatorLike | null {
  if (!locs.length) return null;
  return [...locs].sort((a, b) => (LOCATOR_PRIORITY[String(a.by ?? '')] ?? 9) - (LOCATOR_PRIORITY[String(b.by ?? '')] ?? 9))[0] ?? null;
}

function isLinkAction(step: Rec): boolean {
  const locs = safeLocators(step);
  if (locs.some((loc) => String(loc?.role ?? '').toLowerCase() === 'link')) return true;
  const raw = [step.target, step.selector, ...locs.map((l) => l.value)].filter(Boolean).join(' ');
  return /(?:^|\s)a(?:\[|#|\.)/i.test(raw) || /\/\/a\b/i.test(raw);
}

function resolveControlLabel(step: Rec, controlLabels: ControlLabels, action: string): string {
  const locs = safeLocators(step);
  const mapped = lookupControlLabel(collectRawTargetKeys(step, locs), controlLabels);
  if (mapped) return mapped;
  for (const field of ['label', 'placeholder', 'text']) {
    const value = step[field];
    if (typeof value === 'string' && value.trim()) {
      const cleaned = sanitizeProseFragment(value);
      if (cleaned) return cleaned;
    }
  }
  const best = pickBestLocator(locs);
  const fromLoc = labelFromLocator(best, action);
  if (fromLoc) return fromLoc;
  if (typeof step.name === 'string' && step.name.trim()) {
    const cleaned = sanitizeProseFragment(step.name);
    if (cleaned) return cleaned;
  }
  return ACTION_FALLBACK_NOUNS[action] ?? '页面目标控件';
}

function humanizeValue(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  const text = String(raw).trim();
  if (!text) return '';
  if (/^qa_val_[a-z0-9_]+$/i.test(text)) return '测试输入内容';
  if (/^\{\{[^}]+\}\}$/.test(text)) return '动态测试值';
  if (/^\$\{ENV:[^}]+\}$/.test(text)) return '预设环境参数值';
  return sanitizeProseFragment(text);
}

function extractUrlSlug(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const hashPath = parsed.hash.replace(/^#\/?/, '').split('?')[0] ?? '';
    const path = (hashPath || parsed.pathname).replace(/^\/+|\/+$/g, '').replace(/\.(?:html?|php|aspx?)$/i, '');
    if (!path) return '';
    const segments = path.split('/').filter(Boolean);
    return segments[segments.length - 1] ?? '';
  } catch {
    return '';
  }
}

export function humanizePageName(url: unknown, pageTitle: unknown, title: unknown): string {
  const rawUrl = textOrEmpty(url).trim();
  const slug = rawUrl ? extractUrlSlug(rawUrl) : '';
  const slugLower = slug.toLowerCase();
  if (slugLower && PAGE_SLUG_GLOSSARY[slugLower]) {
    return PAGE_SLUG_GLOSSARY[slugLower] ?? '系统主页面';
  }
  const cleanPageTitle = sanitizeProseFragment(pageTitle);
  if (cleanPageTitle && !/^[A-Za-z0-9_-]+_[A-Za-z0-9_-]+$/.test(cleanPageTitle)) {
    return cleanPageTitle.endsWith('页') || cleanPageTitle.endsWith('页面')
      ? cleanPageTitle
      : `「${cleanPageTitle}」页面`;
  }
  if (slug) {
    const strippedNum = slug.replace(/^\d+[-_]/, '');
    const strippedHit = PAGE_SLUG_GLOSSARY[strippedNum.toLowerCase()];
    if (strippedHit) return strippedHit;
    const readable = humanizeToken(strippedNum);
    if (readable) return readable.endsWith('页') ? readable : `「${readable}」页面`;
  }
  const cleanTitle = sanitizeProseFragment(title);
  return cleanTitle ? `「${cleanTitle}」对应页面` : '系统主页面';
}

export function humanizeCaseTitle(rawTitle: unknown, startUrl = ''): string {
  let text = sanitizeProseFragment(rawTitle);
  text = text.replace(/\b[A-Za-z0-9_-]+\.html?\b/gi, (m) => humanizePageName(m, '', ''));
  return text || `${humanizePageName(startUrl, '', '')}功能核验`;
}

function humanizeTargetPagePart(raw: unknown): string {
  const text = textOrEmpty(raw).trim().replace(/^#\/?/, '');
  if (!text) return '目标页面';
  const slug = extractUrlSlug(text);
  const slugHit = slug ? PAGE_SLUG_GLOSSARY[slug.toLowerCase()] : undefined;
  if (slugHit) return slugHit;
  const noExt = text.replace(/^.*\//, '').replace(/\.(?:html?|php|aspx?)$/i, '');
  const noExtHit = noExt ? PAGE_SLUG_GLOSSARY[noExt.toLowerCase()] : undefined;
  if (noExtHit) return noExtHit;
  const cleaned = sanitizeProseFragment(noExt || text);
  return cleaned ? `「${cleaned}」目标页` : '目标页面';
}

function formatUploadFiles(files: unknown): string {
  const list = Array.isArray(files) ? files : [files];
  return list
    .map((item) => String(item ?? '').split(/[\\/]/).pop() || '测试文件')
    .map((name) => sanitizeProseFragment(name) || '测试文件')
    .join('、');
}

function describeDialogAction(step: Rec): string {
  const promptVal = humanizeValue(step.prompt_text);
  if (step.response === 'dismiss') return '点击取消关闭浏览器弹出提示框';
  if (promptVal) return `在浏览器提示框中输入「${promptVal}」并点击确定`;
  return '点击确定关闭浏览器弹出提示框';
}

function describeDragAction(step: Rec, target: string, controlLabels: ControlLabels): string {
  const destStep: Rec = Array.isArray(step.destination) ? { locators: step.destination } : { target: step.destination };
  const dest = resolveControlLabel(destStep, controlLabels, 'drag');
  return `将「${target}」拖拽至「${dest}」`;
}

type ActionDescribeFn = (step: Rec, target: string, ctx: ProseContext) => string;
const ACTION_DESCRIBE_MAP: Readonly<Record<string, ActionDescribeFn>> = Object.freeze({
  goto: (step, _target, ctx) => `打开${humanizePageName(step.url, '', ctx.title)}`,
  reload: () => '刷新当前页面',
  fill: (step, target) => `在「${target}」中输入「${humanizeValue(step.value) || '测试内容'}」`,
  type: (step, target) => `在「${target}」中逐字输入「${humanizeValue(step.value) || '测试内容'}」`,
  select: (step, target) => `在「${target}」中选择「${humanizeValue(step.value) || '目标选项'}」`,
  click: (step, target) => (isLinkAction(step) && !target.endsWith('链接') ? `点击「${target}」链接` : `点击「${target}」`),
  dblclick: (_step, target) => `双击「${target}」`,
  hover: (_step, target) => `将鼠标悬停在「${target}」上`,
  check: (_step, target) => `勾选「${target}」`,
  uncheck: (_step, target) => `取消勾选「${target}」`,
  press: (step, target) => (target ? `在「${target}」按下「${sanitizeProseFragment(step.key)}」键` : `按下「${sanitizeProseFragment(step.key)}」键`),
  upload: (step, target) => `在「${target}」上传文件「${formatUploadFiles(step.files)}」`,
  dialog: (step) => describeDialogAction(step),
  drag: (step, target, ctx) => describeDragAction(step, target, ctx.controlLabels),
  wait_visible: (_step, target) => `等待「${target}」显示在页面中`,
  wait_hidden: (_step, target) => `等待「${target}」从页面消失`,
  tab_new: (step) => `新建标签页并打开${humanizePageName(step.url, '', '')}`,
  tab_switch: () => '切换到目标标签页',
  tab_close: () => '关闭当前标签页',
  tab_sync: () => '切换至新打开的页面窗口',
  frame_enter: (_step, target) => `切换进入「${target || '内嵌区域'}」`,
  frame_exit: () => '返回主页面区域',
  captcha: (_step, target) => `识别验证码并填写到「${target || '验证码输入框'}」`,
  wait_ai_idle: () => '等待回复内容生成完成',
});

function describeActionHuman(step: Rec, ctx: ProseContext): string {
  const op = textOrEmpty(step?.action).trim();
  if (!op || op === 'ai_begin') return '';
  const needsTarget = !['goto', 'reload', 'dialog', 'tab_new', 'tab_switch', 'tab_close', 'tab_sync', 'frame_exit', 'wait_ai_idle'].includes(op);
  const locs = Array.isArray(step.locators) ? step.locators : [];
  const hasExplicitTarget = Boolean(step.target || step.selector || locs.length || step.label || step.placeholder || step.role);
  const target = (needsTarget || hasExplicitTarget) ? resolveControlLabel(step, ctx.controlLabels, op) : '';
  const handler = ACTION_DESCRIBE_MAP[op];
  const raw = handler ? handler(step, target, ctx) : `对「${target || '页面元素'}」执行业务操作`;
  return sanitizeProseFragment(raw);
}

function isGenericTarget(label: string): boolean {
  return !label || GENERIC_TARGET_NAMES.has(label.toLowerCase()) || label === '页面目标控件';
}

function formatCountExpected(raw: unknown): string {
  const rec = asRec(raw);
  if (rec) {
    if (rec.eq !== undefined) return `${String(rec.eq)} 项`;
    if (rec.min !== undefined && rec.max !== undefined) return `${String(rec.min)} 至 ${String(rec.max)} 项`;
    if (rec.min !== undefined) return `不少于 ${String(rec.min)} 项`;
    if (rec.max !== undefined) return `不超过 ${String(rec.max)} 项`;
  }
  return `${sanitizeProseFragment(raw)} 项`;
}

function describeAttributeAssertion(step: Rec, target: string, exp: string): string {
  const attrName = textOrEmpty(step.attribute ?? step.name).trim().toLowerCase();
  const boolMap = BOOLEAN_ATTR_PHRASES[attrName];
  const expLower = String(exp ?? '').trim().toLowerCase();
  if (boolMap && Object.hasOwn(boolMap, expLower)) {
    return `「${target}」处于${boolMap[expLower]}状态`;
  }
  const attrLabel = ATTRIBUTE_GLOSSARY[attrName] || sanitizeProseFragment(attrName) || '状态';
  if (!exp) return `「${target}」具备预期${attrLabel}`;
  return `「${target}」的${attrLabel}为「${exp}」`;
}

type AssertionDescribeFn = (step: Rec, target: string, exp: string) => string;
const ASSERTION_DESCRIBE_MAP: Readonly<Record<string, AssertionDescribeFn>> = Object.freeze({
  contains: (_step, target, exp) => (isGenericTarget(target) ? `页面正常展示文案「${exp}」` : `「${target}」显示包含「${exp}」的内容`),
  text_contains: (_step, target, exp) => (isGenericTarget(target) ? `页面正常展示文案「${exp}」` : `「${target}」显示包含「${exp}」的内容`),
  text: (_step, target, exp) => (isGenericTarget(target) ? `页面显示文本「${exp}」` : `「${target}」显示文本「${exp}」`),
  not_contains: (_step, target, exp) => `${isGenericTarget(target) ? '页面' : `「${target}」`}不包含文案「${exp}」`,
  url_contains: (step) => `页面成功跳转到${humanizeTargetPagePart(step.expected)}`,
  url: (step) => `页面成功跳转到${humanizeTargetPagePart(step.expected)}`,
  url_equals: (step) => `页面成功跳转到${humanizeTargetPagePart(step.expected)}`,
  title: (_step, _target, exp) => `页面标题显示为「${exp}」`,
  visible: (_step, target, exp) => `页面可见「${exp || target}」`,
  element_visible: (_step, target, exp) => `页面可见「${exp || target}」`,
  appears: (_step, target, exp) => `页面新出现「${exp || target}」`,
  hidden: (_step, target, exp) => `「${exp || target}」保持隐藏且不可见`,
  disappears: (_step, target, exp) => `「${exp || target}」从页面消失`,
  enabled: (_step, target) => `「${target}」处于可操作状态`,
  disabled: (_step, target) => `「${target}」处于禁用不可操作状态`,
  value: (_step, target, exp) => `「${target}」的当前显示值为「${exp}」`,
  checked: (step, target) => `「${target}」处于${step.expected === false ? '未勾选' : '已勾选'}状态`,
  count: (step, target) => `「${target}」展示的条目数量为 ${formatCountExpected(step.expected ?? step.count ?? step)}`,
  min_count: (step, target) => `「${target}」至少展示 ${sanitizeProseFragment(step.expected)} 项内容`,
  delta: (step, target) => `「${target}」的条目数量变化 ${sanitizeProseFragment(step.delta ?? step.expected)} 项`,
  changed: (_step, target) => `「${target}」的界面内容或状态发生可见更新`,
  transition: (_step, target) => `「${target || '页面元素'}」完成预期的状态切换`,
  persisted: (_step, target, exp) => `刷新页面后，「${exp || target || '已保存数据'}」内容保持不变`,
  attribute: (step, target, exp) => describeAttributeAssertion(step, target, exp),
  response: () => '后台业务接口返回成功状态并更新页面数据',
  task_completed: () => '异步处理任务执行完毕并展示结果',
  reply_completed: () => '回复内容完整生成并结束加载状态',
  reply_contains: (_step, _target, exp) => `回复内容包含「${exp}」`,
  reply_equals: (_step, _target, exp) => `回复内容准确显示为「${exp}」`,
  reply_json: (_step, _target, exp) => `返回的结构化内容包含「${exp}」`,
  table_sum_equals: () => '表格明细数值累加结果与汇总数值一致',
  formula_equals: () => '页面计算数值与业务公式结果一致',
  dialog: (_step, _target, exp) => `提示框内容包含「${exp || '对应提示文案'}」`,
  dialog_contains: (_step, _target, exp) => `提示框内容包含「${exp || '对应提示文案'}」`,
  alert: (_step, _target, exp) => `提示框内容包含「${exp || '对应提示文案'}」`,
});

function describeAssertionHuman(assertion: Rec, ctx: ProseContext): string {
  const op = textOrEmpty(assertion?.assertion ?? assertion?.kind).trim();
  if (!op) return '';
  const locs = Array.isArray(assertion.locators) ? assertion.locators : [];
  const hasTarget = Boolean(assertion.target || assertion.selector || locs.length || assertion.label || assertion.placeholder || assertion.role);
  const target = hasTarget ? resolveControlLabel(assertion, ctx.controlLabels, '') : '';
  const exp = humanizeValue(assertion.expected ?? assertion.text ?? assertion.to ?? '');
  const handler = ASSERTION_DESCRIBE_MAP[op];
  const raw = handler
    ? handler(assertion, target || '页面元素', exp)
    : `页面展示「${exp || target || '预期业务反馈'}」`;
  return sanitizeProseFragment(raw);
}

function collectStepsAndAssertions(automation: unknown): { actionSteps: Rec[]; assertionItems: Rec[] } {
  const auto = asRec(automation);
  if (!auto) return { actionSteps: [], assertionItems: [] };
  const rawSteps = Array.isArray(auto.actions)
    ? auto.actions
    : (Array.isArray(auto.steps) ? auto.steps : []);
  const actionSteps: Rec[] = [];
  const assertionItems: Rec[] = [];
  for (const rawItem of rawSteps) {
    const item = asRec(rawItem);
    if (!item) continue;
    if (Object.hasOwn(item, 'assertion') && !Object.hasOwn(item, 'action')) {
      assertionItems.push(item);
      continue;
    }
    actionSteps.push(item);
    const expect = asRec(item.expect);
    if (expect) assertionItems.push(expect);
  }
  if (Array.isArray(auto.assertions)) {
    for (const rawItem of auto.assertions) {
      const item = asRec(rawItem);
      if (item) assertionItems.push(item);
    }
  }
  return { actionSteps, assertionItems };
}

function synthesizeLinkNavigationExpected(actionSteps: Rec[], assertionItems: Rec[], ctx: ProseContext): string[] | null {
  const hasClick = actionSteps.some((step) => step.action === 'click' || step.action === 'dblclick');
  const urlAsrtIdx = assertionItems.findIndex((a) => ['url_contains', 'url', 'url_equals'].includes(textOrEmpty(a?.assertion ?? a?.kind).trim()));
  if (!hasClick || urlAsrtIdx < 0) return null;

  const urlAsrt = assertionItems[urlAsrtIdx] as Rec;
  const targetPage = humanizeTargetPagePart(urlAsrt.expected ?? urlAsrt.value ?? '');
  const contentIndices: number[] = [];
  const contentSnippets: string[] = [];
  for (let i = 0; i < assertionItems.length; i += 1) {
    if (i === urlAsrtIdx) continue;
    const item = assertionItems[i] as Rec;
    const op = textOrEmpty(item?.assertion ?? item?.kind).trim();
    if (['contains', 'text_contains', 'text', 'title'].includes(op)) {
      const exp = humanizeValue(item.expected ?? item.text ?? '');
      if (exp) {
        contentIndices.push(i);
        contentSnippets.push(exp);
      }
    }
  }

  const consumed = new Set([urlAsrtIdx, ...contentIndices]);
  const merged = contentSnippets.length
    ? `点击后验证跳转到目标页（${targetPage}），并正常展示核心内容「${contentSnippets.join('」「')}」`
    : `点击后验证成功跳转到目标页（${targetPage}）`;
  const lines = [sanitizeProseFragment(merged)];
  for (let i = 0; i < assertionItems.length; i += 1) {
    if (consumed.has(i)) continue;
    const item = assertionItems[i] as Rec;
    const line = describeAssertionHuman(item, ctx);
    if (line && !lines.includes(line)) lines.push(line);
  }
  return lines;
}

function fallbackExpected(actionSteps: Rec[], ctx: ProseContext): string {
  const last = [...actionSteps].reverse().find((item) => item.action && item.action !== 'ai_begin');
  if (last) {
    const action = String(last.action);
    const target = resolveControlLabel(last, ctx.controlLabels, action);
    const val = humanizeValue(last.value);
    if (['fill', 'type', 'select'].includes(action) && val) {
      return `「${target}」保留「${val}」并触发对应的界面状态更新`;
    }
    if (action === 'click' || action === 'dblclick') {
      return `点击「${target}」后，页面展示对应的操作反馈并更新业务状态`;
    }
    if (action === 'check' || action === 'uncheck') {
      return `「${target}」切换为${action === 'check' ? '已勾选' : '未勾选'}状态并反映在页面中`;
    }
  }
  const pageName = humanizePageName(ctx.startUrl, ctx.pageTitle, ctx.title);
  return `成功进入${pageName}，核心内容与交互控件完整展示`;
}

const DIALOG_TRIGGER_ACTIONS = new Set(['click', 'dblclick', 'select', 'press', 'check', 'uncheck', 'goto', 'reload']);

function reorderPreArmedDialogs(actionSteps: Rec[]): Rec[] {
  const ordered: Rec[] = [];
  let i = 0;
  while (i < actionSteps.length) {
    const current = actionSteps[i] as Rec;
    if (current?.action === 'dialog') {
      const dialogRun: Rec[] = [];
      let j = i;
      while (j < actionSteps.length && actionSteps[j]?.action === 'dialog') {
        dialogRun.push(actionSteps[j] as Rec);
        j += 1;
      }
      if (j < actionSteps.length && DIALOG_TRIGGER_ACTIONS.has(textOrEmpty(actionSteps[j]?.action))) {
        ordered.push(actionSteps[j] as Rec, ...dialogRun);
        i = j + 1;
        continue;
      }
    }
    ordered.push(current);
    i += 1;
  }
  return ordered;
}

export function synthesizeHumanCaseProse({
  automation,
  startUrl,
  title,
  pageTitle,
  controlLabels,
}: {
  automation?: unknown;
  startUrl?: unknown;
  title?: unknown;
  pageTitle?: unknown;
  controlLabels?: ControlLabels;
} = {}): { steps: string[]; expected: string[]; synthesized: boolean } {
  const auto = asRec(automation);
  const effectiveUrl = String(startUrl || auto?.start_url || auto?.startUrl || '').trim();
  const ctx: ProseContext = { startUrl: effectiveUrl, title: textOrEmpty(title), pageTitle: textOrEmpty(pageTitle), controlLabels };
  const { actionSteps, assertionItems } = collectStepsAndAssertions(automation);
  if (!actionSteps.length && !assertionItems.length && !effectiveUrl) {
    return { steps: [], expected: [], synthesized: false };
  }
  const steps: string[] = [];
  const startsWithGoto = actionSteps[0]?.action === 'goto';
  if (effectiveUrl && !startsWithGoto) {
    steps.push(`打开${humanizePageName(effectiveUrl, ctx.pageTitle, ctx.title)}`);
  }
  for (const action of reorderPreArmedDialogs(actionSteps)) {
    const line = describeActionHuman(action, ctx);
    if (line && steps[steps.length - 1] !== line) steps.push(line);
  }
  let expected = synthesizeLinkNavigationExpected(actionSteps, assertionItems, ctx);
  if (!expected) {
    expected = [];
    for (const assertion of assertionItems) {
      const line = describeAssertionHuman(assertion, ctx);
      if (line && !expected.includes(line)) expected.push(line);
    }
  }
  if (!expected.length) expected.push(fallbackExpected(actionSteps, ctx));
  if (steps.length === 2 && actionSteps.length > 0 && assertionItems.length > 0 && expected[0]) {
    const verifyLine = expected[0].startsWith('点击后验证')
      ? expected[0].replace(/^点击后验证/, '核对点击后')
      : `核对操作后${expected[0]}`;
    steps.push(sanitizeProseFragment(verifyLine));
  }
  return { steps, expected, synthesized: steps.length > 0 && expected.length > 0 };
}
