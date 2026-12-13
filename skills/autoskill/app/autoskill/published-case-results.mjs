// Read the newest replay of each published definition and explicitly flag version/hash mismatches as stale evidence.
import { rows } from './database.mjs';
import { contentHash } from './execution-inputs.mjs';

function finiteVersion(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function cleanHash(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function extractRowDesignVersion(resultRow) {
  const direct = finiteVersion(resultRow?.design_version);
  if (direct !== null) return direct;
  if (!resultRow?.detail) return null;
  try {
    const parsed = typeof resultRow.detail === 'string' ? JSON.parse(resultRow.detail) : resultRow.detail;
    return finiteVersion(parsed?.design_version);
  } catch {
    return null;
  }
}

function isConcretePublishedDefinition(caseObj) {
  if (!caseObj || typeof caseObj !== 'object') return false;
  const kind = String(caseObj.kind ?? '').trim().toLowerCase();
  if (kind === 'scenario') return false;
  if (kind === 'ui' || kind === 'api' || kind === 'native') return true;
  return Boolean(
    caseObj.schema_version
    || caseObj.extensions?.automation
    || (caseObj.method && caseObj.path),
  );
}

function isCrossBoundPlanCase(caseObj, resultRow) {
  const kind = String(caseObj?.kind ?? '').trim().toLowerCase();
  if (kind === 'scenario') return true;
  const itemId = String(caseObj?.id ?? '').trim();
  const boundId = String(caseObj?.bound_case_id ?? resultRow?.bound_case_id ?? resultRow?.case_id ?? '').trim();
  return Boolean(itemId && boundId && itemId !== boundId);
}

function resolveExpectedPublishedHash(caseObj, resultRow, expectedHash = null) {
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

export function isStalePublishedResult(caseObj, resultRow, expectedHash = null) {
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

export function latestPublishedResults(projectId, definitions, root, { includeLoad = false, runIds = null } = {}) {
  if (!definitions.length) return {};
  const hashes = Object.fromEntries(definitions.map((c) => [c.id, contentHash(c)]));
  const byId = Object.fromEntries(definitions.map((c) => [c.id, c]));
  const params = runIds ? [projectId, JSON.stringify(runIds)] : [projectId];
  const eligible = `FROM results x JOIN runs u ON u.id = x.run_id
    WHERE x.project_id = ? AND x.case_id = published.key AND x.prerequisite = 0 AND u.trigger != 'login'
    ${runIds ? 'AND x.run_id IN (SELECT value FROM json_each(?))' : ''}
    ${includeLoad ? '' : "AND u.family != 'load'"}`;
  // Without a matching replay, retain the newest row strictly as stale evidence (never current pass proof).
  const found = rows(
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
  const out = {};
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
