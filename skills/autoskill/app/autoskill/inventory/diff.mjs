// Compute inventory diffs (added/modified/removed pages, features, controls) and persist revisions.
import { createHash } from 'node:crypto';
import { init, newId, now, one, rows, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import { getInventory } from './catalog.mjs';
import { normalizeConstraintSource } from './constraints.mjs';

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function stableStringify(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function entityDigest(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16);
}

function pageSignature(page) {
  return {
    page_id: page.page_id,
    route_pattern: page.route_pattern || '',
    title: page.title || '',
    module: page.module || '',
    state_hash: page.state_hash || '',
    status: page.status || '',
  };
}

function featureSignature(feature) {
  return {
    feature_id: feature.feature_id,
    page_id: feature.page_id || '',
    module: feature.module || '',
    name: feature.name || '',
    category: feature.category || '',
    status: feature.status || '',
    constraints: feature.constraints || {},
  };
}

function controlSignature(control) {
  return {
    control_id: control.control_id,
    page_id: control.page_id || '',
    feature_id: control.feature_id || '',
    label: control.label || '',
    role: control.role || '',
    input_type: control.input_type || '',
    selector: control.selector || '',
    constraints: control.constraints || {},
    in_dialog: Boolean(control.in_dialog),
    in_global_nav: Boolean(control.in_global_nav),
  };
}

function indexSnapshotDigests(snapshot) {
  const pages = {};
  for (const page of snapshot?.pages || []) {
    if (page?.page_id) pages[page.page_id] = entityDigest(pageSignature(page));
  }
  const features = {};
  for (const feature of snapshot?.features || []) {
    if (feature?.feature_id) features[feature.feature_id] = entityDigest(featureSignature(feature));
  }
  const controls = {};
  for (const control of snapshot?.controls || []) {
    if (control?.control_id) controls[control.control_id] = entityDigest(controlSignature(control));
  }
  return { pages, features, controls };
}

function diffDigestMaps(beforeMap = {}, afterMap = {}) {
  const added = [];
  const modified = [];
  const removed = [];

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

export function diffInventorySnapshots(beforeSnapshot, afterSnapshot) {
  const beforeDigests = beforeSnapshot?.digests || indexSnapshotDigests(beforeSnapshot);
  const afterDigests = afterSnapshot?.digests || indexSnapshotDigests(afterSnapshot);

  const pages = diffDigestMaps(beforeDigests.pages, afterDigests.pages);
  const features = diffDigestMaps(beforeDigests.features, afterDigests.features);
  const controls = diffDigestMaps(beforeDigests.controls, afterDigests.controls);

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
    has_changes: (
      pages.added.length + pages.modified.length + pages.removed.length
      + features.added.length + features.modified.length + features.removed.length
      + controls.added.length + controls.modified.length + controls.removed.length
    ) > 0,
  };

  return { pages, features, controls, summary, digests: afterDigests };
}

function hydrateRevision(row) {
  if (!row) return null;
  const summaryPayload = parseJson(row.summary_json, {});
  const diffPayload = parseJson(row.diff_json, {});
  return {
    project_id: row.project_id,
    revision_id: row.revision_id,
    source: row.source,
    created_at: row.created_at,
    summary: summaryPayload.summary || summaryPayload,
    digests: summaryPayload.digests || null,
    diff: diffPayload,
  };
}

export function getLatestRevision(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const row = one(
    'SELECT * FROM inventory_revisions WHERE project_id = ? ORDER BY created_at DESC, revision_id DESC LIMIT 1',
    [projectId],
    root,
  );
  return hydrateRevision(row);
}

export function listRevisions(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 50;
  return rows(
    'SELECT * FROM inventory_revisions WHERE project_id = ? ORDER BY created_at DESC, revision_id DESC LIMIT ?',
    [projectId, limit],
    root,
  ).map(hydrateRevision);
}

export function createRevision(projectId, opts = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new Error('projectId is required');
  const root = opts.root || workspace();
  init(root);

  const currentInventory = opts.snapshot || getInventory(cleanProjectId, { root });
  const prevRevision = opts.previousSnapshot ? null : getLatestRevision(cleanProjectId, { root });
  const before = opts.previousSnapshot || (prevRevision?.digests ? { digests: prevRevision.digests } : { pages: [], features: [], controls: [] });
  const computed = diffInventorySnapshots(before, currentInventory);

  const revisionId = opts.revisionId || newId('rev');
  const source = normalizeConstraintSource(opts.source, 'dom');
  const createdAt = opts.timestamp || now();
  const summaryPayload = {
    summary: computed.summary,
    counts: currentInventory.summary || {
      pages: currentInventory.pages?.length || 0,
      features: currentInventory.features?.length || 0,
      controls: currentInventory.controls?.length || 0,
    },
    digests: computed.digests,
  };
  const diffPayload = {
    pages: computed.pages,
    features: computed.features,
    controls: computed.controls,
  };

  withConnection((connection) => {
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
