// Read the newest replay of each published definition, rather than an unpublished candidate with the same ID.
import { rows } from './database.mjs';
import { contentHash } from './execution-inputs.mjs';

export function latestPublishedResults(projectId, definitions, root, { includeLoad = false, runIds = null } = {}) {
  const hashes = Object.fromEntries(definitions.map((c) => [c.id, contentHash(c)]));
  if (!definitions.length) return {};
  const params = runIds ? [projectId, JSON.stringify(runIds)] : [projectId];
  const eligible = `FROM results x JOIN runs u ON u.id = x.run_id
    WHERE x.project_id = ? AND x.case_id = published.key AND x.prerequisite = 0 AND u.trigger != 'login'
    ${runIds ? 'AND x.run_id IN (SELECT value FROM json_each(?))' : ''}
    ${includeLoad ? '' : "AND u.family != 'load'"}`;
  // Without a matching replay, retain the newest row for a stale-evidence explanation.
  // Never rank by verdict: a newer failure of this same definition must supersede a pass.
  const found = rows(`SELECT r.* FROM json_each(?) published JOIN results r ON r.id = COALESCE(
    (SELECT x.id ${eligible} AND x.case_content_hash = published.value ORDER BY x.id DESC LIMIT 1),
    (SELECT x.id ${eligible} ORDER BY x.id DESC LIMIT 1))`, [JSON.stringify(hashes), ...params, ...params], root);
  return Object.fromEntries(found.map((row) => [row.case_id, row]));
}
