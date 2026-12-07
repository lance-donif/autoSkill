import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWorkflow } from '../skills/autoskill/app/autoskill/dynamic-workflow.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('dynamic-workflow orchestrates phases, persistent multi-turn reviewer, parallel fixers, pipeline, and JSON Schema validation', async () => {
  const bugSchema = {
    type: 'array',
    items: {
      type: 'object',
      required: ['id', 'file'],
      properties: { id: { type: 'string' }, file: { type: 'string' } },
    },
  };
  const fixSchema = {
    type: 'object',
    required: ['id', 'fixed'],
    properties: { id: { type: 'string' }, fixed: { type: 'boolean' } },
  };
  const confirmSchema = {
    type: 'object',
    required: ['approved', 'verified_ids'],
    properties: {
      approved: { type: 'boolean' },
      verified_ids: { type: 'array', items: { type: 'string' } },
    },
  };

  const report = await runWorkflow(
    'review-fix-verify',
    async ({ phase, log, agent, parallel, pipeline, trajectory }) => {
      await phase('Discover');
      const prior = await trajectory({ last: 1 });
      log('prior_steps', prior.length);

      const reviewer = agent({
        role: 'Persistent Reviewer',
        runner: ({ history }) => {
          if (history.length === 1) {
            return [
              { id: 'BUG-1', file: 'a.mjs' },
              { id: 'BUG-2', file: 'b.mjs' },
            ];
          }
          return { approved: true, verified_ids: ['BUG-1', 'BUG-2'] };
        },
      });

      const bugs = await reviewer('List all bugs', bugSchema);
      log(`found=${bugs.length}`);

      await phase('Fix in Parallel');
      const fixes = await parallel(bugs, (bug) =>
        agent(`Fix ${bug.id}`, fixSchema, {
          role: `Fixer:${bug.id}`,
          runner: async () => {
            await new Promise((r) => setTimeout(r, bug.id === 'BUG-1' ? 15 : 2));
            return { id: bug.id, fixed: true };
          },
        }),
      );
      assert.deepEqual(fixes.map((f) => f.id), ['BUG-1', 'BUG-2']);

      const ordered = await pipeline(fixes, (f, idx) => Promise.resolve(`${idx}:${f.id}`));
      assert.deepEqual(ordered, ['0:BUG-1', '1:BUG-2']);

      await phase('Re-verify');
      const verdict = await reviewer('Confirm every bug is fixed', confirmSchema);
      assert.equal(reviewer.history().length, 4);
      return verdict;
    },
    { trajectory: [{ tool: 'git_diff' }, { tool: 'check_fast' }] },
  );

  assert.equal(report.ok, true);
  assert.deepEqual(report.phases.map((p) => p.name), ['Discover', 'Fix in Parallel', 'Re-verify']);
  assert.deepEqual(report.output, { approved: true, verified_ids: ['BUG-1', 'BUG-2'] });
});

test('dynamic-workflow enforces Ajv schema rejection, parallel fail-fast cancellation, and isolated branch worktrees', async () => {
  await assert.rejects(
    () =>
      runWorkflow('schema-reject', ({ agent }) =>
        agent('Bad output', { type: 'object', required: ['verdict'] }, { runner: () => ({ wrong: 1 }) }),
      ),
    /Schema validation failed/,
  );

  let siblingAborted = false;
  await assert.rejects(
    () =>
      runWorkflow('fail-fast', ({ parallel }) =>
        parallel(['fast-fail', 'slow-sibling'], async (item, _idx, signal) => {
          if (item === 'fast-fail') throw new Error('boom');
          await new Promise((resolveDone) => {
            signal.addEventListener('abort', () => {
              siblingAborted = true;
              resolveDone();
            });
          });
          return 'done';
        }),
      ),
    /boom/,
  );
  assert.equal(siblingAborted, true);

  let isolatedDir = '';
  const branchRes = await runWorkflow(
    'isolated-worktree',
    ({ agent }) =>
      agent('Edit in isolated git worktree', { type: 'string' }, {
        role: 'BranchEditor',
        workspace: 'branch',
        runner: ({ cwd }) => {
          isolatedDir = cwd;
          assert.notEqual(cwd, ROOT);
          writeFileSync(join(cwd, 'scratch-isolated.txt'), 'isolated\n', 'utf8');
          assert.equal(existsSync(join(ROOT, 'scratch-isolated.txt')), false);
          return 'clean';
        },
      }),
    { workspaces: [ROOT] },
  );
  assert.equal(branchRes.output, 'clean');
  assert.equal(existsSync(isolatedDir), false);
});
