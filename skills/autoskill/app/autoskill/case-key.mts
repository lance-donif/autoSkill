// Deterministic business case_key computation, runtime batch suffix guards, and positive-login detection.
import { textOrEmpty } from './core/text.mts';
import { init, rows } from './database.mts';
import { isRecord } from './files.mts';
import { canonicalizeToken, normalizeRoutePattern } from './inventory/deduplicate.mts';
import { isAuthRoutePattern } from './inventory/state-tree.mts';
import { workspace } from './paths.mts';
import type { CaseAuth, CaseRecord, JsonRecord } from './case-submission-types.mts';

export const POSITIVE_UI_LOGIN_KEY = 'auth:ui_login:positive';
export const POSITIVE_API_LOGIN_KEY = 'auth:api_login:positive';

const BATCH_WORD = '(?:冒烟|回归|巡检|验收|压测|全量|每日|定时|夜跑|smoke|regression|sanity|batch|run|round|pass|iter|第\\s*\\d+\\s*[轮批次])';
const DATE_STAMP = '(?:20\\d{2}[-/.]?\\d{1,2}[-/.]?\\d{1,2}(?:[T\\s_-]?\\d{2}:?\\d{2})?|\\d{6,8})';

const PAREN_RUNTIME_SUFFIX_RE = new RegExp(
  `(?:\\s*[\\(（\\[【]\\s*(?:${BATCH_WORD}\\s*[-_:/\\s]*(?:${DATE_STAMP}|v?\\d+)?|${DATE_STAMP})\\s*[\\)）\\]】])+$`,
  'i',
);
const BARE_RUNTIME_SUFFIX_RE = new RegExp(
  `(?:\\s*[-_\\s]+(?:${BATCH_WORD}\\s*[-_:/\\s]*${DATE_STAMP}|20\\d{6}))+$`,
  'i',
);

const NEGATIVE_TOKEN_RE = /(?:negative|invalid|empty|blank|missing|error|fail(?:ed|ure)?|reject(?:ed)?|forbid(?:den)?|denied|unauth|403|401|400|below_min|above_max|overflow|oversize|reversed|illegal|wrong|mismatch)/i;
const NEGATIVE_TEXT_RE = /(?:为空|留空|缺失|必填校验|格式错误|格式非法|非法|无效|错误密码|密码错误|账号错误|不存在|超长|超限|越权|无权限|禁止|拒绝|拦截|失败提示|校验失败|报错|异常拦截|未通过|禁止提交|取消删除|invalid|empty|blank|missing|wrong\s*password|unauthorized|forbidden|reject(?:ed)?|fail(?:ed|ure)?)/i;
const NON_LOGIN_AUTH_INTENT_RE = /(?:退出|登出|注销|logout|sign[\s_-]*out|修改密码|重置密码|找回密码|忘记密码|注册|新建用户|创建账号|新增管理员|分配权限|角色配置|change[\s_-]*pass|reset[\s_-]*pass|forgot[\s_-]*pass|register|sign[\s_-]*up|create[\s_-]*user)/i;
const LOGIN_TITLE_RE = /(?:登录|登陆|login|sign[\s_-]*in)/i;
const PASSWORD_LOCATOR_RE = /(?:pass(?:word)?|pwd|密码|口令)/i;
const MODAL_DISMISS_HINT_RE = /(?:关闭|取消|知道了|我知道了|跳过|不再提示|稍后|确定|确认|close|dismiss|cancel|skip|modal|dialog|notice|popup|弹窗|提示)/i;

const OP_VERBS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/(?:上架|shelve|put[\s_-]*on[\s_-]*shelf)/i, 'shelve'],
  [/(?:下架|unshelve|take[\s_-]*off[\s_-]*shelf)/i, 'unshelve'],
  [/(?:删除|移除|销毁|作废|delete|remove|destroy)/i, 'delete'],
  [/(?:新增|新建|创建|添加|录入|create|add|new)/i, 'create'],
  [/(?:编辑|修改|更新|保存|配置|update|edit|modify|save|config)/i, 'update'],
  [/(?:导出|下载|export|download)/i, 'export'],
  [/(?:上传|导入|upload|import)/i, 'upload'],
  [/(?:搜索|查询|检索|筛选|过滤|search|query|filter)/i, 'search'],
  [/(?:启用|激活|enable|activate)/i, 'enable'],
  [/(?:停用|禁用|disable|deactivate)/i, 'disable'],
  [/(?:发布|publish)/i, 'publish'],
]);

function getRec(value: unknown): JsonRecord {
  return isRecord(value) ? (value as JsonRecord) : {};
}

export function extractRuntimeBatchTitleSuffix(title: unknown): string {
  const clean = textOrEmpty(title).trim();
  if (!clean) return '';
  const paren = PAREN_RUNTIME_SUFFIX_RE.exec(clean);
  if (paren) return paren[0].trim();
  const bare = BARE_RUNTIME_SUFFIX_RE.exec(clean);
  if (bare) return bare[0].trim();
  return '';
}

export function hasRuntimeBatchTitleSuffix(title: unknown): boolean {
  return extractRuntimeBatchTitleSuffix(title).length > 0;
}

export function stripRuntimeBatchTitleSuffix(title: unknown): string {
  let clean = textOrEmpty(title).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = clean
      .replace(PAREN_RUNTIME_SUFFIX_RE, '')
      .replace(BARE_RUNTIME_SUFFIX_RE, '')
      .trim();
    if (next === clean) break;
    clean = next;
  }
  return clean || textOrEmpty(title).trim();
}

export function detectCasePolarity(payload: JsonRecord, caseObj?: CaseRecord | null): 'positive' | 'negative' {
  const ext = getRec(caseObj?.extensions);
  const payloadExt = getRec(payload.extensions);
  const explicit = textOrEmpty(payload.polarity ?? payloadExt.polarity ?? ext.polarity).trim().toLowerCase();
  if (explicit === 'negative') return 'negative';
  if (explicit === 'positive') return 'positive';
  if (payload.as_login) return 'positive';

  const kind = textOrEmpty(payload.kind ?? caseObj?.kind ?? 'ui').trim().toLowerCase();
  if (kind === 'api') {
    const assertions = getRec(payload.assertions ?? caseObj?.assertions);
    const status = Number(assertions.status);
    if (Number.isFinite(status) && status >= 400) return 'negative';
  }

  const slotHints = [
    payload.partition_key,
    payload.slot_kind,
    payload.scenario_type,
    ext.partition_key,
    ext.slot_kind,
    ...(Array.isArray(payload.boundary_ids) ? payload.boundary_ids : []),
    ...(Array.isArray(payload.equivalence_ids) ? payload.equivalence_ids : []),
    ...(Array.isArray(ext.boundary_ids) ? ext.boundary_ids : []),
    ...(Array.isArray(ext.equivalence_ids) ? ext.equivalence_ids : []),
  ]
    .map((v) => textOrEmpty(v).trim())
    .filter(Boolean)
    .join(' ');
  if (slotHints && NEGATIVE_TOKEN_RE.test(slotHints)) return 'negative';

  const title = stripRuntimeBatchTitleSuffix(payload.title ?? caseObj?.title ?? '');
  const expectedText = Array.isArray(payload.expected)
    ? payload.expected.map((v) => textOrEmpty(v)).join(' ')
    : textOrEmpty(payload.expected ?? caseObj?.expected ?? '');
  if (NEGATIVE_TEXT_RE.test(title) || NEGATIVE_TEXT_RE.test(expectedText)) return 'negative';
  if (kind === 'ui' && ext.as_login !== true) {
    const { assertions } = extractAutomationSteps(payload, caseObj);
    const hasNegativeAssertion = assertions.some((a) => {
      const aKind = textOrEmpty(a.assertion).trim().toLowerCase();
      if (!['contains', 'text', 'title', 'visible', 'appears'].includes(aKind)) return false;
      const aExpected = textOrEmpty(a.expected).trim();
      return Boolean(aExpected) && NEGATIVE_TEXT_RE.test(aExpected);
    });
    if (hasNegativeAssertion) return 'negative';
  }
  return 'positive';
}

function extractAutomationSteps(payload: JsonRecord, caseObj?: CaseRecord | null): {
  startUrl: string;
  actions: JsonRecord[];
  assertions: JsonRecord[];
} {
  const payloadAuto = getRec(payload.automation);
  const caseAuto = getRec(getRec(caseObj?.extensions).automation);
  const startUrl = textOrEmpty(payload.start_url ?? payloadAuto.start_url ?? caseAuto.start_url).trim();
  const rawActions = Array.isArray(payload.actions)
    ? payload.actions
    : (Array.isArray(payloadAuto.actions)
      ? payloadAuto.actions
      : (Array.isArray(caseAuto.actions) ? caseAuto.actions : []));
  const rawAssertions = Array.isArray(payload.assertions)
    ? payload.assertions
    : (Array.isArray(payloadAuto.assertions)
      ? payloadAuto.assertions
      : (Array.isArray(caseAuto.assertions) ? caseAuto.assertions : []));
  return {
    startUrl,
    actions: rawActions.filter(isRecord) as JsonRecord[],
    assertions: rawAssertions.filter(isRecord) as JsonRecord[],
  };
}

function stepTextBlob(step: JsonRecord): string {
  const parts: string[] = [
    textOrEmpty(step.target),
    textOrEmpty(step.name),
    textOrEmpty(step.display_name),
    textOrEmpty(step.selector),
    textOrEmpty(step.url),
  ];
  if (Array.isArray(step.locators)) {
    for (const loc of step.locators) {
      if (isRecord(loc)) {
        parts.push(textOrEmpty(loc.value), textOrEmpty(loc.name), textOrEmpty(loc.role));
      } else {
        parts.push(textOrEmpty(loc));
      }
    }
  }
  return parts.filter(Boolean).join(' ');
}

function hasCredentialInputStep(actions: readonly JsonRecord[]): boolean {
  return actions.some((step) => {
    const act = textOrEmpty(step.action).trim().toLowerCase();
    if (act === 'captcha') return true;
    if (act !== 'fill' && act !== 'type') return false;
    return PASSWORD_LOCATOR_RE.test(stepTextBlob(step));
  });
}

const LOGIN_PAGE_ONLY_RE = /(?:登录页|登陆页|登录表单|login[\s_-]*page|login[\s_-]*form)/i;
const POST_LOGIN_INDICATOR_RE = /(?:退出|登出|注销|logout|sign[\s_-]*out|登录成功|登陆成功|login[\s_-]*success|欢迎|welcome|工作台|控制台|仪表盘|首页|dashboard|workbench|overview|个人中心|我的|profile)/i;
const LOGIN_FORM_LABEL_RE = /(?:用户名|账号|邮箱|手机号|密码|口令|验证码|记住我|自动登录|忘记密码|登录页|登录表单|登录按钮|登录|登陆|username|account|email|phone|password|pwd|captcha|remember[\s_-]*me|forgot[\s_-]*password|login|sign[\s_-]*in|submit)/i;

function assertsLeavingLoginOrSuccess(assertions: readonly JsonRecord[]): boolean {
  if (!assertions.length) return false;
  return assertions.some((a) => {
    const kind = textOrEmpty(a.assertion).trim().toLowerCase();
    const expected = textOrEmpty(a.expected).trim();
    if (kind === 'url_contains' || kind === 'url') {
      return Boolean(expected) && !isAuthRoutePattern(expected);
    }
    if (kind === 'visible' || kind === 'contains' || kind === 'text' || kind === 'appears' || kind === 'title') {
      const targetBlob = stepTextBlob(a).trim();
      const evidence = (kind === 'contains' || kind === 'text' || kind === 'title')
        ? expected
        : (expected || targetBlob);
      if (!evidence) return false;
      if (NEGATIVE_TEXT_RE.test(expected) || NEGATIVE_TEXT_RE.test(targetBlob)) return false;
      if (LOGIN_PAGE_ONLY_RE.test(evidence)) return false;
      if (POST_LOGIN_INDICATOR_RE.test(evidence)) return true;
      if (LOGIN_FORM_LABEL_RE.test(evidence)) return false;
      return true;
    }
    return false;
  });
}

function looksLoginScopedActions(actions: readonly JsonRecord[]): boolean {
  let fillCount = 0;
  let nonLoginGoto = false;
  for (const step of actions) {
    const act = textOrEmpty(step.action).trim().toLowerCase();
    if (act === 'fill' || act === 'type') {
      fillCount += 1;
      if (fillCount > 4) return false;
    } else if (act === 'goto') {
      const targetUrl = textOrEmpty(step.url);
      if (targetUrl && !isAuthRoutePattern(targetUrl)) nonLoginGoto = true;
    } else if (act === 'upload' || act === 'drag') {
      return false;
    }
  }
  if (nonLoginGoto) return false;
  // Allow login form clicks + optional post-login modal dismiss clicks, not large multi-page CRUD chains.
  const clickCount = actions.filter((s) => textOrEmpty(s.action).trim().toLowerCase() === 'click').length;
  return clickCount <= 4;
}

function hasMultiplePasswordInputs(actions: readonly JsonRecord[]): boolean {
  const passwordTargets = new Set<string>();
  for (const step of actions) {
    const act = textOrEmpty(step.action).trim().toLowerCase();
    if (act !== 'fill' && act !== 'type') continue;
    const blob = stepTextBlob(step);
    if (PASSWORD_LOCATOR_RE.test(blob)) passwordTargets.add(blob);
  }
  return passwordTargets.size >= 2;
}

function hasEmptyCredentialFill(actions: readonly JsonRecord[]): boolean {
  const userRe = /(?:user(?:name)?|account|login|email|phone|mobile|账号|用户名|手机|邮箱|工号)/i;
  for (const step of actions) {
    const act = textOrEmpty(step.action).trim().toLowerCase();
    if (act !== 'fill' && act !== 'type') continue;
    const blob = stepTextBlob(step);
    if (!PASSWORD_LOCATOR_RE.test(blob) && !userRe.test(blob)) continue;
    const rawVal = step.value === null || step.value === undefined ? '' : String(step.value);
    if (rawVal === '') return true;
  }
  return false;
}

export function isPositiveLoginFlow(payload: JsonRecord, caseObj?: CaseRecord | null): boolean {
  const kind = textOrEmpty(payload.kind ?? caseObj?.kind ?? 'ui').trim().toLowerCase();
  const ext = getRec(caseObj?.extensions);
  if (Boolean(payload.as_login) || ext.as_login === true) return true;
  if (kind !== 'ui') return false;
  if (detectCasePolarity(payload, caseObj) === 'negative') return false;
  const title = stripRuntimeBatchTitleSuffix(payload.title ?? caseObj?.title ?? '');
  if (NON_LOGIN_AUTH_INTENT_RE.test(title)) return false;

  const { startUrl, actions, assertions } = extractAutomationSteps(payload, caseObj);
  if (hasMultiplePasswordInputs(actions) || hasEmptyCredentialFill(actions)) return false;
  const authStart = isAuthRoutePattern(startUrl);
  const fillsPassword = hasCredentialInputStep(actions);
  if (!authStart && !fillsPassword) return false;

  const hasSubmitOrFill = fillsPassword || actions.some((s) => {
    const act = textOrEmpty(s.action).trim().toLowerCase();
    return act === 'fill' || act === 'type' || act === 'click' || act === 'press' || act === 'captcha';
  });
  if (!hasSubmitOrFill) return false;

  const hasLoginTitle = LOGIN_TITLE_RE.test(title);
  const leavesLogin = assertsLeavingLoginOrSuccess(assertions);
  if (hasLoginTitle && (fillsPassword || leavesLogin) && looksLoginScopedActions(actions)) return true;
  if (authStart && fillsPassword && leavesLogin && looksLoginScopedActions(actions)) return true;
  // Also catch explicit modal-dismiss-after-login variants even if title emphasizes modal.
  const touchesModal = actions.some((s) => MODAL_DISMISS_HINT_RE.test(stepTextBlob(s)));
  if (authStart && fillsPassword && touchesModal && looksLoginScopedActions(actions)) return true;
  return false;
}

export function inferOpKind(payload: JsonRecord, caseObj?: CaseRecord | null): string {
  const kind = textOrEmpty(payload.kind ?? caseObj?.kind ?? 'ui').trim().toLowerCase();
  if (isPositiveLoginFlow(payload, caseObj)) {
    return kind === 'api' ? 'api_login' : 'ui_login';
  }
  if (kind === 'api') {
    const method = textOrEmpty(payload.method ?? caseObj?.method ?? 'GET').trim().toLowerCase();
    return method || 'get';
  }
  const explicit = textOrEmpty(payload.op_kind ?? getRec(payload.extensions).op_kind).trim().toLowerCase();
  if (explicit) return explicit;
  const title = stripRuntimeBatchTitleSuffix(payload.title ?? caseObj?.title ?? '');
  for (const [pattern, op] of OP_VERBS) {
    if (pattern.test(title)) return op;
  }
  const crud = getRec(getRec(caseObj?.extensions).crud);
  const crudOp = textOrEmpty(crud.operation ?? crud.kind ?? crud.primary_op).trim().toLowerCase();
  if (crudOp) return crudOp;
  return 'action';
}

export function resolveAnchorNodeId(
  projectId: string,
  payload: JsonRecord,
  caseObj: CaseRecord | null,
  root: string = workspace(),
): string {
  const ext = getRec(caseObj?.extensions);
  const payloadExt = getRec(payload.extensions);
  const explicit = textOrEmpty(
    payload.anchor_node_id ?? payloadExt.anchor_node_id ?? ext.anchor_node_id,
  ).trim();
  if (explicit) return explicit;

  const { startUrl } = extractAutomationSteps(payload, caseObj);
  if (!startUrl || !projectId) return '';
  const routePattern = normalizeRoutePattern(startUrl);
  if (!routePattern) return '';
  try {
    init(root);
    const candidates = rows(
      `SELECT page_id, node_kind, title, metadata FROM inventory_pages
       WHERE project_id = ? AND route_pattern = ?
       ORDER BY CASE node_kind WHEN 'tab' THEN 1 WHEN 'page' THEN 2 WHEN 'entry' THEN 3 ELSE 4 END, first_seen_at ASC`,
      [projectId, routePattern],
      root,
    );
    if (!candidates.length) return '';
    const requestedTab = textOrEmpty(payload.active_tab ?? payloadExt.active_tab ?? ext.active_tab).trim().toLowerCase();
    if (requestedTab) {
      const tabMatch = candidates.find((row) => {
        const title = textOrEmpty(row.title).toLowerCase();
        const meta = textOrEmpty(row.metadata).toLowerCase();
        return textOrEmpty(row.node_kind) === 'tab' && (title.includes(requestedTab) || meta.includes(requestedTab));
      });
      if (tabMatch) return textOrEmpty(tabMatch.page_id).trim();
    }
    const nonDialog = candidates.find((row) => {
      const nk = textOrEmpty(row.node_kind);
      return nk === 'page' || nk === 'entry' || nk === 'auth';
    });
    return textOrEmpty((nonDialog ?? candidates[0])?.page_id).trim();
  } catch {
    return '';
  }
}

function canonicalSlug(raw: unknown, fallback = 'default'): string {
  const text = textOrEmpty(raw).trim();
  if (!text) return fallback;
  return canonicalizeToken(text, fallback).toLowerCase();
}

export function computeCaseKey(
  payload: JsonRecord,
  caseObj: CaseRecord | null = null,
  { anchorNodeId = '', routePattern = '' }: { anchorNodeId?: string; routePattern?: string } = {},
): string {
  const ext = getRec(caseObj?.extensions);
  const payloadExt = getRec(payload.extensions);
  const explicitKey = textOrEmpty(payload.case_key ?? payloadExt.case_key ?? ext.case_key).trim();
  if (explicitKey) return explicitKey;

  const kind = textOrEmpty(payload.kind ?? caseObj?.kind ?? 'ui').trim().toLowerCase() || 'ui';
  if (isPositiveLoginFlow(payload, caseObj)) {
    return kind === 'api' ? POSITIVE_API_LOGIN_KEY : POSITIVE_UI_LOGIN_KEY;
  }

  const polarity = detectCasePolarity(payload, caseObj);
  const cleanTitle = stripRuntimeBatchTitleSuffix(payload.title ?? caseObj?.title ?? '');
  const { startUrl } = extractAutomationSteps(payload, caseObj);
  const apiPath = textOrEmpty(payload.path ?? payload.url ?? caseObj?.path ?? '').trim();
  const effectiveRoute = routePattern || normalizeRoutePattern(kind === 'api' ? (apiPath || '/') : (startUrl || '/'));

  if (kind === 'ui' && polarity === 'negative' && (isAuthRoutePattern(effectiveRoute) || LOGIN_TITLE_RE.test(cleanTitle))) {
    const part = textOrEmpty(payload.partition_key ?? payload.slot_kind ?? ext.partition_key ?? ext.slot_kind).trim()
      || canonicalSlug(cleanTitle, 'negative');
    return `auth:ui_login:negative:${part}`;
  }

  const binding = getRec(payload.design_binding ?? ext.design_binding);
  const anchor = anchorNodeId.trim() || effectiveRoute || '/';
  const opKind = inferOpKind(payload, caseObj);
  const featureId = textOrEmpty(payload.feature_id ?? binding.feature_id).trim();
  const partitionKey = textOrEmpty(
    payload.partition_key
      ?? payload.slot_kind
      ?? ext.partition_key
      ?? ext.slot_kind
      ?? payload.scenario_id
      ?? binding.scenario_id,
  ).trim();

  if (featureId && partitionKey && !/^S-TC-(?:UI|API)-\d+$/i.test(partitionKey)) {
    return `${kind}:${anchor}|${featureId}|${opKind}|${polarity}|${partitionKey}`;
  }

  const titleSlug = canonicalSlug(cleanTitle, 'untitled');
  return `${kind}:${anchor}|${opKind}|${polarity}|${titleSlug}`;
}

export function findExistingCaseByKey(
  caseKey: string,
  activeCases: readonly CaseRecord[],
  stagedCases: readonly CaseRecord[],
  auth: CaseAuth | null = null,
): { caseRecord: CaseRecord; isPublished: boolean } | null {
  if (!caseKey) return null;

  const findIn = (list: readonly CaseRecord[]): CaseRecord | null => {
    for (const item of list) {
      const storedKey = textOrEmpty(getRec(item.extensions).case_key ?? item.case_key).trim();
      if (storedKey && storedKey === caseKey) return item;
    }
    if (caseKey === POSITIVE_UI_LOGIN_KEY && auth?.ui_case) {
      const hit = list.find((item) => item.id === auth.ui_case);
      if (hit) return hit;
    }
    if (caseKey === POSITIVE_API_LOGIN_KEY && auth?.api_case) {
      const hit = list.find((item) => item.id === auth.api_case);
      if (hit) return hit;
    }
    for (const item of list) {
      const inferred = computeCaseKey({}, item);
      if (inferred === caseKey) return item;
    }
    return null;
  };

  const published = findIn(activeCases);
  if (published) return { caseRecord: published, isPublished: true };
  const staged = findIn(stagedCases);
  if (staged) return { caseRecord: staged, isPublished: false };
  return null;
}
