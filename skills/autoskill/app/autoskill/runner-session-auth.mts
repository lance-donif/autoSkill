// Pure auth, credential override, cookie conversion, and login-probe helpers for Session.

import { textOrEmpty } from './core/text.mts';
import { isPositiveLoginFlow } from './case-key.mts';
import type { CaseRecord } from './case-submission-types.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import { emptyAccountSummary, safeSerializeBody } from './runner-lifecycle.mts';
import type {
  JsonRecord,
  RunnerAccountCredentials,
  RunnerAccountSummary,
  RunnerActionStep,
  RunnerApiClient,
  RunnerAuthScope,
  RunnerAutomation,
  RunnerCase,
  RunnerConfig,
  RunnerCookieSeed,
  RunnerEnvironment,
  RunnerOutcome,
} from './runner-types.mts';

export interface AuthResolutionContext {
  account: RunnerAccountSummary | null;
  accountCredentials: Record<string, RunnerAccountCredentials>;
  overrideAccounts: Record<string, RunnerAccountSummary>;
  environment: RunnerEnvironment | null;
  config: RunnerConfig;
  explicitInputs: JsonRecord;
  sessionScope: RunnerAuthScope;
}

export function accountRuntimeVars(
  accountCredentials: Record<string, RunnerAccountCredentials>,
  accountId: string,
): JsonRecord {
  const creds = accountCredentials[accountId] || {};
  const extra: JsonRecord = {};
  for (const [k, v] of Object.entries(creds.variables || {})) {
    if (v !== null && v !== undefined && v !== '') extra[k] = structuredClone(v);
  }
  if (creds.username && !Object.hasOwn(extra, 'username')) extra.username = creds.username;
  if (creds.password && !Object.hasOwn(extra, 'password')) extra.password = creds.password;
  const u = extra.username ?? extra.ACCOUNT_USERNAME ?? '';
  const p = extra.password ?? extra.ACCOUNT_PASSWORD ?? '';
  if (u !== '') {
    if (!Object.hasOwn(extra, 'username')) extra.username = u;
    if (!Object.hasOwn(extra, 'ACCOUNT_USERNAME')) extra.ACCOUNT_USERNAME = u;
  }
  if (p !== '') {
    if (!Object.hasOwn(extra, 'password')) extra.password = p;
    if (!Object.hasOwn(extra, 'ACCOUNT_PASSWORD')) extra.ACCOUNT_PASSWORD = p;
  }
  return extra;
}

export function resolveLoginCredentialOverride(
  ctx: AuthResolutionContext,
  scope: RunnerAuthScope | null = null,
): { username: string; password: string } {
  const scopedAccId = Array.isArray(scope) && scope[2] ? String(scope[2]) : String(ctx.account?.account_id || '');
  const accCreds = scopedAccId ? (ctx.accountCredentials[scopedAccId] || {}) : {};
  const accVars = accCreds.variables || {};
  const envVars = ctx.config._environment?.variables || ctx.environment?.variables || {};
  const exp = ctx.explicitInputs || {};
  const pickFirst = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (v !== undefined && v !== null && String(v) !== '') return String(v);
    }
    return '';
  };
  const username = pickFirst(
    exp.username, exp.ACCOUNT_USERNAME,
    accCreds.username, accVars.username, accVars.ACCOUNT_USERNAME,
    envVars.username, envVars.ACCOUNT_USERNAME,
  );
  const password = pickFirst(
    exp.password, exp.ACCOUNT_PASSWORD,
    accCreds.password, accVars.password, accVars.ACCOUNT_PASSWORD,
    envVars.password, envVars.ACCOUNT_PASSWORD,
  );
  return { username, password };
}

export function withLoginCredentialOverrides(
  ctx: AuthResolutionContext,
  caseObj: RunnerCase,
  scope: RunnerAuthScope | null = null,
  { allowPositionalFallback = true }: { allowPositionalFallback?: boolean } = {},
): RunnerCase {
  const { username, password } = resolveLoginCredentialOverride(ctx, scope);
  if (!username && !password) return caseObj;
  const actions = caseObj?.extensions?.automation?.actions;
  if (!Array.isArray(actions) || !actions.length) return caseObj;

  const { fills, user: userEntry, pass: passEntry } = ir.locate_login_credential_steps(actions, { allowPositionalFallback });
  if (!fills.length) return caseObj;

  const canOverrideStep = (step: RunnerActionStep | undefined): boolean => {
    const raw = textOrEmpty(step?.value);
    if (!allowPositionalFallback && raw === '') return false;
    if (/^(?:\{\{[A-Za-z_][A-Za-z0-9_:]*\}\}|\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\})$/.test(raw)) return false;
    return true;
  };

  const cloned = structuredClone(caseObj);
  const clonedActions = cloned.extensions?.automation?.actions;
  if (!clonedActions) return caseObj;
  if (username && userEntry && canOverrideStep(actions[userEntry.index])) {
    const targetSig = userEntry.locText;
    for (const entry of fills) {
      const target = clonedActions[entry.index];
      if (target && entry !== passEntry && entry.locText === targetSig && canOverrideStep(actions[entry.index])) {
        target.value = username;
      }
    }
  }
  if (password && passEntry && canOverrideStep(actions[passEntry.index])) {
    const targetSig = passEntry.locText;
    for (const entry of fills) {
      const target = clonedActions[entry.index];
      if (target && entry.locText === targetSig && canOverrideStep(actions[entry.index])) {
        target.value = password;
      }
    }
  }
  return cloned;
}

export function resolveEffectiveUiReplayCase(
  ctx: AuthResolutionContext,
  caseObj: RunnerCase,
  {
    signedIn = false,
    authMode = 'inherit',
    scope = null,
  }: {
    signedIn?: boolean;
    authMode?: string;
    scope?: RunnerAuthScope | null;
  } = {},
): RunnerCase {
  if (authMode === 'none' || signedIn) return caseObj;
  if (!isPositiveLoginFlow({}, caseObj as unknown as CaseRecord)) return caseObj;
  return withLoginCredentialOverrides(ctx, caseObj, scope, { allowPositionalFallback: false });
}

export function effectiveAuth(
  ctx: AuthResolutionContext,
  caseObj: RunnerCase,
): [string, RunnerAccountSummary, RunnerAuthScope | null, string] {
  const override = caseObj.extensions?.auth_override;
  const effective = override && typeof override === 'object' ? override : { mode: 'inherit' };
  const mode = String(effective.mode || 'inherit');
  if (mode === 'none') return ['none', emptyAccountSummary('none'), null, ''];
  if (mode === 'account') {
    const oid = String(effective.account_id || '').trim();
    if (ctx.account && ctx.account.account_id === oid) {
      return ['account', structuredClone(ctx.account), ctx.sessionScope, ''];
    }
    const summary = ctx.overrideAccounts[oid];
    if (!summary) {
      return ['account', { mode: 'account', account_id: oid, label: oid, username: '', platform_id: '' }, null, `用例指定的账号 ${oid} 不存在`];
    }
    const envId = String(ctx.environment?.id || '');
    const pid = String(summary.platform_id || ctx.environment?.platform_id || '');
    return ['account', structuredClone(summary), [pid, envId, oid], ''];
  }
  if (ctx.account) return ['account', structuredClone(ctx.account), ctx.sessionScope, ''];
  return ['inherit', emptyAccountSummary('inherit'), ctx.sessionScope, ''];
}

export function effectiveEntry(
  environment: RunnerEnvironment | null,
  caseObj: RunnerCase,
  authMode: string,
): JsonRecord | null {
  const caseEntry = caseObj.extensions?.entry;
  if (caseEntry && typeof caseEntry === 'object') return caseEntry;
  if (authMode === 'none') return null;
  const envEntry = environment?.entry;
  return envEntry && typeof envEntry === 'object' ? envEntry : null;
}

export function loginProbeUrl(
  config: RunnerConfig,
  caseOrAutomation: RunnerCase | RunnerAutomation | null | undefined,
  targetStartUrl = '',
): string {
  const asCase = caseOrAutomation as RunnerCase | null | undefined;
  const isCase = Boolean(asCase?.extensions?.automation);
  const automation: RunnerAutomation = isCase
    ? (asCase?.extensions?.automation ?? {})
    : ((caseOrAutomation as RunnerAutomation | null | undefined) ?? {});
  const landingPath = isCase ? asCase?.extensions?.login_landing_path : null;
  const urlAssertion = (automation.assertions ?? []).find(
    (step) => typeof step?.assertion === 'string'
      && ['url_contains', 'url_equals', 'url'].includes(step.assertion)
      && typeof step.expected === 'string'
      && step.expected.trim(),
  );
  let assertedUrl = '';
  const exp = String(urlAssertion?.expected || '').trim();
  if (exp) {
    if (exp.startsWith('/') && !exp.startsWith('//')) {
      assertedUrl = exp;
    } else if (/^https?:\/\//i.test(exp) && projects.siteOf(exp) === projects.siteOf(config.base_url)) {
      assertedUrl = exp;
    } else if (config.base_url) {
      const baseSite = projects.siteOf(config.base_url);
      const expLower = exp.toLowerCase();
      if (baseSite && (
        expLower === baseSite
        || expLower.startsWith(`${baseSite}/`)
        || expLower.startsWith(`${baseSite}?`)
        || expLower.startsWith(`${baseSite}#`)
      )) {
        const recActual = String(urlAssertion?.recording_result?.actual || '');
        const scheme = recActual.startsWith('https://') ? 'https://' : `${new URL(config.base_url).protocol}//`;
        const candidate = `${scheme}${exp}`;
        if (projects.siteOf(candidate) === baseSite) assertedUrl = candidate;
      }
    }
  }
  return (
    (typeof landingPath === 'string' && landingPath && landingPath !== automation.start_url ? landingPath : '')
    || (typeof automation.landed_url === 'string' && automation.landed_url && automation.landed_url !== automation.start_url ? automation.landed_url : '')
    || (assertedUrl && assertedUrl !== automation.start_url ? assertedUrl : '')
    || (typeof targetStartUrl === 'string' && targetStartUrl && targetStartUrl !== automation.start_url ? targetStartUrl : '')
    || automation.start_url
    || ''
  );
}

const SAME_SITE_MAP: Record<string, string> = { strict: 'Strict', lax: 'Lax', none: 'None' };

export function buildMixedUiCookies(client: RunnerApiClient): RunnerCookieSeed[] {
  return client.jar.serializeSync().cookies.map((c) => ({
    name: c.key,
    value: c.value,
    path: c.path || '/',
    domain: c.hostOnly ? c.domain : `.${c.domain ?? ''}`,
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    expires: c.expires && c.expires !== 'Infinity' ? Date.parse(c.expires) / 1000 : -1,
    sameSite: (c.sameSite && SAME_SITE_MAP[c.sameSite]) ?? 'Lax',
  }));
}

export function truncateOutcomeResponseBody(outcome: RunnerOutcome): RunnerOutcome {
  const rawBody = outcome?.response?.body;
  if (outcome?.response && rawBody != null) {
    const serialized = safeSerializeBody(rawBody);
    if (typeof serialized === 'string' && serialized.length > 4096) {
      const { body: _body, ...respMeta } = outcome.response;
      const { response: _response, ...outcomeRest } = outcome;
      return {
        ...structuredClone(outcomeRest),
        response: {
          ...structuredClone(respMeta),
          body: `${serialized.slice(0, 4096)}…[truncated:${serialized.length}]`,
          body_truncated: true,
        },
      };
    }
  }
  return structuredClone(outcome);
}

export function hasSoftApiSessionExpired(outcome: RunnerOutcome): boolean {
  const status = outcome.response?.status;
  const respUrl = String(outcome.response?.url || '');
  const headers = outcome.response?.headers;
  const respLoc = String(headers?.location || headers?.Location || '');
  const respBody = outcome.response?.body != null
    ? safeSerializeBody(outcome.response.body).slice(0, 8192)
    : '';
  return ((status === 301 || status === 302 || status === 303 || status === 307) && /login|signin|auth/i.test(respLoc))
    || (status === 200 && (/[/#](login|signin)(\?|$|#)/i.test(respUrl) || /"(session_expired|token_expired|not_logged_in|unauthorized)"/i.test(respBody)));
}
