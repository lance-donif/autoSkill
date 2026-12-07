// Shared Chromium discovery, dashboard server, and case-menu helpers for E2E tests.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function findChromium() {
  const candidates = [
    process.env.AUTOSKILL_CHROMIUM,
    browserConfig.chrome(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

export async function startDashboardServer(t, { role = 'dev' } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-e2e-'));
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  const prevBridge = process.env.AUTOSKILL_BRIDGE;
  const prevHeaded = process.env.AUTOSKILL_HEADED;
  const prevCaseSkill = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_WORKSPACE = workspace;
  process.env.AUTOSKILL_BRIDGE = 'off';
  process.env.AUTOSKILL_HEADED = '0';
  delete process.env.AUTOSKILL_CASE_SKILL;

  let app;
  const server = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  app = createApp(port, { startWorker: false, role });
  const teardown = await paths.withWorkspace(workspace, () => app.lifespan());

  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardown());
    if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWs;
    if (prevBridge === undefined) delete process.env.AUTOSKILL_BRIDGE;
    else process.env.AUTOSKILL_BRIDGE = prevBridge;
    if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
    else process.env.AUTOSKILL_HEADED = prevHeaded;
    if (prevCaseSkill === undefined) delete process.env.AUTOSKILL_CASE_SKILL;
    else process.env.AUTOSKILL_CASE_SKILL = prevCaseSkill;
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  return { app, server, port, workspace, origin: `http://127.0.0.1:${port}` };
}

export async function pickCaseAction(page, caseId, actionLabel) {
  const trigger = page.getByRole('button', { name: `更多操作 ${caseId}`, exact: true });
  await trigger.click();
  await page.getByRole('menuitem', { name: actionLabel, exact: true }).click();
}
