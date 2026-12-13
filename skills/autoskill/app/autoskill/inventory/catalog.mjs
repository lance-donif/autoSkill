// CRUD and query APIs for project feature inventory (pages, features, controls, sources).
import { init, newId, now, one, rows, transaction, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import {
  buildControlLocator,
  constraintSourceRank,
  deriveInputType,
  extractConstraintSources,
  extractControlConstraints,
  InventoryError,
  inferControlKind,
  mergeConstraints,
  normalizeConstraintSource,
  normalizeConstraints,
  pickHigherConstraintSource,
  summarizeUnknownBounds,
  unwrapConstraints,
} from './constraints.mjs';
import {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  normalizeRoutePattern,
} from './deduplicate.mjs';

const HTML_TAGS = new Set(['input', 'select', 'textarea', 'button', 'a', 'form', 'dialog', 'summary', 'option', 'label', 'div', 'span', 'li']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickText(preferred, fallback) {
  return preferred || fallback || '';
}

function requireProjectId(projectId) {
  const clean = typeof projectId === 'string' ? projectId.trim() : '';
  if (!clean) {
    throw new InventoryError('INVALID_PROJECT_ID', 'projectId must be a non-empty string');
  }
  return clean;
}

export function parseInventoryJson(raw, fallback, context = 'inventory') {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') {
    if (typeof raw === 'object') return raw;
    throw new InventoryError('CORRUPT_INVENTORY_JSON', `Invalid non-string JSON in ${context}`);
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new InventoryError('CORRUPT_INVENTORY_JSON', `Malformed JSON in ${context}: ${error.message}`, {
      context,
    });
  }
}

function highestSourceFromMap(sourcesMap, fallback) {
  let best = normalizeConstraintSource(fallback, 'dom');
  for (const src of Object.values(sourcesMap || {})) {
    if (constraintSourceRank(src) > constraintSourceRank(best)) {
      best = normalizeConstraintSource(src, best);
    }
  }
  return best;
}

export function hydratePage(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseInventoryJson(row.metadata, {}, `page:${row.page_id}:metadata`),
  };
}

export function hydrateFeature(row) {
  if (!row) return null;
  const rawConstraints = parseInventoryJson(row.constraints_json, {}, `feature:${row.feature_id}:constraints`);
  const constraintsMeta = normalizeConstraints(rawConstraints, row.source || 'dom');
  const constraints = unwrapConstraints(constraintsMeta);
  const constraintSources = extractConstraintSources(constraintsMeta);
  const out = {
    ...row,
    constraints,
    constraint_sources: constraintSources,
    constraints_meta: constraintsMeta,
  };
  Reflect.deleteProperty(out, 'constraints_json');
  return out;
}

function resolveControlNames(record) {
  const label = String(record.label || record.name || record.field || '').trim();
  const name = String(record.name || label || record.field || '').trim();
  const field = String(record.field || record.name || label || '').trim();
  return { label, name, field };
}

export function hydrateControl(row) {
  if (!row) return null;
  const source = normalizeConstraintSource(row.source, 'dom');
  const rawConstraints = parseInventoryJson(row.constraints_json, {}, `control:${row.control_id}:constraints`);
  const constraintsMeta = normalizeConstraints(rawConstraints, source);
  const inputType = deriveInputType(row, constraintsMeta);
  const constraints = unwrapConstraints(constraintsMeta, { inputType });
  const constraintSources = extractConstraintSources(constraintsMeta);
  const parsedLocator = parseInventoryJson(row.locator_json, {}, `control:${row.control_id}:locator`);
  const { label, name, field } = resolveControlNames(row);
  const controlKind = String(row.control_kind || '').trim() || inferControlKind(
    { ...row, label, name, field, input_type: inputType },
    constraints,
  );
  const locator = buildControlLocator({ ...row, label, name, locator: parsedLocator });

  const out = {
    ...row,
    name,
    label,
    field,
    input_type: inputType,
    control_kind: controlKind,
    locator,
    constraints,
    constraint_sources: constraintSources,
    constraints_meta: constraintsMeta,
    constraint_source: highestSourceFromMap(constraintSources, source),
    unknown_bounds: summarizeUnknownBounds(constraintsMeta),
    ...(Array.isArray(constraints.options) ? { options: constraints.options } : {}),
    in_dialog: Boolean(row.in_dialog),
    in_global_nav: Boolean(row.in_global_nav),
    source,
  };
  Reflect.deleteProperty(out, 'constraints_json');
  Reflect.deleteProperty(out, 'locator_json');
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
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?'];
  const args = [cleanProjectId];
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
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?'];
  const args = [cleanProjectId];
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

function buildControlFilterClauses(projectId, opts) {
  const clauses = ['project_id = ?'];
  const args = [projectId];
  const stringFilters = [
    ['page_id', opts.pageId, false],
    ['feature_id', opts.featureId, false],
    ['role', opts.role, true],
    ['input_type', opts.inputType, true],
    ['control_kind', opts.controlKind, true],
  ];
  for (const [col, val, lower] of stringFilters) {
    if (!val) continue;
    clauses.push(`${col} = ?`);
    args.push(lower ? String(val).toLowerCase() : val);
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
  return { clauses, args };
}

export function listControls(projectId, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const { clauses, args } = buildControlFilterClauses(cleanProjectId, opts);
  const baseSql = `SELECT * FROM inventory_controls WHERE ${clauses.join(' AND ')} ORDER BY page_id ASC, control_id ASC`;
  const paged = appendPagination(baseSql, args, opts);
  return rows(paged.sql, paged.args, root).map(hydrateControl);
}

export function getInventory(projectId, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const pages = listPages(cleanProjectId, { root, module: opts.module });
  const features = listFeatures(cleanProjectId, { root, module: opts.module, pageId: opts.pageId, status: opts.status });
  const controls = listControls(cleanProjectId, {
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

  const transitions = opts.includeTransitions
    ? rows(
        'SELECT * FROM inventory_transitions WHERE project_id = ? ORDER BY transition_id ASC',
        [cleanProjectId],
        root,
      ).map((t) => ({ ...t, condition: JSON.parse(t.condition_json || '{}') }))
    : undefined;
  return {
    project_id: cleanProjectId,
    pages,
    features,
    controls,
    ...(transitions ? { transitions } : {}),
    summary: {
      pages: pages.length,
      features: features.length,
      controls: controls.length,
      ...(transitions ? { transitions: transitions.length } : {}),
      pending_features: pendingFeatures,
      covered_features: coveredFeatures,
      verified_features: verifiedFeatures,
    },
  };
}

function upsertPageAsset(connection, projectId, record, stamp) {
  const rawRoute = record.route_pattern || record.sample_url || record.url;
  if (!rawRoute && !record.page_id) {
    throw new InventoryError('INVALID_PAGE_RECORD', 'page route_pattern, url, or page_id is required');
  }
  const routePattern = normalizeRoutePattern(rawRoute || '/');
  const moduleName = String(record.module || '').trim();
  const metaInput = record.metadata !== undefined ? record.metadata : {};
  if (!isPlainObject(metaInput)) {
    throw new InventoryError('INVALID_PAGE_METADATA', 'page metadata must be a plain object');
  }
  const pageId = record.page_id || canonicalizePageId(routePattern, moduleName, metaInput);
  const existing = connection.prepare(
    'SELECT first_seen_at, metadata FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(projectId, pageId);
  const firstSeen = existing?.first_seen_at || record.first_seen_at || stamp;
  const mergedMeta = { ...parseInventoryJson(existing?.metadata, {}, `page:${pageId}:metadata`), ...metaInput };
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
  const incomingSource = normalizeConstraintSource(record.source, 'dom');
  const moduleName = String(record.module || '').trim();
  const pageId = String(record.page_id || '').trim();
  const name = String(record.name || record.feature_id || '').trim();
  if (!name) {
    throw new InventoryError('INVALID_FEATURE_RECORD', 'feature name or feature_id is required');
  }
  const featureId = record.feature_id || canonicalizeFeatureId(moduleName, name, pageId);
  const existing = connection.prepare(
    'SELECT first_seen_at, source, constraints_json FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(projectId, featureId);
  const firstSeen = existing?.first_seen_at || record.first_seen_at || stamp;
  const normalizedConstraints = normalizeConstraints(record.constraints || {}, incomingSource, record.constraint_sources);
  const mergedConstraints = existing
    ? mergeConstraints(parseInventoryJson(existing.constraints_json, {}, `feature:${featureId}:constraints`), normalizedConstraints)
    : normalizedConstraints;
  const mergedSource = existing ? pickHigherConstraintSource(existing.source, incomingSource) : incomingSource;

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
    mergedSource,
    JSON.stringify(mergedConstraints),
    firstSeen,
    stamp,
  );
  return hydrateFeature(connection.prepare(
    'SELECT * FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(projectId, featureId));
}

function resolveMergedTag(existingTag, incomingTag, fallbackRole) {
  const prev = String(existingTag || '').trim().toLowerCase();
  const next = String(incomingTag || '').trim().toLowerCase();
  if (HTML_TAGS.has(next)) return next;
  if (HTML_TAGS.has(prev)) return prev;
  return next || prev || fallbackRole;
}

function validateControlIdentity(record) {
  const fields = [record.control_id, record.selector, record.click_target, record.label, record.name, record.field];
  if (!fields.some((val) => Boolean(String(val || '').trim()))) {
    throw new InventoryError(
      'INVALID_CONTROL_RECORD',
      'control requires at least one of control_id, selector, click_target, label, name, or field',
    );
  }
}

function prepareIncomingControl(pageId, record, incomingSource) {
  const constraints = extractControlConstraints(record, incomingSource);
  const role = String(record.role || record.tag || '').trim().toLowerCase();
  const inputType = deriveInputType(record, constraints);
  const { label, name, field } = resolveControlNames(record);
  const selector = String(record.selector || '').trim();
  const clickTarget = String(record.click_target || '').trim();
  const controlId = String(record.control_id || '').trim() || canonicalizeControlId(pageId, {
    ...record,
    role,
    input_type: inputType,
    label,
    name,
    field,
    selector,
    click_target: clickTarget,
  });
  return { controlId, constraints, role, inputType, label, name, field, selector, clickTarget };
}

function hasNonEmptyLocator(loc) {
  return typeof loc === 'string' ? Boolean(loc.trim()) : Object.keys(loc || {}).length > 0;
}

function mergeControlWithExisting(record, incoming, existing, incomingSource) {
  const mergedConstraints = existing
    ? mergeConstraints(
      parseInventoryJson(existing.constraints_json, {}, `control:${incoming.controlId}:constraints`),
      incoming.constraints,
    )
    : incoming.constraints;
  const inputType = incoming.inputType || (existing ? deriveInputType(existing, mergedConstraints) : '');
  const unwrapped = unwrapConstraints(mergedConstraints, { inputType });
  const role = pickText(incoming.role, existing?.role);
  const tag = resolveMergedTag(existing?.tag, record.tag, role);
  const label = pickText(incoming.label, existing?.label);
  const name = incoming.name || existing?.name || label;
  const field = incoming.field || existing?.field || name;
  const inferredKind = inferControlKind({ ...record, role, tag, input_type: inputType, label, name, field }, unwrapped);
  const controlKind = inferredKind !== 'action' ? inferredKind : (existing?.control_kind || 'action');
  const incomingLocator = buildControlLocator({
    ...record,
    role,
    label,
    name,
    selector: pickText(incoming.selector, existing?.selector),
    click_target: pickText(incoming.clickTarget, existing?.click_target),
  });
  const existingLocator = existing ? parseInventoryJson(existing.locator_json, {}, `control:${incoming.controlId}:locator`) : {};
  const locator = hasNonEmptyLocator(incomingLocator) ? incomingLocator : existingLocator;
  const source = existing ? pickHigherConstraintSource(existing.source, incomingSource) : incomingSource;
  const featureId = String(record.feature_id || existing?.feature_id || '').trim();

  return { featureId, name, label, field, role, tag, inputType, controlKind, locator, mergedConstraints, source };
}

export function persistControlRow(connection, projectId, record, stamp) {
  const incomingSource = normalizeConstraintSource(record.source, 'dom');
  const pageId = String(record.page_id || '').trim();
  if (!pageId) {
    throw new InventoryError('INVALID_CONTROL_RECORD', 'control page_id is required');
  }
  validateControlIdentity(record);

  const incoming = prepareIncomingControl(pageId, record, incomingSource);
  const existing = connection.prepare(
    'SELECT * FROM inventory_controls WHERE project_id = ? AND control_id = ?',
  ).get(projectId, incoming.controlId);
  const merged = mergeControlWithExisting(record, incoming, existing, incomingSource);

  connection.prepare(`
    INSERT INTO inventory_controls (
      project_id, control_id, page_id, feature_id, name, label, field, role, tag,
      input_type, control_kind, selector, click_target, locator_json, constraints_json,
      in_dialog, in_global_nav, source, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, control_id) DO UPDATE SET
      page_id = excluded.page_id,
      feature_id = excluded.feature_id,
      name = excluded.name,
      label = excluded.label,
      field = excluded.field,
      role = excluded.role,
      tag = excluded.tag,
      input_type = excluded.input_type,
      control_kind = excluded.control_kind,
      selector = CASE WHEN excluded.selector != '' THEN excluded.selector ELSE inventory_controls.selector END,
      click_target = CASE WHEN excluded.click_target != '' THEN excluded.click_target ELSE inventory_controls.click_target END,
      locator_json = excluded.locator_json,
      constraints_json = excluded.constraints_json,
      in_dialog = excluded.in_dialog,
      in_global_nav = excluded.in_global_nav,
      source = excluded.source,
      last_seen_at = excluded.last_seen_at
  `).run(
    projectId,
    incoming.controlId,
    pageId,
    merged.featureId,
    merged.name,
    merged.label,
    merged.field,
    merged.role,
    merged.tag,
    merged.inputType,
    merged.controlKind,
    incoming.selector,
    incoming.clickTarget,
    JSON.stringify(merged.locator),
    JSON.stringify(merged.mergedConstraints),
    Number(Boolean(record.in_dialog ?? existing?.in_dialog)),
    Number(Boolean(record.in_global_nav ?? existing?.in_global_nav)),
    merged.source,
    stamp,
  );
  return hydrateControl(connection.prepare(
    'SELECT * FROM inventory_controls WHERE project_id = ? AND control_id = ?',
  ).get(projectId, incoming.controlId));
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
  const out = { ...saved, metadata: parseInventoryJson(saved.metadata_json, {}, `source:${sourceId}:metadata`) };
  Reflect.deleteProperty(out, 'metadata_json');
  return out;
}

export function upsertAsset(projectId, assetType, record, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  if (!isPlainObject(record)) {
    throw new InventoryError('INVALID_ASSET_RECORD', `${assetType || 'asset'} record must be a plain object`);
  }
  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();

  return withConnection((connection) => transaction(connection, () => {
    if (assetType === 'page') return upsertPageAsset(connection, cleanProjectId, record, stamp);
    if (assetType === 'feature') return upsertFeatureAsset(connection, cleanProjectId, record, stamp);
    if (assetType === 'control') return persistControlRow(connection, cleanProjectId, record, stamp);
    if (assetType === 'source') return upsertSourceAsset(connection, cleanProjectId, record, stamp);
    throw new InventoryError('UNSUPPORTED_ASSET_TYPE', `Unsupported inventory asset type: ${assetType}`);
  }), { root });
}

export function deleteAsset(projectId, assetType, entityId, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const cleanEntityId = String(entityId || '').trim();
  if (!cleanEntityId) {
    throw new InventoryError('INVALID_ENTITY_ID', 'entityId must be a non-empty string');
  }
  const tableByType = {
    page: ['inventory_pages', 'page_id'],
    feature: ['inventory_features', 'feature_id'],
    control: ['inventory_controls', 'control_id'],
    source: ['inventory_sources', 'source_id'],
  };
  const mapping = tableByType[assetType];
  if (!mapping) {
    throw new InventoryError('UNSUPPORTED_ASSET_TYPE', `Unsupported inventory asset type: ${assetType}`);
  }
  const root = opts.root || workspace();
  init(root);
  return withConnection((connection) => transaction(connection, () => {
    const [table, pk] = mapping;
    const res = connection.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ${pk} = ?`).run(cleanProjectId, cleanEntityId);
    return res.changes > 0;
  }), { root });
}

export function updateFeatureStatus(projectId, featureId, status, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const cleanFeatureId = String(featureId || '').trim();
  if (!cleanFeatureId) {
    throw new InventoryError('INVALID_FEATURE_ID', 'featureId must be a non-empty string');
  }
  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();
  return withConnection((connection) => {
    const result = connection.prepare(
      'UPDATE inventory_features SET status = ?, last_seen_at = ? WHERE project_id = ? AND feature_id = ?',
    ).run(String(status), stamp, cleanProjectId, cleanFeatureId);
    if (!result.changes) return null;
    return hydrateFeature(connection.prepare(
      'SELECT * FROM inventory_features WHERE project_id = ? AND feature_id = ?',
    ).get(cleanProjectId, cleanFeatureId));
  }, { root });
}

export function nextPendingFeature(projectId, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const clauses = ['project_id = ?', "status = 'pending'"];
  const args = [cleanProjectId];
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
  const controls = listControls(cleanProjectId, { root, featureId: feature.feature_id });
  const page = feature.page_id
    ? hydratePage(one('SELECT * FROM inventory_pages WHERE project_id = ? AND page_id = ?', [cleanProjectId, feature.page_id], root))
    : null;
  return { ...feature, page, controls };
}
