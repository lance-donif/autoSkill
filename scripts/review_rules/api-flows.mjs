// Check real HTTP lifecycle semantics with isolated local data in a self-contained probe.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function buildProbe(root) {
  const appUrl = pathToFileURL(join(root, 'skills/autoskill/app/autoskill/server/app.mjs')).href;
  return `
import { createServer } from 'node:http';
import { createApp } from ${JSON.stringify(appUrl)};

const app = createApp();
const server = createServer((req, res) => app.handle(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = 'http://127.0.0.1:' + port;
const findings = [];

try {
  const statusRes = await fetch(base + '/api/status');
  const statusJson = await statusRes.json();
  if (statusRes.status !== 200 || statusJson.name !== 'autoSkill') {
    findings.push('GET /api/status 未返回有效服务元信息');
  }

  const revRes = await fetch(base + '/api/state-revision');
  const etag = revRes.headers.get('etag');
  if (revRes.status !== 200 || !etag) {
    findings.push('GET /api/state-revision 未返回 ETag');
  } else {
    const cached = await fetch(base + '/api/state-revision', { headers: { 'If-None-Match': etag } });
    if (cached.status !== 304) {
      findings.push('GET /api/state-revision 未对匹配 ETag 返回 HTTP 304');
    }
  }

  const createRes = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Mock Orders', url: 'https://orders.example.invalid', category: '订单' }),
  });
  const created = await createRes.json();
  if (createRes.status !== 200 || !created.id) {
    findings.push('POST /api/projects 未能成功创建隔离项目');
  } else {
    const byIdRes = await fetch(base + '/api/projects/' + encodeURIComponent(created.id));
    if (byIdRes.status !== 200) {
      findings.push('GET /api/projects/{project_id} 按 ID 查询失败');
    }
    const kbPost = await fetch(base + '/api/project-materials/' + encodeURIComponent(created.id) + '/knowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'probe.md', content: '# Probe\\n' }),
    });
    const kbCreated = await kbPost.json();
    if (kbPost.status !== 200 || !/^[a-f0-9]{64}$/.test(String(kbCreated?.id ?? ''))) {
      findings.push('POST /api/project-materials/{project_id}/knowledge 未返回 64 位十六进制文件 ID');
    } else {
      const kbGet = await fetch(
        base + '/api/project-materials/' + encodeURIComponent(created.id) + '/knowledge/' + kbCreated.id + '?all=1',
      );
      if (kbGet.status !== 200) {
        findings.push('GET /api/project-materials/{project_id}/knowledge/{file_id} 按 ID 查询失败');
      }
    }
  }

  const missingRes = await fetch(base + '/api/does-not-exist');
  if (missingRes.status !== 404) {
    findings.push('未知 API 路径未返回 404');
  }
} finally {
  server.close();
}

process.stdout.write(JSON.stringify(findings) + '\\n');
`;
}

export function run(root) {
  const resolvedRoot = resolve(root);
  const temporary = mkdtempSync(join(tmpdir(), 'autoskill-api-rule-'));
  try {
    const workspaceDir = join(temporary, 'workspace');
    const caseSkillDir = join(temporary, 'case-sheet');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(caseSkillDir, { recursive: true });
    const env = {
      ...process.env,
      TMPDIR: temporary,
      TEMP: temporary,
      TMP: temporary,
      AUTOSKILL_WORKSPACE: workspaceDir,
      AUTOSKILL_CASE_SKILL: caseSkillDir,
      AUTOSKILL_BRIDGE: 'off',
      AUTOSKILL_HEADED: '0',
    };
    const completed = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', buildProbe(resolvedRoot)],
      { cwd: temporary, env, encoding: 'utf8', timeout: 45_000, windowsHide: true },
    );
    if (completed.error?.code === 'ETIMEDOUT') {
      return [{
        rule: 'api_flows',
        severity: 'error',
        path: 'scripts/review_rules/api-flows.mjs',
        line: 1,
        message: '隔离 HTTP 契约验证超时，未取得完整执行证据',
      }];
    }
    if (completed.status !== 0) {
      return [{
        rule: 'api_flows',
        severity: 'error',
        path: 'scripts/review_rules/api-flows.mjs',
        line: 1,
        message: '接口审查探针执行失败：' + String(completed.stderr || completed.error?.message || '').slice(-1000),
      }];
    }
    const items = JSON.parse(completed.stdout || '[]');
    return items.map((message) => ({
      rule: 'api_flows',
      severity: 'error',
      path: 'skills/autoskill/app/autoskill/server/app.mjs',
      line: 1,
      message,
    }));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
