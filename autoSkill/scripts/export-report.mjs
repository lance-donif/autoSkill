#!/usr/bin/env node
// Pure Node.js stdlib QA deliverable exporter: produces 14-column Excel (.xlsx),
// Markdown summary (测试简报.md), and Bug list (Bug清单.md) from autoskill.db or --view-json.
// Zero npm dependencies. Strips technical selectors (CSS/XPath/testid/@ref) and secrets.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync } from 'node:zlib';

const HEADERS = [
  '用例编号', '所属模块', '功能点', '测试类型', '用例标题', '优先级', '前置条件',
  '测试数据', '操作步骤', '预期结果', '实际结果', '执行状态', '备注', '关联缺陷',
];
const COL_WIDTHS = [16, 14, 18, 14, 34, 8, 28, 26, 48, 36, 36, 10, 26, 14];
const SENSITIVE = 'password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|x-api-key|x_api_key|secret|client_secret|authorization|cookie|set-cookie';
const SECRET_JSON_RE = new RegExp(`"(?:${SENSITIVE})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`, 'gi');
const SECRET_BARE_RE = new RegExp(`"(?:${SENSITIVE})"\\s*:\\s*([^\\s"',}\\])]+)`, 'gi');
const SECRET_ESC_RE = new RegExp(`\\\\"(?:${SENSITIVE})\\\\"\\s*:\\s*\\\\"(?:\\\\(?!\\\\")|[^\\\\\\r\\n])*\\\\"`, 'gi');
const SECRET_KV_RE = new RegExp(`\\b(${SENSITIVE})=([^\\s"'\`,;&)\\]}\\\\]+)`, 'gi');
const LOCATOR_ISSUE_RE = /^(iframe_context_timeout|locator_not_found|replay_timeout|playwright_cli_|agent_browser_)/;
const XML_HDR = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const KNOWN_LABELS = {
  'addr-detail': '详细地址', 'addr-name': '收件人', 'addr-phone': '手机号', 'addr-region': '省市区',
  'back-to-products': '返回商品列表', 'reset-filter': '重置筛选', 'search-input': '搜索框', 'search-btn': '搜索按钮',
  'category-select': '分类筛选', 'sort-select': '排序方式', 'product-grid': '商品列表', 'products-empty': '空结果提示',
  'product-detail-page': '商品详情页', 'view-detail': '查看详情', 'detail-price': '商品价格', 'detail-name': '商品名称',
  'detail-qty': '购买数量', 'captcha-refresh': '刷新验证码', 'captcha-img': '验证码图片', 'captcha-input': '验证码输入框',
  'login-username': '用户名', 'login-password': '密码', 'login-submit': '登录按钮', 'login-error': '登录错误提示',
  'login-page': '登录页', 'nav-cart': '购物车', 'nav-products': '商品列表', 'add-to-cart': '加入购物车',
  username: '用户名', email: '邮箱', password: '密码', captcha: '验证码', search: '搜索框', qty: '数量',
  quantity: '数量', coupon: '优惠券码', address: '收货地址', submit: '提交', login: '登录', logout: '退出登录',
  save: '保存', cancel: '取消', delete: '删除', confirm: '确认', checkout: '去结算', cart: '购物车',
};
const REASON_MAP = {
  assert_text_failed: '文字校验未通过', assert_visible_failed: '元素未正常显示', step_click_failed: '点击操作失败',
  step_fill_failed: '输入操作失败', api_status_mismatch: '接口状态码不符', api_body_missing_expected: '接口响应缺少预期内容',
  api_json_assertion_failed: '接口字段值校验不符', playwright_cli_timeout: '操作超时', replay_timeout: '校验超时',
};

// ---------- Pure-stdlib CRC32 + ZIP + OpenXML .xlsx ----------
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const zipHdr = (sig, baseLen, writes, nb) => {
  const b = Buffer.alloc(baseLen + nb.length);
  b.writeUInt32LE(sig, 0);
  for (const [fn, val, off] of writes) b[fn](val, off);
  nb.copy(b, baseLen);
  return b;
};
function buildZip(entries) {
  const [locals, centrals] = [[], []];
  let offset = 0;
  for (const { name, data } of entries) {
    const nb = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const [crc, comp] = [crc32(raw), deflateRawSync(raw)];
    const common = [['writeUInt16LE', 20, 4], ['writeUInt16LE', 0x0800, 6], ['writeUInt16LE', 8, 8]];
    locals.push(zipHdr(0x04034b50, 30, [...common, ['writeUInt32LE', crc, 14], ['writeUInt32LE', comp.length, 18], ['writeUInt32LE', raw.length, 22], ['writeUInt16LE', nb.length, 26]], nb), comp);
    centrals.push(zipHdr(0x02014b50, 46, [['writeUInt16LE', 20, 4], ['writeUInt16LE', 20, 6], ['writeUInt16LE', 0x0800, 8], ['writeUInt16LE', 8, 10], ['writeUInt32LE', crc, 16], ['writeUInt32LE', comp.length, 20], ['writeUInt32LE', raw.length, 24], ['writeUInt16LE', nb.length, 28], ['writeUInt32LE', offset, 42]], nb));
    offset += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = zipHdr(0x06054b50, 22, [['writeUInt16LE', entries.length, 8], ['writeUInt16LE', entries.length, 10], ['writeUInt32LE', cd.length, 12], ['writeUInt32LE', offset, 16]], Buffer.alloc(0));
  return Buffer.concat([...locals, cd, eocd]);
}
const xmlEsc = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colLetter = (idx) => {
  let s = '';
  for (let n = idx + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
function buildStylesXml() {
  const font = (b, c) => `<font>${b ? '<b/>' : ''}<sz val="10"/>${c ? `<color rgb="${c}"/>` : ''}<name val="Microsoft YaHei"/></font>`;
  const fill = (c) => `<fill><patternFill patternType="solid"><fgColor rgb="${c}"/></patternFill></fill>`;
  const xf = (f, fl, bd, h) => `<xf numFmtId="0" fontId="${f}" fillId="${fl}" borderId="${bd}" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${h ? `horizontal="${h}" vertical="center"` : 'vertical="top"'} wrapText="1"/></xf>`;
  const fonts = [font(false), font(true, 'FFFFFFFF'), font(true, 'FF166534'), font(true, 'FF991B1B'), font(true, 'FF92400E')];
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>', ...['FF1E3A5F', 'FFDCFCE7', 'FFFEE2E2', 'FFFEF3C7'].map(fill)];
  const edges = ['left', 'right', 'top', 'bottom'].map((e) => `<${e} style="thin"><color rgb="FFD1D5DB"/></${e}>`).join('');
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>', `<border>${edges}<diagonal/></border>`];
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>', xf(1, 2, 1, 'center'), xf(0, 0, 1, ''), xf(2, 3, 1, 'center'), xf(3, 4, 1, 'center'), xf(4, 5, 1, 'center')];
  const wrap = (t, a) => `<${t} count="${a.length}">${a.join('')}</${t}>`;
  return `${XML_HDR}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${wrap('fonts', fonts)}${wrap('fills', fills)}${wrap('borders', borders)}${wrap('cellXfs', xfs)}</styleSheet>`;
}
function buildXlsx(sheetName, headers, rows) {
  const cell = (r, c, v, s) => `<c r="${colLetter(c)}${r}" t="inlineStr" s="${s}"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  const sMap = { 通过: 3, 失败: 4, 阻塞: 5 };
  const rowXml = [`<row r="1" ht="26" customHeight="1">${headers.map((h, i) => cell(1, i, h, 1)).join('')}</row>`];
  rows.forEach((r, i) => {
    const rn = i + 2;
    const ht = Math.min(260, Math.max(20, Math.max(1, ...r.map((v) => String(v ?? '').split('\n').length)) * 14 + 6));
    rowXml.push(`<row r="${rn}" ht="${ht}" customHeight="1">${r.map((v, c) => cell(rn, c, v, c === 11 ? (sMap[String(r[11] || '')] || 2) : 2)).join('')}</row>`);
  });
  const cols = COL_WIDTHS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const rels = (xs) => `${XML_HDR}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${xs.map(([id, t, g]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${t}" Target="${g}"/>`).join('')}</Relationships>`;
  const ov = [['/xl/workbook.xml', 'sheet.main'], ['/xl/worksheets/sheet1.xml', 'worksheet'], ['/xl/styles.xml', 'styles']].map(([p, k]) => `<Override PartName="${p}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${k}+xml"/>`).join('');
  const ct = `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${ov}</Types>`;
  const sheet = `${XML_HDR}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rowXml.join('')}</sheetData><autoFilter ref="A1:${colLetter(headers.length - 1)}${rows.length + 1}"/></worksheet>`;
  const wb = `${XML_HDR}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheetName.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  return buildZip([
    { name: '[Content_Types].xml', data: ct },
    { name: '_rels/.rels', data: rels([['rId1', 'officeDocument', 'xl/workbook.xml']]) },
    { name: 'xl/workbook.xml', data: wb },
    { name: 'xl/_rels/workbook.xml.rels', data: rels([['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'styles', 'styles.xml']]) },
    { name: 'xl/styles.xml', data: buildStylesXml() },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

// ---------- Secret scrubbing & human-readable prose helpers ----------
const scrubSecrets = (s) => String(s ?? '')
  .replace(/\{\{SECRET:[^}\r\n]*(?:\}\}|$)/gm, '[已脱敏]')
  .replace(/\$\{(?:ENV|TOTP):[^}\r\n]*(?:\}|$)/gm, '[已脱敏]')
  .replace(/Bearer\s+[^\s"'`,;&)\]}\\]+/gi, 'Bearer [已脱敏]')
  .replace(/Authorization:\s*Basic\s+[^\s"'`,;&)\]}\\]+/gi, 'Authorization: Basic [已脱敏]')
  .replace(/(^|[\s:"'`,;(\[{=])Basic\s+(?!\[已脱敏\])[^\s"'`,;&)\]}\\]+/g, '$1Basic [已脱敏]')
  .replace(/(Set-Cookie|Cookie|X-API-Key):\s*[^\r\n"'}\]]+/gi, '$1: [已脱敏]')
  .replace(SECRET_KV_RE, '$1=[已脱敏]')
  .replace(SECRET_JSON_RE, (m) => `${m.slice(0, m.indexOf(':'))}:"[已脱敏]"`)
  .replace(SECRET_BARE_RE, (m, v) => (v.startsWith('"') ? m : `${m.slice(0, m.indexOf(':'))}:[已脱敏]`))
  .replace(SECRET_ESC_RE, (m) => `${m.slice(0, m.indexOf(':'))}:\\"[已脱敏]\\"`);
const stripTechnicalLocators = (s) => scrubSecrets(s).split('\n').map((line) => line
  .replace(/\b(?:css|xpath|testid|ref|role|label|placeholder|text)\s*=\s*[^\s）)；;:,，]+/gi, '')
  .replace(/\/\/[\w*@\[\]='"\-().:\s/]+/g, (m) => (m.startsWith('//') && !m.startsWith('///') ? '' : m))
  .replace(/\[data-testid=["']?[^\]"']+["']?\]/gi, '').replace(/@[ef]\d+[a-z]*\d*/g, '')
  .replace(/[ \t]{2,}/g, ' ').trim()).filter(Boolean).join('\n');

function humanizeTarget(by, target, controlMap) {
  const raw = String(target ?? '').trim();
  if (!raw) return '当前页面';
  if (controlMap?.get(raw)) return `「${controlMap.get(raw)}」`;
  if (['text', 'label', 'placeholder', 'role'].includes(by)) {
    const clean = stripTechnicalLocators(raw).replace(/^(?:button|link):/i, '').trim();
    if (clean) return `「${clean}」`;
  }
  const token = raw.replace(/^#/, '').replace(/.*(?:data-testid|name|placeholder)=['"]?([^'"\]]+).*/i, '$1')
    .replace(/\[[^\]]*\]/g, ' ').replace(/[.#>:=+~*(),/'"]/g, ' ').trim().toLowerCase();
  const hit = Object.entries(KNOWN_LABELS).find(([k]) => token.includes(k));
  if (hit) return `「${hit[1]}」`;
  const simple = token.split(/\s+/).filter((w) => /^[a-z0-9_-]{2,24}$/i.test(w)).slice(-1)[0];
  return simple ? `「${simple.replace(/[-_]+/g, ' ')}」` : '对应控件';
}
function humanizeStep(step, idx, controlMap) {
  const p = `${idx + 1}. `;
  if (step.label?.trim()) return p + scrubSecrets(step.label.trim());
  const act = String(step.action ?? '').toLowerCase();
  const val = scrubSecrets(step.value ?? '');
  const who = humanizeTarget(step.by, step.target, controlMap);
  if (act === 'goto') {
    try { const u = new URL(val); return `${p}打开页面 ${u.pathname === '/' ? '首页' : u.pathname}`; } catch { return `${p}打开目标页面`; }
  }
  const direct = {
    reload: '刷新当前页面', screenshot: '保存目标区域截图', click: `点击${who}`, select: `在${who}选择“${val}”`,
    fill: `在${who}输入 ${/\$\{ENV:[^}]+\}/.test(val) ? '对应测试凭据（由环境变量注入）' : `“${val}”`}`,
    assert_text_exact: `校验${who}完整文字为“${val}”`,
    assert_visible: `确认${who}正常显示`, assert_text: `校验${who}包含文字“${val}”`,
    setup: `初始化变量「${scrubSecrets(step.target || '')}」`, switch_role: `切换角色「${val || '默认角色'}」`,
    extract_var: `从${who}提取变量「${val || '变量'}」`, bounded_branch: '执行有界条件分支',
    cleanup: `注册清理步骤${who === '当前页面' ? '' : `（${who}）`}`, cleanup_exec: '执行清理操作',
  };
  return p + (direct[act] || `执行操作 ${act}`);
}
const humanizeExpected = (rec) => {
  const asserts = (rec?.steps || []).filter((s) => s.action === 'assert_visible' || ['assert_text', 'assert_text_exact'].includes(s.action));
  if (!asserts.length) return rec ? '页面加载正常，无报错' : '页面与业务状态符合预期';
  return asserts.slice(-3).map((s) => (['assert_text', 'assert_text_exact'].includes(s.action) ? `页面显示“${scrubSecrets(s.value)}”` : '目标区域正常可见')).join('；');
};
const humanizeReason = (reason) => {
  if (!reason) return '执行结果与预期一致';
  let out = String(reason).replace(/\([^)]*(?:css|xpath|testid|#|\[)[^)]*\)/gi, '').replace(/step\s+(\d+)/i, '第 $1 步');
  for (const [k, zh] of Object.entries(REASON_MAP)) out = out.replace(k, zh);
  return stripTechnicalLocators(out);
};
const statusZh = (st) => ({ passed: '通过', failed: '失败', blocked: '阻塞' }[st] || '未执行');
const verdictZh = (v) => ({ pass: '通过', passed: '通过', fail: '失败', failed: '失败', blocked: '阻塞',
  stale_evidence: '证据过期', unverified: '未验证', not_run: '未执行', unrun: '未执行' }[String(v || '').trim().toLowerCase()] || '');
const resolveTestType = (cm, c) => ((cm?.test_type ?? c?.test_type)?.trim?.() || 'unspecified');

// ---------- CLI args & unified SQLite v4 reader ----------
function parseArgs(argv) {
  const f = { viewJsonPath: null, outDirArg: null, metaPath: null, stdoutXlsx: false, positional: [] };
  const map = { '--view-json': 'viewJsonPath', '--out-dir': 'outDirArg', '--meta': 'metaPath' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stdout-xlsx') { f.stdoutXlsx = true; continue; }
    const eq = a.indexOf('=');
    const k = eq > 0 ? a.slice(0, eq) : a;
    if (map[k]) f[map[k]] = (eq > 0 ? a.slice(eq + 1) : argv[++i]) || null;
    else f.positional.push(a);
  }
  return f;
}
const groupBy = (rows, keyFn, mapFn = (r) => r) => rows.reduce((m, r) => {
  const k = keyFn(r); (m.get(k) || m.set(k, []).get(k)).push(mapFn(r)); return m;
}, new Map());
const safeJson = (raw, fb) => { try { return raw ? JSON.parse(String(raw)) : fb; } catch { return fb; } };
const str = (v, fb = '') => String(v ?? fb);

function loadSqliteState(dataDir, pid) {
  const db = new DatabaseSync(join(dataDir, 'autoskill.db'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const has = (n) => Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(n));
    const qry = (t, sql, ...p) => (has(t) ? db.prepare(sql).all(...p) : []);
    const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    if ((!has('autoskill_projects') && has('autoskill_kv')) || (uv !== 0 && uv !== 4)) {
      console.log(JSON.stringify({ ok: false, error: uv > 4 ? 'future_schema_version' : 'schema_v4_required', user_version: uv }));
      process.exit(3);
    }
    const envsBy = groupBy(qry('autoskill_project_envs', 'SELECT * FROM autoskill_project_envs ORDER BY project_id, ord'),
      (r) => str(r.project_id), (r) => ({ id: str(r.id), name: str(r.name), base_url: str(r.base_url), is_default: Boolean(r.is_default), login_required: Boolean(r.login_required), account_ids: r.account_ids_csv ? str(r.account_ids_csv).split(',').filter(Boolean) : [], default_account_id: str(r.default_account_id) }));
    const acctsBy = groupBy(qry('autoskill_project_accounts', 'SELECT * FROM autoskill_project_accounts ORDER BY project_id, ord'),
      (r) => str(r.project_id), (r) => ({ id: str(r.id), label: str(r.label), username: str(r.username) }));
    const apiMap = new Map(qry('autoskill_case_api_specs', 'SELECT * FROM autoskill_case_api_specs WHERE project_id = ?', pid)
      .map((r) => [`${r.project_id}\0${r.case_id}`, { method: str(r.method, 'GET'), url: str(r.url), path: str(r.path), headers: safeJson(r.headers_json, []), body: str(r.body), expect_status: Number(r.expect_status ?? 200), expect_contains: safeJson(r.expect_contains_json, []), expect_json_key: str(r.expect_json_key), expect_json_value: str(r.expect_json_value) }]));
    const recSteps = groupBy(qry('autoskill_recording_steps', 'SELECT recording_id, step_index, label, action, by_kind, target, value FROM autoskill_recording_steps ORDER BY recording_id, step_index'),
      (s) => str(s.recording_id), (s) => ({ label: str(s.label), action: str(s.action), by: str(s.by_kind), target: str(s.target), value: str(s.value) }));
    const recScripts = new Map(qry('autoskill_recording_scripts', 'SELECT recording_id, generated_script FROM autoskill_recording_scripts').map((s) => [str(s.recording_id), str(s.generated_script)]));
    const kbBodies = new Map(qry('autoskill_knowledge_bodies', 'SELECT id, content FROM autoskill_knowledge_bodies').map((b) => [str(b.id), str(b.content)]));
    const invCtrls = groupBy(qry('autoskill_inventory_controls', 'SELECT * FROM autoskill_inventory_controls WHERE project_id = ? ORDER BY page_id, control_index', pid),
      (c) => `${c.project_id}\0${c.page_id}`, (c) => ({ id: str(c.control_id), tag: str(c.tag), role: str(c.role), type: str(c.input_type), kind: str(c.control_kind), label: str(c.label), field: str(c.field), selector: str(c.selector) }));
    let runSteps = [];
    try { runSteps = qry('autoskill_run_steps', 'SELECT run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at FROM autoskill_run_steps ORDER BY run_id, step_index'); } catch { /* optional */ }
    return {
      _source_format: 'v4', run_steps: runSteps,
      projects: qry('autoskill_projects', 'SELECT id, name, base_url, active_environment_id, active_account_id FROM autoskill_projects ORDER BY id').map((r) => ({ id: str(r.id), name: str(r.name), base_url: str(r.base_url), active_environment_id: str(r.active_environment_id), active_account_id: str(r.active_account_id), environments: envsBy.get(str(r.id)) || [], accounts: acctsBy.get(str(r.id)) || [] })),
      cases: qry('autoskill_cases', 'SELECT * FROM autoskill_cases WHERE project_id = ? ORDER BY rowid', pid).map((r) => {
        const item = { id: str(r.id), project_id: str(r.project_id), title: str(r.title), kind: str(r.kind, 'ui'), oracle_status: Number(r.oracle_status ?? 200) };
        const spec = apiMap.get(`${r.project_id}\0${r.id}`);
        if (spec) item.api = spec;
        else if (r.has_api) item.api = { method: str(r.api_method, 'GET'), url: str(r.api_url), path: str(r.api_path), expect_status: Number(r.oracle_status ?? 200), expect_contains: [] };
        return item;
      }),
      runs: qry('autoskill_runs', 'SELECT * FROM autoskill_runs WHERE project_id = ? ORDER BY rowid', pid).map((r) => {
        const recId = str(r.recording_id);
        const obj = { id: str(r.id), project_id: str(r.project_id), case_id: str(r.case_id), status: str(r.status), reason: str(r.reason), kind: str(r.kind, 'ui') };
        if (recId || str(r.version_scheme) || str(r.recording_version)) obj.recording_id = recId;
        return obj;
      }),
      recordings: qry('autoskill_recordings', 'SELECT * FROM autoskill_recordings WHERE project_id = ? ORDER BY rowid', pid).map((r) => ({ id: str(r.id), project_id: str(r.project_id), case_id: str(r.case_id), title: str(r.title), status: str(r.status), steps: recSteps.get(str(r.id)) || [], generated_script: recScripts.get(str(r.id)) || '' })),
      knowledge: qry('autoskill_knowledge', 'SELECT * FROM autoskill_knowledge WHERE project_id = ? ORDER BY rowid', pid).map((r) => ({ id: str(r.id), project_id: str(r.project_id), category: str(r.category, 'general'), title: str(r.title), content: kbBodies.get(str(r.id)) || '' })),
      inventory: qry('autoskill_inventory', 'SELECT * FROM autoskill_inventory WHERE project_id = ? ORDER BY page_id', pid).map((r) => ({ project_id: str(r.project_id), snapshot: { page_id: str(r.page_id), url: str(r.url), title: str(r.title), controls: invCtrls.get(`${r.project_id}\0${r.page_id}`) || [] } })),
    };
  } finally { db.close(); }
}

function resolveRunStatus(c, latestRec, latestRun, preItem, isViewJson) {
  const effV = preItem?.verdict?.trim?.() || (isViewJson && typeof c.verdict === 'string' ? c.verdict.trim() : '');
  const effEv = preItem?.evidence_status?.trim?.() || (typeof c.evidence_status === 'string' ? c.evidence_status.trim() : '');
  const effRid = preItem?.matched_run_id?.trim?.() || (typeof c.matched_run_id === 'string' ? c.matched_run_id.trim() : '');
  if (isViewJson && effV) return { st: verdictZh(effV) || effV, rec: null, run: null, effEv, reported: effRid && ['passed', 'failed'].includes(effV) ? effRid : null, pre: true };
  const candRecId = typeof latestRun?.recording_id === 'string' ? latestRun.recording_id.trim() : '';
  const isApi = c.kind === 'api';
  const blockedUnrec = String(latestRun?.status || '').toLowerCase() === 'blocked' && !candRecId;
  const run = !latestRun ? null : (isApi || blockedUnrec) ? latestRun
    : candRecId ? (latestRec && candRecId === latestRec.id ? latestRun : null)
      : (!isViewJson && latestRun.recording_id === undefined ? latestRun : null);
  return { st: run ? statusZh(run.status) : '未执行', rec: latestRec, run, effEv, pre: false, reported: run && (candRecId || isApi) && ['passed', 'failed'].includes(run.status) ? run.id : null };
}

function formatApiCase(c, expectedText, testData) {
  let p = c.api.path || c.api.url;
  try { const u = new URL(c.api.url); p = u.pathname + u.search; } catch { /* relative */ }
  const checks = [`状态码为 ${c.api.expect_status}`];
  if ((c.api.expect_contains || []).length) checks.push(`响应包含「${scrubSecrets(c.api.expect_contains.join('、'))}」`);
  if (c.api.expect_json_key) checks.push(`字段「${scrubSecrets(c.api.expect_json_key)}」等于「${scrubSecrets(c.api.expect_json_value)}」`);
  return { stepsText: `1. 发送 ${c.api.method} 请求至 ${scrubSecrets(p)}\n2. 检查响应状态码及业务字段`, expectedText: expectedText || checks.join('；'), testData: testData || (c.api.body ? scrubSecrets(c.api.body).slice(0, 120) : '无请求体') };
}

// ---------- Main ----------
const args = parseArgs(process.argv.slice(2));
let [dataDir, projectId, outDirArg, metaPath, streamXlsx] = [null, null, args.outDirArg, args.metaPath, args.stdoutXlsx];
let state;
let preSummary = null;
const preItems = new Map();

if (args.viewJsonPath) {
  const raw = JSON.parse(readFileSync(args.viewJsonPath === '-' ? 0 : args.viewJsonPath, 'utf8'));
  preSummary = raw && typeof raw.summary === 'object' ? raw.summary : null;
  for (const it of (Array.isArray(raw?.items) ? raw.items : [])) if (it?.case_id?.trim?.()) preItems.set(it.case_id.trim(), it);
  state = raw.project && !Array.isArray(raw.projects) ? { ...raw, projects: [raw.project] } : raw;
  projectId = args.positional[0] || state.projects?.[0]?.id || null;
  outDirArg = outDirArg || args.positional[1] || null;
  metaPath = metaPath || args.positional[2] || null;
  if (!projectId) { console.log(JSON.stringify({ ok: false, error: 'project_id_missing' })); process.exit(2); }
} else {
  [dataDir, projectId] = args.positional;
  outDirArg = outDirArg || args.positional[2] || null;
  metaPath = metaPath || args.positional[3] || null;
  if (outDirArg === '--stdout-xlsx') { streamXlsx = true; outDirArg = null; }
  if (!dataDir || !projectId) { console.log(JSON.stringify({ ok: false, error: 'usage: export-report.mjs <data_dir> <project_id> [out_dir] [meta.json] | --view-json <path> [project_id] [out_dir] [meta.json]' })); process.exit(2); }
  state = loadSqliteState(dataDir, projectId);
}
const project = (state.projects || []).find((p) => p.id === projectId);
if (!project) { console.log(JSON.stringify({ ok: false, error: 'project_not_found', project_id: projectId })); process.exit(3); }
const outDir = outDirArg || (dataDir ? join(dataDir, 'reports', projectId) : join(process.cwd(), 'reports', projectId));
const meta = metaPath ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
const caseMeta = new Map((meta.cases || []).map((m) => [m.id, m]));
const filterProj = (arr) => (arr || []).filter((x) => !x.project_id || x.project_id === projectId);
const [cases, recordings, runs, kbItems] = [state.cases, state.recordings, state.runs, state.knowledge].map(filterProj);
const controlMap = new Map();
for (const inv of filterProj(state.inventory)) {
  for (const ctrl of (inv.snapshot?.controls || [])) {
    const lbl = stripTechnicalLocators(ctrl.label || '');
    if (lbl && ctrl.selector) controlMap.set(ctrl.selector, lbl);
    if (lbl && ctrl.field) controlMap.set(`[name="${ctrl.field}"]`, lbl);
  }
}
const findLast = (arr, fn) => { for (let i = arr.length - 1; i >= 0; i--) if (fn(arr[i])) return arr[i]; return null; };
const [xlsxRows, bugs, locatorIssues, reportedRuns] = [[], [], [], []];
const cnt = { pass: 0, fail: 0, blocked: 0, unverified: 0, unrun: 0, uiSteps: 0 };

cases.forEach((c, idx) => {
  const cm = caseMeta.get(c.id) || {};
  const preItem = preItems.get(c.id) || null;
  const rs = resolveRunStatus(c, findLast(recordings, (r) => r.case_id === c.id && r.status === 'finalized'), findLast(runs, (r) => r.case_id === c.id), preItem, Boolean(args.viewJsonPath));
  if (rs.reported) reportedRuns.push(rs.reported);
  if (rs.st === '通过') cnt.pass++; else if (rs.st === '失败') cnt.fail++; else if (rs.st === '阻塞') cnt.blocked++;
  else if (rs.st === '未验证' || rs.st === '证据过期') cnt.unverified++; else cnt.unrun++;
  if (rs.rec) cnt.uiSteps += rs.rec.steps.length;

  let [stepsText, expectedText, testData] = [cm.steps || '', cm.expected || '', cm.test_data || ''];
  if (!stepsText) {
    if (c.kind === 'api' && c.api) ({ stepsText, expectedText, testData } = formatApiCase(c, expectedText, testData));
    else if (rs.rec) { stepsText = rs.rec.steps.map((s, si) => humanizeStep(s, si, controlMap)).join('\n'); expectedText = expectedText || humanizeExpected(rs.rec); }
    else { stepsText = '按用例描述执行对应业务操作'; expectedText = expectedText || '功能与数据符合预期'; }
  }
  const rawReason = scrubSecrets(str(preItem?.reason ?? rs.run?.reason ?? c.reason));
  const isLoc = LOCATOR_ISSUE_RE.test(rawReason);
  const bugId = scrubSecrets(cm.bug_id || '') || (rs.st === '失败' && !isLoc ? `BUG-${String(bugs.length + 1).padStart(3, '0')}` : '');
  const actualText = scrubSecrets(cm.actual || (c.actual ? str(c.actual) : (rs.run ? humanizeReason(rs.run.reason) : (rs.pre ? (rawReason ? humanizeReason(rawReason) : rs.st) : '尚未执行'))));
  const dId = scrubSecrets(cm.display_id || `TC-${String(idx + 1).padStart(3, '0')}`);
  const dMod = scrubSecrets(cm.module || (c.kind === 'api' ? '核心接口' : '页面流程'));
  const note = [rs.rec ? `共 ${rs.rec.steps.length} 步自动校验` : '', rs.effEv ? `证据状态：${rs.effEv}` : ''].filter(Boolean).join(' · ');
  if (rs.st === '失败') {
    (isLoc ? locatorIssues : bugs).push({
      id: isLoc ? `LOC-${String(locatorIssues.length + 1).padStart(3, '0')}` : bugId, caseId: dId,
      title: scrubSecrets(cm.bug_title || stripTechnicalLocators(c.title)), severity: isLoc ? '脚本/定位' : scrubSecrets(cm.severity || '高'),
      module: scrubSecrets(cm.module || (c.kind === 'api' ? '核心接口' : '核心流程')),
      steps: stripTechnicalLocators(stepsText), expected: stripTechnicalLocators(expectedText), actual: stripTechnicalLocators(actualText),
    });
  }
  xlsxRows.push([dId, dMod, scrubSecrets(cm.feature || stripTechnicalLocators(c.title).slice(0, 18)), resolveTestType(cm, c), stripTechnicalLocators(cm.title || c.title), cm.priority || (rs.st === '失败' ? 'P0' : 'P1'), scrubSecrets(cm.precondition || `目标系统已可访问（${project.base_url}）`), stripTechnicalLocators(testData || '见操作步骤'), stripTechnicalLocators(stepsText), stripTechnicalLocators(expectedText), stripTechnicalLocators(actualText), rs.st, stripTechnicalLocators(cm.note || note), bugId || (isLoc ? '定位器问题(非产品缺陷)' : '')]);
});

const workbook = buildXlsx('测试用例', HEADERS, xlsxRows);
if (streamXlsx) { await new Promise((res, rej) => process.stdout.write(workbook.toString('base64'), (e) => (e ? rej(e) : res()))); process.exit(0); }
const [xlsxPath, summaryPath, bugPath] = ['测试用例.xlsx', '测试简报.md', 'Bug清单.md'].map((f) => join(outDir, f));
mkdirSync(outDir, { recursive: true });
writeFileSync(xlsxPath, workbook);

const S = preSummary || {};
const out = {
  ok: true, project_id: projectId, cases: S.total_cases ?? S.cases ?? cases.length,
  passed: S.passed ?? cnt.pass, failed: S.failed ?? cnt.fail, blocked: S.blocked ?? cnt.blocked,
  unverified: S.unverified ?? cnt.unverified, unrun: S.unrun ?? cnt.unrun, total_ui_steps: S.total_ui_steps ?? cnt.uiSteps,
  reported_runs: Array.isArray(S.reported_runs) ? S.reported_runs : reportedRuns,
  bugs: S.bugs ?? bugs.length, locator_issues: S.locator_issues ?? locatorIssues.length,
  source_format: state?._source_format || 'view_json', files: { xlsx: xlsxPath, summary: summaryPath, bugs: bugPath },
};
const safeName = scrubSecrets(project.name);
const runIdSet = new Set(runs.map((r) => r.id));
const pSteps = (Array.isArray(state.run_steps) ? state.run_steps : []).filter((s) => runIdSet.has(s.run_id));
const cleanupFails = pSteps.filter((s) => s.error_code === 'cleanup_failed').length;
const stepSec = pSteps.length
  ? `\n## 步骤执行树与角色轨迹（共 ${pSteps.length} 条${cleanupFails ? `，cleanup_failed ${cleanupFails} 条` : ''}）\n\n`
    + pSteps.slice(0, 200).map((s) => `- ${Number(s.parent_step_index) >= 0 ? '  ' : ''}[${scrubSecrets(s.run_id)}#${s.step_index}] (${scrubSecrets(s.role || 'default')}) ${scrubSecrets(s.action || '')} → ${scrubSecrets(s.status || '')}${s.error_code ? ` · ${scrubSecrets(s.error_code)}` : ''}${s.evidence_path ? ` · 证据:${scrubSecrets(s.evidence_path)}` : ''}`).join('\n')
    + `${pSteps.length > 200 ? `\n- ...（其余 ${pSteps.length - 200} 条已省略）` : ''}\n` : '';
writeFileSync(summaryPath, [
  `# ${safeName} 测试简报`, '', `- **目标地址**：${scrubSecrets(project.base_url)}`,
  `- **用例总数**：${out.cases}（通过 **${out.passed}** / 失败 **${out.failed}** / 阻塞 **${out.blocked}** / 待核实 **${out.unverified}** / 未执行 **${out.unrun}**）`,
  `- **UI 自动化总步数**：${out.total_ui_steps} 步`, `- **产品缺陷候选数**：${out.bugs}`,
  `- **脚本/定位器问题（非产品缺陷）**：${out.locator_issues}`, `- **知识库沉淀条数**：${kbItems.length}`,
  `- **生成时间**：${new Date().toISOString()}`, '', '## 用例覆盖概览', '',
  '| 编号 | 模块 | 测试类型 | 标题 | 状态 | 关联缺陷 |', '| --- | --- | --- | --- | --- | --- |',
  ...xlsxRows.map((r) => `| ${r[0]} | ${r[1]} | ${r[3]} | ${r[4]} | ${r[11]} | ${r[13] || '-'} |`), stepSec,
].join('\n'), 'utf8');

const fmtBug = (b) => `## ${b.id}：${b.title}\n\n- **分类/级别**：${b.severity}\n- **所属模块**：${b.module}\n- **关联用例**：${b.caseId}\n- **复现步骤**：\n${b.steps.split('\n').map((l) => `  ${l}`).join('\n')}\n- **预期结果**：${b.expected}\n- **实际结果**：${b.actual}\n`;
const bugParts = [`# ${safeName} Bug 清单\n`, bugs.length ? `## 产品缺陷候选（${bugs.length} 条）\n\n${bugs.map(fmtBug).join('\n---\n\n')}` : '## 产品缺陷候选（0 条）\n\n本次执行未发现确认或疑似产品缺陷。\n'];
if (locatorIssues.length) bugParts.push(`\n---\n\n## 脚本/定位器问题 — 非产品缺陷（${locatorIssues.length} 条）\n\n${locatorIssues.map(fmtBug).join('\n---\n\n')}`);
writeFileSync(bugPath, bugParts.join('\n'), 'utf8');
console.log(JSON.stringify(out));
