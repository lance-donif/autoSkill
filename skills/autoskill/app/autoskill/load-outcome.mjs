export function fallbackCaseOutcome(row, detail, { evidenceValid = true } = {}) {
  const status = String(row.status || '').toLowerCase();
  const assertions = [
    ...(Array.isArray(detail.assertions) ? detail.assertions : []),
    ...(Array.isArray(detail.performance_assertions) ? detail.performance_assertions : []),
  ];
  const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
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
