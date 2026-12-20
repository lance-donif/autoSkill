import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter as nativeDelimiter, join } from 'node:path';
import { Socket } from 'node:net';
import { describe } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { scrubText as scrubPluginText } from '../../plugin/runtime-log.mts';
import * as bridge from '../../skills/autoskill/app/autoskill/bridge.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import { scrubText as scrubAppText } from '../../skills/autoskill/app/autoskill/runtime-log.mts';
import { createApp } from '../../skills/autoskill/app/autoskill/server/app.mts';

const REMOTE_HOSTS = [
  'evil.example.com',
  `${[10, 20, 30, 40].join('.')}:8787`,
  `${[192, 168, 1, 99].join('.')}:8787`,
  'center-remote.internal:9000',
] as const;

const REMOTE_CLIENTS = [
  [203, 0, 113, 10].join('.'),
  [10, 0, 0, 5].join('.'),
  [192, 168, 1, 25].join('.'),
] as const;

const SENSITIVE_ADMIN_ROUTES: readonly { method: string; path: string }[] = [
  { method: 'POST', path: '/api/bridge' },
  { method: 'POST', path: '/api/browser/raw' },
  { method: 'POST', path: '/api/shares/import' },
  { method: 'POST', path: '/api/shares/upload' },
  { method: 'PUT', path: '/api/secrets/demo' },
  { method: 'GET', path: '/api/settings' },
  { method: 'PUT', path: '/api/settings' },
  { method: 'GET', path: '/api/diagnostics/logs' },
  { method: 'GET', path: '/api/system/patch-status' },
  { method: 'POST', path: '/api/system/apply-patch' },
];

async function invokeApp(
  app: ReturnType<typeof createApp>,
  opts: { method: string; path: string; hostHeader: string; clientIp: string; extraHeaders?: Record<string, string>; body?: string },
): Promise<number> {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: opts.clientIp, configurable: true });
  const req = new IncomingMessage(socket);
  req.method = opts.method;
  req.url = opts.path;
  req.headers = { host: opts.hostHeader, 'content-type': 'application/json', ...(opts.extraHeaders ?? {}) };
  if (opts.body !== undefined) {
    req.push(Buffer.from(opts.body, 'utf8'));
    req.push(null);
  }
  const res = new ServerResponse(req);
  let statusCode = 0;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((code: number, ...rest: unknown[]) => {
    statusCode = code;
    return origWriteHead(code, ...(rest as [string | undefined]));
  }) as ServerResponse['writeHead'];
  const done = new Promise<void>((resolve) => {
    res.once('finish', () => resolve());
    res.once('close', () => resolve());
    const origEnd = res.end.bind(res);
    res.end = ((...args: Parameters<ServerResponse['end']>) => {
      if (statusCode === 0) statusCode = res.statusCode;
      const result = origEnd(...args);
      resolve();
      return result;
    }) as ServerResponse['end'];
  });
  req.push(null);
  await Promise.resolve(app.handle(req, res));
  await done;
  socket.destroy();
  return statusCode || res.statusCode;
}

describe('Stage 0 L4 PBT — Security, redaction, normalization, bridge fail-closed, and NODE_PATH invariants', () => {
  const centerApp = createApp(8787, { startWorker: false, role: 'center' });

  propTest(
    'P0-1: role=center rejects remote host/client requests on every sensitive admin route with 403',
    property(
      gen.constantFrom(...SENSITIVE_ADMIN_ROUTES),
      gen.constantFrom(...REMOTE_HOSTS),
      gen.constantFrom(...REMOTE_CLIENTS),
      async (route, hostHeader, clientIp, cx) => {
        cx.collect(`${route.method} ${route.path}`);
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p0-1-'));
        try {
          const status = await paths.withWorkspace(root, () =>
            invokeApp(centerApp, {
              method: route.method,
              path: route.path,
              hostHeader,
              clientIp,
            }),
          );
          assert.equal(
            status,
            403,
            `Expected 403 for center remote request ${route.method} ${route.path} host=${hostHeader} client=${clientIp}, got ${status}`,
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 40 }),
  );

  const secretTokenGen = gen.string({ charset: 'alphanumeric', minLength: 10, maxLength: 20 });
  const secretFormatGen = gen.constantFrom(
    (s: string) => `Authorization: Bearer ${s}`,
    (s: string) => `Authorization: Basic ${s}`,
    (s: string) => `password=${s}`,
    (s: string) => `token=${s}`,
    (s: string) => `access_token=${s}`,
    (s: string) => `refresh_token=${s}`,
    (s: string) => `api_key=${s}`,
    (s: string) => `credential=${s}`,
    (s: string) => `{"password":"${s}"}`,
    (s: string) => `{"access_token":"${s}"}`,
    (s: string) => `Cookie: session=${s}`,
    (s: string) => `Cookie: theme=light; custom_sid=${s}`,
    (s: string) => `{"password":"prefix ${s} suffix"}`,
    (s: string) => `X-Api-Key: ${s}`,
  );

  propTest(
    'P0-2: app and plugin scrubText() leave zero residual of random plaintext credentials',
    property(
      secretTokenGen,
      secretFormatGen,
      gen.bool(),
      (secret, format, storeInCredentials, cx) => {
        const sample = format(secret);
        cx.collect(sample.slice(0, 12));
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p0-2-'));
        try {
          if (storeInCredentials) {
            const localDir = join(root, '.local');
            mkdirSync(localDir, { recursive: true });
            writeFileSync(join(localDir, 'credentials.json'), JSON.stringify({ demo_secret: secret }), 'utf8');
          }
          const appCleaned = scrubAppText(sample, null, root);
          assert.equal(
            appCleaned.includes(secret),
            false,
            `app scrubText leaked secret in format "${sample.slice(0, 24)}..." -> "${appCleaned}"`,
          );
          const pluginCleaned = scrubPluginText(sample, undefined, root);
          assert.equal(
            pluginCleaned.includes(secret),
            false,
            `plugin scrubText leaked secret in format "${sample.slice(0, 24)}..." -> "${pluginCleaned}"`,
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 80 }),
  );

  const emptyLikeGen = gen.constantFrom<null | undefined | string>(null, undefined, '');

  propTest(
    'P1-3: normalizing null / undefined / empty-string platform fields never emits literal "None"',
    property(
      gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 10 }),
      emptyLikeGen,
      (platformId, emptyVal, cx) => {
        cx.collect(emptyVal === null ? 'null' : emptyVal === undefined ? 'undefined' : 'empty-string');
        const catalog: Parameters<typeof platformAccounts.putPlatform>[0] = { schema: 1, platforms: {}, accounts: {} };
        const record = platformAccounts.putPlatform(catalog, platformId, {
          name: `Plat-${platformId}`,
          login_url: emptyVal,
        });
        assert.notEqual(
          record.login_url,
          'None',
          `login_url normalized ${JSON.stringify(emptyVal)} to literal "None"`,
        );
      },
    ).withOptions({ maxRuns: 40 }),
  );

  const malformedArgvGen = gen.oneOf(
    gen.string({ charset: 'alphanumeric', minLength: 3, maxLength: 12 }).map((flag) => [`--unknown-${flag}`]),
    gen.constantFrom(
      ['browser', '--out'],
      ['run', '--nonexistent-option-99'],
      ['__not_a_real_command__'],
      ['secret', '--invalid-flag'],
    ),
  );

  propTest(
    'P1-5: bridge.check() fails closed (throws) on malformed argv inputs',
    property(malformedArgvGen, (argv, cx) => {
      cx.collect(argv[0] ?? 'empty');
      assert.throws(
        () => bridge.check([...argv]),
        `Expected bridge.check(${JSON.stringify(argv)}) to throw (fail-closed), but it returned silently`,
      );
    }).withOptions({ maxRuns: 40 }),
  );

  const segmentWithSpecialsGen = gen.record({
    drive: gen.constantFrom('C:', 'D:', 'E:'),
    folder: gen.string({ charset: 'alphanumeric', minLength: 2, maxLength: 8 }),
    spaceTail: gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 6 }),
    hashTag: gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 6 }),
  });

  propTest(
    'P0-2b: raw unprefixed platform password written to SQLite WAL is scrubbed by both app and plugin',
    property(
      secretTokenGen,
      (secret) => {
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p0-2b-'));
        try {
          mkdirSync(join(root, '.local'), { recursive: true });
          writeFileSync(join(root, '.local', 'credentials.json'), '{}', 'utf8');
          // Warm up both caches BEFORE writing to SQLite WAL.
          scrubAppText('warmup', null, root);
          scrubPluginText('warmup', undefined, root);
          platformAccounts.upsertAccount(
            'pbt-wal-acc',
            { platform_id: 'pbt-plat', username: 'pbt-user', password: secret },
            root,
          );
          const raw = `raw error payload ${secret} trailing`;
          assert.equal(scrubAppText(raw, null, root).includes(secret), false, 'app leaked WAL password');
          assert.equal(scrubPluginText(raw, undefined, root).includes(secret), false, 'plugin leaked WAL password');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 20 }),
  );

  propTest(
    'P0-2c: secrets.getSecret fails fast on deprecated enc:v1: leftover strings',
    property(
      secretTokenGen,
      (payload) => {
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p0-2c-'));
        try {
          mkdirSync(join(root, '.local'), { recursive: true });
          writeFileSync(
            join(root, '.local', 'credentials.json'),
            JSON.stringify({ LEGACY_KEY: `enc:v1:${payload}` }),
            'utf8',
          );
          assert.throws(() => secrets.getSecret('LEGACY_KEY', root), /已废弃的旧版加密格式/);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 20 }),
  );

  propTest(
    'P1-5b: createApp binds an instance-level bridgeToken and enforces 401/403/pass on POST /api/bridge',
    property(
      gen.int({ min: 1, max: 5 }),
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p1-5b-'));
        const prevBridge = process.env.AUTOSKILL_BRIDGE;
        process.env.AUTOSKILL_BRIDGE = 'on';
        try {
          await paths.withWorkspace(root, async () => {
            const inst = createApp(8787, { startWorker: false, role: 'dev' });
            const token = (inst.state as { bridgeToken?: string }).bridgeToken;
            assert.equal(typeof token, 'string');
            assert.ok((token ?? '').length >= 32);
            const r401 = await invokeApp(inst, {
              method: 'POST',
              path: '/api/bridge',
              hostHeader: '127.0.0.1:8787',
              clientIp: '127.0.0.1',
              extraHeaders: { 'x-autoskill-bridge': '1' },
              body: JSON.stringify({ argv: ['version'] }),
            });
            assert.equal(r401, 401);
            const r403 = await invokeApp(inst, {
              method: 'POST',
              path: '/api/bridge',
              hostHeader: '127.0.0.1:8787',
              clientIp: '127.0.0.1',
              extraHeaders: { 'x-autoskill-bridge': '1', 'x-autoskill-bridge-token': 'bad-token' },
              body: JSON.stringify({ argv: ['version'] }),
            });
            assert.equal(r403, 403);
            const rOk = await invokeApp(inst, {
              method: 'POST',
              path: '/api/bridge',
              hostHeader: '127.0.0.1:8787',
              clientIp: '127.0.0.1',
              extraHeaders: { 'x-autoskill-bridge': '1', 'x-autoskill-bridge-token': token ?? '' },
              body: JSON.stringify({ argv: [] }),
            });
            assert.notEqual(rOk, 401);
            assert.notEqual(rOk, 403);
          });
        } finally {
          if (prevBridge === undefined) delete process.env.AUTOSKILL_BRIDGE;
          else process.env.AUTOSKILL_BRIDGE = prevBridge;
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 4 }),
  );

  propTest(
    'P2-11: runner-execute NODE_PATH parsing must be cross-platform (; / drive letters / spaces / #)',
    property(segmentWithSpecialsGen, segmentWithSpecialsGen, (first, second) => {
      const winFirst = `${first.drive}\\Users\\${first.folder} ${first.spaceTail}\\pkg#${first.hashTag}`;
      const winSecond = `${second.drive}\\Opt\\${second.folder} ${second.spaceTail}`;
      const winNodePath = `${winFirst};${winSecond}`;

      const runnerSource = readFileSync(
        join(process.cwd(), 'skills/autoskill/app/autoskill/runner-execute.mts'),
        'utf8',
      );
      const usesHardcodedColonSplit = /NODE_PATH[\s\S]{0,40}\.split\(\s*':'\s*\)/.test(runnerSource);
      const usesRawFileUrlTemplate = /new URL\(\s*`file:\/\/\$\{base\}\/p-limit\/index\.js`\s*\)/.test(runnerSource);

      assert.equal(
        usesHardcodedColonSplit,
        false,
        `runner-execute.mts hardcodes .split(':') which breaks Windows NODE_PATH="${winNodePath}"`,
      );
      assert.equal(
        usesRawFileUrlTemplate,
        false,
        `runner-execute.mts interpolates file://\${base}/... without pathToFileURL(), breaking spaces/# in "${winFirst}"`,
      );

      // Reference property: delimiter-aware split + pathToFileURL preserves entries with spaces and '#'.
      const parsed = winNodePath.split(winNodePath.includes(';') ? ';' : nativeDelimiter).filter(Boolean);
      assert.deepEqual(parsed, [winFirst, winSecond]);
      const encoded = pathToFileURL(join('/tmp', `${first.folder} ${first.spaceTail}`, `dir#${first.hashTag}`, 'p-limit/index.js'));
      assert.equal(encoded.hash, '', 'pathToFileURL must percent-encode # so it is not parsed as a URL fragment');
      assert.ok(encoded.pathname.includes('%20'), 'pathToFileURL must percent-encode spaces');
    }).withOptions({ maxRuns: 25 }),
  );
});
