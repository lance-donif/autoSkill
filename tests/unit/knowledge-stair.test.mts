import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as contextService from '../../skills/autoskill/app/autoskill/context-service.mts';
import * as knowledge from '../../skills/autoskill/app/autoskill/knowledge.mts';
import * as knowledgeSync from '../../skills/autoskill/app/autoskill/knowledge-sync.mts';
import * as stair from '../../skills/autoskill/app/autoskill/knowledge-stair.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';

void describe('STAIR structure-aware multi-format knowledge retrieval', () => {
  let workDir = '';
  let prevWorkspace: string | undefined;
  const projectId = 'stair-unit-proj';

  before(async () => {
    prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    workDir = mkdtempSync(join(tmpdir(), 'autoskill-stair-unit-'));
    process.env.AUTOSKILL_WORKSPACE = workDir;
    projects.create('STAIR Unit Project', 'http://127.0.0.1:4100', 'web', projectId);

    const kbDir = join(projects.projectPath(projectId), 'knowledge');
    mkdirSync(kbDir, { recursive: true });

    const filler = '\n> 常规背景填充段落，记录历史巡检与常规命名规范，不含具体错误码。\n'.repeat(55);
    await knowledge.write(
      projectId,
      'flows.md',
      [
        '# 交易与履约架构',
        '',
        '## 1 支付网关',
        '### 1.1 退款通道',
        '#### 超时与重试',
        '支付渠道原路退款超时 15 分钟未收到异步回调时，RefundReconcileJob 每 5 分钟主动查询支付网关状态，补发 REFUND_SETTLED 事件。',
        '',
        '```python',
        '# fake heading inside code block',
        '## not a markdown header',
        'def retry(): pass',
        '```',
        filler,
        '## 2 物流回调',
        '### 2.1 运单订阅',
        '#### 超时与重试',
        '物流轨迹推送超时 30 秒触发指数退避重试，最多 5 次，失败进入死信队列 DLQ_CARRIER_TRACK。',
        '',
        '## 3 订单自动关单',
        '### 3.1 超时关闭',
        '未支付订单超过 30 分钟由 OrderExpireWorker 自动关闭订单并释放预占库存。',
      ].join('\n'),
    );

    await knowledge.write(
      projectId,
      'coupons.md',
      [
        '# 营销与优惠券',
        '## 1 退券逻辑',
        '### 1.1 关单返还优惠券',
        '订单因超时关闭后，CouponRollbackListener 自动将已锁定优惠券恢复为 UNUSED 状态。',
      ].join('\n'),
    );

    writeFileSync(
      join(kbDir, 'openapi-orders.yaml'),
      [
        'openapi: 3.0.3',
        'paths:',
        '  /api/v2/orders:',
        '    post:',
        '      summary: Create order with idempotency',
        '      description: Requires Idempotency-Key header; mismatch returns 422 IDEMPOTENCY_PAYLOAD_MISMATCH.',
        '  /api/v2/refunds:',
        '    post:',
        '      summary: Create refund',
        '      description: High-value refund requires supervisor approval.',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'gateway-rules.yml'),
      [
        'circuit_breaker:',
        '  payment_channel:',
        '    failure_rate_threshold: 0.35',
        '    cooldown_seconds: 600',
        '    alert_level: P1_ONCALL',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'rbac.json'),
      JSON.stringify(
        {
          roles: [
            {
              id: 'ROLE_MERCHANT_FINANCE',
              permissions: ['ledger:export', 'payout:create'],
              pii_unmask: false,
            },
            {
              id: 'ROLE_PII_AUDITOR',
              permissions: ['orders:reveal'],
              pii_unmask: true,
              requires_mfa: true,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'errors.csv'),
      [
        'error_code,http_status,module,retryable,mitigation',
        'ACT_BOUND_409,409,catalog,false,Unbind active flash sale before delisting SKU',
        'STOCK_LOCK_BUSY,503,inventory,true,Retry with exponential backoff after 800ms lock wait',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'settlement.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<settlementConfig>',
        '  <!-- ignore comment -->',
        '  <channel id="SWIFT_WIRE">',
        '    <signatureAlgorithm>HMAC-SHA256</signatureAlgorithm>',
        '    <reconcileWindowHours>24</reconcileWindowHours>',
        '  </channel>',
        '</settlementConfig>',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'runbook.html'),
      [
        '<html><head><style>.canary { color: red; }</style><script>const FAKE_SCRIPT_TOKEN = 1;</script></head>',
        '<body><h1>Release Runbook</h1>',
        '<h2>Canary Rollout</h2><p>Inject header X-Canary-Tag: canary-v3 and verify X-Served-By: canary-node.</p>',
        '<h2>Emergency Rollback</h2><p>Run helm rollback trade-api --revision=prev within 2 minutes.</p>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(kbDir, 'postmortem.txt'),
      [
        '=== ROOT CAUSE ===',
        'MySQL HikariPool connection pool exhausted at 80 connections due to missing composite index.',
        '',
        '=== MITIGATION ===',
        'Added covering index idx_orders_tenant_created and raised idleTimeout to 60s.',
      ].join('\n'),
      'utf8',
    );
  });

  after(() => {
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  void it('disambiguates duplicate sibling headings using full ancestor toc_path and ignores code-fence fake headers', () => {
    const tocRes = knowledge.toc(projectId, 'flows.md');
    const firstDoc = tocRes.documents[0];
    assert.ok(firstDoc);
    const leaves = firstDoc.leaves;
    assert.equal(leaves.some((l) => l.leaf_title.includes('fake heading')), false);
    assert.equal(leaves.some((l) => l.leaf_title.includes('not a markdown header')), false);

    const payRes = knowledge.search(projectId, '支付网关 退款 超时与重试', { limit: 5 });
    assert.equal(payRes.matches[0]?.path, 'flows.md');
    assert.match(payRes.matches[0]?.toc_path ?? '', /支付网关/);
    assert.match(payRes.matches[0]?.excerpt ?? '', /RefundReconcileJob/);

    const wmsRes = knowledge.search(projectId, '物流回调 运单订阅 超时与重试', { limit: 5 });
    assert.equal(wmsRes.matches[0]?.path, 'flows.md');
    assert.match(wmsRes.matches[0]?.toc_path ?? '', /物流回调/);
    assert.match(wmsRes.matches[0]?.excerpt ?? '', /DLQ_CARRIER_TRACK/);
  });

  void it('retrieves across all 8 file formats (yaml, yml, json, csv, xml, html, txt, md) and strips HTML script/style noise', () => {
    assert.equal(knowledge.search(projectId, 'IDEMPOTENCY_PAYLOAD_MISMATCH', { limit: 3 }).matches[0]?.path, 'openapi-orders.yaml');
    assert.equal(knowledge.search(projectId, 'P1_ONCALL failure_rate_threshold', { limit: 3 }).matches[0]?.path, 'gateway-rules.yml');
    assert.equal(knowledge.search(projectId, 'ROLE_PII_AUDITOR requires_mfa', { limit: 3 }).matches[0]?.path, 'rbac.json');
    assert.equal(knowledge.search(projectId, 'STOCK_LOCK_BUSY 503', { limit: 3 }).matches[0]?.path, 'errors.csv');
    assert.equal(knowledge.search(projectId, 'SWIFT_WIRE HMAC-SHA256', { limit: 3 }).matches[0]?.path, 'settlement.xml');
    assert.equal(knowledge.search(projectId, 'X-Canary-Tag canary-v3', { limit: 3 }).matches[0]?.path, 'runbook.html');
    assert.equal(knowledge.search(projectId, 'HikariPool 80 connections', { limit: 3 }).matches[0]?.path, 'postmortem.txt');
    // Script noise must not be indexed
    assert.equal(knowledge.search(projectId, 'FAKE_SCRIPT_TOKEN', { limit: 3 }).matches.length, 0);
  });

  void it('supports bilingual concept bridging, 1-edit typo tolerance, multi-hop promotion, and unanswerable rejection', () => {
    // Bilingual bridge: Chinese query -> English YAML/JSON content
    const biRes = knowledge.search(projectId, '熔断 告警 0.35', { limit: 5 });
    assert.equal(biRes.matches[0]?.path, 'gateway-rules.yml');

    // 1-edit typo tolerance: "HikariPoo1" -> "HikariPool"
    const typoRes = knowledge.search(projectId, 'HikariPoo1 connection pool', { limit: 3 });
    assert.equal(typoRes.matches[0]?.path, 'postmortem.txt');

    // Cross-document multi-hop: both flows.md and coupons.md appear in Top-3
    const mhRes = knowledge.search(projectId, '未支付 30分钟 自动关闭 订单 后 优惠券 返还 UNUSED', { limit: 5 });
    const top3Paths = mhRes.matches.slice(0, 3).map((m) => m.path);
    assert.ok(top3Paths.includes('flows.md'));
    assert.ok(top3Paths.includes('coupons.md'));

    // Unanswerable trap cleanly abstains
    const unansRes = knowledge.search(projectId, '比特币冷钱包多签私钥分片审批流程', { limit: 5 });
    assert.equal(unansRes.matches.length, 0);
  });

  void it('injects global ToC outlines into truncated context previews and supports exact section reads', () => {
    const preview = contextService.knowledge(projectId, { previewChars: 1500 });
    const flowsRow = preview.knowledge.find((r) => r.file === 'knowledge/flows.md');
    assert.ok(flowsRow);
    assert.equal(flowsRow.truncated, true);
    assert.ok(Array.isArray(flowsRow.toc) && flowsRow.toc.length >= 3);
    // Deep section buried past 1500 chars is still visible in toc outline
    assert.ok(flowsRow.toc.some((entry) => typeof entry.toc_path === 'string' && entry.toc_path.includes('物流回调')));

    const targetLeaf = flowsRow.toc.find((entry) => typeof entry.toc_path === 'string' && entry.toc_path.includes('物流回调'));
    assert.ok(targetLeaf && typeof targetLeaf.section_id === 'string');
    const sec = contextService.readKnowledge(projectId, 'knowledge/flows.md', { sectionId: targetLeaf.section_id });
    assert.ok('is_leaf' in sec);
    assert.equal(sec.is_leaf, true);
    assert.match(sec.content, /DLQ_CARRIER_TRACK/);
  });

  void it('invalidates cached index immediately on file mutation and deletion', async () => {
    await knowledge.write(projectId, 'dynamic.md', '# 动态测试\n## 1 初始章节\n包含初始标记 INIT_TOKEN_ALPHA。\n');
    assert.equal(knowledge.search(projectId, 'INIT_TOKEN_ALPHA', { limit: 3 }).matches[0]?.path, 'dynamic.md');

    await knowledge.write(projectId, 'dynamic.md', '# 动态测试\n## 1 更新章节\n已替换为 UPDATED_TOKEN_BETA。\n');
    assert.equal(knowledge.search(projectId, 'INIT_TOKEN_ALPHA', { limit: 3 }).matches.length, 0);
    assert.equal(knowledge.search(projectId, 'UPDATED_TOKEN_BETA', { limit: 3 }).matches[0]?.path, 'dynamic.md');

    unlinkSync(knowledge.filePath(projectId, 'dynamic.md'));
    assert.equal(knowledge.search(projectId, 'UPDATED_TOKEN_BETA', { limit: 3 }).matches.length, 0);
  });
  void it('folds oversized nested JSON record payloads into bounded leaves without leaf explosion', () => {
    const bigPayload = {
      collections: [
        {
          id: 'suite-alpha',
          name: 'Billing Suite',
          records: Array.from({ length: 8 }, (_, idx) => ({
            id: `REC-0${idx + 1}`,
            title: `Invoice reconciliation check batch_0${idx + 1}`,
            query: `SELECT amount FROM invoices WHERE batch_code = "batch_0${idx + 1}"`,
            rows: Array.from({ length: 120 }, (__, r) => ({ row: r, amount: r * 10, currency: 'USD' })),
          })),
        },
      ],
    };
    const leaves = stair.extractDocumentLeaves('records.json', JSON.stringify(bigPayload), '.json');
    assert.ok(leaves.length <= 12, `expected bounded folded leaves, got ${leaves.length}`);

    const idx = stair.buildCorpusIndex([{ path: 'records.json', title: 'records.json', leaves }]);
    const hits = stair.searchCorpus(idx, 'Invoice reconciliation check batch_05', { limit: 3 });
    assert.equal(hits[0]?.leaf_title, 'REC-05');
  });

  void it('normalizes snake_case, camelCase, and English plural schema tokens at index time', () => {
    const tokens = stair.tokenizeText('ecommerce_customers orderItems productCategories', { includeUnigrams: false });
    assert.ok(tokens.includes('customer'));
    assert.ok(tokens.includes('order'));
    assert.ok(tokens.includes('item'));
    assert.ok(tokens.includes('category'));
  });

  void it('bridges Chinese phrase queries to English multi-table JSON schemas with document-level fusion and strict trap abstention', () => {
    const schemas = [
      {
        path: 'schemas/cards.schema.json',
        title: 'cards.schema.json',
        raw: JSON.stringify({
          tables: [
            { file: 'credit_card_accounts.csv' },
            { file: 'credit_card_fraud_events.csv' },
            { file: 'credit_card_transactions.csv' },
          ],
        }),
      },
      {
        path: 'schemas/mobility.schema.json',
        title: 'mobility.schema.json',
        raw: JSON.stringify({
          tables: [
            { file: 'city_ride_drivers.csv' },
            { file: 'city_ride_trips.csv' },
          ],
        }),
      },
      {
        path: 'schemas/retail.schema.json',
        title: 'retail.schema.json',
        raw: JSON.stringify({
          tables: [
            { file: 'ecommerce_customers.csv' },
            { file: 'ecommerce_orders.csv' },
            { file: 'ecommerce_payments.csv' },
            { file: 'ecommerce_products.csv' },
          ],
        }),
      },
    ];
    const docs = schemas.map((s) => ({
      path: s.path,
      title: s.title,
      leaves: stair.extractDocumentLeaves(s.path, s.raw, '.json'),
    }));
    const idx = stair.buildCorpusIndex(docs);

    const cardHits = stair.searchCorpus(idx, '统计所有信用卡欺诈交易的笔数和金额', { limit: 3 });
    assert.equal(cardHits[0]?.path, 'schemas/cards.schema.json');

    const rideHits = stair.searchCorpus(idx, '查询同城网约车司机的每日接单行程数', { limit: 3 });
    assert.equal(rideHits[0]?.path, 'schemas/mobility.schema.json');

    const retailHits = stair.searchCorpus(idx, '统计电商客户购买商品的订单支付总额', { limit: 3 });
    assert.equal(retailHits[0]?.path, 'schemas/retail.schema.json');

    const trapHits = stair.searchCorpus(idx, '文艺复兴时期佛罗伦萨湿壁画颜料配方', { limit: 3 });
    assert.equal(trapHits.length, 0);
  });

  void it('boosts ordered tight-window partial queries when punctuation is stripped and dampens generic attribute anchors in cross-lingual mode', () => {
    const docs = [
      {
        path: 'catalog/queries.json',
        title: 'queries.json',
        leaves: stair.extractDocumentLeaves(
          'catalog/queries.json',
          JSON.stringify({
            items: [
              { id: 'Q1', question: '哪些客户分组的平均信用限额超过50000，并且关联交易信息后筛选出平均交易金额高于15000的客户分组？' },
              { id: 'Q2', question: '统计所有交易信息中信用限额高于15000且平均交易金额超过50000的账户分布' },
            ],
          }),
          '.json',
        ),
      },
    ];
    const idx = stair.buildCorpusIndex(docs);
    const hits = stair.searchCorpus(idx, '平均信用限额超过50000 并且关联交易信息后筛选出平均', { limit: 3 });
    assert.equal(hits[0]?.leaf_title, 'Q1');
  });
  void it('prunes boilerplate DDL/JSON metadata types from schema leaves and separates primary JSON record text from auxiliary payload', () => {
    const schemaJson = JSON.stringify({
      format: 'table-schema-v1',
      tables: [
        {
          file: 'billing_invoices.csv',
          worksheet: null,
          ddl: 'CREATE TABLE billing_invoices (invoice_id INT PRIMARY_KEY, customer_id VARCHAR DEFAULT NULL)',
          columns: [
            { name: 'invoice_id', type: 'INT', nullable: false, primary_key: true },
            { name: 'settlement_amount', type: 'DECIMAL', nullable: true, default: '0' },
          ],
        },
      ],
    });
    const leaves = stair.extractDocumentLeaves('schemas/billing.schema.json', schemaJson, '.json');
    const idx = stair.buildCorpusIndex([{ path: 'schemas/billing.schema.json', title: 'billing.schema.json', leaves }]);

    assert.equal(idx.postings.has('varchar'), false);
    assert.equal(idx.postings.has('nullable'), false);
    assert.equal(idx.postings.has('primary_key'), false);
    assert.equal(idx.postings.has('invoice'), true);
    assert.equal(idx.postings.has('settlement'), true);

    const hits = stair.searchCorpus(idx, '发票 结算', { limit: 3 });
    assert.equal(hits[0]?.path, 'schemas/billing.schema.json');

    // Primary record field separation: match in primary question/title outranks match only in auxiliary payload
    const recJson = JSON.stringify({
      records: [
        { id: 'R1', question: 'Quarterly audit schedule', payload: 'mentions refund_settlement_window in nested notes' },
        { id: 'R2', question: 'Configure refund_settlement_window policy', payload: 'standard policy' },
      ],
    });
    const recLeaves = stair.extractDocumentLeaves('records.json', recJson, '.json');
    const recIdx = stair.buildCorpusIndex([{ path: 'records.json', title: 'records.json', leaves: recLeaves }]);
    const recHits = stair.searchCorpus(recIdx, 'refund_settlement_window', { limit: 2 });
    assert.equal(recHits[0]?.leaf_title, 'R2');
  });
  void it('supports CN->EN cross-lingual retrieval in mixed-language projects with default Chinese starter files while rejecting traps', () => {
    const mixedId = 'stair-mixed-lang-proj';
    projects.create('STAIR Mixed Project', 'http://127.0.0.1:4101', 'web', mixedId);
    const mixedKbDir = join(projects.projectPath(mixedId), 'knowledge');

    writeFileSync(
      join(mixedKbDir, 'mobility.schema.json'),
      JSON.stringify({
        files: { city_ride_drivers_data: 'h1', city_ride_rides_data: 'h2' },
        tables: [{ file: 'city_ride_drivers_data.csv' }, { file: 'city_ride_rides_data.csv' }],
      }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(mixedKbDir, 'sports.schema.json'),
      JSON.stringify({
        files: { football_players: 'h3', football_shots: 'h4', football_leagues: 'h5' },
        tables: [{ file: 'football_players.csv' }, { file: 'football_shots.csv' }],
      }, null, 2),
      'utf8',
    );

    const rideRes = knowledge.search(mixedId, '各城市网约车司机的平均行程车费', { limit: 5 });
    assert.equal(rideRes.matches[0]?.path, 'mobility.schema.json');

    const sportRes = knowledge.search(mixedId, '足球球员在联赛中的射门进球数统计', { limit: 5 });
    assert.equal(sportRes.matches[0]?.path, 'sports.schema.json');

    const trapRes = knowledge.search(mixedId, '量子纠缠的超导磁体低温退火工艺', { limit: 5 });
    assert.equal(trapRes.matches.length, 0);
  });

  void it('guards against stack overflow on deeply nested JSON (3000 levels) and deeply nested XML', () => {
    const deepJson = `${'{"a":'.repeat(3000)}1${'}'.repeat(3000)}`;
    const jsonLeaves = stair.extractDocumentLeaves('deep.json', deepJson, '.json');
    assert.ok(Array.isArray(jsonLeaves) && jsonLeaves.length >= 1);

    const deepXml = `${'<node>'.repeat(80)}leaf_payload${'</node>'.repeat(80)}`;
    const xmlLeaves = stair.extractDocumentLeaves('deep.xml', deepXml, '.xml');
    assert.ok(Array.isArray(xmlLeaves) && xmlLeaves.length >= 1);
  });

  void it('includes yaml, yml, xml, and html files in summarizeProjectKnowledge() matching INDEXABLE_EXTENSIONS', () => {
    const summary = knowledgeSync.summarizeProjectKnowledge(projectId);
    assert.ok(summary && typeof summary.total === 'number' && summary.total >= 6);
    const allFiles = knowledge.files(projectId)
      .map(([name]) => name)
      .filter((name) => stair.INDEXABLE_EXTENSIONS.has(name.slice(name.lastIndexOf('.')).toLowerCase()));
    assert.ok(allFiles.includes('openapi-orders.yaml'));
    assert.ok(allFiles.includes('gateway-rules.yml'));
    assert.ok(allFiles.includes('settlement.xml'));
    assert.ok(allFiles.includes('runbook.html'));
    const summaryFiles = Array.isArray(summary.files) ? (summary.files as Array<{ file?: string }>) : [];
    const listed = new Set(summaryFiles.map((f) => f.file));
    assert.ok(listed.has('openapi-orders.yaml') || listed.has('gateway-rules.yml') || listed.has('settlement.xml') || listed.has('runbook.html'));
  });

  void it('hardens searchCorpus limit boundaries and strips unclosed HTML script/style blocks', () => {
    const idx = stair.buildCorpusIndex([
      {
        path: 'unclosed.html',
        title: 'unclosed.html',
        leaves: stair.extractDocumentLeaves(
          'unclosed.html',
          '<h1>Safe Title</h1><p>Visible body token VISIBLE_HTML_OK</p><script>const UNCLOSED_SCRIPT_LEAK = 1;<style>.UNCLOSED_STYLE_LEAK {}',
          '.html',
        ),
      },
    ]);

    assert.equal(stair.searchCorpus(idx, 'VISIBLE_HTML_OK', { limit: 0 }).length, 0);
    assert.equal(stair.searchCorpus(idx, 'VISIBLE_HTML_OK', { limit: -5 }).length, 0);
    assert.equal(stair.searchCorpus(idx, 'VISIBLE_HTML_OK', { limit: Number.NaN }).length, 0);
    assert.equal(stair.searchCorpus(idx, 'VISIBLE_HTML_OK', { limit: Number.POSITIVE_INFINITY }).length, 0);

    assert.equal(stair.searchCorpus(idx, 'VISIBLE_HTML_OK', { limit: 3 }).length, 1);
    assert.equal(stair.searchCorpus(idx, 'UNCLOSED_SCRIPT_LEAK', { limit: 3 }).length, 0);
    assert.equal(stair.searchCorpus(idx, 'UNCLOSED_STYLE_LEAK', { limit: 3 }).length, 0);
  });
});
