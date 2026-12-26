// Fan out workspace changes over SSE without a SQLite reader per client.
import { setTimeout as delay } from 'node:timers/promises';
import * as database from '../database.mts';
import * as paths from '../paths.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as taskState from '../task-state.mts';
import { StreamingResponse } from './http.mts';

const ARTIFACT_POLL_MS = 1000;

interface DisconnectableRequest {
  isDisconnected(): boolean;
}

interface StateEventsRouteApp {
  state: Record<string, unknown>;
  get(path: string, handler: (request: unknown) => unknown): unknown;
}

const TypedStreamingResponse = StreamingResponse as unknown as new (
  factory: (req: DisconnectableRequest) => AsyncGenerator<string, void, unknown>,
  options?: { status_code?: number; media_type?: string; headers?: Record<string, string> },
) => unknown;

export class StateEvents {
  _clients: Set<symbol>;
  _closing: boolean;
  _revision: [string, number] | null;
  _watcherLoop: Promise<void> | null;
  _waiters: Set<() => void>;

  constructor() {
    this._clients = new Set();
    this._closing = false;
    this._revision = null;
    this._watcherLoop = null;
    this._waiters = new Set();
  }

  _notifyAll(): void {
    for (const wake of this._waiters) {
      wake();
    }
    this._waiters.clear();
  }

  _waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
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

  _ensureWatcher(): void {
    if (this._watcherLoop || this._closing) return;
    this._watcherLoop = (async () => {
      let lastDb: string | null = null;
      let lastArtifacts: unknown = null;
      let lastArtifactCheck = 0;
      let version: Array<{ revision?: number | string }> = [];
      while (!this._closing && this._clients.size > 0) {
        if (this._revision === null) {
          lastDb = null;
          lastArtifacts = null;
        }
        try {
          const root = paths.workspace();
          const dbStamp = JSON.stringify(database.changeStamp(root));
          const now = performance.now();
          const dbChanged = dbStamp !== lastDb;
          let artifacts: unknown;
          if (dbChanged || lastArtifacts === null || now - lastArtifactCheck >= ARTIFACT_POLL_MS) {
            artifacts = taskState.artifactStamps(root);
            lastArtifactCheck = now;
          } else {
            artifacts = lastArtifacts;
          }
          if (dbChanged || JSON.stringify(artifacts) !== JSON.stringify(lastArtifacts)) {
            if (dbChanged) {
              version = taskState.databaseRevision(root) as Array<{ revision?: number | string }>;
            }
            lastDb = dbStamp;
            lastArtifacts = artifacts;
            const revision = String(taskState.revisionFor(version, artifacts));
            const firstVersion = version[0];
            const sequence = firstVersion ? Number(firstVersion.revision) : 0;
            if (!this._revision || this._revision[0] !== revision || this._revision[1] !== sequence) {
              this._revision = [revision, sequence];
              this._notifyAll();
            }
          }
        } catch (error: unknown) {
          runtimeLog.emitDedup('warn', 'http', 'sse.watch_error', { exc: error as Error });
        }
        await delay(250);
      }
      this._watcherLoop = null;
    })();
  }

  async close(): Promise<void> {
    this._closing = true;
    this._notifyAll();
    const loop = this._watcherLoop;
    if (loop) {
      await loop.catch(() => { /* ignore */ });
    }
  }

  async *messages(request: DisconnectableRequest | null = null): AsyncGenerator<string, void, unknown> {
    if (this._closing) return;
    const client = Symbol('sse-client');
    this._clients.add(client);
    this._ensureWatcher();
    let sent: [string, number] | null = null;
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
        this._notifyAll();
      }
    }
  }
}

export function register(app: StateEventsRouteApp): void {
  const stream = new StateEvents();
  app.state.state_events = stream;

  app.get('/api/events', (_request) => {
    return new TypedStreamingResponse((req) => stream.messages(req), {
      media_type: 'text/event-stream',
      headers: { 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
    });
  });
}
