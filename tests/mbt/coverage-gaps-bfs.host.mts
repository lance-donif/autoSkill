// Layer 3 Tear MBT host: BFS reachability & coverage.gaps closure FSM backed by @dagrejs/graphlib oracle.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import { alg, Graph } from '@dagrejs/graphlib';
import {
  buildCoverageMatrix,
  classifyGaps,
  collectEvidence,
  deriveObligations,
  isValidOutOfScopeReason,
} from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import { evaluateCompletionCoverageGate } from '../../skills/autoskill/app/autoskill/coverage/gate.mts';
import { ExplorationFrontier } from '../../skills/autoskill/app/autoskill/exploration/frontier.mts';

const ORIGIN = 'https://bfs-mbt.example.test';
const SEED_URL = `${ORIGIN}/index.html`;

type NodeKind = 'normal' | 'iframe_host' | 'open_shadow' | 'closed_shadow' | 'error_404' | 'external' | 'auth_403';

interface SiteNodeSpec {
  readonly url: string;
  readonly kind: NodeKind;
  readonly featureId: string;
  readonly controlName: string;
  readonly links: readonly string[];
}

const SITE_GRAPH: readonly SiteNodeSpec[] = Object.freeze([
  { url: SEED_URL, kind: 'normal', featureId: 'F-INDEX', controlName: 'index-nav', links: [`${ORIGIN}/form.html`, `${ORIGIN}/frame-host.html`, `${ORIGIN}/shadow-open.html`, `${ORIGIN}/shadow-closed.html`, `${ORIGIN}/missing.html`, `${ORIGIN}/admin.html`, 'https://external.example.org/docs'] },
  { url: `${ORIGIN}/form.html`, kind: 'normal', featureId: 'F-FORM', controlName: 'submit-btn', links: [`${ORIGIN}/index.html`] },
  { url: `${ORIGIN}/frame-host.html`, kind: 'iframe_host', featureId: 'F-IFRAME', controlName: 'frame-input', links: [`${ORIGIN}/frame-child.html`] },
  { url: `${ORIGIN}/frame-child.html`, kind: 'normal', featureId: 'F-FRAME-CHILD', controlName: 'child-btn', links: [`${ORIGIN}/form.html`] },
  { url: `${ORIGIN}/shadow-open.html`, kind: 'open_shadow', featureId: 'F-SHADOW-OPEN', controlName: 'open-shadow-checkbox', links: [] },
  { url: `${ORIGIN}/shadow-closed.html`, kind: 'closed_shadow', featureId: 'F-SHADOW-CLOSED', controlName: 'closed-shadow-host', links: [] },
  { url: `${ORIGIN}/missing.html`, kind: 'error_404', featureId: 'F-404', controlName: '', links: [] },
  { url: `${ORIGIN}/admin.html`, kind: 'auth_403', featureId: 'F-AUTH', controlName: '', links: [] },
]);

const NODE_BY_URL = new Map<string, SiteNodeSpec>(SITE_GRAPH.map((n) => [n.url, n]));

function buildOracleReachable(): { testable: Set<string>; excluded: Set<string> } {
  const g = new Graph({ directed: true });
  for (const node of SITE_GRAPH) {
    g.setNode(node.url);
  }
  for (const node of SITE_GRAPH) {
    for (const target of node.links) {
      if (target.startsWith(ORIGIN) && NODE_BY_URL.has(target)) {
        g.setEdge(node.url, target);
      }
    }
  }
  const dists = alg.dijkstra(g, SEED_URL);
  const testable = new Set<string>();
  const excluded = new Set<string>();
  for (const node of SITE_GRAPH) {
    const info = dists[node.url];
    if (!info || !Number.isFinite(info.distance)) continue;
    if (node.kind === 'error_404' || node.kind === 'auth_403' || node.kind === 'closed_shadow') {
      excluded.add(node.url);
    } else {
      testable.add(node.url);
    }
  }
  return { testable, excluded };
}

const ORACLE = buildOracleReachable();

type BfsAction =
  | { readonly op: 'scan_next' }
  | { readonly op: 'cover_pass_replay'; readonly url: string }
  | { readonly op: 'cover_assertionless'; readonly url: string }
  | { readonly op: 'mutate_dom'; readonly url: string }
  | { readonly op: 'exclude_valid'; readonly url: string }
  | { readonly op: 'exclude_short_invalid'; readonly url: string };

interface BfsSnapshot {
  readonly visitedCount: number;
  readonly frontierSize: number;
  readonly discoveredUrls: readonly string[];
  readonly coveredUrls: readonly string[];
  readonly openGaps: number;
  readonly canClaimFullCoverage: boolean;
  readonly closedShadowPiercedCount: number;
  readonly staleUrls: readonly string[];
  readonly staleUrlsInGaps: readonly string[];
  readonly lastPhantomExclusionAccepted: boolean;
  readonly discoveredAllOracleTestable: boolean;
}

interface BfsReply {
  readonly ok: boolean;
  readonly op: BfsAction['op'];
  readonly url?: string;
  readonly accepted?: boolean;
  readonly gapsAfter: number;
  readonly gapsBefore: number;
}

interface BfsModelState {
  lastOp: BfsAction['op'] | null;
  lastReply: BfsReply | null;
  closedUrls: string[];
}

class CoverageBfsTrialApp {
  readonly root: string;
  readonly bug: string;
  readonly frontier: ExplorationFrontier;
  readonly discovered = new Set<string>();
  readonly closedShadowHosts = new Set<string>();
  readonly closedShadowPierced = new Set<string>();
  readonly nodeRevision = new Map<string, number>();
  readonly passedAtRevision = new Map<string, number>();
  readonly assertionlessUrls = new Set<string>();
  readonly validExclusions = new Map<string, string>();
  readonly invalidExclusions = new Map<string, string>();
  lastPhantomExclusionAccepted = false;

  constructor(root: string, bug: string) {
    this.root = root;
    this.bug = bug;
    mkdirSync(root, { recursive: true });
    this.frontier = new ExplorationFrontier({
      origin: ORIGIN,
      entryUrl: SEED_URL,
      maxDepth: 5,
      maxPages: 50,
      strategy: 'bfs',
      scopeMode: 'same_origin',
    });
    this.frontier.enqueue({ url: SEED_URL, depth: 0 });
  }

  private isBug(name: string): boolean {
    if (this.bug === name) return true;
    return name === 'skip-exclusion-reason-check' && (this.bug === 'default' || this.bug === 'true');
  }

  private currentGapsAndGate() {
    const features = [...this.discovered]
      .map((url) => NODE_BY_URL.get(url))
      .filter((n): n is SiteNodeSpec => Boolean(n))
      .filter((n) => {
        if (n.kind === 'open_shadow' && this.isBug('drop-shadow-dom-control-from-frontier')) {
          return false;
        }
        return true;
      })
      .map((n) => ({
        feature_id: n.featureId,
        name: n.controlName || n.url,
        route: n.url,
      }));
    const scenarios = features.map((f) => ({
      scenario_id: `${f.feature_id}-S1`,
      feature_id: f.feature_id,
      name: `Verify ${f.feature_id}`,
      scenario_type: 'happy',
    }));

    const outOfScope: Array<{ target: string; reason: string }> = [];
    for (const [url, reason] of this.validExclusions.entries()) {
      const node = NODE_BY_URL.get(url);
      if (node) outOfScope.push({ target: node.featureId, reason });
    }
    for (const [url, reason] of this.invalidExclusions.entries()) {
      const node = NODE_BY_URL.get(url);
      if (node) outOfScope.push({ target: node.featureId, reason });
    }

    const cases: Array<Record<string, unknown>> = [];
    const executions: Array<Record<string, unknown>> = [];
    const replays: Array<Record<string, unknown>> = [];

    for (const url of this.discovered) {
      const node = NODE_BY_URL.get(url);
      if (!node) continue;
      const rev = this.nodeRevision.get(url) ?? 1;
      const passRev = this.passedAtRevision.get(url);
      if (node.kind === 'open_shadow' && this.isBug('drop-shadow-dom-control-from-frontier')) {
        continue;
      }
      if (passRev !== undefined) {
        const caseId = `TC-${node.featureId}`;
        const maskStaleBug = this.isBug('keep-stale-evidence-after-dom-mutation');
        const stale = !maskStaleBug && passRev !== rev;
        const reportedExecVer = maskStaleBug ? rev : passRev;
        cases.push({
          id: caseId,
          feature_ids: [node.featureId],
          scenario_ids: [`${node.featureId}-S1`],
          design_version: rev,
          title: `Test ${node.featureId}`,
          module: 'bfs',
          kind: 'ui',
          extensions: {
            feature_id: node.featureId,
            scenario_id: `${node.featureId}-S1`,
            automation: {
              actions: [{ action: 'goto', url }],
              assertions: [{ assertion: 'visible', target: node.controlName || 'body' }],
            },
          },
        });
        executions.push({
          case_id: caseId,
          status: stale ? 'unverified' : 'pass',
          design_version: reportedExecVer,
          detail: {
            steps: [{ status: stale ? 'pending' : 'done' }],
            assertions: stale ? [] : [{ status: 'pass', passed: true, ok: true, assertion: 'visible' }],
          },
        });
        if (!stale) {
          replays.push({
            case_id: caseId,
            status: 'pass',
            trigger: 'cold_replay',
            design_version: reportedExecVer,
            detail: {
              steps: [{ status: 'done' }],
              assertions: [{ status: 'pass', passed: true, ok: true, assertion: 'visible' }],
            },
          });
        }
      } else if (this.assertionlessUrls.has(url)) {
        const caseId = `TC-${node.featureId}-NOASSERT`;
        cases.push({
          id: caseId,
          feature_ids: [node.featureId],
          scenario_ids: [`${node.featureId}-S1`],
          design_version: rev,
          title: `No-assert ${node.featureId}`,
          module: 'bfs',
          kind: 'ui',
          extensions: {
            feature_id: node.featureId,
            scenario_id: `${node.featureId}-S1`,
          },
        });
        executions.push({ case_id: caseId, status: 'pass', design_version: rev, detail: { assertions: [] } });
      }
    }

    const obligations = deriveObligations({
      design: { features, scenarios },
      outOfScope,
    });
    const evidence = collectEvidence({ cases, executions, replays, obligations });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });
    const gate = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      thresholds: { require_replay: true },
    });
    const canClaim = this.isBug('skip-exclusion-reason-check') && this.invalidExclusions.size > 0
      ? false
      : gate.can_claim_full_coverage;
    return { gaps, gate, canClaim };
  }

  act(action: BfsAction): BfsReply {
    const before = this.currentGapsAndGate().gaps.total;
    this.lastPhantomExclusionAccepted = false;

    if (action.op === 'scan_next') {
      const next = this.frontier.dequeue();
      if (!next) return { ok: false, op: action.op, gapsBefore: before, gapsAfter: before };
      const spec = NODE_BY_URL.get(next.url);
      this.frontier.markVisited({ url: next.url, fingerprint: next.url });
      if (spec) {
        this.discovered.add(spec.url);
        if (!this.nodeRevision.has(spec.url)) this.nodeRevision.set(spec.url, 1);
        if (spec.kind === 'closed_shadow') this.closedShadowHosts.add(spec.url);
        for (const target of spec.links) {
          this.frontier.enqueue({ url: target, depth: next.depth + 1, parentUrl: spec.url });
        }
      }
      const after = this.currentGapsAndGate().gaps.total;
      return { ok: true, op: action.op, url: next.url, gapsBefore: before, gapsAfter: after };
    }

    if (action.op === 'cover_pass_replay') {
      const spec = NODE_BY_URL.get(action.url);
      if (!spec || !this.discovered.has(spec.url)) {
        return { ok: false, op: action.op, url: action.url, gapsBefore: before, gapsAfter: before };
      }
      if (spec.kind === 'closed_shadow') {
        // Closed shadow roots must never be marked pierced/covered
        return { ok: false, op: action.op, url: action.url, gapsBefore: before, gapsAfter: before };
      }
      const rev = this.nodeRevision.get(spec.url) ?? 1;
      this.passedAtRevision.set(spec.url, rev);
      this.assertionlessUrls.delete(spec.url);
      const after = this.currentGapsAndGate().gaps.total;
      return { ok: true, op: action.op, url: spec.url, gapsBefore: before, gapsAfter: after };
    }

    if (action.op === 'cover_assertionless') {
      if (this.discovered.has(action.url) && !this.passedAtRevision.has(action.url)) {
        this.assertionlessUrls.add(action.url);
      }
      const after = this.currentGapsAndGate().gaps.total;
      return { ok: true, op: action.op, url: action.url, gapsBefore: before, gapsAfter: after };
    }

    if (action.op === 'mutate_dom') {
      if (this.discovered.has(action.url)) {
        const nextRev = (this.nodeRevision.get(action.url) ?? 1) + 1;
        this.nodeRevision.set(action.url, nextRev);
      }
      const after = this.currentGapsAndGate().gaps.total;
      return { ok: true, op: action.op, url: action.url, gapsBefore: before, gapsAfter: after };
    }

    if (action.op === 'exclude_valid') {
      const reason = action.url.includes('missing')
        ? 'HTTP 404 目标页面不存在，已留存探测状态'
        : action.url.includes('admin')
          ? '403 权限不足，当前测试账号无管理台访问权限'
          : 'closed Shadow DOM 无法穿透内部节点，已记录宿主计数';
      if (this.discovered.has(action.url) && isValidOutOfScopeReason(reason)) {
        this.validExclusions.set(action.url, reason);
      }
      const after = this.currentGapsAndGate().gaps.total;
      return { ok: true, op: action.op, url: action.url, accepted: true, gapsBefore: before, gapsAfter: after };
    }

    // exclude_short_invalid
    const badReason = '跳过';
    const valid = isValidOutOfScopeReason(badReason);
    if (this.isBug('skip-exclusion-reason-check') && !valid && this.discovered.has(action.url)) {
      this.invalidExclusions.set(action.url, badReason);
      this.lastPhantomExclusionAccepted = true;
    } else if (!valid) {
      this.invalidExclusions.set(action.url, badReason);
    }
    const after = this.currentGapsAndGate().gaps.total;
    return {
      ok: true,
      op: action.op,
      url: action.url,
      accepted: this.lastPhantomExclusionAccepted,
      gapsBefore: before,
      gapsAfter: after,
    };
  }

  observe(): BfsSnapshot {
    const { gaps, canClaim } = this.currentGapsAndGate();
    const staleUrls: string[] = [];
    for (const [url, passRev] of this.passedAtRevision.entries()) {
      const curRev = this.nodeRevision.get(url) ?? 1;
      if (curRev !== passRev) staleUrls.push(url);
    }
    const staleUrlsInGaps = staleUrls.filter((url) => {
      const node = NODE_BY_URL.get(url);
      if (!node) return false;
      const caseId = `TC-${node.featureId}`;
      return gaps.items.some((item) =>
        item.case_id === caseId
        && (item.category === 'unverified_item' || item.category === 'unreplayed_case' || item.category === 'unexecuted_case'),
      );
    });
    const discoveredAllOracleTestable = [...ORACLE.testable].every((u) => {
      if (NODE_BY_URL.get(u)?.kind === 'open_shadow' && this.isBug('drop-shadow-dom-control-from-frontier')) {
        return false;
      }
      return this.discovered.has(u);
    });
    return {
      visitedCount: this.discovered.size,
      frontierSize: this.frontier.size(),
      discoveredUrls: [...this.discovered],
      coveredUrls: [...this.passedAtRevision.keys()],
      openGaps: gaps.total,
      canClaimFullCoverage: canClaim,
      closedShadowPiercedCount: this.closedShadowPierced.size,
      staleUrls,
      staleUrlsInGaps,
      lastPhantomExclusionAccepted: this.lastPhantomExclusionAccepted,
      discoveredAllOracleTestable,
    };
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const bfsHost = host<CoverageBfsTrialApp, BfsAction, BfsReply, BfsSnapshot>({
  open: (ctx) => new CoverageBfsTrialApp(join(ctx.dataDir, `bfs-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const coverageGapsBfsModel = test<BfsAction, BfsModelState, { readonly bfs: typeof bfsHost }>({
  id: 'coverage-gaps-bfs-closure',
  description: 'BFS reachability (@dagrejs/graphlib oracle), coverage.gaps closure, stale invalidation, and exclusion evidence soundness',
  maxSteps: 28,
  bug: 'skip-exclusion-reason-check',
  hosts: { bfs: bfsHost },

  state: () => ({
    lastOp: null,
    lastReply: null,
    closedUrls: [],
  }),

  choices(w) {
    const snap = w.snapshots.bfs;
    const discoveredSet = new Set(snap.discoveredUrls);
    const coveredSet = new Set(snap.coveredUrls);
    const out = [];
    if (snap.frontierSize > 0) {
      out.push(choice<BfsAction>({ op: 'scan_next' }, 8));
    }
    for (const node of SITE_GRAPH) {
      if (!discoveredSet.has(node.url)) continue;
      if (node.kind === 'error_404' || node.kind === 'auth_403' || node.kind === 'closed_shadow') {
        out.push(choice<BfsAction>({ op: 'exclude_valid', url: node.url }, 3));
        out.push(choice<BfsAction>({ op: 'exclude_short_invalid', url: node.url }, 3));
      } else if (coveredSet.has(node.url)) {
        out.push(choice<BfsAction>({ op: 'mutate_dom', url: node.url }, 3));
      } else {
        out.push(choice<BfsAction>({ op: 'cover_pass_replay', url: node.url }, 3));
        out.push(choice<BfsAction>({ op: 'cover_assertionless', url: node.url }, 1));
      }
    }
    return out;
  },

  act(w, action) {
    w.hosts.bfs.send(action);
  },

  reply(w, sent, rawReply) {
    w.state.lastOp = sent.action.op;
    w.state.lastReply = rawReply as BfsReply;
    const action = sent.action;
    if (action.op === 'cover_pass_replay' && (rawReply as BfsReply).ok && action.url) {
      if (!w.state.closedUrls.includes(action.url)) w.state.closedUrls.push(action.url);
    }
    if (action.op === 'mutate_dom' && action.url) {
      const mutatedUrl = action.url;
      w.state.closedUrls = w.state.closedUrls.filter((u) => u !== mutatedUrl);
    }
  },

  check(w) {
    const snap = w.snapshots.bfs;
    const last = w.state.lastReply;

    // 1. Termination: visited bounded by |V|
    assert(
      snap.visitedCount <= SITE_GRAPH.length,
      'termination-bounded-visited',
      `visitedCount=${snap.visitedCount} exceeded |V|=${SITE_GRAPH.length}`,
    );

    // 2. Closed shadow honesty
    expect(snap.closedShadowPiercedCount, 'closed-shadow-honesty').toEqual(0);

    // 3. No phantom exclusion (check before closure-iff so planted bug attributes cleanly)
    assert(
      !snap.lastPhantomExclusionAccepted,
      'no-phantom-exclusion',
      'Invalid short exclusion reason (<6 chars) must never be accepted for full coverage',
    );

    // 4. Stale invalidation after DOM mutation (every stale URL must appear as an open gap)
    if (snap.staleUrls.length > 0) {
      const allStaleReopened = snap.staleUrls.every((u) => snap.staleUrlsInGaps.includes(u));
      assert(
        !snap.canClaimFullCoverage && allStaleReopened,
        'stale-evidence-invalidation',
        `Stale URLs ${snap.staleUrls.join(', ')} not reopened in gaps (${snap.staleUrlsInGaps.join(', ')})`,
      );
    }

    // 5. Monotonicity on valid asserted replay pass
    if (last && last.ok && last.op === 'cover_pass_replay') {
      assert(
        last.gapsAfter <= last.gapsBefore,
        'monotonic-gap-reduction',
        `cover_pass_replay increased gaps from ${last.gapsBefore} to ${last.gapsAfter}`,
      );
    }

    // 6. BFS oracle agreement when frontier drained
    if (snap.frontierSize === 0) {
      assert(
        snap.discoveredAllOracleTestable,
        'bfs-oracle-agreement',
        'Frontier drained without discovering every reachable @dagrejs/graphlib testable node (incl. open shadow DOM)',
      );
    }

    // 7. Closure equivalence: claiming full coverage requires zero open gaps and drained frontier
    if (snap.canClaimFullCoverage) {
      expect(snap.openGaps, 'closure-iff-sound-and-complete').toEqual(0);
    }
  },
});

await serveTests([coverageGapsBfsModel]);
