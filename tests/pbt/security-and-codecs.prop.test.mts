import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { caseOutcome } from '../../skills/autoskill/app/autoskill/case-outcome.mts';
import * as patchUpdate from '../../skills/autoskill/app/autoskill/patch-update.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import { safeArgv, scrubText as scrubAppText } from '../../skills/autoskill/app/autoskill/runtime-log.mts';
import { createApp, isCenterLocalOnlyPath } from '../../skills/autoskill/app/autoskill/server/app.mts';
import { METHOD_DEFLATED, packZip } from '../../skills/autoskill/app/autoskill/zip.mts';

interface PreviewVerdictsModule {
  resultOutcome: (row: Record<string, unknown>) => string;
}
const previewVerdictsPath = '../../preview/verdicts.js';
const { resultOutcome: previewResultOutcome } = (await import(previewVerdictsPath)) as PreviewVerdictsModule;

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

void describe('Stage 0 L4 PBT — Security, redaction, normalization, bridge fail-closed, and NODE_PATH invariants', () => {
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
          else {
            process.env.AUTOSKILL_BRIDGE = prevBridge;
          }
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

  propTest(
    'P0-2d: single-quoted secrets with spaces are scrubbed identically by app and plugin',
    property(
      secretTokenGen,
      gen.constantFrom('password', 'token', 'access_token', 'api_key', 'x-access-token'),
      (secret, key) => {
        const samples = [
          `{'${key}': 'lead ${secret} trail'}`,
          `{"${key}": 'alpha ${secret} omega'}`,
          `{'${key}':'${secret} with spaces'}`,
        ];
        const root = mkdtempSync(join(tmpdir(), 'autoskill-p0-2d-'));
        try {
          for (const sample of samples) {
            const appClean = scrubAppText(sample, null, root);
            const pluginClean = scrubPluginText(sample, undefined, root);
            assert.equal(appClean.includes(secret), false, `app leaked single-quoted secret in ${sample}`);
            assert.equal(pluginClean.includes(secret), false, `plugin leaked single-quoted secret in ${sample}`);
            assert.equal(appClean, pluginClean, `app/plugin scrubText divergence on ${sample}`);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 30 }),
  );

  propTest(
    'P0-2e: safeArgv redacts secrets behind leading global flags, --api-key=, and -p',
    property(
      secretTokenGen,
      gen.constantFrom('--api-key', '--x-api-key', '--token', '--password'),
      (secret, flag) => {
        const root = mkdtempSync(join(tmpdir(), 'autoskill-safe-argv-'));
        try {
          const argvGlobal = ['--root', root, '--format', 'json', 'secret', 'set', 'DEMO_KEY', secret];
          const outGlobal = safeArgv(argvGlobal, root);
          assert.equal(outGlobal.includes(secret), false, `safeArgv leaked secret after global flags: ${outGlobal}`);

          const outEq = safeArgv(['run', `${flag}=${secret}`], root);
          assert.equal(outEq.includes(secret), false, `safeArgv leaked ${flag}= secret: ${outEq}`);

          const outShortP = safeArgv(['login', '-p', secret], root);
          assert.equal(outShortP.includes(secret), false, `safeArgv leaked -p secret: ${outShortP}`);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 30 }),
  );

  propTest(
    'P0-1b: isCenterLocalOnlyPath blocks /api/platform-accounts and /api/platforms prefixes and remote center calls get 403',
    property(
      gen.constantFrom('/api/platform-accounts', '/api/platform-accounts/acc-1', '/api/platforms', '/api/platforms/p-1'),
      gen.constantFrom(...REMOTE_HOSTS),
      gen.constantFrom(...REMOTE_CLIENTS),
      async (routePath, hostHeader, clientIp) => {
        assert.equal(isCenterLocalOnlyPath(routePath), true, `expected local-only for ${routePath}`);
        const root = mkdtempSync(join(tmpdir(), 'autoskill-center-plat-'));
        try {
          const status = await paths.withWorkspace(root, () =>
            invokeApp(centerApp, {
              method: 'GET',
              path: routePath,
              hostHeader,
              clientIp,
            }),
          );
          assert.equal(status, 403, `expected 403 for center remote GET ${routePath}, got ${status}`);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ).withOptions({ maxRuns: 16 }),
  );

  propTest(
    'P0-3: patch-update rejects writes traversing an intermediate ancestor symlink',
    property(secretTokenGen, (tag) => {
      const base = mkdtempSync(join(tmpdir(), 'autoskill-patch-link-'));
      try {
        const root = join(base, 'bundle');
        const outside = join(base, 'outside');
        const skillDir = join(root, 'autoskill');
        mkdirSync(join(root, 'plugin'), { recursive: true });
        mkdirSync(skillDir, { recursive: true });
        mkdirSync(outside, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sym-test', version: '3.4.12' }), 'utf8');
        writeFileSync(join(skillDir, 'SKILL.md'), '# test\n', 'utf8');
        const linkDir = join(root, 'plugin', 'nested');
        symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

        const payload = Buffer.from(`escaped-${tag}`, 'utf8');
        const hash = createHash('sha256').update(payload).digest('hex');
        const manifest = {
          format: 1,
          kind: 'autoskill-incremental',
          version: '3.4.13',
          files: { 'plugin/nested/deep/pwn.txt': hash },
        };
        const zipPath = join(base, 'patch.zip');
        writeFileSync(
          zipPath,
          packZip([
            { name: 'patch-manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8'), method: METHOD_DEFLATED },
            { name: 'plugin/nested/deep/pwn.txt', data: payload, method: METHOD_DEFLATED },
          ], { deterministic: true }),
        );
        assert.throws(
          () => patchUpdate.applyPatchZip(zipPath, { skillDir }),
          /符号链接|越界/,
        );
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }).withOptions({ maxRuns: 8 }),
  );

  propTest(
    'P1-diff: backend caseOutcome and preview/verdicts.js agree on empty turns/assertions and reused: true',
    property(
      gen.constantFrom('Pass', 'Fail', 'Blocked', 'NotRun', 'Cancelled'),
      gen.bool(),
      gen.bool(),
      gen.bool(),
      gen.constantFrom<null | boolean>(null, true, false),
      (status, evidenceValid, reused, hasDuration, targetStarted) => {
        const detail: Record<string, unknown> = {
          turns: [],
          assertions: [],
          steps: [],
          setup_cases: [],
          reused,
          business_status: reused ? undefined : 'Pass',
          duration_ms: hasDuration ? 12 : 0,
        };
        if (targetStarted !== null) detail.target_started = targetStarted;
        const backend = caseOutcome({ status }, detail, evidenceValid);
        const frontend = previewResultOutcome({
          status,
          detail,
          duration_ms: hasDuration ? 12 : 0,
          state: { evidence: evidenceValid ? 'valid' : 'invalid' },
        });
        assert.equal(
          frontend,
          backend,
          `verdict mismatch status=${status} ev=${evidenceValid} reused=${reused} dur=${hasDuration} started=${String(targetStarted)}: backend=${backend} frontend=${frontend}`,
        );
      },
    ).withOptions({ maxRuns: 60 }),
  );
});
