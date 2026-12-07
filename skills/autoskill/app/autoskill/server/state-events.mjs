// Fan out workspace changes over SSE without a SQLite reader per client.
import { setTimeout as delay } from 'node:timers/promises';
import * as database from '../database.mjs';
import * as paths from '../paths.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as taskState from '../task-state.mjs';
import { StreamingResponse } from './http.mjs';

const ARTIFACT_POLL_MS = 1000;

export class StateEvents {
  constructor() {
    this._clients = new Set();
    this._closing = false;
    this._revision = null;
    this._watcherLoop = null;
    this._waiters = new Set();
  }

  _notifyAll() {
    for (const wake of this._waiters) wake();
    this._waiters.clear();
  }

  _waitForChange(timeoutMs) {
    return new Promise((resolve) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        this._waiters.delete(done);
        resolve();
      };
      this._waiters.add(done);
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    });
  }

  _ensureWatcher() {
    if (this._watcherLoop || this._closing) return;
    this._watcherLoop = (async () => {
      let lastDb = null;
      let lastArtifacts = null;
      let lastArtifactCheck = 0;
      let version = [];
      while (!this._closing && this._clients.size > 0) {
        try {
          const root = paths.workspace();
          const dbStamp = JSON.stringify(database.changeStamp(root));
          const now = performance.now();
          const dbChanged = dbStamp !== lastDb;
          let artifacts;
          if (dbChanged || lastArtifacts === null || now - lastArtifactCheck >= ARTIFACT_POLL_MS) {
            artifacts = taskState.artifactStamps(root);
            lastArtifactCheck = now;
          } else {
            artifacts = lastArtifacts;
          }
          if (dbChanged || JSON.stringify(artifacts) !== JSON.stringify(lastArtifacts)) {
            if (dbChanged) {
              version = taskState.databaseRevision(root);
            }
            lastDb = dbStamp;
            lastArtifacts = artifacts;
            const revision = taskState.revisionFor(version, artifacts);
            const sequence = version.length ? Number(version[0].revision) : 0;
            if (!this._revision || this._revision[0] !== revision || this._revision[1] !== sequence) {
              this._revision = [revision, sequence];
              this._notifyAll();
            }
          }
        } catch (error) {
          runtimeLog.emitDedup('warn', 'http', 'sse.watch_error', { exc: error });
        }
        await delay(250);
      }
      this._watcherLoop = null;
    })();
  }

  async close() {
    this._closing = true;
    this._notifyAll();
    const loop = this._watcherLoop;
    if (loop) {
      await loop.catch(() => { /* ignore */ });
    }
  }

  async *messages(request = null) {
    if (this._closing) return;
    const client = Symbol('sse-client');
    this._clients.add(client);
    this._ensureWatcher();
    let sent = null;
    try {
      while (!this._closing) {
        if (request?.isDisconnected()) break;
        const update = this._revision;
        if (update && (!sent || sent[0] !== update[0] || sent[1] !== update[1])) {
          sent = update;
          const [revision, sequence] = update;
          const data = JSON.stringify({ revision, scope: 'workspace', sequence });
          yield `id: ${revision}\nevent: revision\ndata: ${data}\n\n`;
          continue;
        }
        await this._waitForChange(15_000);
        if (this._closing || (request?.isDisconnected())) break;
        if (!this._revision || (sent && sent[0] === this._revision[0] && sent[1] === this._revision[1])) {
          yield ': keep-alive\n\n';
        }
      }
    } finally {
      this._clients.delete(client);
      if (this._clients.size === 0) {
        this._revision = null;
      }
    }
  }
}

export function register(app) {
  const stream = new StateEvents();
  app.state.state_events = stream;

  app.get('/api/events', (_request) => {
    return new StreamingResponse((req) => stream.messages(req), {
      media_type: 'text/event-stream',
      headers: { 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
    });
  });
}
