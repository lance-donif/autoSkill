import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readRoute } from '../../plugin/host-operations.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import * as knowledge from '../../skills/autoskill/app/autoskill/knowledge.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as appMod from '../../skills/autoskill/app/autoskill/server/app.mts';

interface TocLeaf {
  section_id: string;
  leaf_title: string;
}

interface TocDocument {
  path: string;
  leaves: TocLeaf[];
}

interface TocResponse {
  id?: string;
  documents: TocDocument[];
}

interface SectionResponse {
  id?: string;
  section_id?: string;
  is_leaf?: boolean;
  content: string;
}

interface SearchResponse {
  matches: Array<{ path?: string }>;
}

interface ListResponse {
  knowledge: unknown[];
}

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI_ENTRY = join(REPO_ROOT, 'skills/autoskill/app/autoskill/cli.mts');

void describe('STAIR knowledge readSection & toc end-to-end wiring (plugin, HTTP, CLI)', () => {
  let workDir = '';
  let prevWorkspace: string | undefined;
  let server: Server | undefined;
  let baseUrl = '';
  const projectId = 'stair-wiring-proj';

  before(async () => {
    prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    workDir = mkdtempSync(join(tmpdir(), 'autoskill-kb-wiring-'));
    process.env.AUTOSKILL_WORKSPACE = workDir;
    projects.create('Knowledge Wiring Project', 'http://127.0.0.1:4200', 'web', projectId);

    const kbDir = join(projects.projectPath(projectId), 'knowledge');
    mkdirSync(kbDir, { recursive: true });

    await knowledge.write(
      projectId,
      'architecture.md',
      [
        '# 支付与履约规范',
        '',
        '## 1 退款通道',
        '### 1.1 异步回调超时',
        '退款通道超过 15 分钟未收到回调时，由 RefundPoller 每 5 分钟补查并触发 REFUND_DONE。',
        '',
        '## 2 物流轨迹',
        '### 2.1 异常重试策略',
        '物流推送失败按指数退避重试最多 5 次，失败进入死信队列 DLQ_SHIPPING_EVENT。',
      ].join('\n'),
    );

    await knowledge.write(
      projectId,
      'quirks.md',
      [
        '# 系统坑点',
        '',
        '## 1 缓存失效',
        '商品价格更新后需同步刷新 Redis 键 price:sku:{id}，否则前台展示旧价。',
      ].join('\n'),
    );

    const app = appMod.createApp(0);
    const fixture = await startHttpServer((req, res) => {
      paths.withWorkspace(workDir, () => app.handle(req, res));
    });
    server = fixture.server;
    baseUrl = fixture.url;
  });

  after(async () => {
    await closeHttpServer(server);
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  void it('forwards section_id, heading, and toc in host-operations readRoute and exposes them in host-tools schema', () => {
    const binding = { project_id: projectId };
    const tocUrl = readRoute('knowledge', { toc: true, file: 'architecture.md' }, binding);
    assert.equal(tocUrl, `/api/projects/${projectId}/knowledge?file=architecture.md&toc=1`);

    const secUrl = readRoute('knowledge', { file: 'architecture.md', section_id: 'sec_1_abc' }, binding);
    assert.equal(secUrl, `/api/projects/${projectId}/knowledge?file=architecture.md&section_id=sec_1_abc`);

    const headUrl = readRoute('knowledge', { file: 'architecture.md', heading: '1.1 异步回调超时' }, binding);
    assert.match(headUrl, new RegExp(`^/api/projects/${projectId}/knowledge\\?file=architecture\\.md&heading=`));

    const tools = toolDefinitions({ read: async () => ({}), task: async () => ({}), browser: async () => ({}) }, {});
    const readTool = tools.find((t) => t.name === 'autoskill_read');
    assert.ok(readTool);
    const queryProp = readTool.parameters.properties.query;
    assert.ok(queryProp && 'properties' in queryProp && queryProp.properties);
    const props = queryProp.properties as Record<string, { type?: string }>;
    assert.equal(props.section_id?.type, 'string');
    assert.equal(props.heading?.type, 'string');
    assert.equal(props.toc?.type, 'boolean');
  });

  void it('serves toc, section_id, heading, 404 on missing section, and preserves backward-compatible routes over HTTP', async () => {
    // 1. Project-wide ToC
    const tocAllRes = await fetch(`${baseUrl}/api/projects/${projectId}/knowledge?toc=1`);
    assert.equal(tocAllRes.status, 200);
    const tocAll = (await tocAllRes.json()) as TocResponse;
    assert.ok(Array.isArray(tocAll.documents));
    assert.ok(tocAll.documents.some((d) => d.path === 'architecture.md'));
    assert.ok(tocAll.documents.some((d) => d.path === 'quirks.md'));

    // 2. Single-file ToC
    const tocOneRes = await fetch(`${baseUrl}/api/projects/${projectId}/knowledge?toc=true&file=architecture.md`);
    assert.equal(tocOneRes.status, 200);
    const tocOne = (await tocOneRes.json()) as TocResponse;
    assert.equal(tocOne.documents.length, 1);
    const refundLeaf = tocOne.documents[0]?.leaves.find((l) => l.leaf_title.includes('异步回调超时'));
    assert.ok(refundLeaf?.section_id);

    // 3. Read by section_id
    const byIdRes = await fetch(
      `${baseUrl}/api/projects/${projectId}/knowledge?file=architecture.md&section_id=${encodeURIComponent(refundLeaf.section_id)}`,
    );
    assert.equal(byIdRes.status, 200);
    const byId = (await byIdRes.json()) as SectionResponse;
    assert.equal(byId.section_id, refundLeaf.section_id);
    assert.equal(byId.is_leaf, true);
    assert.match(byId.content, /RefundPoller/);

    // 4. Read by heading
    const byHeadRes = await fetch(
      `${baseUrl}/api/projects/${projectId}/knowledge?file=architecture.md&heading=${encodeURIComponent('2.1 异常重试策略')}`,
    );
    assert.equal(byHeadRes.status, 200);
    const byHead = (await byHeadRes.json()) as SectionResponse;
    assert.match(byHead.content, /DLQ_SHIPPING_EVENT/);

    // 5. Missing section -> 404
    const missRes = await fetch(
      `${baseUrl}/api/projects/${projectId}/knowledge?file=architecture.md&section_id=sec_missing_999`,
    );
    assert.equal(missRes.status, 404);

    // 6. ID-addressed project-materials endpoint also supports toc & section_id
    const fileId = knowledge.fileId(projectId, 'architecture.md');
    const matTocRes = await fetch(`${baseUrl}/api/project-materials/${projectId}/knowledge/${fileId}?toc=1`);
    assert.equal(matTocRes.status, 200);
    const matToc = (await matTocRes.json()) as TocResponse;
    assert.equal(matToc.id, fileId);
    assert.equal(matToc.documents.length, 1);

    const matSecRes = await fetch(
      `${baseUrl}/api/project-materials/${projectId}/knowledge/${fileId}?section_id=${encodeURIComponent(refundLeaf.section_id)}`,
    );
    assert.equal(matSecRes.status, 200);
    const matSec = (await matSecRes.json()) as SectionResponse;
    assert.equal(matSec.id, fileId);
    assert.match(matSec.content, /REFUND_DONE/);

    // 7. Backward compatibility: ?q= search, ?file= full read, and list-files
    const searchRes = await fetch(`${baseUrl}/api/projects/${projectId}/knowledge?q=DLQ_SHIPPING_EVENT`);
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as SearchResponse;
    assert.equal(searchBody.matches[0]?.path, 'architecture.md');

    const fullRes = await fetch(`${baseUrl}/api/projects/${projectId}/knowledge?file=quirks.md&offset=0&length=400`);
    assert.equal(fullRes.status, 200);
    const fullBody = (await fullRes.json()) as SectionResponse;
    assert.match(fullBody.content, /Redis/);

    const listRes = await fetch(`${baseUrl}/api/projects/${projectId}/knowledge`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as ListResponse;
    assert.ok(Array.isArray(listBody.knowledge));
  });

  void it('supports CLI knowledge toc [file] and knowledge read --section / --heading', async () => {
    async function runCli<T = Record<string, unknown>>(args: string[]): Promise<T> {
      const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
        env: { ...process.env, AUTOSKILL_WORKSPACE: workDir },
        encoding: 'utf8',
      });
      return JSON.parse(stdout) as T;
    }

    const firstDoc = knowledge.toc(projectId, 'architecture.md').documents[0];
    assert.ok(firstDoc);
    const expectedLeaf = firstDoc.leaves.find((l) => l.leaf_title.includes('异常重试策略'));
    assert.ok(expectedLeaf?.section_id);

    const [tocAll, tocOne, secById, secByHeading] = await Promise.all([
      runCli<TocResponse>(['knowledge', 'toc', projectId]),
      runCli<TocResponse>(['knowledge', 'toc', projectId, 'architecture.md']),
      runCli<SectionResponse>(['knowledge', 'read', projectId, 'architecture.md', '--section', expectedLeaf.section_id]),
      runCli<SectionResponse>(['knowledge', 'read', projectId, 'architecture.md', '--heading', '1.1 异步回调超时']),
    ]);

    assert.ok(tocAll.documents.some((d) => d.path === 'architecture.md'));
    assert.equal(tocOne.documents.length, 1);
    const targetLeaf = tocOne.documents[0]?.leaves.find((l) => l.leaf_title.includes('异常重试策略'));
    assert.ok(targetLeaf);
    assert.equal(targetLeaf.section_id, expectedLeaf.section_id);
    assert.equal(secById.section_id, targetLeaf.section_id);
    assert.match(secById.content, /DLQ_SHIPPING_EVENT/);
    assert.match(secByHeading.content, /RefundPoller/);
  });
});
