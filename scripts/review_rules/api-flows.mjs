// Check real HTTP lifecycle semantics with isolated local data and fixed oracles.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const TEST_FILE = 'tests/review-api-flows.mjs';

function findLine(root, name) {
  try {
    const text = readFileSync(join(root, TEST_FILE), 'utf8');
    const lines = text.split('\n');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`['"\`]${escaped}['"\`]|\\bfunction\\s+${escaped}\\b`);
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i])) return i + 1;
    }
  } catch {
    // Fall back to line 1.
  }
  return 1;
}

export function run(root) {
  const resolvedRoot = resolve(root);
  const temporary = mkdtempSync(join(tmpdir(), 'autoskill-api-rule-'));
  try {
    const report = join(temporary, 'result.json');
    const workspaceDir = join(temporary, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    const env = {
      ...process.env,
      TMPDIR: temporary,
      TEMP: temporary,
      TMP: temporary,
      AUTOSKILL_WORKSPACE: workspaceDir,
    };
    const completed = spawnSync(
      process.execPath,
      [join(resolvedRoot, TEST_FILE), '--json-output', report],
      { cwd: temporary, env, encoding: 'utf8', timeout: 90_000, windowsHide: true },
    );
    if (completed.error?.code === 'ETIMEDOUT') {
      return [{
        rule: 'api_flows',
        severity: 'error',
        path: TEST_FILE,
        line: 1,
        message: '隔离HTTP契约验证超时，未取得完整执行证据；不能视作通过',
      }];
    }
    if (!existsSync(report)) {
      return [{
        rule: 'api_flows',
        severity: 'error',
        path: TEST_FILE,
        line: 1,
        message: '接口审查验证器未生成结果：' + String(completed.stderr || '').slice(-1500),
      }];
    }
    const outcome = JSON.parse(readFileSync(report, 'utf8'));
    const destination = process.env.AUTOSKILL_REVIEW_API_RESULT;
    if (destination) {
      writeFileSync(destination, JSON.stringify(outcome, null, 2) + '\n', 'utf8');
    }
    const findings = [];
    for (const failure of [...(outcome.failures || []), ...(outcome.errors || [])]) {
      const name = String(failure.test || '').split('.').pop();
      const tail = String(failure.traceback || '').trim().split(/\r?\n/).slice(-8).join('\n');
      findings.push({
        rule: 'api_flows',
        severity: 'error',
        path: TEST_FILE,
        line: findLine(resolvedRoot, name),
        message: `${name}：${tail}`,
      });
    }
    for (const skipped of outcome.skipped || []) {
      const name = String(skipped.test || '').split('.').pop();
      findings.push({
        rule: 'api_flows',
        severity: 'error',
        path: TEST_FILE,
        line: findLine(resolvedRoot, name),
        message: '本地接口契约未执行：' + skipped.reason,
      });
    }
    if (!findings.length && (completed.status !== 0 || !outcome.ok || !outcome.tests_run)) {
      findings.push({
        rule: 'api_flows',
        severity: 'error',
        path: TEST_FILE,
        line: 1,
        message: '验证器没有完成全部接口契约，不能仅凭空finding判定通过',
      });
    }
    return findings;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
