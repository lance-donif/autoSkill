// The Pages demo runs the dashboard against a document-local sample workspace.
import { setRunScreenshotResolver } from '../skills/autoskill/app/ui/js/core.js';

const networkFetch = window.fetch.bind(window);
const apiPath = (url) => url.origin === location.origin && url.pathname.startsWith('/api/');
const DATE_FIELD = /^(created_at|started_at|updated_at|finished_at|last_run_at|last_finished|next_due|planned_at|generated_at|archived_at|saved_at)$/;
const EMPTY_COUNTS = Object.freeze({ pass: 0, fail: 0, blocked: 0, not_run: 0, flaky: 0, unverified: 0 });
let fixtures;
let bootShift = { delta: 0, observed: new Set() };
let bootReady;
let bootSettled = false;
let sessionDb;
let localRevision = 1;
let storeMod = null;
let storeSyncPromise = null;
let lastStoreData = null;
let casesMod = null;
let casesModPromise = null;
let runsMod = null;
let runsModPromise = null;
let schedulesMod = null;
let schedulesModPromise = null;
let loadSeeded = false;
let schedulesSeeded = false;
let coldReady = null;
let requests = Promise.resolve();

function activeDb() {
  return storeMod ? storeMod.currentData() : sessionDb;
}

function activeRevision() {
  if (!storeMod) return String(localRevision);
  return String(Math.max(localRevision, Number(storeMod.getRevision()) || 1));
}

function commitDb(next) {
  sessionDb = next;
  localRevision += 1;
  if (storeMod) {
    storeMod.commitData(next);
    lastStoreData = next;
  }
}

function loadCasesModule() {
  if (casesMod) return Promise.resolve(casesMod);
  casesModPromise ||= import('./cases-api.js').then((mod) => {
    casesMod = mod;
    return mod;
  });
  return casesModPromise;
}

function loadRunsModule() {
  if (runsMod) return Promise.resolve(runsMod);
  runsModPromise ||= import('./runs-api.js').then((mod) => {
    runsMod = mod;
    return mod;
  });
  return runsModPromise;
}

function loadSchedulesModule() {
  if (schedulesMod) return Promise.resolve(schedulesMod);
  schedulesModPromise ||= import('./schedules-api.js').then((mod) => {
    schedulesMod = mod;
    return mod;
  });
  return schedulesModPromise;
}

function ensureStoreSynced() {
  if (storeMod) return Promise.resolve(storeMod);
  storeSyncPromise ||= Promise.all([
    import('./store.js'),
    loadCasesModule(),
    loadRunsModule(),
    loadSchedulesModule(),
  ]).then(([sMod, cMod, rMod, schMod]) => {
    const db = sessionDb;
    cMod.initCases(db, fixtures);
    if (!loadSeeded) {
      rMod.seedLoadRuns(db, fixtures);
      loadSeeded = true;
    }
    if (!schedulesSeeded) {
      schMod.initSchedules(db, fixtures);
      schedulesSeeded = true;
    }
    sMod.commitData(db);
    lastStoreData = db;
    storeMod = sMod;
    return sMod;
  }).catch((error) => {
    storeSyncPromise = null;
    throw error;
  });
  return storeSyncPromise;
}

function sampleSettings({ path, method, headers, body, db }) {
  const settings = db.settings;
  if (path === '/state-revision' && method === 'GET') {
    const rev = activeRevision();
    if (headers?.get?.('If-None-Match') === '"' + rev + '"') return new Response(null, { status: 304 });
    return { revision: rev };
  }
  if (path === '/status' && method === 'GET') return { ...fixtures[path], browser: settings.browser };
  if (path !== '/settings') return undefined;
  if (method === 'GET') return settings;
  if (method !== 'PUT') return undefined;
  if (body.expected_data_id && body.expected_data_id !== settings.data_id) throw new Error('示例数据已经变更，请刷新设置');
  if (body.dashboard) Object.assign(settings.dashboard, body.dashboard);
  if (['system', 'bundled'].includes(body.browser)) {
    settings.browser.mode = body.browser;
    settings.browser.using = settings.browser[body.browser];
  }
  return settings;
}

function sampleSync({ path, method, fixtures }) {
  if (path === '/sync' && method === 'GET') {
    void ensureStoreSynced();
    return fixtures['/sync'];
  }
  if (path === '/sync/scan' && method === 'POST') {
    const sample = fixtures['/sync'];
    return { status: 'ok', ...sample.last_scan, at: new Date().toISOString(), files: sample.files.length };
  }
}

function isColdRoute(path, method) {
  const [, resource, , section, id, sub] = path.split('/').map(decodeURIComponent);
  if (resource === 'case-plans' || resource === 'task-reports' || resource === 'project-materials' || resource === 'shares') {
    return true;
  }
  if (resource === 'diagnostics' && method === 'POST') return true;
  if (resource === 'projects' && method === 'GET') {
    return section === 'report' || section === 'postman' || section === 'knowledge-search'
      || (section === 'folders' && id === 'export') || (section === 'cases' && sub === 'script');
  }
  return false;
}

function isCasesRoute(path, method) {
  const [, resource, , section, id, sub] = path.split('/').map(decodeURIComponent);
  if (resource === 'cases' || resource === 'case-definitions' || resource === 'secrets' || resource === 'platform-accounts') {
    return true;
  }
  if (resource !== 'projects') return false;
  if (method === 'GET' && (section === 'report' || section === 'postman' || section === 'knowledge-search'
      || (section === 'folders' && id === 'export') || (section === 'cases' && sub === 'script'))) {
    return false;
  }
  return true;
}

function isRunsRoute(path) {
  const [, resource] = path.split('/');
  return resource === 'dashboard' || resource === 'summary' || resource === 'runs' || resource === 'results' || resource === 'load-tests';
}

function ensureColdResources() {
  if (!coldReady) {
    coldReady = Promise.all([
      import('./files-api.js'),
      loadCasesModule(),
      networkFetch(new URL('./fixtures.json', import.meta.url).href).then(async (response) => {
        if (!response.ok) throw new Error('完整示例数据加载失败，请刷新重试');
        const full = await response.json();
        const additions = {};
        for (const [key, value] of Object.entries(full)) {
          if (!Object.hasOwn(fixtures, key)) additions[key] = value;
        }
        shiftDates(additions, bootShift);
        Object.assign(fixtures, additions);
      }),
    ]).then(([mod]) => mod.filesApi).catch((error) => {
      coldReady = null;
      throw error;
    });
  }
  return coldReady;
}

async function advanceBackgroundState(before, now) {
  if (storeMod && before !== lastStoreData) {
    lastStoreData = before;
    localRevision += 1;
    loadSeeded = true;
    schedulesSeeded = true;
    await Promise.all([loadRunsModule(), loadSchedulesModule()]);
  }
  let changed = false;
  if (runsMod && runsMod.advanceRuns(before, now)) changed = true;
  if (schedulesSeeded && schedulesMod && schedulesMod.advanceTasks(before, now, fixtures)) changed = true;
  if (changed) commitDb(before);
}

function ensureBootReady() {
  bootReady ||= loadBootFixtures();
  return bootReady;
}

async function dispatch(url, method, body, headers) {
  await ensureBootReady();
  const path = url.pathname.slice('/api'.length);
  const before = activeDb();
  await advanceBackgroundState(before, Date.now());

  if (method === 'GET' && path === '/runs' && url.searchParams.get('status') === 'active' && url.searchParams.get('limit') === '1'
      && !runsMod && !before.runs.some((r) => r.status === 'Queued' || r.status === 'Running')) {
    return Response.json({
      items: [], total: 0, limit: 1, offset: 0,
      state_counts: { ...EMPTY_COUNTS }, workspace_identity: before.settings.data_id,
    });
  }
  const runDetailMatch = method === 'GET' && !runsMod ? path.match(/^\/runs\/([^/]+)$/) : null;
  if (runDetailMatch) {
    const runId = decodeURIComponent(runDetailMatch[1]);
    const seededRun = before.runs.find((r) => r.id === runId);
    if (seededRun && seededRun.family !== 'load' && !seededRun.load_templates && !seededRun.load_schedule && !seededRun.simulation_cases) {
      return Response.json(seededRun);
    }
  }

  if (path.startsWith('/tasks')) {
    const sch = await loadSchedulesModule();
    if (!schedulesSeeded) {
      sch.initSchedules(before, fixtures);
      schedulesSeeded = true;
    }
  } else if (path.startsWith('/load-tests')) {
    const rMod = await loadRunsModule();
    if (!loadSeeded) {
      rMod.seedLoadRuns(before, fixtures);
      loadSeeded = true;
    }
  }

  const write = method !== 'GET' && method !== 'HEAD';
  const db = write ? structuredClone(before) : before;
  const context = { path, method, params: url.searchParams, body, headers, db, fixtures };
  if (method === 'GET' && location.hash.split('?')[0] === '#' + path && path.startsWith('/load-tests/')) {
    const offset = new URLSearchParams(location.hash.split('?')[1]).get('detail_offset');
    if (offset && !context.params.has('detail_offset')) context.params.set('detail_offset', offset);
  }

  for (const fastHandler of [sampleSettings, sampleSync]) {
    const value = await fastHandler(context);
    if (value !== undefined) {
      const response = value instanceof Response ? value : Response.json(value);
      if (write && response.ok) commitDb(db);
      return response;
    }
  }

  if (isCasesRoute(path, method)) {
    const { casesApi } = await loadCasesModule();
    const value = await casesApi(context);
    if (value !== undefined) {
      const response = value instanceof Response ? value : Response.json(value);
      if (write && response.ok) commitDb(db);
      return response;
    }
  } else if (path.startsWith('/tasks')) {
    const { schedulesApi } = await loadSchedulesModule();
    const value = await schedulesApi(context);
    if (value !== undefined) {
      const response = value instanceof Response ? value : Response.json(value);
      if (write && response.ok) commitDb(db);
      return response;
    }
  } else if (isRunsRoute(path)) {
    const [{ runsApi }, schedules] = await Promise.all([
      loadRunsModule(),
      (path === '/dashboard' || path === '/summary') ? loadSchedulesModule() : Promise.resolve(null),
    ]);
    const runContext = schedules ? { ...context, schedulesApi: schedules.schedulesApi } : context;
    const value = await runsApi(runContext);
    if (value !== undefined) {
      const response = value instanceof Response ? value : Response.json(value);
      if (write && response.ok) commitDb(db);
      return response;
    }
  }

  if (!isColdRoute(path, method) && !write) {
    const hotValue = fixtures[path + url.search] ?? fixtures[path];
    if (hotValue !== undefined) return Response.json(hotValue);
  }

  const filesApi = await ensureColdResources();
  casesMod.initCases(db, fixtures);
  const coldValue = await filesApi(context);
  if (coldValue !== undefined) {
    const response = coldValue instanceof Response ? coldValue : Response.json(coldValue);
    if (write && response.ok) commitDb(db);
    return response;
  }
  if (!write) {
    const value = fixtures[path + url.search] ?? fixtures[path];
    if (value !== undefined) return Response.json(value);
  }
  return Response.json({ detail: '示例中找不到这项数据或操作' }, { status: 404 });
}

async function previewFetch(input, options) {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  if (!apiPath(url)) return networkFetch(input, options);
  const method = (options?.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();
  if (method === 'GET' && url.pathname === '/api/state-revision' && !bootSettled) {
    const reqHeaders = new Headers(options?.headers || (input instanceof Request ? input.headers : undefined));
    if (reqHeaders.get('If-None-Match') === '"1"') return new Response(null, { status: 304 });
    return Response.json({ revision: '1' });
  }
  if (method === 'GET' && !bootSettled) {
    const inlineResp = matchInlineSeedRequest(url);
    if (inlineResp) return inlineResp;
  }
  const request = new Request(input instanceof Request ? input : url, options);
  const isRead = request.method === 'GET' || request.method === 'HEAD';
  if (isRead) {
    return requests
      .then(() => dispatch(url, request.method, undefined, request.headers))
      .catch((error) => Response.json({ detail: error.message || '操作失败' }, { status: 400 }));
  }
  let body;
  const type = request.headers.get('Content-Type') || '';
  if (type.includes('application/json')) body = await request.json();
  else if (url.pathname.endsWith('/knowledge/raw')) body = await request.formData();
  else body = await request.blob();
  const operation = requests
    .then(() => dispatch(url, request.method, body, request.headers))
    .catch((error) => Response.json({ detail: error.message || '操作失败' }, { status: 400 }));
  requests = operation.then(() => undefined);
  return operation;
}

function downloadFiles() {
  document.addEventListener('click', async (event) => {
    const link = event.target.closest?.('a[href]');
    if (!link || event.defaultPrevented || !apiPath(new URL(link.href))) return;
    event.preventDefault();
    try {
      const response = await previewFetch(link.href);
      if (!response.ok) throw new Error((await response.json()).detail);
      const header = response.headers.get('Content-Disposition') || '';
      const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : header.match(/filename="([^"]+)"/i)?.[1];
      const blobUrl = URL.createObjectURL(await response.blob());
      const save = document.createElement('a');
      save.download = name || link.download || 'autoSkill';
      save.href = blobUrl;
      document.body.append(save); save.click(); save.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
    } catch (error) {
      const { toast } = await import('../skills/autoskill/app/ui/js/core.js');
      toast(error.message, { bad: true });
    }
  });
}

function localReceipts() {
  // Do not let the shared run-launcher's tab receipts survive a demo workspace reset.
  const entries = new Map();
  Object.defineProperty(window, 'sessionStorage', { configurable: true, value: {
    getItem: (key) => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key), clear: () => entries.clear(),
  } });
}

let cachedInlineSeed = undefined;
function readInlineSeed() {
  if (cachedInlineSeed === undefined) {
    const node = document.getElementById('autoskill-preview-run');
    if (!node) {
      cachedInlineSeed = null;
    } else {
      try {
        const parsed = JSON.parse(node.textContent);
        const delta = Number.isFinite(parsed.seed_ms) ? Date.now() - parsed.seed_ms - 60000 : 0;
        shiftDates({ run: parsed.run }, { delta, observed: new Set() });
        cachedInlineSeed = parsed;
      } catch {
        cachedInlineSeed = null;
      }
    }
  }
  return cachedInlineSeed;
}

function matchInlineSeedRequest(url) {
  const seed = readInlineSeed();
  if (!seed) return null;
  if (url.pathname === '/api/status') return Response.json({ ...seed.status, browser: seed.settings.browser });
  if (url.pathname === '/api/settings') return Response.json(seed.settings);
  if (url.pathname === '/api/projects') return Response.json(seed.projects);
  if (url.pathname === '/api/runs' && url.searchParams.get('status') === 'active' && url.searchParams.get('limit') === '1') {
    return Response.json({
      items: [], total: 0, limit: 1, offset: 0,
      state_counts: { ...EMPTY_COUNTS }, workspace_identity: seed.settings.data_id,
    });
  }
  if (url.pathname.startsWith('/api/runs/')) {
    const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length));
    if (seed.run?.id === runId) return Response.json(seed.run);
  }
  return null;
}

function computeBootShift(catalog) {
  const runs = catalog['/runs']?.items || [];
  const observed = new Set(runs.filter((run) => run.project_id === 'runoob').map((run) => run.id));
  const seedTime = Math.max(...runs.filter((run) => !observed.has(run.id))
    .map((run) => Date.parse(run.finished_at || run.created_at)).filter(Number.isFinite));
  return { delta: Number.isFinite(seedTime) ? Date.now() - seedTime - 60000 : 0, observed };
}

function shiftDates(catalog, { delta, observed }) {
  if (!delta) return;
  function shift(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) shift(value[i]);
      return;
    }
    if (value.project_id === 'runoob' || value.id === 'runoob' || observed.has(value.id) || observed.has(value.run_id)) return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && DATE_FIELD.test(key)) {
        const time = Date.parse(child);
        if (Number.isFinite(time)) value[key] = new Date(time + delta).toISOString();
      } else if (child && typeof child === 'object') {
        shift(child);
      }
    }
  }
  for (const [path, value] of Object.entries(catalog)) {
    if (!path.includes('runoob') && ![...observed].some((id) => path.includes(id))) shift(value);
  }
}

function bindObservedScreenshots(source) {
  const images = new Map();
  for (const record of [...source.previous_cases, ...source.cases]) {
    if (!record.screenshot_path) continue;
    const hash = record.artifact_hashes.screenshot_sha256;
    const url = new URL('../' + record.screenshot_path, import.meta.url);
    if (url.origin !== location.origin) continue;
    const key = JSON.stringify([record.run_id, record.case_id, record.revision, hash]);
    images.set(key, url.href);
  }
  setRunScreenshotResolver((run, row, name) => {
    const hash = row.detail.artifact_hashes?.screenshot_sha256;
    if (run.simulated || run.project_id !== source.project_id || row.run_id !== run.id || name !== hash + '.png') return null;
    return images.get(JSON.stringify([run.id, row.case_id, row.case_revision, hash]));
  });
}

async function loadBootFixtures() {
  const response = await networkFetch(new URL('./fixtures-boot.json', import.meta.url).href);
  if (!response.ok) throw new Error('示例数据加载失败，请刷新重试');
  fixtures = await response.json();
  bootShift = computeBootShift(fixtures);
  shiftDates(fixtures, bootShift);
  if (fixtures['/observations/runoob']) bindObservedScreenshots(fixtures['/observations/runoob']);
  const settings = structuredClone(fixtures['/settings']);
  settings.legacy_dashboard_import_eligible = false;
  const runs = fixtures['/runs'].items.map((entry) => structuredClone(fixtures['/runs/' + entry.id] || entry));
  sessionDb = { settings, runs };
  bootSettled = true;
}

async function start() {
  localReceipts();
  window.fetch = previewFetch;
  document.documentElement.dataset.autoskillPreview = 'true';
  downloadFiles();
  const initialRoute = location.hash.startsWith('#/') ? location.hash.slice(2) : (document.body.dataset.route || 'dashboard');
  if (!location.hash.startsWith('#/')) history.replaceState(null, '', '#/' + initialRoute);
  const initialPage = initialRoute.split(/[/?]/, 1)[0] || 'dashboard';
  const inlineSeed = initialRoute.startsWith('runs/') ? readInlineSeed() : null;
  if (!inlineSeed) {
    if (initialPage === 'dashboard' || initialPage === 'runs' || initialPage === 'load-tests') {
      void loadCasesModule();
      void loadRunsModule();
    } else if (initialPage === 'schedules') {
      void loadCasesModule();
      void loadSchedulesModule();
    } else {
      void loadCasesModule();
    }
    ensureBootReady();
  }
  const mainReady = import('../skills/autoskill/app/ui/js/main.js');
  if (inlineSeed) {
    await mainReady;
    await ensureBootReady();
  } else {
    await Promise.all([bootReady, mainReady]);
  }
  if (fixtures['/observations/runoob']) {
    const { showObservations } = await import('./observations.js');
    showObservations(fixtures['/observations/runoob']);
  }
}

start().catch((error) => {
  document.getElementById('view').textContent = error.message || '无法打开示例，请刷新重试';
});
