import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { join } from 'node:path';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as api from '../skills/autoskill/app/autoskill/replay/api.mjs';

function withEnv(patch, fn) {
  const saved = new Map();
  for (const key of Object.keys(patch)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of saved.entries()) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    });
}

test('sync HTTP client honors actual DSH bypass environment against loopback server', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const body = JSON.stringify({ answer: 'ready' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const proxy = `http://mock-user:mock-pass@127.0.0.1:${port}`;
  const folder = mkdtempSync(join(tmpdir(), 'autoskill-proxy-'));

  try {
    await withEnv({
      AUTOSKILL_WORKSPACE: folder,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1]',
      no_proxy: 'localhost,127.0.0.1,::1,[::1]',
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      all_proxy: proxy,
    }, async () => {
      const client = api.newClient({ timeout_seconds: 5 });
      try {
        const res = await client.request('GET', `${origin}/sync`);
        assert.deepEqual(JSON.parse(res.text), { answer: 'ready' });
      } finally {
        await client.close();
      }
      assert.ok(requests.includes('/sync'));
      assert.equal(process.env.HTTP_PROXY, proxy);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});

test('IPv6 normalization keeps business domain, port, and scheme scope', async () => {
  const bypass = '.business.invalid,api.exact.invalid:8443,[2001:db8::2]:8443,[::1],http://scheme.invalid:8080,[literal-business-name]';
  const proxy = 'http://mock-user:mock-pass@127.0.0.1:9999';
  await withEnv({
    NO_PROXY: 'ignored-upper.invalid',
    no_proxy: bypass,
    HTTP_PROXY: proxy,
    http_proxy: proxy,
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    ALL_PROXY: proxy,
    all_proxy: proxy,
  }, () => {
    paths.configureHttpEnvironment();
    assert.ok(process.env.no_proxy.includes('[literal-business-name]'));
    const cleaned = process.env.no_proxy.replace(',[literal-business-name]', '');
    process.env.no_proxy = cleaned;
    process.env.NO_PROXY = cleaned;

    const cases = [
      ['http://api.business.invalid', true],
      ['http://business.invalid', false],
      ['https://api.exact.invalid:8443', true],
      ['https://api.exact.invalid:8444', false],
      ['http://[2001:db8::2]:8443', true],
      ['http://[2001:db8::2]:8444', false],
      ['http://[::1]:9321', true],
      ['http://scheme.invalid:8080', true],
      ['https://scheme.invalid:8080', false],
    ];
    for (const [url, direct] of cases) {
      assert.equal(api.shouldBypassProxy(url), direct, `Expected ${url} bypass=${direct}`);
      assert.equal(api.resolveProxyUrl(url) === null, direct, `Expected ${url} proxy null=${direct}`);
    }
  });
});

test('explicit empty lowercase no_proxy does not inherit uppercase NO_PROXY', async () => {
  await withEnv({
    NO_PROXY: 'business.invalid',
    no_proxy: '',
  }, () => {
    paths.configureHttpEnvironment();
    assert.ok(!process.env.no_proxy.includes('business.invalid'));
    assert.equal(process.env.NO_PROXY, process.env.no_proxy);
  });
});

test('resolveProxyUrl respects lowercase precedence and ALL_PROXY fallback', () => {
  const env = {
    HTTP_PROXY: 'http://upper-http:8080',
    http_proxy: 'http://lower-http:8080',
    ALL_PROXY: 'socks5://upper-all:1080',
    all_proxy: 'socks5://lower-all:1080',
  };
  assert.equal(api.resolveProxyUrl('http://public.example.test/api', env), 'http://lower-http:8080');
  assert.equal(api.resolveProxyUrl('https://public.example.test/api', env), 'socks5://lower-all:1080');
  assert.equal(
    api.resolveProxyUrl('https://public.example.test/api', { HTTPS_PROXY: 'http://upper-https:8443', https_proxy: '' }),
    null,
  );
});

test('routes HTTP traffic through an actual local HTTP proxy when not bypassed', async () => {
  const seen = [];
  const proxyServer = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers['proxy-authorization'] || null });
    const body = JSON.stringify({ proxied: true });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const port = proxyServer.address().port;

  try {
    await withEnv({
      http_proxy: undefined,
      HTTP_PROXY: `http://mock-u1:mock-p1@127.0.0.1:${port}`,
      NO_PROXY: '',
      no_proxy: '',
    }, async () => {
      const client = api.newClient({ timeout_seconds: 5 });
      try {
        const res = await client.request('GET', 'http://example.invalid/ping');
        assert.equal(res.statusCode, 200);
        assert.deepEqual(JSON.parse(res.text), { proxied: true });
        assert.equal(seen.length, 1);
        assert.ok(seen[0].auth?.startsWith('Basic '));
      } finally {
        await client.close();
      }
    });
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test('createDispatcher and newClient support ALL_PROXY with all:// prefix', async () => {
  const seen = [];
  const proxyServer = http.createServer((req, res) => {
    seen.push(req.url);
    const body = JSON.stringify({ proxiedAll: true });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const port = proxyServer.address().port;

  try {
    await withEnv({
      http_proxy: undefined,
      HTTP_PROXY: undefined,
      https_proxy: undefined,
      HTTPS_PROXY: undefined,
      all_proxy: undefined,
      ALL_PROXY: `all://127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    }, async () => {
      const client = api.newClient({ timeout_seconds: 5 });
      try {
        const res = await client.request('GET', 'http://business.invalid/via-all-scheme');
        assert.equal(res.statusCode, 200);
        assert.deepEqual(JSON.parse(res.text), { proxiedAll: true });
        assert.deepEqual(seen, ['http://business.invalid/via-all-scheme']);
      } finally {
        await client.close();
      }
    });
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});
