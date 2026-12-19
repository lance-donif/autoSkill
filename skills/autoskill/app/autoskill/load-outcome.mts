interface AssertionLike {
  passed?: boolean;
}

interface AttemptLike {
  business_status?: unknown;
  performance_status?: unknown;
}

export function fallbackCaseOutcome(
  row: Record<string, unknown>,
  detail: Record<string, unknown>,
  { evidenceValid = true }: { evidenceValid?: boolean } = {},
): 'pass' | 'fail' | 'not_run' {
  const status = String(row.status || '').toLowerCase();
  const assertions = [
    ...(Array.isArray(detail.assertions) ? (detail.assertions as AssertionLike[]) : []),
    ...(Array.isArray(detail.performance_assertions) ? (detail.performance_assertions as AssertionLike[]) : []),
  ];
  const attempts = Array.isArray(detail.attempts) ? (detail.attempts as AttemptLike[]) : [];
  if (
    assertions.some((item) => item?.passed === false)
    || attempts.some((item) => item?.business_status === 'Fail' || item?.performance_status === 'Fail')
    || ['business_status', 'performance_status', 'quality_status'].some((k) => detail[k] === 'Fail')
  ) {
    return 'fail';
  }
  if (['notrun', 'not_run', 'queued', 'pending'].includes(status)) return 'not_run';
  if (['blocked', 'cancelled', 'canceled', 'skipped'].includes(status)) {
    return detail.target_started ? 'fail' : 'not_run';
  }
  if (status !== 'pass' || !evidenceValid || (detail.business_status !== 'Pass' && detail.execution_only_pass !== true)) {
    return 'fail';
  }
  return 'pass';
}
