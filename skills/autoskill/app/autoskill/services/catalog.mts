import { join } from 'node:path';
import { isRecord, readJson, writeJson } from '../files.mts';
import { uniqueStrings } from '../inventory/shared.mts';
import { localPath, workspace } from '../paths.mts';

export interface ServiceEndpoint {
  method: string;
  path: string;
  description?: string;
  status_codes?: number[];
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
}

export interface ServiceDependency {
  service_id: string;
  type: 'sync' | 'async';
  required: boolean;
  protocol?: string;
  endpoints?: string[];
  events?: string[];
}

export interface ServiceDefinition {
  service_id: string;
  name: string;
  base_url: string;
  owner: string;
  version: string;
  endpoints: ServiceEndpoint[];
  events_published: string[];
  events_consumed: string[];
  dependencies: ServiceDependency[];
  updated_at: string;
}

export interface ServiceCatalog {
  project_id: string;
  version: number;
  updated_at: string;
  services: ServiceDefinition[];
}

export interface CatalogOptions {
  root?: string;
  persist?: boolean;
  owner?: string;
  event_published?: string;
  event_consumed?: string;
  dependency?: string;
  query?: string;
}

const SAFE_PROJECT_ID = /^[A-Za-z0-9._-]+$/;

function assertProjectId(projectId: unknown): string {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('projectId must be a non-empty string');
  }
  const trimmed = projectId.trim();
  if (!SAFE_PROJECT_ID.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid projectId: ${projectId}`);
  }
  return trimmed;
}

function normalizeEndpoint(endpoint: unknown): ServiceEndpoint {
  if (typeof endpoint === 'string') {
    const trimmed = endpoint.trim();
    const space = trimmed.indexOf(' ');
    if (space > 0) {
      return {
        method: trimmed.slice(0, space).trim().toUpperCase(),
        path: trimmed.slice(space + 1).trim(),
        status_codes: [200],
      };
    }
    return { method: 'GET', path: trimmed, status_codes: [200] };
  }
  if (!isRecord(endpoint)) {
    throw new TypeError('Endpoint definition must be a string or object');
  }
  const method = typeof endpoint.method === 'string' && endpoint.method.trim()
    ? endpoint.method.trim().toUpperCase()
    : 'GET';
  const path = typeof endpoint.path === 'string' ? endpoint.path.trim() : '';
  if (!path) {
    throw new Error('Endpoint definition requires a non-empty path');
  }
  const normalized: ServiceEndpoint = { method, path };
  if (typeof endpoint.description === 'string' && endpoint.description.trim()) {
    normalized.description = endpoint.description.trim();
  }
  if (Array.isArray(endpoint.status_codes) && endpoint.status_codes.length > 0) {
    normalized.status_codes = endpoint.status_codes.filter((code): code is number => Number.isInteger(code));
  }
  if (isRecord(endpoint.request)) normalized.request = endpoint.request;
  if (isRecord(endpoint.response)) normalized.response = endpoint.response;
  return normalized;
}

function normalizeDependency(dependency: unknown): ServiceDependency {
  if (typeof dependency === 'string') {
    const serviceId = dependency.trim();
    if (!serviceId) throw new Error('Dependency service_id must be non-empty');
    return { service_id: serviceId, type: 'sync', required: true };
  }
  if (!isRecord(dependency)) {
    throw new TypeError('Dependency must be a string or object');
  }
  const serviceId = typeof dependency.service_id === 'string' ? dependency.service_id.trim() : '';
  if (!serviceId) {
    throw new Error('Dependency requires a non-empty service_id');
  }
  const type: 'sync' | 'async' = dependency.type === 'async' ? 'async' : 'sync';
  const normalized: ServiceDependency = {
    service_id: serviceId,
    type,
    required: dependency.required !== false,
  };
  if (typeof dependency.protocol === 'string' && dependency.protocol.trim()) {
    normalized.protocol = dependency.protocol.trim();
  }
  if (Array.isArray(dependency.endpoints)) {
    normalized.endpoints = uniqueStrings(dependency.endpoints);
  }
  if (Array.isArray(dependency.events)) {
    normalized.events = uniqueStrings(dependency.events);
  }
  return normalized;
}

export function normalizeServiceDefinition(
  input: unknown,
  now: string = new Date().toISOString(),
): ServiceDefinition {
  if (!isRecord(input)) {
    throw new TypeError('Service definition must be an object');
  }
  const serviceId = typeof input.service_id === 'string' ? input.service_id.trim() : '';
  if (!serviceId) {
    throw new Error('Service definition requires a non-empty service_id');
  }
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : serviceId;
  const baseUrl = typeof input.base_url === 'string' ? input.base_url.trim() : '';
  const owner = typeof input.owner === 'string' ? input.owner.trim() : '';
  const version = typeof input.version === 'string' && input.version.trim() ? input.version.trim() : '0.0.0';
  const endpoints = Array.isArray(input.endpoints) ? input.endpoints.map(normalizeEndpoint) : [];
  const eventsPublished = uniqueStrings(input.events_published);
  const eventsConsumed = uniqueStrings(input.events_consumed);
  const dependencies = Array.isArray(input.dependencies) ? input.dependencies.map(normalizeDependency) : [];

  return {
    service_id: serviceId,
    name,
    base_url: baseUrl,
    owner,
    version,
    endpoints,
    events_published: eventsPublished,
    events_consumed: eventsConsumed,
    dependencies,
    updated_at: typeof input.updated_at === 'string' && input.updated_at.trim() ? input.updated_at.trim() : now,
  };
}

export function serviceCatalogFile(projectId: string, root: string = workspace()): string {
  const safeId = assertProjectId(projectId);
  return join(localPath(root), 'services', `${safeId}.json`);
}

function normalizeCatalogPayload(projectId: string, raw: Record<string, unknown> | null): ServiceCatalog {
  const servicesList = Array.isArray(raw?.services) ? raw.services : [];
  const deduped = new Map<string, ServiceDefinition>();
  for (const item of servicesList) {
    const normalized = normalizeServiceDefinition(item);
    deduped.set(normalized.service_id, normalized);
  }
  const services = [...deduped.values()].sort((left, right) => left.service_id.localeCompare(right.service_id));
  return {
    project_id: projectId,
    version: 1,
    updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
    services,
  };
}

export function loadServiceCatalog(projectId: string, options: CatalogOptions = {}): ServiceCatalog {
  const safeId = assertProjectId(projectId);
  const file = serviceCatalogFile(safeId, options.root);
  const raw = readJson(file, { project_id: safeId, version: 1, services: [] });
  return normalizeCatalogPayload(safeId, isRecord(raw) ? raw : { services: [] });
}

export function saveServiceCatalog(
  projectId: string,
  catalog: unknown,
  options: CatalogOptions = {},
): ServiceCatalog {
  const safeId = assertProjectId(projectId);
  const file = serviceCatalogFile(safeId, options.root);
  const servicesInput = Array.isArray(catalog)
    ? catalog
    : (isRecord(catalog) ? catalog.services : undefined);
  const payload = normalizeCatalogPayload(safeId, {
    services: Array.isArray(servicesInput) ? servicesInput : [],
    updated_at: new Date().toISOString(),
  });
  writeJson(file, payload);
  return payload;
}

function upsertServiceInCatalog(catalog: Record<string, unknown>, serviceInput: unknown): ServiceCatalog {
  const now = new Date().toISOString();
  const normalized = normalizeServiceDefinition(serviceInput, now);
  const existing = Array.isArray(catalog.services) ? catalog.services : [];
  const nextServices: ServiceDefinition[] = [];
  let replaced = false;
  for (const item of existing) {
    const rec = isRecord(item) ? item : null;
    if (rec && rec.service_id === normalized.service_id) {
      nextServices.push(normalized);
      replaced = true;
    } else if (rec) {
      nextServices.push(normalizeServiceDefinition(rec, now));
    }
  }
  if (!replaced) {
    nextServices.push(normalized);
  }
  nextServices.sort((left, right) => left.service_id.localeCompare(right.service_id));
  return {
    project_id: typeof catalog.project_id === 'string' ? catalog.project_id : 'default',
    version: 1,
    updated_at: now,
    services: nextServices,
  };
}

export function registerService(
  target: string | unknown[] | Record<string, unknown>,
  serviceInput: unknown,
  options: CatalogOptions = {},
): ServiceCatalog {
  if (typeof target === 'string') {
    const catalog = loadServiceCatalog(target, options);
    const updated = upsertServiceInCatalog(catalog as unknown as Record<string, unknown>, serviceInput);
    if (options.persist !== false) {
      return saveServiceCatalog(target, updated, options);
    }
    return updated;
  }
  const baseCatalog: Record<string, unknown> = Array.isArray(target)
    ? { project_id: 'memory', version: 1, services: target }
    : isRecord(target)
      ? target
      : { project_id: 'memory', version: 1, services: [] };
  return upsertServiceInCatalog(baseCatalog, serviceInput);
}

function resolveServicesSource(source: unknown, options: CatalogOptions = {}): ServiceDefinition[] {
  if (typeof source === 'string') {
    return loadServiceCatalog(source, options).services;
  }
  if (Array.isArray(source)) {
    return source.map((item) => normalizeServiceDefinition(item));
  }
  if (isRecord(source) && Array.isArray(source.services)) {
    return source.services.map((item) => normalizeServiceDefinition(item));
  }
  return [];
}

function matchesServiceFilter(service: ServiceDefinition, filter: CatalogOptions): boolean {
  if (filter.owner && service.owner !== filter.owner) return false;
  if (filter.event_published && !service.events_published.includes(filter.event_published)) return false;
  if (filter.event_consumed && !service.events_consumed.includes(filter.event_consumed)) return false;
  if (filter.dependency && !service.dependencies.some((dep) => dep.service_id === filter.dependency)) return false;
  if (filter.query) {
    const needle = filter.query.toLowerCase();
    const haystack = `${service.service_id} ${service.name} ${service.owner}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function listServices(source: unknown, options: CatalogOptions = {}): ServiceDefinition[] {
  const services = resolveServicesSource(source, options);
  const filtered = services.filter((service) => matchesServiceFilter(service, options));
  return filtered.sort((left, right) => left.service_id.localeCompare(right.service_id));
}

export function getService(
  source: unknown,
  serviceId: unknown,
  options: CatalogOptions = {},
): ServiceDefinition | null {
  if (typeof serviceId !== 'string' || !serviceId.trim()) return null;
  const targetId = serviceId.trim();
  const services = resolveServicesSource(source, options);
  return services.find((service) => service.service_id === targetId) ?? null;
}

export function removeService(
  target: unknown,
  serviceId: unknown,
  options: CatalogOptions = {},
): ServiceCatalog {
  const targetId = typeof serviceId === 'string' ? serviceId.trim() : '';
  if (typeof target === 'string') {
    const catalog = loadServiceCatalog(target, options);
    const updated: ServiceCatalog = {
      ...catalog,
      updated_at: new Date().toISOString(),
      services: catalog.services.filter((item) => item.service_id !== targetId),
    };
    if (options.persist !== false) {
      return saveServiceCatalog(target, updated, options);
    }
    return updated;
  }
  const existing = resolveServicesSource(target, options);
  return {
    project_id: isRecord(target) && typeof target.project_id === 'string' ? target.project_id : 'memory',
    version: 1,
    updated_at: new Date().toISOString(),
    services: existing.filter((item) => item.service_id !== targetId),
  };
}
