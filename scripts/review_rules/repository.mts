// Check local ES module closure, package versions, pins, CI references, and zero Python files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { findPackageJsonLockMismatches } from '../../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { walkFiles as walkDirFiles } from '../lib/fs-utils.mts';
import { isInside } from '../lib/path-utils.mts';
import { syncGithubCi, WORKFLOW_REL_PATH } from '../sync-github-ci.mts';

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const WORKFLOW_SCRIPT_RE = /(?<![\w./-])((?:scripts|tests)\/[\w./*-]+\.(?:mts|mjs|js|py))/g;
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SKIP_DIRS = new Set(['.git', '.local', '.venv', 'node_modules', 'vendor', 'workspace', '__pycache__', 'reports']);
const ALLOWED_PYTHON_SCRIPTS = new Set([
  'scripts/test_skills_blind.py',
  'scripts/prove_consistency_cross_check.py',
]);

interface RepoFinding {
  rule: string;
  severity: string;
  path: string;
  line: number;
  message: string;
}

interface ImportBoundary {
  dir: string;
  message: string;
}

function finding(path: string, line: number, message: string): RepoFinding {
  return { rule: 'repository', severity: 'error', path, line, message };
}

function lineOf(text: string, offset: number): number {
  let count = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function walkFiles(dir: string, filterFn: (filePath: string) => boolean): string[] {
  return walkDirFiles(dir, { skipDirs: SKIP_DIRS, filter: filterFn });
}

function checkImportBoundary(
  rel: string,
  source: string,
  match: RegExpMatchArray,
  target: string,
  boundary: ImportBoundary | null,
  findings: RepoFinding[],
): void {
  if (!boundary || isInside(boundary.dir, target)) return;
  findings.push(finding(rel, lineOf(source, match.index ?? 0), `${boundary.message}：${match[1] ?? ''}`));
}

function checkFileImports(root: string, file: string, boundary: ImportBoundary | null, findings: RepoFinding[]): void {
  const source = readFileSync(file, 'utf8');
  const rel = relative(root, file).replaceAll('\\', '/');
  for (const match of source.matchAll(IMPORT_RE)) {
    const rawSpec = match[1];
    if (!rawSpec) continue;
    const spec = (rawSpec.split('?')[0] ?? '').split('#')[0] ?? '';
    const target = resolve(dirname(file), spec);
    if (!isInside(root, target) || !existsSync(target) || !statSync(target).isFile()) {
      findings.push(finding(rel, lineOf(source, match.index ?? 0), `本地 ES 模块导入目标缺失或越界：${rawSpec}`));
      continue;
    }
    checkImportBoundary(rel, source, match, target, boundary, findings);
  }
}

function checkJsImports(root: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const roots: Array<{ dir: string; boundary: ImportBoundary | null }> = [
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
    for (const file of walkFiles(dir, (p) => p.endsWith('.mts') || p.endsWith('.mjs') || p.endsWith('.js'))) {
      checkFileImports(root, file, boundary, findings);
    }
  }
  return findings;
}

function checkPythonAbsence(root: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  for (const file of ['pyproject.toml', 'uv.lock', 'ruff.toml']) {
    if (existsSync(join(root, file))) {
      findings.push(finding(file, 1, `存在未清理的 Python 配置文件：${file}`));
    }
  }
  for (const folder of ['skills', 'scripts', 'tests']) {
    for (const py of walkFiles(join(root, folder), (p) => p.endsWith('.py'))) {
      const rel = relative(root, py).replaceAll('\\', '/');
      if (ALLOWED_PYTHON_SCRIPTS.has(rel)) continue;
      findings.push(finding(rel, 1, `存在未清理的 Python 源文件：${rel}`));
    }
  }
  return findings;
}

interface PackageMeta {
  version?: string;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

function toStringRecord(raw: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function checkVersionsAndExports(root: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return findings;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageMeta;
  const lockPath = join(root, 'pnpm-lock.yaml');
  if (existsSync(lockPath)) {
    const rawLock = readFileSync(lockPath, 'utf8');
    const deps = toStringRecord(pkg.dependencies);
    const devDeps = toStringRecord(pkg.devDependencies);
    try {
      const mismatches = findPackageJsonLockMismatches(
        {
          ...(deps ? { dependencies: deps } : {}),
          ...(devDeps ? { devDependencies: devDeps } : {}),
        },
        rawLock,
      );
      for (const mismatch of mismatches) {
        findings.push(finding('pnpm-lock.yaml', 1, mismatch));
      }
    } catch (error: unknown) {
      findings.push(finding('pnpm-lock.yaml', 1, `pnpm-lock.yaml 校验失败：${error instanceof Error ? error.message : String(error)}`));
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
      findings.push(finding('package.json', 1, `运行时依赖需要唯一的固定版本：${name}@${String(ver)}`));
    }
  }
  return findings;
}

function matchGlob(root: string, pattern: string): string[] {
  if (!pattern.includes('*')) {
    return existsSync(join(root, pattern)) ? [pattern] : [];
  }
  const parts = pattern.split('/');
  const filePattern = parts.pop() ?? '';
  const dir = join(root, ...parts);
  if (!existsSync(dir)) return [];
  const regex = new RegExp('^' + filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return readdirSync(dir).filter((name) => regex.test(name));
}

function checkWorkflowsAndSuites(root: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const workflowDir = join(root, '.github/workflows');
  if (!existsSync(workflowDir)) return findings;

  if (existsSync(join(root, WORKFLOW_REL_PATH)) && existsSync(join(root, 'scripts/sync-github-ci.mts'))) {
    const syncState = syncGithubCi(root, { write: false });
    if (!syncState.inSync) {
      findings.push(finding(WORKFLOW_REL_PATH, 1, 'GitHub 测试配置未与当前代码或测试同步，请运行 node scripts/sync-github-ci.mts'));
    }
  }

  let suites: Record<string, string[]> | null = null;
  const validateScript = join(root, 'scripts/validate-review.mts');
  if (existsSync(validateScript)) {
    const src = readFileSync(validateScript, 'utf8');
    const match = /export const NODE_SUITES(?:\s*:\s*[^=]+)?\s*=\s*(\{[\s\S]*?\});/.exec(src);
    if (match && match[1]) {
      try {
        suites = JSON.parse(
          match[1]
            .replace(/\/\/[^\n]*/g, '')
            .replace(/'/g, '"')
            .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
            .replace(/,(\s*[}\]])/g, '$1'),
        ) as Record<string, string[]>;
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
      const ref = match[1];
      if (!ref) continue;
      if (ref.endsWith('.py')) {
        findings.push(finding(rel, lineOf(source, match.index ?? 0), `CI 仍在引用已移除的 Python 文件：${ref}`));
      } else if (matchGlob(root, ref).length === 0) {
        findings.push(finding(rel, lineOf(source, match.index ?? 0), `CI 引用的脚本或测试缺失：${ref}`));
      }
    }
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (!line.includes('scripts/validate-review.mts')) continue;
      for (const m of line.matchAll(/--suite\s+([\w-]+)/g)) {
        const suite = m[1];
        if (!suite) continue;
        const validTop = new Set(['lint', 'biome', 'review-rules', ...Object.keys(suites || {})]);
        if (!validTop.has(suite)) {
          findings.push(finding(rel, i + 1, `CI 选择了未知验证范围：${suite}`));
          continue;
        }
        for (const selected of suites?.[suite] || []) {
          if (matchGlob(root, selected).length === 0) {
            findings.push(finding(rel, i + 1, `CI 验证范围引用缺失测试：${selected}`));
          }
        }
      }
    }
  }
  return findings;
}

export function run(root: string): RepoFinding[] {
  const resolvedRoot = resolve(root);
  return [
    ...checkPythonAbsence(resolvedRoot),
    ...checkJsImports(resolvedRoot),
    ...checkVersionsAndExports(resolvedRoot),
    ...checkWorkflowsAndSuites(resolvedRoot),
  ];
}
