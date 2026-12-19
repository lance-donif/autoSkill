// Publish only after Windows verification. Never print or persist the API token.
import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';

interface ApiOptions {
  binary?: string | Blob | Buffer | null;
  fetchFn?: typeof fetch;
}

interface ReleaseAsset {
  id: string | number;
  name: string;
  [key: string]: unknown;
}

interface ReleaseRecord {
  id: string | number;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  [key: string]: unknown;
}

interface LocalAssetMeta {
  file: string;
  [key: string]: unknown;
}

type RequestFn = (method: string, path: string, body?: unknown) => Promise<unknown>;

export async function api(
  method: string,
  path: string,
  body: unknown = null,
  { binary = null, fetchFn = fetch }: ApiOptions = {},
): Promise<unknown> {
  const repo = process.env.RELEASE_REPOSITORY;
  const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${repo}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${process.env.GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'autoSkill-release',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let data: Blob | Uint8Array | null = null;
  if (binary !== null && binary !== undefined) {
    if (typeof binary === 'string') {
      const blob = await openAsBlob(binary);
      data = blob;
      headers['Content-Length'] = String(blob.size);
    } else if (binary instanceof Blob) {
      data = binary;
      headers['Content-Length'] = String(binary.size);
    } else {
      data = new Uint8Array(binary);
      headers['Content-Length'] = String(binary.byteLength);
    }
    headers['Content-Type'] = 'application/zip';
  } else if (body !== null && body !== undefined) {
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    data = new Uint8Array(buf);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(buf.byteLength);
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

async function restoreAssetNames(
  renames: Array<[string | number, string]>,
  request: RequestFn,
): Promise<string[]> {
  let remaining = renames;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed: Array<[string | number, string]> = [];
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

export async function replaceAssets(
  release: ReleaseRecord,
  old: ReleaseAsset[],
  uploaded: Array<[ReleaseAsset, LocalAssetMeta]>,
  body: unknown,
  { request = api }: { request?: RequestFn } = {},
): Promise<[unknown, unknown[]]> {
  const names = new Set(uploaded.map(([, local]) => local.file));
  const originals = old.filter((asset) => names.has(asset.name));
  const transaction = randomUUID().replaceAll('-', '');
  const previousMetadata: Record<string, unknown> = {};
  for (const key of ['name', 'body', 'draft', 'prerelease'] as const) {
    if (Object.hasOwn(release, key)) previousMetadata[key] = release[key];
  }
  let metadataAttempted = false;
  let published: unknown;
  let finals: unknown[];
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
  } catch (error: unknown) {
    const renames: Array<[string | number, string]> = [
      ...uploaded.map(([item]): [string | number, string] => [item.id, item.name]),
      ...originals.map((asset): [string | number, string] => [asset.id, asset.name]),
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
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : 'Error';
      process.stdout.write(`Previous release backup retained (asset ${asset.id}): ${name}\n`);
    }
  }
  return [published, finals];
}

