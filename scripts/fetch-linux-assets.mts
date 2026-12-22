// Maintainer-only: fetch pinned native Linux Node 24, Chromium, and npm tarballs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME_VERSION, fetchFile, fetchLockedNpmPackages, fetchNode, isInside, NODE_VERSION, ROOT } from './offline-assets.mts';

interface FetchLinuxOptions {
  assets: string;
  arch: 'x64' | 'arm64';
  chromeVersion: string;
}

function parseArgs(argv: string[]): FetchLinuxOptions {
  let assets: string | null = null;
  let arch: string | null = null;
  let chromeVersion = CHROME_VERSION;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assets') assets = resolve(argv[++i] ?? '');
    else if (arg === '--arch') arch = argv[++i] ?? null;
    else if (arg === '--chrome-version') chromeVersion = argv[++i] ?? CHROME_VERSION;
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!assets || (arch !== 'x64' && arch !== 'arm64')) {
    throw new Error('必须指定 --assets 和 --arch (x64|arm64)');
  }
  return { assets, arch, chromeVersion };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (isInside(ROOT, args.assets)) {
    throw new Error('Keep assets outside the repository');
  }
  mkdirSync(args.assets, { recursive: true });
  const target = `linux-${args.arch}`;
  const cft = args.arch === 'arm64' ? 'linux-arm64' : 'linux64';
  const base = `https://storage.googleapis.com/chrome-for-testing-public/${args.chromeVersion}/${cft}`;
  const [node, chrome, { lockSha, packages }] = await Promise.all([
    fetchNode(args.assets, target),
    fetchFile(`${base}/chrome-${cft}.zip`, join(args.assets, 'chrome', 'chrome.zip')),
    fetchLockedNpmPackages(args.assets, target),
  ]);
  const sources = { node, chrome };
  const manifest = {
    target,
    node_version: NODE_VERSION,
    chrome_version: args.chromeVersion,
    sources,
    package_lock_sha256: lockSha,
    packages,
  };
  writeFileSync(join(args.assets, 'download-sources.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  process.stdout.write(JSON.stringify({
    assets: args.assets,
    target,
    packages: packages.length,
  }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
