import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { parseBrowserRawRequest } from '../../skills/autoskill/app/autoskill/server/app-browser-actions.mts';
import { beginWorkflowReceipt, finalizeWorkflowReceipt } from '../../skills/autoskill/app/autoskill/server/app-workflow.mts';
import { createApp } from '../../skills/autoskill/app/autoskill/server/app.mts';
import { handleDesignAppend } from '../../skills/autoskill/app/autoskill/server/coverage-routes-design.mts';
import { HeaderBag, JSONResponse, Request, Response, StreamingResponse } from '../../skills/autoskill/app/autoskill/server/http.mts';
import { ProjectionCache } from '../../skills/autoskill/app/autoskill/server/metrics-cache.mts';
import { StateEvents } from '../../skills/autoskill/app/autoskill/server/state-events.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

interface RawHttpReply {
  status: number;
  text: string;
  json: unknown;
}

function rawRequest(
  port: number,
  path: string,
  { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawHttpReply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.once('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function withEnv(
  patch: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  }
}

async function withCenterServer(
  root: string,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const app = createApp(0, { role: 'center' });
  const server = createServer((req, res) => {
    paths.withWorkspace(root, () => app.handle(req, res));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

interface FakeRes extends EventEmitter {
  destroyed: boolean;
  writableEnded: boolean;
  writeHead: () => void;
  flushHeaders: () => void;
  write: (chunk: string | Buffer) => boolean;
  end: () => void;
}

function makeFakeStreamingRes(onWrite: (chunk: string | Buffer) => boolean): FakeRes {
  const emitter = new EventEmitter() as FakeRes;
  emitter.destroyed = false;
  emitter.writableEnded = false;
  emitter.writeHead = () => {};
  emitter.flushHeaders = () => {};
  emitter.write = onWrite;
  emitter.end = () => {
    emitter.writableEnded = true;
  };
  return emitter;
}

function makeMockRequest(headers: Record<string, string> = {}) {
  return {
    headers: new HeaderBag(headers),
    isDisconnected: () => false,
    method: 'GET',
    url: { scheme: 'http', path: '/api/events' },
  } as unknown as Request;
}

function readUi(relPath: string): string {
  return readFileSync(join(process.cwd(), 'skills/autoskill/app/ui/js', relPath), 'utf8');
}

function extractFunctionSource(source: string, fnName: string): string {
  const marker = `function ${fnName}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing function ${fnName}`);
  const braceStart = source.indexOf('{', start);
  assert.notEqual(braceStart, -1);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${fnName}`);
}

void describe('swarm round 3 server & UI regressions', () => {
  void it('#1 & #2: center role blocks spoofed Host with X-Forwarded-Proto and blocks non-local PATCH/DELETE session', async () => {
    await withTempWorkspace(async (root) => {
      projects.createProject('CenterProj', 'https://center.example.test', '核心', 'center-p1', root);
      await withEnv(
        { AUTOSKILL_ALLOWED_HOSTS: undefined, AUTOSKILL_PUBLIC_ORIGIN: undefined, AUTOSKILL_HOST: undefined, AUTOSKILL_TRUST_PROXY: '1' },
        async () => {
          await withCenterServer(root, async (port) => {
            const spoofed = await rawRequest(port, '/api/projects/center-p1', {
              method: 'PATCH',
              headers: {
                Host: 'evil.attacker.test',
                'X-Forwarded-Proto': 'https',
                Origin: 'https://evil.attacker.test',
              },
              body: { name: 'Hacked' },
            });
            assert.equal(spoofed.status, 403, spoofed.text);
          });
        },
      );

      await withEnv(
        { AUTOSKILL_ALLOWED_HOSTS: 'public.example.test', AUTOSKILL_PUBLIC_ORIGIN: undefined, AUTOSKILL_TRUST_PROXY: undefined },
        async () => {
          await withCenterServer(root, async (port) => {
            const nonLocalPatch = await rawRequest(port, '/api/projects/center-p1', {
              method: 'PATCH',
              headers: { Host: 'public.example.test', Origin: 'http://public.example.test' },
              body: { name: 'RemoteEdit' },
            });
            assert.equal(nonLocalPatch.status, 403, nonLocalPatch.text);

            const nonLocalDeleteSess = await rawRequest(port, '/api/projects/center-p1/session', {
              method: 'DELETE',
              headers: { Host: 'public.example.test', Origin: 'http://public.example.test' },
            });
            assert.equal(nonLocalDeleteSess.status, 403, nonLocalDeleteSess.text);

            const localPatch = await rawRequest(port, '/api/projects/center-p1', {
              method: 'PATCH',
              headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` },
              body: { name: 'LocalEdit' },
            });
            assert.equal(localPatch.status, 200, localPatch.text);
          });
        },
      );
    });
  });

  void it('#3: StreamingResponse.send exits and cleans listeners on close/error during backpressure', async () => {
    for (const terminalEvent of ['close', 'error'] as const) {
      let returned = false;
      let yields = 0;
      const stream = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          yields += 1;
          return { done: false as const, value: `data: chunk-${yields}\n\n` };
        },
        async return() {
          returned = true;
          return { done: true as const, value: undefined };
        },
      };
      const fakeRes = makeFakeStreamingRes(() => false);
      const sse = new StreamingResponse(stream);
      const sendPromise = sse.send(makeMockRequest(), fakeRes as unknown as ServerResponse);
      await delay(10);
      assert.equal(fakeRes.listenerCount('drain'), 1);
      assert.equal(fakeRes.listenerCount('close'), 1);
      assert.equal(fakeRes.listenerCount('error'), 1);
      if (terminalEvent === 'close') fakeRes.destroyed = true;
      fakeRes.emit(terminalEvent, new Error('disconnect'));
      await sendPromise;
      assert.equal(returned, true, `${terminalEvent}: iterator.return() must run`);
      assert.equal(yields, 1, `${terminalEvent}: must stop iterating after disconnect`);
      assert.equal(fakeRes.listenerCount('drain'), 0);
      assert.equal(fakeRes.listenerCount('close'), 0);
      assert.equal(fakeRes.listenerCount('error'), 0);
    }
  });

  void it('#4: ProjectionCache initializes evicted/new versions to current generation to avoid stale hits', () => {
    return withTempWorkspace((root) => {
      const target = join(root, 'target.txt');
      writeFileSync(target, 'v1', 'utf8');
      const cache = new ProjectionCache(root);
      try {
        assert.equal(cache.usable, true);
        const normTarget = cache.key(target);
        assert.ok(normTarget);
        assert.equal(cache.versions.get(normTarget), 0);
        // Simulate a dependency entry created at generation 0.
        cache.entries.set('k', ['stale-value', new Map([[normTarget, 0]])]);
        // File changes -> generation increments to 1, target version -> 1.
        cache._onFsEvent('change', 'target.txt');
        assert.equal(cache.generation, 1);
        assert.equal(cache.versions.get(normTarget), 1);
        // Evict target beyond MAX_VERSIONS (512).
        for (let i = 0; i < 520; i += 1) {
          cache.key(join(root, `other-${i}.txt`));
        }
        assert.equal(cache.versions.has(normTarget), false);
        // Re-observing must initialize to cache.generation (1), never 0.
        cache.key(target);
        assert.equal(cache.versions.get(normTarget), 1);
        let built = 0;
        const fresh = cache.read('k', () => {
          built += 1;
          return 'fresh-value';
        });
        assert.equal(fresh, 'fresh-value');
        assert.equal(built, 1);
      } finally {
        cache.close();
      }
    });
  });

  void it('#5: POST /api/reports/build rejects path-traversal delivery_dir before creating files', async () => {
    await withTempWorkspace(async (root) => {
      projects.createProject('ReportProj', 'https://report.example.test', '核心', 'report-p1', root);
      const outsideDir = join(root, '..', `autoskill-outside-escape-${Date.now()}`);
      assert.equal(existsSync(outsideDir), false);
      const srv = await startTestServer(root);
      try {
        const res = await srv.request('/api/reports/build', {
          method: 'POST',
          headers: { 'x-autoskill-bridge': '1' },
          body: { project_id: 'report-p1', verify: false, delivery_dir: outsideDir },
        });
        assert.equal(res.status, 400, res.text);
        assert.match(res.text, /delivery_dir/);
        assert.equal(existsSync(outsideDir), false);
      } finally {
        await srv.close();
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });

  void it('#6-#10: UI modules handle run deleted IDs, sync/scan shape, flat inventory, nested gaps, and candidate run href', () => {
    // #6: runs.js treats deleted items as string IDs directly.
    const runsSrc = readUi('pages/runs.js');
    const applyFnSrc = extractFunctionSource(runsSrc, 'applyRunDeletionReceipt');
    const applyFn = new Function(
      'selected', 'pendingDeletions', 'toast', 'deletionErrors',
      `${applyFnSrc}; return applyRunDeletionReceipt;`,
    ) as (
      selected: Set<string>,
      pendingDeletions: Map<string, unknown>,
      toast: (msg: string, opts?: unknown) => void,
      deletionErrors: unknown[],
    ) => (result: { deleted: string[]; errors: unknown[] }) => string[];
    const pendingDeletions = new Map<string, unknown>([['r1', {}], ['r2', {}]]);
    const toasted: string[] = [];
    const applied = applyFn(new Set(['r1']), pendingDeletions, (m) => toasted.push(m), [])({
      deleted: ['r1'],
      errors: [],
    });
    assert.deepEqual(applied, ['r1']);
    assert.equal(pendingDeletions.has('r1'), false);
    assert.equal(pendingDeletions.has('r2'), true);
    assert.match(runsSrc, /returnToHistory\(deleted\);/);
    assert.doesNotMatch(runsSrc, /item\.run_id.*deleted|deleted\.map\(\(item\)\s*=>\s*item\.run_id\)/);

    // #7: data.js checks directory !== null and reads imported.length/errors/deferred.
    const dataSrc = readUi('pages/data.js');
    assert.match(dataSrc, /receipt\.directory !== null/);
    assert.match(dataSrc, /Array\.isArray\(receipt\.imported\) \? receipt\.imported\.length : 0/);
    assert.doesNotMatch(dataSrc, /receipt\.status === 'ok'/);

    // #8: inventory.js groups flat top-level features/controls onto pages by page_id with unlinked fallback.
    const invSrc = readUi('pages/inventory.js');
    const attachPageItemsSrc = extractFunctionSource(invSrc, 'attachPageItems');
    const normalizePagesSrc = extractFunctionSource(invSrc, 'normalizePages');
    const normalizePages = new Function(`${attachPageItemsSrc}\n${normalizePagesSrc}; return normalizePages;`)() as (inv: unknown) => Array<{
      id: string;
      page_id?: string;
      features: Array<{ feature_id?: string }>;
      controls: Array<{ control_id?: string }>;
    }>;
    const grouped = normalizePages({
      pages: [
        { page_id: 'p1', name: 'Orders', url: '/orders' },
        { page_id: 'p2', name: 'Users', url: '/users', features: [{ feature_id: 'f2', page_id: 'p2' }] },
      ],
      features: [
        { feature_id: 'f1', page_id: 'p1' },
        { feature_id: 'f2', page_id: 'p2' },
        { feature_id: 'f-orphan', page_id: '' },
      ],
      controls: [
        { control_id: 'c1', page_id: 'p1' },
        { control_id: 'c-orphan', page_id: 'missing-page' },
      ],
    });
    assert.equal(grouped.length, 3);
    assert.deepEqual(grouped[0]?.features.map((f) => f.feature_id), ['f1']);
    assert.deepEqual(grouped[0]?.controls.map((c) => c.control_id), ['c1']);
    assert.deepEqual(grouped[1]?.features.map((f) => f.feature_id), ['f2']);
    assert.equal(grouped[2]?.id, 'unlinked');
    assert.deepEqual(grouped[2]?.features.map((f) => f.feature_id), ['f-orphan']);
    assert.deepEqual(grouped[2]?.controls.map((c) => c.control_id), ['c-orphan']);

    // #9: knowledge-panel.js reads gaps.gaps.items.
    const kpSrc = readUi('pages/knowledge-panel.js');
    const summarizeHintsSrc = extractFunctionSource(kpSrc, 'summarizeHints');
    const summarizeHints = new Function(`${summarizeHintsSrc}; return summarizeHints;`)() as (
      inventory: unknown,
      gaps: unknown,
    ) => { pageCount: number; featureCount: number; gapCount: number; topGaps: Array<{ id: string }> };
    const hints = summarizeHints(
      { pages: [{ page_id: 'p1' }], features: [{ feature_id: 'f1' }, { feature_id: 'f2' }] },
      { gaps: { items: [{ id: 'g1' }, { id: 'g2' }, { id: 'g3' }, { id: 'g4' }] } },
    );
    assert.equal(hints.pageCount, 1);
    assert.equal(hints.featureCount, 2);
    assert.equal(hints.gapCount, 4);
    assert.deepEqual(hints.topGaps.map((g) => g.id), ['g1', 'g2', 'g3']);

    // #10: cases.js links candidate last run to runs/<encoded-id>.
    const casesSrc = readUi('pages/cases.js');
    assert.match(casesSrc, /href\('runs\/' \+ encodeURIComponent\(item\.last_run_id\)\)/);
  });

  void it('#11: RAW_ALLOWED_COMMANDS permits inspect_{dialog,tab,menu}* with selector validation', () => {
    const req = makeMockRequest({ 'x-autoskill-host': 'dsh' });
    for (const cmd of ['inspect_dialog', 'inspect_dialogs', 'inspect_tab', 'inspect_tabs', 'inspect_menu', 'inspect_menus']) {
      const parsedNoArg = parseBrowserRawRequest({ args: [cmd] }, req);
      assert.deepEqual(parsedNoArg[0], [cmd]);
      const parsedSel = parseBrowserRawRequest({ args: [cmd, '#open-btn'] }, req);
      assert.deepEqual(parsedSel[0], [cmd, '#open-btn']);
      assert.throws(() => parseBrowserRawRequest({ args: [cmd, '   '] }, req), /不能为空/);
      assert.throws(() => parseBrowserRawRequest({ args: [cmd, '#a', '#b'] }, req), /最多接受一个/);
    }
  });

  void it('#12: handleDesignAppend patches only the exact session_id without cross-session LIKE mutation', async () => {
    await withTempWorkspace((root) => {
      projects.createProject('ScopeProj', 'https://scope.example.test', '核心', 'scope-p1', root);
      database.init(root);
      testingMod.appendDesignPlan(
        'scope-p1',
        { out_of_scope: [{ target: '/legacy-s1', reason: 'user_excluded', user_approved: false }] },
        { taskId: 's1', session: 's1', root },
      );
      testingMod.appendDesignPlan(
        'scope-p1',
        { out_of_scope: [{ target: '/keep-s10', reason: 'user_excluded', user_approved: false }] },
        { taskId: 's10', session: 's10', root },
      );

      handleDesignAppend(
        'scope-p1',
        {
          out_of_scope: [
            { target: '/legacy-s1', reason: 'Updated explicit exclusion for s1', user_approved: true },
          ],
        },
        's1',
      );

      const s1Row = database.one(
        'SELECT state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ?',
        ['scope-p1', 's1'] as never[],
        root,
      ) as { state_json: string };
      const s10Row = database.one(
        'SELECT state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ?',
        ['scope-p1', 's10'] as never[],
        root,
      ) as { state_json: string };
      const s1State = JSON.parse(s1Row.state_json) as { design: { out_of_scope: Array<{ target: string; user_approved: boolean }> } };
      const s10State = JSON.parse(s10Row.state_json) as { design: { out_of_scope: Array<{ target: string; user_approved: boolean }> } };
      assert.equal(s1State.design.out_of_scope[0]?.user_approved, true);
      assert.equal(s10State.design.out_of_scope[0]?.target, '/keep-s10');
      assert.equal(s10State.design.out_of_scope[0]?.user_approved, false);
    });
  });

  void it('#13: finalizeWorkflowReceipt clears pending on non-JSON 2xx, empty 2xx, and 3xx while completing JSON 2xx', async () => {
    await withTempWorkspace(async () => {
      const makeReq = (key: string) => ({
        body: async () => Buffer.from(JSON.stringify({ idempotency_key: key, project_id: 'p1' }), 'utf8'),
      });

      const nonFinalCases: Array<[string, Response]> = [
        ['non-json-200', new Response('plain text', { status_code: 200, media_type: 'text/plain' })],
        ['empty-204', new Response('', { status_code: 204 })],
        ['redirect-302', new Response('', { status_code: 302, headers: { Location: '/next' } })],
      ];
      for (const [key, res] of nonFinalCases) {
        const started = await beginWorkflowReceipt(makeReq(key), '/api/cases/submit', 'case.submit', 'host-1', '');
        assert.ok(started.track, `${key} should create track`);
        finalizeWorkflowReceipt(started.track, res);
        const retry = await beginWorkflowReceipt(makeReq(key), '/api/cases/submit', 'case.submit', 'host-1', '');
        assert.equal(retry.earlyResponse, null, `${key} must not stay stuck in 409 pending`);
        assert.ok(retry.track);
        finalizeWorkflowReceipt(retry.track, new JSONResponse({ ok: true }, { status_code: 200 }));
        const replay = await beginWorkflowReceipt(makeReq(key), '/api/cases/submit', 'case.submit', 'host-1', '');
        assert.equal(replay.earlyResponse?.status_code, 200);
      }
    });
  });

  void it('#14: StateEvents delivers initial revision to a client joining right after the last client left', async () => {
    await withTempWorkspace(async (root) => {
      mkdirSync(root, { recursive: true });
      const events = new StateEvents();
      try {
        const first = events.messages(makeMockRequest());
        const ev1 = await first.next();
        assert.equal(ev1.done, false);
        assert.match(String(ev1.value), /event: revision/);
        await first.return();
        assert.equal(events._clients.size, 0);
        assert.equal(events._revision, null);

        // Join immediately while the previous _watcherLoop is still sleeping in delay(250).
        const second = events.messages(makeMockRequest());
        const ev2 = await Promise.race([
          second.next(),
          delay(1500).then(() => ({ done: true, value: 'TIMEOUT' })),
        ]);
        assert.equal(ev2.done, false, `expected initial revision event, got ${String(ev2.value)}`);
        assert.match(String(ev2.value), /event: revision/);
        await second.return();
      } finally {
        await events.close();
      }
    });
  });

  void it('#15: jobs.mts guards _dispatchers map set/delete when child.pid is undefined', () => {
    const jobsSrc = readFileSync(join(process.cwd(), 'skills/autoskill/app/autoskill/server/jobs.mts'), 'utf8');
    assert.match(jobsSrc, /if \(child\.pid !== undefined\) _dispatchers\.set\(child\.pid, entry\);/);
    assert.match(jobsSrc, /if \(child\.pid !== undefined\) _dispatchers\.delete\(child\.pid\);/);
  });
});
