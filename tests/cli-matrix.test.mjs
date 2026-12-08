import assert from 'node:assert/strict';
import test from 'node:test';
import { runCliMatrix } from '../scripts/verify-cli-matrix.mjs';
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mjs';

test('CLI full command matrix passes across all 69 leaf commands and flag placements', () => {
  const report = runCliMatrix();
  assert.equal(report.ok, true, JSON.stringify(report.rows.filter((r) => !r.ok), null, 2));
  assert.ok(report.totalCommands >= 60, `expected >= 60 leaf commands, got ${report.totalCommands}`);
  assert.equal(report.failedCommands, 0);
  assert.equal(report.failedSpecial, 0);
});

test('plan write accepts --runtime-context and --host-session after subcommand', () => {
  const parsed = cliArguments.parseCommand([
    'plan', 'write', 'demo-proj',
    '--file', 'plan.json',
    '--runtime-context', 'ctx-xyz',
    '--session', 'sess-1',
    '--host-session', 'host-1',
  ]);
  assert.equal(parsed.command, 'plan');
  assert.equal(parsed.action, 'write');
  assert.equal(parsed.project, 'demo-proj');
  assert.equal(parsed.file, 'plan.json');
  assert.equal(parsed.runtime_context, 'ctx-xyz');
  assert.equal(parsed.session, 'sess-1');
  assert.equal(parsed.host_session, 'host-1');
});
