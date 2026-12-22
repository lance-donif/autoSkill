import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as defaultOpsMod from '../../plugin/host-operations.mts';
import { toolDefinitions as defaultToolDefinitions } from '../../plugin/host-tools.mts';
import * as defaultDbMod from '../../skills/autoskill/app/autoskill/database.mts';
import * as defaultPathsMod from '../../skills/autoskill/app/autoskill/paths.mts';
import { createApp as defaultCreateApp } from '../../skills/autoskill/app/autoskill/server/app.mts';
import * as defaultCacheMod from '../../skills/autoskill/app/autoskill/server/metrics-cache.mts';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface PluginPropertySchema {
  properties?: Record<string, PluginPropertySchema>;
  additionalProperties?: boolean;
  enum?: unknown[];
}

interface PluginToolDefinition {
  name: string;
  parameters?: {
    required?: string[];
    additionalProperties?: boolean;
    properties?: Record<string, PluginPropertySchema>;
  };
}

interface DeclaredToolFields {
  top: string[];
  query?: string[];
  additionalQueryAllowed?: boolean;
  payload?: string[];
  additionalPayloadAllowed?: boolean;
  additionalTopAllowed: boolean;
}

interface ProjectedTool {
  name: string;
  required: string[];
  additionalProperties: boolean;
  topProperties: string[];
  queryProperties: string[];
  payloadProperties: string[];
  enums: {
    resource?: unknown[];
    operation?: unknown[];
  };
}

interface ConsumedToolFields {
  top: string[];
  query?: string[];
  payload?: string[];
}

interface AppBundle {
  appSrc: string;
  appFns: Map<string, string>;
}

interface CliOptionMeta {
  required?: boolean;
  type?: string;
  nargs?: string | number;
  action?: string;
  choices?: unknown[];
}

interface CliOptionEntry {
  names: string[];
  primary: string;
  required: boolean;
  type?: string;
  nargs?: string | number;
  action?: string;
  choices?: unknown[];
}

interface CliGrammarRule {
  name?: string;
  subcommand?: unknown;
  options?: Array<[string[], CliOptionMeta?]>;
}

const REGEX_PRECEDERS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '~', '^', '+', '-', '*', '%', '<', '>',
]);
const REGEX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'await', 'yield',
]);

function isRegexStart(src: string, slashIdx: number): boolean {
  let idx = slashIdx - 1;
  while (idx >= 0 && /\s/.test(src[idx] ?? '')) {
    idx -= 1;
  }
  if (idx < 0 || REGEX_PRECEDERS.has(src[idx] ?? '')) return true;
  if (!/[A-Za-z_$]/.test(src[idx] ?? '')) return false;
  const end = idx + 1;
  while (idx >= 0 && /[\w$]/.test(src[idx] ?? '')) {
    idx -= 1;
  }
  return REGEX_KEYWORDS.has(src.slice(idx + 1, end));
}

function skipQuotedString(src: string, quoteIdx: number): number {
  const quote = src[quoteIdx];
  let idx = quoteIdx + 1;
  while (idx < src.length) {
    if (src[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (src[idx] === quote) return idx + 1;
    idx += 1;
  }
  return src.length;
}

function skipRegexLiteral(src: string, slashIdx: number): number {
  let idx = slashIdx + 1;
  let inClass = false;
  while (idx < src.length) {
    if (src[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (src[idx] === '\n') return slashIdx + 1;
    if (src[idx] === '[') inClass = true;
    else if (src[idx] === ']') inClass = false;
    else if (src[idx] === '/' && !inClass) {
      idx += 1;
      while (idx < src.length && /[a-z]/i.test(src[idx] ?? '')) {
        idx += 1;
      }
      return idx;
    }
    idx += 1;
  }
  return idx;
}

function skipTemplateLiteral(src: string, backtickIdx: number): number {
  let idx = backtickIdx + 1;
  while (idx < src.length) {
    if (src[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (src[idx] === '$' && src[idx + 1] === '{') {
      idx = findBalancedEnd(src, idx + 1, '{', '}');
      continue;
    }
    if (src[idx] === '`') return idx + 1;
    idx += 1;
  }
  return src.length;
}

function advanceNonCodeToken(src: string, idx: number): number {
  const ch = src[idx];
  const next = src[idx + 1];
  if (ch === '/' && next === '/') {
    const nl = src.indexOf('\n', idx + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const end = src.indexOf('*/', idx + 2);
    return end === -1 ? src.length : end + 2;
  }
  if (ch === '/' && isRegexStart(src, idx)) return skipRegexLiteral(src, idx);
  if (ch === "'" || ch === '"') return skipQuotedString(src, idx);
  if (ch === '`') return skipTemplateLiteral(src, idx);
  return idx;
}

function findBalancedEnd(src: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let idx = openIdx;
  while (idx < src.length) {
    const nextIdx = advanceNonCodeToken(src, idx);
    if (nextIdx !== idx) {
      idx = nextIdx;
      continue;
    }
    if (src[idx] === openChar) depth += 1;
    else if (src[idx] === closeChar) {
      depth -= 1;
      if (depth === 0) return idx + 1;
    }
    idx += 1;
  }
  return src.length;
}

function extractBalanced(src: string, openIdx: number, openChar = '(', closeChar = ')'): string {
  return src.slice(openIdx, findBalancedEnd(src, openIdx, openChar, closeChar));
}

function extractNamedBlocks(src: string, { skipPrefix = '' }: { skipPrefix?: string } = {}): Map<string, string> {
  const fns = new Map<string, string>();
  const declRe = /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of src.matchAll(declRe)) {
    const name = match[1] ?? '';
    if (!name || (skipPrefix && name.startsWith(skipPrefix))) continue;
    const openParen = (match.index ?? 0) + match[0].length - 1;
    const params = extractBalanced(src, openParen, '(', ')');
    const braceIdx = src.indexOf('{', openParen + params.length);
    if (braceIdx !== -1 && braceIdx - (openParen + params.length) < 24) {
      fns.set(name, `${params} ${extractBalanced(src, braceIdx, '{', '}')}`);
    }
  }
  const arrowRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g;
  for (const match of src.matchAll(arrowRe)) {
    const name = match[1] ?? '';
    if (!name || (skipPrefix && name.startsWith(skipPrefix))) continue;
    let bodyIdx = (match.index ?? 0) + match[0].length;
    while (bodyIdx < src.length && /\s/.test(src[bodyIdx] ?? '')) {
      bodyIdx += 1;
    }
    if (src[bodyIdx] === '{') fns.set(name, match[0] + extractBalanced(src, bodyIdx, '{', '}'));
    else if (src[bodyIdx] === '(') fns.set(name, match[0] + extractBalanced(src, bodyIdx, '(', ')'));
  }
  return fns;
}

function extractMethodBlock(classSrc: string, methodName: string): string {
  const re = new RegExp(`\\b(?:async\\s+)?${methodName}\\s*\\(`);
  const match = re.exec(classSrc);
  if (!match) return '';
  const openParen = match.index + match[0].length - 1;
  const params = extractBalanced(classSrc, openParen, '(', ')');
  const braceIdx = classSrc.indexOf('{', openParen + params.length);
  if (braceIdx === -1) return '';
  return `${params} ${extractBalanced(classSrc, braceIdx, '{', '}')}`;
}

function addRegexCaptures(targetSet: Set<string>, text: string, regex: RegExp, groupIdx = 1): void {
  for (const match of text.matchAll(regex)) {
    const cap = match[groupIdx];
    if (cap) targetSet.add(cap);
  }
}

function collectLoopIndexedFields(fields: Set<string>, code: string, alias: string): void {
  const forOfRe = /for\s*\(\s*const\s+([A-Za-z_$][\w$]*)\s+of\s*\[([^\]]+)\]\s*\)\s*\{([\s\S]*?)\}/g;
  for (const match of code.matchAll(forOfRe)) {
    const iterVar = match[1] ?? '';
    const listExpr = match[2] ?? '';
    const body = match[3] ?? '';
    if (body.includes(`${alias}[${iterVar}]`) || body.includes(`Object.hasOwn(${alias}, ${iterVar})`)) {
      addRegexCaptures(fields, listExpr, /['"`]([A-Za-z_$][\w$]*)['"`]/g);
    }
  }
  const filterArrayRe = /\[([^\]]+)\]\s*\.filter\(\s*\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*([^)]+)\)/g;
  for (const match of code.matchAll(filterArrayRe)) {
    const listExpr = match[1] ?? '';
    const iterVar = match[2] ?? '';
    const cond = match[3] ?? '';
    if (cond.includes(`${alias}[${iterVar}]`)) {
      addRegexCaptures(fields, listExpr, /['"`]([A-Za-z_$][\w$]*)['"`]/g);
    }
  }
}

function collectObjectReads(code: string, aliases: string[]): Set<string> {
  const fields = new Set<string>();
  for (const alias of aliases) {
    addRegexCaptures(fields, code, new RegExp(`(?<![.\\w$])${alias}(?:\\?\\.|\\.)([A-Za-z_$][\\w$]*)`, 'g'));
    addRegexCaptures(
      fields,
      code,
      new RegExp(`Object\\.hasOwn\\(\\s*${alias}\\s*,\\s*['"\`]([A-Za-z_$][\\w$]*)['"\`]\\s*\\)`, 'g'),
    );
    const destructRe = new RegExp(`\\{([^}]+)\\}\\s*=\\s*${alias}\\b`, 'g');
    for (const match of code.matchAll(destructRe)) {
      const inner = match[1] ?? '';
      for (const item of inner.split(',')) {
        const key = (item.trim().split(/[:=]/)[0] ?? '').trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key) && !key.startsWith('...')) fields.add(key);
      }
    }
    collectLoopIndexedFields(fields, code, alias);
  }
  return fields;
}

function scanPluginConsumedSource(resolvedRoot: string): Record<string, ConsumedToolFields> {
  const serviceSrc = readFileSync(resolve(resolvedRoot, 'plugin/host-service.mts'), 'utf8');
  const opsSrc = readFileSync(resolve(resolvedRoot, 'plugin/host-operations.mts'), 'utf8');
  const filesSrc = readFileSync(resolve(resolvedRoot, 'plugin/host-files.mts'), 'utf8');

  const serviceFns = extractNamedBlocks(serviceSrc);
  const opsFns = extractNamedBlocks(opsSrc);

  const readMethods = ['read', 'context', 'readRun'].map((m) => extractMethodBlock(serviceSrc, m)).join('\n');
  const replayPageBlock = serviceFns.get('replayPage') ?? '';
  const readOpsBlock = [opsFns.get('readRoute') ?? '', opsFns.get('identityOf') ?? ''].join('\n');
  const reportFilesSig = /export\s+async\s+function\s+reportFiles\s*\([^,]+,[^,]+,\s*\{([^}]+)\}/.exec(filesSrc);

  const readTop = collectObjectReads(readMethods, ['args']);
  const readQuery = collectObjectReads(`${readMethods}\n${replayPageBlock}\n${readOpsBlock}`, [
    'query',
    'effectiveQuery',
    'payload',
  ]);
  for (const match of readOpsBlock.matchAll(/pick\(\s*query\s*,\s*\[([^\]]+)\]/g)) {
    addRegexCaptures(readQuery, match[1] ?? '', /['"`]([A-Za-z_$][\w$]*)['"`]/g);
  }
  addRegexCaptures(readQuery, readOpsBlock, /(?:encoded|target)\(\s*query\s*,[^,]+,\s*['"`]([^'"`]+)['"`]\s*\)/g);
  if (reportFilesSig?.[1]) {
    for (const part of reportFilesSig[1].split(',')) {
      const key = (part.trim().split(/[:=]/)[0] ?? '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(key)) readQuery.add(key);
    }
  }

  const taskMethods = ['task', 'dispatch'].map((m) => extractMethodBlock(serviceSrc, m)).join('\n');
  const taskHelpers = [
    'enrichCaseSubmitPayload',
    'requestTimeoutMs',
    'collectFrozenIdsFromOp',
    'slimGoalPayload',
    'extractCompactionPatch',
    'syncBrowserContextOnBinding',
  ]
    .map((name) => serviceFns.get(name) ?? '')
    .join('\n');
  const taskOpsHelpers = ['taskRoute', 'coverageRoute', 'sessionEnvelope', 'scalarQuery', 'identityOf']
    .map((name) => opsFns.get(name) ?? '')
    .join('\n');

  const taskTop = collectObjectReads(taskMethods, ['args']);
  const taskPayload = collectObjectReads(`${taskMethods}\n${taskHelpers}\n${taskOpsHelpers}`, [
    'payload',
    'enriched',
    'supplied',
    'next',
  ]);
  addRegexCaptures(
    taskPayload,
    taskOpsHelpers,
    /(?:encoded|target)\(\s*payload\s*,[^,]+,\s*['"`]([^'"`]+)['"`]\s*\)/g,
  );

  const browserMethods = ['browser', 'buildBrowserRequest', 'assertBrowserPreSendGate']
    .map((m) => extractMethodBlock(serviceSrc, m))
    .join('\n');
  const browserTop = collectObjectReads(browserMethods, ['args']);

  return {
    autoskill_read: { top: [...readTop].sort(), query: [...readQuery].sort() },
    autoskill_task: { top: [...taskTop].sort(), payload: [...taskPayload].sort() },
    autoskill_browser: { top: [...browserTop].sort() },
  };
}

interface OpsModuleShape {
  READ_RESOURCES: Iterable<string>;
  TASK_OPERATIONS: Iterable<string>;
  MODEL_TASK_OPERATIONS: Iterable<string>;
  COVERAGE_OPERATIONS: Iterable<string>;
  taskRoute: (operation: string, payload: Record<string, unknown>, identity: Record<string, unknown>, reqId: string) => {
    method: string;
    path: string;
  };
}

async function loadPluginModules(resolvedRoot: string): Promise<{
  toolDefinitions: (service: unknown) => PluginToolDefinition[];
  opsMod: OpsModuleShape;
}> {
  if (resolvedRoot === REPO_ROOT) {
    return {
      toolDefinitions: defaultToolDefinitions as unknown as (service: unknown) => PluginToolDefinition[],
      opsMod: defaultOpsMod as unknown as OpsModuleShape,
    };
  }
  const toolsMod = await import(pathToFileURL(resolve(resolvedRoot, 'plugin/host-tools.mts')).href) as {
    toolDefinitions: (service: unknown) => PluginToolDefinition[];
  };
  const opsMod = await import(pathToFileURL(resolve(resolvedRoot, 'plugin/host-operations.mts')).href) as OpsModuleShape;
  return { toolDefinitions: toolsMod.toolDefinitions, opsMod };
}

function projectToolDefinition(
  def: PluginToolDefinition,
  declaredFieldsByTool: Record<string, DeclaredToolFields>,
): { fieldCount: number; tool: ProjectedTool } {
  const props = def.parameters?.properties ?? {};
  const top = Object.keys(props);
  const query = Object.keys(props.query?.properties ?? {});
  const payload = Object.keys(props.payload?.properties ?? {});
  const resourceEnum = Array.isArray(props.resource?.enum) ? [...props.resource.enum] : [];
  const operationEnum = Array.isArray(props.operation?.enum) ? [...props.operation.enum] : [];

  declaredFieldsByTool[def.name] = {
    top,
    ...(props.query ? { query, additionalQueryAllowed: props.query.additionalProperties === true } : {}),
    ...(props.payload ? { payload, additionalPayloadAllowed: props.payload.additionalProperties === true } : {}),
    additionalTopAllowed: def.parameters?.additionalProperties === true,
  };

  return {
    fieldCount: top.length + query.length + payload.length,
    tool: {
      name: def.name,
      required: [...(def.parameters?.required ?? [])],
      additionalProperties: def.parameters?.additionalProperties ?? true,
      topProperties: top,
      queryProperties: query,
      payloadProperties: payload,
      enums: {
        ...(resourceEnum.length ? { resource: resourceEnum } : {}),
        ...(operationEnum.length ? { operation: operationEnum } : {}),
      },
    },
  };
}

interface PluginLayerReport {
  tools: ProjectedTool[];
  readResources: string[];
  taskOperations: string[];
  modelTaskOperations: string[];
  coverageOperations: string[];
  declaredFieldsByTool: Record<string, DeclaredToolFields>;
  consumedFieldsByTool: Record<string, ConsumedToolFields>;
}

async function scanPluginLayer(resolvedRoot: string): Promise<{
  opsMod: OpsModuleShape;
  declaredPluginFieldCount: number;
  plugin: PluginLayerReport;
}> {
  const { toolDefinitions, opsMod } = await loadPluginModules(resolvedRoot);
  const mockService = {
    read: async () => ({}),
    task: async () => ({}),
    browser: async () => ({}),
  };
  const defs = toolDefinitions(mockService);

  const declaredFieldsByTool: Record<string, DeclaredToolFields> = {};
  let declaredPluginFieldCount = 0;
  const tools: ProjectedTool[] = [];
  for (const def of defs) {
    const projected = projectToolDefinition(def, declaredFieldsByTool);
    declaredPluginFieldCount += projected.fieldCount;
    tools.push(projected.tool);
  }

  const consumedFieldsByTool = scanPluginConsumedSource(resolvedRoot);
  return {
    opsMod,
    declaredPluginFieldCount,
    plugin: {
      tools,
      readResources: [...opsMod.READ_RESOURCES],
      taskOperations: [...opsMod.TASK_OPERATIONS],
      modelTaskOperations: [...opsMod.MODEL_TASK_OPERATIONS],
      coverageOperations: [...opsMod.COVERAGE_OPERATIONS],
      declaredFieldsByTool,
      consumedFieldsByTool,
    },
  };
}

function extractSetLiterals(src: string, constName: string): Set<string> {
  const out = new Set<string>();
  const re = new RegExp(`const\\s+${constName}\\s*=\\s*new\\s+Set\\(\\[([\\s\\S]*?)\\]\\)`);
  const match = re.exec(src);
  if (!match) return out;
  addRegexCaptures(out, match[1] ?? '', /['"`]([^'"`]+)['"`]/g);
  return out;
}

function scanBrowserCapabilities(resolvedRoot: string, appBundle: AppBundle): {
  browserSubcommands: string[];
  browserFlags: string[];
} {
  const pageActionsSrc = readFileSync(
    resolve(resolvedRoot, 'skills/autoskill/app/autoskill/recorder/page-actions.mts'),
    'utf8',
  );
  const sessionSrc = readFileSync(
    resolve(resolvedRoot, 'skills/autoskill/app/autoskill/recorder/session.mts'),
    'utf8',
  );
  const screenshotsSrc = readFileSync(
    resolve(resolvedRoot, 'skills/autoskill/app/autoskill/recorder/screenshots.mts'),
    'utf8',
  );
  const cliSrc = readFileSync(resolve(resolvedRoot, 'skills/autoskill/app/autoskill/cli.mts'), 'utf8');
  const { appSrc, appFns } = appBundle;

  const rawDenied = extractSetLiterals(appSrc, 'RAW_DENIED');
  const sessionDenied = extractSetLiterals(sessionSrc, 'DENIED');
  const deniedFlags = new Set([
    ...extractSetLiterals(sessionSrc, 'DENIED_FLAGS'),
    ...extractSetLiterals(appSrc, 'RAW_DENIED_FLAGS'),
  ]);

  const cliHandled = new Set<string>();
  addRegexCaptures(cliHandled, cliSrc, /\bargs\.args\?\.\[0\]\s*===\s*'([a-z][\w-]*)'/g);

  const subcommands = new Set(cliHandled);
  addRegexCaptures(subcommands, pageActionsSrc, /\bop\s*===\s*'([a-z][\w-]*)'/g);
  for (const match of pageActionsSrc.matchAll(/\[([^\]]+)\]\.includes\(op\)/g)) {
    addRegexCaptures(subcommands, match[1] ?? '', /'([a-z][\w-]*)'/g);
  }
  addRegexCaptures(subcommands, sessionSrc, /\bcommand\s*===\s*'([a-z][\w-]*)'/g);
  for (const match of sessionSrc.matchAll(/\[([^\]]+)\]\.includes\(command\)/g)) {
    addRegexCaptures(subcommands, match[1] ?? '', /'([a-z][\w-]*)'/g);
  }
  for (const item of extractSetLiterals(sessionSrc, 'TARGETED')) {
    subcommands.add(item);
  }

  const rawBrowserCode = [
    appFns.get('executeBrowserRaw') ?? '',
    appFns.get('isInlineAssertCommand') ?? '',
  ].join('\n');
  addRegexCaptures(subcommands, rawBrowserCode, /\bargs\[0\]\s*[!=]==\s*'([a-z][\w-]*)'/g);
  for (const setName of [
    'RAW_ALLOWED_COMMANDS',
    'RAW_TARGETED_NO_VAL',
    'RAW_TARGETED_WITH_VAL',
    'RAW_INTERACTIVE_OPS',
    'RAW_LAUNCH_COMMANDS',
    'PAGE_VIEW_INVALIDATING_OPS',
    'REF_VALIDATED_WRITE_OPS',
  ]) {
    for (const item of extractSetLiterals(appSrc, setName)) {
      subcommands.add(item);
    }
  }

  for (const cmd of subcommands) {
    if (rawDenied.has(cmd) && sessionDenied.has(cmd) && !cliHandled.has(cmd)) {
      subcommands.delete(cmd);
    }
  }

  const sessionFns = extractNamedBlocks(sessionSrc);
  const screenshotFns = extractNamedBlocks(screenshotsSrc);
  const cliFns = extractNamedBlocks(cliSrc);
  const flagChunks = [
    pageActionsSrc,
    screenshotFns.get('arguments_') ?? '',
    sessionFns.get('parseSnapshotArgs') ?? '',
    sessionFns.get('recordingLinks') ?? '',
    sessionFns.get('browser') ?? '',
    cliFns.get('readBatchInvocation') ?? '',
    cliFns.get('dispatchRecording') ?? '',
    appFns.get('rawScreenshotArgs') ?? '',
    appFns.get('parseBrowserRawRequest') ?? '',
    appFns.get('parseInlineAssertArgs') ?? '',
    appFns.get('parseRawSnapshotQuery') ?? '',
    appFns.get('executeBrowserRaw') ?? '',
  ];

  const flags = new Set<string>();
  for (const flag of extractSetLiterals(pageActionsSrc, 'VALUE_TAKING_FLAGS')) {
    if (!deniedFlags.has(flag)) flags.add(flag);
  }
  for (const chunk of flagChunks) {
    for (const match of chunk.matchAll(/['"](-{1,2}[A-Za-z][\w-]*)=?['"]/g)) {
      const cap = match[1];
      if (cap && !deniedFlags.has(cap)) flags.add(cap);
    }
  }

  return {
    browserSubcommands: [...subcommands].sort(),
    browserFlags: [...flags].sort(),
  };
}

function projectCliOptionEntry(
  names: string[],
  meta: CliOptionMeta = {},
): { isFlag: boolean; entry: CliOptionEntry } {
  const primary = names[0] ?? '';
  return {
    isFlag: primary.startsWith('-'),
    entry: {
      names: [...names],
      primary,
      required: Boolean(meta.required),
      ...(meta.type ? { type: meta.type } : {}),
      ...(meta.nargs ? { nargs: meta.nargs } : {}),
      ...(meta.action ? { action: meta.action } : {}),
      ...(Array.isArray(meta.choices) ? { choices: [...meta.choices] } : {}),
    },
  };
}

function scanCliLayer(resolvedRoot: string, appBundle: AppBundle) {
  const optionsPath = resolve(resolvedRoot, 'skills/autoskill/app/autoskill/cli-options.json');
  const grammar = JSON.parse(readFileSync(optionsPath, 'utf8')) as CliGrammarRule[];
  const totalOptions = grammar.reduce((sum, rule) => sum + (rule.options?.length ?? 0), 0);

  const leafCommands = grammar
    .filter((rule): rule is CliGrammarRule & { name: string } => Boolean(rule.name && !rule.subcommand))
    .map((rule) => {
      const options: CliOptionEntry[] = [];
      const positionals: CliOptionEntry[] = [];
      for (const [names, meta] of rule.options ?? []) {
        const projected = projectCliOptionEntry(names, meta);
        if (projected.isFlag) options.push(projected.entry);
        else {
          positionals.push(projected.entry);
        }
      }
      return {
        name: rule.name,
        tokens: rule.name.split(' '),
        options,
        positionals,
        optionCount: options.length + positionals.length,
      };
    });

  const { browserSubcommands, browserFlags } = scanBrowserCapabilities(resolvedRoot, appBundle);
  return {
    leafCommands,
    totalOptions,
    browserSubcommands,
    browserFlags,
  };
}

interface StaticRouteInfo {
  sourceFile: string;
  consumedBodyFields: string[];
  consumedQueryFields: string[];
}

interface RouteQueueItem {
  code: string;
  trackBody: boolean;
  trackQuery: boolean;
  depth: number;
}

interface RawAppRoute {
  methods: Iterable<string>;
  path: string;
  names?: string[];
  schema?: {
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
  };
  regex: RegExp;
}

interface CompiledRoute {
  key: string;
  method: string;
  methods: string[];
  path: string;
  pathParams: string[];
  querySchema: Record<string, unknown> | null;
  bodySchema: Record<string, unknown> | null;
  declaredQueryFields: string[];
  consumedBodyFields: string[];
  consumedQueryFields: string[];
  sourceFile: string | null;
  regex: RegExp;
}

function collectCoverageFilterFields(targetSet: Set<string>, code: string): void {
  addRegexCaptures(targetSet, code, /\bpickScalarParam\s*\([^,]+,[^,]+,\s*['"`]([^'"`]+)['"`]\s*\)/g);
  const filterRe =
    /\b(?:collectFilterValues|hasExplicitEmptyArrayInput)\s*\([^,]+,[^,]+,\s*['"`]([^'"`]+)['"`]\s*,\s*['"`]([^'"`]+)['"`]\s*\)/g;
  for (const match of code.matchAll(filterRe)) {
    if (match[1]) targetSet.add(match[1]);
    if (match[2]) targetSet.add(match[2]);
  }
}

function extractRouteFieldsFromSnippet(
  code: string,
  { trackBody = true, trackQuery = true }: { trackBody?: boolean; trackQuery?: boolean } = {},
): { bodyFields: Set<string>; queryFields: Set<string> } {
  const bodyFields = new Set<string>();
  const queryFields = new Set<string>();

  if (trackBody) {
    const aliases = ['body'];
    if (/\bconst\s+rec\s*=\s*isRecord\(body\)/.test(code)) aliases.push('rec');
    for (const field of collectObjectReads(code, aliases)) {
      bodyFields.add(field);
    }
    collectCoverageFilterFields(bodyFields, code);
  }

  if (trackQuery) {
    addRegexCaptures(
      queryFields,
      code,
      /\bquery_params(?:\?\.|\.)(?:get|getlist|has)\s*\(\s*['"`]([^'"`]+)['"`]/g,
    );
    const aliasRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*request(?:\?\.)?\.query_params\b/g;
    for (const aliasMatch of code.matchAll(aliasRe)) {
      const alias = aliasMatch[1] ?? '';
      if (!alias) continue;
      addRegexCaptures(
        queryFields,
        code,
        new RegExp(`(?<![.\\w$])${alias}(?:\\?\\.|\\.)(?:get|getlist|has)\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]`, 'g'),
      );
    }
    addRegexCaptures(queryFields, code, /\breadQueryValues\s*\([^,]+,\s*['"`]([^'"`]+)['"`]\s*\)/g);
    collectCoverageFilterFields(queryFields, code);
  }

  return { bodyFields, queryFields };
}

function enqueueCalledHelpers(
  current: RouteQueueItem,
  localFns: Map<string, string>,
  visited: Set<string>,
  queue: RouteQueueItem[],
): void {
  for (const match of current.code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const fnName = match[1] ?? '';
    const fnCode = localFns.get(fnName);
    if (fnCode === undefined) continue;
    const argsText = extractBalanced(current.code, (match.index ?? 0) + match[0].length - 1, '(', ')');
    const passesBody = current.trackBody && /\b(?:body|rec)\b/.test(argsText);
    const passesQuery = current.trackQuery && /\b(?:request|query_params|qp)\b/.test(argsText);
    if (!passesBody && !passesQuery) continue;
    const visitKey = `${fnName}:${passesBody ? 1 : 0}:${passesQuery ? 1 : 0}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    queue.push({
      code: fnCode,
      trackBody: passesBody,
      trackQuery: passesQuery,
      depth: current.depth + 1,
    });
  }
}

function analyzeRouteHandlerBlock(
  callBlock: string,
  localFns: Map<string, string>,
  method: string,
): { consumedBodyFields: string[]; consumedQueryFields: string[] } {
  const canCarryBody = method !== 'GET' && method !== 'HEAD';
  const allBody = new Set<string>();
  const allQuery = new Set<string>();
  const queue: RouteQueueItem[] = [
    {
      code: callBlock,
      trackBody: canCarryBody && /\bbody\b/.test(callBlock),
      trackQuery: true,
      depth: 0,
    },
  ];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const { bodyFields, queryFields } = extractRouteFieldsFromSnippet(current.code, current);
    for (const item of bodyFields) {
      allBody.add(item);
    }
    for (const item of queryFields) {
      allQuery.add(item);
    }
    if (current.depth < 4) {
      enqueueCalledHelpers(current, localFns, visited, queue);
    }
  }

  return {
    consumedBodyFields: [...allBody].sort(),
    consumedQueryFields: [...allQuery].sort(),
  };
}

function scanSingleServerFile(
  fileName: string,
  src: string,
  localFns: Map<string, string>,
  routeMap: Map<string, StaticRouteInfo>,
): void {
  for (const match of src.matchAll(/\bapp\.(get|post|put|patch|delete|apiRoute)\s*\(/g)) {
    const rawVerb = (match[1] ?? '').toUpperCase();
    const callBlock = extractBalanced(src, (match.index ?? 0) + match[0].length - 1, '(', ')');
    const pathMatch = /^\(\s*(['"`])([^'"`]+)\1/.exec(callBlock);
    if (!pathMatch) continue;
    const rawPath = pathMatch[2] ?? '';
    const methods = rawVerb === 'APIROUTE' ? ['GET'] : [rawVerb];
    const expandedPaths = rawPath.includes('${subpath}')
      ? ['excel', 'markdown', 'bugs'].map((sub) => rawPath.replace('${subpath}', sub))
      : [rawPath];

    for (const method of methods) {
      const analyzed = analyzeRouteHandlerBlock(callBlock, localFns, method);
      for (const routePath of expandedPaths) {
        routeMap.set(`${method} ${routePath}`, {
          sourceFile: `skills/autoskill/app/autoskill/server/${fileName}`,
          ...analyzed,
        });
      }
    }
  }
}

function scanServerRouteSources(resolvedRoot: string, appBundle: AppBundle): Map<string, StaticRouteInfo> {
  const serverDir = resolve(resolvedRoot, 'skills/autoskill/app/autoskill/server');
  const routeMap = new Map<string, StaticRouteInfo>();

  for (const fileName of readdirSync(serverDir).sort()) {
    if (!fileName.endsWith('.mjs')) continue;
    const isApp = fileName === 'app.mjs';
    const src = isApp ? appBundle.appSrc : readFileSync(join(serverDir, fileName), 'utf8');
    const localFns = isApp ? appBundle.appFns : extractNamedBlocks(src, { skipPrefix: 'register' });
    scanSingleServerFile(fileName, src, localFns, routeMap);
  }

  return routeMap;
}

interface LoadedServerModules {
  pathsMod: { withWorkspace: <T>(dir: string, fn: () => T) => T };
  dbMod: { close?: () => void };
  cacheMod: { close?: (dir: string) => void };
  createApp: (port?: number, opts?: { startWorker?: boolean }) => { routes: RawAppRoute[] };
}

async function loadServerModules(resolvedRoot: string): Promise<LoadedServerModules> {
  if (resolvedRoot === REPO_ROOT) {
    return {
      pathsMod: defaultPathsMod as LoadedServerModules['pathsMod'],
      dbMod: defaultDbMod as LoadedServerModules['dbMod'],
      cacheMod: defaultCacheMod as LoadedServerModules['cacheMod'],
      createApp: defaultCreateApp as LoadedServerModules['createApp'],
    };
  }
  const pathsMod = await import(
    pathToFileURL(resolve(resolvedRoot, 'skills/autoskill/app/autoskill/paths.mts')).href
  ) as LoadedServerModules['pathsMod'];
  const dbMod = await import(
    pathToFileURL(resolve(resolvedRoot, 'skills/autoskill/app/autoskill/database.mts')).href
  ) as LoadedServerModules['dbMod'];
  const cacheMod = await import(
    pathToFileURL(resolve(resolvedRoot, 'skills/autoskill/app/autoskill/server/metrics-cache.mts')).href
  ) as LoadedServerModules['cacheMod'];
  const appMod = await import(
    pathToFileURL(resolve(resolvedRoot, 'skills/autoskill/app/autoskill/server/app.mts')).href
  ) as { createApp: LoadedServerModules['createApp'] };
  return { pathsMod, dbMod, cacheMod, createApp: appMod.createApp };
}

async function reflectAppRoutes(resolvedRoot: string): Promise<RawAppRoute[]> {
  const { pathsMod, dbMod, cacheMod, createApp } = await loadServerModules(resolvedRoot);
  const tempDir = mkdtempSync(join(tmpdir(), 'autoskill-cap-scan-'));
  try {
    return pathsMod.withWorkspace(tempDir, () => {
      const app = createApp(0, { startWorker: false });
      cacheMod.close?.(tempDir);
      dbMod.close?.();
      return app.routes;
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function scanHttpLayer(resolvedRoot: string, appBundle: AppBundle) {
  const rawRoutes = await reflectAppRoutes(resolvedRoot);
  const staticRouteMap = scanServerRouteSources(resolvedRoot, appBundle);
  const allBodySet = new Set<string>();
  const allQuerySet = new Set<string>();

  const routes: CompiledRoute[] = rawRoutes.map((route) => {
    const methods = [...route.methods];
    const method = methods.find((m) => m !== 'HEAD') ?? methods[0] ?? 'GET';
    const key = `${method} ${route.path}`;
    const staticInfo = staticRouteMap.get(key);
    const declaredQueryFields = Object.keys(route.schema?.query ?? {}).sort();
    const consumedBodyFields = staticInfo?.consumedBodyFields ?? [];
    const consumedQueryFields = [
      ...new Set([...declaredQueryFields, ...(staticInfo?.consumedQueryFields ?? [])]),
    ].sort();

    for (const field of consumedBodyFields) {
      allBodySet.add(field);
    }
    for (const field of consumedQueryFields) {
      allQuerySet.add(field);
    }

    return {
      key,
      method,
      methods,
      path: route.path,
      pathParams: [...(route.names ?? [])],
      querySchema: route.schema?.query ?? null,
      bodySchema: route.schema?.body ?? null,
      declaredQueryFields,
      consumedBodyFields,
      consumedQueryFields,
      sourceFile: staticInfo?.sourceFile ?? null,
      regex: route.regex,
    };
  });

  const cleanRoutes = routes.map(({ regex: _regex, ...publicRoute }) => publicRoute);
  return {
    rawCompiledRoutes: routes,
    http: {
      routes: cleanRoutes,
      totalRoutes: cleanRoutes.length,
      consumedBodyFields: [...allBodySet].sort(),
      consumedQueryFields: [...allQuerySet].sort(),
    },
  };
}

function isModelOperationMapped(
  operation: string,
  opsMod: OpsModuleShape,
  compiledRoutes: CompiledRoute[],
  samplePayload: Record<string, unknown>,
  sampleIdentity: Record<string, unknown>,
): boolean {
  try {
    const target = opsMod.taskRoute(operation, samplePayload, sampleIdentity, 'req-scan');
    const cleanPath = target.path.split('?')[0] ?? '';
    return compiledRoutes.some(
      (route) =>
        route.path !== '/api/{rest:path}'
        && route.methods.includes(target.method)
        && route.regex.test(cleanPath),
    );
  } catch {
    return false;
  }
}

function computeCapabilityDiffs(
  plugin: PluginLayerReport,
  opsMod: OpsModuleShape,
  compiledRoutes: CompiledRoute[],
) {
  const sampleIdentity = {
    host: 'dsh',
    host_session_id: 'hs-scan',
    task_session_id: 'ts-scan',
    project_id: 'proj-scan',
    run_id: 'run-scan',
    report_id: 'rep-scan',
  };
  const samplePayload = {
    project_id: 'proj-scan',
    run_id: 'run-scan',
    report_id: 'rep-scan',
    request: { family: 'replay', project_id: 'proj-scan' },
  };

  const unmappedModelOperations = plugin.modelTaskOperations
    .filter((op) => !isModelOperationMapped(op, opsMod, compiledRoutes, samplePayload, sampleIdentity))
    .sort();

  const undeclaredTop = new Set<string>();
  for (const [toolName, consumed] of Object.entries(plugin.consumedFieldsByTool)) {
    const declared = plugin.declaredFieldsByTool[toolName];
    if (!declared || declared.additionalTopAllowed) continue;
    const declaredTopSet = new Set(declared.top);
    for (const field of consumed.top ?? []) {
      if (!declaredTopSet.has(field)) undeclaredTop.add(field);
    }
  }

  const declaredReadQuery = new Set(plugin.declaredFieldsByTool.autoskill_read?.query ?? []);
  const undeclaredReadQueryFields = (plugin.consumedFieldsByTool.autoskill_read?.query ?? [])
    .filter((field) => !declaredReadQuery.has(field))
    .sort();

  const declaredTaskPayload = new Set(plugin.declaredFieldsByTool.autoskill_task?.payload ?? []);
  const undeclaredTaskPayloadFields = (plugin.consumedFieldsByTool.autoskill_task?.payload ?? [])
    .filter((field) => !declaredTaskPayload.has(field))
    .sort();

  return {
    unmappedModelOperations,
    undeclaredPluginTopArgs: [...undeclaredTop].sort(),
    undeclaredReadQueryFields,
    undeclaredTaskPayloadFields,
  };
}

export async function scanAllCapabilities({ root = REPO_ROOT }: { root?: string } = {}) {
  const resolvedRoot = resolve(root);
  const appBundleFiles = [
    'server/app.mts',
    'server/app-common.mts',
    'server/app-browser-state.mts',
    'server/app-browser-actions.mts',
    'server/app-browser-page.mts',
  ];
  const appSrc = appBundleFiles
    .map((rel) => readFileSync(resolve(resolvedRoot, 'skills/autoskill/app/autoskill', rel), 'utf8'))
    .join('\n');
  const appBundle: AppBundle = {
    appSrc,
    appFns: extractNamedBlocks(appSrc, { skipPrefix: 'register' }),
  };

  const { opsMod, declaredPluginFieldCount, plugin } = await scanPluginLayer(resolvedRoot);
  const cli = scanCliLayer(resolvedRoot, appBundle);
  const { rawCompiledRoutes, http } = await scanHttpLayer(resolvedRoot, appBundle);
  const diffs = computeCapabilityDiffs(plugin, opsMod, rawCompiledRoutes);

  const denominators = {
    dshToolCount: plugin.tools.length,
    dshReadResourceCount: plugin.readResources.length,
    dshTaskOperationCount: plugin.taskOperations.length,
    declaredPluginFieldCount,
    cliLeafCommandCount: cli.leafCommands.length,
    cliOptionCount: cli.totalOptions,
    browserSubcommandCount: cli.browserSubcommands.length,
    httpRouteCount: http.totalRoutes,
  };

  return {
    plugin,
    cli,
    http,
    diffs,
    denominators,
  };
}

export async function assertCapabilityParity({ root = REPO_ROOT }: { root?: string } = {}) {
  const report = await scanAllCapabilities({ root });
  const { denominators, diffs, plugin } = report;
  const failures: string[] = [];

  if (denominators.dshToolCount !== 3) {
    failures.push(`expected dshToolCount === 3, got ${denominators.dshToolCount}`);
  }
  const lowerBounds: Array<[keyof typeof denominators, number]> = [
    ['dshReadResourceCount', 4],
    ['dshTaskOperationCount', 18],
    ['declaredPluginFieldCount', 40],
    ['cliLeafCommandCount', 70],
    ['cliOptionCount', 200],
    ['browserSubcommandCount', 28],
    ['httpRouteCount', 55],
  ];
  for (const [key, minVal] of lowerBounds) {
    if (!(denominators[key] >= minVal)) {
      failures.push(`expected ${key} >= ${minVal}, got ${denominators[key]}`);
    }
  }
  if (diffs.unmappedModelOperations.length !== 0) {
    failures.push(
      `unmappedModelOperations must be empty, got: ${diffs.unmappedModelOperations.join(', ')}`,
    );
  }

  const readTool = plugin.tools.find((t) => t.name === 'autoskill_read');
  const taskTool = plugin.tools.find((t) => t.name === 'autoskill_task');
  if (JSON.stringify(readTool?.enums?.resource ?? []) !== JSON.stringify(plugin.readResources)) {
    failures.push('autoskill_read resource enum drifted from READ_RESOURCES');
  }
  if (JSON.stringify(taskTool?.enums?.operation ?? []) !== JSON.stringify(plugin.modelTaskOperations)) {
    failures.push('autoskill_task operation enum drifted from MODEL_TASK_OPERATIONS');
  }

  if (failures.length > 0) {
    throw new Error(`Capability parity check failed:\n- ${failures.join('\n- ')}`);
  }

  return {
    ok: true,
    denominators,
    diffs,
  };
}
