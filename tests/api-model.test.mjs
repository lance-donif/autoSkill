import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = new EventTarget();
const { api, ApiError, prefetchApi } = await import('../frontend/js/core.js');
delete globalThis.window;

// formal/Api.lean classify: exhaust every status accepted by the Response
// constructor, with and without a validator and with both decode outcomes.
test('api partitions responses into payload, validated 304 and HTTP errors', async t => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const details = { detail: 'server message', code: 'example' };
  for (let status = 200; status <= 599; status++) {
    for (const knownRevision of [undefined, 'rev1']) {
      const bodies = [204, 205, 304].includes(status) ? [null] : [null, details];
      for (const data of bodies) {
        response = new Response(data ? JSON.stringify(data) : null, { status });
        const result = api('/cases', { knownRevision });
        if (status < 300) {
          assert.deepEqual(await result, data);
        } else if (status === 304 && knownRevision) {
          assert.deepEqual(await result, { revision: knownRevision });
        } else {
          await assert.rejects(result, error => {
            assert.ok(error instanceof ApiError);
            assert.equal(error.status, status);
            assert.equal(error.message, data?.detail ?? `请求没有成功（${status}）`);
            assert.equal(error.code, data?.code);
            assert.deepEqual(error.details, data);
            return true;
          });
        }
      }
    }
  }
});

test('api sends validators, serializes JSON and preserves multipart boundaries', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  for (const knownRevision of [undefined, 'r1']) {
    for (const body of [undefined, null, false, { id: 1 }, new FormData()]) {
      const method = body === undefined ? 'GET' : 'POST';
      await assert.rejects(api('/tasks', { method, body, knownRevision }), ApiError);
      const [url, request] = fetch.mock.calls.at(-1).arguments;
      assert.equal(url, '/api/tasks');
      assert.equal(request.method, method);
      const headers = knownRevision ? { 'If-None-Match': '"r1"' } : {};
      if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
      assert.deepEqual(request.headers, headers);
      assert.equal(request.body, body instanceof FormData ? body : JSON.stringify(body));
    }
  }
});

// formal/Api.lean take: inspect the next plain GET to observe the hidden cache.
test('prefetch entries are single use, expire at 5000 ms and are invalidated by writes', async t => {
  let now = 0;
  let count = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => Response.json(++count));
  for (const present of [false, true])
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
      for (const knownRevision of [undefined, 'r1'])
        for (const signal of [undefined, new AbortController().signal])
          for (const age of [0, 4999, 5000, 5001]) {
            const key = '/projects';
            const initial = count;
            if (present) prefetchApi(key);
            now += age;
            const conditional = Boolean(knownRevision || signal);
            const fresh = present && age < 5000;
            const reuse = fresh && method === 'GET' && !conditional;
            const retained = fresh && method === 'GET' && conditional;
            const first = await api(method === 'GET' ? key : '/tasks', { method, knownRevision, signal });
            const afterFirst = initial + Number(present) + Number(!reuse);
            assert.equal(first, afterFirst);
            assert.equal(await api(key), retained ? initial + 1 : afterFirst + 1);
            assert.equal(await api(key), afterFirst + 2 - Number(retained));
          }
});
