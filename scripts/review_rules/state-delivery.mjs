// Check prose, current/history verdicts, and stable Excel delivery in an isolated process.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function run(root) {
  const resolvedRoot = resolve(root);
  const directory = mkdtempSync(join(tmpdir(), 'autoskill-state-delivery-'));
  try {
    mkdirSync(join(directory, 'sheet'), { recursive: true });
    const env = {
      ...process.env,
      AUTOSKILL_WORKSPACE: directory,
      AUTOSKILL_CASE_SKILL: join(directory, 'sheet'),
      AUTOSKILL_SESSION: 'state-delivery-rule',
      AUTOSKILL_BRIDGE: 'off',
      AUTOSKILL_HEADED: '0',
      TMPDIR: directory,
      TEMP: directory,
      TMP: directory,
    };
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        join(resolvedRoot, 'tests/task-state-reports.test.mjs'),
        join(resolvedRoot, 'tests/plans-delivery.test.mjs'),
      ],
      { cwd: resolvedRoot, env, encoding: 'utf8', timeout: 45_000, windowsHide: true },
    );
    if (result.error?.code === 'ETIMEDOUT') {
      return [{
        rule: 'state_delivery',
        severity: 'error',
        path: 'tests/task-state-reports.test.mjs',
        line: 1,
        message: '状态与交付契约检查超过 45 秒；隔离测试未完成。',
      }];
    }
    if (result.status === 0) return [];
    const combined = `${result.stdout || ''}${result.stderr || ''}`.slice(-6000);
    return [{
      rule: 'state_delivery',
      severity: 'error',
      path: 'tests/task-state-reports.test.mjs',
      line: 1,
      message: '状态与交付契约失败：\n' + combined,
    }];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
