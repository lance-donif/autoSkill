import { textOrEmpty } from '../core/text.mts';
import { isRecord } from '../files.mts';

type UnknownRecord = Record<string, unknown>;

interface TypeSpec {
  types: string[];
  nullable: boolean;
  enum: unknown[] | null;
}

interface NormalizedSchema {
  required: string[];
  fields: Record<string, TypeSpec>;
}

export interface ContractViolation {
  code: string;
  severity: 'error';
  target: string;
  scope: string;
  field: string | null;
  expected: unknown;
  actual: unknown;
  message: string;
}

export interface ContractChange {
  code: string;
  target: string;
  field: string | null;
  previous?: unknown;
  next?: unknown;
  message: string;
}

export interface ContractVerificationResult {
  valid: boolean;
  violations: ContractViolation[];
  checked: { endpoints: number; events: number };
}

export interface ContractDiffResult {
  compatible: boolean;
  breaking_changes: ContractChange[];
  non_breaking_changes: ContractChange[];
  summary: {
    breaking_count: number;
    non_breaking_count: number;
    recommended_bump: 'major' | 'minor' | 'patch';
  };
}

const VALID_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null', 'any']);

function asRecords(value: unknown): UnknownRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function normalizeTypeSpec(spec: unknown): TypeSpec {
  if (typeof spec === 'string') {
    const parts = spec.split('|').map((part) => part.trim().toLowerCase()).filter(Boolean);
    const types = parts.length > 0 ? parts : ['any'];
    return { types, nullable: types.includes('null'), enum: null };
  }
  if (isRecord(spec)) {
    const rawTypes = Array.isArray(spec.type)
      ? spec.type
      : typeof spec.type === 'string'
        ? spec.type.split('|')
        : ['any'];
    const types = rawTypes.map((part) => String(part).trim().toLowerCase()).filter(Boolean);
    const nullable = spec.nullable === true || types.includes('null');
    const enumValues = Array.isArray(spec.enum) ? [...spec.enum] : null;
    return { types: types.length > 0 ? types : ['any'], nullable, enum: enumValues };
  }
  return { types: ['any'], nullable: true, enum: null };
}

function normalizeSchema(schema: unknown): NormalizedSchema {
  if (!isRecord(schema)) {
    return { required: [], fields: {} };
  }
  const rawFields = isRecord(schema.fields)
    ? schema.fields
    : isRecord(schema.properties)
      ? schema.properties
      : {};
  const required = Array.isArray(schema.required)
    ? [...new Set(schema.required.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())))]
    : [];
  const fields: Record<string, TypeSpec> = {};
  for (const [name, spec] of Object.entries(rawFields)) {
    fields[name] = normalizeTypeSpec(spec);
  }
  return { required, fields };
}

function valueTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesTypeSpec(value: unknown, spec: TypeSpec): boolean {
  if (value === null) return spec.nullable || spec.types.includes('any') || spec.types.includes('null');
  const actualType = valueTypeOf(value);
  const typeMatch = spec.types.includes('any')
    || spec.types.includes(actualType)
    || (actualType === 'integer' && spec.types.includes('number'));
  if (!typeMatch) return false;
  if (spec.enum && !spec.enum.includes(value)) return false;
  return true;
}

function isTypeSubset(narrower: TypeSpec, wider: TypeSpec): boolean {
  if (wider.types.includes('any')) return true;
  if (narrower.types.includes('any')) return false;
  if (narrower.nullable && !wider.nullable && !wider.types.includes('null')) return false;
  for (const typeName of narrower.types) {
    if (typeName === 'null') {
      if (!wider.nullable && !wider.types.includes('null')) return false;
      continue;
    }
    const covered = wider.types.includes(typeName)
      || (typeName === 'integer' && wider.types.includes('number'));
    if (!covered) return false;
  }
  if (wider.enum) {
    const widerEnum = wider.enum;
    if (!narrower.enum) return false;
    return narrower.enum.every((item) => widerEnum.includes(item));
  }
  return true;
}

function isTypeNarrowed(previousSpec: TypeSpec, nextSpec: TypeSpec): boolean {
  if (isTypeSubset(previousSpec, nextSpec)) return false;
  return true;
}

function formatTypeSpec(spec: TypeSpec): string {
  const base = spec.types.filter((t) => VALID_TYPES.has(t)).join('|') || 'any';
  const suffix = spec.nullable && !spec.types.includes('null') ? '|null' : '';
  return `${base}${suffix}`;
}

function endpointKey(endpoint: UnknownRecord): string {
  const method = typeof endpoint.method === 'string' ? endpoint.method.trim().toUpperCase() : 'GET';
  const path = typeof endpoint.path === 'string' ? endpoint.path.trim() : '';
  return `${method} ${path}`;
}

function validatePayloadAgainstSchema(
  payload: unknown,
  schema: NormalizedSchema,
  target: string,
  scope: string,
  violations: ContractViolation[],
): void {
  const data = isRecord(payload) ? payload : {};
  for (const fieldName of schema.required) {
    if (!(fieldName in data) || data[fieldName] === undefined) {
      violations.push({
        code: 'MISSING_REQUIRED_FIELD',
        severity: 'error',
        target,
        scope,
        field: fieldName,
        expected: 'present',
        actual: 'missing',
        message: `Missing required ${scope} field "${fieldName}" on ${target}`,
      });
    }
  }
  for (const [fieldName, spec] of Object.entries(schema.fields)) {
    if (!(fieldName in data) || data[fieldName] === undefined) continue;
    if (!matchesTypeSpec(data[fieldName], spec)) {
      violations.push({
        code: 'FIELD_TYPE_MISMATCH',
        severity: 'error',
        target,
        scope,
        field: fieldName,
        expected: formatTypeSpec(spec),
        actual: valueTypeOf(data[fieldName]),
        message: `Field "${fieldName}" on ${target} (${scope}) expected ${formatTypeSpec(spec)}, got ${valueTypeOf(data[fieldName])}`,
      });
    }
  }
}

function verifyHttpInteraction(
  contract: unknown,
  interaction: UnknownRecord,
  violations: ContractViolation[],
): void {
  const endpoints = isRecord(contract) ? asRecords(contract.endpoints) : [];
  const key = endpointKey(interaction);
  const endpoint = endpoints.find((item) => endpointKey(item) === key);
  if (!endpoint) {
    violations.push({
      code: 'ENDPOINT_NOT_FOUND',
      severity: 'error',
      target: key,
      scope: 'endpoint',
      field: null,
      expected: 'defined endpoint',
      actual: 'missing',
      message: `Endpoint ${key} is not defined in provider contract`,
    });
    return;
  }

  const allowedCodes = Array.isArray(endpoint.status_codes) ? endpoint.status_codes : [];
  if (allowedCodes.length > 0 && interaction.status_code !== undefined && !allowedCodes.includes(interaction.status_code)) {
    violations.push({
      code: 'UNEXPECTED_STATUS_CODE',
      severity: 'error',
      target: key,
      scope: 'response',
      field: 'status_code',
      expected: allowedCodes,
      actual: interaction.status_code,
      message: `Unexpected status code ${String(interaction.status_code)} for ${key}; expected one of [${allowedCodes.join(', ')}]`,
    });
  }

  if (interaction.request !== undefined) {
    validatePayloadAgainstSchema(interaction.request, normalizeSchema(endpoint.request ?? endpoint.request_schema), key, 'request', violations);
  }
  if (interaction.response !== undefined) {
    validatePayloadAgainstSchema(interaction.response, normalizeSchema(endpoint.response ?? endpoint.response_schema), key, 'response', violations);
  }
}

function verifyEventInteraction(
  contract: unknown,
  interaction: UnknownRecord,
  violations: ContractViolation[],
): void {
  const events = isRecord(contract) ? asRecords(contract.events) : [];
  const eventName = typeof interaction.event === 'string' ? interaction.event.trim() : '';
  const eventDef = events.find((item) => item.name === eventName);
  if (!eventDef) {
    violations.push({
      code: 'EVENT_NOT_FOUND',
      severity: 'error',
      target: eventName,
      scope: 'event',
      field: null,
      expected: 'defined event',
      actual: 'missing',
      message: `Event "${eventName}" is not defined in provider contract`,
    });
    return;
  }
  validatePayloadAgainstSchema(interaction.payload, normalizeSchema(eventDef.payload ?? eventDef), eventName, 'event', violations);
}

function compareConsumerEndpoint(
  providerEndpoint: UnknownRecord,
  consumerEndpoint: UnknownRecord,
  key: string,
  violations: ContractViolation[],
): void {
  const providerCodes = Array.isArray(providerEndpoint.status_codes) ? providerEndpoint.status_codes : [];
  const consumerCodes = Array.isArray(consumerEndpoint.status_codes) ? consumerEndpoint.status_codes : [];
  for (const code of consumerCodes) {
    if (providerCodes.length > 0 && !providerCodes.includes(code)) {
      violations.push({
        code: 'UNSUPPORTED_STATUS_CODE',
        severity: 'error',
        target: key,
        scope: 'response',
        field: 'status_code',
        expected: code,
        actual: providerCodes,
        message: `Provider ${key} does not declare expected status code ${String(code)}`,
      });
    }
  }

  const providerResp = normalizeSchema(providerEndpoint.response ?? providerEndpoint.response_schema);
  const consumerResp = normalizeSchema(consumerEndpoint.response ?? consumerEndpoint.response_schema);
  for (const fieldName of consumerResp.required) {
    if (!(fieldName in providerResp.fields) && !providerResp.required.includes(fieldName)) {
      violations.push({
        code: 'MISSING_PROVIDER_RESPONSE_FIELD',
        severity: 'error',
        target: key,
        scope: 'response',
        field: fieldName,
        expected: 'present in provider response',
        actual: 'missing',
        message: `Provider ${key} response is missing consumer-required field "${fieldName}"`,
      });
    } else if (!providerResp.required.includes(fieldName)) {
      violations.push({
        code: 'OPTIONAL_PROVIDER_RESPONSE_FIELD',
        severity: 'error',
        target: key,
        scope: 'response',
        field: fieldName,
        expected: 'required in provider response',
        actual: 'optional',
        message: `Provider ${key} response field "${fieldName}" is optional but required by consumer`,
      });
    }
  }
  for (const [fieldName, consumerSpec] of Object.entries(consumerResp.fields)) {
    const providerSpec = providerResp.fields[fieldName];
    if (!providerSpec) continue;
    if (!isTypeSubset(providerSpec, consumerSpec)) {
      violations.push({
        code: 'INCOMPATIBLE_RESPONSE_TYPE',
        severity: 'error',
        target: key,
        scope: 'response',
        field: fieldName,
        expected: formatTypeSpec(consumerSpec),
        actual: formatTypeSpec(providerSpec),
        message: `Provider ${key} field "${fieldName}" type ${formatTypeSpec(providerSpec)} is incompatible with consumer expectation ${formatTypeSpec(consumerSpec)}`,
      });
    }
  }
}

function verifyConsumerExpectation(
  providerContract: unknown,
  consumerContract: UnknownRecord,
  violations: ContractViolation[],
): { endpoints: number; events: number } {
  const providerRec = isRecord(providerContract) ? providerContract : null;
  const providerEndpoints = new Map(asRecords(providerRec?.endpoints).map((ep) => [endpointKey(ep), ep]));
  const providerEvents = new Map(asRecords(providerRec?.events).map((ev) => [textOrEmpty(ev.name), ev]));
  let checkedEndpoints = 0;
  let checkedEvents = 0;

  for (const consumerEp of asRecords(consumerContract.endpoints)) {
    checkedEndpoints += 1;
    const key = endpointKey(consumerEp);
    const providerEp = providerEndpoints.get(key);
    if (!providerEp) {
      violations.push({
        code: 'ENDPOINT_NOT_FOUND',
        severity: 'error',
        target: key,
        scope: 'endpoint',
        field: null,
        expected: 'defined endpoint',
        actual: 'missing',
        message: `Provider contract is missing consumer-expected endpoint ${key}`,
      });
      continue;
    }
    compareConsumerEndpoint(providerEp, consumerEp, key, violations);
  }

  for (const consumerEv of asRecords(consumerContract.events)) {
    checkedEvents += 1;
    const evName = textOrEmpty(consumerEv.name);
    const providerEv = providerEvents.get(evName);
    if (!providerEv) {
      violations.push({
        code: 'EVENT_NOT_FOUND',
        severity: 'error',
        target: evName,
        scope: 'event',
        field: null,
        expected: 'defined event',
        actual: 'missing',
        message: `Provider contract is missing consumer-expected event "${evName}"`,
      });
      continue;
    }
    const providerSchema = normalizeSchema(providerEv.payload ?? providerEv);
    const consumerSchema = normalizeSchema(consumerEv.payload ?? consumerEv);
    for (const fieldName of consumerSchema.required) {
      if (!(fieldName in providerSchema.fields) && !providerSchema.required.includes(fieldName)) {
        violations.push({
          code: 'MISSING_PROVIDER_EVENT_FIELD',
          severity: 'error',
          target: evName,
          scope: 'event',
          field: fieldName,
          expected: 'present in provider event',
          actual: 'missing',
          message: `Provider event "${evName}" is missing consumer-required field "${fieldName}"`,
        });
      } else if (!providerSchema.required.includes(fieldName)) {
        violations.push({
          code: 'OPTIONAL_PROVIDER_EVENT_FIELD',
          severity: 'error',
          target: evName,
          scope: 'event',
          field: fieldName,
          expected: 'required in provider event',
          actual: 'optional',
          message: `Provider event "${evName}" field "${fieldName}" is optional but required by consumer`,
        });
      }
    }
    for (const [fieldName, consumerSpec] of Object.entries(consumerSchema.fields)) {
      const providerSpec = providerSchema.fields[fieldName];
      if (!providerSpec) continue;
      if (!isTypeSubset(providerSpec, consumerSpec)) {
        violations.push({
          code: 'INCOMPATIBLE_EVENT_TYPE',
          severity: 'error',
          target: evName,
          scope: 'event',
          field: fieldName,
          expected: formatTypeSpec(consumerSpec),
          actual: formatTypeSpec(providerSpec),
          message: `Provider event "${evName}" field "${fieldName}" type ${formatTypeSpec(providerSpec)} is incompatible with consumer expectation ${formatTypeSpec(consumerSpec)}`,
        });
      }
    }
  }

  return { endpoints: checkedEndpoints, events: checkedEvents };
}

export function verifyContract(providerContract: unknown, subject: unknown): ContractVerificationResult {
  const violations: ContractViolation[] = [];
  if (!isRecord(subject)) {
    throw new TypeError('Verification subject must be an interaction or consumer contract object');
  }
  if (Array.isArray(subject.endpoints) || Array.isArray(subject.events)) {
    const checked = verifyConsumerExpectation(providerContract, subject, violations);
    return { valid: violations.length === 0, violations, checked };
  }
  if (subject.kind === 'event' || typeof subject.event === 'string') {
    verifyEventInteraction(providerContract, subject, violations);
    return { valid: violations.length === 0, violations, checked: { endpoints: 0, events: 1 } };
  }
  verifyHttpInteraction(providerContract, subject, violations);
  return { valid: violations.length === 0, violations, checked: { endpoints: 1, events: 0 } };
}

function diffRequestSchemas(
  target: string,
  prevSchema: NormalizedSchema,
  nextSchema: NormalizedSchema,
  breaking: ContractChange[],
  nonBreaking: ContractChange[],
): void {
  for (const fieldName of nextSchema.required) {
    if (!prevSchema.required.includes(fieldName)) {
      breaking.push({
        code: 'ADDED_REQUIRED_REQUEST_FIELD',
        target,
        field: fieldName,
        message: `Added required request field "${fieldName}" on ${target}`,
      });
    }
  }
  for (const fieldName of prevSchema.required) {
    if (!nextSchema.required.includes(fieldName) && fieldName in nextSchema.fields) {
      nonBreaking.push({
        code: 'RELAXED_REQUIRED_REQUEST_FIELD',
        target,
        field: fieldName,
        message: `Request field "${fieldName}" is no longer required on ${target}`,
      });
    }
  }
  for (const [fieldName, prevSpec] of Object.entries(prevSchema.fields)) {
    const nextSpec = nextSchema.fields[fieldName];
    if (!nextSpec) {
      breaking.push({
        code: 'REMOVED_REQUEST_FIELD',
        target,
        field: fieldName,
        message: `Removed request field "${fieldName}" on ${target}`,
      });
      continue;
    }
    if (isTypeNarrowed(prevSpec, nextSpec)) {
      breaking.push({
        code: 'NARROWED_TYPE',
        target,
        field: fieldName,
        previous: formatTypeSpec(prevSpec),
        next: formatTypeSpec(nextSpec),
        message: `Narrowed request field "${fieldName}" type from ${formatTypeSpec(prevSpec)} to ${formatTypeSpec(nextSpec)} on ${target}`,
      });
    } else if (formatTypeSpec(prevSpec) !== formatTypeSpec(nextSpec)) {
      nonBreaking.push({
        code: 'WIDENED_TYPE',
        target,
        field: fieldName,
        previous: formatTypeSpec(prevSpec),
        next: formatTypeSpec(nextSpec),
        message: `Widened request field "${fieldName}" type from ${formatTypeSpec(prevSpec)} to ${formatTypeSpec(nextSpec)} on ${target}`,
      });
    }
  }
  for (const fieldName of Object.keys(nextSchema.fields)) {
    if (!(fieldName in prevSchema.fields) && !nextSchema.required.includes(fieldName)) {
      nonBreaking.push({
        code: 'ADDED_OPTIONAL_REQUEST_FIELD',
        target,
        field: fieldName,
        message: `Added optional request field "${fieldName}" on ${target}`,
      });
    }
  }
}

function diffOutputSchemas(
  target: string,
  prevSchema: NormalizedSchema,
  nextSchema: NormalizedSchema,
  scope: 'event' | 'response',
  breaking: ContractChange[],
  nonBreaking: ContractChange[],
): void {
  for (const [fieldName, prevSpec] of Object.entries(prevSchema.fields)) {
    const nextSpec = nextSchema.fields[fieldName];
    if (!nextSpec) {
      breaking.push({
        code: scope === 'event' ? 'REMOVED_EVENT_FIELD' : 'REMOVED_RESPONSE_FIELD',
        target,
        field: fieldName,
        message: `Removed ${scope} field "${fieldName}" on ${target}`,
      });
      continue;
    }
    if (!isTypeSubset(nextSpec, prevSpec)) {
      breaking.push({
        code: 'INCOMPATIBLE_OUTPUT_TYPE',
        target,
        field: fieldName,
        previous: formatTypeSpec(prevSpec),
        next: formatTypeSpec(nextSpec),
        message: `Changed ${scope} field "${fieldName}" type from ${formatTypeSpec(prevSpec)} to ${formatTypeSpec(nextSpec)} on ${target} in a breaking way`,
      });
    } else if (formatTypeSpec(prevSpec) !== formatTypeSpec(nextSpec)) {
      nonBreaking.push({
        code: 'NARROWED_OUTPUT_TYPE',
        target,
        field: fieldName,
        previous: formatTypeSpec(prevSpec),
        next: formatTypeSpec(nextSpec),
        message: `Narrowed ${scope} field "${fieldName}" type from ${formatTypeSpec(prevSpec)} to ${formatTypeSpec(nextSpec)} on ${target}`,
      });
    }
  }
  for (const fieldName of prevSchema.required) {
    if (!nextSchema.required.includes(fieldName) && fieldName in nextSchema.fields) {
      breaking.push({
        code: 'WEAKENED_RESPONSE_REQUIREMENT',
        target,
        field: fieldName,
        message: `Previously required ${scope} field "${fieldName}" became optional on ${target}`,
      });
    }
  }
  for (const fieldName of Object.keys(nextSchema.fields)) {
    if (!(fieldName in prevSchema.fields)) {
      nonBreaking.push({
        code: scope === 'event' ? 'ADDED_EVENT_FIELD' : 'ADDED_RESPONSE_FIELD',
        target,
        field: fieldName,
        message: `Added ${scope} field "${fieldName}" on ${target}`,
      });
    }
  }
}

function diffEndpointPair(
  key: string,
  prevEp: UnknownRecord,
  nextEp: UnknownRecord,
  breaking: ContractChange[],
  nonBreaking: ContractChange[],
): void {
  const prevCodes = Array.isArray(prevEp.status_codes) ? prevEp.status_codes : [];
  const nextCodes = Array.isArray(nextEp.status_codes) ? nextEp.status_codes : [];
  for (const code of prevCodes) {
    if (nextCodes.length > 0 && !nextCodes.includes(code)) {
      breaking.push({
        code: 'REMOVED_STATUS_CODE',
        target: key,
        field: 'status_code',
        previous: code,
        message: `Removed status code ${String(code)} from ${key}`,
      });
    }
  }
  for (const code of nextCodes) {
    if (prevCodes.length > 0 && !prevCodes.includes(code)) {
      nonBreaking.push({
        code: 'ADDED_STATUS_CODE',
        target: key,
        field: 'status_code',
        next: code,
        message: `Added status code ${String(code)} to ${key}`,
      });
    }
  }
  diffRequestSchemas(
    key,
    normalizeSchema(prevEp.request ?? prevEp.request_schema),
    normalizeSchema(nextEp.request ?? nextEp.request_schema),
    breaking,
    nonBreaking,
  );
  diffOutputSchemas(
    key,
    normalizeSchema(prevEp.response ?? prevEp.response_schema),
    normalizeSchema(nextEp.response ?? nextEp.response_schema),
    'response',
    breaking,
    nonBreaking,
  );
}

export function diffContractVersions(previousContract: unknown, nextContract: unknown): ContractDiffResult {
  const breaking: ContractChange[] = [];
  const nonBreaking: ContractChange[] = [];

  const prevRec = isRecord(previousContract) ? previousContract : null;
  const nextRec = isRecord(nextContract) ? nextContract : null;

  const prevEndpoints = new Map(asRecords(prevRec?.endpoints).map((ep) => [endpointKey(ep), ep]));
  const nextEndpoints = new Map(asRecords(nextRec?.endpoints).map((ep) => [endpointKey(ep), ep]));

  for (const [key, prevEp] of prevEndpoints.entries()) {
    const nextEp = nextEndpoints.get(key);
    if (!nextEp) {
      breaking.push({ code: 'REMOVED_ENDPOINT', target: key, field: null, message: `Removed endpoint ${key}` });
      continue;
    }
    diffEndpointPair(key, prevEp, nextEp, breaking, nonBreaking);
  }
  for (const key of nextEndpoints.keys()) {
    if (!prevEndpoints.has(key)) {
      nonBreaking.push({ code: 'ADDED_ENDPOINT', target: key, field: null, message: `Added endpoint ${key}` });
    }
  }

  const prevEvents = new Map(asRecords(prevRec?.events).map((ev) => [textOrEmpty(ev.name), ev]));
  const nextEvents = new Map(asRecords(nextRec?.events).map((ev) => [textOrEmpty(ev.name), ev]));

  for (const [name, prevEv] of prevEvents.entries()) {
    const nextEv = nextEvents.get(name);
    if (!nextEv) {
      breaking.push({ code: 'REMOVED_EVENT', target: name, field: null, message: `Removed event "${name}"` });
      continue;
    }
    diffOutputSchemas(
      name,
      normalizeSchema(prevEv.payload ?? prevEv),
      normalizeSchema(nextEv.payload ?? nextEv),
      'event',
      breaking,
      nonBreaking,
    );
  }
  for (const name of nextEvents.keys()) {
    if (!prevEvents.has(name)) {
      nonBreaking.push({ code: 'ADDED_EVENT', target: name, field: null, message: `Added event "${name}"` });
    }
  }

  const recommendedBump: 'major' | 'minor' | 'patch' = breaking.length > 0 ? 'major' : nonBreaking.length > 0 ? 'minor' : 'patch';
  return {
    compatible: breaking.length === 0,
    breaking_changes: breaking,
    non_breaking_changes: nonBreaking,
    summary: {
      breaking_count: breaking.length,
      non_breaking_count: nonBreaking.length,
      recommended_bump: recommendedBump,
    },
  };
}
