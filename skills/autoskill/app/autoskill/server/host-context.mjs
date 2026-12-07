// HTTP transport for shared host binding references and read-only context.
import * as hostBindings from '../host-bindings.mjs';
import * as hostContext from '../host-context.mjs';

export function register(app) {
  app.get('/api/host/bindings', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      limit: { type: 'int', default: 20 },
      cursor: { type: 'str', default: null },
    },
  }, ({ host, host_session_id: hostSessionId, limit, cursor }) => (
    hostBindings.listBindings(host, hostSessionId, { limit, cursor })
  ));

  app.post('/api/host/bindings', { body: { required: true } }, ({ body }) => hostBindings.upsert(body));

  app.post('/api/host/bindings/select', { body: { required: true } }, ({ body }) => hostBindings.select(body));

  app.get('/api/host/context', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      binding_id: { type: 'str', default: null },
      limit: { type: 'int', default: 20 },
      cursor: { type: 'str', default: null },
      runs_limit: { type: 'int', default: 10 },
      runs_cursor: { type: 'str', default: null },
      revision_only: { type: 'bool', default: false },
    },
  }, async ({
    host,
    host_session_id: hostSessionId,
    binding_id: bindingId,
    limit,
    cursor,
    runs_limit: runsLimit,
    runs_cursor: runsCursor,
    revision_only: revisionOnly,
  }) => await hostContext.read(host, hostSessionId, {
    bindingId,
    limit,
    cursor,
    runsLimit,
    runsCursor,
    revisionOnly,
  }));

  app.get('/api/host/requests', {
    query: {
      host: { type: 'str' },
      host_session_id: { type: 'str' },
      kind: { type: 'str' },
      key: { type: 'str' },
      scope: { type: 'str', default: '' },
    },
  }, ({ host, host_session_id: hostSessionId, kind, key, scope }) => (
    hostBindings.requestReceipt(host, hostSessionId, { kind, key, scope })
  ));
}
