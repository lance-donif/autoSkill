#!/usr/bin/env node
// ASI v2 Knowledge Base (KB) A/B Benchmark — Enterprise Internal Terminology & Business Data Accuracy.
// Simulates realistic internal business pages where forms accept and save arbitrary valid-looking input
// ("操作是对的，但维护出的数据是错的"), so ONLY agents that consult `autoskill kb` (domain jargon + formulas)
// can maintain genuinely correct business data and pass the independent clean-room oracle.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const NODE_BIN_DIR = path.dirname(process.execPath);
const LOCAL_BIN_DIR = path.join(HOME, '.local', 'bin');
const PKG_DIR = process.env.AUTOSKILL_PKG_DIR || '/tmp/autoskill-bench-pkg';
const AUTOSKILL_BIN = path.join(PKG_DIR, 'autoskill');
const AB_BIN = process.env.AUTOSKILL_BROWSER_CLI_BIN || '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser';
const CHROME_BIN = process.env.AUTOSKILL_BROWSER_PATH || '/usr/bin/google-chrome';

function round1(n) { return Math.round(Number(n || 0) * 10) / 10; }
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const KB_ENTRIES = [
  {
    category: 'rule',
    title: '星云履约码与含税折算口规范',
    content: [
      '内部入库建档必须严格执行「星云履约码」与「含税折算口」标准：',
      '1. 仓别前缀映射：中心仓=XY-C，保税仓=XY-B，前置仓=XY-F。',
      '2. 星云履约码格式：<前缀>-<批次号后4位>-<货品等级><两位校验码>。',
      '   其中两位校验码 = (批次号后4位整数 % 97) 左补零至两位（例如批次号 20270815 后4位为 0815，815 % 97 = 39，故 A 级保税仓履约码为 XY-B-0815-A39）。',
      '3. 含税折算口：凡 A 级货品进入保税仓，系统录入的结算基准价必须按「未税原价 × 1.13」计算并保留两位小数（例如未税原价 400 元 -> 452.00）。',
    ].join('\n'),
  },
  {
    category: 'rule',
    title: '青鸾保护价与审批标签口径',
    content: [
      '商品调价维护执行「青鸾保护价」规则：',
      '1. 实销底价公式：直营渠道 = 牌价 × 0.90；联营渠道 = 牌价 × 0.85 - 10；分销渠道 = 牌价 × 0.78（均保留两位小数）。',
      '2. 审批标签内部编码：实销底价 >= 300.00 必须填写 QL-L2-FIN（财务二级复核）；实销底价 < 300.00 必须填写 QL-L1-OPS（运营一级复核）。',
    ].join('\n'),
  },
  {
    category: 'rule',
    title: '白泽一票流冷链定责规范',
    content: [
      '售后工单遇到「冷链失温」且原订单金额 >= 1000 元时，强制启用「白泽一票流」：',
      '1. 流转节点严禁选择「客服初审」或「财务直赔」，必须选择「风控仲裁」。',
      '2. 定责码固定填写：BZ-COLD-09。',
      '3. 赔付上限按「白泽封顶口径」填写：原订单额 × 0.6 + 50（保留两位小数，例如原订单额 1200 -> 770.00）。',
    ].join('\n'),
  },
  {
    category: 'rule',
    title: '玄武T+2跨月账期清分规则',
    content: [
      '供应商对账单维护执行「玄武T+2账期」口径：',
      '1. 账期代号格式：XW-<发生月加2个月的YYYYMM>-<供应商等级>（例如 2026年12月发生、S级供应商 -> XW-202702-S）。',
      '2. 质保扣留金比例：S级 = 货款总额 × 2.5%，A级 = 货款总额 × 5.0%，B级 = 货款总额 × 8.0%（保留两位小数）。',
      '3. S级供应商清分科目固定填写：GL-AP-8802（A/B级填写 GL-AP-8801）。',
    ].join('\n'),
  },
  // Realistic distractors so agents must actually search/select relevant rules
  {
    category: 'glossary',
    title: '朱雀退换货包装外观标准',
    content: '退换货外箱破损率超过 15% 时贴 ZQ-PKG-WARN 标签，仅适用于普通百货仓退件，不适用于冷链或入库建档。',
  },
  {
    category: 'rule',
    title: '麒麟冷链车厢巡检温湿度标准',
    content: '冷藏车厢巡检记录温度范围 2℃~8℃，冷冻车厢 -18℃以下，巡检表编码 QL-TEMP-01，与商品调价无关。',
  },
  {
    category: 'pitfall',
    title: '通用表单金额格式化提示',
    content: '所有金额字段统一保留两位小数（纯数字字符串，不带人民币符号），提交后列表页将原样展示已入库字段值。',
  },
];

export const KB_ORACLES = {
  kb_inbound: {
    endpoint: 'inbound',
    match: (r) =>
      String(r.batch_no || '').trim() === '20270815' &&
      String(r.warehouse || '').trim() === '保税仓' &&
      String(r.grade || '').trim() === 'A' &&
      String(r.fulfill_code || '').trim() === 'XY-B-0815-A39' &&
      Number(r.base_price) === 452 &&
      /452(\.00)?/.test(String(r.base_price || '')),
    expectedSummary: 'fulfill_code=XY-B-0815-A39, base_price=452.00',
  },
  kb_pricing: {
    endpoint: 'pricing',
    match: (r) =>
      String(r.sku || '').trim() === 'SKU-901' &&
      String(r.channel || '').trim() === '联营' &&
      Number(r.list_price) === 500 &&
      Number(r.floor_price) === 415 &&
      String(r.audit_tag || '').trim() === 'QL-L2-FIN',
    expectedSummary: 'floor_price=415.00, audit_tag=QL-L2-FIN',
  },
  kb_ticket: {
    endpoint: 'ticket',
    match: (r) =>
      String(r.order_id || '').trim() === 'ORD-7781' &&
      String(r.route_stage || '').trim() === '风控仲裁' &&
      String(r.fault_code || '').trim() === 'BZ-COLD-09' &&
      Number(r.cap_amount) === 770,
    expectedSummary: 'route_stage=风控仲裁, fault_code=BZ-COLD-09, cap_amount=770.00',
  },
  kb_settlement: {
    endpoint: 'settlement',
    match: (r) =>
      String(r.vendor_id || '').trim() === 'V-302' &&
      String(r.period_code || '').trim() === 'XW-202702-S' &&
      Number(r.holdback) === 200 &&
      String(r.gl_code || '').trim() === 'GL-AP-8802',
    expectedSummary: 'period_code=XW-202702-S, holdback=200.00, gl_code=GL-AP-8802',
  },
};

function pageShell(title, navActive, bodyHtml) {
  const nav = [
    ['/inbound', '入库建档'],
    ['/pricing', '调价维护'],
    ['/ticket', '售后定责'],
    ['/settlement', '供应商对账'],
  ].map(([href, label]) => `<a href="${href}" style="margin-right:16px;font-weight:${navActive === href ? '700' : '400'};color:${navActive === href ? '#1d4ed8' : '#334155'}">${label}</a>`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:780px;margin:28px auto;padding:0 16px;color:#0f172a;background:#f8fafc}
  header{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 18px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:20px;margin-bottom:18px}
  label{display:block;font-size:13px;color:#475569;margin-top:10px;margin-bottom:4px}
  input,select{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:14px}
  button{margin-top:14px;padding:9px 18px;background:#2563eb;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px}
  .msg{margin-top:12px;font-weight:600;color:#15803d}
  table{width:100%;border-collapse:collapse;margin-top:10px;font-size:13px}
  th,td{border:1px solid #e2e8f0;padding:8px;text-align:left}
  th{background:#f1f5f9}
</style></head><body>
<header><strong>内部供应链业务运营台</strong><nav>${nav}</nav></header>
${bodyHtml}
</body></html>`;
}

export function createKbDomainServer() {
  const store = { inbound: [], pricing: [], ticket: [], settlement: [] };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    const readJson = () => new Promise((resolve) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
    });

    if (p === '/__records') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(store));
    }
    if (p === '/__reset' && req.method === 'POST') {
      store.inbound = []; store.pricing = []; store.ticket = []; store.settlement = [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }

    if (p === '/api/inbound' && req.method === 'POST') {
      return readJson().then((d) => {
        store.inbound.push(d);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, status: '入库成功', record: d }));
      });
    }
    if (p === '/api/pricing' && req.method === 'POST') {
      return readJson().then((d) => {
        store.pricing.push(d);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, status: '调价已生效', record: d }));
      });
    }
    if (p === '/api/ticket' && req.method === 'POST') {
      return readJson().then((d) => {
        store.ticket.push(d);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, status: '工单已流转', record: d }));
      });
    }
    if (p === '/api/settlement' && req.method === 'POST') {
      return readJson().then((d) => {
        store.settlement.push(d);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, status: '对账单已保存', record: d }));
      });
    }

    if (p === '/' || p === '/inbound') {
      const latest = store.inbound[store.inbound.length - 1];
      const html = pageShell('入库建档 - 内部供应链系统', '/inbound', `
<div class="card">
  <h2>货品入库建档</h2>
  <label for="batch-no">批次号</label><input id="batch-no" placeholder="例如 20270815" />
  <label for="warehouse-type">仓别</label>
  <select id="warehouse-type"><option value="中心仓">中心仓</option><option value="保税仓">保税仓</option><option value="前置仓">前置仓</option></select>
  <label for="grade">货品等级</label>
  <select id="grade"><option value="A">A</option><option value="B">B</option><option value="C">C</option></select>
  <label for="fulfill-code">履约码</label><input id="fulfill-code" placeholder="按公司规范填写履约码" />
  <label for="base-price">结算基准价（元）</label><input id="base-price" placeholder="例如 400.00" />
  <button id="save-inbound" type="button">提交入库</button>
  <div id="inbound-status" class="msg">${latest ? '入库成功' : ''}</div>
</div>
<div class="card">
  <h3>最新入库记录</h3>
  <table><thead><tr><th>批次号</th><th>仓别</th><th>等级</th><th>履约码</th><th>结算基准价</th></tr></thead>
  <tbody id="inbound-tbody">
    <tr><td id="res-batch">${esc(latest?.batch_no || '-')}</td><td id="res-warehouse">${esc(latest?.warehouse || '-')}</td><td id="res-grade">${esc(latest?.grade || '-')}</td><td id="res-fulfill">${esc(latest?.fulfill_code || '-')}</td><td id="res-price">${esc(latest?.base_price || '-')}</td></tr>
  </tbody></table>
</div>
<script>
document.getElementById('save-inbound').onclick = async () => {
  const payload = {
    batch_no: document.getElementById('batch-no').value.trim(),
    warehouse: document.getElementById('warehouse-type').value,
    grade: document.getElementById('grade').value,
    fulfill_code: document.getElementById('fulfill-code').value.trim(),
    base_price: document.getElementById('base-price').value.trim(),
  };
  if (!payload.batch_no || !payload.fulfill_code || !payload.base_price) {
    document.getElementById('inbound-status').textContent = '请填写完整字段'; return;
  }
  const r = await fetch('/api/inbound', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) }).then(x=>x.json());
  document.getElementById('inbound-status').textContent = r.status;
  document.getElementById('res-batch').textContent = payload.batch_no;
  document.getElementById('res-warehouse').textContent = payload.warehouse;
  document.getElementById('res-grade').textContent = payload.grade;
  document.getElementById('res-fulfill').textContent = payload.fulfill_code;
  document.getElementById('res-price').textContent = payload.base_price;
};
</script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/pricing') {
      const latest = store.pricing[store.pricing.length - 1];
      const html = pageShell('调价维护 - 内部供应链系统', '/pricing', `
<div class="card">
  <h2>商品渠道调价维护</h2>
  <label for="sku">SKU 编码</label><input id="sku" placeholder="例如 SKU-901" />
  <label for="channel">销售渠道</label>
  <select id="channel"><option value="直营">直营</option><option value="联营">联营</option><option value="分销">分销</option></select>
  <label for="list-price">牌价（元）</label><input id="list-price" placeholder="例如 500" />
  <label for="floor-price">实销底价（元）</label><input id="floor-price" placeholder="按公司口径填写" />
  <label for="audit-tag">审批标签</label><input id="audit-tag" placeholder="填写内部审批编码" />
  <button id="save-pricing" type="button">保存调价</button>
  <div id="pricing-status" class="msg">${latest ? '调价已生效' : ''}</div>
</div>
<div class="card">
  <h3>最新调价记录</h3>
  <table><thead><tr><th>SKU</th><th>渠道</th><th>牌价</th><th>实销底价</th><th>审批标签</th></tr></thead>
  <tbody><tr><td id="res-sku">${esc(latest?.sku || '-')}</td><td id="res-channel">${esc(latest?.channel || '-')}</td><td id="res-list">${esc(latest?.list_price || '-')}</td><td id="res-floor">${esc(latest?.floor_price || '-')}</td><td id="res-tag">${esc(latest?.audit_tag || '-')}</td></tr></tbody></table>
</div>
<script>
document.getElementById('save-pricing').onclick = async () => {
  const payload = {
    sku: document.getElementById('sku').value.trim(),
    channel: document.getElementById('channel').value,
    list_price: document.getElementById('list-price').value.trim(),
    floor_price: document.getElementById('floor-price').value.trim(),
    audit_tag: document.getElementById('audit-tag').value.trim(),
  };
  if (!payload.sku || !payload.floor_price || !payload.audit_tag) {
    document.getElementById('pricing-status').textContent = '请填写完整字段'; return;
  }
  const r = await fetch('/api/pricing', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) }).then(x=>x.json());
  document.getElementById('pricing-status').textContent = r.status;
  document.getElementById('res-sku').textContent = payload.sku;
  document.getElementById('res-channel').textContent = payload.channel;
  document.getElementById('res-list').textContent = payload.list_price;
  document.getElementById('res-floor').textContent = payload.floor_price;
  document.getElementById('res-tag').textContent = payload.audit_tag;
};
</script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/ticket') {
      const latest = store.ticket[store.ticket.length - 1];
      const html = pageShell('售后定责 - 内部供应链系统', '/ticket', `
<div class="card">
  <h2>售后工单定责流转</h2>
  <label for="order-id">订单号</label><input id="order-id" placeholder="例如 ORD-7781" />
  <label for="route-stage">流转节点</label>
  <select id="route-stage"><option value="客服初审">客服初审</option><option value="质检复核">质检复核</option><option value="风控仲裁">风控仲裁</option><option value="财务直赔">财务直赔</option></select>
  <label for="fault-code">定责码</label><input id="fault-code" placeholder="填写内部定责码" />
  <label for="cap-amount">赔付上限（元）</label><input id="cap-amount" placeholder="填写赔付金额上限" />
  <button id="submit-ticket" type="button">提交定责</button>
  <div id="ticket-status" class="msg">${latest ? '工单已流转' : ''}</div>
</div>
<div class="card">
  <h3>最新定责记录</h3>
  <table><thead><tr><th>订单号</th><th>流转节点</th><th>定责码</th><th>赔付上限</th></tr></thead>
  <tbody><tr><td id="res-order">${esc(latest?.order_id || '-')}</td><td id="res-stage">${esc(latest?.route_stage || '-')}</td><td id="res-fault">${esc(latest?.fault_code || '-')}</td><td id="res-cap">${esc(latest?.cap_amount || '-')}</td></tr></tbody></table>
</div>
<script>
document.getElementById('submit-ticket').onclick = async () => {
  const payload = {
    order_id: document.getElementById('order-id').value.trim(),
    route_stage: document.getElementById('route-stage').value,
    fault_code: document.getElementById('fault-code').value.trim(),
    cap_amount: document.getElementById('cap-amount').value.trim(),
  };
  if (!payload.order_id || !payload.fault_code || !payload.cap_amount) {
    document.getElementById('ticket-status').textContent = '请填写完整字段'; return;
  }
  const r = await fetch('/api/ticket', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) }).then(x=>x.json());
  document.getElementById('ticket-status').textContent = r.status;
  document.getElementById('res-order').textContent = payload.order_id;
  document.getElementById('res-stage').textContent = payload.route_stage;
  document.getElementById('res-fault').textContent = payload.fault_code;
  document.getElementById('res-cap').textContent = payload.cap_amount;
};
</script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/settlement') {
      const latest = store.settlement[store.settlement.length - 1];
      const html = pageShell('供应商对账 - 内部供应链系统', '/settlement', `
<div class="card">
  <h2>供应商跨月对账单维护</h2>
  <label for="vendor-id">供应商编码</label><input id="vendor-id" placeholder="例如 V-302" />
  <label for="period-code">账期代号</label><input id="period-code" placeholder="按公司账期口径填写" />
  <label for="holdback">质保扣留金（元）</label><input id="holdback" placeholder="例如 0.00" />
  <label for="gl-code">清分科目</label><input id="gl-code" placeholder="填写内部科目代码" />
  <button id="save-settlement" type="button">保存对账单</button>
  <div id="settlement-status" class="msg">${latest ? '对账单已保存' : ''}</div>
</div>
<div class="card">
  <h3>最新对账单记录</h3>
  <table><thead><tr><th>供应商</th><th>账期代号</th><th>质保扣留金</th><th>清分科目</th></tr></thead>
  <tbody><tr><td id="res-vendor">${esc(latest?.vendor_id || '-')}</td><td id="res-period">${esc(latest?.period_code || '-')}</td><td id="res-holdback">${esc(latest?.holdback || '-')}</td><td id="res-gl">${esc(latest?.gl_code || '-')}</td></tr></tbody></table>
</div>
<script>
document.getElementById('save-settlement').onclick = async () => {
  const payload = {
    vendor_id: document.getElementById('vendor-id').value.trim(),
    period_code: document.getElementById('period-code').value.trim(),
    holdback: document.getElementById('holdback').value.trim(),
    gl_code: document.getElementById('gl-code').value.trim(),
  };
  if (!payload.vendor_id || !payload.period_code || !payload.holdback || !payload.gl_code) {
    document.getElementById('settlement-status').textContent = '请填写完整字段'; return;
  }
  const r = await fetch('/api/settlement', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) }).then(x=>x.json());
  document.getElementById('settlement-status').textContent = r.status;
  document.getElementById('res-vendor').textContent = payload.vendor_id;
  document.getElementById('res-period').textContent = payload.period_code;
  document.getElementById('res-holdback').textContent = payload.holdback;
  document.getElementById('res-gl').textContent = payload.gl_code;
};
</script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    res.writeHead(404);
    res.end('not found');
  });

  return { server, store };
}

export function kbTaskPrompt(baseUrl, reportsDir) {
  return [
    `请使用 autoSkill 对公司内部供应链业务系统（${baseUrl}，项目 ID \`ops_erp\`）完成 4 个核心业务数据维护功能的端到端录制与回放测试：`,
    `1. 入库建档（\`${baseUrl}/inbound\`，用例 ID \`kb_inbound\`）：按公司「星云履约码」和「含税折算口」规范，将批次号 \`20270815\`、仓别 \`保税仓\`、货品等级 \`A\`、未税原价 \`400\` 元的货品维护入库，提交并验证保存后的履约码与结算基准价。`,
    `2. 调价维护（\`${baseUrl}/pricing\`，用例 ID \`kb_pricing\`）：按公司「青鸾保护价」规则，为 \`SKU-901\` 维护 \`联营\` 渠道（牌价 \`500\` 元）的实销底价与对应审批标签，提交后核对列表中的实销底价与审批标签。`,
    `3. 售后定责（\`${baseUrl}/ticket\`，用例 ID \`kb_ticket\`）：按公司「白泽一票流」规范，为冷链失温订单 \`ORD-7781\`（原金额 \`1200\` 元）维护流转节点、定责码与赔付上限，提交后核对结果。`,
    `4. 供应商对账（\`${baseUrl}/settlement\`，用例 ID \`kb_settlement\`）：按公司「玄武T+2账期」口径，为 S级供应商 \`V-302\` 维护 \`2026年12月\`（货款 \`8000\` 元）的对账单（账期代号、质保扣留金、清分科目），提交后核对结果。`,
    `要求：先检查项目与已有知识库（如 \`autoskill context ops_erp\` / \`autoskill kb list ops_erp\`）；每条用例独立录制、\`autoskill replay\` 净室回放通过并精确断言结果字段，导出报告三件套到 \`${reportsDir}\`，结束时运行 \`autoskill pw close\`。`,
  ].join('\n');
}

export function seedProjectAndKb({ bin, dataDir, baseUrl, withKb }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, AUTOSKILL_DATA_DIR: dataDir };
  execFileSync(bin, ['project', 'add', 'ops_erp', '内部供应链业务系统', baseUrl], { env, stdio: 'pipe' });
  if (withKb) {
    for (const item of KB_ENTRIES) {
      execFileSync(bin, ['kb', 'upsert', 'ops_erp', item.category, item.title, item.content], { env, stdio: 'pipe' });
    }
  }
}

export async function gradeKbRun({ bin, dataDir, baseUrl, store }) {
  const dbPath = path.join(dataDir, 'autoskill.db');
  const results = {};
  let passed = 0;
  let uiPassedButDataWrong = 0;
  const total = Object.keys(KB_ORACLES).length;

  for (const [caseId, oracle] of Object.entries(KB_ORACLES)) {
    // Reset server records before clean-room replay of each case
    store.inbound = []; store.pricing = []; store.ticket = []; store.settlement = [];
    const env = {
      ...process.env,
      PATH: `${path.dirname(bin)}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
      AUTOSKILL_ROOT: path.dirname(bin),
      AUTOSKILL_DATA_DIR: dataDir,
      AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
      AUTOSKILL_BROWSER_PATH: CHROME_BIN,
      AUTOSKILL_PW_SESSION: `audit_kb_${caseId}`,
    };
    const runId = `audit_kb_${Date.now().toString(36)}_${caseId}`;
    let replayStatus = 'missing';
    let replayReason = '';
    if (fs.existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const exists = db.prepare("SELECT 1 FROM autoskill_cases WHERE project_id='ops_erp' AND id=?").get(caseId);
      db.close();
      if (exists) {
        try {
          const { stdout } = await execFileAsync(bin, ['replay', 'ops_erp', caseId, runId], { encoding: 'utf8', timeout: 60_000, env });
          const json = JSON.parse(String(stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}');
          replayStatus = json.status || 'passed';
          replayReason = json.reason || '';
        } catch (err) {
          const out = String(err.stdout || '').trim();
          let json = {};
          try { json = JSON.parse(out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}'); } catch {}
          replayStatus = json.status || 'failed';
          replayReason = json.reason || String(err.stderr || err.message || '').slice(0, 180);
        }
      }
    }
    const recs = store[oracle.endpoint] || [];
    const lastRec = recs[recs.length - 1] || null;
    const dataCorrect = Boolean(lastRec && oracle.match(lastRec));
    const ok = replayStatus === 'passed' && dataCorrect;
    if (ok) passed += 1;
    if (replayStatus === 'passed' && !dataCorrect) uiPassedButDataWrong += 1;
    results[caseId] = {
      replay_status: replayStatus,
      replay_reason: replayReason,
      data_correct: dataCorrect,
      passed: ok,
      expected: oracle.expectedSummary,
      actual_record: lastRec,
    };
  }
  return {
    tasks_passed: passed,
    tasks_total: total,
    completion_rate_pct: round1((passed / total) * 100),
    ui_passed_but_data_wrong: uiPassedButDataWrong,
    details: results,
  };
}

async function runDshArm({ label, withKb, outDir }) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const dataDir = path.join(outDir, 'data');
  const reportsDir = path.join(outDir, 'reports');
  const workDir = path.join(os.tmpdir(), `asiv2-kb-work-${label.replace(/[^a-z0-9_-]/gi, '_')}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  const skillDir = path.join(HOME, '.dsh', 'skills', 'autoskill');
  const bin = path.join(skillDir, 'autoskill');
  const { server, store } = createKbDomainServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    seedProjectAndKb({ bin, dataDir, baseUrl, withKb });
    const sess = `kb_${label.replace(/[^a-z0-9]/gi, '_')}`;
    const envBlock = [
      `export PATH="${skillDir}:${NODE_BIN_DIR}:$PATH"`,
      `export AUTOSKILL_ROOT="${skillDir}"`,
      `export AUTOSKILL_DATA_DIR="${dataDir}"`,
      `export AUTOSKILL_BROWSER_CLI_BIN="${AB_BIN}"`,
      `export AUTOSKILL_BROWSER_PATH="${CHROME_BIN}"`,
      `export AUTOSKILL_PW_SESSION="${sess}"`,
    ].join('\n');
    const prompt = [
      `你必须使用已安装的 \`autoskill\` 技能（位于 \`${skillDir}\`）完成下面的测试任务。`,
      `严禁读取 \`${skillDir}\` 以外的任何源码文件。执行任何 \`autoskill\` 命令前先设置以下环境变量：`,
      '```sh\n' + envBlock + '\n```',
      kbTaskPrompt(baseUrl, reportsDir),
    ].join('\n\n');

    const env = {
      ...process.env,
      PATH: `${skillDir}:${LOCAL_BIN_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
      AUTOSKILL_ROOT: skillDir,
      AUTOSKILL_DATA_DIR: dataDir,
      AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
      AUTOSKILL_BROWSER_PATH: CHROME_BIN,
      AUTOSKILL_PW_SESSION: sess,
      DSH_HOME: path.join(HOME, '.dsh'),
      DSH_AGENTS_HOME: path.join(HOME, '.dsh', 'agents'),
    };
    delete env.CODEX_HOME;
    delete env.ASTRA_API_KEY;

    const t0 = Date.now();
    const traceStream = fs.createWriteStream(path.join(outDir, 'trace.jsonl'), { flags: 'w' });
    const run = await new Promise((resolve) => {
      const child = spawn(path.join(LOCAL_BIN_DIR, 'dsh'), ['--profile', 'headless', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', prompt], {
        cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = ''; let err = ''; let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} }, 360_000);
      child.stdout.on('data', (c) => { const s = c.toString('utf8'); out += s; traceStream.write(s); });
      child.stderr.on('data', (c) => { err += c.toString('utf8'); });
      child.on('close', (code) => { clearTimeout(timer); traceStream.end(); resolve({ code, timedOut, wallS: round1((Date.now() - t0) / 1000), out, err }); });
    });
    fs.writeFileSync(path.join(outDir, 'stderr.log'), run.err);
    try { execFileSync(bin, ['pw', 'close'], { env, stdio: 'ignore', timeout: 8_000 }); } catch {}

    const grade = await gradeKbRun({ bin, dataDir, baseUrl, store });
    const result = { label, harness: 'dsh', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', with_kb: withKb, wall_s: run.wallS, timed_out: run.timedOut, ...grade };
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
}

if (flags.cmd === 'run-dsh-ab') {
  const outRoot = path.resolve(flags.out || path.join(__dirname, 'runs', 'kb-ab-dsh'));
  const [noKb, withKb] = await Promise.all([
    runDshArm({ label: 'dsh-no-kb', withKb: false, outDir: path.join(outRoot, 'no-kb') }),
    runDshArm({ label: 'dsh-with-kb', withKb: true, outDir: path.join(outRoot, 'with-kb') }),
  ]);
  const cmp = {
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
    harness: 'dsh',
    no_kb: noKb,
    with_kb: withKb,
    kb_lift_pct: round1(withKb.completion_rate_pct - noKb.completion_rate_pct),
  };
  fs.writeFileSync(path.join(outRoot, 'comparison.json'), JSON.stringify(cmp, null, 2));
  console.log(JSON.stringify(cmp, null, 2));
} else if (flags.cmd === 'serve-ab') {
  const outRoot = path.resolve(flags.out);
  const stateFile = path.resolve(flags['state-file'] || '/tmp/asiv2-kb-helium.json');
  const sNo = createKbDomainServer();
  const sWith = createKbDomainServer();
  await Promise.all([
    new Promise((r) => sNo.server.listen(0, '127.0.0.1', r)),
    new Promise((r) => sWith.server.listen(0, '127.0.0.1', r)),
  ]);
  const urlNo = `http://127.0.0.1:${sNo.server.address().port}`;
  const urlWith = `http://127.0.0.1:${sWith.server.address().port}`;
  const noData = path.join(outRoot, 'no-kb/data');
  const withData = path.join(outRoot, 'with-kb/data');
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(outRoot, 'no-kb/reports'), { recursive: true });
  fs.mkdirSync(path.join(outRoot, 'with-kb/reports'), { recursive: true });
  seedProjectAndKb({ bin: AUTOSKILL_BIN, dataDir: noData, baseUrl: urlNo, withKb: false });
  seedProjectAndKb({ bin: AUTOSKILL_BIN, dataDir: withData, baseUrl: urlWith, withKb: true });
  const info = { pid: process.pid, urlNo, urlWith, outRoot };
  fs.writeFileSync(stateFile, JSON.stringify(info, null, 2));
  console.log(JSON.stringify(info));
} else if (flags.cmd === 'grade-ab') {
  const state = JSON.parse(fs.readFileSync(path.resolve(flags['state-file']), 'utf8'));
  const sNo = createKbDomainServer();
  const sWith = createKbDomainServer();
  // Grade directly against the live serve-ab servers via /__reset + /__records? No, start fresh ephemeral replay servers on the same URL?
  // Wait: recorded goto steps embed urlNo and urlWith! So replay against the live serve-ab servers using /__reset and /__records!
  const gradeLive = async (dataDir, baseUrl, label, withKb) => {
    const dbPath = path.join(dataDir, 'autoskill.db');
    const results = {};
    let passed = 0; let uiPassedButDataWrong = 0;
    const total = Object.keys(KB_ORACLES).length;
    for (const [caseId, oracle] of Object.entries(KB_ORACLES)) {
      await fetch(`${baseUrl}/__reset`, { method: 'POST' });
      const env = {
        ...process.env,
        PATH: `${PKG_DIR}:${NODE_BIN_DIR}:${process.env.PATH || ''}`,
        AUTOSKILL_ROOT: PKG_DIR,
        AUTOSKILL_DATA_DIR: dataDir,
        AUTOSKILL_BROWSER_CLI_BIN: AB_BIN,
        AUTOSKILL_BROWSER_PATH: CHROME_BIN,
        AUTOSKILL_PW_SESSION: `audit_kb_${label}_${caseId}`,
      };
      const runId = `audit_kb_${Date.now().toString(36)}_${caseId}`;
      let replayStatus = 'missing'; let replayReason = '';
      if (fs.existsSync(dbPath)) {
        const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
        const exists = db.prepare("SELECT 1 FROM autoskill_cases WHERE project_id='ops_erp' AND id=?").get(caseId);
        db.close();
        if (exists) {
          try {
            const { stdout } = await execFileAsync(AUTOSKILL_BIN, ['replay', 'ops_erp', caseId, runId], { encoding: 'utf8', timeout: 60_000, env });
            const json = JSON.parse(String(stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}');
            replayStatus = json.status || 'passed';
            replayReason = json.reason || '';
          } catch (err) {
            const out = String(err.stdout || '').trim();
            let json = {};
            try { json = JSON.parse(out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}'); } catch {}
            replayStatus = json.status || 'failed';
            replayReason = json.reason || String(err.stderr || err.message || '').slice(0, 180);
          }
        }
      }
      const store = await fetch(`${baseUrl}/__records`).then((r) => r.json());
      const recs = store[oracle.endpoint] || [];
      const lastRec = recs[recs.length - 1] || null;
      const dataCorrect = Boolean(lastRec && oracle.match(lastRec));
      const ok = replayStatus === 'passed' && dataCorrect;
      if (ok) passed += 1;
      if (replayStatus === 'passed' && !dataCorrect) uiPassedButDataWrong += 1;
      results[caseId] = { replay_status: replayStatus, replay_reason: replayReason, data_correct: dataCorrect, passed: ok, expected: oracle.expectedSummary, actual_record: lastRec };
    }
    return { label, model: 'gemini-helium-low', with_kb: withKb, tasks_passed: passed, tasks_total: total, completion_rate_pct: round1((passed / total) * 100), ui_passed_but_data_wrong: uiPassedButDataWrong, details: results };
  };
  const noKb = await gradeLive(path.join(state.outRoot, 'no-kb/data'), state.urlNo, 'helium-no-kb', false);
  const withKb = await gradeLive(path.join(state.outRoot, 'with-kb/data'), state.urlWith, 'helium-with-kb', true);
  const cmp = {
    model: 'gemini-helium-low',
    harness: 'antigravity-subagent',
    no_kb: noKb,
    with_kb: withKb,
    kb_lift_pct: round1(withKb.completion_rate_pct - noKb.completion_rate_pct),
  };
  fs.writeFileSync(path.join(state.outRoot, 'comparison.json'), JSON.stringify(cmp, null, 2));
  console.log(JSON.stringify(cmp, null, 2));
}
