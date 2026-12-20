import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import { HostJournal, writeJsonAtomic } from '../../plugin/host-journal.mts';
import { withFallbackLock } from '../../plugin/runtime-log.mts';
import * as patchUpdate from '../../skills/autoskill/app/autoskill/patch-update.mts';
import { METHOD_DEFLATED, packZip } from '../../skills/autoskill/app/autoskill/zip.mts';

type PatchTxState = 'Idle' | 'Staged' | 'Applying' | 'Committed' | 'RolledBack';

interface ByteSnapshot {
  readonly a: string;
  readonly b: string;
}

type PatchAction =
  | { readonly op: 'stage_valid'; readonly seq: number }
  | { readonly op: 'stage_tampered'; readonly seq: number }
  | { readonly op: 'apply_normal' }
  | { readonly op: 'apply_mid_write_fault' }
  | { readonly op: 'reset' };

type PatchReply =
  | { readonly ok: true; readonly phase: PatchTxState; readonly staged?: ByteSnapshot }
  | { readonly ok: false; readonly phase: 'RolledBack'; readonly error: string };

interface PatchSnapshot {
  readonly files: ByteSnapshot;
  readonly faultActive: boolean;
}

interface PatchModelState {
  phase: PatchTxState;
  baseline: ByteSnapshot;
  staged: ByteSnapshot | null;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makePatchZip(
  targetPath: string,
  payloadA: Buffer,
  payloadB: Buffer,
  options: { tamperSecondHash?: boolean; includeThird?: boolean } = {},
): void {
  const hashA = sha256Hex(payloadA);
  const hashB = options.tamperSecondHash ? '0'.repeat(64) : sha256Hex(payloadB);
  const files: Record<string, string> = {
    'plugin/a.txt': hashA,
    'plugin/b.txt': hashB,
  };
  const entries = [
    { name: 'plugin/a.txt', data: payloadA, method: METHOD_DEFLATED },
    { name: 'plugin/b.txt', data: payloadB, method: METHOD_DEFLATED },
  ];
  if (options.includeThird) {
    const payloadC = Buffer.from('PATCH-C-BLOCKED', 'utf8');
    files['plugin/c.txt'] = sha256Hex(payloadC);
    entries.push({ name: 'plugin/c.txt', data: payloadC, method: METHOD_DEFLATED });
  }
  const manifest = {
    format: 1,
    kind: 'autoskill-incremental',
    version: '3.4.13',
    files,
  };
  const archive = packZip(
    [
      { name: 'patch-manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8'), method: METHOD_DEFLATED },
      ...entries,
    ],
    { deterministic: true },
  );
  writeFileSync(targetPath, archive);
}

class PatchTxTrialApp {
  readonly root: string;
  readonly skillDir: string;
  readonly fileA: string;
  readonly fileB: string;
  readonly zipPath: string;
  faultActive = false;

  constructor(root: string) {
    this.root = root;
    this.skillDir = join(root, 'autoskill');
    this.fileA = join(root, 'plugin', 'a.txt');
    this.fileB = join(root, 'plugin', 'b.txt');
    this.zipPath = join(root, 'patch.zip');
    mkdirSync(join(root, 'plugin'), { recursive: true });
    mkdirSync(this.skillDir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'mbt-bundle', version: '3.4.12' }), 'utf8');
    writeFileSync(join(this.skillDir, 'SKILL.md'), '# MBT bundle\n', 'utf8');
    writeFileSync(this.fileA, 'INIT-A-0', 'utf8');
    writeFileSync(this.fileB, 'INIT-B-0', 'utf8');
  }

  private readSnapshot(): ByteSnapshot {
    return {
      a: existsSync(this.fileA) ? readFileSync(this.fileA, 'utf8') : '<MISSING>',
      b: existsSync(this.fileB) ? readFileSync(this.fileB, 'utf8') : '<MISSING>',
    };
  }

  act(action: PatchAction): PatchReply {
    if (action.op === 'stage_valid') {
      const staged: ByteSnapshot = { a: `PATCH-A-${action.seq}`, b: `PATCH-B-${action.seq}` };
      makePatchZip(this.zipPath, Buffer.from(staged.a, 'utf8'), Buffer.from(staged.b, 'utf8'));
      return { ok: true, phase: 'Staged', staged };
    }
    if (action.op === 'stage_tampered') {
      const staged: ByteSnapshot = { a: `BAD-A-${action.seq}`, b: `BAD-B-${action.seq}` };
      makePatchZip(this.zipPath, Buffer.from(staged.a, 'utf8'), Buffer.from(staged.b, 'utf8'), { tamperSecondHash: true });
      return { ok: true, phase: 'Staged', staged };
    }
    if (action.op === 'apply_normal') {
      try {
        patchUpdate.applyPatchZip(this.zipPath, { skillDir: this.skillDir });
        return { ok: true, phase: 'Committed' };
      } catch (error) {
        return { ok: false, phase: 'RolledBack', error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (action.op === 'apply_mid_write_fault') {
      // Never touch or manually restore fileA or fileB: block a 3rd member (plugin/c.txt)
      // with a non-empty directory so applyPatchZip itself must roll back BOTH a.txt and b.txt.
      const blockerC = join(this.root, 'plugin', 'c.txt');
      makePatchZip(this.zipPath, Buffer.from('FAULT-A', 'utf8'), Buffer.from('FAULT-B', 'utf8'), { includeThird: true });
      rmSync(blockerC, { recursive: true, force: true });
      mkdirSync(blockerC, { recursive: true });
      writeFileSync(join(blockerC, 'blocker'), 'x', 'utf8');
      this.faultActive = true;
      try {
        patchUpdate.applyPatchZip(this.zipPath, { skillDir: this.skillDir });
        return { ok: true, phase: 'Committed' };
      } catch (error) {
        return { ok: false, phase: 'RolledBack', error: error instanceof Error ? error.message : String(error) };
      } finally {
        rmSync(blockerC, { recursive: true, force: true });
        this.faultActive = false;
      }
    }
    return { ok: true, phase: 'Idle' };
  }

  observe(): PatchSnapshot {
    return {
      files: this.readSnapshot(),
      faultActive: this.faultActive,
    };
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const patchTxHost = host<PatchTxTrialApp, PatchAction, PatchReply, PatchSnapshot>({
  open: (ctx) => new PatchTxTrialApp(join(ctx.dataDir, `patch-tx-${randomUUID().slice(0, 8)}`)),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const patchTxModel = test<PatchAction, PatchModelState, { readonly patchTx: typeof patchTxHost }>({
  id: 'patch-tx-rollback',
  description: 'Incremental patch transaction machine (Idle -> Staged -> Applying -> Committed | RolledBack) byte-snapshot rollback invariant',
  maxSteps: 8,
  hosts: { patchTx: patchTxHost },

  state: () => ({
    phase: 'Idle',
    baseline: { a: 'INIT-A-0', b: 'INIT-B-0' },
    staged: null,
  }),

  choices(w) {
    const st = w.state;
    if (st.phase === 'Idle') {
      return [
        choice<PatchAction>({ op: 'stage_valid', seq: 1 }, 4),
        choice<PatchAction>({ op: 'stage_valid', seq: 2 }, 3),
        choice<PatchAction>({ op: 'stage_tampered', seq: 9 }, 2),
      ];
    }
    if (st.phase === 'Staged') {
      return [
        choice<PatchAction>({ op: 'apply_normal' }, 3),
        choice<PatchAction>({ op: 'apply_mid_write_fault' }, 4),
      ];
    }
    return [choice<PatchAction>({ op: 'reset' }, 3)];
  },

  act(w, action) {
    if (action.op === 'apply_normal' || action.op === 'apply_mid_write_fault') {
      w.state.phase = 'Applying';
    }
    w.hosts.patchTx.send(action);
  },

  reply(w, sent, rawReply) {
    const act = sent.action;
    const reply = rawReply as PatchReply;
    if ((act.op === 'stage_valid' || act.op === 'stage_tampered') && reply.ok && reply.staged) {
      w.state.phase = 'Staged';
      w.state.staged = reply.staged;
      return;
    }
    if (act.op === 'apply_normal' || act.op === 'apply_mid_write_fault') {
      if (reply.ok && reply.phase === 'Committed') {
        w.state.phase = 'Committed';
        if (w.state.staged) w.state.baseline = w.state.staged;
      } else {
        w.state.phase = 'RolledBack';
      }
      return;
    }
    if (act.op === 'reset') {
      w.state.phase = 'Idle';
      w.state.staged = null;
    }
  },

  check(w) {
    const snap = w.snapshots.patchTx;
    const st = w.state;
    assert(
      st.phase === 'Idle' || st.phase === 'Staged' || st.phase === 'Applying' || st.phase === 'Committed' || st.phase === 'RolledBack',
      'valid-tx-state',
      `invalid tx phase ${String(st.phase)}`,
    );
    if (st.phase === 'Committed' && st.staged) {
      expect(snap.files, 'committed-matches-staged').toEqual(st.staged);
    }
    if (st.phase === 'RolledBack') {
      expect(snap.files, 'rollback-restores-byte-snapshot').toEqual(st.baseline);
    }
  },
});

// ---- Model 2: HostJournal.saveLifecycle concurrent orthogonal-field preservation ----

const SCOPE_KEY = 'host-session-mbt-001';

type JournalFieldKey = 'phase' | 'active_case_id' | 'design_hash' | 'next_pending_feature';

type JournalAction =
  | { readonly op: 'concurrent_orthogonal_writes'; readonly leftKey: JournalFieldKey; readonly leftVal: string; readonly rightKey: JournalFieldKey; readonly rightVal: string }
  | { readonly op: 'sticky_coverage_and_frozen_ids'; readonly coverageMode: 'full_coverage' | 'targeted'; readonly frozenIds: readonly string[] }
  | { readonly op: 'concurrent_compaction_checkpoint'; readonly phase: string; readonly activeCase: string };

interface JournalReply {
  readonly ok: boolean;
  readonly error?: string;
}

type JournalSnapshot = Record<string, unknown> | null;

interface JournalModelState {
  expected: Record<string, string>;
  expectedCoverageMode: string | null;
  expectedFrozenIds: string[];
  expectedCompaction: Record<string, string>;
}

class JournalTrialApp {
  readonly root: string;
  readonly journal: HostJournal;
  readonly checkpointFile: string;

  constructor(root: string) {
    this.root = root;
    this.journal = new HostJournal(root);
    this.checkpointFile = join(root, 'compaction-checkpoint.json');
  }

  private async saveCheckpointSerial(patch: Record<string, unknown>): Promise<void> {
    await this.journal.serial(SCOPE_KEY, '__compaction__', async () => {
      const existingRaw = existsSync(this.checkpointFile)
        ? (JSON.parse(readFileSync(this.checkpointFile, 'utf8')) as Record<string, unknown>)
        : {};
      const merged: Record<string, unknown> = { ...existingRaw, ...patch };
      if (existingRaw.coverage_mode === 'full_coverage' && patch.coverage_mode === 'targeted') {
        merged.coverage_mode = 'full_coverage';
      }
      await writeJsonAtomic(this.checkpointFile, merged);
    });
  }

  async act(action: JournalAction): Promise<JournalReply> {
    try {
      if (action.op === 'sticky_coverage_and_frozen_ids') {
        await Promise.all([
          this.journal.saveLifecycle(SCOPE_KEY, {
            project_id: 'proj-mbt',
            agent_id: 'main',
            coverage_mode: action.coverageMode,
            frozen_case_ids: [...action.frozenIds],
          }),
          this.journal.saveLifecycle(SCOPE_KEY, {
            project_id: 'proj-mbt',
            agent_id: 'main',
            coverage_mode: 'targeted',
          }),
        ]);
        return { ok: true };
      }
      if (action.op === 'concurrent_compaction_checkpoint') {
        await Promise.all([
          this.saveCheckpointSerial({ phase: action.phase, coverage_mode: 'full_coverage' }),
          this.saveCheckpointSerial({ active_case_id: action.activeCase, coverage_mode: 'targeted' }),
        ]);
        return { ok: true };
      }
      const leftPatch: Record<string, string> = {
        project_id: 'proj-mbt',
        agent_id: 'main',
        [action.leftKey]: action.leftVal,
      };
      const rightPatch: Record<string, string> = {
        project_id: 'proj-mbt',
        agent_id: 'main',
        [action.rightKey]: action.rightVal,
      };
      await Promise.all([
        this.journal.saveLifecycle(SCOPE_KEY, leftPatch),
        this.journal.saveLifecycle(SCOPE_KEY, rightPatch),
      ]);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async observe(): Promise<JournalSnapshot> {
    const raw = await this.journal.getLifecycle(SCOPE_KEY);
    const out: Record<string, unknown> =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
    if (existsSync(this.checkpointFile)) {
      out.__checkpoint = JSON.parse(readFileSync(this.checkpointFile, 'utf8')) as unknown;
    }
    return Object.keys(out).length ? out : null;
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const journalHost = host<JournalTrialApp, JournalAction, JournalReply, JournalSnapshot>({
  open: (ctx) => new JournalTrialApp(join(ctx.dataDir, `journal-mbt-${randomUUID().slice(0, 8)}`)),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const journalLifecycleModel = test<JournalAction, JournalModelState, { readonly journal: typeof journalHost }>({
  id: 'host-journal-save-lifecycle',
  description: 'Concurrent interleaved HostJournal.saveLifecycle calls on orthogonal fields must not lose writes',
  maxSteps: 6,
  hosts: { journal: journalHost },

  state: () => ({
    expected: {},
    expectedCoverageMode: null,
    expectedFrozenIds: [],
    expectedCompaction: {},
  }),

  choices() {
    return [
      choice<JournalAction>({
        op: 'concurrent_orthogonal_writes',
        leftKey: 'phase',
        leftVal: 'design',
        rightKey: 'active_case_id',
        rightVal: 'case-01',
      }, 4),
      choice<JournalAction>({
        op: 'concurrent_orthogonal_writes',
        leftKey: 'design_hash',
        leftVal: 'hash-abc',
        rightKey: 'next_pending_feature',
        rightVal: 'feat-login',
      }, 4),
      choice<JournalAction>({
        op: 'sticky_coverage_and_frozen_ids',
        coverageMode: 'full_coverage',
        frozenIds: ['TC-001', 'TC-002'],
      }, 4),
      choice<JournalAction>({
        op: 'sticky_coverage_and_frozen_ids',
        coverageMode: 'targeted',
        frozenIds: ['TC-002', 'TC-003'],
      }, 3),
      choice<JournalAction>({
        op: 'concurrent_compaction_checkpoint',
        phase: 'EXECUTING',
        activeCase: 'TC-009',
      }, 3),
      choice<JournalAction>({
        op: 'concurrent_orthogonal_writes',
        leftKey: 'phase',
        leftVal: 'replay',
        rightKey: 'design_hash',
        rightVal: 'hash-xyz',
      }, 2),
    ];
  },

  act(w, action) {
    w.hosts.journal.send(action);
  },

  reply(w, sent, rawReply) {
    const reply = rawReply as JournalReply;
    if (!reply.ok) return;
    const act = sent.action;
    if (act.op === 'sticky_coverage_and_frozen_ids') {
      if (w.state.expectedCoverageMode !== 'full_coverage') {
        w.state.expectedCoverageMode = act.coverageMode;
      }
      const merged = new Set([...w.state.expectedFrozenIds, ...act.frozenIds]);
      w.state.expectedFrozenIds = [...merged];
      return;
    }
    if (act.op === 'concurrent_compaction_checkpoint') {
      w.state.expectedCompaction = {
        phase: act.phase,
        active_case_id: act.activeCase,
        coverage_mode: 'full_coverage',
      };
      return;
    }
    w.state.expected[act.leftKey] = act.leftVal;
    w.state.expected[act.rightKey] = act.rightVal;
  },

  check(w) {
    const snap = w.snapshots.journal;
    const expectedEntries = Object.entries(w.state.expected);
    const hasExtra = w.state.expectedCoverageMode !== null || Object.keys(w.state.expectedCompaction).length > 0;
    if (expectedEntries.length === 0 && !hasExtra) return;
    assert(snap !== null, 'journal-lifecycle-present', 'expected lifecycle snapshot to be non-null after writes');
    for (const [key, expectedValue] of expectedEntries) {
      expect(snap[key], `orthogonal-field-preserved:${key}`).toEqual(expectedValue);
    }
    if (w.state.expectedCoverageMode !== null) {
      expect(snap.coverage_mode, 'coverage-mode-monotonic-sticky').toEqual(w.state.expectedCoverageMode);
    }
    if (w.state.expectedFrozenIds.length > 0) {
      const actualIds = Array.isArray(snap.frozen_case_ids) ? (snap.frozen_case_ids as string[]) : [];
      for (const id of w.state.expectedFrozenIds) {
        assert(actualIds.includes(id), 'frozen-case-ids-union', `missing frozen_case_id ${id} in ${JSON.stringify(actualIds)}`);
      }
    }
    const cpEntries = Object.entries(w.state.expectedCompaction);
    if (cpEntries.length > 0) {
      const cp = snap.__checkpoint as Record<string, unknown> | undefined;
      assert(cp !== undefined, 'compaction-checkpoint-present', 'expected serialized compaction checkpoint');
      for (const [key, expectedValue] of cpEntries) {
        expect(cp[key], `compaction-checkpoint-field:${key}`).toEqual(expectedValue);
      }
    }
  },
});

// ---- Model 3: withFallbackLock stale lock eviction & zero-byte/live lock protection ----

interface LockAction {
  readonly op: 'seed_stale' | 'seed_live' | 'seed_zero_byte' | 'acquire_and_run' | 'cleanup';
}

interface LockReply {
  readonly ok: boolean;
  readonly ran: boolean;
  readonly error?: string;
}

interface LockSnapshot {
  readonly lockExists: boolean;
  readonly counter: number;
  readonly rawContent: string;
}

interface LockModelState {
  lockKind: 'none' | 'stale' | 'live' | 'zero_byte';
  counter: number;
  lastAction: LockAction['op'] | null;
  lastReply: LockReply | null;
}

class FallbackLockTrialApp {
  readonly root: string;
  readonly lockFile: string;
  counter = 0;

  constructor(root: string) {
    this.root = root;
    this.lockFile = join(root, '.write.lock');
    mkdirSync(root, { recursive: true });
  }

  act(action: LockAction): LockReply {
    if (action.op === 'seed_stale') {
      writeFileSync(
        this.lockFile,
        JSON.stringify({ pid: 99999, token: 'stale-token-001', ts: Date.now() - 60_000 }),
        'utf8',
      );
      return { ok: true, ran: false };
    }
    if (action.op === 'seed_live') {
      writeFileSync(
        this.lockFile,
        JSON.stringify({ pid: process.pid, token: 'live-token-001', ts: Date.now() }),
        'utf8',
      );
      return { ok: true, ran: false };
    }
    if (action.op === 'seed_zero_byte') {
      writeFileSync(this.lockFile, '', 'utf8');
      return { ok: true, ran: false };
    }
    if (action.op === 'cleanup') {
      rmSync(this.lockFile, { force: true });
      return { ok: true, ran: false };
    }
    try {
      withFallbackLock(
        this.lockFile,
        () => {
          this.counter += 1;
        },
        80,
      );
      return { ok: true, ran: true };
    } catch (error) {
      return { ok: false, ran: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  observe(): LockSnapshot {
    const lockExists = existsSync(this.lockFile);
    return {
      lockExists,
      counter: this.counter,
      rawContent: lockExists ? readFileSync(this.lockFile, 'utf8') : '',
    };
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const fallbackLockHost = host<FallbackLockTrialApp, LockAction, LockReply, LockSnapshot>({
  open: (ctx) => new FallbackLockTrialApp(join(ctx.dataDir, `lock-mbt-${randomUUID().slice(0, 8)}`)),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const fallbackLockModel = test<LockAction, LockModelState, { readonly lock: typeof fallbackLockHost }>({
  id: 'fallback-lock-stale-protection',
  description: 'withFallbackLock evicts stale JSON owner locks, preserves live locks and 0-byte native lockfiles, and cleans up after acquisition',
  maxSteps: 6,
  hosts: { lock: fallbackLockHost },

  state: () => ({
    lockKind: 'none',
    counter: 0,
    lastAction: null,
    lastReply: null,
  }),

  choices(w) {
    if (w.state.lockKind === 'none') {
      return [
        choice<LockAction>({ op: 'seed_stale' }, 4),
        choice<LockAction>({ op: 'seed_live' }, 3),
        choice<LockAction>({ op: 'seed_zero_byte' }, 3),
        choice<LockAction>({ op: 'acquire_and_run' }, 2),
      ];
    }
    return [
      choice<LockAction>({ op: 'acquire_and_run' }, 5),
      choice<LockAction>({ op: 'cleanup' }, 2),
    ];
  },

  act(w, action) {
    w.hosts.lock.send(action);
  },

  reply(w, sent, rawReply) {
    const reply = rawReply as LockReply;
    const act = sent.action.op;
    w.state.lastAction = act;
    w.state.lastReply = reply;
    if (act === 'seed_stale') w.state.lockKind = 'stale';
    else if (act === 'seed_live') w.state.lockKind = 'live';
    else if (act === 'seed_zero_byte') w.state.lockKind = 'zero_byte';
    else if (act === 'cleanup') w.state.lockKind = 'none';
    else if (act === 'acquire_and_run' && reply.ok && reply.ran) {
      w.state.lockKind = 'none';
      w.state.counter += 1;
    }
  },

  check(w) {
    const snap = w.snapshots.lock;
    expect(snap.counter, 'fallback-lock-counter').toEqual(w.state.counter);
    if (w.state.lastAction === 'acquire_and_run' && w.state.lastReply) {
      if (w.state.lastReply.ok) {
        assert(!snap.lockExists, 'lock-released-after-run', 'expected lockfile to be cleaned up after holder finishes');
      } else {
        assert(
          snap.lockExists,
          'live-or-native-lock-preserved',
          `expected ${w.state.lockKind} lockfile to remain intact on contention timeout`,
        );
      }
    }
  },
});

const selectedModel = process.env.TEAR_MODEL_SELECT;
const models = selectedModel === 'patch-tx'
  ? [patchTxModel]
  : selectedModel === 'journal-lifecycle'
    ? [journalLifecycleModel]
    : selectedModel === 'fallback-lock'
      ? [fallbackLockModel]
      : [patchTxModel, journalLifecycleModel, fallbackLockModel];

await serveTests(models);
