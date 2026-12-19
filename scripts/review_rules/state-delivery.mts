// Check state, project store, and stable Excel delivery contracts in an isolated process.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withTempDir } from '../lib/fs-utils.mts';

const TARGET_TEST = 'tests/unit/store-projects.test.mts';

interface ReviewFinding {
  rule: string;
  severity: 'error' | 'warning';
  path: string;
  line: number;
  message: string;
}

export function run(root: string): ReviewFinding[] {
  const resolvedRoot = resolve(root);
  return withTempDir('autoskill-state-delivery-', (directory: string) => {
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
      ['--test', join(resolvedRoot, TARGET_TEST)],
      { cwd: resolvedRoot, env, encoding: 'utf8', timeout: 45_000, windowsHide: true },
    );
    const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ETIMEDOUT') {
      return [{
        rule: 'state_delivery',
        severity: 'error' as const,
        path: TARGET_TEST,
        line: 1,
        message: '状态与交付契约检查超过 45 秒；隔离测试未完成。',
      }];
    }
    if (result.status === 0) return [];
    const combined = `${result.stdout || ''}${result.stderr || ''}`.slice(-6000);
    return [{
      rule: 'state_delivery',
      severity: 'error' as const,
      path: TARGET_TEST,
      line: 1,
      message: '状态与交付契约失败：\n' + combined,
    }];
  });
}
