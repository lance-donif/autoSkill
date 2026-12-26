// Enforce hard rule: zero non-mock URLs/domains, non-loopback IPv4s, or non-mock credentials/emails.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { openZip } from '../../skills/autoskill/app/autoskill/zip.mts';

const SKIP_DIRS = new Set(['.git', '.local', '.venv', '__pycache__', 'node_modules', 'workspace', '.tear-failures']);
const BINARY_EXTS = new Set(['.onnx', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.zip', '.tgz', '.gz']);
const LOCKFILES = new Set(['pnpm-lock.yaml', '.github/landmines/pnpm-lock.yaml']);

const MOCK_DOMAIN_SUFFIXES = ['.example', '.example.com', '.example.org', '.example.net', '.invalid', '.test', '.localhost'];
const MOCK_EXACT_HOSTS = new Set([
  '127.0.0.1', 'localhost', '0.0.0.0', '::1', '[::1]',
  'example.com', 'example.org', 'example.net', 'example.invalid', 'example.test',
]);

const SCHEMA_HOSTS = new Set([
  'json-schema.org',
  'schema.getpostman.com',
  'schemas.openxmlformats.org',
  'www.w3.org',
  '2fwww.w3.org',
  'purl.org',
]);

const BUILD_ASSET_SCRIPTS = new Set([
  'scripts/fetch-linux-assets.mts',
  'scripts/fetch-windows-assets.mts',
  'scripts/offline-assets.mts',
  'scripts/publish-release.mts',
  'scripts/publish-windows-release.mts',
  'scripts/record-release-result.mts',
  'scripts/release-smoke.mts',
]);

const BUILD_INFRA_HOSTS = new Set([
  'googlechromelabs.github.io',
  'storage.googleapis.com',
  'registry.npmjs.org',
  'nodejs.org',
  'api.github.com',
  'uploads.github.com',
  'github.com',
  'avatars.githubusercontent.com',
]);

const JS_PROP_FALSE_DOMAINS = new Set(['entry.dev', 'st.dev', 'to.be']);

const URL_RE = /\b(?:https?|wss?|socks5|ftp):\/\/(?:\[[^\]]*\]|[^\s"'`<>)}),;\\&，。；：！？、（）【】「」『』])[^\s"'`<>)}),;\\&，。；：！？、（）【】「」『』]*/gi;
const BARE_DOMAIN_RE = /\b(?:[a-zA-Z0-9-]+\.)+(?:com|org|net|io|dev|xyz|cn|gov|edu|be|google)\b/gi;
const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g;
const EMAIL_RE = /(?<![\w./:-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;

const REAL_TOKEN_RE = /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|apikey_[0-9a-f_]{24,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const FORBIDDEN_HISTORICAL_RE = /\b(?:cs_lyf|lyf961336122|j4qh3e3g4y6rvw|qa_admin|qa_viewer|shop_buyer|shop_vip|password123|Gaixc@\d+|Passw0rd!|ShopPass!|VipPass!|TopSecret#|SuperSecret#|PlainText#Pass|PlainApiPassword)/;

const SECRET_CALL_RE = /\bsetSecret\s*\(\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]/g;
const BEARER_LIT_RE = /['"]Bearer\s+([A-Za-z0-9._~+#/=-]{4,})['"]/g;
const PASSWORD_PROP_RE = /\bpassword\s*:\s*['"]([^'"]+)['"]/g;

interface Finding {
  rule: 'mock-only';
  severity: 'error';
  path: string;
  line: number;
  message: string;
}

interface RepoFile {
  full: string;
  rel: string;
}

function finding(path: string, line: number, message: string): Finding {
  return { rule: 'mock-only', severity: 'error', path, line, message };
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

function walkRepo(dir: string, root: string, out: RepoFile[] = []): RepoFile[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    const rel = relative(root, full).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (rel === 'vendor' || rel === 'dsh' || rel.endsWith('/node_modules')) continue;
      walkRepo(full, root, out);
    } else if (entry.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

function isReleaseReportPath(rel: string): boolean {
  return rel === 'reports/offline-package.json'
    || rel === 'reports/release-status.json'
    || rel.startsWith('reports/evidence/releases/');
}

function stripPort(hostPort: string): string {
  const clean = hostPort.split('${')[0] ?? '';
  if (clean.startsWith('[')) {
    const close = clean.indexOf(']');
    return close === -1 ? clean.toLowerCase() : clean.slice(0, close + 1).toLowerCase();
  }
  return (clean.split(':')[0] ?? '').toLowerCase().replace(/\.+$/, '');
}

function isAllowedIpv6TestHost(host: string): boolean {
  return host === '[::1]'
    || host === '[::1'
    || host.startsWith('[2001:db8:')
    || host.startsWith('[fd00:')
    || host.startsWith('[fea0:')
    || host === '[::ffff:c633:6401]'
    || host === '[0:0:0:0:0:ffff:a00:102]';
}

function isMockHost(host: string, rawHostPart: string = host): boolean {
  if (!host || rawHostPart.startsWith('${') || rawHostPart.startsWith('[${') || rawHostPart.includes('...')) return true;
  if (MOCK_EXACT_HOSTS.has(host) || isAllowedIpv6TestHost(host)) return true;
  if (!host.includes('.') && !host.includes(':')) return true;
  return MOCK_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isAllowedInfraUrl(rel: string, rawUrl: string, host: string): boolean {
  if (SCHEMA_HOSTS.has(host)) return true;
  if (rel === 'biome.json' && host === 'biomejs.dev') return true;
  if (rel.endsWith('PaddleOCR-LICENSE') && host === 'www.apache.org') return true;
  if (rel === 'skills/autoskill/app/autoskill/data-preferences.mts' && host === 'api.typesafe.ai') return true;
  if ((rel === 'skills/autoskill/app/autoskill/pnpm-lock.mts' || rel === 'tests/unit/pnpm-lock.test.mts') && host === 'registry.npmjs.org') return true;
  if (rawUrl.startsWith('https://github.com/lance-donif/autoSkill')
      || rawUrl.startsWith('https://lance-donif.github.io/autoSkill')) {
    return true;
  }
  if (BUILD_ASSET_SCRIPTS.has(rel) || isReleaseReportPath(rel)) {
    return BUILD_INFRA_HOSTS.has(host);
  }
  return false;
}

function isAllowedBareDomain(rel: string, line: string, host: string): boolean {
  if (rel === 'scripts/review_rules/mock-only.mts' || JS_PROP_FALSE_DOMAINS.has(host)) return true;
  if (isMockHost(host) || SCHEMA_HOSTS.has(host)) return true;
  if (host === 'users.noreply.github.com') return true;
  if (rel === 'biome.json' && host === 'biomejs.dev') return true;
  if (rel.endsWith('PaddleOCR-LICENSE') && host === 'www.apache.org') return true;
  if (rel === 'skills/autoskill/app/autoskill/data-preferences.mts' && host === 'api.typesafe.ai') return true;
  if ((rel === 'skills/autoskill/app/autoskill/pnpm-lock.mts' || rel === 'tests/unit/pnpm-lock.test.mts') && host === 'registry.npmjs.org') return true;
  if ((host === 'github.com' || host === 'lance-donif.github.io')
      && (line.includes('github.com/lance-donif/autoSkill') || line.includes('lance-donif.github.io/autoSkill'))) {
    return true;
  }
  if (BUILD_ASSET_SCRIPTS.has(rel) || isReleaseReportPath(rel)) {
    return BUILD_INFRA_HOSTS.has(host);
  }
  return false;
}

function checkUrlMatch(rel: string, lineNo: number, rawUrl: string, findings: Finding[]): void {
  const afterScheme = rawUrl.split('://')[1] || '';
  const authority = afterScheme.split(/[/?#]/)[0] || '';
  const atIdx = authority.lastIndexOf('@');
  if (atIdx > 0) {
    const userInfo = authority.slice(0, atIdx);
    if (userInfo !== ':' && !userInfo.includes('${') && !/mock/i.test(userInfo)) {
      findings.push(finding(rel, lineNo, `URL 内嵌账号密码必须使用 mock 命名：${userInfo}`));
    }
  }
  const hostPart = atIdx === -1 ? authority : authority.slice(atIdx + 1);
  const host = stripPort(hostPart);
  if (isMockHost(host, hostPart) || isAllowedInfraUrl(rel, rawUrl, host)) return;
  findings.push(finding(rel, lineNo, `禁止非 Mock 域名或外部地址：${rawUrl}`));
}

function checkBareDomainsLine(rel: string, lineNo: number, line: string, findings: Finding[]): void {
  if (rel.startsWith('skills/autoskill/app/ui/vendor/')) return;
  for (const m of line.matchAll(BARE_DOMAIN_RE)) {
    const host = m[0].toLowerCase();
    if (!isAllowedBareDomain(rel, line, host)) {
      findings.push(finding(rel, lineNo, `禁止出现非 Mock 裸域名：${m[0]}`));
    }
  }
}

function checkIpv4Line(rel: string, lineNo: number, line: string, findings: Finding[]): void {
  for (const m of line.matchAll(IPV4_RE)) {
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((n) => n < 0 || n > 255)) continue;
    const ip = m[0];
    if (ip === '127.0.0.1' || ip === '0.0.0.0') continue;
    findings.push(finding(rel, lineNo, `禁止出现非回环 IPv4 地址：${ip}`));
  }
}

function isDynamicOrPromptValue(val: string | undefined): boolean {
  if (!val || val === '...' || val.startsWith('${') || val.startsWith('{{') || val.startsWith('/')) return true;
  return /[\u4e00-\u9fff]/.test(val);
}

function checkEmailsOnLine(rel: string, lineNo: number, line: string, findings: Finding[]): void {
  if (rel.startsWith('skills/autoskill/app/ui/vendor/')) return;
  for (const m of line.matchAll(EMAIL_RE)) {
    const [fullEmail, localPart = '', domainPart = ''] = m;
    const dom = domainPart.toLowerCase();
    if (dom === 'users.noreply.github.com') continue;
    if (localPart.startsWith('v') || /^\d/.test(dom) || dom.endsWith('.mjs') || dom.endsWith('.js')) continue;
    const domOk = dom === 'example.com' || dom === 'example.org' || dom === 'example.net'
      || MOCK_DOMAIN_SUFFIXES.some((s) => dom.endsWith(s));
    if (!domOk || !/mock/i.test(localPart)) {
      findings.push(finding(rel, lineNo, `邮箱必须使用 mock 前缀与 RFC 示例域名：${fullEmail}`));
    }
  }
}

function checkCredentialLiterals(rel: string, lineNo: number, line: string, findings: Finding[]): void {
  if (rel === 'scripts/review_rules/mock-only.mts') return;
  const patterns: ReadonlyArray<readonly [RegExp, string]> = [
    [SECRET_CALL_RE, 'setSecret 字面量凭据'],
    [BEARER_LIT_RE, 'Bearer Token 字面量'],
    [PASSWORD_PROP_RE, 'password 字面量'],
  ];
  for (const [rx, label] of patterns) {
    for (const m of line.matchAll(rx)) {
      const value = m[1] ?? '';
      if (!isDynamicOrPromptValue(value) && !/mock/i.test(value)) {
        findings.push(finding(rel, lineNo, `${label}必须包含 mock 标识：${value}`));
      }
    }
  }
}

function checkCredentialLine(rel: string, lineNo: number, line: string, isLockfile: boolean, findings: Finding[]): void {
  const tok = REAL_TOKEN_RE.exec(line);
  if (tok) {
    findings.push(finding(rel, lineNo, `检测到疑似真实密钥或私钥片段：${tok[0].slice(0, 20)}...`));
  }
  if (rel !== 'scripts/review_rules/mock-only.mts') {
    const hist = FORBIDDEN_HISTORICAL_RE.exec(line);
    if (hist) {
      findings.push(finding(rel, lineNo, `禁止出现非 Mock 历史账号或密码标识：${hist[0]}`));
    }
  }
  if (isLockfile) return;
  checkEmailsOnLine(rel, lineNo, line, findings);
  checkCredentialLiterals(rel, lineNo, line, findings);
}

function scanTextContent(rel: string, content: string, isLockfile: boolean, findings: Finding[]): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineNo = i + 1;
    checkCredentialLine(rel, lineNo, line, isLockfile, findings);
    if (isLockfile) continue;
    for (const m of line.matchAll(URL_RE)) {
      checkUrlMatch(rel, lineNo, m[0], findings);
    }
    checkBareDomainsLine(rel, lineNo, line, findings);
    checkIpv4Line(rel, lineNo, line, findings);
  }
}

function scanXlsxFile(rel: string, full: string, findings: Finding[]): void {
  let archive: ReturnType<typeof openZip>;
  try {
    archive = openZip(full);
  } catch {
    return;
  }
  try {
    for (const name of archive.namelist()) {
      if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
      let text: string;
      try {
        text = archive.readText(name);
      } catch {
        continue;
      }
      scanTextContent(rel, text, false, findings);
    }
  } finally {
    archive.close();
  }
}

export function run(root: string): Finding[] {
  const resolvedRoot = resolve(root);
  const findings: Finding[] = [];
  for (const { full, rel } of walkRepo(resolvedRoot, resolvedRoot)) {
    if (rel === '日志.md') continue;
    const ext = extOf(rel);
    if (ext === '.xlsx') {
      scanXlsxFile(rel, full, findings);
      continue;
    }
    if (BINARY_EXTS.has(ext)) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    scanTextContent(rel, buf.toString('utf8'), LOCKFILES.has(rel), findings);
  }
  return findings;
}
