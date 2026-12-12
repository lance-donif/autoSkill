// Bounded, safe, checkpointed auto-exploration orchestrator with pluggable page adapter.
import { workspace } from '../paths.mjs';
import { loadExplorationCheckpoint, saveExplorationCheckpoint } from './checkpoint.mjs';
import { computePageFingerprint } from './fingerprint.mjs';
import { ExplorationFrontier } from './frontier.mjs';
import { classifyActionSafety } from './safety.mjs';
import { buildStateGraph, recordExplorationTransition } from './transition.mjs';

const IN_PAGE_ROLES = new Set(['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'button']);

function resolveLinkUrl(href, currentUrl) {
  const raw = String(href || '').trim();
  if (!raw || raw.startsWith('#') && !raw.startsWith('#/')) return '';
  try {
    return new URL(raw, currentUrl).toString();
  } catch {
    return '';
  }
}

function collectCandidateActions(observed, currentUrl) {
  const actions = [];
  const rawControls = Array.isArray(observed.actions)
    ? observed.actions
    : (Array.isArray(observed.controls) ? observed.controls : []);

  for (const ctrl of rawControls) {
    if (!ctrl || typeof ctrl !== 'object') continue;
    const href = ctrl.href ? resolveLinkUrl(ctrl.href, currentUrl) || String(ctrl.href) : '';
    actions.push({ ...ctrl, href });
  }

  if (Array.isArray(observed.links)) {
    for (const link of observed.links) {
      if (typeof link === 'string') {
        const href = resolveLinkUrl(link, currentUrl) || link;
        actions.push({ role: 'link', name: link, href });
      } else if (link && typeof link === 'object') {
        const href = resolveLinkUrl(link.href || link.url, currentUrl) || String(link.href || link.url || '');
        actions.push({ role: 'link', ...link, href });
      }
    }
  }

  return actions;
}

function recordBlocked(explorer, fromUrl, fromFp, decision) {
  const blockedEntry = {
    url: fromUrl,
    fingerprint: fromFp.fingerprint,
    category: decision.category,
    reason: decision.reason,
    matchedRule: decision.matchedRule,
    action: decision.action,
    timestamp: new Date().toISOString(),
  };
  explorer.blockedActions.push(blockedEntry);
  recordExplorationTransition(explorer.transitions, {
    fromUrl,
    toUrl: decision.action.href || fromUrl,
    fromFingerprint: fromFp.fingerprint,
    toFingerprint: 'blocked',
    trigger: decision.action,
    blocked: true,
    reason: decision.reason,
  });
  explorer.hooks.onBlockedAction?.(blockedEntry);
}

function enqueueDiscoveredActions(explorer, item, currentUrl, fp, actions) {
  const safetyOptions = { origin: explorer.frontier.origin, ...explorer.safety };
  const inPageCandidates = [];
  let enqueued = 0;
  let blocked = 0;

  for (const action of actions) {
    const decision = classifyActionSafety(action, safetyOptions);
    if (!decision.allowed) {
      blocked += 1;
      recordBlocked(explorer, currentUrl, fp, decision);
      continue;
    }

    if (action.href) {
      const result = explorer.frontier.enqueue({
        url: action.href,
        depth: item.depth + 1,
        priority: Number.isFinite(action.priority) ? action.priority : 0,
        parentUrl: currentUrl,
        parentFingerprint: fp.fingerprint,
        trigger: { name: action.name || '', role: action.role || 'link', href: action.href, ref: action.ref || '' },
      });
      if (result.accepted) enqueued += 1;
      continue;
    }

    if (IN_PAGE_ROLES.has(String(action.role || '').toLowerCase())) {
      inPageCandidates.push(action);
    }
  }

  return { enqueued, blocked, inPageCandidates };
}

async function exploreInPageActions(explorer, item, baseUrl, baseFp, baseState, candidates) {
  if (typeof explorer.adapter.act !== 'function' || candidates.length === 0) return 0;
  const limit = Math.min(candidates.length, explorer.maxActionsPerPage);
  let discoveredStates = 0;

  for (let i = 0; i < limit; i += 1) {
    if (explorer.frontier.isBudgetExhausted()) break;
    const action = candidates[i];
    const acted = await explorer.adapter.act(action);
    const nextState = acted && typeof acted === 'object' && (acted.url || acted.controls || acted.snapshot)
      ? acted
      : await explorer.adapter.observe();
    const nextUrl = nextState.url || baseUrl;
    const nextFp = computePageFingerprint({ ...nextState, url: nextUrl });

    const transition = recordExplorationTransition(explorer.transitions, {
      fromUrl: baseUrl,
      toUrl: nextUrl,
      fromFingerprint: baseFp.fingerprint,
      toFingerprint: nextFp.fingerprint,
      fromState: baseState,
      toState: nextState,
      trigger: { name: action.name || '', role: action.role || '', href: action.href || '', ref: action.ref || '' },
    });
    explorer.hooks.onTransition?.(transition);

    if (nextFp.fingerprint !== baseFp.fingerprint && !explorer.frontier.hasVisitedFingerprint(nextFp.fingerprint)) {
      explorer.frontier.markVisited({
        url: nextUrl,
        fingerprint: nextFp.fingerprint,
        routePattern: nextFp.routePattern,
        isDynamic: nextFp.isDynamic,
      });
      explorer.nodes[nextFp.fingerprint] = {
        fingerprint: nextFp.fingerprint,
        url: nextUrl,
        routePattern: nextFp.routePattern,
        stateSignature: nextFp.stateSignature,
        title: String(nextState.title || ''),
        depth: item.depth + 1,
      };
      discoveredStates += 1;

      const subActions = collectCandidateActions(nextState, nextUrl);
      enqueueDiscoveredActions(explorer, { ...item, depth: item.depth + 1 }, nextUrl, nextFp, subActions);
    }
  }

  return discoveredStates;
}

function buildStats(explorer) {
  return {
    ...explorer.frontier.getStats(),
    status: explorer.status,
    steps: explorer.steps,
    nodeCount: Object.keys(explorer.nodes).length,
    transitionCount: explorer.transitions.length,
    blockedActionCount: explorer.blockedActions.length,
  };
}

function persistIfEnabled(explorer) {
  if (!explorer.persist) return null;
  return saveExplorationCheckpoint({
    projectId: explorer.projectId,
    sessionId: explorer.sessionId,
    root: explorer.workspaceRoot,
    state: {
      status: explorer.status,
      origin: explorer.frontier.origin,
      entryUrl: explorer.entryUrl,
      frontier: explorer.frontier,
      nodes: explorer.nodes,
      transitions: explorer.transitions,
      blockedActions: explorer.blockedActions,
      stats: buildStats(explorer),
    },
  });
}

export async function stepExploration(explorer) {
  if (explorer.frontier.isBudgetExhausted()) {
    explorer.status = 'completed';
    persistIfEnabled(explorer);
    return { done: true, reason: 'budget_exhausted', stats: buildStats(explorer) };
  }

  const item = explorer.frontier.dequeue();
  if (!item) {
    explorer.status = 'completed';
    persistIfEnabled(explorer);
    return { done: true, reason: 'frontier_empty', stats: buildStats(explorer) };
  }

  explorer.status = 'running';
  explorer.steps += 1;

  await explorer.adapter.goto(item.url);
  const observed = await explorer.adapter.observe();
  const currentUrl = observed?.url || item.url;
  const fp = computePageFingerprint({ ...observed, url: currentUrl });

  if (item.parentUrl || item.parentFingerprint) {
    const transition = recordExplorationTransition(explorer.transitions, {
      fromUrl: item.parentUrl,
      toUrl: currentUrl,
      fromFingerprint: item.parentFingerprint,
      toFingerprint: fp.fingerprint,
      trigger: item.trigger || {},
      kind: 'navigation',
    });
    explorer.hooks.onTransition?.(transition);
  }

  const visitResult = explorer.frontier.markVisited({
    url: currentUrl,
    fingerprint: fp.fingerprint,
    routePattern: fp.routePattern,
    isDynamic: fp.isDynamic,
  });

  if (visitResult.duplicate) {
    persistIfEnabled(explorer);
    return {
      done: false,
      duplicate: true,
      item,
      fingerprint: fp,
      stats: buildStats(explorer),
    };
  }

  explorer.nodes[fp.fingerprint] = {
    fingerprint: fp.fingerprint,
    url: currentUrl,
    routePattern: fp.routePattern,
    stateSignature: fp.stateSignature,
    title: String(observed?.title || ''),
    depth: item.depth,
  };

  const actions = collectCandidateActions(observed || {}, currentUrl);
  const { enqueued, blocked, inPageCandidates } = enqueueDiscoveredActions(explorer, item, currentUrl, fp, actions);
  const inPageStates = await exploreInPageActions(explorer, item, currentUrl, fp, observed || {}, inPageCandidates);

  if (explorer.frontier.isBudgetExhausted() || explorer.frontier.isEmpty()) {
    explorer.status = 'completed';
  }
  persistIfEnabled(explorer);

  return {
    done: false,
    duplicate: false,
    item,
    fingerprint: fp,
    enqueued,
    blocked,
    inPageStates,
    stats: buildStats(explorer),
  };
}

function attachMethods(explorer) {
  explorer.step = () => stepExploration(explorer);
  explorer.run = async ({ maxSteps = Infinity } = {}) => {
    const history = [];
    let count = 0;
    while (count < maxSteps) {
      const result = await stepExploration(explorer);
      history.push(result);
      count += 1;
      if (result.done) break;
    }
    if (explorer.status === 'running') {
      explorer.status = 'paused';
      persistIfEnabled(explorer);
    }
    return {
      status: explorer.status,
      steps: history.length,
      stats: buildStats(explorer),
      graph: buildStateGraph(explorer.transitions, explorer.nodes),
      blockedActions: [...explorer.blockedActions],
    };
  };
  explorer.saveCheckpoint = () => persistIfEnabled(explorer);
  explorer.getGraph = () => buildStateGraph(explorer.transitions, explorer.nodes);
  explorer.getSummary = () => buildStats(explorer);
  return explorer;
}

export function createExplorer(options = {}) {
  if (!options.adapter || typeof options.adapter.goto !== 'function' || typeof options.adapter.observe !== 'function') {
    throw new Error('createExplorer 需要提供包含 goto 和 observe 方法的 adapter');
  }

  const entryUrl = String(options.entryUrl || '').trim();
  const frontier = options.frontier instanceof ExplorationFrontier
    ? options.frontier
    : new ExplorationFrontier({
      origin: options.origin,
      entryUrl,
      maxDepth: options.maxDepth,
      maxPages: options.maxPages,
      maxDynamicPerPattern: options.maxDynamicPerPattern,
      strategy: options.strategy,
      scopeMode: options.scopeMode,
    });

  if (entryUrl && frontier.isEmpty() && frontier.visitedCount === 0) {
    frontier.enqueue({ url: entryUrl, depth: 0, priority: 100 });
  }

  const explorer = {
    adapter: options.adapter,
    projectId: String(options.projectId || 'default'),
    sessionId: String(options.sessionId || 'default'),
    workspaceRoot: options.workspaceRoot || workspace(),
    persist: options.persist !== false,
    entryUrl,
    maxActionsPerPage: Number.isInteger(options.maxActionsPerPage) && options.maxActionsPerPage >= 0
      ? options.maxActionsPerPage
      : 12,
    safety: options.safety || { mode: 'passive' },
    hooks: {
      onTransition: options.onTransition,
      onBlockedAction: options.onBlockedAction,
    },
    frontier,
    nodes: options.nodes && typeof options.nodes === 'object' ? { ...options.nodes } : {},
    transitions: Array.isArray(options.transitions) ? [...options.transitions] : [],
    blockedActions: Array.isArray(options.blockedActions) ? [...options.blockedActions] : [],
    status: options.status || 'idle',
    steps: Number.isInteger(options.steps) ? options.steps : 0,
  };

  return attachMethods(explorer);
}

export function resumeExploration(options = {}) {
  const projectId = String(options.projectId || 'default');
  const sessionId = String(options.sessionId || 'default');
  const workspaceRoot = options.workspaceRoot || workspace();
  const checkpoint = loadExplorationCheckpoint({ projectId, sessionId, root: workspaceRoot });

  if (!checkpoint) {
    return {
      resumed: false,
      checkpoint: null,
      explorer: createExplorer({ ...options, projectId, sessionId, workspaceRoot }),
    };
  }

  const frontier = ExplorationFrontier.fromJSON(checkpoint.frontier);
  const explorer = createExplorer({
    ...options,
    projectId,
    sessionId,
    workspaceRoot,
    entryUrl: checkpoint.entry_url || options.entryUrl || '',
    frontier,
    nodes: checkpoint.nodes || {},
    transitions: checkpoint.transitions || [],
    blockedActions: checkpoint.blocked_actions || [],
    status: checkpoint.status === 'completed' ? 'completed' : 'paused',
    steps: Number.isInteger(checkpoint.stats?.steps) ? checkpoint.stats.steps : 0,
  });

  return { resumed: true, checkpoint, explorer };
}
