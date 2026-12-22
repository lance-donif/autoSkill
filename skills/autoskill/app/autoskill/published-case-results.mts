// Read the newest replay of each published definition and explicitly flag version/hash mismatches as stale evidence.
import { textOrEmpty } from './core/text.mts';
import { rows } from './database.mts';
import { contentHash } from './execution-inputs.mts';

interface CaseExtensionsLike {
  automation?: unknown;
  design_binding?: { candidate_hash?: unknown };
  design_version?: unknown;
}

interface PublishedCaseLike {
  id: string;
  kind?: unknown;
  schema_version?: unknown;
  method?: unknown;
  path?: unknown;
  bound_case_id?: unknown;
  expected_case_content_hash?: unknown;
  bound_case_content_hash?: unknown;
  candidate_hash?: unknown;
  case_content_hash?: unknown;
  content_hash?: unknown;
  design_version?: unknown;
  revision?: unknown;
  extensions?: CaseExtensionsLike;
  [key: string]: unknown;
}

interface ResultRowLike {
  case_id: string;
  design_version?: unknown;
  detail?: unknown;
  bound_case_id?: unknown;
  expected_case_content_hash?: unknown;
  bound_case_content_hash?: unknown;
  candidate_hash?: unknown;
  case_content_hash?: unknown;
  case_revision?: unknown;
  stale_evidence?: boolean;
  [key: string]: unknown;
}

function finiteVersion(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function cleanHash(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractRowDesignVersion(resultRow: ResultRowLike | null | undefined): number | null {
  const direct = finiteVersion(resultRow?.design_version);
  if (direct !== null) return direct;
  if (!resultRow?.detail) return null;
  try {
    const parsed = (typeof resultRow.detail === 'string' ? JSON.parse(resultRow.detail) : resultRow.detail) as Record<string, unknown> | null;
    return finiteVersion(parsed?.design_version);
  } catch {
    return null;
  }
}

function isConcretePublishedDefinition(caseObj: PublishedCaseLike | null | undefined): boolean {
  if (!caseObj || typeof caseObj !== 'object') return false;
  const kind = textOrEmpty(caseObj.kind).trim().toLowerCase();
  if (kind === 'scenario') return false;
  if (kind === 'ui' || kind === 'api' || kind === 'native') return true;
  return Boolean(
    caseObj.schema_version
    || caseObj.extensions?.automation
    || (caseObj.method && caseObj.path),
  );
}

function isCrossBoundPlanCase(caseObj: PublishedCaseLike | null | undefined, resultRow: ResultRowLike | null | undefined): boolean {
  const kind = textOrEmpty(caseObj?.kind).trim().toLowerCase();
  if (kind === 'scenario') return true;
  const itemId = String(caseObj?.id ?? '').trim();
  const boundId = textOrEmpty(caseObj?.bound_case_id ?? resultRow?.bound_case_id ?? resultRow?.case_id).trim();
  return Boolean(itemId && boundId && itemId !== boundId);
}

function resolveExpectedPublishedHash(
  caseObj: PublishedCaseLike | null | undefined,
  resultRow: ResultRowLike | null | undefined,
  expectedHash: string | null = null,
): string {
  const explicitCandidates = [
    expectedHash,
    caseObj?.expected_case_content_hash,
    caseObj?.bound_case_content_hash,
    caseObj?.candidate_hash,
    caseObj?.extensions?.design_binding?.candidate_hash,
    resultRow?.expected_case_content_hash,
    resultRow?.bound_case_content_hash,
    resultRow?.candidate_hash,
    caseObj?.case_content_hash,
    caseObj?.content_hash,
  ];
  for (const candidate of explicitCandidates) {
    const hash = cleanHash(candidate);
    if (hash) return hash;
  }
  if (!isConcretePublishedDefinition(caseObj) || isCrossBoundPlanCase(caseObj, resultRow)) {
    return '';
  }
  return contentHash(caseObj);
}

export function isStalePublishedResult(
  caseObj: PublishedCaseLike | null | undefined,
  resultRow: ResultRowLike | null | undefined,
  expectedHash: string | null = null,
): boolean {
  if (!caseObj || !resultRow) return false;
  if (resultRow.stale_evidence === true) return true;
  const crossBound = isCrossBoundPlanCase(caseObj, resultRow);
  const topDesignVer = finiteVersion(caseObj.design_version);
  const rowDesignVer = extractRowDesignVersion(resultRow);
  if (topDesignVer !== null && rowDesignVer !== null && topDesignVer > rowDesignVer) {
    return true;
  }
  const targetHash = resolveExpectedPublishedHash(caseObj, resultRow, expectedHash);
  const rowHash = cleanHash(resultRow.case_content_hash);
  if (rowHash && targetHash) {
    return rowHash !== targetHash;
  }
  const extDesignVer = finiteVersion(caseObj.extensions?.design_version);
  if (extDesignVer !== null && rowDesignVer !== null && extDesignVer > rowDesignVer) {
    return true;
  }
  if (crossBound) return false;
  const caseRev = finiteVersion(caseObj.revision);
  const rowRev = finiteVersion(resultRow.case_revision);
  return Boolean(caseRev !== null && rowRev !== null && caseRev > rowRev);
}

export function latestPublishedResults(
  projectId: string,
  definitions: PublishedCaseLike[],
  root: string,
  { includeLoad = false, runIds = null }: { includeLoad?: boolean; runIds?: string[] | null } = {},
): Record<string, ResultRowLike> {
  if (!definitions.length) return {};
  const hashes: Record<string, string> = Object.fromEntries(definitions.map((c) => [c.id, String(contentHash(c))]));
  const byId: Record<string, PublishedCaseLike> = Object.fromEntries(definitions.map((c) => [c.id, c]));
  const params = runIds ? [projectId, JSON.stringify(runIds)] : [projectId];
  const eligible = `FROM results x JOIN runs u ON u.id = x.run_id
    WHERE x.project_id = ? AND x.case_id = published.key AND x.prerequisite = 0 AND u.trigger != 'login'
    ${runIds ? 'AND x.run_id IN (SELECT value FROM json_each(?))' : ''}
    ${includeLoad ? '' : "AND u.family != 'load'"}`;
  // Without a matching replay, retain the newest row strictly as stale evidence (never current pass proof).
  const found = (rows as unknown as (sql: string, args: unknown[], root: string) => ResultRowLike[])(
    `SELECT r.*, u.trigger AS run_trigger, u.family AS run_family
     FROM json_each(?) published
     JOIN results r ON r.id = COALESCE(
       (SELECT x.id ${eligible} AND x.case_content_hash = published.value ORDER BY x.id DESC LIMIT 1),
       (SELECT x.id ${eligible} ORDER BY x.id DESC LIMIT 1)
     )
     LEFT JOIN runs u ON u.id = r.run_id`,
    [JSON.stringify(hashes), ...params, ...params],
    root,
  );
  const out: Record<string, ResultRowLike> = {};
  for (const row of found) {
    const expectedHash = hashes[row.case_id] ?? '';
    const stale = isStalePublishedResult(byId[row.case_id], row, expectedHash);
    out[row.case_id] = {
      ...row,
      expected_case_content_hash: expectedHash,
      stale_evidence: stale,
    };
  }
  return out;
}
