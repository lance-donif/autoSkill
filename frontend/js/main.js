// Entry point: routing, the shared frame, and a quiet refresh while runs are in progress.
import { h as component, render as reconcile } from '../vendor/preact-10.29.1.js';
import { route, scope, scopeQuery, onChange, h, replace, api, prefetchApi, toast } from './core.js';
import { refreshShell, renderSide, renderScope, applyTheme, state } from './shell.js';
import { revisionPoll } from './workspace-events.js';
import { skeletonRows, errorState } from './ui.js';
import { loadPreferences, onPreferences, preferredTheme } from './preferences.js';

const PAGES = {
  dashboard: () => import('./pages/dashboard.js'),
  inventory: () => import('./pages/inventory.js'),
  coverage: () => import('./pages/coverage.js'),
  cases: () => import('./pages/cases.js'),
  'load-tests': () => import('./pages/load-tests.js'),
  'project-materials': () => import('./pages/project-materials.js'),
  diagnostics: () => import('./pages/diagnostics.js'),
  runs: () => import('./pages/runs.js'),
  schedules: () => import('./pages/schedules.js'),
  data: () => import('./pages/data.js'),
};
const EVENT_VIEWS = new Set(['dashboard', 'inventory', 'coverage', 'cases', 'runs', 'schedules', 'load-tests', 'project-materials', 'data']);
const view = document.getElementById('view');
const loadingText = '正在加载页面…';
// Keep the announcement outside the busy view so assistive technology can announce it immediately.
const loadingStatus = h('span', { class: 'sr', role: 'status' });
view.before(loadingStatus);
let token = 0;
let viewKey = '';
let lastScope = '';
let loadingPage = false;
let initialRevision = null;
let snapshotStarted = false;
let disposeView = null;

function disposeCurrentView() {
  disposeView?.();
  disposeView = null;
}

async function applyView(module, { id, quiet, isCurrent }) {
  if (quiet && module.canRefresh?.() === false) return false;
  if (quiet && module.refreshView && await module.refreshView(view, isCurrent)) return true;
  if (!isCurrent()) return false;
  if (module.View) {
    const props = await module.readView({ id, quiet, isCurrent });
    if (!isCurrent() || props === null || (quiet && module.canRefresh?.() === false)) return false;
    if (!disposeView) {
      view.replaceChildren();
      disposeView = () => reconcile(null, view);
    }
    reconcile(component(module.View, props), view);
    return true;
  }
  const holder = document.createElement('div');
  const disposer = await module.render(holder, { id, quiet, isCurrent });
  const cleanup = typeof disposer === 'function' ? disposer : null;
  if (!isCurrent()) { cleanup?.(); return false; }
  disposeCurrentView();
  disposeView = cleanup;
  view.replaceChildren(...holder.childNodes);
  return true;
}

const STATE_AXES = ['phase', 'outcome', 'business', 'performance', 'quality', 'evidence', 'report', 'delivery'];

function kickstartRuns(id, params) {
  if (id) { prefetchApi('/runs/' + encodeURIComponent(id)); return; }
  const mode = params.get('view') === 'results' ? 'results' : 'runs';
  const bookmarked = params.get('status');
  const status = bookmarked === 'NotPassed' ? 'Fail' : bookmarked || '';
  const filters = Object.fromEntries(STATE_AXES.filter((k) => params.get(k)).map((k) => [k, params.get(k)]));
  const offset = Number(params.get('offset') || 0);
  prefetchApi((mode === 'results' ? '/results' : '/runs') + scopeQuery({
    status, cycle: params.get('cycle'), ...filters, limit: 50, offset,
  }));
}

function kickstartLoadTests(id, params) {
  if (id) { prefetchApi('/load-tests/' + encodeURIComponent(id)); return; }
  const mode = params.get('mode') === 'stress' ? 'stress' : 'performance';
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  prefetchApi('/load-tests' + scopeQuery({ mode, limit: 50, offset, include_metrics: 'false' }));
}

function kickstartCoverage(_id, params) {
  const projectId = params.get('project') || scope().projects[0];
  if (!projectId) return;
  const encoded = encodeURIComponent(projectId);
  prefetchApi(`/projects/${encoded}/coverage/matrix`);
  prefetchApi(`/projects/${encoded}/coverage/gaps`);
}

function kickstartInventory(_id, params) {
  const projectId = params.get('project') || scope().projects[0];
  if (projectId) prefetchApi(`/projects/${encodeURIComponent(projectId)}/inventory`);
}

const KICKSTARTS = {
  dashboard: () => prefetchApi('/dashboard' + scopeQuery({ limit: 6 })),
  coverage: kickstartCoverage,
  inventory: kickstartInventory,
  cases: () => prefetchApi('/cases' + scopeQuery()),
  schedules: () => prefetchApi('/tasks' + scopeQuery()),
  data: () => { prefetchApi('/data/status'); prefetchApi('/sync'); },
  runs: kickstartRuns,
  'load-tests': kickstartLoadTests,
};

function kickstartRoute({ page, id, params }) {
  KICKSTARTS[page]?.(id, params);
}

async function show({ quiet = false } = {}) {
  const currentRoute = route();
  const { page, id } = currentRoute;
  const mine = ++token;
  const hash = location.hash;
  const isCurrent = () => mine === token && hash === location.hash;
  if (page === 'case-plans') { location.hash = '#/cases'; return; }
  if (!PAGES[page]) { location.hash = '#/dashboard'; return; }
  const key = page + '/' + (id || '');
  const changedPage = key !== viewKey;
  const currentScope = JSON.stringify(scope());
  if (changedPage || currentScope !== lastScope) {
    renderSide();
    renderScope();
    lastScope = currentScope;
  }
  if (changedPage) {
    disposeCurrentView();
    viewKey = key;
    loadingPage = true;
    loadingStatus.textContent = loadingText;
    replace(view, h('div', { class: 'card', 'aria-hidden': 'true' },
      h('div', { class: 'card-head' }, h('p', { class: 'sub' }, loadingText)), skeletonRows(6)));
  }
  const fresh = loadingPage;
  view.setAttribute('aria-busy', 'true');
  try {
    if (!quiet && fresh && !snapshotStarted) kickstartRoute(currentRoute);
    const module = await PAGES[page]();
    if (!isCurrent()) return;
    snapshotStarted = true;
    const applied = await applyView(module, { id, quiet, isCurrent });
    if (applied && fresh) window.scrollTo(0, 0);
  } catch (error) {
    if (!isCurrent() || (quiet && !fresh && page === 'project-materials')) return;
    disposeCurrentView();
    replace(view, h('div', { class: 'card' }, errorState(error, () => show())));
  } finally {
    if (mine === token) {
      loadingPage = false;
      loadingStatus.textContent = '';
      view.removeAttribute('aria-busy');
    }
  }
}

applyTheme(preferredTheme());
onPreferences(() => { applyTheme(preferredTheme()); renderSide(); renderScope(); });
if (new URLSearchParams(location.search).get('embed') === '1') document.documentElement.dataset.embed = 'true';
if (!location.hash) history.replaceState(history.state, '', '#/dashboard');

// Metadata never gates the first view or its navigation.
onChange(() => show());
void api('/state-revision').then((value) => {
  if (!snapshotStarted) initialRevision = value.revision;
}).catch(() => undefined);
const firstView = show();
void loadPreferences().catch((error) => toast('偏好没能加载：' + error.message + '。刷新页面后重试。', { bad: true }));
void refreshShell();
await firstView;

// A late baseline stays unknown, forcing a fresh snapshot for writes during startup.
let knownRevision = initialRevision;
let latestEvent = null;
const demo = document.documentElement.dataset.autoskillPreview === 'true';
const polling = revisionPoll({
  initialRevision,
  interval: demo ? 250 : null,
  read: async (signal) => {
    if (!demo) return latestEvent;
    const value = await api('/state-revision', { knownRevision, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    knownRevision = value.revision;
    return value;
  },
  changed: async () => {
    // Start independent reads together so pages that need the project list can share it.
    void refreshShell();
    if (EVENT_VIEWS.has(route().page)) await show({ quiet: true });
  },
  unavailable: () => { state.online = false; renderSide(); },
});
const pollingLifetime = new AbortController();
const listeners = { signal: pollingLifetime.signal };
const events = demo ? null : new EventSource('/api/events');
events?.addEventListener('revision', ({ data }) => {
  try {
    latestEvent = JSON.parse(data);
  } catch (error) {
    // biome-ignore lint/suspicious/noConsole: report malformed SSE frame without breaking the listener
    console.warn('Ignored malformed SSE revision event:', error);
    return;
  }
  void polling.check();
}, listeners);
events?.addEventListener('error', () => { latestEvent = null; polling.failure(); }, listeners);
document.addEventListener('visibilitychange', polling.visibilityChanged, listeners);
window.addEventListener('focus', () => { void polling.check(); }, listeners);
window.addEventListener('pageshow', polling.visibilityChanged, listeners);
window.addEventListener('pagehide', (event) => {
  if (!event.persisted) { events?.close(); polling.close(); pollingLifetime.abort(); }
}, listeners);
