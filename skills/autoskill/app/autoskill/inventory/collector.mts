// Ingest Playwright DOM discovery payloads into SQLite feature inventory tables incrementally.
import { textOrEmpty } from '../core/text.mts';
import { init, now, transaction, withConnection } from '../database.mts';
import { isRecord, shortSha256 } from '../files.mts';
import { workspace } from '../paths.mts';
import { hydrateFeature, hydratePage, parseInventoryJson, persistControlRow } from './catalog.mts';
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
} from './constraints.mts';
import {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  deduplicateControls,
  normalizeRoutePattern,
} from './deduplicate.mts';
import { requireProjectId, transitionId as makeTransitionId } from './shared.mts';
import {
  NODE_KINDS,
  findReusableStateNode,
  isAuthRoutePattern,
  normalizeEntryActions,
  normalizeNodeKind,
  wouldCreateParentCycle,
  type EntryAction,
  type NodeKind,
} from './state-tree.mts';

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
const ARRAY_BUCKETS = ['visible_controls', 'hover_revealed', 'file_inputs', 'tabs_and_menus', 'dialogs'] as const;

type DbRow = Record<string, unknown>;

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteConnectionLike {
  prepare(sql: string): SqliteStatement;
}

export interface DiscoveryOptions {
  root?: string;
  timestamp?: string;
  source?: string;
  url?: string;
  title?: string;
  module?: string;
  pageId?: string;
  nodeKind?: string;
  parentPageId?: string;
  entryActions?: unknown[];
  activeTab?: unknown;
  businessState?: unknown;
  dialog?: unknown;
  provenance?: unknown;
  pruneRemoved?: boolean;
}

interface PageStateContext {
  activeTab: string;
  businessState: string;
  explicitDialog: string;
  openDialogs: DbRow[];
  defaultDialogLabel: string;
}

interface ExtractionContext {
  projectId: string;
  stamp: string;
  source: string;
  sampleUrl: string;
  routePattern: string;
  moduleName: string;
  title: string;
  stateCtx: PageStateContext;
  basePageId: string;
  explicitPageId: boolean;
  nodeKind: NodeKind;
  parentPageId: string;
  entryActions: EntryAction[];
}

interface RawControlIdentity {
  hasAny: boolean;
  label: string;
  name: string;
  field: string;
  role: string;
  tag: string;
  selector: string;
  clickTarget: string;
}

interface AutoTransition {
  from_page_id: string;
  to_page_id: string;
  action: string;
  label: string;
}

interface ExtractedDiscovery {
  page: DbRow;
  pages: DbRow[];
  features: DbRow[];
  controls: DbRow[];
  transitions: AutoTransition[];
}

function validateDiscoveryInput(projectId: unknown, discoveryPayload: unknown): string {
  const cleanProjectId = requireProjectId(projectId);
  if (!isRecord(discoveryPayload)) {
    throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'discoveryPayload must be a plain object');
  }
  const payload = discoveryPayload as DbRow;
  for (const bucket of ARRAY_BUCKETS) {
    const val = payload[bucket];
    if (val !== undefined && !Array.isArray(val)) {
      throw new InventoryError('INVALID_DISCOVERY_BUCKET', `discoveryPayload.${bucket} must be an array`, {
        bucket,
      });
    }
  }
  return cleanProjectId;
}

function inferCategory(control: DbRow): string {
  const role = String(control.role || control.tag || '').toLowerCase();
  const controlKind = String(control.control_kind || '');
  if (control.input_type === 'file' || controlKind === 'file' || role === 'file') return 'upload';
  if (INPUT_ROLES.has(role) || FORM_CONTROL_KINDS.has(controlKind)) return 'form_input';
  if (role === 'tab' || role === 'menuitem') return 'navigation';
  if (control.in_dialog) return 'dialog_action';
  return 'functional';
}

function validateRawControlEntry(entry: unknown, bucket: string, index: number): asserts entry is DbRow {
  if (!isRecord(entry)) {
    throw new InventoryError('INVALID_CONTROL_ENTRY', `${bucket}[${index}] must be a plain object`, {
      bucket,
      index,
    });
  }
  const rec = entry as DbRow;
  if (rec.constraints !== undefined && rec.constraints !== null && !isRecord(rec.constraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', `${bucket}[${index}].constraints must be a plain object`, {
      bucket,
      index,
    });
  }
}

function normalizeFileInputEntry(fileInput: DbRow): DbRow {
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

function appendValidatedBucket(
  raw: DbRow[],
  list: unknown,
  bucketName: string,
  mapFn: ((item: DbRow) => DbRow) | null,
): void {
  if (!Array.isArray(list)) return;
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    validateRawControlEntry(item, bucketName, idx);
    raw.push(mapFn ? mapFn(item) : item);
  }
}

function collectRawControls(payload: DbRow): DbRow[] {
  const raw: DbRow[] = [];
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

function computeStateHash(
  routePattern: string,
  stateContext: { activeTab?: string; businessState?: string; dialog?: string },
  controls: DbRow[],
): string {
  const stateTag = [
    stateContext.activeTab ? `tab:${stateContext.activeTab}` : '',
    stateContext.businessState ? `state:${stateContext.businessState}` : '',
    stateContext.dialog ? `dlg:${stateContext.dialog}` : '',
  ].filter(Boolean).join('|');
  const sig = controls
    .map((ctrl) => `${textOrEmpty(ctrl.control_id)}|${textOrEmpty(ctrl.role)}|${textOrEmpty(ctrl.input_type)}|${textOrEmpty(ctrl.label)}|${textOrEmpty(ctrl.selector)}`)
    .sort()
    .join('\n');
  return shortSha256(`${routePattern}|${stateTag}\n${sig}`, 16);
}

function resolvePageStateContext(discoveryPayload: DbRow, opts: DiscoveryOptions): PageStateContext {
  const activeTab = textOrEmpty(opts.activeTab ?? discoveryPayload.active_tab).trim();
  const businessState = textOrEmpty(opts.businessState ?? discoveryPayload.business_state).trim();
  const explicitDialog = textOrEmpty(opts.dialog ?? discoveryPayload.dialog).trim();
  const openDialogs = Array.isArray(discoveryPayload.dialogs) ? (discoveryPayload.dialogs as DbRow[]) : [];
  const defaultDialogLabel = String(openDialogs[0]?.label || openDialogs[0]?.selector || '').trim();
  return { activeTab, businessState, explicitDialog, openDialogs, defaultDialogLabel };
}

function extractRawIdentity(ctrl: DbRow): RawControlIdentity {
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

function resolveControlDialogTarget(ctrl: DbRow, ctx: ExtractionContext) {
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

function resolveFeatureIdForControl(
  ctrl: DbRow,
  ident: RawControlIdentity,
  inGlobalNav: boolean,
  moduleName: string,
  targetPageId: string,
): string {
  const explicit = String(ctrl.feature_id || '').trim();
  if (explicit || inGlobalNav) return explicit;
  const seed = ident.field || ident.label;
  return seed ? canonicalizeFeatureId(moduleName, seed, targetPageId) : '';
}

function normalizeScopePathValue(value: unknown): string | null {
  if (Array.isArray(value)) {
    const joined = value.map((part) => String(part ?? '').trim()).filter(Boolean).join(' >> ');
    return joined || null;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

function buildSingleExtractedControl(
  ctrl: DbRow,
  ctx: ExtractionContext,
): { control: DbRow; dialogLabel: string; targetPageId: string } | null {
  const ident = extractRawIdentity(ctrl);
  if (!ident.hasAny) return null;

  const ctrlSource = normalizeConstraintSource(ctrl.source, ctx.source);
  const inGlobalNav = Boolean(ctrl.in_global_nav);
  const { inDialog, dialogLabel, targetPageId } = resolveControlDialogTarget(ctrl, ctx);
  const framePath = normalizeScopePathValue(ctrl.frame_path);
  const frameSelector = normalizeScopePathValue(ctrl.frame_selector);
  const shadowPath = normalizeScopePathValue(ctrl.shadow_path);
  const constraintsMeta = extractControlConstraints(ctrl, ctrlSource);
  const inputType = deriveInputType(ctrl, constraintsMeta);
  const constraints = unwrapConstraints(constraintsMeta, { inputType }) as DbRow;
  const controlKind = inferControlKind({ ...ctrl, ...ident, input_type: inputType }, constraints);
  const locator = buildControlLocator({
    ...ctrl,
    ...ident,
    click_target: ident.clickTarget,
    ...(framePath ? { frame_path: framePath } : {}),
    ...(frameSelector ? { frame_selector: frameSelector } : {}),
    ...(shadowPath ? { shadow_path: shadowPath } : {}),
  });
  const controlId = String(ctrl.control_id || canonicalizeControlId(targetPageId, {
    ...ident,
    input_type: inputType,
    in_dialog: inDialog,
    dialog_label: dialogLabel,
    click_target: ident.clickTarget,
    ...(framePath ? { frame_path: framePath } : {}),
    ...(frameSelector ? { frame_selector: frameSelector } : {}),
    ...(shadowPath ? { shadow_path: shadowPath } : {}),
  }));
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
      ...(framePath ? { frame_path: framePath } : {}),
      ...(frameSelector ? { frame_selector: frameSelector } : {}),
      ...(shadowPath ? { shadow_path: shadowPath } : {}),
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

function registerFeatureForControl(featureMap: Map<string, DbRow>, control: DbRow, moduleName: string, stamp: string): void {
  const featureId = String(control.feature_id || '');
  if (!featureId || control.in_global_nav) return;
  const featureDisplayName = String(control.label || control.name || control.field || featureId);
  const existing = featureMap.get(featureId);
  if (existing) {
    const mergedMeta = mergeConstraints(existing.constraints_meta, control.constraints_meta);
    existing.constraints_meta = mergedMeta;
    existing.constraints = unwrapConstraints(mergedMeta);
    existing.constraint_sources = extractConstraintSources(mergedMeta);
    existing.source = pickHigherConstraintSource(existing.source, control.source);
    return;
  }
  featureMap.set(featureId, {
    project_id: control.project_id,
    feature_id: featureId,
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

function resolveBaseStateKind(stateCtx: PageStateContext): string {
  if (stateCtx.explicitDialog) return 'dialog';
  if (stateCtx.businessState) return 'business_state';
  if (stateCtx.activeTab) return 'tab';
  return 'page';
}

function inferInteractionProfile(controls: DbRow[], discoveryPayload: DbRow): string {
  if (typeof discoveryPayload.interaction_profile === 'string' && discoveryPayload.interaction_profile.trim()) {
    return discoveryPayload.interaction_profile.trim();
  }
  const hasFormInput = controls.some((c) => {
    const kind = String(c.control_kind || '').toLowerCase();
    const role = String(c.role || '').toLowerCase();
    return ['input', 'textbox', 'textarea', 'select', 'combobox', 'number', 'date', 'file', 'checkbox', 'radio', 'switch'].includes(kind)
      || ['textbox', 'spinbutton', 'combobox', 'checkbox', 'radio', 'switch'].includes(role);
  });
  const hasSubmit = controls.some((c) => {
    const kind = String(c.control_kind || '').toLowerCase();
    const role = String(c.role || '').toLowerCase();
    const type = String(c.input_type || '').toLowerCase();
    const label = String(c.label || '').toLowerCase();
    return type === 'submit'
      || ((kind === 'button' || role === 'button') && /(submit|save|confirm|login|sign\s*in|提交|保存|确认|登录)/i.test(label));
  });
  if (hasFormInput && hasSubmit) return 'form_workflow';
  const activeCount = controls.filter((c) => c.in_global_nav !== true && String(c.control_kind || '').toLowerCase() !== 'display').length;
  if (hasFormInput || activeCount >= 2) return 'stateful_widget';
  return 'static_or_blank';
}

function buildBaseMetadata(stateCtx: PageStateContext, discoveryPayload: DbRow, baseControls: DbRow[] = []): DbRow {
  const meta: DbRow = {
    state_kind: resolveBaseStateKind(stateCtx),
    interaction_profile: inferInteractionProfile(baseControls, discoveryPayload),
    dialogs: stateCtx.openDialogs,
    iframes_count: Array.isArray(discoveryPayload.iframes) ? discoveryPayload.iframes.length : 0,
    shadow_roots: Number(discoveryPayload.shadow_roots || 0),
  };
  if (stateCtx.activeTab) meta.active_tab = stateCtx.activeTab;
  if (stateCtx.businessState) meta.business_state = stateCtx.businessState;
  if (stateCtx.explicitDialog) meta.dialog_label = stateCtx.explicitDialog;
  return meta;
}

function buildDialogPageRecord(ctx: ExtractionContext, dlgPageId: string, dlgLabel: string, controls: DbRow[]): DbRow {
  const { projectId, basePageId, routePattern, sampleUrl, title, moduleName, stamp, stateCtx } = ctx;
  const dlgControls = controls.filter((c) => c.page_id === dlgPageId);
  const pageTitle = dlgLabel && title ? `${title} - ${dlgLabel}` : (dlgLabel || title);
  const isDrawer = /抽屉|drawer/i.test(dlgLabel);
  const nodeKind = isDrawer ? NODE_KINDS.DRAWER : NODE_KINDS.MODAL;
  const matchedOpen = stateCtx.openDialogs.find((d) => String(d.trigger || d.label || '').trim() === dlgLabel);
  const triggerSel = textOrEmpty(matchedOpen?.trigger_selector ?? matchedOpen?.selector).trim();
  const entryActions = normalizeEntryActions(
    matchedOpen?.entry_actions ?? (triggerSel || dlgLabel
      ? [{ action: 'click', locator: triggerSel || dlgLabel, display_name: dlgLabel || triggerSel }]
      : []),
  );
  const meta: DbRow = { state_kind: 'dialog', node_kind: nodeKind, dialog_label: dlgLabel, parent_page_id: basePageId };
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
    node_kind: nodeKind,
    parent_page_id: basePageId,
    entry_actions: entryActions,
    first_seen_at: stamp,
    last_seen_at: stamp,
    metadata: meta,
  };
}

function buildPageObjects(
  ctx: ExtractionContext,
  controls: DbRow[],
  dialogInfoMap: Map<string, string>,
  discoveryPayload: DbRow,
): { basePage: DbRow; pages: DbRow[]; transitions: AutoTransition[] } {
  const baseControls = controls.filter((c) => c.page_id === ctx.basePageId);
  const basePage: DbRow = {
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
    node_kind: ctx.nodeKind,
    parent_page_id: ctx.parentPageId,
    entry_actions: ctx.entryActions,
    first_seen_at: ctx.stamp,
    last_seen_at: ctx.stamp,
    metadata: buildBaseMetadata(ctx.stateCtx, discoveryPayload, baseControls),
  };

  const pages: DbRow[] = [basePage];
  const transitions: AutoTransition[] = [];
  if (ctx.parentPageId && ctx.parentPageId !== ctx.basePageId) {
    const firstAct = ctx.entryActions[0];
    transitions.push({
      from_page_id: ctx.parentPageId,
      to_page_id: ctx.basePageId,
      action: firstAct?.action || 'navigate',
      label: firstAct?.display_name || ctx.title || ctx.routePattern,
    });
  }
  for (const [dlgPageId, dlgLabel] of dialogInfoMap.entries()) {
    if (dlgPageId === ctx.basePageId) continue;
    pages.push(buildDialogPageRecord(ctx, dlgPageId, dlgLabel, controls));
    transitions.push({ from_page_id: ctx.basePageId, to_page_id: dlgPageId, action: 'open_dialog', label: dlgLabel });
  }
  return { basePage, pages, transitions };
}

function finalizeDedupedControl(ctrl: DbRow): DbRow {
  const rawConstraints = ctrl.constraints && typeof ctrl.constraints === 'object'
    ? (ctrl.constraints as DbRow)
    : null;
  const meta = rawConstraints && isRecord(rawConstraints.type) ? rawConstraints : ctrl.constraints_meta;
  const unwrapped = unwrapConstraints(meta, { inputType: String(ctrl.input_type || '') }) as DbRow;
  return {
    ...ctrl,
    constraints: unwrapped,
    constraint_sources: extractConstraintSources(meta),
    constraints_meta: meta,
    ...(Array.isArray(unwrapped.options) ? { options: unwrapped.options } : {}),
  };
}

export function extractFromDiscovery(
  projectId: unknown,
  discoveryPayload: DbRow = {},
  opts: DiscoveryOptions = {},
): ExtractedDiscovery {
  const cleanProjectId = validateDiscoveryInput(projectId, discoveryPayload);
  const stamp = opts.timestamp || String(now());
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

  const inferredKind: NodeKind = stateCtx.explicitDialog
    ? (/抽屉|drawer/i.test(stateCtx.explicitDialog) ? NODE_KINDS.DRAWER : NODE_KINDS.MODAL)
    : (stateCtx.activeTab
      ? NODE_KINDS.TAB
      : (isAuthRoutePattern(routePattern) ? NODE_KINDS.AUTH : NODE_KINDS.PAGE));
  const nodeKind = normalizeNodeKind(opts.nodeKind ?? discoveryPayload.node_kind, inferredKind);
  const parentPageId = textOrEmpty(opts.parentPageId ?? discoveryPayload.parent_page_id).trim();
  const entryActions = normalizeEntryActions(opts.entryActions ?? discoveryPayload.entry_actions);

  const ctx: ExtractionContext = {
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
    nodeKind,
    parentPageId,
    entryActions,
  };

  const rawControls = collectRawControls(discoveryPayload);
  const extractedControls: DbRow[] = [];
  const dialogInfoMap = new Map<string, string>();

  for (const ctrl of rawControls) {
    const built = buildSingleExtractedControl(ctrl, ctx);
    if (!built) continue;
    extractedControls.push(built.control);
    if (built.dialogLabel && built.targetPageId !== basePageId) {
      dialogInfoMap.set(built.targetPageId, built.dialogLabel);
    }
  }

  const controls = deduplicateControls(extractedControls, mergeConstraints).map((c) => finalizeDedupedControl(c as DbRow));
  const featureMap = new Map<string, DbRow>();
  for (const ctrl of controls) {
    registerFeatureForControl(featureMap, ctrl, moduleName, stamp);
  }
  const features = [...featureMap.values()];
  const { basePage, pages, transitions } = buildPageObjects(ctx, controls, dialogInfoMap, discoveryPayload);

  return { page: basePage, pages, features, controls, transitions };
}

function upsertPageRow(connection: SqliteConnectionLike, page: DbRow): DbRow | null {
  const projectId = textOrEmpty(page.project_id);
  const nodeKind = normalizeNodeKind(page.node_kind, NODE_KINDS.PAGE);
  const stateHash = textOrEmpty(page.state_hash);
  const routePattern = textOrEmpty(page.route_pattern);
  const rawPageId = textOrEmpty(page.page_id);
  const existingById = connection.prepare(
    'SELECT first_seen_at, title, module, metadata, node_kind, parent_page_id, entry_actions_json FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(projectId, rawPageId) as DbRow | undefined;
  const reusedId = !existingById && stateHash
    ? findReusableStateNode(connection, projectId, routePattern, nodeKind, stateHash)
    : null;
  const effectivePageId = reusedId || rawPageId;
  const existing = reusedId
    ? (connection.prepare(
      'SELECT first_seen_at, title, module, metadata, node_kind, parent_page_id, entry_actions_json FROM inventory_pages WHERE project_id = ? AND page_id = ?',
    ).get(projectId, effectivePageId) as DbRow | undefined)
    : existingById;
  const existingMeta = parseInventoryJson(existing?.metadata, {}, `page:${effectivePageId}:metadata`) as DbRow;
  const pageMeta = (page.metadata && typeof page.metadata === 'object' ? page.metadata : {}) as DbRow;
  const mergedMeta = { ...existingMeta, ...pageMeta };
  const firstSeen = existing?.first_seen_at || page.first_seen_at;
  const title = page.title || existing?.title || '';
  const moduleName = page.module || existing?.module || '';
  const incomingParent = textOrEmpty(page.parent_page_id).trim();
  const existingParent = textOrEmpty(existing?.parent_page_id).trim();
  const safeParent = incomingParent && !wouldCreateParentCycle(connection, projectId, effectivePageId, incomingParent)
    ? incomingParent
    : existingParent;
  const incomingActions = normalizeEntryActions(page.entry_actions ?? page.entry_actions_json);
  const finalActions = incomingActions.length > 0
    ? incomingActions
    : normalizeEntryActions(existing?.entry_actions_json);
  const finalNodeKind = page.node_kind !== undefined
    ? nodeKind
    : normalizeNodeKind(existing?.node_kind, nodeKind);

  connection.prepare(`
    INSERT INTO inventory_pages (
      project_id, page_id, route_pattern, sample_url, title, module,
      state_hash, status, node_kind, parent_page_id, entry_actions_json,
      first_seen_at, last_seen_at, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, page_id) DO UPDATE SET
      route_pattern = excluded.route_pattern,
      sample_url = CASE WHEN excluded.sample_url != '' THEN excluded.sample_url ELSE inventory_pages.sample_url END,
      title = excluded.title,
      module = excluded.module,
      state_hash = excluded.state_hash,
      status = excluded.status,
      node_kind = excluded.node_kind,
      parent_page_id = CASE WHEN excluded.parent_page_id != '' THEN excluded.parent_page_id ELSE inventory_pages.parent_page_id END,
      entry_actions_json = CASE WHEN excluded.entry_actions_json != '[]' THEN excluded.entry_actions_json ELSE inventory_pages.entry_actions_json END,
      last_seen_at = excluded.last_seen_at,
      metadata = excluded.metadata
  `).run(
    projectId,
    effectivePageId,
    routePattern,
    page.sample_url,
    title,
    moduleName,
    stateHash,
    page.status,
    finalNodeKind,
    safeParent,
    JSON.stringify(finalActions),
    firstSeen,
    page.last_seen_at,
    JSON.stringify(mergedMeta),
  );
  return hydratePage(connection.prepare(
    'SELECT * FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  ).get(projectId, effectivePageId) as DbRow | undefined);
}

function upsertFeatureRow(connection: SqliteConnectionLike, feature: DbRow): DbRow | null {
  const existing = connection.prepare(
    'SELECT first_seen_at, status, source, constraints_json, module FROM inventory_features WHERE project_id = ? AND feature_id = ?',
  ).get(feature.project_id, feature.feature_id) as DbRow | undefined;
  const firstSeen = existing?.first_seen_at || feature.first_seen_at;
  const status = existing?.status && existing.status !== 'pending' ? existing.status : feature.status;
  const moduleName = feature.module || existing?.module || '';
  const incomingMeta = feature.constraints_meta || feature.constraints;
  const mergedConstraints = existing
    ? mergeConstraints(parseInventoryJson(existing.constraints_json, {}, `feature:${textOrEmpty(feature.feature_id)}:constraints`), incomingMeta)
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
  ).get(feature.project_id, feature.feature_id) as DbRow | undefined);
}

function upsertAutoTransition(
  connection: SqliteConnectionLike,
  projectId: string,
  transition: AutoTransition,
  stamp: string,
): void {
  const key = `${transition.from_page_id}|${transition.to_page_id}||${transition.action}|${transition.label}`;
  const transitionId = makeTransitionId(key);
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

function pruneRemovedPageEntities(
  connection: SqliteConnectionLike,
  projectId: string,
  pageIds: string[],
  keptControlIds: Set<string>,
): void {
  for (const pageId of pageIds) {
    const existingControls = connection.prepare(
      'SELECT control_id FROM inventory_controls WHERE project_id = ? AND page_id = ?',
    ).all(projectId, pageId) as DbRow[];
    for (const row of existingControls) {
      const controlId = textOrEmpty(row.control_id);
      if (!keptControlIds.has(controlId)) {
        connection.prepare('DELETE FROM inventory_controls WHERE project_id = ? AND control_id = ?').run(projectId, controlId);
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

function recordProvenance(
  connection: SqliteConnectionLike,
  projectId: string,
  pageId: string,
  sourceType: string,
  provenance: string,
  stamp: string,
  counts: { pages: number; features: number; controls: number },
): void {
  const sourceKey = shortSha256(`${projectId}|page|${pageId}|${sourceType}|${provenance}`, 12);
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

export function ingestDiscovery(projectId: unknown, discoveryPayload: DbRow, opts: DiscoveryOptions = {}) {
  const cleanProjectId = validateDiscoveryInput(projectId, discoveryPayload);
  const root = opts.root || workspace();
  init(root);

  const stamp = opts.timestamp || String(now());
  const source = normalizeConstraintSource(opts.source, 'dom');
  const batch = discoveryPayload.pages;
  if (batch !== undefined && (!Array.isArray(batch) || !batch.length || ARRAY_BUCKETS.some((key) => {
    const val = discoveryPayload[key];
    return Array.isArray(val) && val.length > 0;
  }))) {
    throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'Provide a non-empty pages array with controls inside each page.');
  }
  const pagePayloads: DbRow[] = Array.isArray(batch) ? (batch as DbRow[]) : [discoveryPayload];
  const inputs = pagePayloads.map((payload) => {
    if (batch && (typeof payload?.url !== 'string' || !payload.url.trim() || payload.pages !== undefined)) {
      throw new InventoryError('INVALID_DISCOVERY_PAYLOAD', 'Each page needs its own URL and cannot contain nested pages.');
    }
    const options: DiscoveryOptions = batch
      ? {
        ...opts,
        url: typeof payload.url === 'string' ? payload.url : opts.url,
        title: typeof payload.title === 'string' ? payload.title : opts.title,
        module: typeof payload.module === 'string' ? payload.module : opts.module,
        ...(typeof payload.node_kind === 'string' ? { nodeKind: payload.node_kind } : {}),
        ...(typeof payload.parent_page_id === 'string' ? { parentPageId: payload.parent_page_id } : {}),
        ...(Array.isArray(payload.entry_actions) ? { entryActions: payload.entry_actions } : {}),
        ...(payload.active_tab !== undefined ? { activeTab: payload.active_tab } : {}),
      }
      : opts;
    return {
      extracted: extractFromDiscovery(cleanProjectId, payload, { ...options, timestamp: stamp, source }),
      provenance: String(options.provenance || options.url || payload.url || 'dom-discover'),
    };
  });
  return withConnection((connection) => transaction(connection, () => {
    const result: { project_id: string; pages: DbRow[]; features: DbRow[]; controls: DbRow[] } = {
      project_id: cleanProjectId,
      pages: [],
      features: [],
      controls: [],
    };
    for (const { extracted, provenance } of inputs) {
      const persisted = persistDiscovery(connection, cleanProjectId, extracted, opts, stamp, source, provenance);
      result.pages.push(...persisted.pages);
      result.features.push(...persisted.features);
      result.controls.push(...persisted.controls);
    }
    const counts = { pages: result.pages.length, features: result.features.length, controls: result.controls.length };
    return { ...result, page: result.pages[0], counts };
  }), { root });
}

function persistDiscovery(
  connection: SqliteConnectionLike,
  cleanProjectId: string,
  extracted: ExtractedDiscovery,
  opts: DiscoveryOptions,
  stamp: string,
  source: string,
  provenance: string,
): { pages: DbRow[]; features: DbRow[]; controls: DbRow[] } {
  const pageIdRemap = new Map<string, string>();
  const pages: DbRow[] = [];
  for (const rawPage of extracted.pages) {
    const requestedId = textOrEmpty(rawPage.page_id);
    const parentRaw = textOrEmpty(rawPage.parent_page_id);
    const normalizedPage = parentRaw && pageIdRemap.has(parentRaw)
      ? { ...rawPage, parent_page_id: pageIdRemap.get(parentRaw) }
      : rawPage;
    const saved = upsertPageRow(connection, normalizedPage);
    if (!saved) continue;
    const savedId = textOrEmpty(saved.page_id);
    if (requestedId && savedId && requestedId !== savedId) {
      pageIdRemap.set(requestedId, savedId);
    }
    pages.push(saved);
  }
  const remapId = (id: unknown): string => {
    const raw = textOrEmpty(id);
    return pageIdRemap.get(raw) ?? raw;
  };
  const features = extracted.features
    .map((feat) => upsertFeatureRow(connection, { ...feat, page_id: remapId(feat.page_id) }))
    .filter((f): f is DbRow => f !== null);
  const controls = extracted.controls
    .map((ctrl) => persistControlRow(
      connection as Parameters<typeof persistControlRow>[0],
      cleanProjectId,
      { ...ctrl, page_id: remapId(ctrl.page_id) },
      stamp,
    ))
    .filter((c): c is DbRow => c !== null);
  for (const trn of extracted.transitions) {
    const fromId = remapId(trn.from_page_id);
    const toId = remapId(trn.to_page_id);
    if (fromId && toId && fromId !== toId) {
      upsertAutoTransition(connection, cleanProjectId, { ...trn, from_page_id: fromId, to_page_id: toId }, stamp);
    }
  }
  if (opts.pruneRemoved === true) {
    const pageIds = pages.map((p) => textOrEmpty(p.page_id));
    const keptIds = new Set(controls.map((c) => textOrEmpty(c.control_id)));
    pruneRemovedPageEntities(connection, cleanProjectId, pageIds, keptIds);
  }
  const primaryPage = pages[0];
  const counts = { pages: pages.length, features: features.length, controls: controls.length };
  if (primaryPage) {
    recordProvenance(connection, cleanProjectId, textOrEmpty(primaryPage.page_id), source, provenance, stamp, counts);
  }
  return { pages, features, controls };
}
