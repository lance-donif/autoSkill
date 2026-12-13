// Deterministic risk and priority scorer (P0 | P1 | P2).
// Scores scenarios based on domain risk (auth, payment, delete, write, boundary, required, state-transition, critical rule).

const AUTH_RE = /(?:auth|login|signin|sign_in|password|passwd|token|jwt|session|otp|captcha|permission|role|rbac|access|403|forbidden|登录|密码|权限|角色|验证码)/i;
const PAYMENT_RE = /(?:pay|payment|checkout|billing|invoice|price|amount|refund|order|balance|wallet|credit|charge|支付|结算|金额|退款|订单|余额)/i;
const DELETE_RE = /(?:delete|destroy|remove|purge|revoke|drop|archive|删除|销毁|作废|注销)/i;
const WRITE_RE = /(?:create|update|edit|save|submit|publish|upload|import|enable|disable|创建|新增|编辑|修改|保存|提交|发布|上传)/i;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function scenarioTextBlob(scenario, context) {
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

function scoreDomainRisk(blob, reasons) {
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

function scoreMethodRisk(scenario, reasons) {
  const method = cleanText(scenario.method).toLowerCase();
  const partition = cleanText(scenario.partition_key).toLowerCase();
  let score = 0;

  if (scenario.meta?.critical_rule === true) {
    score += 50;
    reasons.push('rule:critical_rule');
  }

  const methodScores = {
    state_transition: 30,
    boundary: 25,
    decision_table: 25,
    equivalence: 15,
    pairwise: 10,
  };
  if (Object.hasOwn(methodScores, method)) {
    score += methodScores[method];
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

export function scoreScenarioPriority(scenario = {}, context = {}) {
  if (!isRecord(scenario)) {
    return { priority: 'P2', score: 0, reasons: [] };
  }
  const reasons = [];
  const blob = scenarioTextBlob(scenario, isRecord(context) ? context : {});
  const score = scoreDomainRisk(blob, reasons) + scoreMethodRisk(scenario, reasons);

  if (scenario.meta?.critical_rule === true && ['P0', 'P1', 'P2'].includes(scenario.priority)) {
    return { priority: scenario.priority, score, reasons };
  }

  let priority = 'P2';
  if (score >= 50) priority = 'P0';
  else if (score >= 25) priority = 'P1';

  return { priority, score, reasons };
}

export function assignPriorities(scenarios = [], context = {}) {
  if (!Array.isArray(scenarios)) return [];
  return scenarios.filter(isRecord).map((scenario) => {
    const scored = scoreScenarioPriority(scenario, context);
    return {
      ...scenario,
      priority: scored.priority,
      risk_score: scored.score,
      risk_reasons: scored.reasons,
    };
  });
}
