// CRUD and query APIs for project feature inventory (pages, features, controls, sources).
import { init, newId, now, one, rows, transaction, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import { mergeConstraints, normalizeConstraints, normalizeConstraintSource } from './constraints.mjs';
import {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  normalizeRoutePattern,
} from './deduplicate.mjs';

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function hydratePage(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata, {}),
  };
}

function hydrateFeature(row) {
  if (!row) return null;
  const constraints = parseJson(row.constraints_json, {});
  const out = { ...row, constraints };
  Reflect.deleteProperty(out, 'constraints_json');
  return out;
}

function hydrateControl(row) {
  if (!row) return null;
  const constraints = parseJson(row.constraints_json, {});
  const out = {
    ...row,
    constraints,
    in_dialog: Boolean(row.in_dialog),
    in_global_nav: Boolean(row.in_global_nav),
  };
  Reflect.deleteProperty(out, 'constraints_json');
  return out;
}

function appendPagination(sql, args, opts) {
  let outSql = sql;
  const outArgs = [...args];
  if (Number.isInteger(opts.limit) && opts.limit > 0) {
    outSql += ' LIMIT ?';
    outArgs.push(opts.limit);
    if (Number.isInteger(opts.offset) && opts.offset > 0) {
      outSql += ' OFFSET ?';
      outArgs.push(opts.offset);
    }
  }
  return { sql: outSql, args: outArgs };
}

export function listPages(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?'];
  const args = [projectId];
  if (opts.module) {
    clauses.push('module = ?');
    args.push(opts.module);
  }
  if (opts.status) {
    clauses.push('status = ?');
    args.push(opts.status);
  }
  if (opts.routePattern) {
    clauses.push('route_pattern = ?');
    args.push(normalizeRoutePattern(opts.routePattern));
  }
  const baseSql = `SELECT * FROM inventory_pages WHERE ${clauses.join(' AND ')} ORDER BY first_seen_at ASC, page_id ASC`;
  const paged = appendPagination(baseSql, args, opts);
  return rows(paged.sql, paged.args, root).map(hydratePage);
}

export function listFeatures(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?'];
  const args = [projectId];
  if (opts.pageId) {
    clauses.push('page_id = ?');
    args.push(opts.pageId);
  }
  if (opts.module) {
    clauses.push('module = ?');
    args.push(opts.module);
  }
  if (opts.status) {
    clauses.push('status = ?');
    args.push(opts.status);
  }
  if (opts.category) {
    clauses.push('category = ?');
    args.push(opts.category);
  }
  if (opts.source) {
    clauses.push('source = ?');
    args.push(opts.source);
  }
  const baseSql = `SELECT * FROM inventory_features WHERE ${clauses.join(' AND ')} ORDER BY first_seen_at ASC, feature_id ASC`;
  const paged = appendPagination(baseSql, args, opts);
  return rows(paged.sql, paged.args, root).map(hydrateFeature);
}

export function listControls(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?'];
  const args = [projectId];
  if (opts.pageId) {
    clauses.push('page_id = ?');
    args.push(opts.pageId);
  }
  if (opts.featureId) {
    clauses.push('feature_id = ?');
    args.push(opts.featureId);
  }
  if (opts.role) {
    clauses.push('role = ?');
    args.push(String(opts.role).toLowerCase());
  }
  if (typeof opts.inDialog === 'boolean') {
    clauses.push('in_dialog = ?');
    args.push(Number(opts.inDialog));
  }
  if (typeof opts.inGlobalNav === 'boolean') {
    clauses.push('in_global_nav = ?');
    args.push(Number(opts.inGlobalNav));
  } else if (opts.includeGlobalNav === false) {
    clauses.push('in_global_nav = 0');
  }
  const baseSql = `SELECT * FROM inventory_controls WHERE ${clauses.join(' AND ')} ORDER BY page_id ASC, control_id ASC`;
  const paged = appendPagination(baseSql, args, opts);
  return rows(paged.sql, paged.args, root).map(hydrateControl);
}

export function getInventory(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const pages = listPages(projectId, { root, module: opts.module });
  const features = listFeatures(projectId, { root, module: opts.module, pageId: opts.pageId, status: opts.status });
  const controls = listControls(projectId, {
    root,
    pageId: opts.pageId,
    includeGlobalNav: opts.includeGlobalNav,
  });

  let pendingFeatures = 0;
  let coveredFeatures = 0;
  let verifiedFeatures = 0;
  for (const feat of features) {
    if (feat.status === 'pending') pendingFeatures += 1;
    else if (feat.status === 'covered') coveredFeatures += 1;
    else if (feat.status === 'verified') verifiedFeatures += 1;
  }

  return {
    project_id: projectId,
    pages,
    features,
    controls,
    summary: {
      pages: pages.length,
      features: features.length,
      controls: controls.length,
      pending_features: pendingFeatures,
      covered_features: coveredFeatures,
      verified_features: verifiedFeatures,
    },
  };
}

function upsertPageAsset(connection, projectId, record, stamp) {
  const routePattern = normalizeRoutePattern(record.route_pattern || record.sample_url || record.url || '/');
  const moduleName = String(record.module || '').trim();
  const pageId = record.page_id || canonicalizePageId(routePattern, moduleName);
  const existing = connection.prepare(
    'SELECT first_seen_at, metadata FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(projectId, pageId);
  const firstSeen = existing?.first_seen_at || record.first_seen_at || stamp;
  const mergedMeta = { ...parseJson(existing?.metadata, {}), ...(record.metadata || {}) };
  const sampleUrl = String(record.sample_url || record.url || '');
  const title = String(record.title || '');
  const stateHash = String(record.state_hash || '');
  const status = String(record.status || 'discovered');

  connection.prepare(`
    INSERT INTO inventory_pages (
      project_id, page_id, route_pattern, sample_url, title, module,
      state_hash, status, first_seen_at, last_seen_at, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, page_id) DO UPDATE SET
      route_pattern = excluded.route_pattern,
      sample_url = CASE WHEN excluded.sample_url != '' THEN excluded.sample_url ELSE inventory_pages.sample_url END,
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE inventory_pages.title END,
      module = CASE WHEN excluded.module != '' THEN excluded.module ELSE inventory_pages.module END,
      state_hash = CASE WHEN excluded.state_hash != '' THEN excluded.state_hash ELSE inventory_pages.state_hash END,
      status = excluded.status,
      last_seen_at = excluded.last_seen_at,
      metadata = excluded.metadata
  `).run(
    projectId, pageId, routePattern, sampleUrl, title, moduleName,
    stateHash, status, firstSeen, stamp, JSON.stringify(mergedMeta),
  );
  return hydratePage(connection.prepare(
    'SELECT * FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(projectId, pageId));
}

function upsertFeatureAsset(connection, projectId, record, stamp) {
  const source = normalizeConstraintSource(record.source, 'dom');
  const moduleName = String(record.module || '').trim();
  const pageId = String(record.page_id || '').trim();
  const name = String(record.name || record.feature_id || '').trim();
  if (!name) throw new Error('feature name or feature_id is required');
  const featureId = record.feature_id || canonicalizeFeatureId(moduleName, name, pageId);
  const existing = connection.prepare(
    'SELECT first_seen_at, constraints_json FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(projectId, featureId);
  const firstSeen = existing?.first_seen_at || record.first_seen_at || stamp;
  const normalizedConstraints = normalizeConstraints(record.constraints || {}, source);
  const mergedConstraints = existing
    ? mergeConstraints(parseJson(existing.constraints_json, {}), normalizedConstraints)
    : normalizedConstraints;

  connection.prepare(`
    INSERT INTO inventory_features (
      project_id, feature_id, page_id, module, name, category,
      status, source, constraints_json, first_seen_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, feature_id) DO UPDATE SET
      page_id = CASE WHEN excluded.page_id != '' THEN excluded.page_id ELSE inventory_features.page_id END,
      module = CASE WHEN excluded.module != '' THEN excluded.module ELSE inventory_features.module END,
      name = excluded.name,
      category = excluded.category,
      status = excluded.status,
      source = excluded.source,
      constraints_json = excluded.constraints_json,
      last_seen_at = excluded.last_seen_at
  `).run(
    projectId,
    featureId,
    pageId,
    moduleName,
    name,
    String(record.category || 'functional'),
    String(record.status || 'pending'),
    source,
    JSON.stringify(mergedConstraints),
    firstSeen,
    stamp,
  );
  return hydrateFeature(connection.prepare(
    'SELECT * FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(projectId, featureId));
}

function upsertControlAsset(connection, projectId, record, stamp) {
  const source = normalizeConstraintSource(record.source, 'dom');
  const pageId = String(record.page_id || '').trim();
  if (!pageId) throw new Error('control page_id is required');
  const controlId = record.control_id || canonicalizeControlId(pageId, record);
  const existing = connection.prepare(
    'SELECT constraints_json FROM inventory_controls WHERE project_id = ? AND control_id = ?',
  ).get(projectId, controlId);
  const normalizedConstraints = normalizeConstraints(record.constraints || {}, source);
  const mergedConstraints = existing
    ? mergeConstraints(parseJson(existing.constraints_json, {}), normalizedConstraints)
    : normalizedConstraints;

  connection.prepare(`
    INSERT INTO inventory_controls (
      project_id, control_id, page_id, feature_id, label, role, tag, input_type,
      selector, click_target, constraints_json, in_dialog, in_global_nav, source, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, control_id) DO UPDATE SET
      page_id = excluded.page_id,
      feature_id = CASE WHEN excluded.feature_id != '' THEN excluded.feature_id ELSE inventory_controls.feature_id END,
      label = CASE WHEN excluded.label != '' THEN excluded.label ELSE inventory_controls.label END,
      role = excluded.role,
      tag = excluded.tag,
      input_type = CASE WHEN excluded.input_type != '' THEN excluded.input_type ELSE inventory_controls.input_type END,
      selector = excluded.selector,
      click_target = CASE WHEN excluded.click_target != '' THEN excluded.click_target ELSE inventory_controls.click_target END,
      constraints_json = excluded.constraints_json,
      in_dialog = excluded.in_dialog,
      in_global_nav = excluded.in_global_nav,
      source = excluded.source,
      last_seen_at = excluded.last_seen_at
  `).run(
    projectId,
    controlId,
    pageId,
    String(record.feature_id || ''),
    String(record.label || ''),
    String(record.role || '').toLowerCase(),
    String(record.tag || '').toLowerCase(),
    String(record.input_type || '').toLowerCase(),
    String(record.selector || ''),
    String(record.click_target || ''),
    JSON.stringify(mergedConstraints),
    Number(Boolean(record.in_dialog)),
    Number(Boolean(record.in_global_nav)),
    source,
    stamp,
  );
  return hydrateControl(connection.prepare(
    'SELECT * FROM inventory_controls WHERE project_id = ? AND control_id = ?',
  ).get(projectId, controlId));
}

function upsertSourceAsset(connection, projectId, record, stamp) {
  const sourceId = record.source_id || newId('src');
  const sourceType = normalizeConstraintSource(record.source_type, 'dom');
  const confidence = Number.isFinite(Number(record.confidence)) ? Number(record.confidence) : 1.0;
  connection.prepare(`
    INSERT INTO inventory_sources (
      project_id, source_id, entity_type, entity_id, source_type,
      provenance, confidence, metadata_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, source_id) DO UPDATE SET
      entity_type = excluded.entity_type,
      entity_id = excluded.entity_id,
      source_type = excluded.source_type,
      provenance = excluded.provenance,
      confidence = excluded.confidence,
      metadata_json = excluded.metadata_json,
      recorded_at = excluded.recorded_at
  `).run(
    projectId,
    sourceId,
    String(record.entity_type || 'page'),
    String(record.entity_id || ''),
    sourceType,
    String(record.provenance || ''),
    confidence,
    JSON.stringify(record.metadata || {}),
    stamp,
  );
  const saved = connection.prepare(
    'SELECT * FROM inventory_sources WHERE project_id = ? AND source_id = ?',
  ).get(projectId, sourceId);
  const out = { ...saved, metadata: parseJson(saved.metadata_json, {}) };
  Reflect.deleteProperty(out, 'metadata_json');
  return out;
}

export function upsertAsset(projectId, assetType, record, opts = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new Error('projectId is required');
  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();

  return withConnection((connection) => transaction(connection, () => {
    if (assetType === 'page') return upsertPageAsset(connection, cleanProjectId, record, stamp);
    if (assetType === 'feature') return upsertFeatureAsset(connection, cleanProjectId, record, stamp);
    if (assetType === 'control') return upsertControlAsset(connection, cleanProjectId, record, stamp);
    if (assetType === 'source') return upsertSourceAsset(connection, cleanProjectId, record, stamp);
    throw new Error(`Unsupported inventory asset type: ${assetType}`);
  }), { root });
}

export function updateFeatureStatus(projectId, featureId, status, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();
  return withConnection((connection) => {
    const result = connection.prepare(
      'UPDATE inventory_features SET status = ?, last_seen_at = ? WHERE project_id = ? AND feature_id = ?',
    ).run(String(status), stamp, projectId, featureId);
    if (!result.changes) return null;
    return hydrateFeature(connection.prepare(
      'SELECT * FROM inventory_features WHERE project_id = ? AND feature_id = ?',
    ).get(projectId, featureId));
  }, { root });
}

export function nextPendingFeature(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?', "status = 'pending'"];
  const args = [projectId];
  if (opts.module) {
    clauses.push('module = ?');
    args.push(opts.module);
  }
  if (opts.pageId) {
    clauses.push('page_id = ?');
    args.push(opts.pageId);
  }
  if (opts.category) {
    clauses.push('category = ?');
    args.push(opts.category);
  }
  if (Array.isArray(opts.excludeIds) && opts.excludeIds.length > 0) {
    clauses.push(`feature_id NOT IN (${opts.excludeIds.map(() => '?').join(', ')})`);
    args.push(...opts.excludeIds);
  }
  const row = one(
    `SELECT * FROM inventory_features WHERE ${clauses.join(' AND ')} ORDER BY first_seen_at ASC, feature_id ASC LIMIT 1`,
    args,
    root,
  );
  if (!row) return null;
  const feature = hydrateFeature(row);
  const controls = listControls(projectId, { root, featureId: feature.feature_id });
  const page = feature.page_id
    ? hydratePage(one('SELECT * FROM inventory_pages WHERE project_id = ? AND page_id = ?', [projectId, feature.page_id], root))
    : null;
  return { ...feature, page, controls };
}
