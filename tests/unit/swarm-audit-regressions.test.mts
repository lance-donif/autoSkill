import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';

import { compactionCheckpoint } from '../../plugin/host-compaction.mts';
import { HostJournal } from '../../plugin/host-journal.mts';
import { HostService } from '../../plugin/host-service.mts';
import { isPositiveLoginFlow } from '../../skills/autoskill/app/autoskill/case-key.mts';
import { wouldCreateParentCycle } from '../../skills/autoskill/app/autoskill/inventory/state-tree.mts';
import { acquireAccountLease, upsertAccount } from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import { resolve, withValues } from '../../skills/autoskill/app/autoskill/secrets.mts';
import { Request } from '../../skills/autoskill/app/autoskill/server/http.mts';
import { appendDesignPlan, getLifecycle } from '../../skills/autoskill/app/autoskill/testing/lifecycle.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Swarm audit regressions', () => {
  it('HostJournal.saveLifecycle preserves replace_frozen_case_ids and blocks stale versions', async () => {
    const dir = makeTempDir('autoskill-journal-');
    try {
      const journal = new HostJournal(dir);
      await journal.saveLifecycle('scope-1', {
        project_id: 'proj-1',
        design_version: 2,
        design_hash: 'h2',
        frozen_case_ids: ['TC-1', 'TC-2', 'TC-3'],
      });
      const replaced = await journal.saveLifecycle('scope-1', {
        project_id: 'proj-1',
        design_version: 3,
        design_hash: 'h3',
        frozen_case_ids: ['TC-2'],
        replace_frozen_case_ids: true,
      });
      assert.deepEqual(replaced?.frozen_case_ids, ['TC-2']);
      assert.equal(replaced?.design_version, 3);
      assert.equal('replace_frozen_case_ids' in (replaced ?? {}), false);

      const afterStale = await journal.saveLifecycle('scope-1', {
        project_id: 'proj-1',
        design_version: 1,
        design_hash: 'h1-stale',
        frozen_case_ids: ['TC-OLD'],
        replace_frozen_case_ids: true,
      });
      assert.equal(afterStale?.design_version, 3);
      assert.equal(afterStale?.design_hash, 'h3');
      assert.deepEqual(afterStale?.frozen_case_ids, ['TC-2']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compactionCheckpoint rejects stale replace_frozen_case_ids when design_version is nested in data', () => {
    const prior = {
      project_id: 'p1',
      design_version: 3,
      design_hash: 'h3',
      frozen_case_ids: ['TC-NEW'],
      frozen_cases_total: 1,
    };
    const next = compactionCheckpoint(
      {
        project_id: 'p1',
        replace_frozen_case_ids: true,
        data: {
          design_version: 1,
          design_hash: 'h1-stale',
          frozen_case_ids: ['TC-STALE'],
        },
      },
      prior,
    );
    assert.equal(next?.design_version, 3);
    assert.equal(next?.design_hash, 'h3');
    assert.deepEqual(next?.frozen_case_ids, ['TC-NEW']);
    assert.equal(next?.frozen_cases_total, 1);
  });

  it('HostService.rememberBrowser preserves cached projectId when incoming projectId is undefined', () => {
    const dir = makeTempDir('autoskill-hostsvc-');
    try {
      const svc = new HostService({ workspace: dir, baseUrl: 'http://127.0.0.1:0' });
      svc.rememberBrowser('s1', 'sess-a', 'proj-123', false, true);
      svc.rememberBrowser('s1', 'sess-a', undefined, false, false);
      const cached = [...svc.browserContext.values()][0];
      assert.equal(cached?.projectId, 'proj-123');
      assert.equal(cached?.project_id, 'proj-123');
      assert.equal(cached?.explicitProject, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('secrets.resolve expands ENV and TOTP in one pass without re-expanding TOTP inside ENV values', () => {
    const resolved = withValues(
      {
        USER_PASS: 'foo${TOTP:OTP_SECRET}bar',
        OTP_SECRET: 'JBSWY3DPEHPK3PXP',
      },
      () => resolve({
        pass: '${ENV:USER_PASS}',
        code: '${TOTP:OTP_SECRET}',
      }),
    ) as { pass: string; code: string };
    assert.equal(resolved.pass, 'foo${TOTP:OTP_SECRET}bar');
    assert.match(resolved.code, /^\d{6}$/);
  });

  it('isPositiveLoginFlow does not misclassify non-login checks on /login', () => {
    assert.equal(
      isPositiveLoginFlow({
        kind: 'ui',
        title: '登录页面元素加载检查',
        start_url: 'http://localhost:3000/login',
        actions: [{ action: 'click', target: '切换语言' }],
      }),
      false,
    );
    assert.equal(
      isPositiveLoginFlow({
        kind: 'ui',
        title: '用户登录成功',
        start_url: 'http://localhost:3000/login',
        actions: [
          { action: 'fill', target: '密码', value: '${ENV:PASS}' },
          { action: 'click', target: '登录' },
        ],
      }),
      true,
    );
  });

  it('acquireAccountLease prevents concurrent double-leasing of shared accounts across projects', () => {
    const dir = makeTempDir('autoskill-lease-');
    try {
      const saved = upsertAccount(
        'shared-acct-1',
        {
          platform: 'demo',
          username: 'tester',
        },
        dir,
      );
      const acctId = String(saved.id);
      const first = acquireAccountLease('proj-a', 'holder-1', { accountIds: [acctId], root: dir });
      assert.equal(first.leased, true);
      const second = acquireAccountLease('proj-b', 'holder-2', { accountIds: [acctId], root: dir });
      assert.equal(second.leased, false);
      assert.equal(second.reason, 'no_free_account');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wouldCreateParentCycle fails closed when ancestor chain exceeds MAX_STATE_TREE_DEPTH', () => {
    const rows = new Map<string, string>();
    for (let i = 1; i <= 40; i += 1) {
      rows.set(`p${i}`, `p${i + 1}`);
    }
    const fakeConn = {
      prepare() {
        return {
          get(_projectId: string, pageId: string) {
            const parent = rows.get(pageId);
            return parent ? { parent_page_id: parent } : undefined;
          },
        };
      },
    };
    assert.equal(wouldCreateParentCycle(fakeConn as never, 'proj', 'p0', 'p1'), true);
  });

  it('Request.body marks stream consumed and sets Connection: close on 413 so drainUnread stops immediately', async () => {
    let chunksRead = 0;
    const rawReq = Readable.from(
      (async function* () {
        chunksRead += 1;
        yield Buffer.alloc(64, 97);
        chunksRead += 1;
        yield Buffer.alloc(64, 98);
        chunksRead += 1;
        yield Buffer.alloc(64, 99);
      })(),
    ) as unknown as import('node:http').IncomingMessage;
    Object.assign(rawReq, {
      method: 'POST',
      url: '/upload',
      headers: { host: '127.0.0.1' },
      socket: { remoteAddress: '127.0.0.1' },
      complete: false,
    });
    const resHeaders = new Map<string, string>();
    const rawRes = {
      destroyed: false,
      writableEnded: false,
      on() { return this; },
      setHeader(k: string, v: string) { resHeaders.set(k.toLowerCase(), String(v)); },
    } as unknown as import('node:http').ServerResponse;

    const req = new Request(rawReq, rawRes, new URL('http://127.0.0.1/upload'), {});
    await assert.rejects(() => req.body(100), /超过大小上限/);
    assert.equal(resHeaders.get('connection'), 'close');
    const beforeDrain = chunksRead;
    await req.drainUnread();
    assert.equal(chunksRead, beforeDrain);
  });

  it('appendDesignPlan persists out_of_scope-only updates', () => {
    const dir = makeTempDir('autoskill-lifecycle-');
    try {
      const created = projects.create('oos-test', 'http://127.0.0.1:3000', '', null, dir);
      const pid = String(created.id);
      const res = appendDesignPlan(
        pid,
        {
          out_of_scope: [{ target: '/admin', reason: 'explicitly excluded', user_approved: true }],
        },
        { root: dir },
      );
      assert.equal(Number(res.design_version) >= 1, true);
      const lc = getLifecycle(pid, { root: dir });
      assert.equal(lc.design.out_of_scope.length, 1);
      assert.equal((lc.design.out_of_scope[0] as Record<string, unknown>).target, '/admin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
