// Regression tests for the three defects confirmed by the SpannerCG + TS AST audit:
// 1. plugin/host-service.mts replayPage: `all: true` ignored cursor offset (infinite loop) instead of following paging.mts contract.
// 2. ui/js/core.js prefetchApi/api: abandoned prefetch entries survived mutations and were served stale without TTL.
// 3. sync-conflicts.mts mergeProjectSync: `strategy: 'overwrite'` computed nextConfig but only `overwrite` boolean persisted it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { HostService } from '../../plugin/host-service.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { mergeProjectSync } from '../../skills/autoskill/app/autoskill/sync-conflicts.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const require = createRequire(import.meta.url);

interface CoreModule {
  prefetchApi: (path: string) => void;
  api: (
    path: string,
    options?: { method?: string; body?: unknown; knownRevision?: string; signal?: AbortSignal },
  ) => Promise<unknown>;
}

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}

void describe('codeview audit regressions', () => {
  void it('HostService.readRun all:true returns full results without cursor loop and rejects all+cursor', async () => {
    const results = Array.from({ length: 150 }, (_, i) => ({
      id: `res-${i}`,
      case_id: `TC-${i}`,
      state: 'Pass',
    }));
    const svc = Object.create(HostService.prototype) as HostService;
    svc.request = async () => ({ id: 'run-1', results });
    const identity = { run_id: 'run-1', host: 'unit-test', host_session_id: 'sess-1' };

    // PASS->PASS guard: normal cursor pagination still pages deterministically.
    const n1 = (await svc.readRun(identity, { limit: 100 }, undefined)) as {
      results: Array<{ id: string }>;
      page: { has_more: boolean; next_cursor: string | null };
    };
    assert.equal(n1.results.length, 100);
    assert.equal(n1.results.at(0)?.id, 'res-0');
    assert.equal(n1.results.at(-1)?.id, 'res-99');
    assert.equal(n1.page.has_more, true);
    assert.ok(n1.page.next_cursor);

    const n2 = (await svc.readRun(
      identity,
      { limit: 100, cursor: n1.page.next_cursor },
      undefined,
    )) as { results: Array<{ id: string }>; page: { has_more: boolean; next_cursor: string | null } };
    assert.equal(n2.results.length, 50);
    assert.equal(n2.results.at(0)?.id, 'res-100');
    assert.equal(n2.results.at(-1)?.id, 'res-149');
    assert.equal(n2.page.has_more, false);
    assert.equal(n2.page.next_cursor, null);

    // all:true without cursor returns everything in one shot (no truncated loop cursor).
    const allPage = (await svc.readRun(identity, { all: true }, undefined)) as {
      results: Array<{ id: string }>;
      page: { returned: number; has_more: boolean; next_cursor: string | null };
    };
    assert.equal(allPage.results.length, 150);
    assert.equal(allPage.page.returned, 150);
    assert.equal(allPage.page.has_more, false);
    assert.equal(allPage.page.next_cursor, null);

    // Mixing all:true with a pagination cursor must fail loudly (paging.mts contract).
    await assert.rejects(
      svc.readRun(identity, { all: true, cursor: n1.page.next_cursor }, undefined),
      (err: unknown) => (err as { code?: string }).code === 'validation_error',
    );
  });

  void it('ui core.js prefetchApi never serves unconsumed prefetches across mutations or past TTL', async (t: TestContext) => {
    const names = ['window', 'location', 'history', 'document', 'fetch'] as const;
    const saved = new Map(names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));

    const serverCases = [{ id: 'TC-001' }];
    let runsVersion = 1;
    const fetchLog: string[] = [];
    const fakeFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      const method = init?.method || 'GET';
      fetchLog.push(`${method} ${u}`);
      if (method === 'GET' && u.startsWith('/api/cases')) {
        return new Response(JSON.stringify(serverCases.map((c) => ({ ...c }))), { status: 200 });
      }
      if (method === 'POST' && u === '/api/cases') {
        const body = JSON.parse(String(init?.body)) as { id: string };
        serverCases.push({ id: body.id });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (method === 'GET' && u.startsWith('/api/runs?')) {
        return new Response(JSON.stringify({ runsVersion }), { status: 200 });
      }
      return new Response('null', { status: 200 });
    };

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener() {}, removeEventListener() {}, location: { hash: '', pathname: '/' } },
    });
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { hash: '', pathname: '/' },
    });
    Object.defineProperty(globalThis, 'history', {
      configurable: true,
      value: { replaceState() {}, pushState() {} },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener() {}, removeEventListener() {}, documentElement: {} },
    });
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fakeFetch });
    t.after(() => {
      for (const [name, desc] of saved) restoreGlobal(name, desc);
    });

    const core = require('../../skills/autoskill/app/ui/js/core.js') as CoreModule;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    // PASS->PASS guard: a fresh unconsumed prefetch is still reused (no double GET).
    core.prefetchApi('/runs?limit=50');
    await sleep(10);
    const prefetchedRun = (await core.api('/runs?limit=50')) as { runsVersion: number };
    assert.equal(prefetchedRun.runsVersion, 1);
    assert.equal(fetchLog.filter((l) => l === 'GET /api/runs?limit=50').length, 1);

    // Abandoned prefetch (never consumed by api) followed by POST mutation must not poison next visit.
    core.prefetchApi('/cases');
    await sleep(10);
    await core.api('/cases', { method: 'POST', body: { id: 'TC-002' } });
    core.prefetchApi('/cases');
    const shown = (await core.api('/cases')) as Array<{ id: string }>;
    assert.deepEqual(shown.map((c) => c.id), ['TC-001', 'TC-002']);
    assert.equal(fetchLog.filter((l) => l === 'GET /api/cases').length, 2);

    // Unconsumed prefetch older than TTL must not be served on a later visit.
    runsVersion = 2;
    core.prefetchApi('/runs?limit=50');
    await sleep(10);
    await t.mock.timers.enable({ apis: ['Date'], now: 10_000_000 });
    try {
      t.mock.timers.tick(60_000);
      const afterTtl = (await core.api('/runs?limit=50')) as { runsVersion: number };
      assert.equal(afterTtl.runsVersion, 2);
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(fetchLog.filter((l) => l === 'GET /api/runs?limit=50').length, 2);
  });

  void it('mergeProjectSync persists config when strategy is overwrite even if overwrite flag is false', async () => {
    await withTempWorkspace(async (root) => {
      const created = projects.createProject('同步测试项目', 'https://old.example.com', 'demo', null, root);
      const pid = String(created.id);
      projects.setConfig(pid, { base_url: 'https://old.example.com', timeout_seconds: 20 }, root);

      mergeProjectSync(
        pid,
        { config: { base_url: 'https://new.example.com', timeout_seconds: 99 }, cases: [] },
        { strategy: 'overwrite', overwrite: false, root },
      );
      const afterStrategy = projects.config(pid, root);
      assert.equal(afterStrategy.base_url, 'https://new.example.com');
      assert.equal(afterStrategy.timeout_seconds, 99);

      // PASS->PASS guard: boolean overwrite:true continues to persist config as before.
      mergeProjectSync(
        pid,
        { config: { base_url: 'https://third.example.com', timeout_seconds: 30 }, cases: [] },
        { overwrite: true, root },
      );
      assert.equal(projects.config(pid, root).base_url, 'https://third.example.com');
    });
  });
});
