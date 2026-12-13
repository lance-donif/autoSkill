// Shared 8-dimension coverage metric definitions and authentic zero-denominator formatters.
import { fmtPercent } from './core.js';

export const EIGHT_METRICS = [
  { key: 'feature_design_coverage', aliases: ['feature_design_coverage'], label: '功能设计' },
  { key: 'scenario_design_coverage', aliases: ['scenario_design_coverage'], label: '场景设计' },
  { key: 'equivalence_coverage', aliases: ['equivalence_coverage'], label: '等价类' },
  { key: 'boundary_coverage', aliases: ['boundary_coverage'], label: '边界值' },
  { key: 'execution_coverage', aliases: ['execution_coverage'], label: '执行' },
  { key: 'assertion_coverage', aliases: ['assertion_coverage'], label: '断言' },
  { key: 'automated_replay_coverage', aliases: ['automated_replay_coverage', 'replay_coverage', 'automation_coverage'], label: '自动化回放' },
  { key: 'requirement_coverage', aliases: ['requirement_coverage'], label: '需求' },
];

const UNKNOWN_METRIC = Object.freeze({ rate: null, numerator: 0, denominator: 0, unknown: true });

function parseStructuredMetricObject(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const denom = typeof detail.denominator === 'number' ? detail.denominator : 0;
  const num = typeof detail.numerator === 'number' ? detail.numerator : 0;
  if (detail.unknown || denom <= 0 || typeof detail.rate !== 'number') {
    return UNKNOWN_METRIC;
  }
  return { rate: detail.rate, numerator: num, denominator: denom, unknown: false };
}

function parseRawMetricNumber(raw) {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  const ratio = raw > 1 ? raw / 100 : raw;
  return { rate: ratio, numerator: null, denominator: null, unknown: false };
}

export function readMetricDetail(coverage, aliases) {
  const detailsBag = coverage?.metric_details || coverage?.summary?.metric_details || {};
  const metricsBag = coverage?.metrics || coverage?.summary?.metrics || {};
  for (const name of aliases) {
    const parsed = parseStructuredMetricObject(detailsBag[name]) || parseRawMetricNumber(metricsBag[name]);
    if (parsed) return parsed;
  }
  return UNKNOWN_METRIC;
}

export function formatMetricDisplay(metric) {
  if (!metric || metric.unknown || metric.rate === null) return '未知';
  return fmtPercent(metric.rate);
}
