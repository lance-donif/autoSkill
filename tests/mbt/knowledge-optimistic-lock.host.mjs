import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, g, generated, host, test } from '@anomaly/tear/mbt';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';
import { startTestServer } from '../support/tear-runner.mjs';

const PROJECT_ID = 'kb-mbt';
const DOC_NAME = 'concurrent/spec.md';

function sha256Text(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

class KnowledgeHttpTrialApp {
  constructor(root, bug, srv, wsId) {
    this.root = root;
    this.bug = bug;
    this.srv = srv;
    this.wsId = typeof wsId === 'string' && wsId.length > 0 ? wsId : null;
  }

  static async open(root, bug) {
    mkdirSync(join(root, 'sheet'), { recursive: true });
    paths.withWorkspace(root, () => {
      projects.createProject('知识库并发模型', 'https://kb-mbt.example.test', '知识库', PROJECT_ID, root);
    });
    const srv = await startTestServer(root);
    const inv = await srv.request(`/api/project-materials/${PROJECT_ID}?category=knowledge`);
    return new KnowledgeHttpTrialApp(root, bug, srv, inv.json?.workspace_identity ?? null);
  }

  async actUpdate(action, q) {
    const content = `# 并发规范\n\nrev=${action.rev}-${action.writer}-v${action.version}\n`;
    let res;
    if (this.bug === 'stale-overwrite') {
      // Planted bug: serialized blind overwrite that fetches live hash right before PUT, silently dropping concurrent edits.
      this._bugQueue = (this._bugQueue ?? Promise.resolve()).then(async () => {
        let targetHash = action.expectedHash;
        const live = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${action.fileId}?all=1`);
        if (live.status === 200 && live.json?.content_revision) {
          targetHash = live.json.content_revision;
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
      id: res.json?.id ?? action.fileId,
      sha256: res.json?.sha256 ?? null,
      usedExpectedHash: action.expectedHash,
      content: res.status === 200 ? content : null,
    };
  }

  async act(action) {
    const q = this.wsId ? `?expected_workspace=${encodeURIComponent(this.wsId)}` : '';
    if (action.op === 'create') {
      const content = `# 并发规范\n\nrev=0-v${action.version}\n`;
      const res = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge${q}`, {
        method: 'POST',
        body: { name: DOC_NAME, content },
      });
      return {
        status: res.status,
        id: res.json?.id ?? null,
        sha256: res.json?.sha256 ?? null,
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
      id: res.json?.id ?? null,
      sha256: res.json?.content_revision ?? null,
      content: res.json?.content ?? null,
    };
  }

  async observe() {
    const inv = await this.srv.request(`/api/project-materials/${PROJECT_ID}?category=knowledge`);
    const item = inv.json.items.find((entry) => entry.name === DOC_NAME) ?? null;
    if (!item) return { exists: false, id: null, sha256: null, content: null };
    const doc = await this.srv.request(`/api/project-materials/${PROJECT_ID}/knowledge/${item.id}?all=1`);
    return {
      exists: true,
      id: item.id,
      sha256: item.sha256,
      docRevision: doc.json?.content_revision ?? null,
      content: doc.json?.content ?? null,
    };
  }

  async close() {
    await this.srv.close();
    rmSync(this.root, { recursive: true, force: true });
  }
}

const kbHost = host({
  open: (ctx) => KnowledgeHttpTrialApp.open(join(ctx.dataDir, `kb-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const knowledgeLockModel = test({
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
    if (!st.fileId) {
      return [
        generated('create-doc', g.object({ op: g.constant('create'), version: g.int(1, 5) }), 4),
      ];
    }
    const nextRev = st.rev + 1;
    const out = [
      generated(
        'update-a',
        g.object({
          op: g.constant('update'),
          writer: g.constant('a'),
          rev: g.constant(nextRev),
          fileId: g.constant(st.fileId),
          expectedHash: g.constant(st.currentHash),
          version: g.int(1, 9),
        }),
        4,
      ),
      generated(
        'update-b',
        g.object({
          op: g.constant('update'),
          writer: g.constant('b'),
          rev: g.constant(nextRev),
          fileId: g.constant(st.fileId),
          expectedHash: g.constant(st.currentHash),
          version: g.int(10, 19),
        }),
        4,
      ),
      choice({ op: 'read', fileId: st.fileId }, 2),
      choice({ op: 'delete', fileId: st.fileId, expectedHash: st.currentHash }, 1),
    ];
    if (st.staleHashes.length > 0) {
      out.push(
        choice({
          op: 'update',
          writer: 'stale',
          rev: nextRev,
          fileId: st.fileId,
          expectedHash: st.staleHashes[0],
          version: 99,
        }, 3),
      );
    }
    return out;
  },

  act(w, action) {
    w.hosts.kb.send(action);
  },

  reply(w, sent, reply) {
    const act = sent.action;
    if (act.op === 'create' && reply.status === 200) {
      w.state.fileId = reply.id;
      w.state.rev = 0;
      w.state.currentHash = reply.sha256;
      w.state.currentContent = reply.content;
      w.state.consumedBases = {};
    } else if (act.op === 'update' && reply.status === 200) {
      const base = reply.usedExpectedHash;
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
      const base = reply.usedExpectedHash;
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
      expect(snap.id, 'file-id-stable').toEqual(w.state.fileId);
      expect(snap.sha256, 'http-disk-hash-parity').toEqual(w.state.currentHash);
      expect(snap.docRevision, 'reader-revision-parity').toEqual(w.state.currentHash);
      expect(snap.content, 'http-content-parity').toEqual(w.state.currentContent);
      expect(sha256Text(snap.content), 'sha256-matches-bytes').toEqual(snap.sha256);
    }
  },
});

await serveTests([knowledgeLockModel]);
