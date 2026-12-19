// Check concrete credential-template and API verdict contracts in an isolated Node process.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withTempDir } from '../lib/fs-utils.mts';

function buildProbe(root: string): string {
  const storeUrl = pathToFileURL(join(root, 'skills/autoskill/app/autoskill/core/store.mts')).href;
  const runnerUrl = pathToFileURL(join(root, 'skills/autoskill/app/autoskill/runner.mts')).href;
  return `
import * as store from ${JSON.stringify(storeUrl)};
import * as runner from ${JSON.stringify(runnerUrl)};

const findings = [];
for (const value of ['token={{token}}', 'token={{token}}; csrf=\${ENV:CSRF}']) {
  if (store.credentialErrors({ headers: { Cookie: value } }).length) {
    findings.push([
      'api_cookie_references',
      'core/store.mts',
      'credentialErrors',
      '合法 Cookie 名称加完整变量/环境引用被误报为明文凭据：' + value,
    ]);
  }
}
if (!store.credentialErrors({ headers: { Cookie: 'token={{token}}; other=literal-fixture-value' } }).length) {
  findings.push([
    'api_cookie_literals',
    'core/store.mts',
    'credentialErrors',
    'Cookie 的一个合法引用不能掩盖另一项明文凭据',
  ]);
}
for (const status of [200, 201, 202]) {
  const item = { kind: 'api', assertions: { status }, extensions: {} };
  const outcome = { status: 'Pass', assertions: [{ passed: true, expected: status, actual: status }] };
  if (runner.verification(item, outcome).business_status !== 'Unverified') {
    findings.push([
      'api_status_is_not_business_verification',
      'runner.mts',
      'verification',
      \`HTTP \${status} 状态单独通过时被标记为业务已验证\`,
    ]);
  }
}
const action = {
  id: 'DELETE',
  kind: 'api',
  lifecycle: 'active',
  assertions: { status: 201 },
  extensions: { postconditions: ['EMPTY'] },
};
const check = {
  id: 'EMPTY',
  kind: 'api',
  lifecycle: 'active',
  assertions: { status: 200, json_equals: { '/item': null } },
  extensions: { depends_on: ['DELETE'] },
};
try {
  const plan = runner.buildPlan(['DELETE'], { DELETE: action, EMPTY: check });
  const ok = Array.isArray(plan)
    && plan.length === 2
    && plan[0][0] === 'DELETE' && plan[0][1] === false
    && plan[1][0] === 'EMPTY' && plan[1][1] === false;
  if (!ok) {
    findings.push([
      'api_explicit_postcondition',
      'runner.mts',
      'buildPlan',
      '单选动作没有按顺序执行后置，或后置被误标为前置',
    ]);
  }
} catch (error) {
  findings.push([
    'api_explicit_postcondition',
    'runner.mts',
    'buildPlan',
    '合法删除后查空关系不能执行：' + (error?.message ?? String(error)),
  ]);
}
const invalidVariants = [
  [{ status: 200 }, { depends_on: ['DELETE'] }],
  [{ status: 200, json_equals: { '/item': null } }, {}],
  [{ status: 200, json_equals: { '/item': null } }, { depends_on: ['DELETE'], oracle: { source: 'observation' } }],
];
for (const [assertions, extensions] of invalidVariants) {
  const altered = { ...check, assertions, extensions };
  let threw = false;
  try {
    runner.buildPlan(['DELETE'], { DELETE: action, EMPTY: altered });
  } catch {
    threw = true;
  }
  if (!threw) {
    findings.push([
      'api_postcondition_requires_independent_dependency',
      'runner.mts',
      'validatePostconditions',
      '后置允许缺少独立检查、依赖关系或仅有录制观察',
    ]);
  }
}
process.stdout.write(JSON.stringify(findings) + '\\n');
`;
}

interface ReviewFinding {
  rule: string;
  severity: 'error';
  path: string;
  line: number;
  message: string;
}

function findLine(filePath: string, fnName: string): number {
  try {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    const pattern = new RegExp(`\\bfunction\\s+${fnName}\\b|\\bconst\\s+${fnName}\\s*=`);
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i] ?? '')) return i + 1;
    }
  } catch {
    // Fall back to line 1 if source file cannot be read.
  }
  return 1;
}

export function run(root: string): ReviewFinding[] {
  const resolvedRoot = resolve(root);
  return withTempDir('autoskill-api-contracts-', (folder: string) => {
    const env = {
      ...process.env,
      AUTOSKILL_WORKSPACE: folder,
      AUTOSKILL_BRIDGE: 'off',
      TMPDIR: folder,
    };
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', buildProbe(resolvedRoot)],
      { cwd: resolvedRoot, env, encoding: 'utf8', timeout: 30_000, windowsHide: true },
    );
    if (result.status !== 0) {
      const detail = (result.stderr || result.error?.message || '').trim().slice(-500);
      return [{
        rule: 'api_contract_probe',
        severity: 'error' as const,
        path: 'scripts/review_rules/api-contracts.mts',
        line: 1,
        message: 'API 契约探针未完成：' + detail,
      }];
    }
    const items = JSON.parse(result.stdout || '[]') as Array<[string, string, string, string]>;
    return items.map(([rule, rel, fnName, message]) => {
      const relPath = `skills/autoskill/app/autoskill/${rel}`;
      return {
        rule,
        severity: 'error' as const,
        path: relPath,
        line: findLine(join(resolvedRoot, relPath), fnName),
        message,
      };
    });
  });
}
