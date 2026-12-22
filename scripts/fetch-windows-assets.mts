// Maintainer-only: download the Windows x64 runtime pieces from their official sources.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME_VERSION, fetchFile, fetchLockedNpmPackages, fetchNode, isInside, NODE_VERSION, ROOT } from './offline-assets.mts';

const CFT_INDEX = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

interface FetchWindowsOptions {
  assets: string;
  chromeVersion: string;
}

interface CftIndex {
  channels: { Stable: { version: string } };
}

function parseArgs(argv: string[]): FetchWindowsOptions {
  let assets: string | null = null;
  let chromeVersion = CHROME_VERSION;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assets') assets = resolve(argv[++i] ?? '');
    else if (arg === '--chrome-version') chromeVersion = argv[++i] ?? CHROME_VERSION;
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!assets) throw new Error('必须指定 --assets');
  return { assets, chromeVersion };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (isInside(ROOT, args.assets)) {
    throw new Error('Keep assets outside the repository');
  }
  mkdirSync(args.assets, { recursive: true });

  let version = args.chromeVersion;
  if (!version) {
    const resp = await fetch(CFT_INDEX, { signal: AbortSignal.timeout(60_000) });
    if (!resp.ok) throw new Error(`Chrome for Testing index failed: ${resp.status}`);
    const index = (await resp.json()) as CftIndex;
    version = index.channels.Stable.version;
  }
  const base = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64`;
  const [node, chrome, { lockSha, packages }] = await Promise.all([
    fetchNode(args.assets, 'win-x64'),
    fetchFile(`${base}/chrome-win64.zip`, join(args.assets, 'chrome', 'chrome.zip')),
    fetchLockedNpmPackages(args.assets, 'windows-x64'),
  ]);
  const sources = { node, chrome };
  const manifest = {
    target: 'windows-x64',
    node_version: NODE_VERSION,
    chrome_version: version,
    sources,
    package_lock_sha256: lockSha,
    packages,
  };
  writeFileSync(join(args.assets, 'download-sources.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const total = Object.values(sources).reduce((s, x) => s + x.bytes, 0) + packages.reduce((s, x) => s + x.bytes, 0);
  process.stdout.write(JSON.stringify({
    assets: args.assets,
    chrome: version,
    packages: packages.length,
    total_mb: Math.round(total / 1e5) / 10,
  }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
