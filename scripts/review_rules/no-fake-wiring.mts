// Detect orphan production modules (zero production in-degree) and unimplemented IR actions/assertions.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { walkFiles as walkDirFiles } from '../lib/fs-utils.mts';

export const RULE = 'no-fake-wiring';
export const PROD_DIR = 'skills/autoskill/app/autoskill';
export const IR_REL = 'skills/autoskill/app/autoskill/replay/ir.mts';
export const UI_REL = 'skills/autoskill/app/autoskill/replay/ui.mts';
export const CODEGEN_REL = 'skills/autoskill/app/autoskill/replay/codegen.mts';
const PW_DRIVER_REL = 'skills/autoskill/app/autoskill/replay/playwright-driver.mts';
const SE_EXPORT_REL = 'skills/autoskill/app/autoskill/replay/selenium-export.mts';

const SKIP_DIRS = new Set(['.git', '.local', '.venv', '__pycache__', 'node_modules', 'vendor', 'workspace', 'reports']);

// Top-level CLI and worker entrypoints launched directly by bin wrappers or child_process.
const ENTRYPOINT_WHITELIST = new Set([
  'skills/autoskill/app/autoskill/main.mts',
  'skills/autoskill/app/autoskill/load-worker.mts',
]);

// Zero-value DOM pointer/checkbox actions delegated via driver.act(locator, op, null) -> Playwright node[op]() & Selenium explicit branches.
const NATIVE_DOM_ACTIONS = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck']);

const STRIP_COMMENTS_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|(?<=[=(!,[{:;?&\n|^~+-]|return|throw|case)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*/g;
const JS_TOKEN_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|(?<=[=(!,[{:;?&\n|^~+-]|return|throw|case)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*/g;
const OBJ_TOKEN_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?<word>[A-Za-z_$][\w$]*)|(?<punct>[{}[\]():,;])/g;

interface Finding {
  rule: typeof RULE;
  severity: 'error';
  path: string;
  line: number;
  message: string;
}

interface PackageJsonShape {
  main?: unknown;
  bin?: unknown;
  exports?: unknown;
}

interface Token {
  kind: 'str' | 'word' | 'punct';
  text: string;
  index: number;
}

interface KeyLocation {
  kind: string;
  line: number;
}

function finding(path: string, line: number, message: string): Finding {
  return { rule: RULE, severity: 'error', path, line, message };
}

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

function lineOf(text: string, offset: number): number {
  let count = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function stripComments(source: string): string {
  return source.replace(STRIP_COMMENTS_RE, (match) => {
    if (match.startsWith('//') || match.startsWith('/*')) {
      return match.replace(/[^\n]/g, ' ');
    }
    return match;
  });
}

function walkFiles(dir: string, exts: string[]): string[] {
  return walkDirFiles(dir, {
    skipDirs: SKIP_DIRS,
    filter: (full) => exts.some((ext) => full.endsWith(ext)),
  });
}

function collectNestedStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      collectNestedStrings(child, out);
    }
  }
}

function collectPackageEntryTargets(root: string): Set<string> {
  const targets = new Set<string>();
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return targets;
  let pkg: PackageJsonShape;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJsonShape;
  } catch {
    return targets;
  }
  const rawPaths: string[] = [];
  collectNestedStrings(pkg.main, rawPaths);
  collectNestedStrings(pkg.bin, rawPaths);
  collectNestedStrings(pkg.exports, rawPaths);
  for (const item of rawPaths) {
    const clean = (item.split('?')[0] ?? '').split('#')[0] ?? '';
    if (clean.endsWith('.mts') || clean.endsWith('.mjs') || clean.endsWith('.js')) {
      targets.add(toPosix(relative(root, resolve(root, clean))));
    }
  }
  return targets;
}

function resolveReferencedModule(
  rawSpec: string,
  callerFile: string,
  root: string,
  prodSet: Set<string>,
  prodList: string[],
): string | null {
  const clean = ((rawSpec.split('?')[0] ?? '').split('#')[0] ?? '').trim();
  if (!clean.endsWith('.mts') && !clean.endsWith('.mjs') && !clean.endsWith('.js')) return null;
  if (clean.startsWith('./') || clean.startsWith('../')) {
    const rel = toPosix(relative(root, resolve(dirname(callerFile), clean)));
    return prodSet.has(rel) ? rel : null;
  }
  if (!clean.includes('/')) return null;
  const direct = toPosix(relative(root, resolve(root, clean.replace(/^\/+/, ''))));
  if (prodSet.has(direct)) return direct;
  const suffix = '/' + clean.replace(/^\.?\/+/, '');
  for (const candidate of prodList) {
    if (candidate.endsWith(suffix)) return candidate;
  }
  return null;
}

function scanCallerReferences(
  callerFile: string,
  root: string,
  prodSet: Set<string>,
  prodList: string[],
  referenced: Set<string>,
): void {
  const callerRel = toPosix(relative(root, callerFile));
  let source: string;
  try {
    source = readFileSync(callerFile, 'utf8');
  } catch {
    return;
  }
  for (const match of source.matchAll(JS_TOKEN_RE)) {
    const literal = match.groups?.str;
    if (!literal) continue;
    if (literal.startsWith('`') && literal.includes('${')) continue;
    const unquoted = literal.slice(1, -1);
    const target = resolveReferencedModule(unquoted, callerFile, root, prodSet, prodList);
    if (target && target !== callerRel) {
      referenced.add(target);
    }
  }
}

function checkNoOrphanModules(root: string): Finding[] {
  const prodFiles = walkFiles(join(root, PROD_DIR), ['.mts']);
  if (!prodFiles.length) return [];
  const prodList = prodFiles.map((file) => toPosix(relative(root, file)));
  const prodSet = new Set(prodList);
  const referenced = collectPackageEntryTargets(root);

  const callerFiles = [
    ...walkFiles(join(root, 'plugin'), ['.mts', '.mjs', '.js']),
    ...walkFiles(join(root, 'skills/autoskill/app'), ['.mts', '.mjs', '.js']),
    ...walkFiles(join(root, 'skills/autoskill/scripts'), ['.mts', '.mjs', '.js']),
    ...walkFiles(join(root, 'scripts'), ['.mts', '.mjs']).filter(
      (file) => !toPosix(relative(root, file)).startsWith('scripts/review_rules/'),
    ),
  ];

  for (const caller of callerFiles) {
    scanCallerReferences(caller, root, prodSet, prodList, referenced);
  }

  const findings: Finding[] = [];
  for (const rel of prodList) {
    if (ENTRYPOINT_WHITELIST.has(rel)) continue;
    if (!referenced.has(rel)) {
      findings.push(
        finding(rel, 1, `生产模块未接入任何主流程（仅测试引用，疑似假落地死代码）：${rel}`),
      );
    }
  }
  return findings;
}

function tokenizeObjectSource(source: string): Token[] {
  const tokens: Token[] = [];
  for (const match of source.matchAll(OBJ_TOKEN_RE)) {
    const text = match[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    const kind: Token['kind'] = match.groups?.str ? 'str' : match.groups?.word ? 'word' : 'punct';
    tokens.push({ kind, text, index: match.index ?? 0 });
  }
  return tokens;
}

function findExportedObjectOpen(tokens: Token[], exportName: string): number {
  for (let i = 0; i < tokens.length - 4; i += 1) {
    if (
      tokens[i]?.kind === 'word'
      && tokens[i]?.text === 'export'
      && tokens[i + 1]?.kind === 'word'
      && tokens[i + 1]?.text === 'const'
      && tokens[i + 2]?.kind === 'word'
      && tokens[i + 2]?.text === exportName
      && tokens[i + 3]?.text === '{'
    ) {
      return i + 3;
    }
  }
  return -1;
}

function bracketDelta(text: string): number {
  if (text === '{' || text === '[' || text === '(') return 1;
  if (text === '}' || text === ']' || text === ')') return -1;
  return 0;
}

function readTopLevelPropertyKey(tokens: Token[], index: number): string | null {
  const tok = tokens[index];
  if (!tok) return null;
  const prev = tokens[index - 1]?.text;
  if ((tok.kind !== 'word' && tok.kind !== 'str') || tokens[index + 1]?.text !== ':') return null;
  if (prev !== '{' && prev !== ',') return null;
  return tok.kind === 'str' ? tok.text.slice(1, -1) : tok.text;
}

export function extractExportedObjectKeys(source: string, exportName: string): KeyLocation[] {
  const tokens = tokenizeObjectSource(source);
  const openIdx = findExportedObjectOpen(tokens, exportName);
  if (openIdx === -1) return [];
  const keys: KeyLocation[] = [];
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) break;
    const delta = bracketDelta(tok.text);
    depth += delta;
    if (depth === 0) break;
    if (delta === 0 && depth === 1) {
      const name = readTopLevelPropertyKey(tokens, i);
      if (name) keys.push({ kind: name, line: lineOf(source, tok.index) });
    }
  }
  return keys;
}

function readCleanOptional(root: string, rel: string): string | null {
  const full = join(root, rel);
  if (!existsSync(full)) return null;
  return stripComments(readFileSync(full, 'utf8'));
}

function readWithSiblings(root: string, rel: string, siblingPrefix: string, mainClean: string | null): string | null {
  if (mainClean === null) return null;
  const dir = dirname(join(root, rel));
  if (!existsSync(dir)) return mainClean;
  const siblings = readdirSync(dir)
    .filter((name) => name.startsWith(siblingPrefix) && name.endsWith('.mts'))
    .sort()
    .map((name) => stripComments(readFileSync(join(dir, name), 'utf8')));
  return [mainClean, ...siblings].join('\n');
}

function findHandlerLine(cleanSource: string | null, pattern: RegExp): number {
  if (!cleanSource) return 1;
  const match = pattern.exec(cleanSource);
  return match ? lineOf(cleanSource, match.index) : 1;
}

function hasStringLiteral(cleanSource: string, kind: string): boolean {
  return (
    cleanSource.includes(`'${kind}'`)
    || cleanSource.includes(`"${kind}"`)
    || cleanSource.includes(`\\'${kind}\\'`)
    || cleanSource.includes(`\\"${kind}\\"`)
  );
}

function hasTabPrefixBranch(cleanSource: string): boolean {
  return (
    cleanSource.includes("startsWith('tab_')")
    || cleanSource.includes('startsWith("tab_")')
    || cleanSource.includes("startsWith(op, 'tab_')")
    || cleanSource.includes('startsWith(op, "tab_")')
  );
}

function isActionImplementedInUi(kind: string, uiClean: string, pwDriverClean: string | null): boolean {
  if (hasStringLiteral(uiClean, kind)) return true;
  if (kind.startsWith('tab_') && hasTabPrefixBranch(uiClean)) return true;
  if (NATIVE_DOM_ACTIONS.has(kind) && uiClean.includes('driver.act(')) {
    return pwDriverClean === null || pwDriverClean.includes('node[op]') || hasStringLiteral(pwDriverClean, kind);
  }
  return false;
}

function isActionImplementedInCodegen(kind: string, cgClean: string, seExportClean: string | null): boolean {
  if (hasStringLiteral(cgClean, kind)) return true;
  if (kind.startsWith('tab_') && hasTabPrefixBranch(cgClean)) return true;
  if (NATIVE_DOM_ACTIONS.has(kind) && cgClean.includes('driver.act(') && cgClean.includes('node[op]')) {
    return seExportClean === null || hasStringLiteral(seExportClean, kind);
  }
  return false;
}

function checkAssertionsClosure(
  assertions: KeyLocation[],
  uiClean: string | null,
  uiLine: number,
  cgClean: string | null,
  cgLine: number,
): Finding[] {
  const findings: Finding[] = [];
  const targets: ReadonlyArray<readonly [string, string, string | null, number]> = [
    [UI_REL, 'replay/ui.mts', uiClean, uiLine],
    [CODEGEN_REL, 'replay/codegen.mts', cgClean, cgLine],
  ];
  for (const { kind, line } of assertions) {
    // 'text' is evaluated by the terminal default text-equality fallback in evaluate() / evaluateAssertion().
    if (kind === 'text') continue;
    for (const [rel, label, cleanSrc, handlerLine] of targets) {
      if (cleanSrc === null) {
        findings.push(finding(IR_REL, line, `IR 断言 "${kind}" 未在 ${label} 中实现求值分支（目标文件缺失，严禁只注册不实现）`));
      } else if (!hasStringLiteral(cleanSrc, kind)) {
        findings.push(finding(rel, handlerLine, `IR 断言 "${kind}" 未在 ${label} 中实现求值分支（严禁只注册不实现）`));
      }
    }
  }
  return findings;
}

function checkActionsClosure(
  actions: KeyLocation[],
  uiClean: string | null,
  uiLine: number,
  cgClean: string | null,
  cgLine: number,
  pwDriverClean: string | null,
  seExportClean: string | null,
): Finding[] {
  const findings: Finding[] = [];
  for (const { kind, line } of actions) {
    if (uiClean === null) {
      findings.push(finding(IR_REL, line, `IR 动作 "${kind}" 未在 replay/ui.mts 中实现执行分支（目标文件缺失，严禁只注册不实现）`));
    } else if (!isActionImplementedInUi(kind, uiClean, pwDriverClean)) {
      findings.push(finding(UI_REL, uiLine, `IR 动作 "${kind}" 未在 replay/ui.mts 中实现执行分支（严禁只注册不实现）`));
    }

    if (cgClean === null) {
      findings.push(finding(IR_REL, line, `IR 动作 "${kind}" 未在 replay/codegen.mts 中实现执行分支（目标文件缺失，严禁只注册不实现）`));
    } else if (!isActionImplementedInCodegen(kind, cgClean, seExportClean)) {
      findings.push(finding(CODEGEN_REL, cgLine, `IR 动作 "${kind}" 未在 replay/codegen.mts 中实现执行分支（严禁只注册不实现）`));
    }
  }
  return findings;
}

function checkIrStepClosure(root: string): Finding[] {
  const irFull = join(root, IR_REL);
  if (!existsSync(irFull)) return [];
  const irSource = readFileSync(irFull, 'utf8');
  const actions = extractExportedObjectKeys(irSource, 'ACTIONS');
  const assertions = extractExportedObjectKeys(irSource, 'ASSERTIONS');
  if (!actions.length && !assertions.length) return [];

  const uiMainClean = readCleanOptional(root, UI_REL);
  const uiClean = readWithSiblings(root, UI_REL, 'ui-', uiMainClean);
  const cgClean = readCleanOptional(root, CODEGEN_REL);
  const pwDriverClean = readCleanOptional(root, PW_DRIVER_REL);
  const seExportClean = readCleanOptional(root, SE_EXPORT_REL);

  const uiAssertLine = findHandlerLine(uiMainClean, /\bfunction\s+evaluate\b/);
  const cgAssertLine = findHandlerLine(cgClean, /\bfunction\s+evaluateAssertion\b/);
  const uiActionLine = findHandlerLine(uiMainClean, /\bfunction\s+perform\b/);
  const cgActionLine = findHandlerLine(cgClean, /\bfunction\s+performAction\b/);

  return [
    ...checkAssertionsClosure(assertions, uiClean, uiAssertLine, cgClean, cgAssertLine),
    ...checkActionsClosure(actions, uiClean, uiActionLine, cgClean, cgActionLine, pwDriverClean, seExportClean),
  ];
}

export function run(root: string): Finding[] {
  const resolvedRoot = resolve(root);
  return [
    ...checkNoOrphanModules(resolvedRoot),
    ...checkIrStepClosure(resolvedRoot),
  ];
}
