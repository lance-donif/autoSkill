// Ingest Playwright DOM discovery payloads into SQLite feature inventory tables incrementally.
import { createHash } from 'node:crypto';
import { init, now, transaction, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import { hydrateFeature, hydratePage, parseInventoryJson, persistControlRow } from './catalog.mjs';
import {
  buildControlLocator,
  deriveInputType,
  extractConstraintSources,
  extractControlConstraints,
  InventoryError,
  inferControlKind,
  mergeConstraints,
  normalizeConstraintSource,
  pickHigherConstraintSource,
  unwrapConstraints,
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
  'listbox',
  'spinbutton',
  'slider',
  'checkbox',
  'radio',
  'switch',
  'input',
  'select',
  'textarea',
]);

const FORM_CONTROL_KINDS = new Set(['number', 'date', 'enum', 'switch', 'search', 'textbox']);
const ARRAY_BUCKETS = ['visible_controls', 'hover_revealed', 'file_inputs', 'tabs_and_menus', 'dialogs'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateDiscoveryInput(projectId, discoveryPayload) {
  const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  if (!cleanProjectId) {
    throw new InventoryError('INVALID_PROJECT_ID', 'projectId must be a non-empty string');
  }
  if (!isPlainObject(discoveryPayload)) {
    throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'discoveryPayload must be a plain object');
  }
  for (const bucket of ARRAY_BUCKETS) {
    const val = discoveryPayload[bucket];
    if (val !== undefined && !Array.isArray(val)) {
      throw new InventoryError('INVALID_DISCOVERY_BUCKET', `discoveryPayload.${bucket} must be an array`, {
        bucket,
      });
    }
  }
  return cleanProjectId;
}

function inferCategory(control) {
  const role = String(control.role || control.tag || '').toLowerCase();
  if (control.input_type === 'file' || control.control_kind === 'file' || role === 'file') return 'upload';
  if (INPUT_ROLES.has(role) || FORM_CONTROL_KINDS.has(control.control_kind)) return 'form_input';
  if (role === 'tab' || role === 'menuitem') return 'navigation';
  if (control.in_dialog) return 'dialog_action';
  return 'functional';
}

function validateRawControlEntry(entry, bucket, index) {
  if (!isPlainObject(entry)) {
    throw new InventoryError('INVALID_CONTROL_ENTRY', `${bucket}[${index}] must be a plain object`, {
      bucket,
      index,
    });
  }
  if (entry.constraints !== undefined && entry.constraints !== null && !isPlainObject(entry.constraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', `${bucket}[${index}].constraints must be a plain object`, {
      bucket,
      index,
    });
  }
}

function normalizeFileInputEntry(fileInput) {
  const label = String(fileInput.label || fileInput.name || fileInput.field || 'file_upload').trim();
  const name = String(fileInput.name || label).trim();
  const field = String(fileInput.field || fileInput.name || label).trim();
  return {
    ...fileInput,
    tag: 'input',
    role: String(fileInput.role || 'file').trim().toLowerCase(),
    input_type: 'file',
    control_kind: 'file',
    name,
    label,
    field,
    selector: String(fileInput.selector || '').trim(),
    accept: fileInput.accept,
    multiple: Boolean(fileInput.multiple),
    in_dialog: Boolean(fileInput.in_dialog),
    in_global_nav: Boolean(fileInput.in_global_nav),
  };
}

function appendValidatedBucket(raw, list, bucketName, mapFn) {
  if (!Array.isArray(list)) return;
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    validateRawControlEntry(item, bucketName, idx);
    raw.push(mapFn ? mapFn(item) : item);
  }
}

function collectRawControls(payload) {
  const raw = [];
  appendValidatedBucket(raw, payload.visible_controls, 'visible_controls', null);
  appendValidatedBucket(raw, payload.hover_revealed, 'hover_revealed', (ctrl) => ({
    ...ctrl,
    discovery_origin: ctrl.source || 'hover_revealed',
  }));
  appendValidatedBucket(raw, payload.file_inputs, 'file_inputs', normalizeFileInputEntry);
  appendValidatedBucket(raw, payload.tabs_and_menus, 'tabs_and_menus', (item) => ({
    ...item,
    tag: item.tag || '',
    role: item.role || 'menuitem',
    label: item.label || '',
    selector: item.selector || '',
    click_target: item.click_target || '',
    in_dialog: Boolean(item.in_dialog),
    in_global_nav: Boolean(item.in_global_nav),
  }));
  return raw;
}

function computeStateHash(routePattern, stateContext, controls) {
  const stateTag = [
    stateContext.activeTab ? `tab:${stateContext.activeTab}` : '',
    stateContext.businessState ? `state:${stateContext.businessState}` : '',
    stateContext.dialog ? `dlg:${stateContext.dialog}` : '',
  ].filter(Boolean).join('|');
  const sig = controls
    .map((ctrl) => `${ctrl.control_id}|${ctrl.role}|${ctrl.input_type}|${ctrl.label}|${ctrl.selector}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(`${routePattern}|${stateTag}\n${sig}`).digest('hex').slice(0, 16);
}

function resolvePageStateContext(discoveryPayload, opts) {
  const activeTab = String(opts.activeTab ?? discoveryPayload.active_tab ?? '').trim();
  const businessState = String(opts.businessState ?? discoveryPayload.business_state ?? '').trim();
  const explicitDialog = String(opts.dialog ?? discoveryPayload.dialog ?? '').trim();
  const openDialogs = Array.isArray(discoveryPayload.dialogs) ? discoveryPayload.dialogs : [];
  const defaultDialogLabel = String(openDialogs[0]?.label || openDialogs[0]?.selector || '').trim();
  return { activeTab, businessState, explicitDialog, openDialogs, defaultDialogLabel };
}

function extractRawIdentity(ctrl) {
  const label = String(ctrl.label || ctrl.name || ctrl.field || '').trim();
  const name = String(ctrl.name || label || ctrl.field || '').trim();
  const field = String(ctrl.field || ctrl.name || label || '').trim();
  const role = String(ctrl.role || ctrl.tag || '').trim().toLowerCase();
  const tag = String(ctrl.tag || '').trim().toLowerCase();
  const selector = String(ctrl.selector || '').trim();
  const clickTarget = String(ctrl.click_target || '').trim();
  const hasAny = Boolean(ctrl.control_id || selector || clickTarget || label || name || field);
  return { hasAny, label, name, field, role, tag, selector, clickTarget };
}

function resolveControlDialogTarget(ctrl, ctx) {
  const inDialog = Boolean(ctrl.in_dialog || ctx.stateCtx.explicitDialog);
  if (!inDialog) return { inDialog: false, dialogLabel: '', targetPageId: ctx.basePageId };
  const dialogLabel = String(
    ctrl.dialog_label || ctx.stateCtx.explicitDialog || ctx.stateCtx.defaultDialogLabel || 'modal',
  ).trim();
  const useSeparatePage = !ctx.explicitPageId && !ctx.stateCtx.explicitDialog;
  const targetPageId = useSeparatePage
    ? canonicalizePageId(ctx.routePattern, ctx.moduleName, {
      activeTab: ctx.stateCtx.activeTab,
      businessState: ctx.stateCtx.businessState,
      dialog: dialogLabel,
    })
    : ctx.basePageId;
  return { inDialog: true, dialogLabel, targetPageId };
}

function resolveFeatureIdForControl(ctrl, ident, inGlobalNav, moduleName, targetPageId) {
  const explicit = String(ctrl.feature_id || '').trim();
  if (explicit || inGlobalNav) return explicit;
  const seed = ident.field || ident.label;
  return seed ? canonicalizeFeatureId(moduleName, seed, targetPageId) : '';
}

function buildSingleExtractedControl(ctrl, ctx) {
  const ident = extractRawIdentity(ctrl);
  if (!ident.hasAny) return null;

  const ctrlSource = normalizeConstraintSource(ctrl.source, ctx.source);
  const inGlobalNav = Boolean(ctrl.in_global_nav);
  const { inDialog, dialogLabel, targetPageId } = resolveControlDialogTarget(ctrl, ctx);
  const constraintsMeta = extractControlConstraints(ctrl, ctrlSource);
  const inputType = deriveInputType(ctrl, constraintsMeta);
  const constraints = unwrapConstraints(constraintsMeta, { inputType });
  const controlKind = inferControlKind({ ...ctrl, ...ident, input_type: inputType }, constraints);
  const locator = buildControlLocator({ ...ctrl, ...ident, click_target: ident.clickTarget });
  const controlId = ctrl.control_id || canonicalizeControlId(targetPageId, {
    ...ident,
    input_type: inputType,
    in_dialog: inDialog,
    dialog_label: dialogLabel,
    click_target: ident.clickTarget,
  });
  const featureId = resolveFeatureIdForControl(ctrl, ident, inGlobalNav, ctx.moduleName, targetPageId);

  return {
    control: {
      project_id: ctx.projectId,
      control_id: controlId,
      page_id: targetPageId,
      feature_id: featureId,
      name: ident.name,
      label: ident.label,
      field: ident.field,
      role: ident.role,
      tag: ident.tag || ident.role,
      input_type: inputType,
      control_kind: controlKind,
      selector: ident.selector,
      click_target: ident.clickTarget,
      locator,
      constraints,
      constraint_sources: extractConstraintSources(constraintsMeta),
      constraints_meta: constraintsMeta,
      ...(Array.isArray(constraints.options) ? { options: constraints.options } : {}),
      in_dialog: inDialog,
      ...(dialogLabel ? { dialog_label: dialogLabel } : {}),
      in_global_nav: inGlobalNav,
      source: ctrlSource,
      last_seen_at: ctx.stamp,
    },
    dialogLabel,
    targetPageId,
  };
}

function registerFeatureForControl(featureMap, control, moduleName, stamp) {
  if (!control.feature_id || control.in_global_nav) return;
  const featureDisplayName = control.label || control.name || control.field || control.feature_id;
  const existing = featureMap.get(control.feature_id);
  if (existing) {
    const mergedMeta = mergeConstraints(existing.constraints_meta, control.constraints_meta);
    existing.constraints_meta = mergedMeta;
    existing.constraints = unwrapConstraints(mergedMeta);
    existing.constraint_sources = extractConstraintSources(mergedMeta);
    existing.source = pickHigherConstraintSource(existing.source, control.source);
    return;
  }
  featureMap.set(control.feature_id, {
    project_id: control.project_id,
    feature_id: control.feature_id,
    page_id: control.page_id,
    module: moduleName,
    name: featureDisplayName,
    category: inferCategory(control),
    status: 'pending',
    source: control.source,
    constraints: unwrapConstraints(control.constraints_meta),
    constraint_sources: extractConstraintSources(control.constraints_meta),
    constraints_meta: control.constraints_meta,
    first_seen_at: stamp,
    last_seen_at: stamp,
  });
}

function resolveBaseStateKind(stateCtx) {
  if (stateCtx.explicitDialog) return 'dialog';
  if (stateCtx.businessState) return 'business_state';
  if (stateCtx.activeTab) return 'tab';
  return 'page';
}

function buildBaseMetadata(stateCtx, discoveryPayload) {
  const meta = {
    state_kind: resolveBaseStateKind(stateCtx),
    dialogs: stateCtx.openDialogs,
    iframes_count: Array.isArray(discoveryPayload.iframes) ? discoveryPayload.iframes.length : 0,
    shadow_roots: Number(discoveryPayload.shadow_roots || 0),
  };
  if (stateCtx.activeTab) meta.active_tab = stateCtx.activeTab;
  if (stateCtx.businessState) meta.business_state = stateCtx.businessState;
  if (stateCtx.explicitDialog) meta.dialog_label = stateCtx.explicitDialog;
  return meta;
}

function buildDialogPageRecord(ctx, dlgPageId, dlgLabel, controls) {
  const { projectId, basePageId, routePattern, sampleUrl, title, moduleName, stamp, stateCtx } = ctx;
  const dlgControls = controls.filter((c) => c.page_id === dlgPageId);
  const pageTitle = dlgLabel && title ? `${title} - ${dlgLabel}` : (dlgLabel || title);
  const meta = { state_kind: 'dialog', dialog_label: dlgLabel, parent_page_id: basePageId };
  if (stateCtx.activeTab) meta.active_tab = stateCtx.activeTab;
  if (stateCtx.businessState) meta.business_state = stateCtx.businessState;

  return {
    project_id: projectId,
    page_id: dlgPageId,
    route_pattern: routePattern,
    sample_url: sampleUrl,
    title: pageTitle,
    module: moduleName,
    state_hash: computeStateHash(routePattern, {
      activeTab: stateCtx.activeTab,
      businessState: stateCtx.businessState,
      dialog: dlgLabel,
    }, dlgControls),
    status: 'discovered',
    first_seen_at: stamp,
    last_seen_at: stamp,
    metadata: meta,
  };
}

function buildPageObjects(ctx, controls, dialogInfoMap, discoveryPayload) {
  const baseControls = controls.filter((c) => c.page_id === ctx.basePageId);
  const basePage = {
    project_id: ctx.projectId,
    page_id: ctx.basePageId,
    route_pattern: ctx.routePattern,
    sample_url: ctx.sampleUrl,
    title: ctx.title,
    module: ctx.moduleName,
    state_hash: computeStateHash(ctx.routePattern, {
      activeTab: ctx.stateCtx.activeTab,
      businessState: ctx.stateCtx.businessState,
      dialog: ctx.stateCtx.explicitDialog,
    }, baseControls),
    status: 'discovered',
    first_seen_at: ctx.stamp,
    last_seen_at: ctx.stamp,
    metadata: buildBaseMetadata(ctx.stateCtx, discoveryPayload),
  };

  const pages = [basePage];
  const transitions = [];
  for (const [dlgPageId, dlgLabel] of dialogInfoMap.entries()) {
    if (dlgPageId === ctx.basePageId) continue;
    pages.push(buildDialogPageRecord(ctx, dlgPageId, dlgLabel, controls));
    transitions.push({ from_page_id: ctx.basePageId, to_page_id: dlgPageId, action: 'open_dialog', label: dlgLabel });
  }
  return { basePage, pages, transitions };
}

function finalizeDedupedControl(ctrl) {
  const meta = isPlainObject(ctrl.constraints?.type) ? ctrl.constraints : ctrl.constraints_meta;
  const unwrapped = unwrapConstraints(meta, { inputType: ctrl.input_type });
  return {
    ...ctrl,
    constraints: unwrapped,
    constraint_sources: extractConstraintSources(meta),
    constraints_meta: meta,
    ...(Array.isArray(unwrapped.options) ? { options: unwrapped.options } : {}),
  };
}

export function extractFromDiscovery(projectId, discoveryPayload = {}, opts = {}) {
  const cleanProjectId = validateDiscoveryInput(projectId, discoveryPayload);
  const stamp = opts.timestamp || now();
  const source = normalizeConstraintSource(opts.source, 'dom');
  const sampleUrl = String(opts.url || discoveryPayload.url || '').trim();
  const routePattern = normalizeRoutePattern(sampleUrl || '/');
  const moduleName = String(opts.module || '').trim();
  const title = String(opts.title || discoveryPayload.title || '').trim();
  const stateCtx = resolvePageStateContext(discoveryPayload, opts);
  const basePageId = opts.pageId || canonicalizePageId(routePattern, moduleName, {
    activeTab: stateCtx.activeTab,
    businessState: stateCtx.businessState,
    ...(stateCtx.explicitDialog ? { dialog: stateCtx.explicitDialog } : {}),
  });

  const ctx = {
    projectId: cleanProjectId,
    stamp,
    source,
    sampleUrl,
    routePattern,
    moduleName,
    title,
    stateCtx,
    basePageId,
    explicitPageId: Boolean(opts.pageId),
  };

  const rawControls = collectRawControls(discoveryPayload);
  const extractedControls = [];
  const dialogInfoMap = new Map();

  for (const ctrl of rawControls) {
    const built = buildSingleExtractedControl(ctrl, ctx);
    if (!built) continue;
    extractedControls.push(built.control);
    if (built.dialogLabel && built.targetPageId !== basePageId) {
      dialogInfoMap.set(built.targetPageId, built.dialogLabel);
    }
  }

  const controls = deduplicateControls(extractedControls, mergeConstraints).map(finalizeDedupedControl);
  const featureMap = new Map();
  for (const ctrl of controls) {
    registerFeatureForControl(featureMap, ctrl, moduleName, stamp);
  }
  const features = [...featureMap.values()];
  const { basePage, pages, transitions } = buildPageObjects(ctx, controls, dialogInfoMap, discoveryPayload);

  return { page: basePage, pages, features, controls, transitions };
}

function upsertPageRow(connection, page) {
  const existing = connection.prepare(
    'SELECT first_seen_at, title, module, metadata FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(page.project_id, page.page_id);
  const existingMeta = parseInventoryJson(existing?.metadata, {}, `page:${page.page_id}:metadata`);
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
  return hydratePage(connection.prepare(
    'SELECT * FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(page.project_id, page.page_id));
}

function upsertFeatureRow(connection, feature) {
  const existing = connection.prepare(
    'SELECT first_seen_at, status, source, constraints_json, module FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(feature.project_id, feature.feature_id);
  const firstSeen = existing?.first_seen_at || feature.first_seen_at;
  const status = existing?.status && existing.status !== 'pending' ? existing.status : feature.status;
  const moduleName = feature.module || existing?.module || '';
  const incomingMeta = feature.constraints_meta || feature.constraints;
  const mergedConstraints = existing
    ? mergeConstraints(parseInventoryJson(existing.constraints_json, {}, `feature:${feature.feature_id}:constraints`), incomingMeta)
    : incomingMeta;
  const mergedSource = existing ? pickHigherConstraintSource(existing.source, feature.source) : feature.source;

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
    mergedSource,
    JSON.stringify(mergedConstraints),
    firstSeen,
    feature.last_seen_at,
  );
  return hydrateFeature(connection.prepare(
    'SELECT * FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(feature.project_id, feature.feature_id));
}

function upsertAutoTransition(connection, projectId, transition, stamp) {
  const key = `${transition.from_page_id}|${transition.to_page_id}||${transition.action}|${transition.label}`;
  const transitionId = `trn-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
  connection.prepare(`
    INSERT INTO inventory_transitions (
      project_id, transition_id, from_page_id, to_page_id, trigger_control_id,
      action, label, condition_json, observed_count, last_seen_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, '{}', 1, ?)
    ON CONFLICT(project_id, transition_id) DO UPDATE SET
      observed_count = inventory_transitions.observed_count + 1,
      last_seen_at = excluded.last_seen_at
  `).run(projectId, transitionId, transition.from_page_id, transition.to_page_id, transition.action, transition.label, stamp);
}

function pruneRemovedPageEntities(connection, projectId, pageIds, keptControlIds) {
  for (const pageId of pageIds) {
    const existingControls = connection.prepare(
      'SELECT control_id FROM inventory_controls WHERE project_id = ? AND page_id = ?',
    ).all(projectId, pageId);
    for (const row of existingControls) {
      if (!keptControlIds.has(row.control_id)) {
        connection.prepare('DELETE FROM inventory_controls WHERE project_id = ? AND control_id = ?').run(projectId, row.control_id);
      }
    }
    connection.prepare(`
      DELETE FROM inventory_features
      WHERE project_id = ? AND page_id = ? AND status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM inventory_controls c
          WHERE c.project_id = inventory_features.project_id AND c.feature_id = inventory_features.feature_id
        )
    `).run(projectId, pageId);
  }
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
  const cleanProjectId = validateDiscoveryInput(projectId, discoveryPayload);
  const root = opts.root || workspace();
  init(root);

  const stamp = opts.timestamp || now();
  const source = normalizeConstraintSource(opts.source, 'dom');
  const batch = discoveryPayload.pages;
  if (batch !== undefined && (!Array.isArray(batch) || !batch.length || ARRAY_BUCKETS.some(key => discoveryPayload[key]?.length))) {
    throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'Provide a non-empty pages array with controls inside each page.');
  }
  const inputs = (batch ?? [discoveryPayload]).map(payload => {
    if (batch && (typeof payload?.url !== 'string' || !payload.url.trim() || payload.pages !== undefined)) {
      throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'Each page needs its own URL and cannot contain nested pages.');
    }
    const options = batch ? { ...opts, url: payload.url, title: payload.title, module: payload.module ?? opts.module } : opts;
    return {
      extracted: extractFromDiscovery(cleanProjectId, payload, { ...options, timestamp: stamp, source }),
      provenance: String(options.provenance || options.url || payload.url || 'dom-discover'),
    };
  });
  return withConnection((connection) => transaction(connection, () => {
    const result = { project_id: cleanProjectId, pages: [], features: [], controls: [] };
    for (const { extracted, provenance } of inputs) {
      const rows = persistDiscovery(connection, cleanProjectId, extracted, opts, stamp, source, provenance);
      for (const key of ['pages', 'features', 'controls']) result[key].push(...rows[key]);
    }
    const counts = { pages: result.pages.length, features: result.features.length, controls: result.controls.length };
    return { ...result, page: result.pages[0], counts };
  }), { root });
}

function persistDiscovery(connection, cleanProjectId, extracted, opts, stamp, source, provenance) {
  const pages = extracted.pages.map((p) => upsertPageRow(connection, p));
  const features = extracted.features.map((feat) => upsertFeatureRow(connection, feat));
  const controls = extracted.controls.map((ctrl) => persistControlRow(connection, cleanProjectId, ctrl, stamp));
  for (const trn of extracted.transitions) {
    upsertAutoTransition(connection, cleanProjectId, trn, stamp);
  }
  if (opts.pruneRemoved === true) {
    const pageIds = pages.map((p) => p.page_id);
    const keptIds = new Set(controls.map((c) => c.control_id));
    pruneRemovedPageEntities(connection, cleanProjectId, pageIds, keptIds);
  }
  const primaryPage = pages[0];
  const counts = { pages: pages.length, features: features.length, controls: controls.length };
  recordProvenance(connection, cleanProjectId, primaryPage.page_id, source, provenance, stamp, counts);
  return { pages, features, controls };
}
