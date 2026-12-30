#!/usr/bin/env node
// Pure Node.js stdlib QA deliverable exporter: produces human-readable 14-column Excel (.xlsx),
// Markdown summary (测试简报.md), and Bug list (Bug清单.md) from autoskill.db.
// Zero npm dependencies. Strips technical selectors (CSS/XPath/testid/@ref) from human-facing columns.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync } from 'node:zlib';

const HEADERS = [
  '用例编号',
  '所属模块',
  '功能点',
  '测试类型',
  '用例标题',
  '优先级',
  '前置条件',
  '测试数据',
  '操作步骤',
  '预期结果',
  '实际结果',
  '执行状态',
  '备注',
  '关联缺陷',
];

const COL_WIDTHS = [16, 14, 18, 14, 34, 8, 28, 26, 48, 36, 36, 10, 26, 14];

// ---------- Pure-stdlib CRC32 + ZIP (for valid OpenXML .xlsx) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(raw);
    const comp = deflateRawSync(raw);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, comp);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colLetter(idx) {
  let s = '';
  let n = idx + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function buildXlsx(sheetName, headers, rows) {
  const safeSheet = xmlEsc(sheetName.slice(0, 31));
  const lastCol = colLetter(headers.length - 1);
  const lastRow = rows.length + 1;

  const colsXml = COL_WIDTHS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');

  const cellXml = (rIdx, cIdx, val, styleIdx) => {
    const ref = `${colLetter(cIdx)}${rIdx}`;
    return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`;
  };

  let sheetRows = `<row r="1" ht="26" customHeight="1">${headers.map((h, i) => cellXml(1, i, h, 1)).join('')}</row>`;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rNum = i + 2;
    const status = String(r[11] || '');
    const statusStyle = status === '通过' ? 3 : status === '失败' ? 4 : status === '阻塞' ? 5 : 2;
    const maxLines = Math.max(1, ...r.map((v) => String(v ?? '').split('\n').length));
    const ht = Math.min(260, Math.max(20, maxLines * 14 + 6));
    const cells = r.map((v, c) => cellXml(rNum, c, v, c === 11 ? statusStyle : 2)).join('');
    sheetRows += `<row r="${rNum}" ht="${ht}" customHeight="1">${cells}</row>`;
  }

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <cols>${colsXml}</cols>
  <sheetData>${sheetRows}</sheetData>
  <autoFilter ref="A1:${lastCol}${lastRow}"/>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="5">
    <font><sz val="10"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF166534"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF991B1B"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF92400E"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD1D5DB"/></left>
      <right style="thin"><color rgb="FFD1D5DB"/></right>
      <top style="thin"><color rgb="FFD1D5DB"/></top>
      <bottom style="thin"><color rgb="FFD1D5DB"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellXfs count="6">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
  </cellXfs>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}

// ---------- Human-readable prose sanitizer (ZERO xpath/css/testid/@ref/secrets) ----------
const SECRET_PATTERNS = [
  /\{\{SECRET:[^}\r\n]*(?:\}\}|$)/g,
  /\$\{ENV:[^}\r\n]*(?:\}|$)/g,
  /\$\{TOTP:[^}\r\n]*(?:\}|$)/g,
  /Bearer\s+[^\s"'`,;&)\]}\\]+/gi,
  /Authorization:\s*Basic\s+[^\s"'`,;&)\]}\\]+/gi,
  /(?:^|[\s:"'`,;(\[{=])Basic\s+[^\s"'`,;&)\]}\\]+/g,
  /(Set-Cookie|Cookie):\s*[^\r\n"'}\]]+/gi,
  /(X-API-Key):\s*[^\s"'`,;&)\]}\\]+/gi,
  /\b(client_secret|password|passwd|pwd|api_key|apikey|x-api-key|x_api_key|access_token|refresh_token|token|secret)=([^\s"'`,;&)\]}\\]+)/gi,
  /"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)"\s*:\s*"(?:\\.|[^"\\])*"/gi,
  /"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)"\s*:\s*([^\s"',}\])]+)/gi,
  /\\"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)\\"\s*:\s*\\"(?:\\\\.|\\(?!\\")|[^\\])*\\"/gi,
];

function scrubSecrets(s) {
  let out = String(s ?? '');
  out = out.replace(/\{\{SECRET:[^}\r\n]*(?:\}\}|$)/gm, '[已脱敏]');
  out = out.replace(/\$\{ENV:[^}\r\n]*(?:\}|$)/gm, '[已脱敏]');
  out = out.replace(/\$\{TOTP:[^}\r\n]*(?:\}|$)/gm, '[已脱敏]');
  out = out.replace(/Bearer\s+[^\s"'`,;&)\]}\\]+/gi, 'Bearer [已脱敏]');
  out = out.replace(/Authorization:\s*Basic\s+[^\s"'`,;&)\]}\\]+/gi, 'Authorization: Basic [已脱敏]');
  out = out.replace(/(^|[\s:"'`,;(\[{=])Basic\s+(?!\[已脱敏\])[^\s"'`,;&)\]}\\]+/g, '$1Basic [已脱敏]');
  out = out.replace(/(Set-Cookie|Cookie):\s*[^\r\n"'}\]]+/gi, '$1: [已脱敏]');
  out = out.replace(/(X-API-Key):\s*[^\s"'`,;&)\]}\\]+/gi, '$1: [已脱敏]');
  out = out.replace(/\b(client_secret|password|passwd|pwd|api_key|apikey|x-api-key|x_api_key|access_token|refresh_token|token|secret)=([^\s"'`,;&)\]}\\]+)/gi, '$1=[已脱敏]');
  out = out.replace(/"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"[已脱敏]"');
  out = out.replace(/"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)"\s*:\s*([^\s"',}\])]+)/gi, (m, k, v) => (v.startsWith('"') ? m : `"${k}":[已脱敏]`));
  out = out.replace(/\\"(password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie)\\"\s*:\s*\\"(?:\\(?!\\")|[^\\\r\n])*\\"/gi, '\\"$1\\":\\"[已脱敏]\\"');
  return out;
}

function stripTechnicalLocators(s) {
  return scrubSecrets(s)
    .split('\n')
    .map((line) => line
      .replace(/\b(?:css|xpath|testid|ref|role|label|placeholder|text)\s*=\s*[^\s）)；;:,，]+/gi, '')
      .replace(/\/\/[\w*@\[\]='"\-().:\s/]+/g, (m) => (m.startsWith('//') && !m.startsWith('///') ? '' : m))
      .replace(/\[data-testid=["']?[^\]"']+["']?\]/gi, '')
      .replace(/@[ef]\d+[a-z]*\d*/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim())
    .filter(Boolean)
    .join('\n');
}

const KNOWN_LABELS = [
  ['addr-detail', '详细地址'],
  ['addr-name', '收件人'],
  ['addr-phone', '手机号'],
  ['addr-region', '省市区'],
  ['back-to-products', '返回商品列表'],
  ['reset-filter', '重置筛选'],
  ['search-input', '搜索框'],
  ['search-btn', '搜索按钮'],
  ['category-select', '分类筛选'],
  ['sort-select', '排序方式'],
  ['product-grid', '商品列表'],
  ['products-empty', '空结果提示'],
  ['product-detail-page', '商品详情页'],
  ['view-detail', '查看详情'],
  ['detail-price', '商品价格'],
  ['detail-name', '商品名称'],
  ['detail-qty', '购买数量'],
  ['captcha-refresh', '刷新验证码'],
  ['captcha-img', '验证码图片'],
  ['captcha-input', '验证码输入框'],
  ['login-username', '用户名'],
  ['login-password', '密码'],
  ['login-submit', '登录按钮'],
  ['login-error', '登录错误提示'],
  ['login-page', '登录页'],
  ['nav-cart', '购物车'],
  ['nav-products', '商品列表'],
  ['add-to-cart', '加入购物车'],
  ['username', '用户名'],
  ['email', '邮箱'],
  ['password', '密码'],
  ['captcha', '验证码'],
  ['search', '搜索框'],
  ['qty', '数量'],
  ['quantity', '数量'],
  ['coupon', '优惠券码'],
  ['address', '收货地址'],
  ['submit', '提交'],
  ['login', '登录'],
  ['logout', '退出登录'],
  ['save', '保存'],
  ['cancel', '取消'],
  ['delete', '删除'],
  ['confirm', '确认'],
  ['checkout', '去结算'],
  ['cart', '购物车'],
];

function humanizeTarget(by, target, controlMap) {
  const raw = String(target ?? '').trim();
  if (!raw) return '当前页面';
  if (controlMap && controlMap.has(raw)) {
    const lbl = controlMap.get(raw);
    if (lbl) return `「${lbl}」`;
  }
  if (by === 'text' || by === 'label' || by === 'placeholder' || by === 'role') {
    const clean = stripTechnicalLocators(raw).replace(/^button:/i, '').replace(/^link:/i, '').trim();
    if (clean) return `「${clean}」`;
  }
  const token = raw
    .replace(/^#/, '')
    .replace(/.*data-testid=['"]?([^'"\]]+).*/i, '$1')
    .replace(/.*name=['"]?([^'"\]]+).*/i, '$1')
    .replace(/.*placeholder=['"]?([^'"\]]+).*/i, '$1')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[.#>:=+~*(),/'"]/g, ' ')
    .trim()
    .toLowerCase();
  for (const [k, zh] of KNOWN_LABELS) {
    if (token.includes(k)) return `「${zh}」`;
  }
  const simple = token.split(/\s+/).filter((w) => /^[a-z0-9_-]{2,24}$/i.test(w)).slice(-1)[0];
  if (simple) {
    return `「${simple.replace(/[-_]+/g, ' ')}」`;
  }
  return '对应控件';
}

function humanizeStep(step, idx, controlMap) {
  const act = String(step.action ?? '').toLowerCase();
  if (step.label?.trim()) return `${idx + 1}. ${scrubSecrets(step.label.trim())}`;
  const val = scrubSecrets(step.value ?? '');
  const who = humanizeTarget(step.by, step.target, controlMap);
  if (act === 'goto') {
    try {
      const u = new URL(val);
      return `${idx + 1}. 打开页面 ${u.pathname === '/' ? '首页' : u.pathname}`;
    } catch {
      return `${idx + 1}. 打开目标页面`;
    }
  }
  if (act === 'reload') return `${idx + 1}. 刷新当前页面`;
  if (act === 'screenshot') return `${idx + 1}. 保存目标区域截图`;
  if (act === 'click') return `${idx + 1}. 点击${who}`;
  if (act === 'fill') {
    const displayVal = /\$\{ENV:[^}]+\}/.test(val) ? '对应测试凭据（由环境变量注入）' : `“${val}”`;
    return `${idx + 1}. 在${who}输入 ${displayVal}`;
  }
  if (act === 'select') return `${idx + 1}. 在${who}选择“${val}”`;
  if (act === 'assert_visible') return `${idx + 1}. 确认${who}正常显示`;
  if (act === 'assert_text') return `${idx + 1}. 校验${who}包含文字“${val}”`;
  if (act === 'setup') return `${idx + 1}. 初始化变量「${scrubSecrets(step.target || '')}」`;
  if (act === 'switch_role') return `${idx + 1}. 切换角色「${val || '默认角色'}」`;
  if (act === 'extract_var') return `${idx + 1}. 从${who}提取变量「${val || '变量'}」`;
  if (act === 'bounded_branch') return `${idx + 1}. 执行有界条件分支`;
  if (act === 'cleanup') return `${idx + 1}. 注册清理步骤${who === '当前页面' ? '' : `（${who}）`}`;
  if (act === 'cleanup_exec') return `${idx + 1}. 执行清理操作`;
  return `${idx + 1}. 执行操作 ${act}`;
}

function humanizeExpected(rec) {
  if (!rec || !Array.isArray(rec.steps)) return '页面与业务状态符合预期';
  const asserts = rec.steps.filter((s) => s.action === 'assert_visible' || s.action === 'assert_text');
  if (!asserts.length) return '页面加载正常，无报错';
  return asserts.slice(-3).map((s) => {
    if (s.action === 'assert_text') return `页面显示“${scrubSecrets(s.value)}”`;
    return '目标区域正常可见';
  }).join('；');
}

function humanizeReason(reason) {
  if (!reason) return '执行结果与预期一致';
  // Remove raw selectors/xpath/css= from failure reasons shown to QA teammates
  const clean = String(reason)
    .replace(/\([^)]*(?:css|xpath|testid|#|\[)[^)]*\)/gi, '')
    .replace(/step\s+(\d+)/i, '第 $1 步')
    .replace('assert_text_failed', '文字校验未通过')
    .replace('assert_visible_failed', '元素未正常显示')
    .replace('step_click_failed', '点击操作失败')
    .replace('step_fill_failed', '输入操作失败')
    .replace('api_status_mismatch', '接口状态码不符')
    .replace('api_body_missing_expected', '接口响应缺少预期内容')
    .replace('api_json_assertion_failed', '接口字段值校验不符')
    .replace('playwright_cli_timeout', '操作超时')
    .replace('replay_timeout', '校验超时');
  return stripTechnicalLocators(clean);
}

function resolveTestType(cm, c) {
  const explicit = cm?.test_type ?? c?.test_type;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return 'unspecified';
}

function statusZh(st) {
  if (st === 'passed') return '通过';
  if (st === 'failed') return '失败';
  if (st === 'blocked') return '阻塞';
  return '未执行';
}

function verdictZh(verdict) {
  const v = String(verdict || '').trim().toLowerCase();
  if (v === 'pass' || v === 'passed') return '通过';
  if (v === 'fail' || v === 'failed') return '失败';
  if (v === 'blocked') return '阻塞';
  if (v === 'stale_evidence') return '证据过期';
  if (v === 'unverified') return '未验证';
  if (v === 'not_run' || v === 'unrun') return '未执行';
  return '';
}

function parseArgs(argv) {
  const flags = { viewJsonPath: null, outDirArg: null, metaPath: null, stdoutXlsx: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--view-json') {
      flags.viewJsonPath = argv[++i] || null;
    } else if (arg.startsWith('--view-json=')) {
      flags.viewJsonPath = arg.slice('--view-json='.length) || null;
    } else if (arg === '--stdout-xlsx') {
      flags.stdoutXlsx = true;
    } else if (arg === '--out-dir') {
      flags.outDirArg = argv[++i] || null;
    } else if (arg.startsWith('--out-dir=')) {
      flags.outDirArg = arg.slice('--out-dir='.length) || null;
    } else if (arg === '--meta') {
      flags.metaPath = argv[++i] || null;
    } else if (arg.startsWith('--meta=')) {
      flags.metaPath = arg.slice('--meta='.length) || null;
    } else {
      positional.push(arg);
    }
  }
  return { ...flags, positional };
}

// ---------- Main ----------
const args = parseArgs(process.argv.slice(2));
let dataDir = null;
let projectId = null;
let outDirArg = args.outDirArg;
let metaPath = args.metaPath;
let streamXlsx = args.stdoutXlsx;
let state;
let precomputedSummary = null;

let precomputedItemsByCase = new Map();

if (args.viewJsonPath) {
  const rawText = args.viewJsonPath === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(args.viewJsonPath, 'utf8');
  const raw = JSON.parse(rawText);
  precomputedSummary = raw && typeof raw.summary === 'object' && raw.summary !== null ? raw.summary : null;
  if (Array.isArray(raw?.items)) {
    for (const it of raw.items) {
      if (it && typeof it.case_id === 'string' && it.case_id.trim()) {
        precomputedItemsByCase.set(it.case_id.trim(), it);
      }
    }
  }
  if (raw.project && !Array.isArray(raw.projects)) {
    state = {
      projects: [raw.project],
      cases: raw.cases || [],
      recordings: raw.recordings || [],
      runs: raw.runs || [],
      run_steps: raw.run_steps || [],
      inventory: raw.inventory || [],
      knowledge: raw.knowledge || [],
    };
  } else {
    state = raw;
  }
  projectId = args.positional[0] || state.projects?.[0]?.id || null;
  if (!outDirArg && args.positional[1]) outDirArg = args.positional[1];
  if (!metaPath && args.positional[2]) metaPath = args.positional[2];
  if (!projectId) {
    console.log(JSON.stringify({ ok: false, error: 'project_id_missing' }));
    process.exit(2);
  }
} else {
  [dataDir, projectId] = args.positional;
  if (!outDirArg) outDirArg = args.positional[2] || null;
  if (!metaPath) metaPath = args.positional[3] || null;
  if (outDirArg === '--stdout-xlsx') {
    streamXlsx = true;
    outDirArg = null;
  }
  if (!dataDir || !projectId) {
    console.log(JSON.stringify({ ok: false, error: 'usage: export-report.mjs <data_dir> <project_id> [out_dir] [meta.json] | --view-json <path> [project_id] [out_dir] [meta.json]' }));
    process.exit(2);
  }
  const dbPath = join(dataDir, 'autoskill.db');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const hasTable = (name) => Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name)
    );
    const safeJsonParse = (raw, fallback) => {
      try {
        return raw ? JSON.parse(String(raw)) : fallback;
      } catch {
        return fallback;
      }
    };
    const uvRow = db.prepare('PRAGMA user_version').get();
    const uv = Number(uvRow?.user_version || 0);
    if ((!hasTable('autoskill_projects') && hasTable('autoskill_kv')) || (uv !== 0 && uv !== 4)) {
      console.log(JSON.stringify({ ok: false, error: uv > 4 ? 'future_schema_version' : 'schema_v4_required', user_version: uv }));
      process.exit(3);
    }
    const revRow = hasTable('autoskill_revisions')
      ? db.prepare('SELECT revision FROM autoskill_revisions WHERE id = 1').get()
      : null;
    const setRow = hasTable('autoskill_settings')
      ? db.prepare('SELECT * FROM autoskill_settings WHERE id = 1').get()
      : null;
    const settings = setRow ? {
      theme: String(setRow.theme || 'system'),
      browser: String(setRow.browser || 'system'),
      loopback_only: Boolean(setRow.loopback_only),
      default_timeout_ms: Number(setRow.default_timeout_ms || 30000),
      runner: String(setRow.runner || 'agent-browser'),
      headed: Boolean(setRow.headed),
      sync_dir: String(setRow.sync_dir || ''),
      error_dir: String(setRow.error_dir || ''),
      dsh_compaction: {
        enabled: Boolean(setRow.dsh_compaction_enabled),
        tier: String(setRow.dsh_compaction_tier || '128k'),
      },
      jev: {
        enabled: Boolean(setRow.jev_enabled),
        url: String(setRow.jev_url || ''),
        model: String(setRow.jev_model || ''),
        auto: Boolean(setRow.jev_auto),
        configured: Boolean(setRow.jev_configured),
      },
    } : {};

    const envsByProj = new Map();
    if (hasTable('autoskill_project_envs')) {
      for (const r of db.prepare('SELECT * FROM autoskill_project_envs ORDER BY project_id ASC, ord ASC').all()) {
        const pid = String(r.project_id);
        if (!envsByProj.has(pid)) envsByProj.set(pid, []);
        envsByProj.get(pid).push({
          id: String(r.id),
          name: String(r.name),
          base_url: String(r.base_url || ''),
          is_default: Boolean(r.is_default),
          login_required: Boolean(r.login_required),
          account_ids: r.account_ids_csv ? String(r.account_ids_csv).split(',').filter(Boolean) : [],
          default_account_id: String(r.default_account_id || ''),
        });
      }
    }
    const acctsByProj = new Map();
    if (hasTable('autoskill_project_accounts')) {
      for (const r of db.prepare('SELECT * FROM autoskill_project_accounts ORDER BY project_id ASC, ord ASC').all()) {
        const pid = String(r.project_id);
        if (!acctsByProj.has(pid)) acctsByProj.set(pid, []);
        acctsByProj.get(pid).push({
          id: String(r.id),
          label: String(r.label || ''),
          username: String(r.username || ''),
        });
      }
    }
    const projects = hasTable('autoskill_projects')
      ? db.prepare('SELECT id, name, base_url, active_environment_id, active_account_id, created_at_ms FROM autoskill_projects ORDER BY id ASC').all().map((r) => ({
          id: String(r.id),
          name: String(r.name),
          base_url: String(r.base_url || ''),
          active_environment_id: String(r.active_environment_id || ''),
          active_account_id: String(r.active_account_id || ''),
          environments: envsByProj.get(String(r.id)) || [],
          accounts: acctsByProj.get(String(r.id)) || [],
        }))
      : [];

    const apiSpecMap = new Map();
    if (hasTable('autoskill_case_api_specs')) {
      for (const r of db.prepare('SELECT * FROM autoskill_case_api_specs WHERE project_id = ?').all(projectId)) {
        apiSpecMap.set(`${r.project_id}\0${r.case_id}`, {
          method: String(r.method || 'GET'),
          url: String(r.url || ''),
          path: String(r.path || ''),
          headers: safeJsonParse(r.headers_json, []),
          body: String(r.body || ''),
          expect_status: Number(r.expect_status ?? 200),
          expect_contains: safeJsonParse(r.expect_contains_json, []),
          expect_json_key: String(r.expect_json_key || ''),
          expect_json_value: String(r.expect_json_value || ''),
        });
      }
    }
    const cases = hasTable('autoskill_cases')
      ? db.prepare('SELECT * FROM autoskill_cases WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => {
          const item = {
            id: String(r.id),
            project_id: String(r.project_id),
            title: String(r.title || ''),
            kind: String(r.kind || 'ui'),
            oracle_status: Number(r.oracle_status ?? 200),
            json_checks: Number(r.json_checks ?? 0),
            side_effects: Number(r.side_effects ?? 0),
            folder_id: String(r.folder_id || ''),
            case_version: String(r.case_version || ''),
          };
          const spec = apiSpecMap.get(`${r.project_id}\0${r.id}`);
          if (spec) item.api = spec;
          else if (r.has_api) {
            item.api = {
              method: String(r.api_method || 'GET'),
              url: String(r.api_url || ''),
              path: String(r.api_path || ''),
              expect_status: Number(r.oracle_status ?? 200),
              expect_contains: [],
            };
          }
          return item;
        })
      : [];

    const runs = hasTable('autoskill_runs')
      ? db.prepare('SELECT * FROM autoskill_runs WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => {
          const recId = String(r.recording_id || '');
          const recVer = String(r.recording_version || '');
          const scheme = String(r.version_scheme || '');
          const obj = {
            id: String(r.id),
            project_id: String(r.project_id),
            case_id: String(r.case_id),
            case_version: String(r.case_version || ''),
            recording_version: recVer,
            api_version: String(r.api_version || ''),
            config_version: String(r.config_version || ''),
            version_scheme: scheme,
            status: String(r.status || ''),
            reason: String(r.reason || ''),
            kind: String(r.kind || 'ui'),
            completed_steps: Number(r.completed_steps || 0),
            report_exported: Boolean(r.report_exported),
            created_at: String(r.created_at || ''),
            created_at_ms: Number(r.created_at_ms || 0),
          };
          // Preserve unlinked semantics for non-canonical DB rows that have no recording_id.
          if (recId || scheme || recVer) obj.recording_id = recId;
          return obj;
        })
      : [];

    const recStepsMap = new Map();
    if (hasTable('autoskill_recording_steps')) {
      for (const s of db.prepare('SELECT recording_id, step_index, label, action, by_kind, target, value FROM autoskill_recording_steps ORDER BY recording_id ASC, step_index ASC').all()) {
        const rid = String(s.recording_id);
        if (!recStepsMap.has(rid)) recStepsMap.set(rid, []);
        recStepsMap.get(rid).push({
          label: String(s.label || ''),
          action: String(s.action || ''),
          by: String(s.by_kind || ''),
          target: String(s.target || ''),
          value: String(s.value || ''),
        });
      }
    }
    const recScriptsMap = new Map();
    if (hasTable('autoskill_recording_scripts')) {
      for (const s of db.prepare('SELECT recording_id, generated_script FROM autoskill_recording_scripts').all()) {
        recScriptsMap.set(String(s.recording_id), String(s.generated_script || ''));
      }
    }
    const recordings = hasTable('autoskill_recordings')
      ? db.prepare('SELECT * FROM autoskill_recordings WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => ({
          id: String(r.id),
          project_id: String(r.project_id),
          case_id: String(r.case_id || ''),
          title: String(r.title || ''),
          status: String(r.status || ''),
          browser_session: String(r.browser_session || ''),
          activity_revision: Number(r.activity_revision || 0),
          steps: recStepsMap.get(String(r.id)) || [],
          generated_script: recScriptsMap.get(String(r.id)) || '',
        }))
      : [];

    const kbBodyMap = new Map();
    if (hasTable('autoskill_knowledge_bodies')) {
      for (const b of db.prepare('SELECT id, content FROM autoskill_knowledge_bodies').all()) {
        kbBodyMap.set(String(b.id), String(b.content || ''));
      }
    }
    const knowledge = hasTable('autoskill_knowledge')
      ? db.prepare('SELECT * FROM autoskill_knowledge WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => ({
          id: String(r.id),
          project_id: String(r.project_id || ''),
          category: String(r.category || 'general'),
          title: String(r.title || ''),
          content: kbBodyMap.get(String(r.id)) || '',
        }))
      : [];

    const invCtrlMap = new Map();
    if (hasTable('autoskill_inventory_controls')) {
      for (const c of db.prepare('SELECT * FROM autoskill_inventory_controls WHERE project_id = ? ORDER BY page_id ASC, control_index ASC').all(projectId)) {
        const key = `${c.project_id}\0${c.page_id}`;
        if (!invCtrlMap.has(key)) invCtrlMap.set(key, []);
        invCtrlMap.get(key).push({
          id: String(c.control_id || ''),
          tag: String(c.tag || ''),
          role: String(c.role || ''),
          type: String(c.input_type || ''),
          kind: String(c.control_kind || ''),
          label: String(c.label || ''),
          field: String(c.field || ''),
          selector: String(c.selector || ''),
          frame_path: safeJsonParse(c.frame_path_json, []),
          shadow_path: safeJsonParse(c.shadow_path_json, []),
          source: String(c.source || ''),
          constraints: String(c.constraints_json || ''),
        });
      }
    }
    const inventory = hasTable('autoskill_inventory')
      ? db.prepare('SELECT * FROM autoskill_inventory WHERE project_id = ? ORDER BY page_id ASC').all(projectId).map((r) => ({
          project_id: String(r.project_id),
          snapshot: {
            page_id: String(r.page_id || ''),
            url: String(r.url || ''),
            title: String(r.title || ''),
            controls: invCtrlMap.get(`${r.project_id}\0${r.page_id}`) || [],
          },
        }))
      : [];

    const folders = hasTable('autoskill_folders')
      ? db.prepare('SELECT id, project_id, name, parent_id FROM autoskill_folders WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => ({
          id: String(r.id),
          project_id: String(r.project_id),
          name: String(r.name || ''),
          parent_id: String(r.parent_id || ''),
        }))
      : [];

    const taskCaseMap = new Map();
    if (hasTable('autoskill_task_cases')) {
      for (const tc of db.prepare('SELECT task_id, case_id FROM autoskill_task_cases ORDER BY task_id ASC, ord ASC').all()) {
        const tid = String(tc.task_id);
        if (!taskCaseMap.has(tid)) taskCaseMap.set(tid, []);
        taskCaseMap.get(tid).push(String(tc.case_id));
      }
    }
    const tasks = hasTable('autoskill_tasks')
      ? db.prepare('SELECT * FROM autoskill_tasks WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map((r) => ({
          id: String(r.id),
          project_id: String(r.project_id),
          title: String(r.title || ''),
          environment_id: String(r.environment_id || ''),
          account_id: String(r.account_id || ''),
          headed: Boolean(r.headed),
          enabled: Boolean(r.enabled),
          case_ids: taskCaseMap.get(String(r.id)) || [],
          rule: {
            kind: String(r.rule_kind || 'manual'),
            minutes: Number(r.rule_minutes || 0),
            time: String(r.rule_time || ''),
            days: r.rule_days_csv ? String(r.rule_days_csv).split(',').filter(Boolean).map(Number) : [],
            timezone: String(r.rule_timezone || 'Asia/Shanghai'),
            at: String(r.rule_at || ''),
          },
          rule_text: String(r.rule_text || ''),
          next_due: String(r.next_due || ''),
          last_status: String(r.last_status || ''),
          last_run_id: String(r.last_run_id || ''),
          last_finished: String(r.last_finished || ''),
          revision: Number(r.revision || 1),
        }))
      : [];

    const secrets = hasTable('autoskill_secrets')
      ? db.prepare('SELECT project_id, name, kind, description, updated_at, has_value FROM autoskill_secrets WHERE project_id = ? ORDER BY name ASC').all(projectId).map((r) => ({
          project_id: String(r.project_id || ''),
          name: String(r.name),
          kind: String(r.kind || 'env'),
          description: String(r.description || ''),
          updated_at: String(r.updated_at || ''),
          has_value: Boolean(r.has_value),
        }))
      : [];

    const loads = hasTable('autoskill_loads')
      ? db.prepare('SELECT * FROM autoskill_loads WHERE project_id = ? ORDER BY seq ASC').all(projectId).map((r) => ({
          id: String(r.id),
          project_id: String(r.project_id),
          case_id: String(r.case_id),
          requests: Number(r.requests || 0),
          concurrency: Number(r.concurrency || 0),
          passed: Number(r.passed || 0),
          failed: Number(r.failed || 0),
          elapsed_ms: Number(r.elapsed_ms || 0),
          mean_us: Number(r.mean_us || 0),
          p95_us: Number(r.p95_us || 0),
          max_us: Number(r.max_us || 0),
          first_error: String(r.first_error || ''),
        }))
      : [];

    const readRunSteps = () => {
      if (!hasTable('autoskill_run_steps')) return [];
      try {
        return db.prepare(
          'SELECT run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at FROM autoskill_run_steps ORDER BY run_id ASC, step_index ASC'
        ).all();
      } catch {
        return [];
      }
    };
    state = {
      revision: revRow ? Number(revRow.revision) : 0,
      settings,
      projects,
      cases,
      runs,
      run_steps: readRunSteps(),
      knowledge,
      recordings,
      inventory,
      folders,
      tasks,
      secrets,
      loads,
      _source_format: 'v4',
    };
  } finally {
    db.close();
  }
}

const outDir = outDirArg || (dataDir ? join(dataDir, 'reports', projectId) : join(process.cwd(), 'reports', projectId));

const project = (state.projects || []).find((p) => p.id === projectId);
if (!project) {
  console.log(JSON.stringify({ ok: false, error: 'project_not_found', project_id: projectId }));
  process.exit(3);
}

const meta = metaPath ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
const caseMetaMap = new Map();
for (const m of (meta.cases || [])) caseMetaMap.set(m.id, m);

// Build friendly control label lookup from inventory
const controlMap = new Map();
for (const inv of (state.inventory || [])) {
  if (inv.project_id && inv.project_id !== projectId) continue;
  for (const ctrl of (inv.snapshot?.controls || [])) {
    const lbl = stripTechnicalLocators(ctrl.label || '');
    if (lbl && ctrl.selector) controlMap.set(ctrl.selector, lbl);
    if (lbl && ctrl.field) controlMap.set(`[name="${ctrl.field}"]`, lbl);
  }
}

const cases = (state.cases || []).filter((c) => !c.project_id || c.project_id === projectId);
const recordings = (state.recordings || []).filter((r) => !r.project_id || r.project_id === projectId);
const runs = (state.runs || []).filter((r) => !r.project_id || r.project_id === projectId);
const kbItems = (state.knowledge || []).filter((k) => !k.project_id || k.project_id === projectId);

const latestRec = (cid) => {
  for (let i = recordings.length - 1; i >= 0; i--) {
    if (recordings[i].case_id === cid && recordings[i].status === 'finalized') return recordings[i];
  }
  return null;
};
const latestRun = (cid) => {
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].case_id === cid) return runs[i];
  }
  return null;
};

const xlsxRows = [];
const bugs = [];
const locatorIssues = [];
const reportedRuns = [];
let passCount = 0;
let failCount = 0;
let blockedCount = 0;
let unrunCount = 0;
let unverifiedCount = 0;
let totalUiSteps = 0;

cases.forEach((c, idx) => {
  const cm = caseMetaMap.get(c.id) || {};
  const preItem = precomputedItemsByCase.get(c.id) || null;
  const effVerdictRaw = preItem && typeof preItem.verdict === 'string' && preItem.verdict.trim()
    ? preItem.verdict.trim()
    : (args.viewJsonPath && typeof c.verdict === 'string' && c.verdict.trim() ? c.verdict.trim() : '');
  const effEvidenceStatus = preItem && typeof preItem.evidence_status === 'string' && preItem.evidence_status.trim()
    ? preItem.evidence_status.trim()
    : (typeof c.evidence_status === 'string' ? c.evidence_status.trim() : '');
  const effMatchedRunId = preItem && typeof preItem.matched_run_id === 'string'
    ? preItem.matched_run_id.trim()
    : (typeof c.matched_run_id === 'string' ? c.matched_run_id.trim() : '');
  const hasPrecomputedVerdict = Boolean(args.viewJsonPath && effVerdictRaw);
  const rec = hasPrecomputedVerdict ? null : latestRec(c.id);
  const candidate = hasPrecomputedVerdict ? null : latestRun(c.id);
  let run = null;
  let st = '未执行';
  if (hasPrecomputedVerdict) {
    st = verdictZh(effVerdictRaw) || effVerdictRaw;
    if (effMatchedRunId && (effVerdictRaw === 'passed' || effVerdictRaw === 'failed')) {
      reportedRuns.push(effMatchedRunId);
    }
  } else {
    const candidateRecId = typeof candidate?.recording_id === 'string' ? candidate.recording_id.trim() : '';
    const hasValidRecId = candidateRecId.length > 0;
    const isApiCase = c.kind === 'api';
    const isBlockedRun = String(candidate?.status || '').toLowerCase() === 'blocked';
    const isBlockedUnrecorded = isBlockedRun && !hasValidRecId;
    // API cases and unrecorded blocked runs do not require a UI recording_id.
    // UI passed/failed/blocked runs WITH a recording_id MUST match the finalized recording_id.
    run = !candidate
      ? null
      : (isApiCase || isBlockedUnrecorded)
        ? candidate
        : hasValidRecId
          ? (rec && candidateRecId === rec.id ? candidate : null)
          : (!args.viewJsonPath && candidate.recording_id === undefined ? candidate : null);
    if (run && (hasValidRecId || isApiCase) && ['passed', 'failed'].includes(run.status)) reportedRuns.push(run.id);
    st = run ? statusZh(run.status) : '未执行';
  }
  if (st === '通过') passCount++;
  else if (st === '失败') failCount++;
  else if (st === '阻塞') blockedCount++;
  else if (st === '未验证' || st === '证据过期') unverifiedCount++;
  else unrunCount++;

  if (rec) totalUiSteps += rec.steps.length;

  let stepsText = cm.steps || '';
  let expectedText = cm.expected || '';
  let testData = cm.test_data || '';
  if (!stepsText) {
    if (c.kind === 'api' && c.api) {
      const apiPath = (() => {
        try { return new URL(c.api.url).pathname + new URL(c.api.url).search; } catch { return c.api.path || c.api.url; }
      })();
      const safeApiPath = scrubSecrets(apiPath);
      stepsText = `1. 发送 ${c.api.method} 请求至 ${safeApiPath}\n2. 检查响应状态码及业务字段`;
      const checks = [`状态码为 ${c.api.expect_status}`];
      if ((c.api.expect_contains || []).length) checks.push(`响应包含「${scrubSecrets(c.api.expect_contains.join('、'))}」`);
      if (c.api.expect_json_key) checks.push(`字段「${scrubSecrets(c.api.expect_json_key)}」等于「${scrubSecrets(c.api.expect_json_value)}」`);
      expectedText = expectedText || checks.join('；');
      testData = testData || (c.api.body ? scrubSecrets(c.api.body).slice(0, 120) : '无请求体');
    } else if (rec) {
      stepsText = rec.steps.map((s, si) => humanizeStep(s, si, controlMap)).join('\n');
      expectedText = expectedText || humanizeExpected(rec);
    } else {
      stepsText = '按用例描述执行对应业务操作';
      expectedText = expectedText || '功能与数据符合预期';
    }
  }

  const rawReason = scrubSecrets(String(preItem?.reason ?? run?.reason ?? c.reason ?? ''));
  const isLocatorIssue = /^(iframe_context_timeout|locator_not_found|replay_timeout|playwright_cli_|agent_browser_)/.test(rawReason);
  let bugId = scrubSecrets(cm.bug_id || '');
  if (st === '失败' && !isLocatorIssue && !bugId) {
    bugId = `BUG-${String(bugs.length + 1).padStart(3, '0')}`;
  }
  const actualText = scrubSecrets(cm.actual || (c.actual ? String(c.actual) : (run ? humanizeReason(run.reason) : (hasPrecomputedVerdict ? (rawReason ? humanizeReason(rawReason) : st) : '尚未执行'))));
  const displayCaseId = scrubSecrets(cm.display_id || `TC-${String(idx + 1).padStart(3, '0')}`);
  const displayModule = scrubSecrets(cm.module || (c.kind === 'api' ? '核心接口' : '页面流程'));
  const displayFeature = scrubSecrets(cm.feature || stripTechnicalLocators(c.title).slice(0, 18));
  const displaySeverity = isLocatorIssue ? '脚本/定位' : scrubSecrets(cm.severity || '高');
  const displayPrecond = scrubSecrets(cm.precondition || `目标系统已可访问（${project.base_url}）`);
  if (st === '失败') {
    const entry = {
      id: isLocatorIssue ? `LOC-${String(locatorIssues.length + 1).padStart(3, '0')}` : bugId,
      caseId: displayCaseId,
      title: scrubSecrets(cm.bug_title || stripTechnicalLocators(c.title)),
      severity: displaySeverity,
      module: scrubSecrets(cm.module || (c.kind === 'api' ? '核心接口' : '核心流程')),
      steps: stripTechnicalLocators(stepsText),
      expected: stripTechnicalLocators(expectedText),
      actual: stripTechnicalLocators(actualText),
    };
    if (isLocatorIssue) locatorIssues.push(entry);
    else bugs.push(entry);
  }

  const evidenceNote = effEvidenceStatus ? `证据状态：${effEvidenceStatus}` : '';
  const defaultNote = [rec ? `共 ${rec.steps.length} 步自动校验` : '', evidenceNote].filter(Boolean).join(' · ');

  xlsxRows.push([
    displayCaseId,
    displayModule,
    displayFeature,
    resolveTestType(cm, c),
    stripTechnicalLocators(cm.title || c.title),
    cm.priority || (st === '失败' ? 'P0' : 'P1'),
    displayPrecond,
    stripTechnicalLocators(testData || '见操作步骤'),
    stripTechnicalLocators(stepsText),
    stripTechnicalLocators(expectedText),
    stripTechnicalLocators(actualText),
    st,
    stripTechnicalLocators(cm.note || defaultNote),
    bugId || (isLocatorIssue ? '定位器问题(非产品缺陷)' : ''),
  ]);
});

const xlsxPath = join(outDir, '测试用例.xlsx');
const summaryPath = join(outDir, '测试简报.md');
const bugPath = join(outDir, 'Bug清单.md');

const workbook = buildXlsx('测试用例', HEADERS, xlsxRows);
if (streamXlsx) {
  await new Promise((resolve, reject) => process.stdout.write(workbook.toString('base64'), err => err ? reject(err) : resolve()));
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });
writeFileSync(xlsxPath, workbook);

const finalCases = precomputedSummary?.total_cases ?? precomputedSummary?.cases ?? cases.length;
const finalPassed = precomputedSummary?.passed ?? passCount;
const finalFailed = precomputedSummary?.failed ?? failCount;
const finalBlocked = precomputedSummary?.blocked ?? blockedCount;
const finalUnverified = precomputedSummary?.unverified ?? unverifiedCount;
const finalUnrun = precomputedSummary?.unrun ?? unrunCount;
const finalTotalUiSteps = precomputedSummary?.total_ui_steps ?? totalUiSteps;
const finalBugs = precomputedSummary?.bugs ?? bugs.length;
const finalLocatorIssues = precomputedSummary?.locator_issues ?? locatorIssues.length;
const finalReportedRuns = Array.isArray(precomputedSummary?.reported_runs) ? precomputedSummary.reported_runs : reportedRuns;

const safeProjectName = scrubSecrets(project.name);
const safeProjectBaseUrl = scrubSecrets(project.base_url);

const runStepsAll = Array.isArray(state.run_steps) ? state.run_steps : [];
const runIdsForProject = new Set(runs.map((r) => r.id));
const projectRunSteps = runStepsAll.filter((s) => runIdsForProject.has(s.run_id));
const cleanupFailCount = projectRunSteps.filter((s) => s.error_code === 'cleanup_failed').length;
const stepTreeLines = projectRunSteps.slice(0, 200).map((s) => {
  const indent = Number(s.parent_step_index) >= 0 ? '  ' : '';
  const role = scrubSecrets(s.role || 'default');
  const act = scrubSecrets(s.action || '');
  const stTxt = scrubSecrets(s.status || '');
  const errTxt = s.error_code ? ` · ${scrubSecrets(s.error_code)}` : '';
  const evTxt = s.evidence_path ? ` · 证据:${scrubSecrets(s.evidence_path)}` : '';
  return `- ${indent}[${scrubSecrets(s.run_id)}#${s.step_index}] (${role}) ${act} → ${stTxt}${errTxt}${evTxt}`;
});
const stepTreeSection = projectRunSteps.length > 0
  ? `\n## 步骤执行树与角色轨迹（共 ${projectRunSteps.length} 条${cleanupFailCount > 0 ? `，cleanup_failed ${cleanupFailCount} 条` : ''}）\n\n${stepTreeLines.join('\n')}${projectRunSteps.length > 200 ? `\n- ...（其余 ${projectRunSteps.length - 200} 条已省略）` : ''}\n`
  : '';

const summaryMd = `# ${safeProjectName} 测试简报

- **目标地址**：${safeProjectBaseUrl}
- **用例总数**：${finalCases}（通过 **${finalPassed}** / 失败 **${finalFailed}** / 阻塞 **${finalBlocked}** / 待核实 **${finalUnverified}** / 未执行 **${finalUnrun}**）
- **UI 自动化总步数**：${finalTotalUiSteps} 步
- **产品缺陷候选数**：${finalBugs}
- **脚本/定位器问题（非产品缺陷）**：${finalLocatorIssues}
- **知识库沉淀条数**：${kbItems.length}
- **生成时间**：${new Date().toISOString()}

## 用例覆盖概览

| 编号 | 模块 | 测试类型 | 标题 | 状态 | 关联缺陷 |
| --- | --- | --- | --- | --- | --- |
${xlsxRows.map((r) => `| ${r[0]} | ${r[1]} | ${r[3]} | ${r[4]} | ${r[11]} | ${r[13] || '-'} |`).join('\n')}
${stepTreeSection}`;
writeFileSync(summaryPath, summaryMd, 'utf8');

const fmtEntry = (b) =>
  `## ${b.id}：${b.title}\n\n- **分类/级别**：${b.severity}\n- **所属模块**：${b.module}\n- **关联用例**：${b.caseId}\n- **复现步骤**：\n${b.steps.split('\n').map((l) => `  ${l}`).join('\n')}\n- **预期结果**：${b.expected}\n- **实际结果**：${b.actual}\n`;
const parts = [`# ${safeProjectName} Bug 清单\n`];
parts.push(bugs.length === 0
  ? `## 产品缺陷候选（0 条）\n\n本次执行未发现确认或疑似产品缺陷。\n`
  : `## 产品缺陷候选（${bugs.length} 条）\n\n` + bugs.map(fmtEntry).join('\n---\n\n'));
if (locatorIssues.length > 0) {
  parts.push(`\n---\n\n## 脚本/定位器问题 — 非产品缺陷（${locatorIssues.length} 条）\n\n` + locatorIssues.map(fmtEntry).join('\n---\n\n'));
}
writeFileSync(bugPath, parts.join('\n'), 'utf8');

console.log(JSON.stringify({
  ok: true,
  project_id: projectId,
  cases: finalCases,
  passed: finalPassed,
  failed: finalFailed,
  blocked: finalBlocked,
  unverified: finalUnverified,
  unrun: finalUnrun,
  total_ui_steps: finalTotalUiSteps,
  reported_runs: finalReportedRuns,
  bugs: finalBugs,
  locator_issues: finalLocatorIssues,
  source_format: state?._source_format || 'view_json',
  files: { xlsx: xlsxPath, summary: summaryPath, bugs: bugPath },
}));
