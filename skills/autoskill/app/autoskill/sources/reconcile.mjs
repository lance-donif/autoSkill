const CONSTRAINT_PROPS = ['required', 'type', 'min', 'max', 'minlength', 'maxlength', 'pattern', 'enum'];
const HIGH_SEVERITY_PROPS = new Set(['required', 'min', 'max', 'minlength', 'maxlength', 'enum', 'type']);
const SOURCE_ORDER = ['dom', 'source', 'openapi', 'requirement', 'observed'];

export function normalizeConstraintRecord(raw, defaultSource = 'unknown') {
  if (!raw || typeof raw !== 'object') return null;
  const field = String(raw.field ?? raw.name ?? '').trim();
  if (!field) return null;

  const normalized = {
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
  if (minVal !== undefined) normalized.min = Number(minVal);
  if (maxVal !== undefined) normalized.max = Number(maxVal);
  if (minLenVal !== undefined) normalized.minlength = Number(minLenVal);
  if (maxLenVal !== undefined) normalized.maxlength = Number(maxLenVal);
  if (raw.pattern !== undefined) normalized.pattern = String(raw.pattern);

  const enumVal = Array.isArray(raw.enum) ? raw.enum : (Array.isArray(raw.options) ? raw.options : null);
  if (enumVal && enumVal.length > 0) normalized.enum = [...enumVal];
  return normalized;
}

function canonicalValueKey(value) {
  if (Array.isArray(value)) {
    return JSON.stringify([...value].map((v) => String(v)).sort());
  }
  return JSON.stringify(value);
}

function normalizeRouteKey(route) {
  const raw = String(route ?? '').trim().split(/[?#]/)[0];
  if (!raw) return '';
  const cleaned = raw.replace(/\/+$/, '');
  return cleaned || '/';
}

function extractConstraintsFromBucket(bucket, sourceName) {
  if (!bucket) return [];
  const rawList = [];
  if (Array.isArray(bucket)) {
    rawList.push(...bucket);
  } else if (typeof bucket === 'object') {
    if (Array.isArray(bucket.constraints)) rawList.push(...bucket.constraints);
    if (Array.isArray(bucket.fields)) rawList.push(...bucket.fields);
    if (Array.isArray(bucket.requirements)) {
      for (const req of bucket.requirements) {
        if (Array.isArray(req?.constraints)) rawList.push(...req.constraints);
      }
    }
  }
  return rawList.map((item) => normalizeConstraintRecord(item, sourceName)).filter(Boolean);
}

function extractRoutesFromBucket(bucket, sourceName) {
  const routes = [];
  if (!bucket || typeof bucket !== 'object') return routes;
  const rawRoutes = Array.isArray(bucket.routes) ? bucket.routes : [];
  for (const item of rawRoutes) {
    const routePath = typeof item === 'string' ? item : (item?.route ?? item?.path ?? '');
    const key = normalizeRouteKey(routePath);
    if (!key) continue;
    routes.push({
      route: key,
      title: typeof item === 'object' ? (item.title ?? '') : '',
      component: typeof item === 'object' ? (item.component ?? '') : '',
      source: sourceName,
    });
  }
  if (Array.isArray(bucket.features)) {
    for (const feat of bucket.features) {
      if (typeof feat === 'string') {
        const key = normalizeRouteKey(feat.startsWith('/') ? feat : `/${feat}`);
        if (key) routes.push({ route: key, title: feat, component: '', source: sourceName });
      } else if (feat && typeof feat === 'object' && (feat.route || feat.path)) {
        const key = normalizeRouteKey(feat.route ?? feat.path);
        if (key) routes.push({ route: key, title: feat.title ?? feat.name ?? '', component: '', source: sourceName });
      }
    }
  }
  return routes;
}

function extractRequirements(bucket) {
  if (!bucket) return [];
  if (Array.isArray(bucket)) return bucket;
  if (Array.isArray(bucket.requirements)) return bucket.requirements;
  return [];
}

function extractEndpoints(bucket, sourceName) {
  if (!bucket || typeof bucket !== 'object' || !Array.isArray(bucket.endpoints)) return [];
  return bucket.endpoints.map((ep) => {
    if (typeof ep === 'string') return { endpoint_id: ep, source: sourceName };
    return {
      endpoint_id: ep.endpoint_id ?? `${String(ep.method ?? 'GET').toUpperCase()} ${ep.path ?? '/'}`,
      method: ep.method ?? '',
      path: ep.path ?? '',
      summary: ep.summary ?? '',
      source: ep.source ?? sourceName,
    };
  });
}

function mergeFieldsAndDetectConflicts(allConstraints) {
  const byField = new Map();
  for (const item of allConstraints) {
    const key = item.field.toLowerCase();
    let entry = byField.get(key);
    if (!entry) {
      entry = { field: item.field, sources: [], constraints: {}, provenance: {} };
      byField.set(key, entry);
    }
    if (!entry.sources.includes(item.source)) entry.sources.push(item.source);
    for (const prop of CONSTRAINT_PROPS) {
      if (item[prop] === undefined) continue;
      if (!entry.provenance[prop]) entry.provenance[prop] = {};
      entry.provenance[prop][item.source] = item[prop];
      if (entry.constraints[prop] === undefined) entry.constraints[prop] = item[prop];
    }
  }

  const conflicts = [];
  const fields = [];
  for (const entry of byField.values()) {
    for (const [prop, bySource] of Object.entries(entry.provenance)) {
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

function mergeRoutes(allRoutes) {
  const byRoute = new Map();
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

function mergeEndpoints(allEndpoints) {
  const byId = new Map();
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

function requirementMatchesDom(req, domRoutesSet, domFieldsSet, domTitleTokens) {
  for (const r of req.routes ?? []) {
    if (domRoutesSet.has(normalizeRouteKey(r))) return true;
  }
  for (const c of req.constraints ?? []) {
    if (c?.field && domFieldsSet.has(String(c.field).toLowerCase())) return true;
  }
  const titleLower = String(req.title ?? '').toLowerCase();
  if (titleLower && domTitleTokens.has(titleLower)) return true;
  return false;
}

function computeGaps(requirements, domRoutes, domConstraints, mergedEndpoints) {
  const domRoutesSet = new Set(domRoutes.map((r) => r.route));
  const domFieldsSet = new Set(domConstraints.map((c) => c.field.toLowerCase()));
  const domTitleTokens = new Set(
    domRoutes.map((r) => String(r.title ?? '').toLowerCase()).filter(Boolean),
  );

  const reqRoutesSet = new Set();
  const reqTitlesSet = new Set();
  const unimplementedRequirements = [];

  for (const req of requirements) {
    for (const r of req.routes ?? []) reqRoutesSet.add(normalizeRouteKey(r));
    if (req.title) reqTitlesSet.add(String(req.title).toLowerCase());
    if (!requirementMatchesDom(req, domRoutesSet, domFieldsSet, domTitleTokens)) {
      unimplementedRequirements.push({
        req_id: req.req_id,
        title: req.title,
        module: req.module ?? 'default',
        routes: req.routes ?? [],
        reason: 'No matching route, title, or field found in DOM inventory',
      });
    }
  }

  const undocumentedDomFeatures = [];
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

export function reconcileSources(inputs = {}) {
  const sourcesPresent = SOURCE_ORDER.filter((name) => Boolean(inputs[name]));
  const allConstraints = [];
  const allRoutes = [];
  const allEndpoints = [];

  for (const sourceName of SOURCE_ORDER) {
    const bucket = inputs[sourceName];
    if (!bucket) continue;
    allConstraints.push(...extractConstraintsFromBucket(bucket, sourceName));
    allRoutes.push(...extractRoutesFromBucket(bucket, sourceName));
    allEndpoints.push(...extractEndpoints(bucket, sourceName));
  }

  const requirements = extractRequirements(inputs.requirement);
  for (const req of requirements) {
    for (const r of req.routes ?? []) {
      const key = normalizeRouteKey(r);
      if (key) allRoutes.push({ route: key, title: req.title ?? '', component: '', source: 'requirement' });
    }
    for (const ep of req.endpoints ?? []) {
      allEndpoints.push({ endpoint_id: ep, summary: req.title ?? '', source: 'requirement' });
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
