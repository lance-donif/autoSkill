// Write-safety guard for exploration mode: detects and blocks destructive, mutating, auth, and external actions.

export type ActionSafetyCategory = 'safe' | 'external' | 'destructive' | 'auth_boundary' | 'mutating';

export interface RawAction {
  name?: unknown;
  label?: unknown;
  text?: unknown;
  role?: unknown;
  href?: unknown;
  url?: unknown;
  type?: unknown;
  inputType?: unknown;
  method?: unknown;
  download?: unknown;
  target?: unknown;
}

export interface NormalizedAction {
  name: string;
  role: string;
  href: string;
  type: string;
  method: string;
  download: boolean;
  target: string;
}

export interface ActionRisk {
  category: ActionSafetyCategory;
  reason: string;
  matchedRule: string;
}

export interface ActionSafetyOptions {
  origin?: string;
  mode?: string;
  allowExternal?: boolean;
  allowDestructive?: boolean;
  allowAuthBoundary?: boolean;
  allowMutating?: boolean;
  allowPatterns?: Array<RegExp | string>;
}

export interface ActionSafetyResult {
  level: ActionSafetyCategory;
  category: ActionSafetyCategory;
  allowed: boolean;
  reason: string;
  matchedRule: string;
  action: NormalizedAction;
}

const DESTRUCTIVE_PATTERNS: RegExp[] = [
  /\b(?:delete|remove|destroy|purge|drop|truncate|erase|wipe|clear\s+all|refund|charge|pay|payment|checkout|purchase|buy\s+now|place\s+order|transfer|withdraw|cancel\s+order|terminate|revoke)\b/i,
  /(?:删除|移除|清空|销毁|退款|支付|付款|结算|下单|购买|转账|提现|撤销|作废|取消订单|永久关闭)/,
];

const AUTH_BOUNDARY_PATTERNS: RegExp[] = [
  /\b(?:logout|log\s*out|sign\s*out|signout|log\s*off|switch\s+account|delete\s+account|deactivate\s+account)\b/i,
  /(?:退出登录|登出|注销登录|注销账号|切换账号|退出账号)/,
];

const MUTATING_PATTERNS: RegExp[] = [
  /\b(?:submit|publish|release|deploy|send|save|apply|confirm|approve|reject|archive|reset|import|sync|commit|create|update|upload|overwrite|disable|enable)\b/i,
  /(?:提交|发布|上线|发送|保存|确认|审批|通过|驳回|归档|重置|导入|同步|创建|新建|更新|上传|覆盖|停用|启用)/,
];

const EXTERNAL_PROTOCOL_RE = /^(?:mailto:|tel:|javascript:|data:|blob:|sms:)/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const DESTRUCTIVE_METHODS = new Set(['DELETE']);
const MUTATING_INPUT_TYPES = new Set(['submit', 'reset', 'file']);

function normalizeAction(action: unknown): NormalizedAction {
  if (typeof action === 'string') {
    return { name: action.trim(), role: '', href: '', type: '', method: '', download: false, target: '' };
  }
  if (!action || typeof action !== 'object') {
    return { name: '', role: '', href: '', type: '', method: '', download: false, target: '' };
  }
  const raw = action as RawAction;
  return {
    name: String(raw.name || raw.label || raw.text || '').trim(),
    role: String(raw.role || '').trim().toLowerCase(),
    href: String(raw.href || raw.url || '').trim(),
    type: String(raw.type || raw.inputType || '').trim().toLowerCase(),
    method: String(raw.method || '').trim().toUpperCase(),
    download: Boolean(raw.download),
    target: String(raw.target || '').trim().toLowerCase(),
  };
}

function matchesAnyPattern(text: string, patterns: RegExp[]): string {
  for (const pattern of patterns) {
    if (pattern.test(text)) return pattern.source;
  }
  return '';
}

function matchesAllowList(action: NormalizedAction, allowPatterns?: Array<RegExp | string>): boolean {
  if (!Array.isArray(allowPatterns) || allowPatterns.length === 0) return false;
  const haystacks = [action.name, action.href].filter(Boolean);
  for (const rule of allowPatterns) {
    for (const text of haystacks) {
      if (rule instanceof RegExp && rule.test(text)) return true;
      if (typeof rule === 'string' && rule && text.toLowerCase().includes(rule.toLowerCase())) return true;
    }
  }
  return false;
}

function checkExternalLink(action: NormalizedAction, origin: string): ActionRisk | null {
  if (action.download) return { category: 'external', reason: '下载链接在探索模式下被拦截', matchedRule: 'download' };
  if (action.target && action.target !== '_self') {
    return { category: 'external', reason: `新窗口跳转(${action.target})在探索模式下被拦截`, matchedRule: `target=${action.target}` };
  }
  if (!action.href) return null;
  if (EXTERNAL_PROTOCOL_RE.test(action.href)) {
    return { category: 'external', reason: '非 HTTP 协议链接在探索模式下被拦截', matchedRule: 'protocol' };
  }
  if (!origin) return null;
  try {
    const baseUrl = new URL(origin);
    const baseOrigin = baseUrl.origin.toLowerCase();
    const resolved = new URL(action.href, baseUrl);
    if (!/^https?:$/i.test(resolved.protocol)) {
      return { category: 'external', reason: '非 HTTP 协议链接在探索模式下被拦截', matchedRule: 'protocol' };
    }
    const linkOrigin = resolved.origin.toLowerCase();
    if (linkOrigin !== baseOrigin) {
      return { category: 'external', reason: `外部站点链接(${linkOrigin})在探索模式下被拦截`, matchedRule: 'cross-origin' };
    }
  } catch {
    return { category: 'external', reason: '无法解析的外部链接在探索模式下被拦截', matchedRule: 'invalid-url' };
  }
  return null;
}

function detectRisk(action: NormalizedAction, origin: string): ActionRisk {
  const external = checkExternalLink(action, origin);
  if (external) return external;

  if (DESTRUCTIVE_METHODS.has(action.method)) {
    return { category: 'destructive', reason: `破坏性 HTTP 方法(${action.method})被拦截`, matchedRule: action.method };
  }
  const destructiveMatch = matchesAnyPattern(action.name, DESTRUCTIVE_PATTERNS);
  if (destructiveMatch) {
    return { category: 'destructive', reason: `破坏性/交易类操作(${action.name})在探索模式下被拦截`, matchedRule: destructiveMatch };
  }

  const authMatch = matchesAnyPattern(action.name, AUTH_BOUNDARY_PATTERNS);
  if (authMatch) {
    return { category: 'auth_boundary', reason: `认证边界操作(${action.name})在探索模式下被拦截`, matchedRule: authMatch };
  }

  if (MUTATING_METHODS.has(action.method)) {
    return { category: 'mutating', reason: `写入型 HTTP 方法(${action.method})在被动探索模式下被拦截`, matchedRule: action.method };
  }
  if (MUTATING_INPUT_TYPES.has(action.type)) {
    return { category: 'mutating', reason: `表单提交类控件(${action.type})在被动探索模式下被拦截`, matchedRule: `type=${action.type}` };
  }
  const mutatingMatch = matchesAnyPattern(action.name, MUTATING_PATTERNS);
  if (mutatingMatch) {
    return { category: 'mutating', reason: `写操作(${action.name})在被动探索模式下被拦截`, matchedRule: mutatingMatch };
  }

  return { category: 'safe', reason: '安全只读操作', matchedRule: '' };
}

function isCategoryPermitted(category: ActionSafetyCategory, options: ActionSafetyOptions): boolean {
  if (category === 'safe') return true;
  if (category === 'external') return Boolean(options.allowExternal);
  if (category === 'destructive') return Boolean(options.allowDestructive);
  if (category === 'auth_boundary') return Boolean(options.allowAuthBoundary);
  if (category === 'mutating') {
    const mode = String(options.mode || 'passive').toLowerCase();
    return Boolean(options.allowMutating) || mode === 'active';
  }
  return false;
}

export function classifyActionSafety(rawAction: unknown, options: ActionSafetyOptions = {}): ActionSafetyResult {
  const action = normalizeAction(rawAction);
  const risk = detectRisk(action, options.origin || '');
  const explicitlyAllowed = matchesAllowList(action, options.allowPatterns);
  const allowed = explicitlyAllowed || isCategoryPermitted(risk.category, options);

  return {
    level: risk.category,
    category: risk.category,
    allowed,
    reason: allowed && risk.category !== 'safe' ? `已显式放行(${risk.category})` : risk.reason,
    matchedRule: risk.matchedRule,
    action,
  };
}

export function isSafeExplorationAction(rawAction: unknown, options: ActionSafetyOptions = {}): boolean {
  return classifyActionSafety(rawAction, options).allowed;
}
