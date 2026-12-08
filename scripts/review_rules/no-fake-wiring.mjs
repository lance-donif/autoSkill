// Detect orphan production modules (zero production in-degree) and unimplemented IR actions/assertions.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const RULE = 'no-fake-wiring';
export const PROD_DIR = 'skills/autoskill/app/autoskill';
export const IR_REL = 'skills/autoskill/app/autoskill/replay/ir.mjs';
export const UI_REL = 'skills/autoskill/app/autoskill/replay/ui.mjs';
export const CODEGEN_REL = 'skills/autoskill/app/autoskill/replay/codegen.mjs';
const PW_DRIVER_REL = 'skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
const SE_EXPORT_REL = 'skills/autoskill/app/autoskill/replay/selenium-export.mjs';

const SKIP_DIRS = new Set(['.git', '.local', '.venv', '__pycache__', 'node_modules', 'vendor', 'workspace', 'reports']);

// Top-level CLI and worker entrypoints launched directly by bin wrappers or child_process.
const ENTRYPOINT_WHITELIST = new Set([
  'skills/autoskill/app/autoskill/main.mjs',
  'skills/autoskill/app/autoskill/load-worker.mjs',
]);

// Historical native subprocess supervisor and JUnit/Newman report normalizer retained for runner-process compatibility.
// Strictly limited to these two legacy engine adapters; NEVER add business feature modules here.
const LEGACY_ENGINE_ADAPTER_WHITELIST = new Set([
  'skills/autoskill/app/autoskill/engines/process.mjs',
  'skills/autoskill/app/autoskill/engines/reports.mjs',
]);

// Zero-value DOM pointer/checkbox actions delegated via driver.act(locator, op, null) -> Playwright node[op]() & Selenium explicit branches.
const NATIVE_DOM_ACTIONS = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck']);

const STRIP_COMMENTS_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|(?<=[=(!,[{:;?&\n|^~+-]|return|throw|case)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*/g;
const JS_TOKEN_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|(?<=[=(!,[{:;?&\n|^~+-]|return|throw|case)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*/g;
const OBJ_TOKEN_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?<word>[A-Za-z_$][\w$]*)|(?<punct>[{}[\]():,;])/g;

function finding(path, line, message) {
  return { rule: RULE, severity: 'error', path, line, message };
}

function toPosix(value) {
  return value.replaceAll('\\', '/');
}

function lineOf(text, offset) {
  let count = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function stripComments(source) {
  return source.replace(STRIP_COMMENTS_RE, (match) => {
    if (match.startsWith('//') || match.startsWith('/*')) {
      return match.replace(/[^\n]/g, ' ');
    }
    return match;
  });
}

function walkFiles(dir, exts) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const child of walkFiles(full, exts)) out.push(child);
    } else if (entry.isFile() && exts.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function collectNestedStrings(value, out) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      collectNestedStrings(child, out);
    }
  }
}

function collectPackageEntryTargets(root) {
  const targets = new Set();
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return targets;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return targets;
  }
  const rawPaths = [];
  collectNestedStrings(pkg.main, rawPaths);
  collectNestedStrings(pkg.bin, rawPaths);
  collectNestedStrings(pkg.exports, rawPaths);
  for (const item of rawPaths) {
    const clean = item.split('?')[0].split('#')[0];
    if (clean.endsWith('.mjs') || clean.endsWith('.js')) {
      targets.add(toPosix(relative(root, resolve(root, clean))));
    }
  }
  return targets;
}

function resolveReferencedModule(rawSpec, callerFile, root, prodSet, prodList) {
  const clean = rawSpec.split('?')[0].split('#')[0].trim();
  if (!clean.endsWith('.mjs') && !clean.endsWith('.js')) return null;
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

function scanCallerReferences(callerFile, root, prodSet, prodList, referenced) {
  const callerRel = toPosix(relative(root, callerFile));
  let source;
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

function checkNoOrphanModules(root) {
  const prodFiles = walkFiles(join(root, PROD_DIR), ['.mjs']);
  if (!prodFiles.length) return [];
  const prodList = prodFiles.map((file) => toPosix(relative(root, file)));
  const prodSet = new Set(prodList);
  const referenced = collectPackageEntryTargets(root);

  const callerFiles = [
    ...walkFiles(join(root, 'plugin'), ['.mjs', '.js']),
    ...walkFiles(join(root, 'skills/autoskill/app'), ['.mjs', '.js']),
    ...walkFiles(join(root, 'skills/autoskill/scripts'), ['.mjs', '.js']),
    ...walkFiles(join(root, 'scripts'), ['.mjs']).filter(
      (file) => !toPosix(relative(root, file)).startsWith('scripts/review_rules/'),
    ),
  ];

  for (const caller of callerFiles) {
    scanCallerReferences(caller, root, prodSet, prodList, referenced);
  }

  const findings = [];
  for (const rel of prodList) {
    if (ENTRYPOINT_WHITELIST.has(rel) || LEGACY_ENGINE_ADAPTER_WHITELIST.has(rel)) continue;
    if (!referenced.has(rel)) {
      findings.push(
        finding(rel, 1, `生产模块未接入任何主流程（仅测试引用，疑似假落地死代码）：${rel}`),
      );
    }
  }
  return findings;
}

function tokenizeObjectSource(source) {
  const tokens = [];
  for (const match of source.matchAll(OBJ_TOKEN_RE)) {
    const text = match[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    const kind = match.groups?.str ? 'str' : match.groups?.word ? 'word' : 'punct';
    tokens.push({ kind, text, index: match.index });
  }
  return tokens;
}

function findExportedObjectOpen(tokens, exportName) {
  for (let i = 0; i < tokens.length - 4; i += 1) {
    if (
      tokens[i].kind === 'word'
      && tokens[i].text === 'export'
      && tokens[i + 1].kind === 'word'
      && tokens[i + 1].text === 'const'
      && tokens[i + 2].kind === 'word'
      && tokens[i + 2].text === exportName
      && tokens[i + 3].text === '{'
    ) {
      return i + 3;
    }
  }
  return -1;
}

function bracketDelta(text) {
  if (text === '{' || text === '[' || text === '(') return 1;
  if (text === '}' || text === ']' || text === ')') return -1;
  return 0;
}

function readTopLevelPropertyKey(tokens, index) {
  const tok = tokens[index];
  const prev = tokens[index - 1]?.text;
  if ((tok.kind !== 'word' && tok.kind !== 'str') || tokens[index + 1]?.text !== ':') return null;
  if (prev !== '{' && prev !== ',') return null;
  return tok.kind === 'str' ? tok.text.slice(1, -1) : tok.text;
}

export function extractExportedObjectKeys(source, exportName) {
  const tokens = tokenizeObjectSource(source);
  const openIdx = findExportedObjectOpen(tokens, exportName);
  if (openIdx === -1) return [];
  const keys = [];
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const delta = bracketDelta(tokens[i].text);
    depth += delta;
    if (depth === 0) break;
    if (delta === 0 && depth === 1) {
      const name = readTopLevelPropertyKey(tokens, i);
      if (name) keys.push({ kind: name, line: lineOf(source, tokens[i].index) });
    }
  }
  return keys;
}

function readCleanOptional(root, rel) {
  const full = join(root, rel);
  if (!existsSync(full)) return null;
  return stripComments(readFileSync(full, 'utf8'));
}

function findHandlerLine(cleanSource, pattern) {
  if (!cleanSource) return 1;
  const match = pattern.exec(cleanSource);
  return match ? lineOf(cleanSource, match.index) : 1;
}

function hasStringLiteral(cleanSource, kind) {
  return (
    cleanSource.includes(`'${kind}'`)
    || cleanSource.includes(`"${kind}"`)
    || cleanSource.includes(`\\'${kind}\\'`)
    || cleanSource.includes(`\\"${kind}\\"`)
  );
}

function hasTabPrefixBranch(cleanSource) {
  return (
    cleanSource.includes("startsWith('tab_')")
    || cleanSource.includes('startsWith("tab_")')
    || cleanSource.includes("startsWith(op, 'tab_')")
    || cleanSource.includes('startsWith(op, "tab_")')
  );
}

function isActionImplementedInUi(kind, uiClean, pwDriverClean) {
  if (hasStringLiteral(uiClean, kind)) return true;
  if (kind.startsWith('tab_') && hasTabPrefixBranch(uiClean)) return true;
  if (NATIVE_DOM_ACTIONS.has(kind) && uiClean.includes('driver.act(')) {
    return pwDriverClean === null || pwDriverClean.includes('node[op]') || hasStringLiteral(pwDriverClean, kind);
  }
  return false;
}

function isActionImplementedInCodegen(kind, cgClean, seExportClean) {
  if (hasStringLiteral(cgClean, kind)) return true;
  if (kind.startsWith('tab_') && hasTabPrefixBranch(cgClean)) return true;
  if (NATIVE_DOM_ACTIONS.has(kind) && cgClean.includes('driver.act(') && cgClean.includes('node[op]')) {
    return seExportClean === null || hasStringLiteral(seExportClean, kind);
  }
  return false;
}

function checkAssertionsClosure(assertions, uiClean, uiLine, cgClean, cgLine) {
  const findings = [];
  const targets = [
    [UI_REL, 'replay/ui.mjs', uiClean, uiLine],
    [CODEGEN_REL, 'replay/codegen.mjs', cgClean, cgLine],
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

function checkActionsClosure(actions, uiClean, uiLine, cgClean, cgLine, pwDriverClean, seExportClean) {
  const findings = [];
  for (const { kind, line } of actions) {
    if (uiClean === null) {
      findings.push(finding(IR_REL, line, `IR 动作 "${kind}" 未在 replay/ui.mjs 中实现执行分支（目标文件缺失，严禁只注册不实现）`));
    } else if (!isActionImplementedInUi(kind, uiClean, pwDriverClean)) {
      findings.push(finding(UI_REL, uiLine, `IR 动作 "${kind}" 未在 replay/ui.mjs 中实现执行分支（严禁只注册不实现）`));
    }

    if (cgClean === null) {
      findings.push(finding(IR_REL, line, `IR 动作 "${kind}" 未在 replay/codegen.mjs 中实现执行分支（目标文件缺失，严禁只注册不实现）`));
    } else if (!isActionImplementedInCodegen(kind, cgClean, seExportClean)) {
      findings.push(finding(CODEGEN_REL, cgLine, `IR 动作 "${kind}" 未在 replay/codegen.mjs 中实现执行分支（严禁只注册不实现）`));
    }
  }
  return findings;
}

function checkIrStepClosure(root) {
  const irFull = join(root, IR_REL);
  if (!existsSync(irFull)) return [];
  const irSource = readFileSync(irFull, 'utf8');
  const actions = extractExportedObjectKeys(irSource, 'ACTIONS');
  const assertions = extractExportedObjectKeys(irSource, 'ASSERTIONS');
  if (!actions.length && !assertions.length) return [];

  const uiClean = readCleanOptional(root, UI_REL);
  const cgClean = readCleanOptional(root, CODEGEN_REL);
  const pwDriverClean = readCleanOptional(root, PW_DRIVER_REL);
  const seExportClean = readCleanOptional(root, SE_EXPORT_REL);

  const uiAssertLine = findHandlerLine(uiClean, /\bfunction\s+evaluate\b/);
  const cgAssertLine = findHandlerLine(cgClean, /\bfunction\s+evaluateAssertion\b/);
  const uiActionLine = findHandlerLine(uiClean, /\bfunction\s+perform\b/);
  const cgActionLine = findHandlerLine(cgClean, /\bfunction\s+performAction\b/);

  return [
    ...checkAssertionsClosure(assertions, uiClean, uiAssertLine, cgClean, cgAssertLine),
    ...checkActionsClosure(actions, uiClean, uiActionLine, cgClean, cgActionLine, pwDriverClean, seExportClean),
  ];
}

export function run(root) {
  const resolvedRoot = resolve(root);
  return [
    ...checkNoOrphanModules(resolvedRoot),
    ...checkIrStepClosure(resolvedRoot),
  ];
}
