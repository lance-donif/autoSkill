// Publish only after Windows verification. Never print or persist the API token.
import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';

export async function api(method, path, body = null, { binary = null, fetchFn = fetch } = {}) {
  const repo = process.env.RELEASE_REPOSITORY;
  const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${repo}${path}`;
  const headers = {
    Authorization: `Bearer ${process.env.GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'autoSkill-release',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let data = null;
  if (binary !== null && binary !== undefined) {
    data = typeof binary === 'string' ? await openAsBlob(binary) : binary;
    headers['Content-Type'] = 'application/zip';
    headers['Content-Length'] = String(data.size ?? data.byteLength);
  } else if (body !== null && body !== undefined) {
    data = Buffer.from(JSON.stringify(body), 'utf8');
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(data.byteLength);
  }
  const response = await fetchFn(url, {
    method,
    headers,
    body: data,
    signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${errText.slice(0, 500)}`);
  }
  const raw = Buffer.from(await response.arrayBuffer());
  return raw.length ? JSON.parse(raw.toString('utf8')) : null;
}

async function restoreAssetNames(renames, request) {
  let remaining = renames;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed = [];
    for (const [assetId, name] of remaining) {
      try {
        await request('PATCH', `/releases/assets/${assetId}`, { name });
      } catch {
        failed.push([assetId, name]);
      }
    }
    remaining = failed;
    if (!remaining.length) break;
  }
  return remaining.map(([assetId, name]) => `${assetId}: ${name}`);
}

export async function replaceAssets(release, old, uploaded, body, { request = api } = {}) {
  const names = new Set(uploaded.map(([, local]) => local.file));
  const originals = old.filter((asset) => names.has(asset.name));
  const transaction = randomUUID().replaceAll('-', '');
  const previousMetadata = {};
  for (const key of ['name', 'body', 'draft', 'prerelease']) {
    if (Object.hasOwn(release, key)) previousMetadata[key] = release[key];
  }
  let metadataAttempted = false;
  let published;
  let finals;
  try {
    for (const asset of originals) {
      await request('PATCH', `/releases/assets/${asset.id}`, { name: `${asset.name}.${transaction}.previous` });
    }
    for (const [item, local] of uploaded) {
      await request('PATCH', `/releases/assets/${item.id}`, { name: local.file });
    }
    metadataAttempted = true;
    published = await request('PATCH', `/releases/${release.id}`, body);
    finals = [];
    for (const [item] of uploaded) {
      finals.push(await request('GET', `/releases/assets/${item.id}`));
    }
  } catch (error) {
    const renames = [
      ...uploaded.map(([item]) => [item.id, item.name]),
      ...originals.map((asset) => [asset.id, asset.name]),
    ];
    const failures = await restoreAssetNames(renames, request);
    if (metadataAttempted && Object.keys(previousMetadata).length) {
      try {
        await request('PATCH', `/releases/${release.id}`, previousMetadata);
      } catch {
        failures.push('release metadata');
      }
    }
    if (failures.length) {
      throw new Error(
        `Release replacement failed; restoration is incomplete for ${failures.join(', ')}. `
        + 'Previous files were retained, including any .previous backup assets; retry publication or restore their names.',
        { cause: error },
      );
    }
    throw error;
  }
  for (const asset of originals) {
    try {
      await request('DELETE', `/releases/assets/${asset.id}`);
    } catch (error) {
      process.stdout.write(`Previous release backup retained (asset ${asset.id}): ${error?.name || 'Error'}\n`);
    }
  }
  return [published, finals];
}

