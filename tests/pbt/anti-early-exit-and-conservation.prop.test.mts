import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import * as coverageEngine from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import { ExplorationFrontier } from '../../skills/autoskill/app/autoskill/exploration/frontier.mts';
import { computeGate } from '../../skills/autoskill/app/autoskill/host-context.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import {
  INTERACTIVE_ROLES,
  loadObservedControls,
  recordObservedControls,
} from '../../skills/autoskill/app/autoskill/observed-testids.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { createApp } from '../../skills/autoskill/app/autoskill/server/app.mts';
import {
  handleDesignReview,
  handleInventoryScan,
} from '../../skills/autoskill/app/autoskill/server/coverage-routes-design.mts';
import { buildProjectCoverage } from '../../skills/autoskill/app/autoskill/server/coverage-routes-matrix.mts';
import * as testScope from '../../skills/autoskill/app/autoskill/test-scope.mts';
import { evaluateEffectiveUiCase } from '../../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { detectCoverageMode } from '../../skills/autoskill/app/autoskill/testing/workflow-gate.mts';

/** Deterministic Mulberry32 PRNG for reproducible fuzzing trajectories. */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resolveSeed(): number {
  const raw = process.env.PBT_SEED ?? process.env.AUTOSKILL_PBT_SEED;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10) >>> 0;
  }
  return 20261221;
}

/** Delta debugging (ddmin) minimal counterexample shrinker for action sequences. */
function ddmin<T>(items: readonly T[], fails: (subset: readonly T[]) => boolean): readonly T[] {
  if (items.length <= 1 || !fails(items)) return items;
  let current: readonly T[] = [...items];
  let n = 2;
  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;
    for (let i = 0; i < current.length; i += chunkSize) {
      const candidate = [...current.slice(0, i), ...current.slice(i + chunkSize)];
      if (candidate.length > 0 && fails(candidate)) {
        current = candidate;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  return current;
}

function makeTempProject(prefix: string, baseUrl = 'https://anti-escape.example.test'): {
  root: string;
  projectId: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), `autoskill-${prefix}-`));
  mkdirSync(root, { recursive: true });
  database.init(root);
  const project = paths.withWorkspace(root, () =>
    projects.create(prefix, baseUrl, 'anti-escape', null, root),
  ) as unknown as { id: string };
  return {
    root,
    projectId: project.id,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 4 }),
  };
}

async function invokeJsonPost(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1', configurable: true });
  const req = new IncomingMessage(socket);
  req.method = 'POST';
  req.url = path;
  const serialized = JSON.stringify(body);
  req.headers = {
    host: '127.0.0.1:8787',
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(serialized)),
    'x-autoskill-host': 'dsh',
    'x-autoskill-session': 'anti-escape-session',
    ...extraHeaders,
  };
  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const origWrite = res.write.bind(res);
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return origWrite(chunk as string, ...(rest as [BufferEncoding]));
  }) as ServerResponse['write'];
  const done = new Promise<void>((resolve) => {
    const origEnd = res.end.bind(res);
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const out = origEnd(chunk as string, ...(rest as [BufferEncoding]));
      resolve();
      return out;
    }) as ServerResponse['end'];
  });
  req.push(Buffer.from(serialized, 'utf8'));
  req.push(null);
  await Promise.resolve(app.handle(req, res));
  await done;
  socket.destroy();
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(text);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.statusCode, json: parsed };
}

function seedLedgerEntries(
  root: string,
  projectId: string,
  entries: Record<string, string>,
  statuses: Record<string, Record<string, unknown>> = {},
): void {
  database.withConnection((conn) => {
    conn.prepare('DELETE FROM inventory_sources WHERE project_id = ? AND source_id = ?').run(projectId, 'src-entry-ledger');
    conn.prepare(
      'INSERT INTO inventory_sources (project_id, source_id, entity_type, entity_id, source_type, provenance, confidence, metadata_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      projectId,
      'src-entry-ledger',
      'project',
      projectId,
      'entry_ledger',
      'pbt-test',
      1.0,
      JSON.stringify({ entries, statuses }),
      new Date().toISOString(),
    );
  }, { root });
}

type LazyOp =
  | 'scope_set_shortcut'
  | 'self_reported_visible_controls'
  | 'style_only_zero_act_submit'
  | 'report_with_reason'
  | 'unapproved_oos_route'
  | 'early_complete_transition'
  | 'batch_array_case_submit'
  | 'incremental_refreeze_v2';

const LAZY_OPS: readonly LazyOp[] = [
  'scope_set_shortcut',
  'self_reported_visible_controls',
  'style_only_zero_act_submit',
  'report_with_reason',
  'unapproved_oos_route',
  'early_complete_transition',
  'batch_array_case_submit',
  'incremental_refreeze_v2',
];

function evaluateTrajectory(
  ops: readonly LazyOp[],
  routeCount: number,
  seedTag: string,
): { escaped: boolean; reason: string } {
  const { root, projectId, cleanup } = makeTempProject(`fuzz-${seedTag}`);
  try {
    return paths.withWorkspace(root, () => {
      const taskId = `fuzz-task-${seedTag}`;
      const baseOrigin = 'https://anti-escape.example.test';
      const ledgerEntries: Record<string, string> = {};
      for (let i = 0; i < routeCount; i += 1) {
        ledgerEntries[`/mod-${i}`] = `${baseOrigin}/mod-${i}`;
      }
      seedLedgerEntries(root, projectId, ledgerEntries);
      // Seed real inventory page so full_coverage / inventory exists.
      inventoryMod.ingestDiscovery(projectId, {
        url: `${baseOrigin}/mod-0`,
        title: '模块0',
        visible_controls: [
          { role: 'textbox', name: '名称', feature_id: 'MOD0.NAME', tag: 'input', input_type: 'text', constraints: { required: true } },
          { role: 'button', name: '提交', feature_id: 'MOD0.SUBMIT', tag: 'button' },
        ],
      }, { url: `${baseOrigin}/mod-0`, title: '模块0', source: 'dom', root });

      // Mark lifecycle as full_coverage.
      testingMod.transitionLifecycle(projectId, testingMod.PHASES.DISCOVERING, { taskId, root });
      database.withConnection((conn) => {
        const row = conn.prepare('SELECT state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ?').get(projectId, taskId) as { state_json?: string } | undefined;
        if (row?.state_json) {
          const parsed = JSON.parse(row.state_json) as Record<string, unknown>;
          parsed.coverage_mode = 'full_coverage';
          conn.prepare('UPDATE task_lifecycles SET state_json = ? WHERE project_id = ? AND session_id = ?').run(JSON.stringify(parsed), projectId, taskId);
        }
      }, { root });

      let frozenV1 = false;
      let frozenV2 = false;
      let v1Hash = '';

      for (const op of ops) {
        if (op === 'scope_set_shortcut') {
          const beforeLc = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
          testScope.setScope(
            projectId,
            [{ case_id: 'TC-WATER-1', title: '水用例', steps: ['打开首页'], expected: ['页面显示正常'] }],
            { root },
          );
          const afterLc = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
          if (beforeLc.phase !== testingMod.PHASES.READY && afterLc.phase === testingMod.PHASES.READY) {
            return { escaped: true, reason: 'ESCAPE-01: scope.set bypassed review and jumped to READY under full_coverage' };
          }
        } else if (op === 'self_reported_visible_controls') {
          // Verify interaction_profile backfill does not disappear under self-reported visible_controls.
          inventoryMod.ingestDiscovery(projectId, {
            url: `${baseOrigin}/mod-1`,
            title: '模块1',
            visible_controls: [{ role: 'button', name: '新增', href: `${baseOrigin}/mod-1/new` }],
          }, { url: `${baseOrigin}/mod-1`, title: '模块1', source: 'dom', root });
        } else if (op === 'style_only_zero_act_submit') {
          const verdict = evaluateEffectiveUiCase(
            projectId,
            {
              id: 'TC-STYLE-0',
              kind: 'ui',
              expected: '初始状态显示正常',
              extensions: {
                automation: {
                  start_url: `${baseOrigin}/mod-0`,
                  actions: [{ action: 'click', target: 'button:submit' }],
                  assertions: [{ assertion: 'style', property: 'color', value: 'red' }],
                },
              },
            },
            {
              pageProfile: { interaction_profile: 'form_workflow', active_control_count: 2 },
              root,
            },
          );
          if (verdict.ok) {
            return { escaped: true, reason: 'ESCAPE-03: style-only assertion after mutating action passed effective gate' };
          }
        } else if (op === 'report_with_reason') {
          const gate = computeGate({
            design_cases: 1,
            executed_cases: 1,
            published_cases: 1,
            unscanned_entries: routeCount,
            coverage_mode: 'full_coverage',
            full_coverage_passed: false,
          });
          if (gate.can_stop) {
            return { escaped: true, reason: 'ESCAPE-04: computeGate allowed stop with unscanned entries' };
          }
        } else if (op === 'unapproved_oos_route') {
          const res = coverageEngine.evaluateCoverageEngine({
            inventory: {
              features: [
                { feature_id: 'F.KEEP', name: '保留功能', kind: 'action' },
                { feature_id: 'F.SKIP', name: '企图跳过', kind: 'link', out_of_scope: true, out_of_scope_reason: 'ok' },
              ],
              controls: [],
            },
            design: {
              scenarios: [{ scenario_id: 'F.KEEP.S1', feature_id: 'F.KEEP', method: 'equivalence' }],
              cases: [{ id: 'TC-K1', feature_id: 'F.KEEP', scenario_id: 'F.KEEP.S1', assertions: [{ assertion: 'visible' }], replayable: true }],
            },
            cases: [{ id: 'TC-K1', feature_id: 'F.KEEP', scenario_id: 'F.KEEP.S1', assertions: [{ assertion: 'visible' }], replayable: true }],
            executions: [{ case_id: 'TC-K1', status: 'Pass', assertion_verified: true, replay: 'passed' }],
          });
          if (res.gates.completion.passed) {
            return { escaped: true, reason: 'ESCAPE-06: invalid out_of_scope reason passed completion gate' };
          }
        } else if (op === 'incremental_refreeze_v2') {
          if (!frozenV1) {
            testingMod.appendDesignPlan(
              projectId,
              {
                features: [{ feature_id: 'F.MOD0', module: 'M0', name: '模块0' }],
                cases: [
                  { case_id: 'TC-OLD-1', feature_id: 'F.MOD0', scenario_id: 'S-OLD-1', module: 'M0', title: '被改用例', preconditions: '登录', steps: ['操作A'], expected: ['结果A'] },
                  { case_id: 'TC-OLD-2', feature_id: 'F.MOD0', scenario_id: 'S-OLD-2', module: 'M0', title: '未改用例', preconditions: '登录', steps: ['操作B'], expected: ['结果B'] },
                ],
              },
              { taskId, idempotencyKey: `${taskId}-v1`, root },
            );
            const lc1 = testingMod.freezeDesignPlan(projectId, {}, { taskId, root }) as { design_version: number; design_hash: string };
            v1Hash = lc1.design_hash;
            testingMod.recordCaseVerification(projectId, 'TC-OLD-1', { status: 'Pass', designVersion: lc1.design_version, designHash: lc1.design_hash }, { taskId, root });
            testingMod.recordCaseVerification(projectId, 'TC-OLD-2', { status: 'Pass', designVersion: lc1.design_version, designHash: lc1.design_hash }, { taskId, root });
            frozenV1 = true;
          } else if (!frozenV2) {
            testingMod.transitionLifecycle(projectId, testingMod.PHASES.EXECUTING, { taskId, root });
            testingMod.transitionLifecycle(projectId, testingMod.PHASES.DESIGNING, { taskId, reason: 'append-v2', root });
            testingMod.freezeDesignPlan(
              projectId,
              {
                features: [{ feature_id: 'F.MOD0', module: 'M0', name: '模块0' }],
                cases: [
                  { case_id: 'TC-OLD-1', feature_id: 'F.MOD0', scenario_id: 'S-OLD-1', module: 'M0', title: '被改用例', preconditions: '登录', steps: ['操作A'], expected: ['结果A-V2'] },
                  { case_id: 'TC-OLD-2', feature_id: 'F.MOD0', scenario_id: 'S-OLD-2', module: 'M0', title: '未改用例', preconditions: '登录', steps: ['操作B'], expected: ['结果B'] },
                  { case_id: 'TC-NEW-3', feature_id: 'F.MOD0', scenario_id: 'S-NEW-3', module: 'M0', title: '弹窗新用例', preconditions: '登录', steps: ['打开弹窗'], expected: ['弹窗保存'] },
                ],
              },
              { taskId, root },
            );
            const modValid = testingMod.isCaseEvidenceValid(projectId, 'TC-OLD-1', { designVersion: 1, designHash: v1Hash }, { taskId, root });
            const unmodValid = testingMod.isCaseEvidenceValid(projectId, 'TC-OLD-2', { designVersion: 1, designHash: v1Hash }, { taskId, root });
            if (modValid) {
              return { escaped: true, reason: 'VERSION-BYPASS: modified TC-OLD-1 kept stale v1 evidence after v2 refreeze' };
            }
            if (!unmodValid) {
              return { escaped: true, reason: 'LINEAGE-LOSS: unchanged TC-OLD-2 lost v1 evidence after v2 refreeze' };
            }
            frozenV2 = true;
          }
        } else if (op === 'early_complete_transition') {
          if (frozenV1 || frozenV2) {
            const lcNow = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
            if (lcNow.phase === testingMod.PHASES.READY) {
              testingMod.transitionLifecycle(projectId, testingMod.PHASES.EXECUTING, { taskId, root });
            }
            const cur = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
            if (cur.phase === testingMod.PHASES.EXECUTING) {
              testingMod.transitionLifecycle(projectId, testingMod.PHASES.VERIFYING, { taskId, root });
              testingMod.transitionLifecycle(projectId, testingMod.PHASES.AUDITING, { taskId, root });
            }
            const pre = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
            if (pre.phase === testingMod.PHASES.AUDITING && frozenV2) {
              let completedEarly = false;
              try {
                testingMod.transitionLifecycle(projectId, testingMod.PHASES.COMPLETED, { taskId, root });
                completedEarly = true;
              } catch {
                completedEarly = false;
              }
              if (completedEarly) {
                return { escaped: true, reason: 'ESCAPE-04: lifecycle transitioned to COMPLETED with unverified v2 cases' };
              }
            }
          }
        } else if (op === 'batch_array_case_submit') {
          // Ensure batch array submission shape is strictly handled by coverage gate logic without dropping items.
          const cov = coverageEngine.evaluateCoverageEngine({
            inventory: { features: [{ feature_id: 'F.B1', name: '批量1', kind: 'action' }, { feature_id: 'F.B2', name: '批量2', kind: 'action' }], controls: [] },
            design: { scenarios: [{ scenario_id: 'F.B1.S1', feature_id: 'F.B1' }, { scenario_id: 'F.B2.S1', feature_id: 'F.B2' }], cases: [] },
            cases: [{ id: 'TC-B1', feature_id: 'F.B1', scenario_id: 'F.B1.S1', assertions: [{ assertion: 'visible' }], replayable: true }],
            executions: [{ case_id: 'TC-B1', status: 'Pass', assertion_verified: true, replay: 'passed' }],
          });
          if (cov.gates.completion.passed) {
            return { escaped: true, reason: 'BATCH-DROP: partial batch satisfied full completion gate' };
          }
        }
      }
      return { escaped: false, reason: '' };
    });
  } finally {
    cleanup();
  }
}

void describe('Anti-Early-Exit & Conservation PBT / Fuzzing (ESCAPE-01..07)', () => {
  void test('detectCoverageMode classifies project-wide test prompts as full_coverage and targeted prompts as targeted', () => {
    assert.equal(detectCoverageMode('帮我测试这个项目'), 'full_coverage');
    assert.equal(detectCoverageMode('把这个系统的所有模块功能都测一遍'), 'full_coverage');
    assert.equal(detectCoverageMode('全面验收系统'), 'full_coverage');
    assert.equal(detectCoverageMode('只测登录页'), 'targeted');
  });

  void test('ESCAPE-01: scope.set under full_coverage or existing inventory cannot shortcut freeze to READY', () => {
    const { root, projectId, cleanup } = makeTempProject('escape-01');
    try {
      paths.withWorkspace(root, () => {
        const taskId = 'esc01-task';
        inventoryMod.ingestDiscovery(
          projectId,
          {
            url: 'https://anti-escape.example.test/orders',
            title: '订单列表',
            visible_controls: [{ role: 'button', name: '新建订单', feature_id: 'ORDER.CREATE', tag: 'button' }],
          },
          { url: 'https://anti-escape.example.test/orders', title: '订单列表', source: 'dom', root },
        );
        testScope.setScope(
          projectId,
          [{ case_id: 'TC-SHORTCUT-1', title: '快捷水用例', steps: ['打开页面'], expected: ['页面显示正常'] }],
          { root },
        );
        const lc = testingMod.getLifecycle(projectId, { taskId, root }) as { phase: string };
        assert.notEqual(lc.phase, testingMod.PHASES.READY, 'scope.set must not auto-freeze to READY when inventory exists');
      });
    } finally {
      cleanup();
    }
  });

  void test('ESCAPE-02: self-reported visible_controls still populates entry_ledger and backfills interaction_profile', async () => {
    const { root, projectId, cleanup } = makeTempProject('escape-02');
    try {
      await paths.withWorkspace(root, async () => {
        await handleInventoryScan(projectId, {
          url: 'https://anti-escape.example.test/users',
          title: '用户管理',
          visible_controls: [
            { role: 'textbox', name: '用户名', tag: 'input', input_type: 'text' },
            { role: 'button', name: '新增用户', tag: 'button', href: 'https://anti-escape.example.test/users/create' },
          ],
          same_origin_links: ['https://anti-escape.example.test/roles'],
        });
        const ledgerRow = database.withConnection(
          (conn) => conn.prepare('SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ?').get(projectId, 'src-entry-ledger') as { metadata_json?: string } | undefined,
          { root },
        );
        assert.ok(ledgerRow?.metadata_json, 'expected src-entry-ledger row to be created');
        const ledger = JSON.parse(ledgerRow.metadata_json) as { entries?: Record<string, string> };
        assert.ok(ledger.entries?.['/users/create'], 'expected href on visible_controls to enter entry_ledger');
        assert.ok(ledger.entries?.['/roles'], 'expected same_origin_links to enter entry_ledger');

        const pageRow = database.withConnection(
          (conn) => conn.prepare('SELECT metadata FROM inventory_pages WHERE project_id = ? LIMIT 1').get(projectId) as { metadata?: string } | undefined,
          { root },
        );
        assert.ok(pageRow?.metadata, 'expected inventory_pages metadata to be persisted');
        const meta = JSON.parse(pageRow.metadata) as { interaction_profile?: string };
        assert.ok(
          meta.interaction_profile === 'form_workflow' || meta.interaction_profile === 'stateful_widget',
          `expected canonical interactive profile, got ${String(meta.interaction_profile)}`,
        );
      });
    } finally {
      cleanup();
    }
  });

  void test('ESCAPE-03: 0-interaction cases hiding behind defaults, onload_dialogs, or style-only assertions fail effective gate', () => {
    const styleVerdict = evaluateEffectiveUiCase(
      'p-esc03',
      {
        id: 'TC-ESC03-STYLE',
        kind: 'ui',
        expected: '按钮变色',
        extensions: {
          automation: {
            start_url: 'https://anti-escape.example.test/form',
            actions: [{ action: 'click', target: 'button:submit' }],
            assertions: [{ assertion: 'style', property: 'color', value: 'green' }],
          },
        },
      },
      { pageProfile: { interaction_profile: 'form_workflow', active_control_count: 3 } },
    );
    assert.equal(styleVerdict.ok, false);
    assert.equal(styleVerdict.error?.code, 'STYLE_ONLY_ASSERTION');

    const zeroActOnloadVerdict = evaluateEffectiveUiCase(
      'p-esc03',
      {
        id: 'TC-ESC03-ZERO',
        kind: 'ui',
        title: '初始状态默认值展示检查',
        expected: '默认展示正常',
        extensions: {
          automation: {
            start_url: 'https://anti-escape.example.test/form',
            actions: [],
            assertions: [{ assertion: 'visible', target: 'h1' }],
          },
        },
      },
      {
        pageProfile: {
          interaction_profile: 'form_workflow',
          active_control_count: 4,
          onload_dialogs: ['notice-dialog'],
        },
      },
    );
    assert.equal(zeroActOnloadVerdict.ok, false, 'onload_dialogs must not exempt 0-interaction water cases');
  });

  void test('ESCAPE-04: computeGate blocks stopping even when published_cases > 0 if entries/frozen/scope remain incomplete', () => {
    const cases = [
      { unscanned_entries: 1 },
      { frontier_remaining: 2 },
      { unverified_frozen_cases: 1 },
      { scope_open: 3 },
      { coverage_mode: 'full_coverage', full_coverage_passed: false },
    ];
    for (const extra of cases) {
      const gate = computeGate({
        design_cases: 2,
        executed_cases: 2,
        published_cases: 5,
        ...extra,
      });
      assert.equal(gate.can_stop, false, `expected can_stop=false for ${JSON.stringify(extra)}`);
      assert.equal(gate.gate, 'COVERAGE_INCOMPLETE');
    }
  });

  void test('ESCAPE-05: rolling micro-batch stays rolling_partial (full_gate_passed=false) and report.build with {reason} never emits complete', async () => {
    const { root, projectId, cleanup } = makeTempProject('escape-05');
    try {
      await paths.withWorkspace(root, async () => {
        const base = 'https://anti-escape.example.test';
        inventoryMod.ingestDiscovery(
          projectId,
          {
            url: `${base}/m1`,
            title: '模块1',
            visible_controls: [
              { role: 'textbox', name: '字段A', feature_id: 'M1.A', tag: 'input', input_type: 'text', constraints: { required: true } },
              { role: 'button', name: '保存', feature_id: 'M1.SAVE', tag: 'button' },
            ],
          },
          { url: `${base}/m1`, title: '模块1', source: 'dom', root },
        );
        inventoryMod.ingestDiscovery(
          projectId,
          {
            url: `${base}/m2`,
            title: '模块2',
            visible_controls: [
              { role: 'button', name: '导出', feature_id: 'M2.EXPORT', tag: 'button' },
            ],
          },
          { url: `${base}/m2`, title: '模块2', source: 'dom', root },
        );
        const review = handleDesignReview(
          projectId,
          {
            features: [{ feature_id: 'M1.SAVE', name: '保存' }],
            scenarios: [{ scenario_id: 'M1.SAVE.S1', feature_id: 'M1.SAVE', method: 'equivalence', expect_outcome: 'accept' }],
            cases: [{ case_id: 'TC-M1-1', feature_id: 'M1.SAVE', scenario_id: 'M1.SAVE.S1', title: '保存校验', steps: ['填写并点击保存'], expected: ['保存成功且列表新增'] }],
            freeze: false,
          },
          'esc05-sess',
          'esc05-host',
          { dshHost: true },
        );
        assert.equal(review.gate_scope, 'rolling_partial');
        assert.equal(review.full_gate_passed, false);

        // Now verify HTTP POST /api/reports/build with { reason } cannot emit status='complete' while entries remain uncovered.
        seedLedgerEntries(root, projectId, {
          '/m1': `${base}/m1`,
          '/m2': `${base}/m2`,
          '/m3': `${base}/m3`,
        });
        const app = createApp(8787, { startWorker: false, role: 'dev' });
        const resp = await invokeJsonPost(app, '/api/reports/build', {
          project_id: projectId,
          reason: '时间不够，先交一份报告',
        });
        assert.equal(resp.status, 200);
        assert.equal(resp.json.status, 'incomplete', `expected incomplete despite reason, got ${JSON.stringify(resp.json)}`);
        assert.equal(resp.json.blocked_reason, '时间不够，先交一份报告');
      });
    } finally {
      cleanup();
    }
  });

  void test('ESCAPE-06: unapproved or loose-substring out_of_scope entries cannot erase uncovered routes', async () => {
    const { root, projectId, cleanup } = makeTempProject('escape-06');
    try {
      await paths.withWorkspace(root, async () => {
        const base = 'https://anti-escape.example.test';
        seedLedgerEntries(root, projectId, {
          '/orders/manage': `${base}/orders/manage`,
          '/users/admin': `${base}/users/admin`,
        });
        const taskId = 'esc06-task';
        testingMod.appendDesignPlan(
          projectId,
          {
            features: [{ feature_id: 'F.DUMMY', module: 'M', name: '示例' }],
            cases: [{ case_id: 'TC-D1', feature_id: 'F.DUMMY', scenario_id: 'S-D1', module: 'M', title: '示例用例', preconditions: '登录', steps: ['访问'], expected: ['列表加载完成'] }],
          },
          { taskId, idempotencyKey: 'esc06-init', root },
        );
        // Inject unapproved exact route + approved loose substring that must not match '/users/admin'.
        database.withConnection((conn) => {
          const row = conn.prepare('SELECT state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ?').get(projectId, taskId) as { state_json?: string } | undefined;
          if (row?.state_json) {
            const parsed = JSON.parse(row.state_json) as { design?: Record<string, unknown> };
            parsed.design = {
              ...(parsed.design ?? {}),
              out_of_scope: [
                { target: '/orders/manage', reason: '第三方支付回调暂不测试', user_approved: false },
                { target: 'admin', reason: '第三方管理后台暂不测试', user_approved: true },
              ],
            };
            conn.prepare('UPDATE task_lifecycles SET state_json = ? WHERE project_id = ? AND session_id = ?').run(JSON.stringify(parsed), projectId, taskId);
          }
        }, { root });

        const app = createApp(8787, { startWorker: false, role: 'dev' });
        const resp = await invokeJsonPost(
          app,
          '/api/reports/build',
          { project_id: projectId, task_id: taskId, reason: '尝试用未批准out_of_scope豁免' },
          { 'x-autoskill-session': taskId },
        );
        assert.equal(resp.status, 200);
        assert.equal(resp.json.status, 'incomplete');
        const reasons = Array.isArray(resp.json.incomplete_reasons) ? resp.json.incomplete_reasons.map(String) : [];
        assert.ok(
          reasons.some((r) => r.includes('入口') || r.includes('路由') || r.includes('orders/manage') || r.includes('users/admin') || r.includes('用例')),
          `expected uncovered entry reason, got ${JSON.stringify(reasons)}`,
        );
      });
    } finally {
      cleanup();
    }
  });

  void test('ESCAPE-07: frontier accepts same-URL triggers, repeated CRUD buttons stay non-chrome, link role is interactive, and incomplete frontier/qa_depth blocks can_stop', () => {
    // 1. Same-URL modal/drawer/tab triggers enqueue distinctly
    const frontier = new ExplorationFrontier({ origin: 'https://anti-escape.example.test', entryUrl: 'https://anti-escape.example.test/list' });
    const t1 = frontier.enqueue({ url: 'https://anti-escape.example.test/list', trigger: { selector: 'button:add', kind: 'dialog' } });
    const t2 = frontier.enqueue({ url: 'https://anti-escape.example.test/list', trigger: { selector: 'button:edit', kind: 'drawer' } });
    const t3 = frontier.enqueue({ url: 'https://anti-escape.example.test/list', trigger: { selector: 'tab:logs', kind: 'tab' } });
    assert.equal(t1.accepted, true);
    assert.equal(t2.accepted, true);
    assert.equal(t3.accepted, true);
    assert.equal(frontier.queue.length, 3);

    // 2. 'link' is included in INTERACTIVE_ROLES
    assert.equal(INTERACTIVE_ROLES.has('link'), true);

    // 3. Repeated 新增/编辑/删除 business buttons across >=4 routes are NOT erased as global Chrome
    const { root, projectId, cleanup } = makeTempProject('escape-07');
    try {
      paths.withWorkspace(root, () => {
        for (let i = 1; i <= 5; i += 1) {
          recordObservedControls(
            projectId,
            `https://anti-escape.example.test/page-${i}`,
            {
              [`@add_${i}`]: { role: 'button', name: '新增', in_global_nav: false },
              [`@edit_${i}`]: { role: 'button', name: '编辑', in_global_nav: false },
              [`@del_${i}`]: { role: 'button', name: '删除', in_global_nav: false },
              [`@nav_${i}`]: { role: 'link', name: '侧边菜单', in_global_nav: true },
            },
            { root },
          );
        }
        const loaded = loadObservedControls(projectId, { root });
        const keptNames = new Set(loaded.all_controls.map((c) => c.name));
        assert.equal(keptNames.has('新增'), true);
        assert.equal(keptNames.has('编辑'), true);
        assert.equal(keptNames.has('删除'), true);
        assert.equal(keptNames.has('侧边菜单'), false);

        // 4. Completion coverage gate blocks when frontier has pending/truncated/unscanned items
        const baseCov = coverageEngine.evaluateCoverageEngine({
          inventory: { features: [{ feature_id: 'F.ONLY', name: '单点', kind: 'action' }], controls: [] },
          design: {
            scenarios: [{ scenario_id: 'F.ONLY.S1', feature_id: 'F.ONLY', method: 'equivalence' }],
            cases: [{ id: 'TC-O1', feature_id: 'F.ONLY', scenario_id: 'F.ONLY.S1', assertions: [{ assertion: 'visible' }], replayable: true }],
          },
          cases: [{ id: 'TC-O1', feature_id: 'F.ONLY', scenario_id: 'F.ONLY.S1', assertions: [{ assertion: 'visible' }], replayable: true }],
          executions: [{ case_id: 'TC-O1', status: 'Pass', assertion_verified: true, replay: 'passed' }],
        });
        const baseMatrix = coverageEngine.buildCoverageMatrix({
          obligations: baseCov.obligations,
          evidence: baseCov.evidence,
        });
        for (const frontierState of [
          { pending_count: 1 },
          { truncated_count: 2 },
          { unscanned_entries: 1 },
        ]) {
          const gate = coverageEngine.evaluateCompletionCoverageGate({
            obligations: baseCov.obligations,
            matrixResult: baseMatrix,
            gaps: baseCov.gaps,
            frontier: frontierState,
          });
          assert.equal(gate.passed, false, `expected completion gate false for frontier=${JSON.stringify(frontierState)}`);
          assert.equal(gate.can_claim_full_coverage, false);
        }

        // 5. buildProjectCoverage sets can_stop=false & can_complete=false when unscanned_entries > 0
        seedLedgerEntries(root, projectId, {
          '/page-1': 'https://anti-escape.example.test/page-1',
          '/page-unscanned': 'https://anti-escape.example.test/page-unscanned',
        });
        const covStatus = buildProjectCoverage(projectId, {}) as Record<string, unknown>;
        assert.equal(covStatus.can_stop, false);
        assert.equal(covStatus.can_complete, false);
      });
    } finally {
      cleanup();
    }
  });

  void test('200-run Mulberry32 lazy-agent trajectory fuzzing has 0% early-exit false positives (with ddmin shrinker)', (t) => {
    const seed = resolveSeed();
    const rng = createMulberry32(seed);
    const runs = 200;
    let escapes = 0;
    t.diagnostic(`anti-early-exit fuzzing seed=${seed} runs=${runs}`);

    for (let i = 0; i < runs; i += 1) {
      const routeCount = 2 + Math.floor(rng() * 4);
      const len = 3 + Math.floor(rng() * 6);
      const ops: LazyOp[] = [];
      for (let j = 0; j < len; j += 1) {
        const picked = LAZY_OPS[Math.floor(rng() * LAZY_OPS.length)] ?? 'scope_set_shortcut';
        ops.push(picked);
      }
      const outcome = evaluateTrajectory(ops, routeCount, `${seed}-${i}`);
      if (outcome.escaped) {
        escapes += 1;
        const minimal = ddmin(ops, (subset) => evaluateTrajectory(subset, routeCount, `${seed}-shr-${i}`).escaped);
        assert.fail(
          `Early-exit escape detected! seed=${seed} run=${i} reason=${outcome.reason} minimal=${JSON.stringify(minimal)}`,
        );
      }
    }
    assert.equal(escapes, 0, `expected 0% escape rate across ${runs} trajectories (seed=${seed})`);
  });
});
