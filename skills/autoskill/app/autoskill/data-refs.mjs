// Resolve portable references without following an old absolute path outside the selected copy.
import { isAbsolute as isNodeAbsolute, posix, relative, resolve as resolvePath, sep, win32 } from 'node:path';
import { canonicalPath, isInside, isRecord, readJson } from './files.mjs';
import { expandHome, workspace } from './workspace-paths.mjs';

export class UnmappedPathError extends Error {}

function text(value) {
  if (typeof value !== 'string') throw new TypeError('数据引用必须是文件路径');
  if (value.length === 0 || value.includes('\0')) throw new Error('数据引用必须是非空文件路径');
  return value;
}

function absolute(value) {
  if (/^[a-z]:/i.test(value) || value.startsWith('\\') || /^\/\/[^/]+\/[^/]+/.test(value)) {
    if (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)) {
      throw new Error('数据引用不能使用依赖当前盘符的 Windows 路径');
    }
    return { value: value.replaceAll('\\', '/'), flavor: win32 };
  }
  return posix.isAbsolute(value) ? { value, flavor: posix } : null;
}

function parts(value) {
  return value.split('/').filter((part) => part !== '' && part !== '.');
}

export function isAbsolute(value) {
  return absolute(text(value)) !== null;
}

function inside(root, remainder) {
  if (remainder.some((part) => part === '..')) throw new Error('数据引用不能离开当前数据根');
  const candidate = resolvePath(root, ...remainder);
  if (!isInside(root, candidate) || !isInside(canonicalPath(root), canonicalPath(candidate))) {
    throw new Error('数据引用指向数据根以外的链接目标');
  }
  return candidate;
}

function bySpecificity(first, second) {
  return parts(second.source.value).length - parts(first.source.value).length;
}

function below(target, source) {
  if (!source || target.flavor !== source.flavor) return null;
  const from = parts(source.value);
  const to = parts(target.value);
  const lower = target.flavor === win32;
  const same = (a, b) => (lower ? a?.toLowerCase() === b.toLowerCase() : a === b);
  if (from.length > to.length || from.some((part, index) => !same(to[index], part))) return null;
  return to.slice(from.length);
}

function pathMappings(metadata, root) {
  const mappings = Object.hasOwn(metadata, 'path_mappings') ? metadata.path_mappings : [];
  if (!Array.isArray(mappings)) throw new Error('数据根路径映射格式无效');
  return mappings.map((item) => {
    if (!isRecord(item)) throw new Error('数据根路径映射格式无效');
    const source = absolute(text(item.source));
    const target = text(item.destination);
    if (!source || absolute(target)) throw new Error('数据根路径映射需要绝对来源与相对目标');
    const destination = parts(target);
    inside(root, destination);
    return { source, destination };
  }).sort(bySpecificity);
}

function historicalRoots(metadata) {
  const roots = ['legacy_roots', 'locations'].flatMap((key) => {
    const values = Object.hasOwn(metadata, key) ? metadata[key] : [];
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {
      throw new Error('数据根历史位置格式无效');
    }
    return values.map(absolute).filter(Boolean);
  });
  return roots.map((source) => ({ source, destination: [] })).sort(bySpecificity);
}

function relocate(target, root) {
  const metadata = readJson(resolvePath(root, 'data-root.json'), { schema_version: 1 });
  if (!isRecord(metadata) || metadata.schema_version !== 1) {
    throw new Error('数据根标识格式无效，无法解析历史路径');
  }
  for (const mappings of [pathMappings, historicalRoots]) {
    for (const { source, destination } of mappings(metadata, root)) {
      const remainder = below(target, source);
      if (remainder) return inside(root, [...destination, ...remainder]);
    }
  }
  throw new UnmappedPathError('数据引用属于外部路径，且没有明确的旧数据根映射');
}

export function resolve(value, selected = workspace()) {
  const target = text(value);
  const root = canonicalPath(expandHome(selected));
  const rooted = absolute(target);
  if (!rooted) return inside(root, parts(sep === '\\' ? target.replaceAll('\\', '/') : target));
  for (const candidate of [root, resolvePath(expandHome(selected))]) {
    const remainder = below(rooted, absolute(candidate));
    if (remainder) return inside(root, remainder);
  }
  return relocate(rooted, root);
}

export function store(value, selected = workspace()) {
  const root = canonicalPath(expandHome(selected));
  return relative(root, resolve(value, selected)).split(sep).join('/');
}

export function resolvePlanPath(value, selected = workspace()) {
  try {
    return resolve(value, selected);
  } catch (err) {
    if (!(err instanceof UnmappedPathError)) throw err;
    const expanded = expandHome(String(value));
    if (!isNodeAbsolute(expanded)) throw err;
    return resolvePath(expanded);
  }
}

export function storePlanReference(value, selected = workspace()) {
  try {
    return store(value, selected);
  } catch (err) {
    if (!(err instanceof UnmappedPathError)) throw err;
    return resolvePlanPath(value, selected);
  }
}
