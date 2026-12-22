// Deterministic risk and priority scorer (P0 | P1 | P2).
// Scores scenarios based on domain risk (auth, payment, delete, write, boundary, required, state-transition, critical rule).

const AUTH_RE = /(?:auth|login|signin|sign_in|password|passwd|token|jwt|session|otp|captcha|permission|role|rbac|access|403|forbidden|登录|密码|权限|角色|验证码)/i;
const PAYMENT_RE = /(?:pay|payment|checkout|billing|invoice|price|amount|refund|order|balance|wallet|credit|charge|支付|结算|金额|退款|订单|余额)/i;
const DELETE_RE = /(?:delete|destroy|remove|purge|revoke|drop|archive|删除|销毁|作废|注销)/i;
const WRITE_RE = /(?:create|update|edit|save|submit|publish|upload|import|enable|disable|创建|新增|编辑|修改|保存|提交|发布|上传)/i;

import { textOrEmpty } from '../core/text.mts';
import type { DesignPriority, DesignScenario } from './boundary.mts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return textOrEmpty(value).replace(/\s+/g, ' ').trim();
}

function scenarioTextBlob(scenario: Record<string, unknown>, context: Record<string, unknown>): string {
  return [
    scenario.scenario_id,
    scenario.feature_id,
    scenario.partition_key,
    scenario.title,
    scenario.expected,
    context.domain,
    context.module,
  ].map(cleanText).filter(Boolean).join(' ');
}

function scoreDomainRisk(blob: string, reasons: string[]): number {
  let score = 0;
  if (AUTH_RE.test(blob)) {
    score += 50;
    reasons.push('domain:auth');
  }
  if (PAYMENT_RE.test(blob)) {
    score += 50;
    reasons.push('domain:payment');
  }
  if (DELETE_RE.test(blob)) {
    score += 50;
    reasons.push('domain:delete');
  }
  if (WRITE_RE.test(blob)) {
    score += 25;
    reasons.push('domain:write');
  }
  return score;
}

const METHOD_SCORES: Readonly<Record<string, number>> = {
  state_transition: 30,
  boundary: 25,
  decision_table: 25,
  equivalence: 15,
  pairwise: 10,
};

function scoreMethodRisk(scenario: Record<string, unknown>, reasons: string[]): number {
  const method = cleanText(scenario.method).toLowerCase();
  const partition = cleanText(scenario.partition_key).toLowerCase();
  let score = 0;

  if (isRecord(scenario.meta) && scenario.meta.critical_rule === true) {
    score += 50;
    reasons.push('rule:critical_rule');
  }

  const methodScore = Object.hasOwn(METHOD_SCORES, method) ? METHOD_SCORES[method] : undefined;
  if (methodScore !== undefined) {
    score += methodScore;
    reasons.push(`method:${method}`);
  }

  if (partition.includes('required')) {
    score += 25;
    reasons.push('constraint:required');
  }
  if (scenario.expect_outcome === 'reject' && (method === 'boundary' || method === 'state_transition' || partition.includes('required'))) {
    score += 10;
    reasons.push('outcome:guardrail_reject');
  }

  return score;
}

export interface PriorityScoreResult {
  priority: DesignPriority;
  score: number;
  reasons: string[];
}

export type PrioritizedScenario = DesignScenario & {
  priority: DesignPriority;
  risk_score: number;
  risk_reasons: string[];
};

function isDesignPriority(value: unknown): value is DesignPriority {
  return value === 'P0' || value === 'P1' || value === 'P2';
}

export function scoreScenarioPriority(scenario: unknown = {}, context: unknown = {}): PriorityScoreResult {
  if (!isRecord(scenario)) {
    return { priority: 'P2', score: 0, reasons: [] };
  }
  const reasons: string[] = [];
  const blob = scenarioTextBlob(scenario, isRecord(context) ? context : {});
  const score = scoreDomainRisk(blob, reasons) + scoreMethodRisk(scenario, reasons);

  if (isRecord(scenario.meta) && scenario.meta.critical_rule === true && isDesignPriority(scenario.priority)) {
    return { priority: scenario.priority, score, reasons };
  }

  let priority: DesignPriority = 'P2';
  if (score >= 50) priority = 'P0';
  else if (score >= 25) priority = 'P1';

  return { priority, score, reasons };
}

export function assignPriorities(scenarios: unknown = [], context: unknown = {}): PrioritizedScenario[] {
  if (!Array.isArray(scenarios)) return [];
  return scenarios.filter(isRecord).map((scenario) => {
    const scored = scoreScenarioPriority(scenario, context);
    return {
      ...scenario,
      priority: scored.priority,
      risk_score: scored.score,
      risk_reasons: scored.reasons,
    } as PrioritizedScenario;
  });
}
