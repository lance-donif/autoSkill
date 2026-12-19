import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, g, generated, host, test } from '@anomaly/tear/mbt';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { startTestServer } from '../support/tear-runner.mts';

const PROJECT_ID = 'kb-mbt';
const DOC_NAME = 'concurrent/spec.md';

interface TestServerResponse {
  status: number;
  json: Record<string, unknown> | null;
}

interface TestServerHandle {
  request(
    path: string,
    opts?: { method?: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<TestServerResponse>;
  close(): Promise<void>;
}

interface MaterialItem {
  id: string;
  name: string;
  sha256: string;
}

type KnowledgeAction =
  | { readonly op: 'create'; readonly version: number }
  | {
      readonly op: 'update';
      readonly writer: 'a' | 'b' | 'stale';
      readonly rev: number;
      readonly fileId: string;
      readonly expectedHash: string;
      readonly version: number;
    }
  | { readonly op: 'read'; readonly fileId: string }
  | { readonly op: 'delete'; readonly fileId: string; readonly expectedHash: string };

type KnowledgeReply =
  | {
      readonly status: number;
      readonly id: string | null;
      readonly sha256: string | null;
      readonly content: string | null;
      readonly usedExpectedHash?: string;
    }
  | { readonly status: number; readonly deleted: boolean; readonly usedExpectedHash: string };

type KnowledgeSnapshot =
  | { readonly exists: false; readonly id: null; readonly sha256: null; readonly content: null }
  | {
      readonly exists: true;
      readonly id: string;
      readonly sha256: string;
      readonly docRevision: string | null;
      readonly content: string | null;
    };

interface KnowledgeModelState {
  fileId: string | null;
  rev: number;
  currentHash: string | null;
  currentContent: string | null;
  staleHashes: string[];
  consumedBases: Record<string, number>;
  lostUpdate: string | null;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

class KnowledgeHttpTrialApp {
  readonly root: string;
  readonly bug: string;
  readonly srv: TestServerHandle;
  readonly wsId: string | null;
  private _bugQueue: Promise<TestServerResponse> | undefined;

  constructor(root: string, bug: string, srv: TestServerHandle, wsId: string | null) {
    this.root = root;
    this.bug = bug;
    this.srv = srv;
    this.wsId = typeof wsId === 'string' && wsId.length > 0 ? wsId : null;
  }

  static async open(root: string, bug: string): Promise<KnowledgeHttpTrialApp> {
    mkdirSync(join(root, 'sheet'), { recursive: true });
    paths.withWorkspace(root, () => {
      projects.createProject('知识库并发模型', 'https://kb-mbt.example.test', '知识库', PROJECT_ID, root);
    });
    const srv = (await startTestServer(root)) as TestServerHandle;
    const inv = await srv.request(`/api/project-materials/${PROJECT_ID}?category=knowledge`);
    const wsId = asStringOrNull(inv.json?.workspace_identity);
    return new KnowledgeHttpTrialApp(root, bug, srv, wsId);
  }

  async actUpdate(
    action: Extract<KnowledgeAction, { op: 'update' }>,
    q: string,
  ): Promise<Extract<KnowledgeReply, { id: string | null }>> {
    const content = `# 并发规范\n\nrev=${action.rev}-${action.writer}-v${action.version}\n`;
    let res: TestServerResponse;
    if (this.bug === 'stale-overwrite') {
      // Planted bug: serialized blind overwrite that fetches live hash right before PUT, silently dropping concurrent edits.
      this._bugQueue = (this._bugQueue ?? Promise.resolve({ status: 0, json: null })).then(async () => {
        let targetHash = action.expectedHash;
        const live = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}?all=1`);
        const liveRev = asStringOrNull(live.json?.content_revision);
        if (live.status === 200 && liveRev) {
          targetHash = liveRev;
        }
        return this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}${q}`, {
          method: 'PUT',
          body: { content, expected_hash: targetHash },
        });
      });
      res = await this._bugQueue;
    } else {
      res = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}${q}`, {
        method: 'PUT',
        body: { content, expected_hash: action.expectedHash },
      });
    }
    return {
      status: res.status,
      id: asStringOrNull(res.json?.id) ?? action.fileId,
      sha256: asStringOrNull(res.json?.sha256),
      usedExpectedHash: action.expectedHash,
      content: res.status === 200 ? content : null,
    };
  }

  async act(action: KnowledgeAction): Promise<KnowledgeReply> {
    const q = this.wsId ? `?expected_workspace=${encodeURIComponent(this.wsId)}` : '';
    if (action.op === 'create') {
      const content = `# 并发规范\n\nrev=0-v${action.version}\n`;
      const res = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge${q}`, {
        method: 'POST',
        body: { name: DOC_NAME, content },
      });
      return {
        status: res.status,
        id: asStringOrNull(res.json?.id),
        sha256: asStringOrNull(res.json?.sha256),
        content: res.status === 200 ? content : null,
      };
    }

    if (action.op === 'update') {
      return this.actUpdate(action, q);
    }

    if (action.op === 'delete') {
      const res = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}${q}`, {
        method: 'DELETE',
        body: { expected_hash: action.expectedHash },
      });
      return {
        status: res.status,
        deleted: Boolean(res.json?.deleted),
        usedExpectedHash: action.expectedHash,
      };
    }

    const res = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}?all=1`);
    return {
      status: res.status,
      id: asStringOrNull(res.json?.id),
      sha256: asStringOrNull(res.json?.content_revision),
      content: asStringOrNull(res.json?.content),
    };
  }

  async observe(): Promise<KnowledgeSnapshot> {
    const inv = await this.srv.request(`/api/project-materials/${PROJECT_ID}?category=knowledge`);
    const items = Array.isArray(inv.json?.items) ? (inv.json.items as MaterialItem[]) : [];
    const item = items.find((entry) => entry.name === DOC_NAME) ?? null;
    if (!item) return { exists: false, id: null, sha256: null, content: null };
    const doc = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${item.id}?all=1`);
    return {
      exists: true,
      id: item.id,
      sha256: item.sha256,
      docRevision: asStringOrNull(doc.json?.content_revision),
      content: asStringOrNull(doc.json?.content),
    };
  }

  async close(): Promise<void> {
    await this.srv.close();
    rmSync(this.root, { recursive: true, force: true });
  }
}

const kbHost = host<KnowledgeHttpTrialApp, KnowledgeAction, KnowledgeReply, KnowledgeSnapshot>({
  open: (ctx) => KnowledgeHttpTrialApp.open(join(ctx.dataDir, `kb-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const knowledgeLockModel = test<KnowledgeAction, KnowledgeModelState, { readonly kb: typeof kbHost }>({
  id: 'knowledge-id-optimistic-lock',
  description: 'Concurrent HTTP PUT/DELETE/GET by {file_id} prevents lost updates via optimistic SHA-256 revision locking',
  maxSteps: 10,
  concurrency: 2,
  bug: 'stale-overwrite',
  hosts: { kb: kbHost },

  state: () => ({
    fileId: null,
    rev: 0,
    currentHash: null,
    currentContent: null,
    staleHashes: [],
    consumedBases: {},
    lostUpdate: null,
  }),

  choices(w) {
    const st = w.state;
    if (!st.fileId || st.currentHash === null) {
      return [
        generated<KnowledgeAction>('create-doc', g.object({ op: g.constant('create' as const), version: g.int(1, 5) }), 4),
      ];
    }
    const nextRev = st.rev + 1;
    const out = [
      generated<KnowledgeAction>(
        'update-a',
        g.object({
          op: g.constant('update' as const),
          writer: g.constant('a' as const),
          rev: g.constant(nextRev),
          fileId: g.constant(st.fileId),
          expectedHash: g.constant(st.currentHash),
          version: g.int(1, 9),
        }),
        4,
      ),
      generated<KnowledgeAction>(
        'update-b',
        g.object({
          op: g.constant('update' as const),
          writer: g.constant('b' as const),
          rev: g.constant(nextRev),
          fileId: g.constant(st.fileId),
          expectedHash: g.constant(st.currentHash),
          version: g.int(10, 19),
        }),
        4,
      ),
      choice<KnowledgeAction>({ op: 'read', fileId: st.fileId }, 2),
      choice<KnowledgeAction>({ op: 'delete', fileId: st.fileId, expectedHash: st.currentHash }, 1),
    ];
    const staleHash = st.staleHashes[0];
    if (staleHash !== undefined) {
      out.push(
        choice<KnowledgeAction>({
          op: 'update',
          writer: 'stale',
          rev: nextRev,
          fileId: st.fileId,
          expectedHash: staleHash,
          version: 99,
        }, 3),
      );
    }
    return out;
  },

  act(w, action) {
    w.hosts.kb.send(action);
  },

  reply(w, sent, rawReply) {
    const act = sent.action;
    const reply = rawReply as KnowledgeReply;
    if (act.op === 'create' && reply.status === 200 && 'id' in reply) {
      w.state.fileId = reply.id;
      w.state.rev = 0;
      w.state.currentHash = reply.sha256;
      w.state.currentContent = reply.content;
      w.state.consumedBases = {};
    } else if (act.op === 'update' && reply.status === 200 && 'id' in reply) {
      const base = reply.usedExpectedHash ?? '';
      const count = (w.state.consumedBases[base] ?? 0) + 1;
      w.state.consumedBases[base] = count;
      if (base !== w.state.currentHash || count > 1) {
        w.state.lostUpdate = `lost update: PUT succeeded against superseded hash ${base} (count=${count})`;
      }
      if (w.state.currentHash && w.state.currentHash !== reply.sha256) {
        w.state.staleHashes = [w.state.currentHash];
      }
      w.state.rev = act.rev;
      w.state.currentHash = reply.sha256;
      w.state.currentContent = reply.content;
    } else if (act.op === 'delete' && reply.status === 200) {
      const base = reply.usedExpectedHash ?? '';
      const count = (w.state.consumedBases[base] ?? 0) + 1;
      w.state.consumedBases[base] = count;
      if (base !== w.state.currentHash || count > 1) {
        w.state.lostUpdate = `delete succeeded against superseded hash ${base} (count=${count})`;
      }
      w.state.fileId = null;
      w.state.rev = 0;
      w.state.currentHash = null;
      w.state.currentContent = null;
      w.state.staleHashes = [];
    }
  },

  check(w) {
    const snap = w.snapshots.kb;
    assert(w.state.lostUpdate === null, 'no-lost-concurrent-update', w.state.lostUpdate ?? '');
    if (w.state.fileId === null) {
      expect(snap.exists, 'deleted-id-unreachable').toEqual(false);
    } else {
      expect(snap.exists, 'created-id-present').toEqual(true);
      if (snap.exists) {
        expect(snap.id, 'file-id-stable').toEqual(w.state.fileId);
        expect<string | null>(snap.sha256, 'http-disk-hash-parity').toEqual(w.state.currentHash);
        expect(snap.docRevision, 'reader-revision-parity').toEqual(w.state.currentHash);
        expect(snap.content, 'http-content-parity').toEqual(w.state.currentContent);
        expect(sha256Text(snap.content ?? ''), 'sha256-matches-bytes').toEqual(snap.sha256);
      }
    }
  },
});

await serveTests([knowledgeLockModel]);
