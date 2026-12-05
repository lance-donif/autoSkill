import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import JSZip from 'jszip';

import { loadProjectConfig } from './config.js';
import { StateStore } from './db.js';
import type { SpecDocument } from './spec.js';

export function exportPostman(projectDir: string, outFile: string, envName?: string) {
  const root = path.resolve(projectDir);
  const cfg = loadProjectConfig(root);
  const env = cfg.environments[envName || cfg.defaultEnv];
  const specsDir = path.join(root, 'specs');
  const items: Array<Record<string, any>> = [];

  if (fs.existsSync(specsDir)) {
    for (const file of fs.readdirSync(specsDir).filter((f) => f.endsWith('.json')).sort()) {
      const data: SpecDocument = JSON.parse(fs.readFileSync(path.join(specsDir, file), 'utf8'));
      const folderItems = (data.cases || []).map((c) => {
        const rawUrl = c.url || '/';
        const fullUrl = /^https?:\/\//.test(rawUrl) ? rawUrl : `{{base_url}}/${rawUrl.replace(/^\/+/, '')}`;
        return {
          name: `${c.id || ''} ${c.title || ''}`.trim(),
          request: {
            method: (c.method || 'GET').toUpperCase(),
            header: [{ key: 'Content-Type', value: 'application/json' }],
            url: { raw: fullUrl, host: ['{{base_url}}'], path: rawUrl.split('/').filter(Boolean) },
            description: `Expected: ${c.expected || ''}`,
          },
        };
      });
      items.push({ name: data.module || path.basename(file, '.json'), item: folderItems });
    }
  }

  const collection = {
    info: {
      name: `${cfg.project} (${env?.name || 'default'})`,
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    variable: [{ key: 'base_url', value: env?.apiBaseUrl || env?.uiBaseUrl || '' }],
    item: items,
  };
  const out = path.resolve(outFile);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(collection, null, 2), 'utf8');
  return { ok: true, format: 'postman', output: out, folders: items.length };
}

export function exportSelenium(projectDir: string, outFile: string, envName?: string) {
  const root = path.resolve(projectDir);
  const cfg = loadProjectConfig(root);
  const env = cfg.environments[envName || cfg.defaultEnv];
  const specsDir = path.join(root, 'specs');
  const lines = [
    '"""Standalone Selenium regression script exported by autoSkill Node/TS."""',
    'import os',
    'from selenium import webdriver',
    'from selenium.webdriver.chrome.options import Options',
    '',
    `BASE_URL = os.environ.get("AUTOSKILL_UI_URL", "${env?.uiBaseUrl || ''}")`,
    '',
    'def create_driver():',
    '    opts = Options()',
    '    opts.add_argument("--window-size=1920,1080")',
    '    opts.add_argument("--no-sandbox")',
    '    return webdriver.Chrome(options=opts)',
    '',
  ];
  let count = 0;
  if (fs.existsSync(specsDir)) {
    for (const file of fs.readdirSync(specsDir).filter((f) => f.endsWith('.json')).sort()) {
      const data: SpecDocument = JSON.parse(fs.readFileSync(path.join(specsDir, file), 'utf8'));
      for (const c of data.cases || []) {
        count++;
        const cid = (c.id || `tc_${count}`).replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
        const rawUrl = c.url || '/';
        const expr = /^https?:\/\//.test(rawUrl) ? `"${rawUrl}"` : `f"{BASE_URL}/${rawUrl.replace(/^\/+/, '')}"`;
        lines.push(`def test_${cid}(driver):`, `    driver.get(${expr})`, '    assert driver.title is not None', '');
      }
    }
  }
  const out = path.resolve(outFile);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  return { ok: true, format: 'selenium', output: out, cases: count };
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function exportBundle(projectDir: string, outZip: string) {
  const root = path.resolve(projectDir);
  const zip = new JSZip();
  const filesManifest: Record<string, string> = {};

  const addFile = (rel: string) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || rel === '.env.local') return;
    const data = fs.readFileSync(abs);
    filesManifest[rel] = sha256(data);
    zip.file(rel, data);
  };

  addFile('autoskill.json');
  for (const dir of ['specs', 'cases/verified']) {
    const absDir = path.join(root, dir);
    if (fs.existsSync(absDir)) {
      for (const name of fs.readdirSync(absDir).sort()) {
        const rel = `${dir}/${name}`;
        if (fs.statSync(path.join(root, rel)).isFile()) addFile(rel);
      }
    }
  }
  zip.file('manifest.json', JSON.stringify({
    format: 'autoskill-ts-sync-v1',
    exportedAt: new Date().toISOString(),
    files: filesManifest,
  }, null, 2));

  const out = path.resolve(outZip);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const content = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  fs.writeFileSync(out, content);
  return { ok: true, bundle: out, fileCount: Object.keys(filesManifest).length };
}

export async function importBundle(projectDir: string, bundleZip: string, overwrite = false) {
  const root = path.resolve(projectDir);
  const zip = await JSZip.loadAsync(fs.readFileSync(path.resolve(bundleZip)));
  const manifestRaw = await zip.file('manifest.json')?.async('string');
  if (!manifestRaw) throw new Error('Invalid sync bundle: missing manifest.json');
  const manifest = JSON.parse(manifestRaw);

  const imported: string[] = [];
  const conflicts: string[] = [];
  for (const [rel, remoteHash] of Object.entries<string>(manifest.files || {})) {
    if (rel === '.env.local' || rel.includes('..')) continue;
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && !overwrite && sha256(fs.readFileSync(dest)) !== remoteHash) {
      conflicts.push(rel);
      continue;
    }
    const buf = await zip.file(rel)?.async('nodebuffer');
    if (buf) {
      fs.writeFileSync(dest, buf);
      imported.push(rel);
    }
  }
  return { ok: conflicts.length === 0, imported, conflicts };
}

export async function runLoadTest(
  projectDir: string,
  opts: { targetPath?: string; users?: number; durationS?: number; envName?: string } = {},
) {
  const root = path.resolve(projectDir);
  const cfg = loadProjectConfig(root);
  const env = cfg.environments[opts.envName || cfg.defaultEnv];
  const base = env?.apiBaseUrl || env?.uiBaseUrl || '';
  const target = opts.targetPath || '/';
  const url = /^https?:\/\//.test(target) ? target : `${base}/${target.replace(/^\/+/, '')}`;
  const users = Math.max(1, Math.min(128, opts.users ?? 10));
  const durationS = Math.max(1, opts.durationS ?? 5);
  const endAt = performance.now() + durationS * 1000;

  const latencies: number[] = [];
  let failures = 0;

  async function worker() {
    while (performance.now() < endAt) {
      const t0 = performance.now();
      try {
        const res = await fetch(url);
        if (!res.ok) failures++;
        await res.arrayBuffer();
      } catch {
        failures++;
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: users }, () => worker()));
  latencies.sort((a, b) => a - b);
  const total = latencies.length;
  const p50Ms = total ? Number(latencies[Math.floor(0.5 * (total - 1))].toFixed(2)) : 0;
  const p95Ms = total ? Number(latencies[Math.floor(0.95 * (total - 1))].toFixed(2)) : 0;
  const rps = Number((total / durationS).toFixed(2));
  const summary = {
    loadId: `load-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    engine: 'node-fetch-pool',
    url,
    users,
    durationS,
    requests: total,
    failures,
    rps,
    p50Ms,
    p95Ms,
  };
  const store = new StateStore(path.join(root, '.autoskill', 'state.db'));
  store.recordLoadRun(cfg.project, env?.name || 'default', summary);
  store.close();
  return { ok: true, ...summary };
}
