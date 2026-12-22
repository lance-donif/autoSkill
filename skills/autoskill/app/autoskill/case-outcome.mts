// Pure leaf helper for evaluating a single case's outcome from row + detail payloads.
import { isRecord } from './files.mts';

type JsonRecord = Record<string, unknown>;

function objectRows(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter((row): row is JsonRecord => isRecord(row)) : [];
}

export function caseOutcome(
  row: JsonRecord | null | undefined,
  detail: JsonRecord | null | undefined,
  options: boolean | { evidenceValid?: boolean; evidence_valid?: boolean } = {},
): string {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? false);
  const status = String(row?.status || '').toLowerCase();
  const d = detail || {};
  const assertions = [...objectRows(d.assertions), ...objectRows(d.performance_assertions)];
  for (const turn of objectRows(d.turns)) {
    assertions.push(...objectRows(turn.performance_assertions));
  }
  const attempts = objectRows(d.attempts);
  if (
    assertions.some((item) => item.passed === false)
    || attempts.some((item) => item.business_status === 'Fail' || item.performance_status === 'Fail')
    || ['business_status', 'performance_status', 'quality_status'].some((k) => d[k] === 'Fail')
  ) {
    return 'fail';
  }
  if (['notrun', 'not_run', 'queued', 'pending'].includes(status)) return 'not_run';
  if (['blocked', 'cancelled', 'canceled', 'skipped'].includes(status)) {
    let started = d.target_started;
    if (started === null || started === undefined) {
      const steps = objectRows(d.steps);
      const setup = objectRows(d.setup_cases);
      started = Boolean(
        steps.length > setup.length
        || d.request
        || d.response
        || objectRows(d.turns).length > 0
        || objectRows(d.assertions).length > 0
        || (!setup.length && (d.duration_ms || row?.duration_ms)),
      );
    }
    return started ? 'fail' : 'not_run';
  }
  // A login case that reused a still-valid saved session passed its probe; it is not a failure.
  if (status === 'pass' && evidenceValid && d.reused === true) return 'pass';
  if (status !== 'pass' || !evidenceValid || (d.business_status !== 'Pass' && d.execution_only_pass !== true)) {
    return 'fail';
  }
  return 'pass';
}
