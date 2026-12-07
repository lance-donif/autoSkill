// Maintainer-only: download the Windows x64 runtime pieces from their official sources.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_BROWSER, CHROME_VERSION, fetchFile, fetchLockedNpmPackages, fetchNode, isInside, NODE_VERSION, ROOT } from './offline-assets.mjs';

const CFT_INDEX = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

function parseArgs(argv) {
  const opts = { assets: null, chromeVersion: CHROME_VERSION };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--assets') opts.assets = resolve(argv[++i]);
    else if (argv[i] === '--chrome-version') opts.chromeVersion = argv[++i];
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.assets) throw new Error('必须指定 --assets');
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (isInside(ROOT, args.assets)) {
    throw new Error('Keep assets outside the repository');
  }
  mkdirSync(args.assets, { recursive: true });

  let version = args.chromeVersion;
  if (!version) {
    const resp = await fetch(CFT_INDEX, { signal: AbortSignal.timeout(60_000) });
    if (!resp.ok) throw new Error(`Chrome for Testing index failed: ${resp.status}`);
    const index = await resp.json();
    version = index.channels.Stable.version;
  }
  const base = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64`;
  const sources = {
    node: await fetchNode(args.assets, 'win-x64'),
    chrome: await fetchFile(`${base}/chrome-win64.zip`, join(args.assets, 'chrome', 'chrome.zip')),
    agent_browser: await fetchFile(
      `https://registry.npmjs.org/agent-browser/-/agent-browser-${AGENT_BROWSER}.tgz`,
      join(args.assets, 'agent-browser', 'agent-browser.tgz'),
    ),
    agent_browser_native: await fetchFile(
      `https://registry.npmjs.org/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-${AGENT_BROWSER}.tgz`,
      join(args.assets, 'agent-browser', 'agent-browser-native.tgz'),
    ),
  };
  const { lockSha, packages } = await fetchLockedNpmPackages(args.assets, 'windows-x64');
  const manifest = {
    target: 'windows-x64',
    node_version: NODE_VERSION,
    chrome_version: version,
    agent_browser_version: AGENT_BROWSER,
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
