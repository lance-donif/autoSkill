// Maintainer-only: fetch pinned native Linux Node 24, Chromium, agent-browser, and npm tarballs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_BROWSER, CHROME_VERSION, fetchFile, fetchLockedNpmPackages, fetchNode, isInside, NODE_VERSION, ROOT } from './offline-assets.mjs';

function parseArgs(argv) {
  const opts = { assets: null, arch: null, chromeVersion: CHROME_VERSION };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--assets') opts.assets = resolve(argv[++i]);
    else if (argv[i] === '--arch') opts.arch = argv[++i];
    else if (argv[i] === '--chrome-version') opts.chromeVersion = argv[++i];
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.assets || !['x64', 'arm64'].includes(opts.arch)) {
    throw new Error('必须指定 --assets 和 --arch (x64|arm64)');
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (isInside(ROOT, args.assets)) {
    throw new Error('Keep assets outside the repository');
  }
  mkdirSync(args.assets, { recursive: true });
  const target = `linux-${args.arch}`;
  const cft = args.arch === 'arm64' ? 'linux-arm64' : 'linux64';
  const base = `https://storage.googleapis.com/chrome-for-testing-public/${args.chromeVersion}/${cft}`;
  const sources = {
    node: await fetchNode(args.assets, target),
    chrome: await fetchFile(`${base}/chrome-${cft}.zip`, join(args.assets, 'chrome', 'chrome.zip')),
    agent_browser: await fetchFile(
      `https://registry.npmjs.org/agent-browser/-/agent-browser-${AGENT_BROWSER}.tgz`,
      join(args.assets, 'agent-browser', 'agent-browser.tgz'),
    ),
    agent_browser_native: await fetchFile(
      `https://registry.npmjs.org/@agent-browser/cli-linux-${args.arch}-gnu/-/cli-linux-${args.arch}-gnu-${AGENT_BROWSER}.tgz`,
      join(args.assets, 'agent-browser', 'agent-browser-native.tgz'),
    ),
  };
  const { lockSha, packages } = await fetchLockedNpmPackages(args.assets, target);
  const manifest = {
    target,
    node_version: NODE_VERSION,
    chrome_version: args.chromeVersion,
    agent_browser_version: AGENT_BROWSER,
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
