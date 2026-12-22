import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import {
  computeDepsLockDigest,
  type LockTargetPlatform,
  resolveRuntimeNpmPackages,
} from '../../skills/autoskill/app/autoskill/pnpm-lock.mts';

interface PackageMetaSpec {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly libc?: readonly ('glibc' | 'musl')[];
}

interface SnapshotSpec {
  readonly key: string;
  readonly optional?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

interface SyntheticLockSpec {
  readonly doc1ExeVersion: string;
  readonly doc1ExeIntegrity: string;
  readonly runtimeDeps: Readonly<Record<string, { readonly specifier: string; readonly version: string }>>;
  readonly devDeps: Readonly<Record<string, { readonly specifier: string; readonly version: string }>>;
  readonly packages: readonly PackageMetaSpec[];
  readonly snapshots: readonly SnapshotSpec[];
}

const OS_VALUES = ['win32', 'linux', 'darwin'] as const;
const CPU_VALUES = ['x64', 'arm64'] as const;
const LIBC_VALUES = ['glibc', 'musl'] as const;

function sriFromSeed(seed: string): string {
  return `sha512-${createHash('sha512').update(seed).digest('base64')}`;
}

function yamlKey(raw: string): string {
  return raw.startsWith('@') || /[:\s]/.test(raw) ? `'${raw}'` : raw;
}

function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = (seed >>> 0) || 1;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i];
    const swap = copy[j];
    if (tmp !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = tmp;
    }
  }
  return copy;
}

function renderDepEntries(entries: ReadonlyArray<readonly [string, { readonly specifier: string; readonly version: string }]>): string[] {
  const lines: string[] = [];
  for (const [name, dep] of entries) {
    lines.push(`      ${yamlKey(name)}:`);
    lines.push(`        specifier: ${dep.specifier}`);
    lines.push(`        version: ${dep.version}`);
  }
  return lines;
}

function renderSyntheticLock(
  spec: SyntheticLockSpec,
  order?: { readonly depSeed?: number; readonly pkgSeed?: number; readonly snapSeed?: number },
): string {
  const depEntries = Object.entries(spec.runtimeDeps);
  const devEntries = Object.entries(spec.devDeps);
  const orderedDeps = order?.depSeed === undefined ? depEntries : shuffleWithSeed(depEntries, order.depSeed);
  const orderedDevs = order?.depSeed === undefined ? devEntries : shuffleWithSeed(devEntries, order.depSeed + 17);
  const orderedPkgs = order?.pkgSeed === undefined ? [...spec.packages] : shuffleWithSeed(spec.packages, order.pkgSeed);
  const orderedSnaps = order?.snapSeed === undefined ? [...spec.snapshots] : shuffleWithSeed(spec.snapshots, order.snapSeed);

  const lines: string[] = [
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '    packageManagerDependencies:',
    "      '@pnpm/exe':",
    `        specifier: ${spec.doc1ExeVersion}`,
    `        version: ${spec.doc1ExeVersion}`,
    '',
    'packages:',
    '',
    `  '@pnpm/exe@${spec.doc1ExeVersion}':`,
    `    resolution: {integrity: ${spec.doc1ExeIntegrity}}`,
    '',
    'snapshots:',
    '',
    `  '@pnpm/exe@${spec.doc1ExeVersion}': {}`,
    '',
    '---',
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: true',
    '  excludeLinksFromLockfile: false',
    '',
    'importers:',
    '',
    '  .:',
  ];

  if (orderedDeps.length > 0) {
    lines.push('    dependencies:');
    lines.push(...renderDepEntries(orderedDeps));
  }
  if (orderedDevs.length > 0) {
    lines.push('    devDependencies:');
    lines.push(...renderDepEntries(orderedDevs));
  }

  lines.push('', 'packages:', '');
  for (const pkg of orderedPkgs) {
    lines.push(`  ${yamlKey(pkg.key)}:`);
    lines.push(`    resolution: {integrity: ${pkg.integrity}}`);
    if (pkg.cpu && pkg.cpu.length > 0) {
      lines.push(`    cpu: [${pkg.cpu.join(', ')}]`);
    }
    if (pkg.os && pkg.os.length > 0) {
      lines.push(`    os: [${pkg.os.join(', ')}]`);
    }
    if (pkg.libc && pkg.libc.length > 0) {
      lines.push(`    libc: [${pkg.libc.join(', ')}]`);
    }
    lines.push('');
  }

  lines.push('snapshots:', '');
  for (const snap of orderedSnaps) {
    const hasDeps = snap.dependencies && Object.keys(snap.dependencies).length > 0;
    const hasOptDeps = snap.optionalDependencies && Object.keys(snap.optionalDependencies).length > 0;
    if (!snap.optional && !hasDeps && !hasOptDeps) {
      lines.push(`  ${yamlKey(snap.key)}: {}`);
      lines.push('');
      continue;
    }
    lines.push(`  ${yamlKey(snap.key)}:`);
    if (snap.optional) {
      lines.push('    optional: true');
    }
    if (hasDeps && snap.dependencies) {
      lines.push('    dependencies:');
      for (const [depName, depVer] of Object.entries(snap.dependencies)) {
        lines.push(`      ${yamlKey(depName)}: ${depVer}`);
      }
    }
    if (hasOptDeps && snap.optionalDependencies) {
      lines.push('    optionalDependencies:');
      for (const [depName, depVer] of Object.entries(snap.optionalDependencies)) {
        lines.push(`      ${yamlKey(depName)}: ${depVer}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

const semverGen = gen.record({
  major: gen.int({ min: 1, max: 9 }),
  minor: gen.int({ min: 0, max: 20 }),
  patch: gen.int({ min: 0, max: 20 }),
}).map((v) => `${v.major}.${v.minor}.${v.patch}`);

const nonLinuxPlatformGen = gen.record({
  os: gen.constantFrom('win32' as const, 'darwin' as const),
  cpu: gen.constantFrom(...CPU_VALUES),
}).map((p): LockTargetPlatform => ({ os: p.os, cpu: p.cpu }));

const linuxPlatformGen = gen.record({
  os: gen.constant('linux' as const),
  cpu: gen.constantFrom(...CPU_VALUES),
  libc: gen.constantFrom(...LIBC_VALUES),
}).map((p): LockTargetPlatform => ({ os: p.os, cpu: p.cpu, libc: p.libc }));

const platformGen = gen.oneOf(nonLinuxPlatformGen, linuxPlatformGen);

function matchesPlatform(pkg: PackageMetaSpec, target: LockTargetPlatform): boolean {
  if (pkg.os && pkg.os.length > 0 && !pkg.os.includes(target.os)) return false;
  if (pkg.cpu && pkg.cpu.length > 0 && !pkg.cpu.includes(target.cpu)) return false;
  if (pkg.libc && pkg.libc.length > 0) {
    if (!target.libc || !pkg.libc.includes(target.libc)) return false;
  }
  return true;
}

function buildMultiVersionGraph(
  sharedName: string,
  wrapperName: string,
  v1: string,
  v2: string,
  devName: string,
  devVersion: string,
  doc1Version: string,
  sriSalt: string,
): SyntheticLockSpec {
  const safeV2 = v2 === v1 ? `${v1.split('.')[0]}.${Number(v1.split('.')[1]) + 1}.0` : v2;
  const shared1Key = `${sharedName}@${v1}`;
  const shared2Key = `${sharedName}@${safeV2}`;
  const wrapperKey = `${wrapperName}@1.0.0`;
  const devKey = `${devName}@${devVersion}`;
  return {
    doc1ExeVersion: doc1Version,
    doc1ExeIntegrity: sriFromSeed(`exe:${doc1Version}:${sriSalt}`),
    runtimeDeps: {
      [sharedName]: { specifier: v1, version: v1 },
      [wrapperName]: { specifier: '1.0.0', version: '1.0.0' },
    },
    devDeps: {
      [devName]: { specifier: `^${devVersion}`, version: devVersion },
    },
    packages: [
      { key: shared1Key, name: sharedName, version: v1, integrity: sriFromSeed(`rt1:${shared1Key}:${sriSalt}`) },
      { key: shared2Key, name: sharedName, version: safeV2, integrity: sriFromSeed(`rt2:${shared2Key}:${sriSalt}`) },
      { key: wrapperKey, name: wrapperName, version: '1.0.0', integrity: sriFromSeed(`wrap:${wrapperKey}:${sriSalt}`) },
      { key: devKey, name: devName, version: devVersion, integrity: sriFromSeed(`dev:${devKey}:${sriSalt}`) },
    ],
    snapshots: [
      { key: shared1Key },
      { key: shared2Key },
      { key: wrapperKey, dependencies: { [sharedName]: safeV2 } },
      { key: devKey },
    ],
  };
}

void describe('Layer 2 PBT — pnpm-lock isolation, sensitivity, injectivity, determinism, and platform filtering invariants', () => {
  propTest(
    'doc 1 (packageManagerDependencies) version and integrity mutations leave runtime digest and resolved packages invariant',
    property(
      semverGen,
      semverGen,
      semverGen,
      semverGen,
      gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 10 }),
      platformGen,
      (v1, v2, exeA, exeB, salt, target, cx) => {
        cx.collect(`${target.os}-${target.cpu}-${target.libc ?? 'none'}`);
        const baseSpec = buildMultiVersionGraph('shared-lib', '@scope/wrapper', v1, v2, 'dev-tool', '1.0.0', exeA, salt);
        const mutatedSpec: SyntheticLockSpec = {
          ...baseSpec,
          doc1ExeVersion: exeB,
          doc1ExeIntegrity: sriFromSeed(`exe-mutated:${exeB}:${salt}`),
        };
        const baseLock = renderSyntheticLock(baseSpec);
        const mutatedLock = renderSyntheticLock(mutatedSpec);

        assert.equal(computeDepsLockDigest(baseLock), computeDepsLockDigest(mutatedLock));
        assert.deepEqual(
          resolveRuntimeNpmPackages(baseLock, target),
          resolveRuntimeNpmPackages(mutatedLock, target),
        );
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'devDependencies additions, version changes, and integrity changes leave runtime digest and resolved packages invariant',
    property(
      semverGen,
      semverGen,
      semverGen,
      semverGen,
      gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 8 }),
      platformGen,
      (v1, v2, devVerA, devVerB, extraDevSuffix, target, cx) => {
        cx.collect(devVerA === devVerB ? 'same-dev-ver' : 'changed-dev-ver');
        const baseSpec = buildMultiVersionGraph('entities-like', 'parser-like', v1, v2, 'oxlint-like', devVerA, '12.30.1', 'dev-iso');
        const extraDevName = `extra-dev-${extraDevSuffix.toLowerCase()}`;
        const extraDevKey = `${extraDevName}@2.3.4`;
        const mutatedDevKey = `oxlint-like@${devVerB}`;
        const mutatedSpec: SyntheticLockSpec = {
          ...baseSpec,
          devDeps: {
            'oxlint-like': { specifier: `^${devVerB}`, version: devVerB },
            [extraDevName]: { specifier: '2.3.4', version: '2.3.4' },
          },
          packages: [
            ...baseSpec.packages.filter((p) => p.name !== 'oxlint-like'),
            { key: mutatedDevKey, name: 'oxlint-like', version: devVerB, integrity: sriFromSeed(`mut-dev:${devVerB}:${extraDevSuffix}`) },
            { key: extraDevKey, name: extraDevName, version: '2.3.4', integrity: sriFromSeed(`extra-dev:${extraDevSuffix}`) },
          ],
          snapshots: [
            ...baseSpec.snapshots.filter((s) => !s.key.startsWith('oxlint-like@')),
            { key: mutatedDevKey },
            { key: extraDevKey },
          ],
        };

        const baseLock = renderSyntheticLock(baseSpec);
        const mutatedLock = renderSyntheticLock(mutatedSpec);
        assert.equal(computeDepsLockDigest(baseLock), computeDepsLockDigest(mutatedLock));
        assert.deepEqual(
          resolveRuntimeNpmPackages(baseLock, target),
          resolveRuntimeNpmPackages(mutatedLock, target),
        );
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'mutating any runtime package version or integrity strictly changes computeDepsLockDigest',
    property(
      semverGen,
      semverGen,
      gen.int({ min: 0, max: 2 }),
      gen.bool(),
      gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 8 }),
      (v1, v2, targetIdx, mutateIntegrityOnly, salt, cx) => {
        cx.collect(mutateIntegrityOnly ? 'mutate-integrity' : 'mutate-version');
        const baseSpec = buildMultiVersionGraph('undici-like', '@scope/client', v1, v2, 'tsrs-like', '7.1.0', '12.30.1', salt);
        const runtimePkgs = baseSpec.packages.filter((p) => p.name !== 'tsrs-like');
        const chosen = runtimePkgs[targetIdx % runtimePkgs.length];
        assert.ok(chosen, 'expected runtime package to mutate');

        let mutatedSpec: SyntheticLockSpec;
        if (mutateIntegrityOnly) {
          mutatedSpec = {
            ...baseSpec,
            packages: baseSpec.packages.map((pkg) => (
              pkg.key === chosen.key
                ? { ...pkg, integrity: sriFromSeed(`changed-integrity:${chosen.key}:${salt}`) }
                : pkg
            )),
          };
        } else {
          const bumpedVersion = `${chosen.version.split('.')[0]}.${chosen.version.split('.')[1]}.${Number(chosen.version.split('.')[2]) + 1}`;
          const newKey = `${chosen.name}@${bumpedVersion}`;
          const updatedRuntimeDeps = { ...baseSpec.runtimeDeps };
          if (chosen.key === `${chosen.name}@${baseSpec.runtimeDeps[chosen.name]?.version}`) {
            updatedRuntimeDeps[chosen.name] = { specifier: bumpedVersion, version: bumpedVersion };
          }
          const updatedSnapshots = baseSpec.snapshots.map((snap) => {
            if (snap.key === chosen.key) return { ...snap, key: newKey };
            if (snap.dependencies && snap.dependencies[chosen.name] === chosen.version) {
              return { ...snap, dependencies: { ...snap.dependencies, [chosen.name]: bumpedVersion } };
            }
            return snap;
          });
          mutatedSpec = {
            ...baseSpec,
            runtimeDeps: updatedRuntimeDeps,
            packages: baseSpec.packages.map((pkg) => (
              pkg.key === chosen.key
                ? { ...pkg, key: newKey, version: bumpedVersion, integrity: sriFromSeed(`bumped:${newKey}:${salt}`) }
                : pkg
            )),
            snapshots: updatedSnapshots,
          };
        }

        assert.notEqual(
          computeDepsLockDigest(renderSyntheticLock(baseSpec)),
          computeDepsLockDigest(renderSyntheticLock(mutatedSpec)),
        );
      },
    ).withOptions({ maxRuns: 100 }),
  );

  propTest(
    'multi-version lock graphs maintain injective package_path/safe_file sets and order-independent deterministic output',
    property(
      semverGen,
      semverGen,
      gen.int({ min: 1, max: 1_000_000 }),
      gen.int({ min: 1, max: 1_000_000 }),
      gen.int({ min: 1, max: 1_000_000 }),
      platformGen,
      (v1, v2, seedA, seedB, seedC, target, cx) => {
        const spec = buildMultiVersionGraph('entities-like', '@scope/html-kit', v1, v2, '@types/node-like', '26.6.12', '12.30.1', `${seedA}`);
        const canonicalLock = renderSyntheticLock(spec);
        const shuffledLock = renderSyntheticLock(spec, { depSeed: seedA, pkgSeed: seedB, snapSeed: seedC });

        const resolvedCanonical = resolveRuntimeNpmPackages(canonicalLock, target);
        const resolvedShuffled = resolveRuntimeNpmPackages(shuffledLock, target);

        cx.collect(`resolved-count-${resolvedCanonical.length}`);
        assert.equal(resolvedCanonical.length, 3, 'expected wrapper plus both versions of shared package');

        const packagePaths = new Set(resolvedCanonical.map((pkg) => pkg.package_path));
        const safeFiles = new Set(resolvedCanonical.map((pkg) => pkg.safe_file));
        assert.equal(packagePaths.size, resolvedCanonical.length, 'package_path must be injective across multi-version packages');
        assert.equal(safeFiles.size, resolvedCanonical.length, 'safe_file must be injective across multi-version packages');

        assert.deepEqual(resolvedCanonical, resolvedShuffled, 'resolution must not depend on YAML key insertion order');
        assert.equal(
          computeDepsLockDigest(canonicalLock),
          computeDepsLockDigest(shuffledLock),
          'digest must not depend on YAML key insertion order',
        );
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'platform optional dependency filtering strictly satisfies os, cpu, and libc constraints',
    property(
      platformGen,
      gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 6 }),
      (target, salt, cx) => {
        cx.collect(`${target.os}-${target.cpu}-${target.libc ?? 'none'}`);
        const binPkgs: PackageMetaSpec[] = [];
        for (const os of OS_VALUES) {
          for (const cpu of CPU_VALUES) {
            if (os === 'linux') {
              for (const libc of LIBC_VALUES) {
                const name = `@scope/bin-${os}-${cpu}-${libc}`;
                binPkgs.push({
                  key: `${name}@1.0.0`,
                  name,
                  version: '1.0.0',
                  integrity: sriFromSeed(`${name}:${salt}`),
                  os: [os],
                  cpu: [cpu],
                  libc: [libc],
                });
              }
            } else {
              const name = `@scope/bin-${os}-${cpu}`;
              binPkgs.push({
                key: `${name}@1.0.0`,
                name,
                version: '1.0.0',
                integrity: sriFromSeed(`${name}:${salt}`),
                os: [os],
                cpu: [cpu],
              });
            }
          }
        }

        const hostOptionalDeps: Record<string, string> = {};
        for (const bin of binPkgs) {
          hostOptionalDeps[bin.name] = bin.version;
        }
        const spec: SyntheticLockSpec = {
          doc1ExeVersion: '12.30.1',
          doc1ExeIntegrity: sriFromSeed(`exe:${salt}`),
          runtimeDeps: { 'native-host': { specifier: '1.0.0', version: '1.0.0' } },
          devDeps: {},
          packages: [
            { key: 'native-host@1.0.0', name: 'native-host', version: '1.0.0', integrity: sriFromSeed(`host:${salt}`) },
            ...binPkgs,
          ],
          snapshots: [
            { key: 'native-host@1.0.0', optionalDependencies: hostOptionalDeps },
            ...binPkgs.map((bin) => ({ key: bin.key, optional: true })),
          ],
        };

        const resolved = resolveRuntimeNpmPackages(renderSyntheticLock(spec), target);
        const expectedBinNames = binPkgs.filter((bin) => matchesPlatform(bin, target)).map((bin) => bin.name).sort();
        const actualBinNames = resolved.filter((pkg) => pkg.name.startsWith('@scope/bin-')).map((pkg) => pkg.name).sort();

        assert.deepEqual(actualBinNames, expectedBinNames);
        assert.equal(actualBinNames.length, 1, `expected exactly one matching binary for ${target.os}/${target.cpu}/${target.libc ?? 'none'}`);
        assert.ok(resolved.some((pkg) => pkg.name === 'native-host' && pkg.version === '1.0.0'));
      },
    ).withOptions({ maxRuns: 60 }),
  );
});
