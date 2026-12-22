// Strict, zero-dependency parser and runtime dependency graph resolver for pnpm lockfile v9.0.
import { textOrEmpty } from './core/text.mts';
import { createHash } from 'node:crypto';

export interface LockTargetPlatform {
  readonly os: string;
  readonly cpu: string;
  readonly libc?: 'glibc' | 'musl';
}

export interface ResolvedRuntimePackage {
  readonly package_path: string;
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly integrity: string;
  readonly safe_file: string;
}

export interface ParsedPnpmProjectLock {
  readonly lockfileVersion: string;
  readonly dependencies: Readonly<Record<string, { readonly specifier: string; readonly version: string }>>;
  readonly devDependencies: Readonly<Record<string, { readonly specifier: string; readonly version: string }>>;
  readonly packages: Readonly<Record<string, {
    readonly integrity: string;
    readonly os?: readonly string[];
    readonly cpu?: readonly string[];
    readonly libc?: readonly string[];
  }>>;
  readonly snapshots: Readonly<Record<string, {
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly optionalDependencies?: Readonly<Record<string, string>>;
    readonly optional?: boolean;
  }>>;
}

type YamlRecord = Record<string, unknown>;

interface YamlLine {
  readonly indent: number;
  readonly text: string;
}

interface ParseBlockResult {
  readonly value: unknown;
  readonly nextIdx: number;
}

const NPM_REGISTRY = 'https://registry.npmjs.org';
const FORBIDDEN_TOP_LEVEL_KEYS = new Set(['overrides', 'patchedDependencies']);
const FORBIDDEN_PROTOCOL_RE = /^(?:git\+|github:|npm:|link:|file:|workspace:|https?:\/\/|tarball:)/i;

function isRecord(value: unknown): value is YamlRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlString(raw: string): string {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return JSON.parse(value) as string;
  }
  return value;
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = inner.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function findUnquotedColon(text: string, allowAnyFollowing: boolean): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ':') {
      const next = text[i + 1];
      if (allowAnyFollowing || i === text.length - 1 || next === ' ' || next === '\t') {
        return i;
      }
    }
  }
  return -1;
}

function parseYamlScalar(raw: string): unknown {
  const val = raw.trim();
  if (!val || val === 'null' || val === '~') return null;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return unquoteYamlString(val);
  }
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return unquoteYamlString(val);
  }
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map((item) => parseYamlScalar(item)) : [];
  }
  if (val.startsWith('{') && val.endsWith('}')) {
    const inner = val.slice(1, -1).trim();
    const obj: YamlRecord = {};
    if (!inner) return obj;
    for (const pair of splitFlowItems(inner)) {
      const colon = findUnquotedColon(pair, true);
      if (colon < 0) {
        throw new Error(`Unsupported flow mapping entry in pnpm-lock.yaml: ${pair}`);
      }
      const key = unquoteYamlString(pair.slice(0, colon));
      obj[key] = parseYamlScalar(pair.slice(colon + 1));
    }
    return obj;
  }
  return val;
}

function splitKeyValue(text: string): { key: string; rest: string } {
  const colon = findUnquotedColon(text, false);
  if (colon < 0) {
    throw new Error(`Invalid YAML mapping line in pnpm-lock.yaml: ${text}`);
  }
  return {
    key: unquoteYamlString(text.slice(0, colon)),
    rest: text.slice(colon + 1).trim(),
  };
}

function tokenizeDocument(docText: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const rawLine of docText.split('\n')) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trimStart() });
  }
  return lines;
}

function parseYamlBlock(lines: readonly YamlLine[], startIdx: number, baseIndent: number): ParseBlockResult {
  const first = lines[startIdx];
  if (!first || first.indent < baseIndent) {
    return { value: {}, nextIdx: startIdx };
  }
  if (first.text.startsWith('- ') || first.text === '-') {
    const list: unknown[] = [];
    let idx = startIdx;
    while (idx < lines.length) {
      const line = lines[idx];
      if (!line || line.indent !== baseIndent) break;
      if (!(line.text.startsWith('- ') || line.text === '-')) break;
      list.push(parseYamlScalar(line.text.slice(1).trim()));
      idx += 1;
    }
    return { value: list, nextIdx: idx };
  }
  const obj: YamlRecord = {};
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (!line || line.indent < baseIndent) break;
    if (line.indent > baseIndent) {
      throw new Error(`Unexpected indentation in pnpm-lock.yaml: ${line.text}`);
    }
    const { key, rest } = splitKeyValue(line.text);
    idx += 1;
    if (rest) {
      obj[key] = parseYamlScalar(rest);
      continue;
    }
    const next = lines[idx];
    if (next && next.indent > baseIndent) {
      const nested = parseYamlBlock(lines, idx, next.indent);
      obj[key] = nested.value;
      idx = nested.nextIdx;
    } else {
      obj[key] = {};
    }
  }
  return { value: obj, nextIdx: idx };
}

function splitYamlDocuments(raw: string): string[] {
  const normalized = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return normalized
    .split(/^---[ \t]*$/m)
    .map((doc) => doc.replace(/^\.\.\.[ \t]*$/gm, '').trim())
    .filter((doc) => doc.split('\n').some((line) => stripYamlComment(line).trim().length > 0));
}

function assertSupportedRef(label: string, value: string): void {
  if (FORBIDDEN_PROTOCOL_RE.test(value)) {
    throw new Error(`Unsupported dependency source in pnpm-lock.yaml (${label}): ${value}`);
  }
}

function parseSnapshotKey(snapshotKey: string): { name: string; version: string; pkgKey: string } {
  const parenIdx = snapshotKey.indexOf('(');
  const base = parenIdx === -1 ? snapshotKey : snapshotKey.slice(0, parenIdx);
  const atIdx = base.lastIndexOf('@');
  if (atIdx <= 0 || atIdx === base.length - 1) {
    throw new Error(`Invalid package key in pnpm-lock.yaml: ${snapshotKey}`);
  }
  const name = base.slice(0, atIdx);
  const version = base.slice(atIdx + 1);
  assertSupportedRef(`key ${name}`, version);
  return { name, version, pkgKey: base };
}

function extractImporterDeps(rawSection: unknown, sectionName: string): Record<string, { readonly specifier: string; readonly version: string }> {
  if (rawSection === undefined) return {};
  if (!isRecord(rawSection)) {
    throw new Error(`Invalid importers['.'].${sectionName} in pnpm-lock.yaml`);
  }
  const out: Record<string, { readonly specifier: string; readonly version: string }> = {};
  for (const [name, entry] of Object.entries(rawSection)) {
    if (!isRecord(entry) || typeof entry.specifier !== 'string' || typeof entry.version !== 'string') {
      throw new Error(`Invalid ${sectionName} entry for ${name} in pnpm-lock.yaml`);
    }
    assertSupportedRef(`${sectionName}.${name}.specifier`, entry.specifier);
    assertSupportedRef(`${sectionName}.${name}.version`, entry.version);
    out[name] = { specifier: entry.specifier, version: entry.version };
  }
  return out;
}

function extractStringArray(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new Error(`Invalid string array in pnpm-lock.yaml (${label})`);
  }
  return raw as string[];
}

function extractStringMap(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error(`Invalid mapping in pnpm-lock.yaml (${label})`);
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      throw new Error(`Invalid dependency version in pnpm-lock.yaml (${label}.${name})`);
    }
    assertSupportedRef(`${label}.${name}`, value);
    out[name] = value;
  }
  return out;
}

export function parsePnpmProjectLock(raw: string): ParsedPnpmProjectLock {
  const docs = splitYamlDocuments(raw);
  if (docs.length === 0) {
    throw new Error('pnpm-lock.yaml is empty');
  }

  const parsedDocs: YamlRecord[] = [];
  for (const docText of docs) {
    const tokens = tokenizeDocument(docText);
    const parsed = parseYamlBlock(tokens, 0, tokens[0]?.indent ?? 0).value;
    if (!isRecord(parsed)) {
      throw new Error('Invalid YAML root mapping in pnpm-lock.yaml');
    }
    for (const forbidden of FORBIDDEN_TOP_LEVEL_KEYS) {
      if (Object.hasOwn(parsed, forbidden)) {
        throw new Error(`Unsupported top-level section "${forbidden}" in pnpm-lock.yaml`);
      }
    }
    parsedDocs.push(parsed);
  }

  const projectDocs = parsedDocs.filter((doc) => {
    const importers = doc.importers;
    if (!isRecord(importers)) return false;
    const rootImporter = importers['.'];
    return isRecord(rootImporter) && Object.hasOwn(rootImporter, 'dependencies');
  });

  if (projectDocs.length !== 1) {
    throw new Error(`Expected exactly 1 project document with importers['.'].dependencies in pnpm-lock.yaml, found ${projectDocs.length}`);
  }

  const doc = projectDocs[0]!;
  const lockfileVersion = textOrEmpty(doc.lockfileVersion);
  if (lockfileVersion !== '9.0') {
    throw new Error(`Unsupported pnpm-lock.yaml lockfileVersion "${lockfileVersion}" (expected "9.0")`);
  }

  const rootImporter = (doc.importers as YamlRecord)['.'] as YamlRecord;
  const dependencies = extractImporterDeps(rootImporter.dependencies, 'dependencies');
  const devDependencies = extractImporterDeps(rootImporter.devDependencies, 'devDependencies');

  const rawPackages = doc.packages;
  if (!isRecord(rawPackages)) {
    throw new Error('Missing packages section in pnpm-lock.yaml');
  }
  const packages: Record<string, {
    readonly integrity: string;
    readonly os?: readonly string[];
    readonly cpu?: readonly string[];
    readonly libc?: readonly string[];
  }> = {};
  for (const [pkgKey, rawEntry] of Object.entries(rawPackages)) {
    parseSnapshotKey(pkgKey);
    if (!isRecord(rawEntry)) {
      throw new Error(`Invalid packages entry "${pkgKey}" in pnpm-lock.yaml`);
    }
    const resolution = rawEntry.resolution;
    if (!isRecord(resolution)) {
      throw new Error(`Missing resolution metadata for "${pkgKey}" in pnpm-lock.yaml`);
    }
    for (const resKey of Object.keys(resolution)) {
      if (resKey !== 'integrity') {
        throw new Error(`Unsupported resolution field "${resKey}" for "${pkgKey}" in pnpm-lock.yaml`);
      }
    }
    if (typeof resolution.integrity !== 'string' || !resolution.integrity.startsWith('sha512-')) {
      throw new Error(`Missing or unsupported sha512 integrity for "${pkgKey}" in pnpm-lock.yaml`);
    }
    const os = extractStringArray(rawEntry.os, `packages.${pkgKey}.os`);
    const cpu = extractStringArray(rawEntry.cpu, `packages.${pkgKey}.cpu`);
    const libc = extractStringArray(rawEntry.libc, `packages.${pkgKey}.libc`);
    packages[pkgKey] = {
      integrity: resolution.integrity,
      ...(os ? { os } : {}),
      ...(cpu ? { cpu } : {}),
      ...(libc ? { libc } : {}),
    };
  }

  const rawSnapshots = doc.snapshots;
  if (!isRecord(rawSnapshots)) {
    throw new Error('Missing snapshots section in pnpm-lock.yaml');
  }
  const snapshots: Record<string, {
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly optionalDependencies?: Readonly<Record<string, string>>;
    readonly optional?: boolean;
  }> = {};
  for (const [snapKey, rawEntry] of Object.entries(rawSnapshots)) {
    const { pkgKey } = parseSnapshotKey(snapKey);
    if (!Object.hasOwn(packages, pkgKey)) {
      throw new Error(`Snapshot "${snapKey}" references missing package "${pkgKey}" in pnpm-lock.yaml`);
    }
    if (!isRecord(rawEntry)) {
      throw new Error(`Invalid snapshots entry "${snapKey}" in pnpm-lock.yaml`);
    }
    const snapDeps = extractStringMap(rawEntry.dependencies, `snapshots.${snapKey}.dependencies`);
    const snapOptDeps = extractStringMap(rawEntry.optionalDependencies, `snapshots.${snapKey}.optionalDependencies`);
    const optional = typeof rawEntry.optional === 'boolean' ? rawEntry.optional : undefined;
    snapshots[snapKey] = {
      ...(snapDeps ? { dependencies: snapDeps } : {}),
      ...(snapOptDeps ? { optionalDependencies: snapOptDeps } : {}),
      ...(optional !== undefined ? { optional } : {}),
    };
  }

  return {
    lockfileVersion,
    dependencies,
    devDependencies,
    packages,
    snapshots,
  };
}

function sortRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key]!;
  }
  return sorted;
}

function collectRuntimeClosure(lock: ParsedPnpmProjectLock): {
  packages: Record<string, ParsedPnpmProjectLock['packages'][string]>;
  snapshots: Record<string, ParsedPnpmProjectLock['snapshots'][string]>;
} {
  const seen = new Set<string>();
  const queue: string[] = [];

  for (const [name, dep] of Object.entries(lock.dependencies).sort(([a], [b]) => a.localeCompare(b))) {
    queue.push(`${name}@${dep.version}`);
  }

  const reachablePackages: Record<string, ParsedPnpmProjectLock['packages'][string]> = {};
  const reachableSnapshots: Record<string, ParsedPnpmProjectLock['snapshots'][string]> = {};

  while (queue.length > 0) {
    const snapKey = queue.shift()!;
    if (seen.has(snapKey)) continue;
    seen.add(snapKey);

    const snapshot = lock.snapshots[snapKey];
    if (!snapshot) {
      throw new Error(`Missing snapshot "${snapKey}" referenced by runtime dependencies in pnpm-lock.yaml`);
    }
    const { pkgKey } = parseSnapshotKey(snapKey);
    const pkg = lock.packages[pkgKey];
    if (!pkg) {
      throw new Error(`Missing package "${pkgKey}" referenced by runtime snapshot "${snapKey}" in pnpm-lock.yaml`);
    }

    reachablePackages[pkgKey] = pkg;
    reachableSnapshots[snapKey] = snapshot;

    for (const [childName, childVer] of Object.entries(snapshot.dependencies ?? {})) {
      queue.push(`${childName}@${childVer}`);
    }
    for (const [childName, childVer] of Object.entries(snapshot.optionalDependencies ?? {})) {
      queue.push(`${childName}@${childVer}`);
    }
  }

  return {
    packages: sortRecord(reachablePackages),
    snapshots: sortRecord(reachableSnapshots),
  };
}

export function computeDepsLockDigest(raw: string): string {
  const lock = parsePnpmProjectLock(raw);
  const closure = collectRuntimeClosure(lock);

  const normalizedPackages: Record<string, unknown> = {};
  for (const [key, pkg] of Object.entries(closure.packages)) {
    normalizedPackages[key] = {
      integrity: pkg.integrity,
      ...(pkg.os ? { os: [...pkg.os].sort() } : {}),
      ...(pkg.cpu ? { cpu: [...pkg.cpu].sort() } : {}),
      ...(pkg.libc ? { libc: [...pkg.libc].sort() } : {}),
    };
  }

  const normalizedSnapshots: Record<string, unknown> = {};
  for (const [key, snap] of Object.entries(closure.snapshots)) {
    normalizedSnapshots[key] = {
      ...(snap.dependencies ? { dependencies: sortRecord(snap.dependencies) } : {}),
      ...(snap.optionalDependencies ? { optionalDependencies: sortRecord(snap.optionalDependencies) } : {}),
      ...(snap.optional !== undefined ? { optional: snap.optional } : {}),
    };
  }

  const canonical = {
    lockfileVersion: lock.lockfileVersion,
    dependencies: sortRecord(lock.dependencies),
    packages: normalizedPackages,
    snapshots: normalizedSnapshots,
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function matchesConstraintList(list: readonly string[] | undefined, value: string | undefined): boolean {
  if (!list || list.length === 0) return true;
  if (value === undefined) return false;
  const negated = new Set<string>();
  const positive: string[] = [];
  for (const item of list) {
    if (item.startsWith('!')) negated.add(item.slice(1));
    else {
      positive.push(item);
    }
  }
  if (negated.has(value)) return false;
  if (positive.length > 0 && !positive.includes(value)) return false;
  return true;
}

function matchesPlatform(
  pkg: ParsedPnpmProjectLock['packages'][string],
  platform: LockTargetPlatform,
): boolean {
  if (!matchesConstraintList(pkg.os, platform.os)) return false;
  if (!matchesConstraintList(pkg.cpu, platform.cpu)) return false;
  if (pkg.libc && pkg.libc.length > 0) {
    const effectiveLibc = platform.libc ?? (platform.os === 'linux' ? 'glibc' : undefined);
    if (!matchesConstraintList(pkg.libc, effectiveLibc)) return false;
  }
  return true;
}

function hasPlatformConstraint(pkg: ParsedPnpmProjectLock['packages'][string]): boolean {
  return Boolean((pkg.os && pkg.os.length > 0) || (pkg.cpu && pkg.cpu.length > 0) || (pkg.libc && pkg.libc.length > 0));
}

function ancestorPackageDirs(packagePath: string): string[] {
  // Walk from innermost package path out to root '' (representing repo/bundle root).
  const dirs: string[] = [];
  let current = packagePath;
  while (current) {
    dirs.push(current);
    const marker = '/node_modules/';
    const idx = current.lastIndexOf(marker);
    if (idx === -1) break;
    current = current.slice(0, idx);
  }
  dirs.push('');
  return dirs;
}

function childPackagePath(parentDir: string, name: string): string {
  return parentDir ? `${parentDir}/node_modules/${name}` : `node_modules/${name}`;
}

export function resolveRuntimeNpmPackages(raw: string, platform: LockTargetPlatform): ResolvedRuntimePackage[] {
  const lock = parsePnpmProjectLock(raw);
  const placed = new Map<string, { name: string; version: string; integrity: string; snapshotKey: string }>();
  const expandedStates = new Set<string>();
  const queue: Array<{ parentDir: string; name: string; snapVersion: string; isOptionalEdge: boolean }> = [];

  function resolveVisible(parentDir: string, name: string): { path: string; version: string } | null {
    for (const dir of ancestorPackageDirs(parentDir)) {
      const candidate = childPackagePath(dir, name);
      const existing = placed.get(candidate);
      if (existing) return { path: candidate, version: existing.version };
    }
    return null;
  }

  for (const [name, dep] of Object.entries(lock.dependencies).sort(([a], [b]) => a.localeCompare(b))) {
    queue.push({ parentDir: '', name, snapVersion: dep.version, isOptionalEdge: false });
  }

  while (queue.length > 0) {
    const item = queue.shift()!;
    const snapshotKey = `${item.name}@${item.snapVersion}`;
    const snapshot = lock.snapshots[snapshotKey];
    if (!snapshot) {
      throw new Error(`Missing snapshot "${snapshotKey}" in pnpm-lock.yaml`);
    }
    const { name, version, pkgKey } = parseSnapshotKey(snapshotKey);
    const pkg = lock.packages[pkgKey];
    if (!pkg) {
      throw new Error(`Missing package "${pkgKey}" in pnpm-lock.yaml`);
    }

    const optional = item.isOptionalEdge || Boolean(snapshot.optional);
    if ((optional || hasPlatformConstraint(pkg)) && !matchesPlatform(pkg, platform)) {
      continue;
    }

    const visible = resolveVisible(item.parentDir, name);
    let targetPath: string;
    if (visible && visible.version === version) {
      targetPath = visible.path;
    } else {
      const rootPath = childPackagePath('', name);
      const rootOccupied = placed.get(rootPath);
      if (!rootOccupied && !visible) {
        targetPath = rootPath;
      } else {
        targetPath = childPackagePath(item.parentDir, name);
        const existingLocal = placed.get(targetPath);
        if (existingLocal && existingLocal.version !== version) {
          throw new Error(`Conflicting package versions at "${targetPath}": ${existingLocal.version} vs ${version}`);
        }
      }
      if (!placed.has(targetPath)) {
        placed.set(targetPath, { name, version, integrity: pkg.integrity, snapshotKey });
      }
    }

    const expandKey = `${targetPath}::${snapshotKey}`;
    if (expandedStates.has(expandKey)) continue;
    expandedStates.add(expandKey);

    for (const [childName, childVer] of Object.entries(snapshot.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      queue.push({ parentDir: targetPath, name: childName, snapVersion: childVer, isOptionalEdge: false });
    }
    for (const [childName, childVer] of Object.entries(snapshot.optionalDependencies ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      queue.push({ parentDir: targetPath, name: childName, snapVersion: childVer, isOptionalEdge: true });
    }
  }

  const results: ResolvedRuntimePackage[] = [];
  for (const package_path of [...placed.keys()].sort()) {
    const entry = placed.get(package_path)!;
    const unscopedName = entry.name.includes('/') ? entry.name.split('/')[1]! : entry.name;
    const url = `${NPM_REGISTRY}/${entry.name}/-/${unscopedName}-${entry.version}.tgz`;
    const safe_file = `${entry.name.replaceAll('/', '__')}-${entry.version}.tgz`;
    results.push({
      package_path,
      name: entry.name,
      version: entry.version,
      url,
      integrity: entry.integrity,
      safe_file,
    });
  }
  return results;
}

export function findPackageJsonLockMismatches(
  packageJson: {
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly devDependencies?: Readonly<Record<string, string>>;
  },
  rawLock: string,
): string[] {
  const lock = parsePnpmProjectLock(rawLock);
  const mismatches: string[] = [];

  for (const section of ['dependencies', 'devDependencies'] as const) {
    const pkgSection = packageJson[section] ?? {};
    const lockSection = lock[section];
    const allNames = [...new Set([...Object.keys(pkgSection), ...Object.keys(lockSection)])].sort();
    for (const name of allNames) {
      const pkgSpec = Object.hasOwn(pkgSection, name) ? pkgSection[name] : undefined;
      const lockEntry = Object.hasOwn(lockSection, name) ? lockSection[name] : undefined;
      if (pkgSpec !== undefined && lockEntry === undefined) {
        mismatches.push(`${section}.${name}: present in package.json (${pkgSpec}) but missing in pnpm-lock.yaml`);
      } else if (pkgSpec === undefined && lockEntry !== undefined) {
        mismatches.push(`${section}.${name}: present in pnpm-lock.yaml (${lockEntry.specifier}) but missing in package.json`);
      } else if (pkgSpec !== undefined && lockEntry !== undefined && pkgSpec !== lockEntry.specifier) {
        mismatches.push(`${section}.${name}: package.json (${pkgSpec}) != pnpm-lock.yaml (${lockEntry.specifier})`);
      }
    }
  }
  return mismatches;
}
