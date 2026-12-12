// Ingest Playwright DOM discovery payloads into SQLite feature inventory tables incrementally.
import { createHash } from 'node:crypto';
import { init, now, transaction, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import {
  extractControlConstraints,
  mergeConstraints,
  normalizeConstraintSource,
} from './constraints.mjs';
import {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  deduplicateControls,
  normalizeRoutePattern,
} from './deduplicate.mjs';

const INPUT_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'checkbox',
  'radio',
  'switch',
  'input',
  'select',
  'textarea',
]);

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function inferCategory(control) {
  const role = String(control.role || control.tag || '').toLowerCase();
  if (control.input_type === 'file' || role === 'file') return 'upload';
  if (INPUT_ROLES.has(role)) return 'form_input';
  if (role === 'tab' || role === 'menuitem') return 'navigation';
  if (control.in_dialog) return 'dialog_action';
  return 'functional';
}

function collectRawControls(payload) {
  const raw = [];
  if (Array.isArray(payload?.visible_controls)) {
    for (const ctrl of payload.visible_controls) raw.push(ctrl);
  }
  if (Array.isArray(payload?.hover_revealed)) {
    for (const ctrl of payload.hover_revealed) raw.push({ ...ctrl, source: ctrl.source || 'hover_revealed' });
  }
  if (Array.isArray(payload?.file_inputs)) {
    for (const fileInput of payload.file_inputs) {
      raw.push({
        tag: 'input',
        role: 'input',
        input_type: 'file',
        label: fileInput.label || 'file_upload',
        selector: fileInput.selector || '',
        accept: fileInput.accept,
        multiple: Boolean(fileInput.multiple),
        in_global_nav: Boolean(fileInput.in_global_nav),
        source: 'file_input',
      });
    }
  }
  if (Array.isArray(payload?.tabs_and_menus)) {
    for (const item of payload.tabs_and_menus) {
      raw.push({
        tag: item.tag || item.role || 'button',
        role: item.role || 'menuitem',
        label: item.label || '',
        selector: item.selector || '',
        click_target: item.click_target || '',
        in_global_nav: Boolean(item.in_global_nav),
        source: 'tab_or_menu',
      });
    }
  }
  return raw;
}

function deriveInputType(ctrl, constraints) {
  if (ctrl.input_type) return String(ctrl.input_type).toLowerCase();
  if (ctrl.type) return String(ctrl.type).toLowerCase();
  const cType = constraints?.type?.value;
  if (typeof cType === 'string' && cType !== 'unknown') return cType.toLowerCase();
  return '';
}

function computeStateHash(routePattern, controls) {
  const sig = controls
    .map((ctrl) => `${ctrl.control_id}|${ctrl.role}|${ctrl.label}|${ctrl.selector}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(`${routePattern}\n${sig}`).digest('hex').slice(0, 16);
}

export function extractFromDiscovery(projectId, discoveryPayload = {}, opts = {}) {
  const stamp = opts.timestamp || now();
  const source = normalizeConstraintSource(opts.source, 'dom');
  const sampleUrl = String(opts.url || discoveryPayload?.url || '').trim();
  const routePattern = normalizeRoutePattern(sampleUrl || '/');
  const moduleName = String(opts.module || '').trim();
  const title = String(opts.title || discoveryPayload?.title || '').trim();
  const pageId = opts.pageId || canonicalizePageId(routePattern, moduleName);

  const rawControls = collectRawControls(discoveryPayload);
  const featureMap = new Map();
  const extractedControls = [];

  for (const ctrl of rawControls) {
    if (!ctrl || typeof ctrl !== 'object') continue;
    const label = String(ctrl.label || ctrl.name || '').trim();
    const role = String(ctrl.role || ctrl.tag || '').trim().toLowerCase();
    const tag = String(ctrl.tag || role || '').trim().toLowerCase();
    const selector = String(ctrl.selector || '').trim();
    const clickTarget = String(ctrl.click_target || '').trim();
    const inDialog = Boolean(ctrl.in_dialog);
    const inGlobalNav = Boolean(ctrl.in_global_nav);
    const constraints = extractControlConstraints(ctrl, source);
    const inputType = deriveInputType(ctrl, constraints);
    const controlId = ctrl.control_id || canonicalizeControlId(pageId, {
      role,
      tag,
      selector,
      click_target: clickTarget,
      label,
    });

    let featureId = String(ctrl.feature_id || '').trim();
    if (!featureId && !inGlobalNav && label) {
      featureId = canonicalizeFeatureId(moduleName, label, pageId);
      const existingFeature = featureMap.get(featureId);
      if (existingFeature) {
        existingFeature.constraints = mergeConstraints(existingFeature.constraints, constraints);
      } else {
        featureMap.set(featureId, {
          project_id: projectId,
          feature_id: featureId,
          page_id: pageId,
          module: moduleName,
          name: label,
          category: inferCategory({ role, tag, input_type: inputType, in_dialog: inDialog }),
          status: 'pending',
          source,
          constraints,
          first_seen_at: stamp,
          last_seen_at: stamp,
        });
      }
    }

    extractedControls.push({
      project_id: projectId,
      control_id: controlId,
      page_id: pageId,
      feature_id: featureId,
      label,
      role,
      tag,
      input_type: inputType,
      selector,
      click_target: clickTarget,
      constraints,
      in_dialog: inDialog,
      in_global_nav: inGlobalNav,
      source,
      last_seen_at: stamp,
    });
  }

  const controls = deduplicateControls(extractedControls, mergeConstraints);
  const features = [...featureMap.values()];
  const stateHash = computeStateHash(routePattern, controls);
  const page = {
    project_id: projectId,
    page_id: pageId,
    route_pattern: routePattern,
    sample_url: sampleUrl,
    title,
    module: moduleName,
    state_hash: stateHash,
    status: 'discovered',
    first_seen_at: stamp,
    last_seen_at: stamp,
    metadata: {
      dialogs: Array.isArray(discoveryPayload?.dialogs) ? discoveryPayload.dialogs : [],
      iframes_count: Array.isArray(discoveryPayload?.iframes) ? discoveryPayload.iframes.length : 0,
      shadow_roots: Number(discoveryPayload?.shadow_roots || 0),
    },
  };

  return { page, features, controls };
}

function upsertPageRow(connection, page) {
  const existing = connection.prepare(
    'SELECT first_seen_at, title, module, metadata FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(page.project_id, page.page_id);
  const existingMeta = safeJsonParse(existing?.metadata, {});
  const mergedMeta = { ...existingMeta, ...page.metadata };
  const firstSeen = existing?.first_seen_at || page.first_seen_at;
  const title = page.title || existing?.title || '';
  const moduleName = page.module || existing?.module || '';

  connection.prepare(`
    INSERT INTO inventory_pages (
      project_id, page_id, route_pattern, sample_url, title, module,
      state_hash, status, first_seen_at, last_seen_at, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, page_id) DO UPDATE SET
      route_pattern = excluded.route_pattern,
      sample_url = CASE WHEN excluded.sample_url != '' THEN excluded.sample_url ELSE inventory_pages.sample_url END,
      title = excluded.title,
      module = excluded.module,
      state_hash = excluded.state_hash,
      status = excluded.status,
      last_seen_at = excluded.last_seen_at,
      metadata = excluded.metadata
  `).run(
    page.project_id,
    page.page_id,
    page.route_pattern,
    page.sample_url,
    title,
    moduleName,
    page.state_hash,
    page.status,
    firstSeen,
    page.last_seen_at,
    JSON.stringify(mergedMeta),
  );
  return { ...page, title, module: moduleName, first_seen_at: firstSeen, metadata: mergedMeta };
}

function upsertFeatureRow(connection, feature) {
  const existing = connection.prepare(
    'SELECT first_seen_at, status, constraints_json, module FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(feature.project_id, feature.feature_id);
  const firstSeen = existing?.first_seen_at || feature.first_seen_at;
  const status = existing?.status && existing.status !== 'pending' ? existing.status : feature.status;
  const moduleName = feature.module || existing?.module || '';
  const mergedConstraints = existing
    ? mergeConstraints(safeJsonParse(existing.constraints_json, {}), feature.constraints)
    : feature.constraints;

  connection.prepare(`
    INSERT INTO inventory_features (
      project_id, feature_id, page_id, module, name, category,
      status, source, constraints_json, first_seen_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, feature_id) DO UPDATE SET
      page_id = CASE WHEN excluded.page_id != '' THEN excluded.page_id ELSE inventory_features.page_id END,
      module = excluded.module,
      name = excluded.name,
      category = excluded.category,
      status = excluded.status,
      source = excluded.source,
      constraints_json = excluded.constraints_json,
      last_seen_at = excluded.last_seen_at
  `).run(
    feature.project_id,
    feature.feature_id,
    feature.page_id,
    moduleName,
    feature.name,
    feature.category,
    status,
    feature.source,
    JSON.stringify(mergedConstraints),
    firstSeen,
    feature.last_seen_at,
  );
  return { ...feature, module: moduleName, status, first_seen_at: firstSeen, constraints: mergedConstraints };
}

function upsertControlRow(connection, ctrl) {
  const existing = connection.prepare(
    'SELECT constraints_json, feature_id FROM inventory_controls WHERE project_id = ? AND control_id = ?',
  ).get(ctrl.project_id, ctrl.control_id);
  const mergedConstraints = existing
    ? mergeConstraints(safeJsonParse(existing.constraints_json, {}), ctrl.constraints)
    : ctrl.constraints;
  const featureId = ctrl.feature_id || existing?.feature_id || '';

  connection.prepare(`
    INSERT INTO inventory_controls (
      project_id, control_id, page_id, feature_id, label, role, tag, input_type,
      selector, click_target, constraints_json, in_dialog, in_global_nav, source, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, control_id) DO UPDATE SET
      page_id = excluded.page_id,
      feature_id = excluded.feature_id,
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
    ctrl.project_id,
    ctrl.control_id,
    ctrl.page_id,
    featureId,
    ctrl.label,
    ctrl.role,
    ctrl.tag,
    ctrl.input_type,
    ctrl.selector,
    ctrl.click_target,
    JSON.stringify(mergedConstraints),
    Number(Boolean(ctrl.in_dialog)),
    Number(Boolean(ctrl.in_global_nav)),
    ctrl.source,
    ctrl.last_seen_at,
  );
  return { ...ctrl, feature_id: featureId, constraints: mergedConstraints };
}

function recordProvenance(connection, projectId, pageId, sourceType, provenance, stamp, counts) {
  const sourceKey = createHash('sha256')
    .update(`${projectId}|page|${pageId}|${sourceType}|${provenance}`)
    .digest('hex')
    .slice(0, 12);
  const sourceId = `src-${sourceKey}`;
  connection.prepare(`
    INSERT INTO inventory_sources (
      project_id, source_id, entity_type, entity_id, source_type,
      provenance, confidence, metadata_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, source_id) DO UPDATE SET
      provenance = excluded.provenance,
      confidence = excluded.confidence,
      metadata_json = excluded.metadata_json,
      recorded_at = excluded.recorded_at
  `).run(
    projectId,
    sourceId,
    'page',
    pageId,
    sourceType,
    provenance,
    1.0,
    JSON.stringify(counts),
    stamp,
  );
}

export function ingestDiscovery(projectId, discoveryPayload, opts = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new Error('projectId is required');
  const root = opts.root || workspace();
  init(root);

  const stamp = opts.timestamp || now();
  const source = normalizeConstraintSource(opts.source, 'dom');
  const provenance = String(opts.provenance || opts.url || discoveryPayload?.url || 'dom-discover');
  const extracted = extractFromDiscovery(cleanProjectId, discoveryPayload, { ...opts, timestamp: stamp, source });

  return withConnection((connection) => transaction(connection, () => {
    const page = upsertPageRow(connection, extracted.page);
    const features = extracted.features.map((feat) => upsertFeatureRow(connection, feat));
    const controls = extracted.controls.map((ctrl) => upsertControlRow(connection, ctrl));
    const counts = { pages: 1, features: features.length, controls: controls.length };
    recordProvenance(connection, cleanProjectId, page.page_id, source, provenance, stamp, counts);
    return { project_id: cleanProjectId, page, features, controls, counts };
  }), { root });
}
