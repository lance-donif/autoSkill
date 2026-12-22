import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  computeDepsLockDigest,
  findPackageJsonLockMismatches,
  type LockTargetPlatform,
  parsePnpmProjectLock,
  type ResolvedRuntimePackage,
  resolveRuntimeNpmPackages,
} from '../../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { REPO_ROOT } from '../support/tear-runner.mts';

interface PackageJsonDeps {
  readonly dependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
}

const TARGETS: ReadonlyArray<{
  readonly label: string;
  readonly platform: LockTargetPlatform;
  readonly expectedKoffiPkg: string;
}> = [
  { label: 'win32/x64', platform: { os: 'win32', cpu: 'x64' }, expectedKoffiPkg: '@koromix/koffi-win32-x64' },
  { label: 'linux/x64/glibc', platform: { os: 'linux', cpu: 'x64', libc: 'glibc' }, expectedKoffiPkg: '@koromix/koffi-linux-x64' },
  { label: 'linux/arm64/glibc', platform: { os: 'linux', cpu: 'arm64', libc: 'glibc' }, expectedKoffiPkg: '@koromix/koffi-linux-arm64' },
];

const FORBIDDEN_DEV_PACKAGES = new Set(['oxlint', 'tsrs', '@anomaly/tear', '@pnpm/exe']);
const REQUIRED_RUNTIME_PACKAGES: ReadonlyArray<readonly [string, string]> = [
  ['argparse', '3.0.5'],
  ['koffi', '3.5.1'],
  ['playwright-core', '1.66.1'],
  ['tough-cookie', '6.1.1'],
];

const TEST_SRI = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

function loadRepoManifests(): { readonly pkg: PackageJsonDeps; readonly rawLock: string } {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as PackageJsonDeps;
  const rawLock = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  return { pkg, rawLock };
}

function makeSyntheticLock(options?: {
  readonly doc1Version?: string;
  readonly doc1Integrity?: string;
  readonly lockfileVersion?: string;
  readonly extraRootSection?: string;
  readonly depSpecifier?: string;
  readonly depVersion?: string;
  readonly packageResolution?: string;
  readonly includeProjectDoc?: boolean;
}): string {
  const doc1Version = options?.doc1Version ?? '12.30.1';
  const doc1Integrity = options?.doc1Integrity ?? TEST_SRI;
  const lockfileVersion = options?.lockfileVersion ?? '9.0';
  const depSpecifier = options?.depSpecifier ?? '1.0.0';
  const depVersion = options?.depVersion ?? '1.0.0';
  const packageResolution = options?.packageResolution ?? `{integrity: ${TEST_SRI}}`;
  const extraRootSection = options?.extraRootSection ? `\n${options.extraRootSection}` : '';

  const doc1 = [
    '---',
    `lockfileVersion: '${lockfileVersion}'`,
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '    packageManagerDependencies:',
    "      '@pnpm/exe':",
    `        specifier: ${doc1Version}`,
    `        version: ${doc1Version}`,
    '',
    'packages:',
    '',
    `  '@pnpm/exe@${doc1Version}':`,
    `    resolution: {integrity: ${doc1Integrity}}`,
    '',
    'snapshots:',
    '',
    `  '@pnpm/exe@${doc1Version}': {}`,
  ].join('\n');

  if (options?.includeProjectDoc === false) {
    return `${doc1}\n`;
  }

  const doc2 = [
    '---',
    `lockfileVersion: '${lockfileVersion}'`,
    extraRootSection,
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      alpha:',
    `        specifier: ${depSpecifier}`,
    `        version: ${depVersion}`,
    '',
    'packages:',
    '',
    `  alpha@${depVersion}:`,
    `    resolution: ${packageResolution}`,
    '',
    'snapshots:',
    '',
    `  alpha@${depVersion}: {}`,
  ].join('\n');

  return `${doc1}\n\n${doc2}\n`;
}

function versionsOf(pkgs: readonly ResolvedRuntimePackage[], name: string): string[] {
  return pkgs.filter((p) => p.name === name).map((p) => p.version).sort();
}

void describe('pnpm-lock contract & differential verification against repository manifests', () => {
  void it('reports zero mismatches between repository package.json and pnpm-lock.yaml', () => {
    const { pkg, rawLock } = loadRepoManifests();
    assert.ok(parsePnpmProjectLock(rawLock));
    assert.deepEqual(findPackageJsonLockMismatches(pkg, rawLock), []);
  });

  void it('resolves required runtime packages, unique platform koffi binary, and valid registry integrity across all 3 targets', () => {
    const { pkg: repoPkg, rawLock } = loadRepoManifests();
    assert.equal(repoPkg.dependencies['@types/node'], undefined, 'root runtime dependencies must not declare @types/node');
    assert.match(
      rawLock,
      /\n  protobufjs@7\.6\.6:\r?\n    dependencies:\r?\n(?:      [^\r\n]+\r?\n)*      '@types\/node': 26\.6\.12(?:\r?\n|$)/,
      'expected @types/node in runtime closure to originate from protobufjs@7.6.6 dependencies',
    );
    for (const target of TARGETS) {
      const resolved = resolveRuntimeNpmPackages(rawLock, target.platform);
      assert.ok(resolved.length > 0, `${target.label}: expected non-empty runtime closure`);

      for (const [name, version] of REQUIRED_RUNTIME_PACKAGES) {
        assert.ok(
          resolved.some((pkg) => pkg.name === name && pkg.version === version),
          `${target.label}: missing required runtime package ${name}@${version}`,
        );
      }

      const koffiPlatformPkgs = resolved.filter((pkg) => pkg.name.startsWith('@koromix/koffi-'));
      assert.equal(
        koffiPlatformPkgs.length,
        1,
        `${target.label}: expected exactly one @koromix/koffi-* package, got ${koffiPlatformPkgs.map((p) => p.name).join(', ')}`,
      );
      assert.equal(koffiPlatformPkgs[0]?.name, target.expectedKoffiPkg);
      assert.equal(koffiPlatformPkgs[0]?.version, '3.5.1');

      for (const pkg of resolved) {
        assert.equal(
          FORBIDDEN_DEV_PACKAGES.has(pkg.name),
          false,
          `${target.label}: dev/build package leaked into runtime closure: ${pkg.name}@${pkg.version}`,
        );
        assert.ok(
          pkg.name.startsWith('@pnpm/exe.') === false && pkg.name.startsWith('@oxlint/') === false && pkg.name.startsWith('@tsrs/') === false && pkg.name.startsWith('@anomaly/tear-') === false,
          `${target.label}: platform dev package leaked into runtime closure: ${pkg.name}@${pkg.version}`,
        );
        assert.ok(
          pkg.url.startsWith('https://registry.npmjs.org/'),
          `${target.label}: unexpected tarball url for ${pkg.name}@${pkg.version}: ${pkg.url}`,
        );
        assert.ok(
          pkg.integrity.startsWith('sha512-'),
          `${target.label}: expected sha512 integrity for ${pkg.name}@${pkg.version}: ${pkg.integrity}`,
        );
      }

      assert.deepEqual(versionsOf(resolved, 'undici'), ['7.30.5', '8.14.1'], `${target.label}: expected both undici versions`);
      assert.deepEqual(versionsOf(resolved, 'entities'), ['4.5.0', '6.0.1', '7.0.1'], `${target.label}: expected all three entities versions`);

      const packagePaths = new Set(resolved.map((pkg) => pkg.package_path));
      const safeFiles = new Set(resolved.map((pkg) => pkg.safe_file));
      assert.equal(packagePaths.size, resolved.length, `${target.label}: duplicate package_path detected`);
      assert.equal(safeFiles.size, resolved.length, `${target.label}: duplicate safe_file detected`);
    }
  });

  void it('produces a deterministic runtime digest isolated from doc 1 packageManagerDependencies', () => {
    const baseline = makeSyntheticLock({ doc1Version: '12.30.1', doc1Integrity: TEST_SRI });
    const changedDoc1 = makeSyntheticLock({
      doc1Version: '12.99.0',
      doc1Integrity: 'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==',
    });
    assert.equal(computeDepsLockDigest(baseline), computeDepsLockDigest(changedDoc1));

    const changedRuntime = makeSyntheticLock({
      depSpecifier: '1.0.1',
      depVersion: '1.0.1',
    });
    assert.notEqual(computeDepsLockDigest(baseline), computeDepsLockDigest(changedRuntime));
  });

  void it('detects tampered specifiers, added dependencies, and missing dependencies in package.json', () => {
    const { pkg, rawLock } = loadRepoManifests();

    const tamperedRuntime: PackageJsonDeps = {
      dependencies: { ...pkg.dependencies, argparse: '3.0.4' },
      devDependencies: { ...pkg.devDependencies },
    };
    assert.ok(
      findPackageJsonLockMismatches(tamperedRuntime, rawLock).some((msg) => msg.includes('argparse')),
      'expected mismatch for tampered runtime specifier',
    );

    const tamperedDev: PackageJsonDeps = {
      dependencies: { ...pkg.dependencies },
      devDependencies: { ...pkg.devDependencies, tsrs: '7.1.1' },
    };
    assert.ok(
      findPackageJsonLockMismatches(tamperedDev, rawLock).some((msg) => msg.includes('tsrs')),
      'expected mismatch for tampered devDependency specifier',
    );

    const extraRuntime: PackageJsonDeps = {
      dependencies: { ...pkg.dependencies, 'ghost-runtime-pkg': '1.0.0' },
      devDependencies: { ...pkg.devDependencies },
    };
    assert.ok(
      findPackageJsonLockMismatches(extraRuntime, rawLock).some((msg) => msg.includes('ghost-runtime-pkg')),
      'expected mismatch for extra runtime dependency',
    );

    const extraDev: PackageJsonDeps = {
      dependencies: { ...pkg.dependencies },
      devDependencies: { ...pkg.devDependencies, 'ghost-dev-pkg': '1.0.0' },
    };
    assert.ok(
      findPackageJsonLockMismatches(extraDev, rawLock).some((msg) => msg.includes('ghost-dev-pkg')),
      'expected mismatch for extra devDependency',
    );

    const { argparse: _removedRuntime, ...restDeps } = pkg.dependencies;
    assert.ok(
      findPackageJsonLockMismatches({ dependencies: restDeps, devDependencies: pkg.devDependencies }, rawLock).some((msg) => msg.includes('argparse')),
      'expected mismatch for missing runtime dependency',
    );

    const { tsrs: _removedDev, ...restDevDeps } = pkg.devDependencies;
    assert.ok(
      findPackageJsonLockMismatches({ dependencies: pkg.dependencies, devDependencies: restDevDeps }, rawLock).some((msg) => msg.includes('tsrs')),
      'expected mismatch for missing devDependency',
    );
  });

  void it('fails closed on unsafe resolutions, forbidden specifiers, overrides, patchedDependencies, and missing project document', () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly lock: string }> = [
      {
        name: 'tarball resolution',
        lock: makeSyntheticLock({
          packageResolution: `{integrity: ${TEST_SRI}, tarball: https://packages.example.test/alpha-1.0.0.tgz}`,
        }),
      },
      {
        name: 'git+ specifier',
        lock: makeSyntheticLock({
          depSpecifier: 'git+https://packages.example.test/alpha.git#main',
          depVersion: 'git+https://packages.example.test/alpha.git#deadbeef',
        }),
      },
      {
        name: 'npm: alias specifier',
        lock: makeSyntheticLock({
          depSpecifier: 'npm:other-alpha@1.0.0',
          depVersion: 'other-alpha@1.0.0',
        }),
      },
      {
        name: 'link: specifier',
        lock: makeSyntheticLock({
          depSpecifier: 'link:../alpha',
          depVersion: 'link:../alpha',
        }),
      },
      {
        name: 'file: specifier',
        lock: makeSyntheticLock({
          depSpecifier: 'file:../alpha.tgz',
          depVersion: 'file:../alpha.tgz',
        }),
      },
      {
        name: 'overrides section',
        lock: makeSyntheticLock({
          extraRootSection: 'overrides:\n  alpha: 1.0.0\n',
        }),
      },
      {
        name: 'patchedDependencies section',
        lock: makeSyntheticLock({
          extraRootSection: 'patchedDependencies:\n  alpha@1.0.0:\n    hash: deadbeef\n    path: patches/alpha.patch\n',
        }),
      },
      {
        name: 'missing project document (doc 1 only)',
        lock: makeSyntheticLock({ includeProjectDoc: false }),
      },
      {
        name: 'empty lockfile',
        lock: '',
      },
      {
        name: 'unsupported lockfileVersion',
        lock: makeSyntheticLock({ lockfileVersion: '6.0' }),
      },
    ];

    for (const tc of cases) {
      assert.throws(() => parsePnpmProjectLock(tc.lock), `expected parsePnpmProjectLock to reject ${tc.name}`);
      assert.throws(
        () => resolveRuntimeNpmPackages(tc.lock, { os: 'win32', cpu: 'x64' }),
        `expected resolveRuntimeNpmPackages to reject ${tc.name}`,
      );
      assert.throws(
        () => computeDepsLockDigest(tc.lock),
        `expected computeDepsLockDigest to reject ${tc.name}`,
      );
    }
  });
});
