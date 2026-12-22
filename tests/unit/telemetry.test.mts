import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { attachContext } from '../../plugin/host-context.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import { emitRuntimeLog, scrubText as pluginScrubText, withFallbackLock } from '../../plugin/runtime-log.mts';
import {
  recordPluginTelemetry,
  resetPluginTelemetryStateForTest,
} from '../../plugin/telemetry.mts';
import { readKnowledge } from '../../skills/autoskill/app/autoskill/context-service.mts';
import {
  deriveAcceptanceThresholds,
  estimateTokenPair,
  estimateTokens,
  listTelemetrySegments,
  readTelemetryEvents,
  recordToolTelemetry,
  resetTelemetryStateForTest,
  resolveTelemetryPath,
  summarizeTelemetry,
  TELEMETRY_SCHEMA_ID,
  TELEMETRY_SCHEMA_V,
  TOKEN_ESTIMATOR,
} from '../../skills/autoskill/app/autoskill/telemetry.mts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetTelemetryStateForTest();
  resetPluginTelemetryStateForTest();
  delete process.env.AUTOSKILL_TELEMETRY_PATH;
  delete process.env.AUTOSKILL_TELEMETRY_FILE;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release delays.
      }
    }
  }
});

void describe('telemetry.mts schema, estimator, redaction, rotation, and thresholds', () => {
  void it('computes deterministic utf8_class_v1 tokens for ASCII, CJK, mixed JSON, and emoji pairs', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('abcd'), 1);
    assert.equal(estimateTokens('abcde'), 2);
    // 3 CJK chars => ceil(3 / 1.5) = 2
    assert.equal(estimateTokens('测试中'), 2);
    // 1 emoji surrogate pair = 1 non-ASCII code point => ceil(1 / 1.5) = 1
    assert.equal(estimateTokens('🚀'), 1);
    // Mixed: 4 ASCII ("ok:1") => 1 + 2 CJK ("通过") => ceil(2 / 1.5)=2 => total 3
    assert.equal(estimateTokens('ok:1通过'), 3);

    const pair = estimateTokenPair('hello', '你好世界');
    assert.equal(pair.token_estimator, TOKEN_ESTIMATOR);
    assert.equal(pair.input_bytes, 5);
    assert.equal(pair.output_bytes, Buffer.byteLength('你好世界', 'utf8'));
    assert.equal(pair.est_input_tokens, 2);
    assert.equal(pair.est_output_tokens, 3);
  });

  void it('respects AUTOSKILL_TELEMETRY_PATH and AUTOSKILL_TELEMETRY_FILE overrides', () => {
    const customPath = join(makeTempDir('tel-override-'), 'custom', 'events.jsonl');
    assert.equal(
      resolveTelemetryPath({ env: { AUTOSKILL_TELEMETRY_PATH: customPath } }),
      customPath,
    );
    assert.equal(
      resolveTelemetryPath({ env: { AUTOSKILL_TELEMETRY_FILE: customPath } }),
      customPath,
    );
    const defaultPath = resolveTelemetryPath({
      root: 'C:\\ws',
      runId: 'run/with spaces',
      env: {},
    });
    assert.match(defaultPath, /\.local[\\/]+telemetry[\\/]+run_with_spaces\.jsonl$/);
  });

  void it('records valid autoskill.tool_telemetry.v1 events and scrubs secrets including credentials.json', () => {
    const root = makeTempDir('tel-scrub-');
    const localDir = join(root, '.local');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(
      join(localDir, 'credentials.json'),
      JSON.stringify({ admin_pass: 'SuperSecretLiteral!99' }),
      'utf8',
    );
    const outFile = join(root, 'telemetry.jsonl');
    const event = recordToolTelemetry(
      {
        hop: 'plugin',
        run_id: 'r1',
        host_session_id: 'hs-1',
        task_session_id: 'ts-1',
        phase: 'EXECUTING',
        round: 2,
        tool: 'autoskill_task',
        operation: 'case.submit',
        request_id: 'req-1',
        duration_ms: 42.5,
        input_text: '{"x":1}',
        output_text: '{"ok":true}',
        ok: false,
        exit_code: 1,
        error_code: 'auth_error',
        failure_reason: 'Authorization: Bearer eyJhbGciOi.secret password=abc123 literal=SuperSecretLiteral!99',
        host_tokens: 1234,
      },
      { root, filePath: outFile },
    );

    assert.ok(event);
    assert.equal(event.schema, TELEMETRY_SCHEMA_ID);
    assert.equal(event.schema_v, TELEMETRY_SCHEMA_V);
    assert.equal(event.seq, 1);
    assert.equal(event.action, 'case.submit');
    assert.equal(event.session_id, 'hs-1');
    assert.equal(event.host_tokens, 1234);
    assert.equal(event.token_estimator, 'utf8_class_v1');
    assert.ok(event.peak_context_est_tokens >= 1234);
    assert.ok(event.failure_reason);
    assert.doesNotMatch(event.failure_reason, /eyJhbGciOi|abc123|SuperSecretLiteral!99/);
    assert.match(event.failure_reason, /\[REDACTED\]/);

    const readBack = readTelemetryEvents(outFile);
    assert.equal(readBack.length, 1);
    const raw = readFileSync(outFile, 'utf8');
    assert.doesNotMatch(raw, /eyJhbGciOi|abc123|SuperSecretLiteral!99/);

    // Plugin fallback scrubText also redacts JSON/header/cookie patterns and credentials.json literals
    const scrubbed = pluginScrubText(
      '{"access_token":"tok-json-1"} Cookie: sid=xyz Set-Cookie: a=b X-Api-Key: k99 lit=SuperSecretLiteral!99',
      undefined,
      root,
    );
    assert.doesNotMatch(scrubbed, /tok-json-1|sid=xyz|a=b|k99|SuperSecretLiteral!99/);
    assert.equal(pluginScrubText('abcdef', 2), '...');
  });

  void it('rotates monotonically into .part-NNNN.jsonl segments without overwriting prior records', () => {
    const root = makeTempDir('tel-rot-');
    const baseFile = join(root, 'run.jsonl');
    for (let i = 0; i < 6; i += 1) {
      recordToolTelemetry(
        {
          hop: 'cli',
          run_id: 'rot-run',
          tool: 'cli',
          operation: `op-${i}`,
          input_text: 'a'.repeat(100),
          output_text: 'b'.repeat(200),
          ok: true,
        },
        { root, filePath: baseFile, maxSegmentBytes: 450 },
      );
    }

    const segments = listTelemetrySegments(baseFile);
    assert.ok(segments.length >= 2, `expected monotonic rotation segments, got ${segments.length}`);
    assert.equal(segments[0], baseFile);
    assert.ok(segments.slice(1).every((p) => /\.part-\d{4}\.jsonl$/.test(p)));

    const events = readTelemetryEvents(baseFile);
    assert.equal(events.length, 6);
    assert.deepEqual(
      events.map((e) => e.operation),
      ['op-0', 'op-1', 'op-2', 'op-3', 'op-4', 'op-5'],
    );
  });

  void it('derives acceptance thresholds with zero hardcoded 128k caps and honest small-sample bounds', () => {
    const empty = deriveAcceptanceThresholds([]);
    assert.equal(empty.status, 'insufficient_baseline');
    assert.equal(empty.baseline_runs, 0);
    assert.equal(empty.contract_invariants.max_remaining_reachable_gaps, 0);

    const makeSummary = (tokens: number, duration: number, okCount: number, total: number, retried: number, _phaseMs: number) =>
      summarizeTelemetry(
        Array.from({ length: total }, (_, idx) => ({
          schema: TELEMETRY_SCHEMA_ID,
          schema_v: TELEMETRY_SCHEMA_V,
          seq: idx + 1,
          ts: new Date().toISOString(),
          started_at: new Date().toISOString(),
          call_id: `c-${tokens}-${idx}`,
          hop: 'plugin' as const,
          run_id: 'b',
          session_id: 's',
          host_session_id: 's',
          task_session_id: null,
          agent_id: 'main',
          project_id: 'p',
          phase: 'EXECUTING',
          round: idx + 1,
          tool: 'autoskill_browser',
          operation: 'snapshot',
          action: 'snapshot',
          request_id: null,
          duration_ms: duration / total,
          input_bytes: 20,
          raw_output_bytes: 1000,
          output_bytes: 400,
          est_input_tokens: Math.round((tokens / total) * 0.2),
          est_output_tokens: Math.round((tokens / total) * 0.8),
          est_raw_output_tokens: Math.round(tokens / total),
          token_estimator: TOKEN_ESTIMATOR,
          cum_est_tokens: Math.round(((idx + 1) * tokens) / total),
          peak_context_est_tokens: Math.round(((idx + 1) * tokens) / total),
          host_tokens: null,
          ok: idx < okCount,
          exit_code: idx < okCount ? 0 : 1,
          error_code: idx < okCount ? null : 'stale_ref',
          failure_reason: idx < okCount ? null : 'Unknown ref',
          retry_of: idx < retried ? 'prev' : null,
          retry_of_seq: idx < retried ? 1 : null,
          retry_count: idx < retried ? 1 : 0,
          truncated: false,
        })),
        { coverageRate: 0.9, coverageGapsRemaining: 0, replayPassed: 9, replayTotal: 10 },
      );

    // m = 1: honest observed_max
    const single = deriveAcceptanceThresholds([makeSummary(900, 300, 8, 10, 1, 300)]);
    assert.equal(single.upper_bounds.total_est_tokens.basis, 'observed_max_single_or_pair_baseline');
    assert.equal(single.upper_bounds.total_est_tokens.upper, 900);
    assert.equal(single.lower_bounds.coverage_rate?.basis, 'empirical_min_no_denominator');
    assert.equal(single.lower_bounds.coverage_rate?.bound, 0.9);
    assert.equal(single.lower_bounds.coverage_rate?.total, 0);

    // m = 2: honest observed_max
    const pair = deriveAcceptanceThresholds([
      makeSummary(1000, 500, 9, 10, 1, 500),
      makeSummary(1400, 700, 10, 10, 0, 700),
    ]);
    assert.equal(pair.status, 'derived');
    assert.equal(pair.upper_bounds.total_est_tokens.basis, 'observed_max_single_or_pair_baseline');
    assert.equal(pair.upper_bounds.total_est_tokens.upper, 1400);
    assert.ok(pair.warnings.length > 0);
    assert.ok(pair.lower_bounds.tool_success_rate.bound < pair.lower_bounds.tool_success_rate.observed_rate);
    assert.ok(pair.upper_bounds.retry_rate.bound > pair.upper_bounds.retry_rate.observed_rate);

    // m = 3 with spread: median + t95 * MAD * sqrt(1 + 1/m) prediction interval
    const triple = deriveAcceptanceThresholds([
      makeSummary(1000, 500, 9, 10, 1, 500),
      makeSummary(1200, 600, 9, 10, 0, 600),
      makeSummary(1500, 900, 10, 10, 0, 900),
    ]);
    assert.equal(triple.upper_bounds.total_est_tokens.basis, 'median_plus_t95_mad_pred');
    assert.ok(triple.upper_bounds.total_est_tokens.upper > 1500);
    assert.ok(triple.upper_bounds.total_est_tokens.upper < 128_000);
    assert.equal(triple.contract_invariants.max_remaining_reachable_gaps, 0);
    assert.ok(triple.soft_output_bytes_cap['autoskill_browser:snapshot'] === 400);

    // True coverage denominator produces genuine Wilson 95% lower bound without pseudoN
    const makeWithCovCounts = (cov: number, tot: number, phaseName: string, phaseMs: number) =>
      summarizeTelemetry(
        [{
          schema: TELEMETRY_SCHEMA_ID,
          schema_v: TELEMETRY_SCHEMA_V,
          seq: 1,
          ts: new Date().toISOString(),
          started_at: new Date().toISOString(),
          call_id: `cov-${phaseName}-${cov}`,
          hop: 'plugin' as const,
          run_id: 'b',
          session_id: 's',
          host_session_id: 's',
          task_session_id: null,
          agent_id: 'main',
          project_id: 'p',
          phase: phaseName,
          round: 1,
          tool: 'autoskill_task',
          operation: 'coverage.status',
          action: 'coverage.status',
          request_id: null,
          duration_ms: phaseMs,
          input_bytes: 10,
          raw_output_bytes: 100,
          output_bytes: 100,
          est_input_tokens: 3,
          est_output_tokens: 25,
          est_raw_output_tokens: 25,
          token_estimator: TOKEN_ESTIMATOR,
          cum_est_tokens: 28,
          peak_context_est_tokens: 28,
          host_tokens: null,
          ok: true,
          exit_code: 0,
          error_code: null,
          failure_reason: null,
          retry_of: null,
          retry_of_seq: null,
          retry_count: 0,
          truncated: false,
        }],
        { coverageCovered: cov, coverageTotal: tot },
      );
    const covDerived = deriveAcceptanceThresholds([
      makeWithCovCounts(18, 20, 'VERIFYING', 1200),
      makeWithCovCounts(19, 20, 'DESIGNING', 400),
    ]);
    assert.equal(covDerived.lower_bounds.coverage_rate?.basis, 'wilson_95');
    assert.equal(covDerived.lower_bounds.coverage_rate?.total, 40);
    assert.equal(covDerived.lower_bounds.coverage_rate?.successes, 37);
    // Absent phase is NOT imputed as 0
    assert.equal(covDerived.upper_bounds.phase_durations_ms.VERIFYING?.sample_count, 1);
    assert.equal(covDerived.upper_bounds.phase_durations_ms.VERIFYING?.upper, 1200);

    // m = 3 zero spread: zero_spread_baseline_max
    const flat = deriveAcceptanceThresholds([
      makeSummary(800, 400, 10, 10, 0, 400),
      makeSummary(800, 400, 10, 10, 0, 400),
      makeSummary(800, 400, 10, 10, 0, 400),
    ]);
    assert.equal(flat.upper_bounds.total_est_tokens.basis, 'zero_spread_baseline_max');
    assert.equal(flat.upper_bounds.total_est_tokens.upper, 800);
  });

  void it('reconstructs offline retries and computes compression ratio in summarizeTelemetry', () => {
    const root = makeTempDir('tel-retry-');
    const file = join(root, 'cli.jsonl');
    recordToolTelemetry(
      { hop: 'cli', session_id: 's1', tool: 'cli', operation: 'plan.show', ok: false, exit_code: 1, error_code: 'validation_error', failure_reason: 'bad arg', output_text: 'err' },
      { root, filePath: file, autoRetry: false },
    );
    recordToolTelemetry(
      { hop: 'cli', session_id: 's1', tool: 'cli', operation: 'plan.show', ok: true, exit_code: 0, output_text: 'ok', raw_output_text: 'ok'.repeat(50) },
      { root, filePath: file, autoRetry: false },
    );
    const summary = summarizeTelemetry(readTelemetryEvents(file));
    assert.equal(summary.total_calls, 2);
    assert.equal(summary.failed_calls, 1);
    assert.equal(summary.ok_calls, 1);
    assert.equal(summary.retried_calls, 1);
    assert.equal(summary.first_try_calls, 1);
    assert.equal(summary.first_try_success_calls, 0);
    assert.equal(summary.validation_error_count, 1);
    assert.ok(summary.compression_ratio > 1);

    // Multi-session peak_context_est_tokens must NOT sum across distinct sessions
    const sA = recordToolTelemetry(
      { hop: 'cli', session_id: 'sess-A', tool: 'cli', operation: 'opA', ok: true, est_input_tokens: 100, est_output_tokens: 200 },
      { root, filePath: join(root, 'multi.jsonl'), autoRetry: false },
    )!;
    const sB = recordToolTelemetry(
      { hop: 'cli', session_id: 'sess-B', tool: 'cli', operation: 'opB', ok: true, est_input_tokens: 150, est_output_tokens: 100 },
      { root, filePath: join(root, 'multi.jsonl'), autoRetry: false },
    )!;
    const multiSummary = summarizeTelemetry([sA, sB]);
    assert.equal(multiSummary.peak_context_est_tokens, 300);
  });
});

void describe('plugin/host-tools.mts telemetry correlation, bloat caps & projection fixes', () => {
  void it('correlates execute() and output.render() across structuredClone(args) and structuredClone(val) with single emit', async () => {
    const root = makeTempDir('tel-ht-');
    const file = join(root, 'plugin.jsonl');
    process.env.AUTOSKILL_TELEMETRY_PATH = file;

    const agent = { session: { id: 'sess-ht-1', requestContext: () => ({ contextWindow: 128_000 }) } };
    const host = { get: () => ({ measure: () => ({ totalTokens: 4321 }) }) };
    const defs = toolDefinitions(
      {
        read: async () => ({}),
        browser: async () => ({}),
        task: async () => ({
          version: 1,
          request_state: 'completed',
          operation: 'coverage.status',
          request_id: 'cov-req-1',
          identity: { project_id: 'proj-1' },
          data: {
            phase: 'EXECUTING',
            tree: { root: 'home', children: [{ id: 'f1', label: 'form' }] },
            coverage_checklist: { total: 5, completed: 3, remaining: ['a.html', 'b.html'] },
            total_gaps: 2,
            gaps_by_priority: { P0: 1, P1: 1 },
            gaps_by_category: { boundary: 2 },
            top_gaps: [{ feature_id: 'F1', scenario_id: 'F1-S1', category: 'boundary', reason: 'missing min' }],
          },
        }),
      },
      host,
    );
    const taskTool = defs.find((d) => d.name === 'autoskill_task');
    assert.ok(taskTool);

    const args = { operation: 'coverage.status', request_id: 'cov-req-1', payload: {} };
    const val = await taskTool.execute(args, { agent });
    // Ensure cleanRes has no non-enumerable properties attached
    assert.deepEqual(
      Reflect.ownKeys(val as object).filter((k) => !Object.keys(val as object).includes(String(k))),
      [],
    );

    const rendered = taskTool.output.render(structuredClone(args), structuredClone(val));
    // Re-rendering the same cloned result must NOT double-emit telemetry
    taskTool.output.render(structuredClone(args), structuredClone(val));

    const parsed = JSON.parse(rendered[0]!.text) as { data: Record<string, unknown> };
    assert.ok(parsed.data.tree);
    assert.ok(parsed.data.coverage_checklist);
    assert.equal(parsed.data.total_gaps, 2);
    assert.deepEqual(parsed.data.gaps_by_priority, { P0: 1, P1: 1 });
    assert.deepEqual(parsed.data.gaps_by_category, { boundary: 2 });
    assert.ok(Array.isArray(parsed.data.top_gaps));

    const events = readTelemetryEvents(file);
    assert.equal(events.length, 1);
    const ev = events[0]!;
    assert.equal(ev.tool, 'autoskill_task');
    assert.equal(ev.operation, 'coverage.status');
    assert.equal(ev.host_tokens, 4321);
    assert.ok(ev.output_bytes > 0);
    assert.ok(ev.input_bytes > 0);
  });

  void it('preserves ep_bva_card on inventory.next, truncates depth>=4 & unknown diag shapes, compacts report.build, and exposes SPEC §4.2 deviation fields', async () => {
    const root = makeTempDir('tel-proj-');
    const file = join(root, 'plugin.jsonl');
    process.env.AUTOSKILL_TELEMETRY_PATH = file;

    const defs = toolDefinitions(
      {
        read: async () => ({}),
        browser: async () => ({
          ok: true,
          data: {
            mystery_blob: 'Z'.repeat(800),
            nested_unknown: { a: { b: { c: { d: { giant: 'X'.repeat(800) } } } } },
          },
        }),
        task: async (_a, req) => {
          if (req.operation === 'inventory.next') {
            return {
              version: 1,
              request_state: 'completed',
              operation: 'inventory.next',
              identity: { project_id: 'p1' },
              data: { remaining: 1, ep_bva_card: { control_id: 'c1', bounds: ['min', 'max'] } },
            };
          }
          return {
            version: 1,
            request_state: 'completed',
            operation: 'report.build',
            identity: { project_id: 'p1' },
            data: {
              report_id: 'rep-1',
              html: '<html>' + '<p>big</p>'.repeat(200) + '</html>',
              deep: { l1: { l2: { l3: { l4: { payload: 'Y'.repeat(1200) } } } } },
            },
          };
        },
      },
      null,
    );
    const taskTool = defs.find((d) => d.name === 'autoskill_task')!;
    const browserTool = defs.find((d) => d.name === 'autoskill_browser')!;

    // Verify canonical SPEC §4.2 deviation fields on autoskill_task schema
    const payloadProps = (taskTool.parameters.properties.payload?.properties ?? {}) as Record<string, { enum?: string[] }>;
    for (const key of ['deviation', 'deviation_type', 'req_id', 'req_expected', 'observed_actual', 'evidence_ref']) {
      assert.ok(payloadProps[key], `missing deviation schema key: ${key}`);
    }
    assert.deepEqual(payloadProps.deviation_type?.enum, [
      'requirement_mismatch',
      'constraint_conflict',
      'unimplemented_requirement',
      'undocumented_behavior',
    ]);

    // inventory.next preserves ep_bva_card
    const nextArgs = { operation: 'inventory.next', request_id: 'n1', payload: {} };
    const nextVal = await taskTool.execute(nextArgs, { agent: { session: { id: 's-proj' } } });
    const nextText = taskTool.output.render(nextArgs, nextVal)[0]!.text;
    assert.match(nextText, /ep_bva_card/);

    // report.build is compacted and depth>=4 bypass is closed
    const repArgs = { operation: 'report.build', request_id: 'r1', payload: {} };
    const repVal = await taskTool.execute(repArgs, { agent: { session: { id: 's-proj' } } });
    const repText = taskTool.output.render(repArgs, repVal)[0]!.text;
    const repParsed = JSON.parse(repText) as { data: { compact?: boolean; html?: unknown; deep?: unknown } };
    assert.equal(repParsed.data.compact, true);
    assert.equal(repParsed.data.html, undefined);
    assert.doesNotMatch(repText, /Y{50,}/);

    // unknown diag shape is compacted instead of raw dump
    const diagArgs = { args: ['diag'] };
    const diagVal = await browserTool.execute(diagArgs, { agent: { session: { id: 's-proj' } } });
    const diagText = browserTool.output.render(diagArgs, diagVal)[0]!.text;
    assert.doesNotMatch(diagText, /Z{400,}/);
    assert.doesNotMatch(diagText, /X{400,}/);
  });

  void it('emits host.pre_step_context telemetry and stays fail-open when tokenMeter.measure() throws', async () => {
    const root = makeTempDir('tel-prestep-');
    const file = join(root, 'prestep.jsonl');
    process.env.AUTOSKILL_TELEMETRY_PATH = file;

    type HookFn = (
      input: { agent: unknown; turn: number; signal: AbortSignal },
      next: () => Promise<{ kind: string; messages: unknown[] }>,
    ) => Promise<{ kind: string; messages: unknown[] }>;
    const hook = attachContext(
      {
        on: (_ev, cb) => cb,
        get: () => ({ measure: () => ({ totalTokens: 7777 }) }),
      },
      {
        context: async () => ({
          host_session_id: 'ps-1',
          status: 'active',
          binding: { id: 'b1', project_id: 'proj-ps' },
          summary: { phase: 'EXECUTING', can_stop: true },
        }),
      },
    ) as HookFn;
    await hook(
      {
        agent: { session: { id: 'ps-1', requestContext: () => ({ contextWindow: 128_000 }), surface: { nodes: [] } } },
        turn: 3,
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'accept', messages: [] }),
    );
    const events = readTelemetryEvents(file);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.tool, 'host.pre_step_context');
    assert.equal(events[0]?.host_tokens, 7777);
    assert.equal(events[0]?.round, 3);
    assert.ok((events[0]?.output_bytes ?? 0) > 0);

    // Fail-open when tokenMeter.measure() throws: context message must still be injected
    const brokenHook = attachContext(
      {
        on: (_ev, cb) => cb,
        get: () => ({ measure: () => { throw new Error('meter boom'); } }),
      },
      {
        context: async () => ({
          host_session_id: 'ps-2',
          status: 'active',
          binding: { id: 'b2', project_id: 'proj-ps' },
          summary: { phase: 'EXECUTING', can_stop: true },
        }),
      },
    ) as HookFn;
    const decision = await brokenHook(
      {
        agent: { session: { id: 'ps-2', requestContext: () => ({ contextWindow: 128_000 }), surface: { nodes: [] } } },
        turn: 1,
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'accept', messages: [] }),
    );
    assert.equal(decision.messages.length, 1);
  });

  void it('tracks _total/_truncated on projection arrays, strips drop keys at depth>=4, offloads full coverage/browser, scopes request_id by session, and projects component_table_summary', async () => {
    const root = makeTempDir('tel-shard-a-');
    const file = join(root, 'shard-a.jsonl');
    process.env.AUTOSKILL_TELEMETRY_PATH = file;

    const defs = toolDefinitions(
      {
        read: async (_a, req) => ({
          version: 1,
          request_state: 'completed',
          operation: 'operation',
          resource: 'operation',
          identity: { host_session_id: 'hs-read-1', project_id: 'p1' },
          data: { status: 'done', req: (req.query as Record<string, unknown> | undefined)?.request_id },
        }),
        browser: async () => ({
          ok: true,
          data: { snapshot: 'S'.repeat(40_000) },
        }),
        task: async (agentArg, req) => {
          const sid = ((agentArg as { session?: { id?: string } }).session?.id) ?? 'unknown';
          if (req.operation === 'coverage.status') {
            return {
              version: 1,
              request_state: 'completed',
              operation: 'coverage.status',
              identity: { host_session_id: sid, project_id: 'p1' },
              data: {
                tree: Array.from({ length: 25 }, (_, i) => ({ id: `node-${i}` })),
                coverage_checklist: Array.from({ length: 22 }, (_, i) => `page-${i}.html`),
                component_table_summary: { total: 42, covered: 30 },
                gaps_by_priority: { P0: 5, P1: 3 },
                gaps_by_category: { boundary: 8 },
              },
            };
          }
          if (req.operation === 'report.build') {
            return {
              version: 1,
              request_state: 'completed',
              operation: 'report.build',
              identity: { host_session_id: sid, project_id: 'p1' },
              data: {
                a: { b: { c: { d: { ok: 1, html: '<p>leak</p>', stack: 'boom' } } } },
              },
            };
          }
          return {
            version: 1,
            request_state: 'completed',
            operation: String(req.operation),
            identity: { host_session_id: sid, project_id: 'p1' },
            data: { session: sid, pad: sid === 'hs-1' ? 'A'.repeat(100) : 'B'.repeat(400) },
          };
        },
      },
      null,
    );
    const taskTool = defs.find((d) => d.name === 'autoskill_task')!;
    const readTool = defs.find((d) => d.name === 'autoskill_read')!;
    const browserTool = defs.find((d) => d.name === 'autoskill_browser')!;

    // tree & coverage_checklist emit _total / _truncated + component_table_summary preserved
    const covArgs = { operation: 'coverage.status', request_id: 'cov-trunc', payload: {} };
    const covVal = await taskTool.execute(covArgs, { agent: { session: { id: 'hs-cov' } } });
    const covText = taskTool.output.render(covArgs, covVal)[0]!.text;
    const covParsed = JSON.parse(covText) as { data: Record<string, unknown> };
    assert.equal(covParsed.data.tree_total, 25);
    assert.equal(covParsed.data.tree_truncated, true);
    assert.equal(covParsed.data.coverage_checklist_total, 22);
    assert.equal(covParsed.data.coverage_checklist_truncated, true);
    assert.deepEqual(covParsed.data.component_table_summary, { total: 42, covered: 30 });

    // Small object at depth>=4 still strips html/stack
    const repArgs = { operation: 'report.build', request_id: 'rep-drop', payload: {} };
    const repVal = await taskTool.execute(repArgs, { agent: { session: { id: 'hs-rep' } } });
    const repText = taskTool.output.render(repArgs, repVal)[0]!.text;
    assert.doesNotMatch(repText, /<p>leak<\/p>|"stack"/);

    // Concurrent sessions reusing request_id="s1" with structuredClone do not collide
    const a1 = { operation: 'case.submit', request_id: 's1', payload: {} };
    const a2 = { operation: 'case.submit', request_id: 's1', payload: {} };
    const v1 = await taskTool.execute(a1, { agent: { session: { id: 'hs-1' } } });
    const v2 = await taskTool.execute(a2, { agent: { session: { id: 'hs-2' } } });
    const t2 = taskTool.output.render(structuredClone(a2), structuredClone(v2))[0]!.text;
    const t1 = taskTool.output.render(structuredClone(a1), structuredClone(v1))[0]!.text;

    // autoskill_read correlates via query.request_id under structuredClone
    const rArgs = { resource: 'operation', query: { request_id: 'rq-read-9' } };
    const rVal = await readTool.execute(rArgs, { agent: { session: { id: 'hs-read-1' } } });
    const rText = readTool.output.render(structuredClone(rArgs), structuredClone(rVal))[0]!.text;

    // wantFull coverage (>32K) offloads artifact_ref (and browser render direct check covers isBrowser branch)
    const covFullArgs = { operation: 'coverage.status', request_id: 'cov-full', payload: { full: true } };
    const covFullVal = {
      version: 1,
      request_state: 'completed',
      operation: 'coverage.status',
      identity: { host_session_id: 'hs-cov-full', project_id: 'p1' },
      data: { tree: [{ id: 'big', note: 'C'.repeat(40_000) }] },
    };
    const covFullText = taskTool.output.render(covFullArgs, covFullVal)[0]!.text;
    assert.match(covFullText, /artifact_ref/);
    const bVal = await browserTool.execute({ args: ['snapshot'] }, { agent: { session: { id: 'hs-br' } } });
    const bText = browserTool.output.render({ args: ['snapshot'], query: { full: true } }, bVal)[0]!.text;
    assert.match(bText, /artifact_ref/);

    const evs = readTelemetryEvents(file);
    const e1 = evs.find((e) => e.host_session_id === 'hs-1');
    const e2 = evs.find((e) => e.host_session_id === 'hs-2');
    const er = evs.find((e) => e.host_session_id === 'hs-read-1');
    const eb = evs.find((e) => e.host_session_id === 'hs-br');
    assert.equal(e1?.output_bytes, Buffer.byteLength(t1, 'utf8'));
    assert.equal(e2?.output_bytes, Buffer.byteLength(t2, 'utf8'));
    assert.equal(er?.output_bytes, Buffer.byteLength(rText, 'utf8'));
    assert.ok(eb?.artifact_ref);
  });
});

void describe('plugin/runtime-log.mts emitFallback lock safety & context-service default length', () => {
  void it('writes valid JSONL lines without corruption under repeated fallback calls', () => {
    const root = makeTempDir('rt-fallback-');
    mkdirSync(join(root, '.local'), { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      emitRuntimeLog(root, 'info', 'test.event', { session_id: 's1', status: i, meta: { token: 'secret-val' } });
    }
    const logFile = join(root, '.local', 'logs', 'runtime.jsonl');
    assert.ok(existsSync(logFile));
    const lines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 20);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { meta?: { token?: string } };
      assert.equal(parsed.meta?.token, '[REDACTED]');
    }
  });

  void it('evicts stale fallback locks safely and serializes concurrent child writers', async () => {
    const root = makeTempDir('rt-lock-');
    const lockFile = join(root, '.write.lock');
    // Seed a stale fallback lock older than 10s
    writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'stale-tok', ts: Date.now() - 20_000 }), 'utf8');
    let entered = false;
    withFallbackLock(lockFile, () => {
      entered = true;
      // Ensure our active lock file exists with our owner token
      const active = JSON.parse(readFileSync(lockFile, 'utf8')) as { token: string };
      assert.notEqual(active.token, 'stale-tok');
    });
    assert.equal(entered, true);
    assert.equal(existsSync(lockFile), false);

    // Concurrent multi-process telemetry writes share .telemetry.lock without line corruption
    const telFile = join(root, 'concurrent.jsonl');
    const modUrl = pathToFileURL(join(process.cwd(), 'plugin/telemetry.mts')).href;
    const workerCode = `
      import { recordPluginTelemetry } from ${JSON.stringify(modUrl)};
      for (let i = 0; i < 12; i += 1) {
        recordPluginTelemetry({ tool: 'worker', operation: 'op-' + i, ok: true, output_text: 'x'.repeat(200) }, { root: ${JSON.stringify(root)}, filePath: ${JSON.stringify(telFile)} });
      }
    `;
    const runWorker = () => new Promise<number | null>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], { stdio: 'ignore' });
      child.once('error', rejectExit);
      child.once('exit', (code) => resolveExit(code));
    });
    const [c1, c2] = await Promise.all([runWorker(), runWorker()]);
    assert.equal(c1, 0);
    assert.equal(c2, 0);
    const lines = readFileSync(telFile, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 24);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { schema_v: number };
      assert.equal(parsed.schema_v, 1);
    }
  });

  void it('recordPluginTelemetry fails open on unwritable path without throwing', () => {
    const res = recordPluginTelemetry(
      { tool: 'test', ok: true, output_text: 'ok' },
      { filePath: join(makeTempDir('tel-ro-'), 'nonexistent\0bad', 'events.jsonl') },
    );
    assert.equal(res, null);
  });

  void it('readKnowledge defaults length to 4000 matching the tool schema', () => {
    // Verify exported signature default via a temp project knowledge file would need project init;
    // check function source directly or invoke on missing file throws normal error after accepting defaults.
    assert.equal(typeof readKnowledge, 'function');
    assert.match(readKnowledge.toString(), /length\s*=\s*4000/);
  });
});
