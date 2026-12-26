type UnknownRecord = Record<string, unknown>;

const CONSTRAINT_PROPS = ['required', 'type', 'min', 'max', 'minlength', 'maxlength', 'pattern', 'enum'] as const;
type ConstraintProp = (typeof CONSTRAINT_PROPS)[number];
const HIGH_SEVERITY_PROPS = new Set<string>(['required', 'min', 'max', 'minlength', 'maxlength', 'enum', 'type']);
const SOURCE_ORDER = ['dom', 'source', 'openapi', 'requirement', 'observed'] as const;
type SourceName = (typeof SOURCE_ORDER)[number];

export interface ConstraintRecord {
  field: string;
  source: string;
  form?: string;
  endpoint?: string;
  required?: boolean;
  type?: string;
  min?: number;
  max?: number;
  minlength?: number;
  maxlength?: number;
  pattern?: string;
  enum?: unknown[];
}

export interface RouteRecord {
  route: string;
  title: string;
  component: string;
  source: string;
}

export interface EndpointRecord {
  endpoint_id: string;
  method?: string;
  path?: string;
  summary?: string;
  source: string;
}

export interface RequirementLike {
  id?: unknown;
  req_id?: unknown;
  requirement_id?: unknown;
  title?: unknown;
  module?: unknown;
  routes?: unknown[];
  endpoints?: unknown[];
  constraints?: unknown[];
}

export interface MergedField {
  field: string;
  sources: string[];
  constraints: Partial<Record<ConstraintProp, unknown>>;
  provenance: Partial<Record<ConstraintProp, Record<string, unknown>>>;
}

export interface ConstraintConflict {
  id: string;
  kind: 'constraint_conflict';
  field: string;
  property: string;
  severity: 'high' | 'medium';
  values: Record<string, unknown>;
  sources: string[];
  message: string;
}

export interface MergedRoute {
  route: string;
  title: string;
  component: string;
  sources: string[];
}

export interface MergedEndpoint {
  endpoint_id: string;
  summary: string;
  sources: string[];
}

export interface ReconcileGaps {
  unimplemented_requirements: Array<{
    id: unknown;
    title: unknown;
    module: unknown;
    routes: unknown[];
    reason: string;
  }>;
  undocumented_dom_features: Array<{
    route: string;
    title: string;
    reason: string;
  }>;
  unmatched_openapi_endpoints: Array<{
    endpoint_id: string;
    summary: string;
    reason: string;
  }>;
}

export interface ReconcileResult {
  sources_present: SourceName[];
  inventory: {
    routes: MergedRoute[];
    endpoints: MergedEndpoint[];
    fields: MergedField[];
    requirements: RequirementLike[];
  };
  conflicts: ConstraintConflict[];
  gaps: ReconcileGaps;
  summary: {
    total_routes: number;
    total_endpoints: number;
    total_fields: number;
    total_requirements: number;
    conflict_count: number;
    unimplemented_requirement_count: number;
    undocumented_dom_feature_count: number;
  };
}

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeConstraintRecord(raw: unknown, defaultSource = 'unknown'): ConstraintRecord | null {
  if (!isRecord(raw)) return null;
  const field = String(raw.field ?? raw.name ?? '').trim();
  if (!field) return null;

  const normalized: ConstraintRecord = {
    field,
    source: String(raw.source ?? defaultSource),
  };
  if (raw.form) normalized.form = String(raw.form);
  if (raw.endpoint) normalized.endpoint = String(raw.endpoint);
  if (raw.required !== undefined) normalized.required = Boolean(raw.required);
  if (raw.type !== undefined && raw.type !== 'unknown') normalized.type = String(raw.type).toLowerCase();

  const minVal = raw.min ?? raw.minimum;
  const maxVal = raw.max ?? raw.maximum;
  const minLenVal = raw.minlength ?? raw.minLength;
  const maxLenVal = raw.maxlength ?? raw.maxLength;
  const toFiniteNum = (v: unknown): number | undefined => {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const minNum = toFiniteNum(minVal);
  const maxNum = toFiniteNum(maxVal);
  const minLenNum = toFiniteNum(minLenVal);
  const maxLenNum = toFiniteNum(maxLenVal);
  if (minNum !== undefined) normalized.min = minNum;
  if (maxNum !== undefined) normalized.max = maxNum;
  if (minLenNum !== undefined) normalized.minlength = minLenNum;
  if (maxLenNum !== undefined) normalized.maxlength = maxLenNum;
  if (raw.pattern !== undefined) normalized.pattern = String(raw.pattern);

  const enumVal = Array.isArray(raw.enum) ? raw.enum : (Array.isArray(raw.options) ? raw.options : null);
  if (enumVal && enumVal.length > 0) normalized.enum = [...enumVal];
  return normalized;
}

function canonicalValueKey(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify([...value].map((v) => String(v)).sort());
  }
  return JSON.stringify(value);
}

function normalizeRouteKey(route: unknown): string {
  const raw = String(route ?? '').trim().split(/[?#]/)[0] ?? '';
  if (!raw) return '';
  const cleaned = raw.replace(/\/+$/, '');
  return cleaned || '/';
}

function extractConstraintsFromBucket(bucket: unknown, sourceName: string): ConstraintRecord[] {
  if (!bucket) return [];
  const rawList: unknown[] = [];
  if (Array.isArray(bucket)) {
    rawList.push(...bucket);
  } else if (isRecord(bucket)) {
    if (Array.isArray(bucket.constraints)) rawList.push(...bucket.constraints);
    if (Array.isArray(bucket.fields)) rawList.push(...bucket.fields);
    if (Array.isArray(bucket.requirements)) {
      for (const req of bucket.requirements) {
        if (isRecord(req) && Array.isArray(req.constraints)) rawList.push(...req.constraints);
      }
    }
  }
  return rawList
    .map((item) => normalizeConstraintRecord(item, sourceName))
    .filter((item): item is ConstraintRecord => item !== null);
}

function extractRoutesFromBucket(bucket: unknown, sourceName: string): RouteRecord[] {
  const routes: RouteRecord[] = [];
  if (!isRecord(bucket)) return routes;
  const rawRoutes = Array.isArray(bucket.routes) ? bucket.routes : [];
  for (const item of rawRoutes) {
    const rec = isRecord(item) ? item : null;
    const routePath = typeof item === 'string' ? item : (rec?.route ?? rec?.path ?? '');
    const key = normalizeRouteKey(routePath);
    if (!key) continue;
    routes.push({
      route: key,
      title: rec ? String(rec.title ?? '') : '',
      component: rec ? String(rec.component ?? '') : '',
      source: sourceName,
    });
  }
  if (Array.isArray(bucket.features)) {
    for (const feat of bucket.features) {
      if (typeof feat === 'string') {
        const key = normalizeRouteKey(feat.startsWith('/') ? feat : `/${feat}`);
        if (key) routes.push({ route: key, title: feat, component: '', source: sourceName });
      } else if (isRecord(feat) && (feat.route || feat.path)) {
        const key = normalizeRouteKey(feat.route ?? feat.path);
        if (key) routes.push({ route: key, title: String(feat.title ?? feat.name ?? ''), component: '', source: sourceName });
      }
    }
  }
  return routes;
}

function requirementCanonicalId(req: RequirementLike): unknown {
  return req.id ?? req.req_id ?? req.requirement_id ?? '';
}

function extractRequirements(bucket: unknown): RequirementLike[] {
  const rawList: unknown[] = !bucket
    ? []
    : (Array.isArray(bucket)
      ? bucket
      : (isRecord(bucket) && Array.isArray(bucket.requirements) ? bucket.requirements : []));
  return rawList.filter(isRecord).map((rec) => {
    const id = requirementCanonicalId(rec);
    return {
      ...rec,
      ...(id ? { id } : {}),
    };
  });
}

function extractEndpoints(bucket: unknown, sourceName: string): EndpointRecord[] {
  if (!isRecord(bucket) || !Array.isArray(bucket.endpoints)) return [];
  const out: EndpointRecord[] = [];
  for (const ep of bucket.endpoints) {
    if (typeof ep === 'string') {
      out.push({ endpoint_id: ep, source: sourceName });
    } else if (isRecord(ep)) {
      out.push({
        endpoint_id: String(ep.endpoint_id ?? `${String(ep.method ?? 'GET').toUpperCase()} ${String(ep.path ?? '/')}`),
        method: String(ep.method ?? ''),
        path: String(ep.path ?? ''),
        summary: String(ep.summary ?? ''),
        source: String(ep.source ?? sourceName),
      });
    }
  }
  return out;
}

function mergeFieldsAndDetectConflicts(allConstraints: ConstraintRecord[]): {
  fields: MergedField[];
  conflicts: ConstraintConflict[];
} {
  const byField = new Map<string, MergedField>();
  const intraTrack = new Map<string, { field: string; prop: ConstraintProp; source: string; values: unknown[]; keys: Set<string> }>();
  for (const item of allConstraints) {
    const key = item.field.toLowerCase();
    let entry = byField.get(key);
    if (!entry) {
      entry = { field: item.field, sources: [], constraints: {}, provenance: {} };
      byField.set(key, entry);
    }
    if (!entry.sources.includes(item.source)) entry.sources.push(item.source);
    for (const prop of CONSTRAINT_PROPS) {
      const val = item[prop];
      if (val === undefined) continue;
      const bucket = (entry.provenance[prop] ??= {});
      const trackKey = `${key}\0${prop}\0${item.source}`;
      const valKey = canonicalValueKey(val);
      const tracked = intraTrack.get(trackKey);
      if (!tracked) {
        intraTrack.set(trackKey, {
          field: entry.field,
          prop,
          source: item.source,
          values: [val],
          keys: new Set([valKey]),
        });
        bucket[item.source] = val;
      } else if (!tracked.keys.has(valKey)) {
        tracked.keys.add(valKey);
        tracked.values.push(val);
        bucket[item.source] = [...tracked.values];
      }
      if (entry.constraints[prop] === undefined) entry.constraints[prop] = val;
    }
  }

  const conflicts: ConstraintConflict[] = [];
  for (const tracked of intraTrack.values()) {
    if (tracked.values.length < 2) continue;
    const detail = `${tracked.source}=${tracked.values.map((v) => JSON.stringify(v)).join(' vs ')}`;
    conflicts.push({
      id: `conflict:${tracked.field}:${tracked.prop}:${tracked.source}`,
      kind: 'constraint_conflict',
      field: tracked.field,
      property: tracked.prop,
      severity: HIGH_SEVERITY_PROPS.has(tracked.prop) ? 'high' : 'medium',
      values: { [tracked.source]: [...tracked.values] },
      sources: [tracked.source],
      message: `Field "${tracked.field}" constraint "${tracked.prop}" conflicts within source ${tracked.source}: ${detail}`,
    });
  }
  const fields: MergedField[] = [];
  for (const entry of byField.values()) {
    for (const [prop, bySource] of Object.entries(entry.provenance)) {
      if (!bySource) continue;
      const sourceEntries = Object.entries(bySource);
      if (sourceEntries.length < 2) continue;
      const distinctKeys = new Set(sourceEntries.map(([, val]) => canonicalValueKey(val)));
      if (distinctKeys.size <= 1) continue;
      const detail = sourceEntries.map(([src, val]) => `${src}=${JSON.stringify(val)}`).join(' vs ');
      conflicts.push({
        id: `conflict:${entry.field}:${prop}`,
        kind: 'constraint_conflict',
        field: entry.field,
        property: prop,
        severity: HIGH_SEVERITY_PROPS.has(prop) ? 'high' : 'medium',
        values: { ...bySource },
        sources: sourceEntries.map(([src]) => src),
        message: `Field "${entry.field}" constraint "${prop}" conflicts: ${detail}`,
      });
    }
    fields.push(entry);
  }

  fields.sort((a, b) => a.field.localeCompare(b.field));
  conflicts.sort((a, b) => a.id.localeCompare(b.id));
  return { fields, conflicts };
}

function mergeRoutes(allRoutes: RouteRecord[]): MergedRoute[] {
  const byRoute = new Map<string, MergedRoute>();
  for (const item of allRoutes) {
    let entry = byRoute.get(item.route);
    if (!entry) {
      entry = { route: item.route, title: item.title, component: item.component, sources: [] };
      byRoute.set(item.route, entry);
    }
    if (!entry.title && item.title) entry.title = item.title;
    if (!entry.component && item.component) entry.component = item.component;
    if (!entry.sources.includes(item.source)) entry.sources.push(item.source);
  }
  return [...byRoute.values()].sort((a, b) => a.route.localeCompare(b.route));
}

function mergeEndpoints(allEndpoints: EndpointRecord[]): MergedEndpoint[] {
  const byId = new Map<string, MergedEndpoint>();
  for (const ep of allEndpoints) {
    let entry = byId.get(ep.endpoint_id);
    if (!entry) {
      entry = { endpoint_id: ep.endpoint_id, summary: ep.summary ?? '', sources: [] };
      byId.set(ep.endpoint_id, entry);
    }
    if (!entry.summary && ep.summary) entry.summary = ep.summary;
    if (!entry.sources.includes(ep.source)) entry.sources.push(ep.source);
  }
  return [...byId.values()].sort((a, b) => a.endpoint_id.localeCompare(b.endpoint_id));
}

function requirementMatchesDom(
  req: RequirementLike,
  domRoutesSet: Set<string>,
  domFieldsSet: Set<string>,
  domTitleTokens: Set<string>,
): boolean {
  for (const r of Array.isArray(req.routes) ? req.routes : []) {
    if (domRoutesSet.has(normalizeRouteKey(r))) return true;
  }
  for (const c of Array.isArray(req.constraints) ? req.constraints : []) {
    if (isRecord(c) && c.field && domFieldsSet.has(String(c.field).toLowerCase())) return true;
  }
  const titleLower = String(req.title ?? '').toLowerCase();
  if (titleLower && domTitleTokens.has(titleLower)) return true;
  return false;
}

function computeGaps(
  requirements: RequirementLike[],
  domRoutes: RouteRecord[],
  domConstraints: ConstraintRecord[],
  mergedEndpoints: MergedEndpoint[],
): ReconcileGaps {
  const domRoutesSet = new Set(domRoutes.map((r) => r.route));
  const domFieldsSet = new Set(domConstraints.map((c) => c.field.toLowerCase()));
  const domTitleTokens = new Set(
    domRoutes.map((r) => String(r.title ?? '').toLowerCase()).filter(Boolean),
  );

  const reqRoutesSet = new Set<string>();
  const reqTitlesSet = new Set<string>();
  const unimplementedRequirements: ReconcileGaps['unimplemented_requirements'] = [];

  for (const req of requirements) {
    const reqRoutes = Array.isArray(req.routes) ? req.routes : [];
    for (const r of reqRoutes) {
      reqRoutesSet.add(normalizeRouteKey(r));
    }
    if (req.title) reqTitlesSet.add(String(req.title).toLowerCase());
    if (!requirementMatchesDom(req, domRoutesSet, domFieldsSet, domTitleTokens)) {
      unimplementedRequirements.push({
        id: requirementCanonicalId(req),
        title: req.title,
        module: req.module ?? 'default',
        routes: reqRoutes,
        reason: 'No matching route, title, or field found in DOM inventory',
      });
    }
  }

  const undocumentedDomFeatures: ReconcileGaps['undocumented_dom_features'] = [];
  for (const item of domRoutes) {
    const titleLower = String(item.title ?? '').toLowerCase();
    const covered = reqRoutesSet.has(item.route) || (titleLower && reqTitlesSet.has(titleLower));
    if (!covered) {
      undocumentedDomFeatures.push({
        route: item.route,
        title: item.title,
        reason: 'Present in DOM inventory without matching requirement',
      });
    }
  }

  const unmatchedOpenapiEndpoints = mergedEndpoints
    .filter((ep) => ep.sources.includes('openapi') && !ep.sources.includes('observed') && !ep.sources.includes('dom'))
    .map((ep) => ({
      endpoint_id: ep.endpoint_id,
      summary: ep.summary,
      reason: 'Defined in OpenAPI but not observed in DOM or runtime traffic',
    }));

  return {
    unimplemented_requirements: unimplementedRequirements,
    undocumented_dom_features: undocumentedDomFeatures,
    unmatched_openapi_endpoints: unmatchedOpenapiEndpoints,
  };
}

export function reconcileSources(inputs: Partial<Record<SourceName, unknown>> = {}): ReconcileResult {
  const sourcesPresent = SOURCE_ORDER.filter((name) => Boolean(inputs[name]));
  const allConstraints: ConstraintRecord[] = [];
  const allRoutes: RouteRecord[] = [];
  const allEndpoints: EndpointRecord[] = [];

  for (const sourceName of SOURCE_ORDER) {
    const bucket = inputs[sourceName];
    if (!bucket) continue;
    allConstraints.push(...extractConstraintsFromBucket(bucket, sourceName));
    allRoutes.push(...extractRoutesFromBucket(bucket, sourceName));
    allEndpoints.push(...extractEndpoints(bucket, sourceName));
  }

  const requirements = extractRequirements(inputs.requirement);
  for (const req of requirements) {
    for (const r of Array.isArray(req.routes) ? req.routes : []) {
      const key = normalizeRouteKey(r);
      if (key) allRoutes.push({ route: key, title: String(req.title ?? ''), component: '', source: 'requirement' });
    }
    for (const ep of Array.isArray(req.endpoints) ? req.endpoints : []) {
      allEndpoints.push({ endpoint_id: String(ep), summary: String(req.title ?? ''), source: 'requirement' });
    }
  }

  const { fields, conflicts } = mergeFieldsAndDetectConflicts(allConstraints);
  const routes = mergeRoutes(allRoutes);
  const endpoints = mergeEndpoints(allEndpoints);
  const domRoutes = extractRoutesFromBucket(inputs.dom, 'dom');
  const domConstraints = extractConstraintsFromBucket(inputs.dom, 'dom');
  const gaps = computeGaps(requirements, domRoutes, domConstraints, endpoints);

  return {
    sources_present: sourcesPresent,
    inventory: {
      routes,
      endpoints,
      fields,
      requirements,
    },
    conflicts,
    gaps,
    summary: {
      total_routes: routes.length,
      total_endpoints: endpoints.length,
      total_fields: fields.length,
      total_requirements: requirements.length,
      conflict_count: conflicts.length,
      unimplemented_requirement_count: gaps.unimplemented_requirements.length,
      undocumented_dom_feature_count: gaps.undocumented_dom_features.length,
    },
  };
}
