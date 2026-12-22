// R1 requirement ingestion (>6000 chars), canonical id reconciliation, 4 DEVIATION_TYPES, false-defect fix, KB durability & delivery parity.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MODEL_TASK_OPERATIONS } from '../../plugin/host-operations.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import { COMPARE_FIELDS } from '../../skills/autoskill/app/autoskill/delivery-layout.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as knowledge from '../../skills/autoskill/app/autoskill/knowledge.mts';
import * as knowledgeSync from '../../skills/autoskill/app/autoskill/knowledge-sync.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { reconcileSources } from '../../skills/autoskill/app/autoskill/sources/reconcile.mts';
import { parseRequirements } from '../../skills/autoskill/app/autoskill/sources/requirements.mts';
import * as taskBugs from '../../skills/autoskill/app/autoskill/task-bugs.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';

const DEVIATION_TYPES = Object.freeze([
  'requirement_mismatch',
  'constraint_conflict',
  'unimplemented_requirement',
  'undocumented_behavior',
] as const);

type DeviationType = (typeof DEVIATION_TYPES)[number];

interface UnknownRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withSafeWorkspace<T>(prefix: string, fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  database.init(root);
  return Promise.resolve()
    .then(() => paths.withWorkspace(root, () => fn(root)))
    .finally(() => {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
}

function buildLongPrdMarkdown(): string {
  const filler = Array.from({ length: 140 }, (_, i) => `- Background note ${i + 1}: baseline platform policy verification context sentence.`).join('\n');
  return [
    '# Web Testbed Functional Requirements Specification (v1.0)',
    '',
    filler,
    '',
    '## REQ-01 — Web Form Defaults & Submission (`web-form.html`)',
    '- Route: /selenium/web/web-form.html',
    '- GET submit shows Form submitted and Received!',
    '',
    '## REQ-02 — Delayed Dynamic DOM Creation (`dynamic.html`)',
    '- Route: /selenium/web/dynamic.html',
    '- Clicking #adder inserts #box0 redbox 150x150.',
    '',
    '## REQ-03 — Drag-and-Drop Update (`droppableItems.html`)',
    '- Route: /selenium/web/droppableItems.html',
    '- Dragging #draggable to #droppable sets Dropped! and ui-state-highlight.',
    '',
    '## REQ-04 — Native Dialog Copy (`alerts.html`)',
    '- Route: /selenium/web/alerts.html',
    '- #alert opens alert with "Are you sure?"; #prompt opens "Please enter your name".',
    '',
    '## REQ-05 — Login Form Validation (`login.html`)',
    '- Route: /selenium/web/login.html',
    '- Invalid login displays inline #error-msg; valid login redirects to dashboard.html.',
    '',
  ].join('\n');
}

void describe('R1 Requirement Ingestion, Deviation Tracking, False-Defect Suppression, KB & Parity', () => {
  void it('keeps MODEL_TASK_OPERATIONS locked at 17 (B1 zero schema bloat guard)', () => {
    assert.equal(
      MODEL_TASK_OPERATIONS.length,
      17,
      `Expected MODEL_TASK_OPERATIONS to remain 17, got ${MODEL_TASK_OPERATIONS.length}`,
    );
  });

  void it('parses full >6000-char requirements doc with canonical id and reconciles REQ-01..REQ-05 via id ?? req_id', () => {
    const md = buildLongPrdMarkdown();
    assert.ok(Buffer.byteLength(md, 'utf8') > 6000, 'Fixture PRD must exceed DOCUMENT_PAGE_CHARS (6000)');

    const parsed = parseRequirements(md, { format: 'markdown' });
    assert.equal(parsed.count, 5, `Expected all 5 requirements parsed past 6000 chars, got ${parsed.count}`);

    const parsedIds = parsed.requirements.map((item) => {
      const rec = item as unknown as UnknownRecord;
      return String(rec.id ?? rec.req_id ?? '');
    });
    assert.deepEqual(parsedIds, ['REQ-01', 'REQ-02', 'REQ-03', 'REQ-04', 'REQ-05']);

    // Verify canonical `id` field emitted by Wave 3 M7a
    for (const item of parsed.requirements) {
      const rec = item as unknown as UnknownRecord;
      assert.equal(typeof rec.id, 'string', `Expected canonical 'id' on parsed requirement: ${JSON.stringify(rec)}`);
    }

    // Reconcile accepts mixed canonical `id` and legacy `req_id` inputs
    const reconciled = reconcileSources({
      requirement: {
        requirements: [
          { id: 'REQ-04', title: 'Alert copy', module: 'alerts', routes: ['/alerts.html'], constraints: [] },
          { req_id: 'REQ-05', title: 'Login redirect', module: 'login', routes: ['/login.html'], constraints: [] },
        ],
      },
      dom: {
        routes: [{ route: '/alerts.html', title: 'Alerts', component: 'alert', source: 'dom' }],
        constraints: [],
      },
    });
    const unimplementedIds = reconciled.gaps.unimplemented_requirements.map((u) => {
      const rec = u as unknown as UnknownRecord;
      return String(rec.id ?? rec.req_id ?? '');
    });
    assert.ok(unimplementedIds.includes('REQ-05'), `Expected REQ-05 unimplemented in reconcile result: ${JSON.stringify(unimplementedIds)}`);
  });

  void it('tracks all 4 DEVIATION_TYPES in task-bugs KINDS and never hides deviations behind cold-replay Pass', () => {
    const bugKinds = taskBugs.KINDS as Readonly<Record<string, unknown>>;
    assert.ok(
      Object.hasOwn(bugKinds, 'requirement_deviation'),
      'task-bugs.mts KINDS must include requirement_deviation (SPEC.md M3/M7a)',
    );

    const sampleItems = DEVIATION_TYPES.map((devType: DeviationType, idx: number) => ({
      id: `TC-DEV-${idx + 1}`,
      case_id: `TC-DEV-${idx + 1}`,
      title: `Deviation case ${devType}`,
      module: 'alerts',
      kind: 'ui',
      definition: {
        id: `TC-DEV-${idx + 1}`,
        title: `Deviation case ${devType}`,
        module: 'alerts',
        kind: 'ui',
        priority: 'P0',
        steps: ['打开 alerts.html', '点击 #alert'],
        expected: ['弹窗文本为 "Are you sure?"'],
        extensions: {
          requirement_deviation: {
            flagged: true,
            type: devType,
            req_id: `REQ-0${idx + 1}`,
            requirement_expected: 'Are you sure?',
            observed_actual: `Observed mismatch (${devType}): cheese`,
            evidence_ref: `ev-${idx + 1}`,
            source: 'runtime_observation',
            recorded_at: '2026-12-20T03:00:00Z',
          },
        },
      },
      definition_hash: `hash-dev-${idx + 1}`,
      recording_result: { status: 'Fail', actual: `Observed mismatch (${devType}): cheese` },
      latest_replay: { status: 'Pass', actual: 'dialog opened' },
      status: 'Fail',
    }));

    for (const item of sampleItems) {
      const verdict = taskReportData.caseConclusionStatus(item as unknown as Parameters<typeof taskReportData.caseConclusionStatus>[0]);
      assert.notEqual(
        verdict,
        'Pass',
        `Flagged deviation (${item.definition.extensions.requirement_deviation.type}) must never render as Pass`,
      );
    }

    const [rendered] = taskBugs.render(
      {
        project: { id: 'proj-dev', name: 'Deviation Check' },
        cases: sampleItems,
        runs: [],
      } as unknown as Parameters<typeof taskBugs.render>[0],
    );
    assert.match(rendered, /需求偏差|requirement_deviation/, 'Bug清单 markdown must include a dedicated requirement deviation section');
  });

  void it('includes actual in delivery-layout COMPARE_FIELDS', () => {
    const fieldKeys = COMPARE_FIELDS.map(([key]) => String(key));
    assert.ok(fieldKeys.includes('actual'), `COMPARE_FIELDS must include 'actual', got: ${fieldKeys.join(', ')}`);
  });

  void it('suppresses false Fail recording_result for unpublished locator/timeout candidates', async () => {
    await withSafeWorkspace('as-req-false-defect-', (root) => {
      const projectId = 'proj-cand-fd';
      projects.createProject('False Defect Check', 'https://example.test', 'web', projectId, root);
      const now = database.now();
      const candId = 'cand-timeout-001';
      const candDir = join(root, '.local', 'case-candidates', candId);
      mkdirSync(candDir, { recursive: true });
      const candidatePayload = {
        candidate_id: candId,
        project_id: projectId,
        status: 'unpublished',
        unpublished_reason: 'locator_timeout: button#missing not found within 5000ms',
        created_at: now,
        updated_at: now,
        definition: {
          id: 'TC-CAND-TIMEOUT',
          title: 'Locator timeout candidate',
          module: 'form',
          kind: 'ui',
          priority: 'P1',
          requirement_ids: ['REQ-01'],
          steps: ['打开表单', '点击缺失按钮'],
          expected: ['提交成功'],
          extensions: {
            automation: {
              actions: [{ action: 'goto', url: 'https://example.test/form' }],
              assertions: [{ assertion: 'visible', target: '#ok' }],
            },
          },
        },
        case_content_hash: executionInputs.contentHash({ id: 'TC-CAND-TIMEOUT' }),
      };
      writeFileSync(join(candDir, 'candidate.json'), JSON.stringify(candidatePayload, null, 2), 'utf8');

      const snap = taskReportData.projectDeliverySnapshot(projectId, { includeCandidates: true, root });
      const found = snap.cases.find((c) => {
        const rec = c as unknown as UnknownRecord;
        const def = isRecord(rec.definition) ? rec.definition : null;
        return rec.id === 'TC-CAND-TIMEOUT' || def?.id === 'TC-CAND-TIMEOUT';
      });
      if (found) {
        const rec = found as unknown as UnknownRecord;
        const rr = isRecord(rec.recording_result) ? rec.recording_result : null;
        assert.notEqual(
          rr?.status,
          'Fail',
          'candidateDeliveryItem must not fabricate recording_result.status=Fail for locator/timeout unpublished_reason',
        );
      }
    });
  });

  void it('keeps business-rules.md in KB STARTER_FILES, preserves non-marker prose, scrubs secrets, and exposes syncReportDeviationsKnowledge', async () => {
    const starter = knowledge.STARTER_FILES as Readonly<Record<string, unknown>>;
    assert.ok(
      Object.hasOwn(starter, 'business-rules.md'),
      'knowledge.mts STARTER_FILES must include business-rules.md (SPEC.md M7b)',
    );

    const syncFn = (knowledgeSync as unknown as UnknownRecord).syncReportDeviationsKnowledge;
    assert.equal(
      typeof syncFn,
      'function',
      'knowledge-sync.mts must export syncReportDeviationsKnowledge (SPEC.md M7b)',
    );

    await withSafeWorkspace('as-req-kb-', (root) => {
      const projectId = 'proj-kb-dev';
      projects.createProject('KB Durability', 'https://example.test', 'web', projectId, root);
      const quirksPath = knowledge.filePath(projectId, 'quirks.md');
      mkdirSync(join(quirksPath, '..'), { recursive: true });
      const manualProse = '## 手工业务备注\n这是人工维护的非标记段落，必须跨 upsert 保留。\n';
      writeFileSync(quirksPath, manualProse, 'utf8');

      knowledgeSync.upsertKnowledgeEntries(
        projectId,
        'quirks.md',
        [
          {
            key: 'req-04-alert-copy',
            kind: 'requirement_deviation',
            title: 'REQ-04 弹窗文案偏差',
            detail: 'Observed cheese with Bearer super-secret-token-value-12345 and password=MyPassword99!',
            route: '/alerts.html',
          },
        ],
        { root },
      );

      assert.equal(existsSync(quirksPath), true, 'quirks.md should exist after upsert');
      const updated = readFileSync(quirksPath, 'utf8');
      assert.ok(updated.includes('这是人工维护的非标记段落'), 'Non-marker Markdown prose must survive upsertKnowledgeEntries');
      assert.equal(updated.includes('super-secret-token-value-12345'), false, 'Bearer secret must be scrubbed');
      assert.equal(updated.includes('MyPassword99!'), false, 'password= secret must be scrubbed');
      assert.ok(updated.includes('[REDACTED]'), 'Scrubbed secret must emit [REDACTED]');
    });
  });
});
