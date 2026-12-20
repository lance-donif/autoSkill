import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './lib/fs-utils.mts';
import { sha256Hex } from './lib/hash.mts';
import { discoverTests, LAYERS } from './run-tests.mts';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const WORKFLOW_REL_PATH = '.github/workflows/lint.yml';
const TRACKED_CODE_DIRS = Object.freeze(['plugin', 'skills/autoskill/app/autoskill', 'tests']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'workspace', '__pycache__']);

interface PackageJsonMeta {
  version?: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

function walkCodeFiles(baseDir: string): string[] {
  const results: string[] = [];
  if (!existsSync(baseDir)) return results;
  for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = join(baseDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkCodeFiles(full));
    } else if (entry.isFile() && (entry.name.endsWith('.mts') || entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
      results.push(full);
    }
  }
  return results;
}

function detectNodeMajor(root: string): string {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return '24';
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJsonMeta;
  const raw = String(pkg?.engines?.node ?? '24');
  const match = /(\d+)/.exec(raw);
  return match?.[1] ?? '24';
}

function computeTrackedDigest(root: string, allSuiteFiles: string[]): string {
  const parts: string[] = [];
  parts.push(`layers:${LAYERS.join(',')}\n`);
  parts.push(`suites:${allSuiteFiles.join(',')}\n`);

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = readJson<PackageJsonMeta>(pkgPath);
    const relevantPkg = {
      version: pkg.version ?? '',
      engines: pkg.engines ?? {},
      dependencies: pkg.dependencies ?? {},
      devDependencies: pkg.devDependencies ?? {},
      scripts: pkg.scripts ?? {},
    };
    parts.push(`package.json\0${JSON.stringify(relevantPkg)}\0`);
  }

  const runnerPath = join(root, 'scripts/run-tests.mts');
  if (existsSync(runnerPath)) {
    const src = readFileSync(runnerPath, 'utf8').replaceAll('\r\n', '\n');
    parts.push(`scripts/run-tests.mts\0${src}\0`);
  }

  const trackedFiles: string[] = [];
  for (const relDir of TRACKED_CODE_DIRS) {
    trackedFiles.push(...walkCodeFiles(join(root, relDir)));
  }
  const relEntries = trackedFiles
    .map((abs) => ({ abs, rel: relative(root, abs).replaceAll('\\', '/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  for (const { abs, rel } of relEntries) {
    const content = readFileSync(abs, 'utf8').replaceAll('\r\n', '\n');
    parts.push(`${rel}\0${content}\0`);
  }
  return sha256Hex(parts.join('')).slice(0, 12);
}

export function collectSuiteManifest(root: string = DEFAULT_ROOT) {
  const counts: Record<string, number> = {};
  const allFiles: string[] = [];
  for (const layer of LAYERS) {
    const folder = join(root, 'tests', layer);
    const files = existsSync(folder) ? discoverTests([layer], root) : [];
    counts[layer] = files.length;
    allFiles.push(...files);
  }
  const digest = computeTrackedDigest(root, allFiles);
  const summary = LAYERS.map((layer) => `${layer}=${counts[layer]}`).join(',');
  return {
    layers: [...LAYERS],
    counts,
    total: allFiles.length,
    digest,
    tag: `${summary},sha256=${digest}`,
  };
}

export function renderGithubCiWorkflow(root = DEFAULT_ROOT) {
  const nodeMajor = detectNodeMajor(root);
  const manifest = collectSuiteManifest(root);
  const layerList = manifest.layers.join(', ');
  return [
    'name: Static checks',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    '  workflow_dispatch:',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: static-checks-${{ github.event_name }}-${{ github.ref }}',
    '  cancel-in-progress: true',
    'env:',
    "  npm_config_offline: 'false'",
    "  pnpm_config_offline: 'false'",
    "  AUTOSKILL_FAST_TESTS: '1'",
    "  AUTOSKILL_CHROMIUM: 'off'",
    "  AUTOSKILL_HEADED: '0'",
    "  AUTOSKILL_BRIDGE: 'off'",
    "  PBT_FAILURE_DIR: 'none'",
    `  TEAR_SUITE_MANIFEST: '${manifest.tag}'`,
    'jobs:',
    '  fast-tear:',
    '    name: Fast Node & Tear (${{ matrix.os }} / ${{ matrix.layer }})',
    '    strategy:',
    '      fail-fast: false',
    '      matrix:',
    '        os: [ubuntu-24.04, windows-latest]',
    `        layer: [${layerList}]`,
    '    runs-on: ${{ matrix.os }}',
    '    timeout-minutes: 10',
    '    steps:',
    '      - uses: actions/checkout@v6',
    '      - uses: pnpm/action-setup@v4',
    '      - uses: actions/setup-node@v6',
    '        with:',
    `          node-version: '${nodeMajor}'`,
    '          cache: pnpm',
    '          cache-dependency-path: pnpm-lock.yaml',
    '      - name: Install locked dependencies',
    '        run: pnpm install --frozen-lockfile --ignore-scripts',
    '      - name: Install locked repository checks',
    "        if: matrix.layer == 'unit'",
    '        run: pnpm --dir .github/landmines install --frozen-lockfile --ignore-scripts',
    '      - name: Verify GitHub CI config sync',
    "        if: matrix.layer == 'unit'",
    '        run: node scripts/sync-github-ci.mts --check',
    '      - name: Check TypeScript strictness',
    "        if: matrix.layer == 'unit'",
    '        run: pnpm run lint:ts',
    '      - name: Typecheck',
    "        if: matrix.layer == 'unit'",
    '        run: pnpm run typecheck',
    '      - name: Run repository rules check',
    "        if: matrix.layer == 'unit'",
    '        run: pnpm run check',
    '      - name: Run fast Node unit & Tear layer',
    '        run: node scripts/run-tests.mts --fast --layer ${{ matrix.layer }}',
    '',
  ].join('\n');
}

export function syncGithubCi(root = DEFAULT_ROOT, { write = true } = {}) {
  const target = join(root, WORKFLOW_REL_PATH);
  const expected = renderGithubCiWorkflow(root);
  const current = existsSync(target) ? readFileSync(target, 'utf8').replaceAll('\r\n', '\n') : '';
  const inSync = current === expected;
  if (!inSync && write) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, expected, 'utf8');
  }
  return { ok: write ? true : inSync, updated: !inSync && write, inSync, path: WORKFLOW_REL_PATH };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const checkOnly = process.argv.includes('--check');
  const res = syncGithubCi(DEFAULT_ROOT, { write: !checkOnly });
  if (!res.ok) {
    process.stderr.write(`${WORKFLOW_REL_PATH} 未与当前代码或测试同步，请运行 node scripts/sync-github-ci.mts\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(res) + '\n');
}
