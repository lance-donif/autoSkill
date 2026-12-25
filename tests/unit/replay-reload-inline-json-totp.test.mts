import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readJsonInput } from '../../skills/autoskill/app/autoskill/command-input.mts';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mts';

function withTempDir(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-unit-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe(`generateTotp and \${TOTP:NAME}`, () => {
  const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

  it('matches RFC 6238 SHA-1 official test vectors', () => {
    assert.equal(secrets.generateTotp(rfcSecret, 59_000), '287082');
    assert.equal(secrets.generateTotp(rfcSecret, 1_111_111_109_000), '081804');
    assert.equal(secrets.generateTotp(rfcSecret, 1_234_567_890_000), '005924');
    assert.equal(secrets.generateTotp(rfcSecret, 2_000_000_000_000), '279037');
  });

  it('normalizes lowercase, spaces, and Base32 padding', () => {
    const messy = 'gezd gnbv-gy3t qojq gezd gnbv gy3t qojq====';
    assert.equal(secrets.generateTotp(messy, 59_000), '287082');
  });

  it('rejects empty or invalid Base32 secrets', () => {
    assert.throws(() => secrets.generateTotp('   '));
    assert.throws(() => secrets.generateTotp('NOT!VALID!BASE32'));
  });

  it(`collects and resolves \${TOTP:NAME} references`, () => {
    const refs = secrets.references({ code: `\${TOTP:APP_2FA}`, user: `\${ENV:APP_USER}` });
    assert.deepEqual([...refs].sort(), ['APP_2FA', 'APP_USER']);

    withTempDir((root) => {
      secrets.setSecret('APP_2FA', rfcSecret, root);
      const resolved = secrets.resolve(`\${TOTP:APP_2FA}`, root);
      assert.match(String(resolved), /^\d{6}$/);
    });
  });
});

describe('readJsonInput inline JSON', () => {
  const noopStdin = () => '';

  it('parses inline JSON arrays and objects directly', () => {
    assert.deepEqual(readJsonInput('  [{"id":"cookie-banner"}]  ', {}, noopStdin), [{ id: 'cookie-banner' }]);
    assert.deepEqual(readJsonInput('{"enabled":true,"count":2}', {}, noopStdin), { enabled: true, count: 2 });
  });

  it('falls back to reading a file path when inline JSON is invalid', () => {
    withTempDir((root) => {
      const filePath = join(root, '[guards].json');
      writeFileSync(filePath, JSON.stringify([{ ok: true }]), 'utf8');
      assert.deepEqual(readJsonInput(filePath, {}, noopStdin), [{ ok: true }]);
    });
  });
});

describe('PlaywrightDriver.reload in-flight drain', () => {
  it('waits for _inFlightRequests to drain and settle before reloading', async () => {
    const events: string[] = [];
    const driver = new PlaywrightDriver({ timeoutMs: 2000, loadMs: 2000 } as never);
    const fakePage = {
      waitForTimeout: async (ms: number) => {
        await new Promise((r) => setTimeout(r, ms));
      },
      waitForLoadState: async () => {},
      reload: async () => {
        events.push(`reload:${Date.now()}`);
      },
    };
    (driver as unknown as { _requirePage: () => unknown })._requirePage = () => fakePage;
    const inFlight = (driver as unknown as { _inFlightRequests: Set<unknown> })._inFlightRequests;
    const token = { url: '/api/mutation' };
    inFlight.add(token);

    const t0 = Date.now();
    setTimeout(() => {
      events.push(`drained:${Date.now()}`);
      inFlight.delete(token);
    }, 180);

    await driver.reload();
    const elapsed = Date.now() - t0;
    assert.equal(inFlight.size, 0);
    assert.equal(events.length, 2);
    assert.ok(events[0]?.startsWith('drained:'), `expected drain before reload, got ${events.join(', ')}`);
    assert.ok(events[1]?.startsWith('reload:'), `expected reload after drain, got ${events.join(', ')}`);
    assert.ok(elapsed >= 350, `expected drain + quiet debounce >= 350ms, got ${elapsed}ms`);
  });
});
