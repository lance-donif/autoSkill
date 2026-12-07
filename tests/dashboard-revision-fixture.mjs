// Observe a real external mutation and the dashboard's ensuing revision and shell reads.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function staticPreviewBody(filePath, fileName) {
  const body = readFileSync(filePath);
  if (fileName === 'index.html') {
    return Buffer.from(body.toString('utf8').replace('<html ', '<html data-autoskill-preview="true" '), 'utf8');
  }
  return body;
}

export async function captureEventRevisions(page) {
  await page.addInitScript(() => {
    window.dashboardRevisions = [];
    window.dashboardRefreshSequence = -1;
    const nativeFetch = window.fetch;
    window.fetch = async function (...args) {
      const sequence = window.dashboardRevisions.at(-1)?.sequence ?? -1;
      const response = await nativeFetch.apply(this, args);
      if (response.ok && new URL(response.url).pathname === '/api/projects') {
        window.dashboardRefreshSequence = Math.max(window.dashboardRefreshSequence, sequence);
      }
      return response;
    };
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args);
        this.addEventListener('revision', (event) => {
          window.dashboardRevisions.push(JSON.parse(event.data));
          if (window.dashboardRevisions.length > 32) window.dashboardRevisions.shift();
        });
      }
    };
  });
}

export async function changeProjectAndWaitForUi(origin, page, projectId) {
  const beforeResp = await fetch(`${origin}/api/state-revision`);
  const before = Number(beforeResp.headers.get('X-AutoSkill-State-Sequence'));
  const category = `External revision ${randomUUID().replaceAll('-', '')}`;
  const patchResp = await fetch(`${origin}/api/projects/${projectId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category }),
  });
  assert.equal(patchResp.status, 200);
  const afterResp = await fetch(`${origin}/api/state-revision`);
  const after = Number(afterResp.headers.get('X-AutoSkill-State-Sequence'));
  assert.ok(after > before);
  await page.waitForFunction((seq) => window.dashboardRefreshSequence >= seq, after);
  await page.locator('#view:not([aria-busy="true"])').waitFor({ state: 'visible' });
  return category;
}
