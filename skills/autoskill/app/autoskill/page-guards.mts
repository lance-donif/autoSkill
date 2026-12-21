import { isRecord } from './files.mts';

export const PAGE_GUARD_KINDS = ['dismiss_modal', 'relogin'] as const;
export type PageGuardKind = (typeof PAGE_GUARD_KINDS)[number];

export const PAGE_GUARD_TRIGGERS = ['on_open', 'on_occluded', 'both'] as const;
export type PageGuardTrigger = (typeof PAGE_GUARD_TRIGGERS)[number];

export interface PageGuardRule {
  id: string;
  name: string;
  kind: PageGuardKind;
  enabled: boolean;
  trigger: PageGuardTrigger;
  url_pattern: string;
  overlay_selector: string;
  text_match: string;
  dismiss_selector: string;
  dismiss_text: string;
}

export interface PageGuardApplied {
  kind: 'page_guard_dismiss' | 'page_guard_notice' | 'page_guard_relogin';
  guard_id: string;
  label: string;
  action: string;
  phase: 'on_open' | 'on_occluded' | 'session_check';
  url: string;
  matched_text?: string;
}

export const FORBIDDEN_AUTO_DISMISS_RE =
  /删除|移除|注销|清空|撤销|卸载|作废|解绑|停用|禁用账号|确认支付|确认下单|delete|remove|destroy|uninstall|revoke|操作失败|保存失败|提交失败|请求失败|系统异常|服务器错误|权限不足|无权访问|余额不足|校验不通过|不能为空|请填写|请输入|operation failed|permission denied|access denied|forbidden|validation failed/i;

export function isForbiddenAutoDismissText(text: string): boolean {
  return FORBIDDEN_AUTO_DISMISS_RE.test(String(text || ''));
}

const GUARD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_PAGE_GUARD_RULES = 32;
const MAX_FIELD_LENGTH = 300;

function isGuardKind(value: unknown): value is PageGuardKind {
  return typeof value === 'string' && (PAGE_GUARD_KINDS as readonly string[]).includes(value);
}

function isGuardTrigger(value: unknown): value is PageGuardTrigger {
  return typeof value === 'string' && (PAGE_GUARD_TRIGGERS as readonly string[]).includes(value);
}

function cleanGuardField(raw: unknown, label: string, where: string): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error(`${where}的${label}必须是字符串`);
  const trimmed = raw.trim();
  if (trimmed.length > MAX_FIELD_LENGTH) {
    throw new Error(`${where}的${label}长度不能超过 ${MAX_FIELD_LENGTH}`);
  }
  return trimmed;
}

function normalizeSingleRule(item: unknown, index: number, where: string): PageGuardRule {
  if (!isRecord(item)) throw new Error(`${where}第 ${index + 1} 条规则必须是对象`);
  const rawId = item.id === undefined || item.id === null || item.id === '' ? `guard-${index + 1}` : item.id;
  if (typeof rawId !== 'string' || !GUARD_ID_RE.test(rawId)) {
    throw new Error(`${where}第 ${index + 1} 条规则的标识只能使用小写字母、数字、短横线和下划线`);
  }
  const ruleWhere = `${where}规则「${rawId}」`;
  if (!isGuardKind(item.kind)) {
    throw new Error(`${ruleWhere}的类型只能是 dismiss_modal 或 relogin`);
  }
  const enabled = item.enabled === undefined ? true : item.enabled;
  if (typeof enabled !== 'boolean') {
    throw new Error(`${ruleWhere}的 enabled 必须是布尔值`);
  }
  const rawTrigger =
    item.trigger === undefined || item.trigger === null || item.trigger === ''
      ? (item.kind === 'dismiss_modal' ? 'both' : 'on_open')
      : item.trigger;
  if (!isGuardTrigger(rawTrigger)) {
    throw new Error(`${ruleWhere}的 trigger 只能是 on_open、on_occluded 或 both`);
  }
  const name = cleanGuardField(item.name, '名称', ruleWhere) || rawId;
  const url_pattern = cleanGuardField(item.url_pattern, '网址匹配', ruleWhere);
  const overlay_selector = cleanGuardField(item.overlay_selector, '遮罩选择器', ruleWhere);
  const text_match = cleanGuardField(item.text_match, '文本匹配', ruleWhere);
  const dismiss_selector = cleanGuardField(item.dismiss_selector, '关闭按钮选择器', ruleWhere);
  const dismiss_text = cleanGuardField(item.dismiss_text, '关闭按钮文本', ruleWhere);

  if (item.kind === 'dismiss_modal') {
    if (!overlay_selector && !text_match) {
      throw new Error(`${ruleWhere}至少需要指定 overlay_selector 或 text_match`);
    }
    if (!dismiss_selector && !dismiss_text) {
      throw new Error(`${ruleWhere}至少需要指定 dismiss_selector 或 dismiss_text`);
    }
  } else if (!url_pattern && !overlay_selector && !text_match) {
    throw new Error(`${ruleWhere}至少需要指定 url_pattern、overlay_selector 或 text_match`);
  }

  return {
    id: rawId,
    name,
    kind: item.kind,
    enabled,
    trigger: rawTrigger,
    url_pattern,
    overlay_selector,
    text_match,
    dismiss_selector,
    dismiss_text,
  };
}

export function normalizePageGuards(value: unknown, where = '页面守卫'): PageGuardRule[] {
  if (!Array.isArray(value)) throw new Error(`${where}必须是规则数组`);
  if (value.length > MAX_PAGE_GUARD_RULES) {
    throw new Error(`${where}最多允许 ${MAX_PAGE_GUARD_RULES} 条规则`);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const rule = normalizeSingleRule(item, index, where);
    if (seen.has(rule.id)) throw new Error(`${where}的规则标识 ${rule.id} 重复`);
    seen.add(rule.id);
    return rule;
  });
}

function safeNormalizeStoredGuards(raw: unknown): PageGuardRule[] {
  if (!Array.isArray(raw)) return [];
  try {
    return normalizePageGuards(raw);
  } catch {
    const out: PageGuardRule[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < raw.length && out.length < MAX_PAGE_GUARD_RULES; index += 1) {
      try {
        const rule = normalizeSingleRule(raw[index], index, '页面守卫');
        if (!seen.has(rule.id)) {
          seen.add(rule.id);
          out.push(rule);
        }
      } catch {
        // Skip malformed persisted guard rules without crashing resolution.
      }
    }
    return out;
  }
}

export function resolveEffectivePageGuards(config: Record<string, unknown> | null | undefined): PageGuardRule[] {
  if (!isRecord(config)) return [];
  const merged = new Map<string, PageGuardRule>();
  for (const rule of safeNormalizeStoredGuards(config.page_guards)) {
    merged.set(rule.id, rule);
  }
  const envConfig = isRecord(config._environment) ? config._environment : null;
  if (envConfig) {
    for (const rule of safeNormalizeStoredGuards(envConfig.page_guards)) {
      merged.set(rule.id, rule);
    }
  }
  return [...merged.values()].filter((rule) => rule.enabled);
}

export function matchesTextPattern(haystack: string, pattern: string): boolean {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return true;
  const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
  if (!terms.length) return true;
  const lower = String(haystack || '').toLowerCase();
  return terms.some((term) => lower.includes(term.toLowerCase()));
}

export function matchesUrlPattern(url: string, pattern: string): boolean {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return true;
  const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
  if (!terms.length) return true;
  const full = String(url || '').toLowerCase();
  let pathname = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = '';
  }
  return terms.some((term) => {
    const lower = term.toLowerCase();
    return full.includes(lower) || (pathname !== '' && pathname.includes(lower));
  });
}

interface DomGuardElementLike {
  nodeType: number;
  id?: string;
  textContent: string | null;
  innerText?: string;
  getClientRects(): ArrayLike<unknown>;
  getAttribute(name: string): string | null;
  contains?(other: DomGuardElementLike): boolean;
  querySelector(selector: string): DomGuardElementLike | null;
  querySelectorAll(selector: string): ArrayLike<DomGuardElementLike>;
  click(): void;
}

interface DomGuardGlobalScope {
  document: {
    body?: { innerText?: string; textContent?: string | null } | null;
    querySelectorAll(selector: string): ArrayLike<DomGuardElementLike>;
  };
  window: {
    getComputedStyle(el: DomGuardElementLike): { display: string; visibility: string; opacity: string };
  };
  location?: { href?: string };
}

export const APPLY_PAGE_GUARD_DISMISS_FN = (arg: {
  rules: readonly PageGuardRule[];
  skipHints: readonly string[];
  includeGenericNotice: boolean;
  phase: 'on_open' | 'on_occluded';
  url: string;
}): PageGuardApplied[] => {
  const g = globalThis as unknown as DomGuardGlobalScope;
  const norm = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
  const safeQuery = (root: { querySelectorAll(selector: string): ArrayLike<DomGuardElementLike> }, selector: string): DomGuardElementLike[] => {
    if (!selector) return [];
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  };
  const isVis = (el: DomGuardElementLike | null | undefined): el is DomGuardElementLike => {
    if (!el || el.nodeType !== 1 || !el.getClientRects().length) return false;
    const st = g.window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
  };
  const textMatch = (haystack: string, pattern: string): boolean => {
    const trimmed = norm(pattern);
    if (!trimmed) return true;
    const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
    if (!terms.length) return true;
    const lower = norm(haystack).toLowerCase();
    return terms.some((term) => lower.includes(term.toLowerCase()));
  };
  const exactTextMatch = (candidate: string, pattern: string): boolean => {
    const trimmed = norm(pattern);
    if (!trimmed) return false;
    const terms = trimmed.split('|').map((part) => part.trim().toLowerCase()).filter(Boolean);
    if (!terms.length) return false;
    return terms.includes(norm(candidate).toLowerCase());
  };
  const urlMatch = (url: string, pattern: string): boolean => {
    const trimmed = norm(pattern);
    if (!trimmed) return true;
    const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
    if (!terms.length) return true;
    const full = String(url || '').toLowerCase();
    let pathname = '';
    try {
      pathname = new URL(url).pathname.toLowerCase();
    } catch {
      pathname = '';
    }
    return terms.some((term) => {
      const lower = term.toLowerCase();
      return full.includes(lower) || (pathname !== '' && pathname.includes(lower));
    });
  };

  const forbiddenRe = /删除|移除|注销|清空|撤销|卸载|作废|解绑|停用|禁用账号|确认支付|确认下单|delete|remove|destroy|uninstall|revoke|操作失败|保存失败|提交失败|请求失败|系统异常|服务器错误|权限不足|无权访问|余额不足|校验不通过|不能为空|请填写|请输入|operation failed|permission denied|access denied|forbidden|validation failed/i;
  const modalSel = '.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.el-message-box,.el-dialog,.ant-modal,[role="dialog"],[aria-modal="true"],dialog[open],.modal.show';
  const btnSel = '.layui-layer-btn a,.el-message-box__btns button,.el-dialog__footer button,.ant-modal-footer button,button,[role="button"],a:not([href])';
  const closeBtnSel = '.layui-layer-close,.el-message-box__headerbtn,.el-dialog__headerbtn,.ant-modal-close,[aria-label="Close"],[aria-label="关闭"]';
  const inputSel = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]),textarea,select,[contenteditable="true"]';
  const ackRe = /^(知道了|我知道了|确定|确认|好的|好|关闭|明白|已阅|了解|跳过|不再提示|got\s*it|ok|okay|close|dismiss|i\s*understand|acknowledge)$/i;
  const cancelRe = /^(取消|拒绝|暂不|稍后|cancel|no|reject|later)$/i;
  const noticeTitleRe = /^(提示|温馨提示|系统提示|公告|系统公告|通知|声明|欢迎|说明|notice|announcement|welcome|tip|info)$/i;

  const phase = arg?.phase === 'on_occluded' ? 'on_occluded' : 'on_open';
  const currentUrl = norm(arg?.url || (g.location ? g.location.href : ''));
  const skipSet = new Set((Array.isArray(arg?.skipHints) ? arg.skipHints : []).map((s) => norm(s).toLowerCase()).filter(Boolean));
  const rules = Array.isArray(arg?.rules) ? arg.rules : [];
  const applied: PageGuardApplied[] = [];
  const dismissed = new Set<DomGuardElementLike>();

  const isSkipButton = (el: DomGuardElementLike): boolean => {
    const label = norm(el.textContent).toLowerCase();
    return Boolean((label && skipSet.has(label)) || (el.id && skipSet.has('#' + el.id.toLowerCase())));
  };
  const isBlockedByOtherModal = (btn: DomGuardElementLike, currentModal: DomGuardElementLike, allModals: DomGuardElementLike[]): boolean => {
    for (const other of allModals) {
      if (other === currentModal) continue;
      if (typeof other.contains === 'function' && other.contains(btn)) return true;
    }
    return false;
  };

  const visibleModals = safeQuery(g.document, modalSel).filter(isVis);

  for (const rule of rules) {
    if (!rule || rule.enabled === false || rule.kind !== 'dismiss_modal') continue;
    if (rule.trigger !== 'both' && rule.trigger !== phase) continue;
    if (rule.url_pattern && !urlMatch(currentUrl, rule.url_pattern)) continue;

    const containers = rule.overlay_selector
      ? safeQuery(g.document, rule.overlay_selector).filter(isVis)
      : safeQuery(g.document, modalSel).filter(isVis);

    for (const container of containers) {
      if (dismissed.has(container)) continue;
      const fullText = norm(container.textContent);
      if (rule.text_match && !textMatch(fullText, rule.text_match)) continue;
      if (container.querySelector(inputSel)) continue;
      if (forbiddenRe.test(fullText)) continue;
      if (container.id && skipSet.has('#' + container.id.toLowerCase())) continue;

      let chosen: DomGuardElementLike | null = null;
      if (rule.dismiss_selector) {
        const inContainer = safeQuery(container, rule.dismiss_selector).filter(isVis);
        const containerMatch = rule.dismiss_text
          ? inContainer.find((b) => exactTextMatch(b.textContent || '', rule.dismiss_text))
          : inContainer[0];
        if (containerMatch) {
          chosen = containerMatch;
        } else {
          const inDoc = safeQuery(g.document, rule.dismiss_selector)
            .filter(isVis)
            .filter((b) => !isBlockedByOtherModal(b, container, visibleModals));
          chosen = (rule.dismiss_text
            ? inDoc.find((b) => exactTextMatch(b.textContent || '', rule.dismiss_text))
            : inDoc[0]) ?? null;
        }
      }
      if (!chosen && rule.dismiss_text) {
        const btns = safeQuery(container, btnSel).filter(isVis);
        chosen = btns.find((b) => exactTextMatch(b.textContent || '', rule.dismiss_text)) ?? null;
      }
      if (!chosen) continue;

      const btnLabel = norm(chosen.textContent);
      if (btnLabel && forbiddenRe.test(btnLabel)) continue;
      if (isSkipButton(chosen)) continue;

      chosen.click();
      dismissed.add(container);
      const record: PageGuardApplied = {
        kind: 'page_guard_dismiss',
        guard_id: rule.id,
        label: rule.name || rule.id,
        action: btnLabel || rule.dismiss_selector || rule.dismiss_text || 'click',
        phase,
        url: currentUrl,
      };
      if (rule.text_match) record.matched_text = rule.text_match;
      applied.push(record);
    }
  }

  if (arg?.includeGenericNotice === true) {
    const modals = safeQuery(g.document, modalSel).filter(isVis);
    for (const modal of modals) {
      if (dismissed.has(modal)) continue;
      if (modal.querySelector(inputSel)) continue;
      const fullText = norm(modal.textContent);
      if (forbiddenRe.test(fullText)) continue;
      if (modal.id && skipSet.has('#' + modal.id.toLowerCase())) continue;
      const btns = safeQuery(modal, btnSel).filter(isVis);
      if (btns.some(isSkipButton)) continue;
      const labels = btns.map((b) => norm(b.textContent));
      const hasCancel = labels.some((l) => cancelRe.test(l));
      const titleEl = modal.querySelector('.layui-layer-title,.el-message-box__title,.el-dialog__title,.ant-modal-title,[role="heading"],h1,h2,h3,h4');
      const titleText = norm(titleEl?.textContent || modal.getAttribute('aria-label') || '');
      let chosen: DomGuardElementLike | null = null;
      if (btns.length === 1 && ackRe.test(labels[0] ?? '')) {
        chosen = btns[0] ?? null;
      } else if (!hasCancel && btns.length >= 1 && (noticeTitleRe.test(titleText) || labels.every((l) => ackRe.test(l)))) {
        chosen = btns.find((b) => /^(知道了|我知道了|确定|确认|好的|ok|got\s*it)$/i.test(norm(b.textContent))) ?? btns[0] ?? null;
      } else if (btns.length === 0 && noticeTitleRe.test(titleText)) {
        chosen = safeQuery(modal, closeBtnSel).find(isVis) ?? null;
      }
      if (!chosen) continue;
      const chosenLabel = norm(chosen.textContent);
      if (chosenLabel && forbiddenRe.test(chosenLabel)) continue;
      if (isSkipButton(chosen)) continue;
      chosen.click();
      dismissed.add(modal);
      const record: PageGuardApplied = {
        kind: 'page_guard_notice',
        guard_id: 'builtin-notice',
        label: titleText || '通用安全公告',
        action: chosenLabel || 'close',
        phase,
        url: currentUrl,
      };
      if (titleText) record.matched_text = titleText;
      applied.push(record);
    }
  }

  return applied;
};

export const DETECT_RELOGIN_GUARD_FN = (arg: {
  rules: readonly PageGuardRule[];
  url: string;
}): PageGuardApplied | null => {
  const g = globalThis as unknown as DomGuardGlobalScope;
  const norm = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
  const safeQuery = (selector: string): DomGuardElementLike[] => {
    if (!selector) return [];
    try {
      return Array.from(g.document.querySelectorAll(selector));
    } catch {
      return [];
    }
  };
  const isVis = (el: DomGuardElementLike | null | undefined): el is DomGuardElementLike => {
    if (!el || el.nodeType !== 1 || !el.getClientRects().length) return false;
    const st = g.window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
  };
  const textMatch = (haystack: string, pattern: string): boolean => {
    const trimmed = norm(pattern);
    if (!trimmed) return true;
    const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
    if (!terms.length) return true;
    const lower = norm(haystack).toLowerCase();
    return terms.some((term) => lower.includes(term.toLowerCase()));
  };
  const urlMatch = (url: string, pattern: string): boolean => {
    const trimmed = norm(pattern);
    if (!trimmed) return true;
    const terms = trimmed.split('|').map((part) => part.trim()).filter(Boolean);
    if (!terms.length) return true;
    const full = String(url || '').toLowerCase();
    let pathname = '';
    try {
      pathname = new URL(url).pathname.toLowerCase();
    } catch {
      pathname = '';
    }
    return terms.some((term) => {
      const lower = term.toLowerCase();
      return full.includes(lower) || (pathname !== '' && pathname.includes(lower));
    });
  };

  const modalSel = '.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.el-message-box,.el-dialog,.ant-modal,[role="dialog"],[aria-modal="true"],dialog[open],.modal.show';
  const currentUrl = norm(arg?.url || (g.location ? g.location.href : ''));
  const rules = Array.isArray(arg?.rules) ? arg.rules : [];

  for (const rule of rules) {
    if (!rule || rule.enabled === false || rule.kind !== 'relogin') continue;
    if (rule.url_pattern && !urlMatch(currentUrl, rule.url_pattern)) continue;

    if (rule.overlay_selector) {
      const overlays = safeQuery(rule.overlay_selector).filter(isVis);
      if (!overlays.length) continue;
      if (rule.text_match && !overlays.some((el) => textMatch(norm(el.textContent), rule.text_match))) continue;
      const hit: PageGuardApplied = {
        kind: 'page_guard_relogin',
        guard_id: rule.id,
        label: rule.name || rule.id,
        action: 'relogin_required',
        phase: 'session_check',
        url: currentUrl,
      };
      if (rule.text_match) hit.matched_text = rule.text_match;
      return hit;
    }

    if (rule.text_match) {
      const modals = safeQuery(modalSel).filter(isVis);
      const modalHit = modals.some((el) => textMatch(norm(el.textContent), rule.text_match));
      const bodyRaw = g.document.body?.innerText || g.document.body?.textContent || '';
      const bodyHit = !modalHit && textMatch(norm(bodyRaw).slice(0, 4000), rule.text_match);
      if (modalHit || bodyHit) {
        return {
          kind: 'page_guard_relogin',
          guard_id: rule.id,
          label: rule.name || rule.id,
          action: 'relogin_required',
          phase: 'session_check',
          url: currentUrl,
          matched_text: rule.text_match,
        };
      }
      continue;
    }

    if (rule.url_pattern) {
      return {
        kind: 'page_guard_relogin',
        guard_id: rule.id,
        label: rule.name || rule.id,
        action: 'relogin_required',
        phase: 'session_check',
        url: currentUrl,
        matched_text: rule.url_pattern,
      };
    }
  }

  return null;
};
