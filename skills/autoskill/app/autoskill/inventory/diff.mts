// Compute inventory diffs (added/modified/removed pages, features, controls, constraint changes) and persist revisions.
import { textOrEmpty } from '../core/text.mts';
import { init, newId, now, one, withConnection } from '../database.mts';
import { shortSha256, stableJson } from '../files.mts';
import { workspace } from '../paths.mts';
import { getInventory, parseInventoryJson } from './catalog.mts';
import { InventoryError, normalizeConstraintSource, unwrapConstraints } from './constraints.mts';

interface SqliteStatement {
  run(...params: unknown[]): unknown;
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

interface DigestMaps {
  pages: Record<string, string>;
  features: Record<string, string>;
  controls: Record<string, string>;
}

interface EntityDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

interface ConstraintDelta {
  key: string;
  before: unknown;
  after: unknown;
  before_source: string | null;
  after_source: string | null;
}

interface ControlConstraintChange {
  control_id: string;
  field: string;
  changes: ConstraintDelta[];
}

export interface InventorySnapshotLike {
  pages?: Array<Record<string, unknown>>;
  features?: Array<Record<string, unknown>>;
  controls?: Array<Record<string, unknown>>;
  digests?: DigestMaps;
  summary?: Record<string, unknown>;
}

export interface RevisionOptions {
  root?: string;
  snapshot?: InventorySnapshotLike;
  previousSnapshot?: InventorySnapshotLike;
  revisionId?: string;
  source?: string;
  timestamp?: string;
}

export interface HydratedRevision {
  project_id: string;
  revision_id: string;
  source: string;
  created_at: string;
  summary: Record<string, unknown>;
  digests: DigestMaps | null;
  controls?: Array<Record<string, unknown>> | null;
  diff: Record<string, unknown>;
}

function entityDigest(value: unknown): string {
  return shortSha256(stableJson(value), 16);
}

function pageSignature(page: Record<string, unknown>): Record<string, unknown> {
  const meta = page.metadata && typeof page.metadata === 'object'
    ? (page.metadata as Record<string, unknown>)
    : {};
  return {
    page_id: page.page_id,
    route_pattern: page.route_pattern || '',
    title: page.title || '',
    module: page.module || '',
    state_hash: page.state_hash || '',
    status: page.status || '',
    state_kind: meta.state_kind || 'page',
    active_tab: meta.active_tab || '',
    business_state: meta.business_state || '',
    dialog_label: meta.dialog_label || '',
  };
}

function featureSignature(feature: Record<string, unknown>): Record<string, unknown> {
  return {
    feature_id: feature.feature_id,
    page_id: feature.page_id || '',
    module: feature.module || '',
    name: feature.name || '',
    category: feature.category || '',
    status: feature.status || '',
    constraints: unwrapConstraints(feature.constraints_meta || feature.constraints || {}),
    constraint_sources: feature.constraint_sources || {},
  };
}

function controlSignature(control: Record<string, unknown>): Record<string, unknown> {
  return {
    control_id: control.control_id,
    page_id: control.page_id || '',
    feature_id: control.feature_id || '',
    name: control.name || '',
    label: control.label || '',
    field: control.field || '',
    role: control.role || '',
    tag: control.tag || '',
    input_type: control.input_type || '',
    control_kind: control.control_kind || '',
    selector: control.selector || '',
    constraints: unwrapConstraints(control.constraints_meta || control.constraints || {}, {
      inputType: String(control.input_type || ''),
    }),
    constraint_sources: control.constraint_sources || {},
    in_dialog: Boolean(control.in_dialog),
    in_global_nav: Boolean(control.in_global_nav),
  };
}

function indexSnapshotDigests(snapshot: InventorySnapshotLike | null | undefined): DigestMaps {
  const pages: Record<string, string> = {};
  for (const page of snapshot?.pages || []) {
    const id = typeof page?.page_id === 'string' ? page.page_id : '';
    if (id) pages[id] = entityDigest(pageSignature(page));
  }
  const features: Record<string, string> = {};
  for (const feature of snapshot?.features || []) {
    const id = typeof feature?.feature_id === 'string' ? feature.feature_id : '';
    if (id) features[id] = entityDigest(featureSignature(feature));
  }
  const controls: Record<string, string> = {};
  for (const control of snapshot?.controls || []) {
    const id = typeof control?.control_id === 'string' ? control.control_id : '';
    if (id) controls[id] = entityDigest(controlSignature(control));
  }
  return { pages, features, controls };
}

function diffDigestMaps(
  beforeMap: Record<string, string> = {},
  afterMap: Record<string, string> = {},
): EntityDiff {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [id, hash] of Object.entries(afterMap)) {
    if (!Object.hasOwn(beforeMap, id)) added.push(id);
    else if (beforeMap[id] !== hash) modified.push(id);
  }
  for (const id of Object.keys(beforeMap)) {
    if (!Object.hasOwn(afterMap, id)) removed.push(id);
  }

  added.sort();
  modified.sort();
  removed.sort();
  return { added, modified, removed };
}

function diffConstraintObjects(
  beforeCtrl: Record<string, unknown>,
  afterCtrl: Record<string, unknown>,
): ConstraintDelta[] {
  const beforeClean = unwrapConstraints(beforeCtrl?.constraints_meta || beforeCtrl?.constraints || {}, {
    inputType: String(beforeCtrl?.input_type || ''),
  }) as Record<string, unknown>;
  const afterClean = unwrapConstraints(afterCtrl?.constraints_meta || afterCtrl?.constraints || {}, {
    inputType: String(afterCtrl?.input_type || ''),
  }) as Record<string, unknown>;
  const beforeSrc = (beforeCtrl?.constraint_sources && typeof beforeCtrl.constraint_sources === 'object'
    ? beforeCtrl.constraint_sources
    : {}) as Record<string, string | null | undefined>;
  const afterSrc = (afterCtrl?.constraint_sources && typeof afterCtrl.constraint_sources === 'object'
    ? afterCtrl.constraint_sources
    : {}) as Record<string, string | null | undefined>;
  const keys = [...new Set([...Object.keys(beforeClean), ...Object.keys(afterClean)])].sort();
  const changed: ConstraintDelta[] = [];
  for (const key of keys) {
    const prevVal = beforeClean[key];
    const nextVal = afterClean[key];
    const prevSource = beforeSrc[key] || null;
    const nextSource = afterSrc[key] || null;
    if (stableJson(prevVal) !== stableJson(nextVal) || prevSource !== nextSource) {
      changed.push({
        key,
        before: prevVal,
        after: nextVal,
        before_source: prevSource,
        after_source: nextSource,
      });
    }
  }
  return changed;
}

function computeConstraintChanges(
  beforeSnapshot: InventorySnapshotLike | null | undefined,
  afterSnapshot: InventorySnapshotLike | null | undefined,
  modifiedControlIds: string[],
): ControlConstraintChange[] {
  if (!Array.isArray(beforeSnapshot?.controls) || !Array.isArray(afterSnapshot?.controls)) {
    return [];
  }
  const beforeById = new Map<string, Record<string, unknown>>(
    beforeSnapshot.controls.map((c) => [textOrEmpty(c.control_id), c]),
  );
  const afterById = new Map<string, Record<string, unknown>>(
    afterSnapshot.controls.map((c) => [textOrEmpty(c.control_id), c]),
  );
  const changes: ControlConstraintChange[] = [];
  for (const id of modifiedControlIds) {
    const prev = beforeById.get(id);
    const next = afterById.get(id);
    if (!prev || !next) continue;
    const deltas = diffConstraintObjects(prev, next);
    if (deltas.length > 0) {
      changes.push({
        control_id: id,
        field: String(next.field || next.label || id),
        changes: deltas,
      });
    }
  }
  return changes;
}

function collectRoutesByPageIds(
  snapshot: InventorySnapshotLike | null | undefined,
  pageIds: string[],
): string[] {
  if (!Array.isArray(snapshot?.pages) || !pageIds.length) return [];
  const wanted = new Set(pageIds);
  const routes = new Set<string>();
  for (const p of snapshot.pages) {
    const pageId = textOrEmpty(p.page_id);
    const route = typeof p.route_pattern === 'string' ? p.route_pattern : '';
    if (wanted.has(pageId) && route) routes.add(route);
  }
  return [...routes].sort();
}

export function diffInventorySnapshots(
  beforeSnapshot: InventorySnapshotLike | null | undefined,
  afterSnapshot: InventorySnapshotLike | null | undefined,
) {
  const beforeDigests = beforeSnapshot?.digests || indexSnapshotDigests(beforeSnapshot);
  const afterDigests = afterSnapshot?.digests || indexSnapshotDigests(afterSnapshot);

  const pages = diffDigestMaps(beforeDigests.pages, afterDigests.pages);
  const features = diffDigestMaps(beforeDigests.features, afterDigests.features);
  const controls = diffDigestMaps(beforeDigests.controls, afterDigests.controls);
  const constraintChanges = computeConstraintChanges(beforeSnapshot, afterSnapshot, controls.modified);

  const summary = {
    pages_added: pages.added.length,
    pages_modified: pages.modified.length,
    pages_removed: pages.removed.length,
    features_added: features.added.length,
    features_modified: features.modified.length,
    features_removed: features.removed.length,
    controls_added: controls.added.length,
    controls_modified: controls.modified.length,
    controls_removed: controls.removed.length,
    constraint_changes: constraintChanges.length,
    has_changes: (
      pages.added.length + pages.modified.length + pages.removed.length
      + features.added.length + features.modified.length + features.removed.length
      + controls.added.length + controls.modified.length + controls.removed.length
    ) > 0,
  };

  return {
    pages,
    features,
    controls,
    constraint_changes: constraintChanges,
    removed_features: features.removed,
    modified_features: features.modified,
    removed_controls: controls.removed,
    modified_controls: controls.modified,
    removed_routes: collectRoutesByPageIds(beforeSnapshot, pages.removed),
    modified_routes: collectRoutesByPageIds(afterSnapshot, pages.modified),
    summary,
    digests: afterDigests,
  };
}

function hydrateRevision(row: Record<string, unknown> | null | undefined): HydratedRevision | null {
  if (!row) return null;
  const revisionId = textOrEmpty(row.revision_id);
  const summaryPayload = parseInventoryJson(row.summary_json, {}, `revision:${revisionId}:summary`) as Record<string, unknown>;
  const diffPayload = parseInventoryJson(row.diff_json, {}, `revision:${revisionId}:diff`) as Record<string, unknown>;
  return {
    project_id: textOrEmpty(row.project_id),
    revision_id: revisionId,
    source: textOrEmpty(row.source),
    created_at: textOrEmpty(row.created_at),
    summary: (summaryPayload.summary && typeof summaryPayload.summary === 'object'
      ? summaryPayload.summary
      : summaryPayload) as Record<string, unknown>,
    digests: (summaryPayload.digests || null) as DigestMaps | null,
    controls: Array.isArray(summaryPayload.controls_snapshot)
      ? (summaryPayload.controls_snapshot as Array<Record<string, unknown>>)
      : null,
    diff: diffPayload,
  };
}

export function getLatestRevision(projectId: unknown, opts: RevisionOptions = {}): HydratedRevision | null {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new InventoryError('INVALID_PROJECT_ID', 'projectId is required');
  const root = opts.root || workspace();
  init(root);
  const row = one(
    'SELECT * FROM inventory_revisions WHERE project_id = ? ORDER BY created_at DESC, revision_id DESC LIMIT 1',
    [cleanProjectId] as never[],
    root,
  ) as Record<string, unknown> | undefined;
  return hydrateRevision(row);
}

export function createRevision(projectId: unknown, opts: RevisionOptions = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new InventoryError('INVALID_PROJECT_ID', 'projectId is required');
  const root = opts.root || workspace();
  init(root);

  const currentInventory = (opts.snapshot || getInventory(cleanProjectId, { root })) as InventorySnapshotLike;
  const prevRevision = opts.previousSnapshot ? null : getLatestRevision(cleanProjectId, { root });
  const before: InventorySnapshotLike = opts.previousSnapshot
    || (prevRevision?.digests
      ? {
          digests: prevRevision.digests,
          ...(prevRevision.controls ? { controls: prevRevision.controls } : {}),
        }
      : { pages: [], features: [], controls: [] });
  const computed = diffInventorySnapshots(before, currentInventory);

  const revisionId = opts.revisionId || String(newId('rev'));
  const source = normalizeConstraintSource(opts.source, 'dom');
  const createdAt = opts.timestamp || String(now());
  const controlsSnapshot = Array.isArray(currentInventory.controls)
    ? currentInventory.controls.map((c) => ({
        control_id: c.control_id,
        field: c.field,
        label: c.label,
        input_type: c.input_type,
        constraints_meta: c.constraints_meta,
        constraints: c.constraints,
        constraint_sources: c.constraint_sources,
      }))
    : [];
  const summaryPayload = {
    summary: computed.summary,
    counts: currentInventory.summary || {
      pages: currentInventory.pages?.length || 0,
      features: currentInventory.features?.length || 0,
      controls: currentInventory.controls?.length || 0,
    },
    digests: computed.digests,
    controls_snapshot: controlsSnapshot,
  };
  const diffPayload = {
    pages: computed.pages,
    features: computed.features,
    controls: computed.controls,
    constraint_changes: computed.constraint_changes,
  };

  withConnection((connection: SqliteConnection) => {
    connection.prepare(`
      INSERT INTO inventory_revisions (
        project_id, revision_id, summary_json, diff_json, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      cleanProjectId,
      revisionId,
      JSON.stringify(summaryPayload),
      JSON.stringify(diffPayload),
      source,
      createdAt,
    );
  }, { root });

  return {
    project_id: cleanProjectId,
    revision_id: revisionId,
    source,
    created_at: createdAt,
    summary: computed.summary,
    diff: diffPayload,
  };
}
