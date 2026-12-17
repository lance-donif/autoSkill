// Check local ES module closure, package versions, pins, CI references, and zero Python files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { syncGithubCi, WORKFLOW_REL_PATH } from '../sync-github-ci.mjs';

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const WORKFLOW_SCRIPT_RE = /(?<![\w./-])((?:scripts|tests)\/[\w./*-]+\.(?:mjs|js|py))/g;
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SKIP_DIRS = new Set(['.git', '.local', '.venv', 'node_modules', 'vendor', 'workspace', '__pycache__', 'reports']);

function finding(path, line, message) {
  return { rule: 'repository', severity: 'error', path, line, message };
}

function lineOf(text, offset) {
  let count = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function walkFiles(dir, filterFn) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, filterFn));
    } else if (entry.isFile() && filterFn(full)) {
      results.push(full);
    }
  }
  return results.sort();
}

function safeInside(root, target) {
  const base = resolve(root);
  const full = resolve(target);
  return full === base || full.startsWith(base + (process.platform === 'win32' ? '\\' : '/')) || full.startsWith(base + '/');
}

function checkImportBoundary(rel, source, match, target, boundary, findings) {
  if (!boundary || safeInside(boundary.dir, target)) return;
  findings.push(finding(rel, lineOf(source, match.index), `${boundary.message}：${match[1]}`));
}

function checkFileImports(root, file, boundary, findings) {
  const source = readFileSync(file, 'utf8');
  const rel = relative(root, file).replaceAll('\\', '/');
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[1].split('?')[0].split('#')[0];
    const target = resolve(dirname(file), spec);
    if (!safeInside(root, target) || !existsSync(target) || !statSync(target).isFile()) {
      findings.push(finding(rel, lineOf(source, match.index), `本地 ES 模块导入目标缺失或越界：${match[1]}`));
      continue;
    }
    checkImportBoundary(rel, source, match, target, boundary, findings);
  }
}

function checkJsImports(root) {
  const findings = [];
  const roots = [
    {
      dir: join(root, 'plugin'),
      boundary: {
        dir: join(root, 'plugin'),
        message: 'plugin/ 禁止静态相对导入插件目录外模块（离线包布局下 skill 位于 autoskill/）',
      },
    },
    {
      dir: join(root, 'skills/autoskill/app/autoskill'),
      boundary: {
        dir: join(root, 'skills/autoskill'),
        message: 'skills/autoskill/ 禁止静态相对导入目录外模块',
      },
    },
    { dir: join(root, 'scripts'), boundary: null },
  ];
  for (const { dir, boundary } of roots) {
    for (const file of walkFiles(dir, (p) => p.endsWith('.mjs') || p.endsWith('.js'))) {
      checkFileImports(root, file, boundary, findings);
    }
  }
  return findings;
}

function checkPythonAbsence(root) {
  const findings = [];
  for (const file of ['pyproject.toml', 'uv.lock', 'ruff.toml']) {
    if (existsSync(join(root, file))) {
      findings.push(finding(file, 1, `存在未清理的 Python 配置文件：${file}`));
    }
  }
  for (const folder of ['skills', 'scripts', 'tests']) {
    for (const py of walkFiles(join(root, folder), (p) => p.endsWith('.py'))) {
      const rel = relative(root, py).replaceAll('\\', '/');
      findings.push(finding(rel, 1, `存在未清理的 Python 源文件：${rel}`));
    }
  }
  return findings;
}

function checkVersionsAndExports(root) {
  const findings = [];
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return findings;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const lockPath = join(root, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (lock.version !== pkg.version || (lock.packages?.[''] && lock.packages[''].version !== pkg.version)) {
      findings.push(finding('package-lock.json', 1, 'package-lock.json 与 package.json 的发布版本不一致'));
    }
  }
  for (const [name, value] of Object.entries(pkg.exports || {})) {
    if (typeof value !== 'string') continue;
    const present = value.includes('*') ? matchGlob(root, value).length > 0 : existsSync(join(root, value));
    if (!present) findings.push(finding('package.json', 1, `包导出目标缺失：${name} → ${value}`));
  }
  const deps = pkg.dependencies || {};
  for (const [name, ver] of Object.entries(deps)) {
    if (typeof ver !== 'string' || !EXACT_VERSION_RE.test(ver)) {
      findings.push(finding('package.json', 1, `运行时依赖需要唯一的固定版本：${name}@${ver}`));
    }
  }
  return findings;
}

function matchGlob(root, pattern) {
  if (!pattern.includes('*')) {
    return existsSync(join(root, pattern)) ? [pattern] : [];
  }
  const parts = pattern.split('/');
  const filePattern = parts.pop();
  const dir = join(root, ...parts);
  if (!existsSync(dir)) return [];
  const regex = new RegExp('^' + filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return readdirSync(dir).filter((name) => regex.test(name));
}

function checkWorkflowsAndSuites(root) {
  const findings = [];
  const workflowDir = join(root, '.github/workflows');
  if (!existsSync(workflowDir)) return findings;

  if (existsSync(join(root, WORKFLOW_REL_PATH)) && existsSync(join(root, 'scripts/sync-github-ci.mjs'))) {
    const syncState = syncGithubCi(root, { write: false });
    if (!syncState.inSync) {
      findings.push(finding(WORKFLOW_REL_PATH, 1, 'GitHub 测试配置未与当前代码或测试同步，请运行 node scripts/sync-github-ci.mjs'));
    }
  }

  let suites = null;
  const validateScript = join(root, 'scripts/validate-review.mjs');
  if (existsSync(validateScript)) {
    const src = readFileSync(validateScript, 'utf8');
    const match = /export const NODE_SUITES\s*=\s*(\{[\s\S]*?\});/.exec(src);
    if (match) {
      try {
        suites = JSON.parse(
          match[1]
            .replace(/\/\/[^\n]*/g, '')
            .replace(/'/g, '"')
            .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
            .replace(/,(\s*[}\]])/g, '$1'),
        );
      } catch {
        suites = null;
      }
    }
  }

  for (const name of readdirSync(workflowDir).sort()) {
    if (!name.endsWith('.yml') && !name.endsWith('.yaml')) continue;
    const file = join(workflowDir, name);
    const rel = relative(root, file).replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(WORKFLOW_SCRIPT_RE)) {
      if (match[1].endsWith('.py')) {
        findings.push(finding(rel, lineOf(source, match.index), `CI 仍在引用已移除的 Python 文件：${match[1]}`));
      } else if (matchGlob(root, match[1]).length === 0) {
        findings.push(finding(rel, lineOf(source, match.index), `CI 引用的脚本或测试缺失：${match[1]}`));
      }
    }
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.includes('scripts/validate-review.mjs')) continue;
      for (const m of line.matchAll(/--suite\s+([\w-]+)/g)) {
        const suite = m[1];
        const validTop = new Set(['lint', 'biome', 'review-rules', ...Object.keys(suites || {})]);
        if (!validTop.has(suite)) {
          findings.push(finding(rel, i + 1, `CI 选择了未知验证范围：${suite}`));
          continue;
        }
        for (const selected of (suites?.[suite]) || []) {
          if (matchGlob(root, selected).length === 0) {
            findings.push(finding(rel, i + 1, `CI 验证范围引用缺失测试：${selected}`));
          }
        }
      }
    }
  }
  return findings;
}

export function run(root) {
  const resolvedRoot = resolve(root);
  return [
    ...checkPythonAbsence(resolvedRoot),
    ...checkJsImports(resolvedRoot),
    ...checkVersionsAndExports(resolvedRoot),
    ...checkWorkflowsAndSuites(resolvedRoot),
  ];
}
