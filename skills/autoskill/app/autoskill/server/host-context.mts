// HTTP transport for shared host binding references and read-only context.
import * as hostBindings from '../host-bindings.mts';
import * as hostContext from '../host-context.mts';

interface HostRequest {
  headers?: { get?(name: string): string | undefined };
}

interface HostBindingsQuery {
  host: string;
  host_session_id: string;
  limit: number;
  cursor: string | null;
}

interface HostContextQuery {
  request?: HostRequest;
  host: string;
  host_session_id: string;
  agent_id: string | null;
  binding_id: string | null;
  limit: number;
  cursor: string | null;
  runs_limit: number;
  runs_cursor: string | null;
  revision_only: boolean;
}

interface HostRequestsQuery {
  host: string;
  host_session_id: string;
  kind: string;
  key: string;
  scope: string;
}

interface HostRouteApp {
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: HostBindingsQuery) => unknown): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: HostContextQuery) => unknown): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: HostRequestsQuery) => unknown): unknown;
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { body: unknown }) => unknown): unknown;
}

export function register(app: HostRouteApp): void {
  app.get('/api/host/bindings', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      limit: { type: 'int', default: 20 },
      cursor: { type: 'str', default: null },
    },
  }, ({ host, host_session_id: hostSessionId, limit, cursor }: HostBindingsQuery) => (
    (hostBindings.listBindings as unknown as (h: string, s: string, opts: Record<string, unknown>) => unknown)(host, hostSessionId, { limit, cursor })
  ));

  app.post('/api/host/bindings', { body: { required: true } }, ({ body }) => hostBindings.upsert(body));

  app.post('/api/host/bindings/select', { body: { required: true } }, ({ body }) => hostBindings.select(body));

  app.get('/api/host/context', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      agent_id: { type: 'str', default: null },
      binding_id: { type: 'str', default: null },
      limit: { type: 'int', default: 20 },
      cursor: { type: 'str', default: null },
      runs_limit: { type: 'int', default: 10 },
      runs_cursor: { type: 'str', default: null },
      revision_only: { type: 'bool', default: false },
    },
  }, async ({
    request,
    host,
    host_session_id: hostSessionId,
    agent_id: queryAgentId,
    binding_id: bindingId,
    limit,
    cursor,
    runs_limit: runsLimit,
    runs_cursor: runsCursor,
    revision_only: revisionOnly,
  }: HostContextQuery) => {
    let headerAgentId = '';
    const b64 = request?.headers?.get?.('x-autoskill-agent-id-b64');
    if (b64) {
      try {
        headerAgentId = Buffer.from(String(b64).trim(), 'base64url').toString('utf8').trim();
      } catch {
        headerAgentId = '';
      }
    }
    if (!headerAgentId) {
      headerAgentId = String(request?.headers?.get?.('x-autoskill-agent-id') || '').trim();
    }
    return await (hostContext.read as unknown as (h: string, s: string, opts: Record<string, unknown>) => Promise<unknown>)(host, hostSessionId, {
      bindingId,
      limit,
      cursor,
      runsLimit,
      runsCursor,
      revisionOnly,
      agentId: headerAgentId || String(queryAgentId || '').trim(),
    });
  });

  app.get('/api/host/requests', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      kind: { type: 'str' },
      key: { type: 'str' },
      scope: { type: 'str', default: '' },
    },
  }, ({ host, host_session_id: hostSessionId, kind, key, scope }: HostRequestsQuery) => (
    (hostBindings.requestReceipt as unknown as (h: string, s: string, opts: Record<string, unknown>) => unknown)(host, hostSessionId, { kind, key, scope })
  ));
}
