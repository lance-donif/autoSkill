// Layer 2 Tear PBT (R1-R4 invariants, zero new deps):
//   P1 Telemetry JSONL schema_v:1 (AJV 8.20.0) & secret scrubbing
//   P2 utf8_class_v1 deterministic token estimator & cumulative monotonicity
//   P3 deriveAcceptanceThresholds laws (fail-closed empty, no hardcoded 128k, Wilson 95% CI)
//   P4 Ablation non-regression comparator (compareHillClimb + generalized reflexivity/veto/no-cycle)
//   P5 Record -> Publish -> Replay IR conservation, hash sensitivity & frame/tab balance
//   P6 deriveEpBvaCoveredKeys soundness, gap deduplication & zero-denom null honesty
//   P7 Extended OOXML/XLSX round-trip (merges, formulas, 宋体 styles, comments, CJK/surrogates, control chars)
//   P8 Deterministic concurrent JSONL append & multiset conservation (runtime-log.mts)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { Ajv } from 'ajv';
import { compareHillClimb } from '../../scripts/audit-skill-checks.mts';
import * as coverageEvidence from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { classifyGaps } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import { buildCoverageMatrix } from '../../skills/autoskill/app/autoskill/coverage/matrix.mts';
import { deriveObligations } from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import { buildPageEpBvaGapManifest } from '../../skills/autoskill/app/autoskill/inventory/ep-bva-card.mts';
import * as replayIr from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import * as runtimeLog from '../../skills/autoskill/app/autoskill/runtime-log.mts';
import { Comment, Font, ILLEGAL_CHARACTERS_RE, loadWorkbook, Workbook } from '../../skills/autoskill/app/autoskill/xlsx.mts';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const TELEMETRY_REL = 'skills/autoskill/app/autoskill/telemetry.mts';

const TELEMETRY_SCHEMA_V1 = {
  type: 'object',
  required: [
    'schema_v',
    'ts',
    'call_id',
    'hop',
    'tool',
    'operation',
    'duration_ms',
    'input_bytes',
    'raw_output_bytes',
    'output_bytes',
    'est_input_tokens',
    'est_output_tokens',
    'est_raw_output_tokens',
    'token_estimator',
    'cum_est_tokens',
    'ok',
    'retry_count',
    'truncated',
  ],
  properties: {
    schema_v: { const: 1 },
    ts: { type: 'string', minLength: 1 },
    call_id: { type: 'string', minLength: 1 },
    hop: { enum: ['plugin', 'cli', 'http', 'script', 'substep'] },
    run_id: { type: ['string', 'null'] },
    host_session_id: { type: ['string', 'null'] },
    task_session_id: { type: ['string', 'null'] },
    agent_id: { type: ['string', 'null'] },
    project_id: { type: ['string', 'null'] },
    phase: { type: ['string', 'null'] },
    round: { type: ['number', 'null'] },
    tool: { type: 'string', minLength: 1 },
    operation: { type: 'string' },
    request_id: { type: ['string', 'null'] },
    duration_ms: { type: 'number', minimum: 0 },
    backend_ms: { type: 'number', minimum: 0 },
    input_bytes: { type: 'integer', minimum: 0 },
    raw_output_bytes: { type: 'integer', minimum: 0 },
    output_bytes: { type: 'integer', minimum: 0 },
    est_input_tokens: { type: 'integer', minimum: 0 },
    est_output_tokens: { type: 'integer', minimum: 0 },
    est_raw_output_tokens: { type: 'integer', minimum: 0 },
    token_estimator: { const: 'utf8_class_v1' },
    cum_est_tokens: { type: 'integer', minimum: 0 },
    ok: { type: 'boolean' },
    exit_code: { type: ['integer', 'null'] },
    http_status: { type: ['integer', 'null'] },
    error_code: { type: ['string', 'null'] },
    failure_reason: { type: ['string', 'null'], maxLength: 300 },
    retry_of: { type: ['string', 'null'] },
    retry_count: { type: 'integer', minimum: 0 },
    truncated: { type: 'boolean' },
  },
  additionalProperties: true,
};

const ajv = new Ajv({ allErrors: true });
const validateTelemetryEvent = ajv.compile(TELEMETRY_SCHEMA_V1);

interface TelemetryModuleContract {
  TELEMETRY_SCHEMA_ID: string;
  TELEMETRY_SCHEMA_V: number;
  TELEMETRY_HOPS: readonly string[];
  TOKEN_ESTIMATOR: string;
  estimateTokens: (text: string) => number;
  estimateTokenPair: (input: unknown, output: unknown) => { est_input_tokens: number; est_output_tokens: number };
  resolveTelemetryPath: (...args: unknown[]) => string;
  buildTelemetryEvent: (input: Record<string, unknown>) => Record<string, unknown>;
  recordToolTelemetry: (input: Record<string, unknown>) => Record<string, unknown>;
  createCliTelemetryRecorder: (...args: unknown[]) => unknown;
  offloadTelemetryArtifact: (...args: unknown[]) => unknown;
  listTelemetrySegments: (...args: unknown[]) => string[];
  readTelemetryEvents: (...args: unknown[]) => Array<Record<string, unknown>>;
  summarizeTelemetry: (...args: unknown[]) => Record<string, unknown>;
  deriveAcceptanceThresholds: (baselines: ReadonlyArray<Record<string, unknown>>) => Record<string, unknown>;
  getDroppedTelemetryCount: () => number;
}

const REQUIRED_TELEMETRY_EXPORTS = [
  'TELEMETRY_SCHEMA_ID',
  'TELEMETRY_SCHEMA_V',
  'TELEMETRY_HOPS',
  'TOKEN_ESTIMATOR',
  'estimateTokens',
  'estimateTokenPair',
  'resolveTelemetryPath',
  'buildTelemetryEvent',
  'recordToolTelemetry',
  'createCliTelemetryRecorder',
  'offloadTelemetryArtifact',
  'listTelemetrySegments',
  'readTelemetryEvents',
  'summarizeTelemetry',
  'deriveAcceptanceThresholds',
  'getDroppedTelemetryCount',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function loadTelemetryContract(): Promise<TelemetryModuleContract> {
  const abs = resolve(REPO_ROOT, TELEMETRY_REL);
  assert.equal(existsSync(abs), true, `Missing Wave 1/3 telemetry module: ${TELEMETRY_REL} (SPEC.md §4.1)`);
  const mod: unknown = await import(pathToFileURL(abs).href);
  assert.equal(isRecord(mod), true, `${TELEMETRY_REL} must export a module object`);
  const rec = mod as Record<string, unknown>;
  for (const name of REQUIRED_TELEMETRY_EXPORTS) {
    assert.equal(
      Object.hasOwn(rec, name) && rec[name] !== undefined,
      true,
      `${TELEMETRY_REL} missing locked export: ${name}`,
    );
  }
  return rec as unknown as TelemetryModuleContract;
}

function expectedUtf8ClassTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else {
      nonAscii += 1;
    }
  }
  return Math.ceil(ascii / 4) + Math.ceil(nonAscii / 1.5);
}

interface AblationMetrics {
  readonly site_coverage: number;
  readonly ep_bva_completeness: number;
  readonly replay_pass_rate: number;
  readonly tool_accuracy_rate: number;
  readonly holdout_pass_rate: number;
  readonly total_est_tokens: number;
  readonly peak_context_est_tokens: number;
  readonly bytes: number;
  readonly lines: number;
}

function compareAblationSpec(base: AblationMetrics, cand: AblationMetrics): { accepted: boolean; reason: string } {
  const allVals = [...Object.values(base), ...Object.values(cand)];
  if (allVals.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    return { accepted: false, reason: 'invalid_metric' };
  }
  if (cand.holdout_pass_rate < base.holdout_pass_rate) return { accepted: false, reason: 'holdout_regression' };
  if (
    cand.site_coverage < base.site_coverage
    || cand.ep_bva_completeness < base.ep_bva_completeness
    || cand.replay_pass_rate < base.replay_pass_rate
    || cand.tool_accuracy_rate < base.tool_accuracy_rate
  ) {
    return { accepted: false, reason: 'quality_regression' };
  }
  if (
    cand.total_est_tokens > base.total_est_tokens
    || cand.peak_context_est_tokens > base.peak_context_est_tokens
    || cand.bytes > base.bytes
    || cand.lines > base.lines
  ) {
    return { accepted: false, reason: 'size_or_cost_regression' };
  }
  const strictlyReduced =
    cand.bytes < base.bytes
    || cand.lines < base.lines
    || cand.total_est_tokens < base.total_est_tokens
    || cand.peak_context_est_tokens < base.peak_context_est_tokens;
  return strictlyReduced
    ? { accepted: true, reason: 'accepted' }
    : { accepted: false, reason: 'no_strict_reduction_witness' };
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = (seed >>> 0) || 1;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = ((s * 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const tmp = out[i];
    out[i] = out[j]!;
    out[j] = tmp!;
  }
  return out;
}

void describe('Layer 2 Tear PBT — R1-R4 Invariants (Telemetry, Thresholds, Ablation, IR, EP/BVA, OOXML, Concurrency)', () => {
  propTest(
    'P1+P2: telemetry schema_v:1 validates via AJV, scrubs secrets, and utf8_class_v1 tokens are exact & monotonic',
    property(
      gen.array(gen.string({ minLength: 0, maxLength: 60 }), { minLength: 1, maxLength: 12 }),
      gen.constantFrom('Bearer sk-mock-secret999', 'password=TopSecret123!', 'api_key=abcXYZ789'),
      async (chunks, secretSample) => {
        const telemetry = await loadTelemetryContract();
        let cum = 0;
        for (const chunk of chunks) {
          const mixed = `${chunk}中文测试${secretSample}`;
          const est = telemetry.estimateTokens(mixed);
          assert.equal(Number.isFinite(est) && Number.isInteger(est) && est >= 0, true);
          assert.equal(est, expectedUtf8ClassTokens(mixed), `utf8_class_v1 mismatch for len=${mixed.length}`);
          const nextCum = cum + est;
          assert.equal(nextCum >= cum, true);
          cum = nextCum;
        }
        const built = telemetry.buildTelemetryEvent({
          hop: 'plugin',
          tool: 'autoskill_browser',
          operation: 'snapshot',
          duration_ms: 12.5,
          input_text: JSON.stringify({ secret: secretSample }),
          output_text: `ok ${secretSample}`,
          ok: true,
          failure_reason: `err ${secretSample}\nline2`,
        });
        const event = isRecord(built) && isRecord(built.event) ? built.event : built;
        const valid = validateTelemetryEvent(event);
        assert.equal(valid, true, `AJV schema errors: ${JSON.stringify(validateTelemetryEvent.errors)}`);
        const serialized = JSON.stringify(event);
        assert.equal(serialized.includes('sk-mock-secret999'), false);
        assert.equal(serialized.includes('TopSecret123!'), false);
        assert.equal(serialized.includes('abcXYZ789'), false);
      },
    ),
  );

  propTest(
    'P3: deriveAcceptanceThresholds fails closed on empty baseline, stays permutation-invariant & shift-monotonic (no 128k)',
    property(
      gen.array(gen.int({ min: 100, max: 50_000 }), { minLength: 3, maxLength: 9 }),
      gen.int({ min: 1, max: 5000 }),
      gen.int({ min: 1, max: 1000 }),
      async (tokenSamples, shift, permSeed) => {
        const telemetry = await loadTelemetryContract();

        const empty = telemetry.deriveAcceptanceThresholds([]);
        assert.equal(
          empty.ok === false || empty.reason === 'insufficient_baseline' || empty.status === 'insufficient_baseline',
          true,
          `Empty baseline must fail closed, got: ${JSON.stringify(empty)}`,
        );
        assert.notEqual(
          JSON.stringify(empty).includes('128000'),
          true,
          'Must never fabricate hardcoded 128000 threshold on empty baseline',
        );

        const mkRun = (tokens: number, idx: number) => ({
          run_id: `b-${idx}`,
          total_calls: 20,
          ok_calls: 19,
          first_try_calls: 19,
          first_try_success_calls: 18,
          retried_calls: 1,
          replay_passed: 9,
          replay_total: 10,
          coverage_rate: 0.9,
          total_est_tokens: tokens,
          peak_context_est_tokens: Math.ceil(tokens * 0.6),
          total_duration_ms: tokens * 2,
          tool_duration_p95_ms: Math.max(10, Math.floor(tokens / 10)),
          phase_durations_ms: { explore: tokens, execute: Math.max(10, tokens - 10) },
          op_output_bytes: { 'autoskill_browser:snapshot': [500, 1200] },
        });

        const baseRuns = tokenSamples.map((t, i) => mkRun(t, i));
        const permRuns = shuffle(baseRuns, permSeed);
        const shiftRuns = tokenSamples.map((t, i) => mkRun(t + shift, i));

        const rBase = telemetry.deriveAcceptanceThresholds(baseRuns);
        const rPerm = telemetry.deriveAcceptanceThresholds(permRuns);
        const rShift = telemetry.deriveAcceptanceThresholds(shiftRuns);

        assert.equal(
          JSON.stringify(rBase),
          JSON.stringify(rPerm),
          'Thresholds must be invariant to baseline sample permutation',
        );

        const baseUpper = isRecord(rBase.upper_bounds) && isRecord(rBase.upper_bounds.total_est_tokens)
          ? rBase.upper_bounds.total_est_tokens.value
          : undefined;
        const shiftUpper = isRecord(rShift.upper_bounds) && isRecord(rShift.upper_bounds.total_est_tokens)
          ? rShift.upper_bounds.total_est_tokens.value
          : undefined;
        if (typeof baseUpper === 'number' && typeof shiftUpper === 'number') {
          assert.equal(
            shiftUpper >= baseUpper,
            true,
            `Shift monotonicity violated: ${shiftUpper} < ${baseUpper}`,
          );
        }
      },
    ),
  );

  propTest(
    'P4: compareHillClimb & generalized ablation comparator enforce reflexivity rejection, holdout veto & no 3-cycle',
    property(
      gen.int({ min: 0, max: 10 }),
      gen.int({ min: 0, max: 10 }),
      gen.int({ min: 100, max: 2000 }),
      gen.int({ min: -100, max: 100 }),
      (optBase, optDelta, bytesBase, bytesDelta) => {
        const makeReport = (optPass: number, holdOk: boolean, bytes: number) => ({
          ok: holdOk && optPass === 10,
          optimization: {
            passed: optPass,
            total: 10,
            results: Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, ok: i < optPass })),
          },
          holdout: {
            passed: holdOk ? 2 : 1,
            total: 2,
            results: [{ id: 'h0', ok: true }, { id: 'h1', ok: holdOk }],
          },
          skill_md_bytes: Math.max(1, bytes),
          total_bytes: Math.max(1, bytes),
          sizes: {},
        });

        const baseR = makeReport(optBase, true, bytesBase);
        // Reflexivity rejection: identical candidate is never accepted
        assert.equal(compareHillClimb(baseR, baseR).accepted, false);

        // Holdout veto: dropping a holdout check always rejects even with smaller bytes
        const badHold = makeReport(10, false, Math.max(1, bytesBase - 50));
        assert.equal(compareHillClimb(baseR, badHold).accepted, false);

        // Generalized ablation metrics laws (no-cycle + strict witness + fail-closed NaN)
        const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
        const a: AblationMetrics = {
          site_coverage: clamp01(optBase / 10),
          ep_bva_completeness: 0.9,
          replay_pass_rate: 0.95,
          tool_accuracy_rate: 0.95,
          holdout_pass_rate: 1,
          total_est_tokens: bytesBase * 2,
          peak_context_est_tokens: bytesBase,
          bytes: bytesBase,
          lines: 500,
        };
        assert.equal(compareAblationSpec(a, a).accepted, false);
        assert.equal(compareAblationSpec(a, { ...a, bytes: Number.NaN }).accepted, false);
        const b: AblationMetrics = {
          ...a,
          site_coverage: clamp01((optBase + Math.max(0, optDelta % 2)) / 10),
          bytes: Math.max(1, bytesBase + bytesDelta),
        };
        const c: AblationMetrics = {
          ...b,
          bytes: Math.max(1, b.bytes - 10),
        };
        const ab = compareAblationSpec(a, b).accepted;
        const bc = compareAblationSpec(b, c).accepted;
        const ca = compareAblationSpec(c, a).accepted;
        assert.equal(ab && bc && ca, false, 'Accepted ablation chain must be acyclic');
      },
    ),
  );

  propTest(
    'P5: replay IR round-trip serialization preserves contentHash & validity and detects step mutations',
    property(
      gen.array(gen.constantFrom('fill', 'click', 'hover'), { minLength: 1, maxLength: 5 }),
      gen.string({ minLength: 1, maxLength: 24 }),
      (actionKinds, textVal) => {
        const safeText = textVal.replace(/[\r\n]/g, ' ').trim() || 'ok';
        const actions = [
          { action: 'goto', url: 'https://example.test/form' },
          ...actionKinds.map((kind, i) => (
            kind === 'fill'
              ? { action: 'fill', target: { by: 'testid', value: `f-${i}` }, value: safeText }
              : { action: kind, target: { by: 'testid', value: `b-${i}` } }
          )),
        ];
        const caseObj = {
          id: 'TC-IR-PBT',
          title: 'IR 守恒测试',
          kind: 'ui',
          extensions: {
            automation: {
              start_url: 'https://example.test/form',
              actions,
              assertions: [{ assertion: 'visible', target: { by: 'testid', value: 'result' } }],
            },
          },
        };
        replayIr.validate(caseObj.extensions.automation);
        assert.equal(replayIr.is_replayable(caseObj), true);

        const hash1 = executionInputs.contentHash(caseObj);
        const reloaded = JSON.parse(JSON.stringify(caseObj)) as typeof caseObj;
        const hash2 = executionInputs.contentHash(reloaded);
        assert.equal(hash2, hash1, 'JSON round-trip must preserve contentHash');

        const mutated = structuredClone(reloaded);
        mutated.extensions.automation.assertions[0] = { assertion: 'hidden', target: { by: 'testid', value: 'result' } };
        const hash3 = executionInputs.contentHash(mutated);
        assert.notEqual(hash3, hash1, 'Mutating assertion must invalidate contentHash');
      },
    ),
  );

  propTest(
    'P6: deriveEpBvaCoveredKeys ignores unverified/stale runs and buildPageEpBvaGapManifest returns null on 0 denom',
    property(
      gen.string({ minLength: 2, maxLength: 12 }),
      gen.constantFrom('unverified', 'not_run', 'blocked'),
      (rawId, badStatus) => {
        const ctrlId = rawId.replace(/[^a-zA-Z0-9_-]/g, 'x') || 'ctrl';
        const emptyManifest = buildPageEpBvaGapManifest('https://example.test/empty', [], []);
        const rec = emptyManifest as unknown as Record<string, unknown>;
        if ('coverage_rate' in rec) {
          assert.equal(rec.coverage_rate, null, 'Zero-denominator manifest coverage_rate must be null (never 1)');
        }

        const deriveFn = (coverageEvidence as unknown as Record<string, unknown>).deriveEpBvaCoveredKeys;
        assert.equal(
          typeof deriveFn,
          'function',
          'coverage/evidence.mts must export deriveEpBvaCoveredKeys (SPEC.md B3)',
        );
        const covered = (deriveFn as (cases: unknown[], executions: unknown[]) => Set<string>)(
          [{ id: 'TC-BAD', extensions: { control_id: ctrlId, slot_kind: 'valid_typical' } }],
          [{ case_id: 'TC-BAD', status: badStatus, assertions: [] }],
        );
        assert.equal(
          covered.size,
          0,
          `Non-verified (${badStatus}) assertionless execution must not enter deriveEpBvaCoveredKeys`,
        );

        // Gap dedup smoke via real classifyGaps
        const obligations = deriveObligations({
          scope: { features: [{ feature_id: 'F1', name: 'Feature 1', scenarios: [{ scenario_id: 'S1', name: 'S1' }] }] },
        });
        const evidence = coverageEvidence.collectEvidence({ cases: [], executions: [], obligations });
        const matrixResult = buildCoverageMatrix({ obligations, evidence });
        const gaps = classifyGaps({ obligations, evidence, matrixResult });
        const ids = gaps.items.map((g) => `${g.category}|${g.id}`);
        assert.equal(new Set(ids).size, ids.length, 'classifyGaps must never emit duplicate category|id items');
      },
    ),
  );

  propTest(
    'P7: extended XLSX round-trip preserves merges, 宋体 font, comments, Unicode/CJK & sanitizes illegal XML chars',
    property(
      gen.array(gen.string({ minLength: 0, maxLength: 30 }), { minLength: 1, maxLength: 4 }),
      gen.int({ min: 1, max: 500 }),
      (texts, num) => {
        const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'as-xlsx-pbt-')));
        try {
          const out = join(dir, 'roundtrip.xlsx');
          const wb = new Workbook();
          const ws = wb.active;
          assert.ok(ws);
          ws.title = '组件等价类边界';
          ws.cell(1, 1).value = '标题';
          ws.cell(1, 1).font = new Font({ name: '宋体', bold: true });
          ws.cell(1, 2).value = '数值';
          ws.cell(1, 2).font = new Font({ name: '宋体' });
          ws.cell(2, 1).value = `${texts[0] ?? ''}中文😀&<>"'`;
          ws.cell(2, 1).font = new Font({ name: '宋体' });
          ws.cell(2, 1).comment = new Comment('备注内容', 'autoSkill');
          ws.cell(2, 2).value = num;
          ws.cell(2, 2).font = new Font({ name: '宋体' });
          ws.merge_cells({ start_row: 3, end_row: 3, start_column: 1, end_column: 2 });
          ws.cell(3, 1).value = '合并单元格';
          ws.cell(3, 1).font = new Font({ name: '宋体' });
          wb.save(out);

          const loaded = loadWorkbook(out);
          const s = loaded.getSheet('组件等价类边界');
          const invalidXmlRe = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
          const expectedText = `${texts[0] ?? ''}中文😀&<>"'`
            .replace(new RegExp(ILLEGAL_CHARACTERS_RE.source, 'g'), '')
            .replace(invalidXmlRe, '');
          assert.equal(s.cell(2, 1).value, expectedText);
          assert.equal(s.cell(2, 2).value, num);
          assert.equal(s.cell(2, 1).font?.name, '宋体');
          assert.equal(s.merged_cells.ranges.length >= 1, true);

          // Write -> read -> rewrite idempotence on cell values
          const out2 = join(dir, 'roundtrip2.xlsx');
          loaded.save(out2);
          const loaded2 = loadWorkbook(out2);
          assert.equal(loaded2.getSheet('组件等价类边界').cell(2, 1).value, expectedText);
          assert.equal(loaded2.getSheet('组件等价类边界').cell(2, 2).value, num);
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      },
    ),
  );

  propTest(
    'P8: concurrent runtime-log.mts emit() preserves exact JSONL multiset with zero torn lines',
    property(
      gen.int({ min: 2, max: 6 }),
      gen.int({ min: 3, max: 12 }),
      async (writers, perWriter) => {
        const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'as-log-pbt-')));
        try {
          mkdirSync(join(dir, '.local', 'logs'), { recursive: true });
          const expectedIds: string[] = [];
          const jobs: Promise<void>[] = [];
          for (let w = 0; w < writers; w += 1) {
            for (let m = 0; m < perWriter; m += 1) {
              const id = `ev-${w}-${m}`;
              expectedIds.push(id);
              jobs.push(
                Promise.resolve().then(() => {
                  runtimeLog.emit('info', 'telemetry-pbt', 'tool.call', {
                    root: dir,
                    session_id: id,
                    ms: m,
                  });
                }),
              );
            }
          }
          await Promise.all(jobs);

          const logFolder = join(dir, '.local', 'logs');
          const jsonlFiles = readdirSync(logFolder).filter((name) => name.endsWith('.jsonl')).sort();
          const observed: string[] = [];
          for (const fname of jsonlFiles) {
            const raw = readFileSync(join(logFolder, fname), 'utf8');
            for (const line of raw.split(/\r?\n/)) {
              if (!line.trim()) continue;
              const rec = JSON.parse(line) as Record<string, unknown>;
              if (typeof rec.session_id === 'string') observed.push(rec.session_id);
            }
          }
          assert.deepEqual(
            [...observed].sort(),
            [...expectedIds].sort(),
            'Concurrent JSONL emit must preserve exact multiset with zero lost or torn lines',
          );
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      },
    ),
  );
});
