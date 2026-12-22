// Programmable SQLite-backed mock business system factory with UI/API parity, fault injection, and audit plane.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readJsonBody, sendJson as writeJson } from '../http-harness.mts';
import { ARCHETYPES, buildFleetSpecs, createSystemSpec, type SystemSpec, type TransitionRule } from './archetypes.mts';

interface CaptchaModule {
  generateCode: (length?: number) => string;
  renderCaptchaPng: (code: string) => Buffer;
}

const captchaModuleUrl = new URL('../../../skills/autoskill/examples/shop-demo/captcha-png.mjs', import.meta.url).href;
const { generateCode, renderCaptchaPng } = (await import(captchaModuleUrl)) as CaptchaModule;

type AnyRecord = Record<string, unknown>;

interface TotalsSnapshot {
  recordsCount: number;
  totalAmount: number;
  totalFee: number;
  totalDiscount: number;
  totalPayable: number;
  totalQuantity: number;
  totalStock: number;
  ledgerCount: number;
  debitTotal: number;
  creditTotal: number;
  ledgerImbalance: number;
  stockDeltaTotal: number;
  balanceDeltaTotal: number;
}

interface FaultConfig {
  delayMs: number;
  http503Rate: number;
  next503Count: number;
  nextTimeoutCount: number;
  timeoutHoldMs: number;
}

interface EntityRow {
  id: string;
  seq: number;
  title: string;
  category: string;
  status: string;
  priority: string;
  amount: number;
  fee: number;
  discount: number;
  payable: number;
  quantity: number;
  stock: number;
  tenant_id: string;
  owner_username: string;
  coupon_code: string;
  resolution: string;
  warehouse_from: string;
  warehouse_to: string;
  source_channel: string;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

interface SerializedEntity {
  id: string;
  seq: number;
  title: string;
  category: string;
  status: string;
  priority: string;
  amount: number;
  fee: number;
  discount: number;
  payable: number;
  quantity: number;
  stock: number;
  tenantId: string;
  ownerUsername: string;
  couponCode: string;
  resolution: string;
  warehouseFrom: string;
  warehouseTo: string;
  sourceChannel: string;
  extra: unknown;
  createdAt: string;
  updatedAt: string;
}

interface SessionUser {
  token: string;
  username: string;
  role: string;
  tenantId: string;
  displayName: string;
  email: string;
}

interface CaptchaRecord {
  code: string;
  expiresAt: number;
}

interface ChatTurnRecord {
  turnId: string;
  messageId: string;
  entityId: string;
  prompt: string;
  chunks: string[];
  deliveredChunks: number;
  text: string;
  status: string;
  truncated: boolean;
  startedAt: string;
  completedAt: string | null;
}

interface ExportJobRecord {
  jobId: string;
  entityId: string;
  name: string;
  status: string;
  progress: number;
  stuck: boolean;
  downloadUrl: string | null;
  createdAt: string;
  finishedAt: string | null;
}

interface MockSystemContext {
  spec: SystemSpec;
  db: DatabaseSync;
  seedCount: number;
  cookieName: string;
  requireCaptcha: boolean;
  streamChunkIntervalMs: number;
  allowedBugSet: Set<string>;
  bugState: Record<string, boolean>;
  faultHitCount: Record<string, number>;
  faults: FaultConfig;
  captchas: Map<string, CaptchaRecord>;
  stalePublishedCache: Set<string>;
  chatTurns: Map<string, ChatTurnRecord>;
  exportJobs: Map<string, ExportJobRecord>;
  timers: Set<ReturnType<typeof setTimeout>>;
  activeStreams: Set<ServerResponse>;
  turnSeq: number;
  exportSeq: number;
  nextSeq: number;
  initialTotals: TotalsSnapshot;
  lastChatAnswer: string;
}

export interface StartMockSystemOptions {
  seedCount?: number;
  dbPath?: string;
  useFileDb?: boolean;
  requireCaptcha?: boolean;
  streamChunkIntervalMs?: number;
  bugs?: string[] | Record<string, boolean>;
  port?: number;
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

const ROLE_LEVEL: Readonly<Record<string, number>> = Object.freeze({
  buyer: 1,
  auditor: 1,
  operator: 2,
  admin: 3,
});

const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3']);

function round2(val: unknown): number {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

function nowIso(): string {
  return new Date().toISOString();
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeCompare(a: unknown, b: unknown): boolean {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function resolveSpec(specOrId: unknown): SystemSpec {
  if (specOrId && typeof specOrId === 'object') {
    const rec = asRecord(specOrId);
    if (typeof rec.systemId === 'string' && Array.isArray(rec.accounts)) return specOrId as SystemSpec;
    if (typeof rec.id === 'string' && ARCHETYPES[rec.id]) return createSystemSpec(ARCHETYPES[rec.id]!, 1, 0);
  }
  const key = String(specOrId ?? '').trim();
  if (ARCHETYPES[key]) {
    return createSystemSpec(ARCHETYPES[key]!, 1, 0);
  }
  const fleet30 = buildFleetSpecs(30);
  const matched = fleet30.find((item) => item.systemId === key);
  if (matched) return matched;
  throw new Error(`无法解析系统规格或原型标识: ${key}`);
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA synchronous = OFF;
    PRAGMA journal_mode = MEMORY;
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL,
      amount REAL NOT NULL,
      fee REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0,
      payable REAL NOT NULL,
      quantity INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      tenant_id TEXT NOT NULL,
      owner_username TEXT NOT NULL,
      coupon_code TEXT NOT NULL DEFAULT '',
      resolution TEXT NOT NULL DEFAULT '',
      warehouse_from TEXT NOT NULL DEFAULT 'WH-A',
      warehouse_to TEXT NOT NULL DEFAULT 'WH-B',
      source_channel TEXT NOT NULL DEFAULT 'web',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entities_seq ON entities(seq);
    CREATE INDEX IF NOT EXISTS idx_entities_status ON entities(status);
    CREATE INDEX IF NOT EXISTS idx_entities_tenant ON entities(tenant_id);

    CREATE TABLE IF NOT EXISTS ledger (
      entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      entry_type TEXT NOT NULL,
      direction TEXT NOT NULL,
      debit REAL NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0,
      stock_delta INTEGER NOT NULL DEFAULT 0,
      balance_delta REAL NOT NULL DEFAULT 0,
      tenant_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS write_log (
      log_id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT,
      action TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      role TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      response_status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_write_log_idem ON write_log(idempotency_key);

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL,
      is_static INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function pickSeedStatus(spec: SystemSpec, seq: number): string {
  if (spec.archetype === 'cms-publishing') {
    return seq % 2 === 1 ? 'published' : 'draft';
  }
  if (spec.archetype === 'finance-settlement' && seq <= 4) {
    return ['unsettled', 'reconciled', 'settled', 'unsettled'][seq - 1] ?? spec.statuses[0]!;
  }
  if (spec.archetype === 'oa-approval' && seq <= 4) {
    return ['submitted', 'manager_approved', 'director_approved', 'submitted'][seq - 1] ?? spec.statuses[0]!;
  }
  if (seq <= 4) {
    return spec.statuses[0]!;
  }
  return spec.statuses[(seq - 1) % spec.statuses.length]!;
}

function seedDatabase(ctx: MockSystemContext): void {
  const { db, spec, seedCount } = ctx;
  const ts = '2026-12-13T00:00:00.000Z';
  const farFuture = Date.now() + 86_400_000 * 30;
  const insertEntity = db.prepare(`
    INSERT INTO entities (
      id, seq, title, category, status, priority, amount, fee, discount, payable,
      quantity, stock, tenant_id, owner_username, coupon_code, resolution,
      warehouse_from, warehouse_to, source_channel, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertLedger = db.prepare(`
    INSERT INTO ledger (
      entity_id, entry_type, direction, debit, credit, stock_delta, balance_delta,
      tenant_id, actor, note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (
      token, username, role, tenant_id, display_name, email, is_static, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM entities; DELETE FROM ledger; DELETE FROM write_log; DELETE FROM sessions;');
    for (const acc of spec.accounts) {
      insertSession.run(acc.token, acc.username, acc.role, acc.tenantId, acc.displayName, acc.email, farFuture, ts);
    }
    for (let seq = 1; seq <= seedCount; seq += 1) {
      const id = `${spec.entityPrefix}${String(seq).padStart(3, '0')}`;
      const titleBase = spec.sampleTitles[(seq - 1) % spec.sampleTitles.length];
      const title = `${titleBase}-${String(seq).padStart(3, '0')}`;
      const category = spec.categories[(seq - 1) % spec.categories.length] ?? 'general';
      const status = pickSeedStatus(spec, seq);
      const priority = ['P0', 'P1', 'P2'][(seq - 1) % 3] ?? 'P2';
      const quantity = ((seq - 1) % 4) + 1;
      const unitAmount = 80 + ((seq * 17) % 320);
      const amount = round2(unitAmount * quantity);
      const fee = spec.archetype === 'finance-settlement' ? round2(amount * 0.02) : 0;
      const discount = spec.archetype === 'ecommerce' && amount >= 200 ? 20 : 0;
      const payable = round2(amount - fee - discount);
      const stock = 20 + ((seq * 7) % 50);
      const tenantId = spec.multiTenant && seq % 2 === 0 ? 'tenant_beta' : 'tenant_alpha';
      const owner = spec.accounts[(seq - 1) % spec.accounts.length]!.username;
      const resolution = status === 'resolved' || status === 'closed' ? '常规核验完结' : '';

      insertEntity.run(
        id, seq, title, category, status, priority, amount, fee, discount, payable,
        quantity, stock, tenantId, owner, discount > 0 ? 'SAVE20' : '', resolution,
        'WH-A', 'WH-B', 'seed', '{}', ts, ts,
      );
      insertLedger.run(id, 'seed_init', 'balanced', payable, payable, stock, payable, tenantId, owner, '初始建账', ts);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  ctx.nextSeq = seedCount + 1;
  ctx.initialTotals = computeTotals(db);
}

function computeTotals(db: DatabaseSync): TotalsSnapshot {
  const ent = asRecord(db.prepare(`
    SELECT
      COUNT(*) AS recordsCount,
      COALESCE(SUM(amount), 0) AS totalAmount,
      COALESCE(SUM(fee), 0) AS totalFee,
      COALESCE(SUM(discount), 0) AS totalDiscount,
      COALESCE(SUM(payable), 0) AS totalPayable,
      COALESCE(SUM(quantity), 0) AS totalQuantity,
      COALESCE(SUM(stock), 0) AS totalStock
    FROM entities
  `).get());
  const led = asRecord(db.prepare(`
    SELECT
      COUNT(*) AS ledgerCount,
      COALESCE(SUM(debit), 0) AS debitTotal,
      COALESCE(SUM(credit), 0) AS creditTotal,
      COALESCE(SUM(stock_delta), 0) AS stockDeltaTotal,
      COALESCE(SUM(balance_delta), 0) AS balanceDeltaTotal
    FROM ledger
  `).get());
  const debitTotal = round2(led.debitTotal);
  const creditTotal = round2(led.creditTotal);
  return {
    recordsCount: Number(ent.recordsCount),
    totalAmount: round2(ent.totalAmount),
    totalFee: round2(ent.totalFee),
    totalDiscount: round2(ent.totalDiscount),
    totalPayable: round2(ent.totalPayable),
    totalQuantity: Number(ent.totalQuantity),
    totalStock: Number(ent.totalStock),
    ledgerCount: Number(led.ledgerCount),
    debitTotal,
    creditTotal,
    ledgerImbalance: round2(debitTotal - creditTotal),
    stockDeltaTotal: Number(led.stockDeltaTotal),
    balanceDeltaTotal: round2(led.balanceDeltaTotal),
  };
}

function createZeroHitMap(spec: SystemSpec): Record<string, number> {
  return Object.fromEntries(spec.availableBugs.map((bugId) => [bugId, 0]));
}

function createDefaultFaults(): FaultConfig {
  return {
    delayMs: 0,
    http503Rate: 0,
    next503Count: 0,
    nextTimeoutCount: 0,
    timeoutHoldMs: 120,
  };
}

function clearTimers(ctx: MockSystemContext): void {
  for (const timer of ctx.timers) {
    clearTimeout(timer);
  }
  ctx.timers.clear();
  for (const res of ctx.activeStreams) {
    try {
      res.end();
    } catch {
      // Stream socket already closed.
    }
  }
  ctx.activeStreams.clear();
}

function scheduleCtxTimer(ctx: MockSystemContext, fn: () => void, ms: number) {
  const handle = setTimeout(() => {
    ctx.timers.delete(handle);
    fn();
  }, Math.max(0, ms));
  ctx.timers.add(handle);
  return handle;
}

function validateAndApplyBugs(ctx: MockSystemContext, rawInput: unknown): string[] {
  const allowed = ctx.allowedBugSet;
  const nextState: Record<string, boolean> = Object.fromEntries(ctx.spec.availableBugs.map((id) => [id, false]));

  if (Array.isArray(rawInput)) {
    const unknown = rawInput.filter((id) => typeof id !== 'string' || !allowed.has(id));
    if (unknown.length > 0) {
      throw new Error(`未知或跨原型非法 bugId (${ctx.spec.systemId}): ${unknown.join(', ')}`);
    }
    for (const id of rawInput) {
      nextState[String(id)] = true;
    }
    ctx.bugState = nextState;
    return getActiveBugList(ctx);
  }

  if (rawInput && typeof rawInput === 'object') {
    const rec = asRecord(rawInput);
    const keys = Object.keys(rec);
    const unknown = keys.filter((id) => !allowed.has(id));
    if (unknown.length > 0) {
      throw new Error(`未知或跨原型非法 bugId (${ctx.spec.systemId}): ${unknown.join(', ')}`);
    }
    for (const id of ctx.spec.availableBugs) {
      nextState[id] = id in rec ? Boolean(rec[id]) : Boolean(ctx.bugState[id]);
    }
    ctx.bugState = nextState;
    return getActiveBugList(ctx);
  }

  throw new Error('bugs 参数必须为字符串数组或布尔键值对象');
}

function getActiveBugList(ctx: MockSystemContext): string[] {
  return ctx.spec.availableBugs.filter((id) => ctx.bugState[id]);
}

function useBug(ctx: MockSystemContext, bugId: string): boolean {
  if (!ctx.bugState[bugId]) return false;
  ctx.faultHitCount[bugId] = (ctx.faultHitCount[bugId] || 0) + 1;
  return true;
}

function applyFaultConfig(ctx: MockSystemContext, cfg: AnyRecord = {}) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('faults 配置必须为对象');
  }
  if (cfg.reset === true) {
    ctx.faults = createDefaultFaults();
  }
  if (cfg.delayMs !== undefined) {
    ctx.faults.delayMs = Math.max(0, Number(cfg.delayMs) || 0);
  }
  if (cfg.http503Rate !== undefined) {
    const rate = Number(cfg.http503Rate);
    ctx.faults.http503Rate = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0;
  }
  if (cfg.next503Count !== undefined) {
    ctx.faults.next503Count = Math.max(0, Math.trunc(Number(cfg.next503Count) || 0));
  }
  if (cfg.forceNext503 === true) {
    ctx.faults.next503Count = Math.max(1, ctx.faults.next503Count);
  }
  if (cfg.nextTimeoutCount !== undefined) {
    ctx.faults.nextTimeoutCount = Math.max(0, Math.trunc(Number(cfg.nextTimeoutCount) || 0));
  }
  if (cfg.forceNextTimeout === true) {
    ctx.faults.nextTimeoutCount = Math.max(1, ctx.faults.nextTimeoutCount);
  }
  if (cfg.timeoutHoldMs !== undefined) {
    ctx.faults.timeoutHoldMs = Math.max(10, Number(cfg.timeoutHoldMs) || 120);
  }
  let expiredSessions = 0;
  if (cfg.expireSessions === true) {
    const info = ctx.db.prepare('UPDATE sessions SET expires_at = 1').run();
    expiredSessions = Number(info.changes || 0);
  }
  return { ok: true, faults: { ...ctx.faults }, expiredSessions };
}

function resetSystemState(ctx: MockSystemContext, opts: AnyRecord = {}) {
  clearTimers(ctx);
  ctx.captchas.clear();
  ctx.stalePublishedCache.clear();
  ctx.chatTurns.clear();
  ctx.exportJobs.clear();
  ctx.turnSeq = 0;
  ctx.exportSeq = 0;
  ctx.lastChatAnswer = '历史首轮基线结论：仓库盘点差异为零。';
  ctx.faults = createDefaultFaults();
  if (opts.clearBugs === true || opts.keepBugs === false) {
    ctx.bugState = Object.fromEntries(ctx.spec.availableBugs.map((id) => [id, false]));
  }
  ctx.faultHitCount = createZeroHitMap(ctx.spec);
  seedDatabase(ctx);
  return {
    ok: true,
    systemId: ctx.spec.systemId,
    recordsCount: ctx.initialTotals.recordsCount,
    activeBugs: getActiveBugList(ctx),
    faultHitCount: { ...ctx.faultHitCount },
  };
}

function buildAuditSnapshot(ctx: MockSystemContext) {
  const currentTotals = computeTotals(ctx.db);
  const recordsSample = ctx.db
    .prepare('SELECT * FROM entities ORDER BY seq ASC LIMIT 20')
    .all()
    .map((r) => serializeEntityRow(r as unknown as EntityRow));
  const ledgerEntries = ctx.db
    .prepare('SELECT * FROM ledger ORDER BY entry_id DESC LIMIT 80')
    .all();
  const writeLog = ctx.db
    .prepare('SELECT * FROM write_log ORDER BY log_id ASC LIMIT 120')
    .all();
  const tenantRows = ctx.db
    .prepare('SELECT tenant_id, COUNT(*) AS cnt FROM entities GROUP BY tenant_id ORDER BY tenant_id ASC')
    .all();
  const tenantCounts = Object.fromEntries(tenantRows.map((r) => { const rec = asRecord(r); return [String(rec.tenant_id), Number(rec.cnt)]; }));

  return {
    systemId: ctx.spec.systemId,
    archetype: ctx.spec.archetype,
    envName: ctx.spec.envName,
    initialTotals: { ...ctx.initialTotals },
    currentTotals,
    recordsCount: currentTotals.recordsCount,
    recordsSample,
    ledgerEntries,
    writeLog,
    activeBugs: getActiveBugList(ctx),
    faultHitCount: { ...ctx.faultHitCount },
    tenantCounts,
  };
}

function serializeEntityRow(row: EntityRow | null | undefined): SerializedEntity | null {
  if (!row) return null;
  let extra: unknown = {};
  try {
    extra = row.payload_json ? JSON.parse(row.payload_json) : {};
  } catch {
    extra = {};
  }
  return {
    id: row.id,
    seq: Number(row.seq),
    title: row.title,
    category: row.category,
    status: row.status,
    priority: row.priority,
    amount: round2(row.amount),
    fee: round2(row.fee),
    discount: round2(row.discount),
    payable: round2(row.payable),
    quantity: Number(row.quantity),
    stock: Number(row.stock),
    tenantId: row.tenant_id,
    ownerUsername: row.owner_username,
    couponCode: row.coupon_code,
    resolution: row.resolution,
    warehouseFrom: row.warehouse_from,
    warehouseTo: row.warehouse_to,
    sourceChannel: row.source_channel,
    extra,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sendBytes(req: IncomingMessage, res: ServerResponse, status: number, contentType: string, buf: Buffer, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (req.method === 'HEAD') {
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    sendBytes(req, res, status, 'application/json; charset=utf-8', buf, extraHeaders);
    return;
  }
  writeJson(res, status, payload, extraHeaders);
}

function sendHtml(req: IncomingMessage, res: ServerResponse, status: number, html: string, extraHeaders: Record<string, string> = {}): void {
  const buf = Buffer.from(html, 'utf8');
  sendBytes(req, res, status, 'text/html; charset=utf-8', buf, extraHeaders);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const seg of String(cookieHeader || '').split(';')) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim();
    const v = seg.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function extractAuthToken(req: IncomingMessage, cookieName: string): string | null {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[cookieName] || null;
}

function resolveSessionUser(ctx: MockSystemContext, req: IncomingMessage, applyTenantBug = false): SessionUser | null {
  const token = extractAuthToken(req, ctx.cookieName);
  if (!token) return null;
  const rawRow = ctx.db
    .prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
    .get(token, Date.now());
  if (!rawRow) return null;
  const row = rawRow as unknown as { token: string; username: string; role: string; tenant_id: string; display_name: string; email: string };
  let tenantId = row.tenant_id;
  if (applyTenantBug && ctx.spec.archetype === 'multitenant-saas' && useBug(ctx, 'session_tenant_confused')) {
    tenantId = tenantId === 'tenant_alpha' ? 'tenant_beta' : 'tenant_alpha';
  }
  return {
    token: row.token,
    username: row.username,
    role: row.role,
    tenantId,
    displayName: row.display_name,
    email: row.email,
  };
}

function recordWriteAudit(ctx: MockSystemContext, { idempotencyKey = null, action, entityId, user, status, payload }: { idempotencyKey?: string | null; action: string; entityId: string; user: SessionUser; status: number; payload: unknown }): void {
  if (ctx.spec.archetype === 'oa-approval' && useBug(ctx, 'audit_log_missing')) {
    return;
  }
  ctx.db.prepare(`
    INSERT INTO write_log (
      idempotency_key, action, entity_id, actor, role, tenant_id, response_status, response_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    idempotencyKey || null,
    action,
    entityId,
    user.username,
    user.role,
    user.tenantId,
    status,
    JSON.stringify(payload),
    nowIso(),
  );
}

function checkWritePermission(ctx: MockSystemContext, user: SessionUser): boolean {
  if (user.role !== 'auditor') return true;
  if (ctx.spec.archetype === 'multitenant-saas' && useBug(ctx, 'readonly_role_can_write')) {
    return true;
  }
  return false;
}

function readIdempotencyKey(req: IncomingMessage, body: AnyRecord): string {
  const headerVal = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
  const raw = headerVal ?? body?.idempotency_key ?? '';
  return String(raw).trim();
}

function lookupIdempotentReplay(ctx: MockSystemContext, idemKey: string): { status: number; body: AnyRecord } | null {
  if (!idemKey) return null;
  const rawExisting = ctx.db
    .prepare('SELECT response_status, response_json FROM write_log WHERE idempotency_key = ? ORDER BY log_id DESC LIMIT 1')
    .get(idemKey);
  if (!rawExisting) return null;
  const existing = rawExisting as unknown as { response_status: number; response_json: string };
  if (ctx.spec.archetype === 'ecommerce' && useBug(ctx, 'duplicate_order_on_retry')) {
    return null;
  }
  if (ctx.spec.archetype === 'microservice-gateway' && useBug(ctx, 'idempotency_key_ignored')) {
    return null;
  }
  return {
    status: Number(existing.response_status),
    body: { ...asRecord(JSON.parse(existing.response_json)), idempotentReplay: true },
  };
}

function handleLoginRoute(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, body: AnyRecord) {
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  if (!username || !password) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '账号与密码不能为空' });
  }

  const captchaId = String(body.captcha_id ?? '').trim();
  const captchaCode = String(body.captcha_code ?? '').trim();
  if (ctx.requireCaptcha || captchaId) {
    const rec = ctx.captchas.get(captchaId);
    ctx.captchas.delete(captchaId);
    if (!rec || Date.now() > rec.expiresAt || captchaCode.toUpperCase() !== rec.code.toUpperCase()) {
      return sendJson(req, res, 422, { ok: false, code: 'CAPTCHA_INVALID', message: '图形验证码错误或已过期' });
    }
  }

  const account = ctx.spec.accounts.find((acc) => acc.username === username);
  if (!account || !safeCompare(password, account.password)) {
    return sendJson(req, res, 401, { ok: false, code: 'INVALID_CREDENTIALS', message: '账号或密码不正确' });
  }

  const token = `mock-sess-${ctx.spec.shortCode}-${randomBytes(12).toString('hex')}`;
  const expiresAt = Date.now() + 86_400_000;
  ctx.db.prepare(`
    INSERT INTO sessions (token, username, role, tenant_id, display_name, email, is_static, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(token, account.username, account.role, account.tenantId, account.displayName, account.email, expiresAt, nowIso());

  const user = {
    username: account.username,
    role: account.role,
    roleLabel: account.roleLabel,
    displayName: account.displayName,
    email: account.email,
    tenantId: account.tenantId,
  };
  return sendJson(
    req,
    res,
    200,
    { ok: true, token, user },
    { 'Set-Cookie': `${ctx.cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax` },
  );
}

function buildListWhereClause(ctx: MockSystemContext, query: URLSearchParams, user: SessionUser): { whereSql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (ctx.spec.multiTenant) {
    const leak = useBug(ctx, 'cross_tenant_leak');
    if (!leak) {
      clauses.push('tenant_id = ?');
      params.push(user.tenantId);
    }
  }

  const isPublicScope = query.get('visibility') === 'public' || query.get('scope') === 'public' || user.role === 'buyer';
  if (ctx.spec.archetype === 'cms-publishing' && isPublicScope) {
    if (!useBug(ctx, 'draft_leaked_public')) {
      clauses.push("status = 'published'");
    }
  }

  const q = String(query.get('q') || '').trim();
  const status = String(query.get('status') || '').trim();
  const category = String(query.get('category') || '').trim();
  const hasFilter = Boolean(q || status || category);

  if (hasFilter && ctx.spec.archetype === 'bi-analytics' && useBug(ctx, 'filter_ignored')) {
    return { whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  if (status) {
    clauses.push('status = ?');
    params.push(status);
  }
  if (category) {
    clauses.push('category = ?');
    params.push(category);
  }
  if (q) {
    clauses.push('(id LIKE ? OR title LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }

  return { whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function resolveSortSql(sortParam: string): string {
  if (sortParam === 'seq_desc') return 'ORDER BY seq DESC';
  if (sortParam === 'amount_asc') return 'ORDER BY amount ASC, seq ASC';
  if (sortParam === 'amount_desc') return 'ORDER BY amount DESC, seq ASC';
  return 'ORDER BY seq ASC';
}

function handleListItems(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, query: URLSearchParams, user: SessionUser) {
  const limit = Math.min(200, Math.max(1, Number.parseInt(query.get('limit') || '10', 10) || 10));
  const page = Math.max(1, Number.parseInt(query.get('page') || '1', 10) || 1);
  const cursorRaw = String(query.get('cursor') || '').trim();
  const cursorOffset = cursorRaw.startsWith('cur_') ? Number.parseInt(cursorRaw.slice(4), 10) || 0 : 0;

  let offset = cursorRaw ? cursorOffset : (page - 1) * limit;
  if ((page >= 2 || offset > 0) && ctx.spec.archetype === 'bi-analytics' && useBug(ctx, 'page_2_duplicates_page_1')) {
    offset = 0;
  }

  const { whereSql, params } = buildListWhereClause(ctx, query, user);
  const sortSql = resolveSortSql(String(query.get('sort') || 'seq_asc').trim());

  const summary = asRecord(ctx.db.prepare(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(amount), 0) AS sumAmount,
      COALESCE(SUM(payable), 0) AS sumPayable,
      COALESCE(SUM(quantity), 0) AS sumQty,
      COALESCE(SUM(stock), 0) AS sumStock
    FROM entities ${whereSql}
  `).get(...params));

  const rows = ctx.db
    .prepare(`SELECT * FROM entities ${whereSql} ${sortSql} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  let items = rows.map((r) => serializeEntityRow(r as unknown as EntityRow)!);
  if (ctx.spec.archetype === 'cms-publishing' && ctx.stalePublishedCache.size > 0) {
    const hasStaleOnPage = items.some((it) => ctx.stalePublishedCache.has(it.id));
    if (hasStaleOnPage && useBug(ctx, 'unpublish_stale_cache')) {
      items = items.map((it) => (ctx.stalePublishedCache.has(it.id) ? { ...it, status: 'published' } : it));
    }
  }

  const pageAmount = round2(items.reduce((acc, it) => acc + it.amount, 0));
  let kpiTotalAmount = round2(summary.sumAmount);
  let kpiPageAmount = pageAmount;
  if (ctx.spec.archetype === 'bi-analytics' && useBug(ctx, 'kpi_sum_mismatch')) {
    kpiTotalAmount = round2(kpiTotalAmount + 1888.88);
    kpiPageAmount = round2(kpiPageAmount + 388.88);
  }

  const total = Number(summary.total);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length;
  const nextCursor = nextOffset < total ? `cur_${nextOffset}` : null;

  return sendJson(req, res, 200, {
    ok: true,
    items,
    total,
    page,
    limit,
    totalPages,
    nextCursor,
    kpi: {
      recordCount: total,
      totalAmount: kpiTotalAmount,
      totalPayable: round2(summary.sumPayable),
      totalQuantity: Number(summary.sumQty),
      totalStock: Number(summary.sumStock),
      pageAmount: kpiPageAmount,
      detailPageSum: pageAmount,
    },
    statuses: ctx.spec.statuses,
    categories: ctx.spec.categories,
  });
}

function normalizeTitleInput(ctx: MockSystemContext, rawTitle: unknown) {
  const trimmed = String(rawTitle ?? '').trim();
  if (!trimmed || trimmed.length > 160) return null;
  const hasDangerTag = /<|>/.test(trimmed);
  if (hasDangerTag && ctx.spec.archetype === 'cms-publishing') {
    if (useBug(ctx, 'title_xss_unescaped')) {
      return { title: trimmed, unsafeHtml: true };
    }
    return { title: escapeHtml(trimmed), unsafeHtml: false };
  }
  return { title: hasDangerTag ? escapeHtml(trimmed) : trimmed, unsafeHtml: false };
}

function computeMonetaryAndPriority(ctx: MockSystemContext, body: AnyRecord, quantity: number) {
  let rawAmount = Number(body.amount ?? 120);
  if (!Number.isFinite(rawAmount) || rawAmount < 0) return null;

  if (ctx.spec.archetype === 'crm-sales' && rawAmount > 0 && useBug(ctx, 'amount_truncated')) {
    rawAmount = rawAmount % 1 !== 0 ? Math.trunc(rawAmount) : Math.trunc(rawAmount / 10) * 10;
  }
  const amount = round2(rawAmount);

  let priority = String(body.priority || 'P0').trim().toUpperCase();
  if (!VALID_PRIORITIES.has(priority)) priority = 'P1';
  if (ctx.spec.archetype === 'ticket-aftersales' && (priority === 'P0' || priority === 'P2') && useBug(ctx, 'priority_inverted')) {
    priority = priority === 'P0' ? 'P2' : 'P0';
  }

  const couponCode = String(body.coupon_code ?? '').trim().toUpperCase();
  const qualifiesDiscount = ctx.spec.archetype === 'ecommerce' && (couponCode === 'SAVE20' || amount >= 100);
  const discount = qualifiesDiscount ? 20 : 0;

  let fee = ctx.spec.archetype === 'finance-settlement'
    ? round2(body.fee !== undefined ? Number(body.fee) : Math.max(5, amount * 0.02))
    : round2(Number(body.fee || 0));
  if (!Number.isFinite(fee)) fee = 0;

  let payable = round2(amount - discount - fee);
  if (qualifiesDiscount && ctx.spec.archetype === 'ecommerce' && useBug(ctx, 'coupon_math_wrong')) {
    payable = round2(amount + discount - fee);
  }
  if (ctx.spec.archetype === 'finance-settlement' && fee !== 0 && useBug(ctx, 'fee_sign_flipped')) {
    payable = round2(amount + Math.abs(fee));
  }

  return { amount, priority, couponCode, discount, fee, payable: Math.max(0, payable), quantity };
}

function handleCreateItem(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, body: AnyRecord, user: SessionUser, sourceOverride = '') {
  if (!checkWritePermission(ctx, user)) {
    return sendJson(req, res, 403, { ok: false, code: 'FORBIDDEN_READONLY', message: '当前角色仅具备只读审计权限' });
  }

  const idemKey = readIdempotencyKey(req, body);
  const replay = lookupIdempotentReplay(ctx, idemKey);
  if (replay) {
    return sendJson(req, res, replay.status, replay.body);
  }

  const titleObj = normalizeTitleInput(ctx, body.title);
  const quantity = Number(body.quantity ?? 1);
  if (!titleObj || !Number.isInteger(quantity) || quantity < 1) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '标题必填且数量必须为正整数' });
  }

  const calc = computeMonetaryAndPriority(ctx, body, quantity);
  if (!calc) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '金额字段必须为非负有效数字' });
  }

  const refRow = ctx.db.prepare('SELECT id, stock FROM entities ORDER BY seq ASC LIMIT 1').get() as { id: string; stock: number } | undefined;
  const baseStock = body.stock !== undefined ? Number(body.stock) : (refRow ? Number(refRow.stock) : 30);
  if (ctx.spec.archetype === 'erp-wms' && quantity > baseStock) {
    if (!useBug(ctx, 'negative_stock_allowed')) {
      return sendJson(req, res, 422, { ok: false, code: 'EXCEED_STOCK', message: '可用库存不足，禁止负库存出库' });
    }
  }

  const sourceChannel = sourceOverride || String(body.source_channel || 'web');
  if (sourceChannel === 'iframe' && ctx.spec.archetype === 'browser-complex-ui' && useBug(ctx, 'iframe_submit_lost')) {
    return sendJson(req, res, 200, { ok: true, lost: true, message: '内嵌表单已接收' });
  }
  if (ctx.spec.archetype === 'microservice-gateway' && useBug(ctx, 'http_200_soft_500')) {
    return sendJson(req, res, 200, { ok: false, code: 500, message: '网关下游服务软故障（HTTP 200）' });
  }

  const seq = ctx.nextSeq;
  const id = `${ctx.spec.entityPrefix}${String(seq).padStart(3, '0')}`;
  const category = String(body.category || ctx.spec.categories[0]).trim();
  const status = typeof body.status === 'string' && ctx.spec.statuses.includes(body.status) ? body.status : ctx.spec.statuses[0]!;
  const ts = nowIso();
  const skipStockDeduct = ctx.spec.archetype === 'ecommerce' && useBug(ctx, 'stock_not_deducted');
  const stockDelta = skipStockDeduct ? 0 : -quantity;
  const resultingStock = baseStock + stockDelta;

  if (ctx.spec.archetype === 'ecommerce' && useBug(ctx, 'soft_200_error')) {
    return sendJson(req, res, 200, {
      ok: true,
      softDropped: true,
      item: { id, seq, title: titleObj.title, category, status, amount: calc.amount, payable: calc.payable, quantity, stock: resultingStock },
    });
  }

  if (ctx.spec.archetype === 'microservice-gateway' && useBug(ctx, 'downstream_partial_commit')) {
    ctx.db.prepare(`
      INSERT INTO ledger (entity_id, entry_type, direction, debit, credit, stock_delta, balance_delta, tenant_id, actor, note, created_at)
      VALUES (?, 'upstream_deduct', 'debit_only', ?, 0, ?, ?, ?, ?, '上游预扣款已提交但下游建单失败', ?)
    `).run(id, calc.payable, -quantity, -calc.payable, user.tenantId, user.username, ts);
    return sendJson(req, res, 502, { ok: false, code: 'DOWNSTREAM_PARTIAL_COMMIT', message: '上游扣款已提交，下游建单失败且未回滚' });
  }

  const creditEntry = ctx.spec.archetype === 'finance-settlement' && useBug(ctx, 'ledger_imbalance') ? 0 : calc.payable;
  const payloadJson = JSON.stringify({ unsafeHtml: titleObj.unsafeHtml });

  ctx.db.exec('BEGIN IMMEDIATE');
  try {
    ctx.nextSeq += 1;
    if (refRow && !skipStockDeduct && ctx.spec.archetype === 'ecommerce') {
      ctx.db.prepare('UPDATE entities SET stock = stock - ?, updated_at = ? WHERE id = ?').run(quantity, ts, refRow.id);
    }
    ctx.db.prepare(`
      INSERT INTO entities (
        id, seq, title, category, status, priority, amount, fee, discount, payable,
        quantity, stock, tenant_id, owner_username, coupon_code, resolution,
        warehouse_from, warehouse_to, source_channel, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'WH-A', 'WH-B', ?, ?, ?, ?)
    `).run(
      id, seq, titleObj.title, category, status, calc.priority, calc.amount, calc.fee, calc.discount, calc.payable,
      quantity, skipStockDeduct ? baseStock : Math.max(ctx.spec.archetype === 'erp-wms' ? -999999 : 0, resultingStock),
      user.tenantId, user.username, calc.couponCode, String(body.resolution || ''), sourceChannel, payloadJson, ts, ts,
    );
    ctx.db.prepare(`
      INSERT INTO ledger (entity_id, entry_type, direction, debit, credit, stock_delta, balance_delta, tenant_id, actor, note, created_at)
      VALUES (?, 'create', 'entry', ?, ?, ?, ?, ?, ?, '新增业务单据入账', ?)
    `).run(id, calc.payable, creditEntry, stockDelta, calc.payable, user.tenantId, user.username, ts);
    const created = serializeEntityRow(ctx.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as unknown as EntityRow);
    const responsePayload = { ok: true, item: created };
    recordWriteAudit(ctx, { idempotencyKey: idemKey, action: 'create', entityId: id, user, status: 201, payload: responsePayload });
    ctx.db.exec('COMMIT');
    return sendJson(req, res, 201, responsePayload);
  } catch (err) {
    ctx.db.exec('ROLLBACK');
    throw err;
  }
}

function resolveTargetEntityRow(ctx: MockSystemContext, requestedId: string, user: SessionUser, isMutation = false): EntityRow | null {
  let row = ctx.db.prepare('SELECT * FROM entities WHERE id = ?').get(requestedId) as unknown as EntityRow | undefined;
  if (!row) return null;
  if (ctx.spec.multiTenant && row.tenant_id !== user.tenantId && !ctx.bugState.cross_tenant_leak) {
    return null;
  }
  if (isMutation && ctx.spec.archetype === 'browser-complex-ui' && row.seq > 1 && useBug(ctx, 'row_action_wrong_id')) {
    const firstRow = ctx.db.prepare('SELECT * FROM entities ORDER BY seq ASC LIMIT 1').get() as unknown as EntityRow | undefined;
    if (firstRow) row = firstRow;
  }
  return row;
}

function handlePatchItem(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, requestedId: string, body: AnyRecord, user: SessionUser) {
  if (!checkWritePermission(ctx, user)) {
    return sendJson(req, res, 403, { ok: false, code: 'FORBIDDEN_READONLY', message: '当前角色仅具备只读审计权限' });
  }
  const row = resolveTargetEntityRow(ctx, requestedId, user, true);
  if (!row) {
    return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '目标业务记录不存在' });
  }

  const nextTitleObj = body.title !== undefined ? normalizeTitleInput(ctx, body.title) : { title: row.title, unsafeHtml: false };
  if (!nextTitleObj) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '标题不合法' });
  }
  const nextQty = body.quantity !== undefined ? Number(body.quantity) : Number(row.quantity);
  if (!Number.isInteger(nextQty) || nextQty < 1) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '数量必须为正整数' });
  }
  const calc = computeMonetaryAndPriority(
    ctx,
    {
      amount: body.amount !== undefined ? body.amount : row.amount,
      priority: body.priority !== undefined ? body.priority : row.priority,
      fee: body.fee !== undefined ? body.fee : row.fee,
      coupon_code: body.coupon_code !== undefined ? body.coupon_code : row.coupon_code,
    },
    nextQty,
  );
  if (!calc) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '金额必须为有效非负数字' });
  }

  const nextCategory = body.category !== undefined ? String(body.category).trim() : row.category;
  const nextResolution = body.resolution !== undefined ? String(body.resolution).trim() : row.resolution;
  const ts = nowIso();

  if (ctx.spec.archetype === 'erp-wms' && useBug(ctx, 'edit_not_persisted')) {
    const fakePreview = { ...serializeEntityRow(row), title: nextTitleObj.title, amount: calc.amount, quantity: nextQty };
    return sendJson(req, res, 200, { ok: true, persisted: false, item: fakePreview });
  }

  ctx.db.prepare(`
    UPDATE entities
    SET title = ?, category = ?, priority = ?, amount = ?, fee = ?, discount = ?, payable = ?,
        quantity = ?, resolution = ?, payload_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nextTitleObj.title, nextCategory, calc.priority, calc.amount, calc.fee, calc.discount, calc.payable,
    nextQty, nextResolution, JSON.stringify({ unsafeHtml: nextTitleObj.unsafeHtml }), ts, row.id,
  );
  const updated = serializeEntityRow(ctx.db.prepare('SELECT * FROM entities WHERE id = ?').get(row.id) as unknown as EntityRow);
  const payload = { ok: true, item: updated };
  recordWriteAudit(ctx, { action: 'patch', entityId: row.id, user, status: 200, payload });
  return sendJson(req, res, 200, payload);
}

function validateTransitionGuards(ctx: MockSystemContext, row: EntityRow, action: string, rule: TransitionRule, body: AnyRecord, user: SessionUser): { ok: true; extraRefund?: boolean } | { ok: false; status: number; code: string; message: string } {
  const userLevel = ROLE_LEVEL[user.role] || 1;
  const requiredLevel = ROLE_LEVEL[rule.minRole] || 1;
  if (userLevel < requiredLevel) {
    if (ctx.spec.archetype === 'oa-approval' && (action === 'approve_l1' || action === 'approve_l2') && useBug(ctx, 'unauthorized_approve')) {
      return { ok: true };
    }
    return { ok: false, status: 403, code: 'FORBIDDEN_ROLE', message: `角色 ${user.role} 无权执行 ${action}` };
  }

  if (!rule.from.includes(row.status)) {
    if (ctx.spec.archetype === 'crm-sales' && action === 'win' && (row.status === 'lead' || row.status === 'qualified') && useBug(ctx, 'stage_skip_guard_broken')) {
      return { ok: true };
    }
    if (ctx.spec.archetype === 'oa-approval' && action === 'payout' && row.status === 'rejected' && useBug(ctx, 'rejected_still_payable')) {
      return { ok: true };
    }
    if (ctx.spec.archetype === 'finance-settlement' && action === 'refund' && row.status === 'refunded' && useBug(ctx, 'double_refund')) {
      return { ok: true, extraRefund: true };
    }
    return { ok: false, status: 409, code: 'ILLEGAL_TRANSITION', message: `状态 ${row.status} 不允许执行动作 ${action}` };
  }

  if (ctx.spec.archetype === 'ticket-aftersales' && (action === 'resolve' || action === 'close')) {
    const resolutionText = String(body.resolution ?? row.resolution ?? '').trim();
    if (!resolutionText && !useBug(ctx, 'close_without_resolution')) {
      return { ok: false, status: 422, code: 'RESOLUTION_REQUIRED', message: '完结售后工单必须填写非空处理意见' };
    }
  }
  return { ok: true };
}

function applyTransitionSideEffects(ctx: MockSystemContext, row: EntityRow, action: string, targetStatus: string, body: AnyRecord, user: SessionUser, ts: string) {
  let stockAfter = Number(row.stock);
  let stockDelta = 0;
  let payableAfter = round2(row.payable);
  let debit = 0;
  let credit = 0;

  if (ctx.spec.archetype === 'erp-wms' && action === 'transfer') {
    const moveQty = Math.max(1, Number(body.quantity ?? row.quantity));
    if (moveQty > stockAfter && !useBug(ctx, 'negative_stock_allowed')) {
      return { error: { status: 422, code: 'EXCEED_STOCK', message: '调拨数量超出当前可用库存' } };
    }
    if (useBug(ctx, 'transfer_balance_drift')) {
      stockDelta = -moveQty;
      stockAfter -= moveQty;
    }
  }

  if (ctx.spec.archetype === 'oa-approval' && targetStatus === 'rejected') {
    if (!useBug(ctx, 'rejected_still_payable')) {
      payableAfter = 0;
    }
  }

  if (ctx.spec.archetype === 'finance-settlement') {
    if (action === 'refund') {
      const refundBasis = row.payable > 0 ? row.payable : Math.max(0, row.amount - row.fee);
      debit = round2(refundBasis);
      credit = useBug(ctx, 'ledger_imbalance') ? 0 : debit;
      payableAfter = 0;
    } else {
      debit = round2(row.payable);
      credit = useBug(ctx, 'ledger_imbalance') ? 0 : debit;
    }
  }

  if (ctx.spec.archetype === 'cms-publishing') {
    if (targetStatus === 'unpublished') ctx.stalePublishedCache.add(row.id);
    if (targetStatus === 'published') ctx.stalePublishedCache.delete(row.id);
  }

  const nextResolution = body.resolution !== undefined ? String(body.resolution).trim() : row.resolution;
  const persistedStatus = ctx.spec.archetype === 'ticket-aftersales' && useBug(ctx, 'status_stuck_open')
    ? 'open'
    : targetStatus;

  ctx.db.prepare(`
    UPDATE entities SET status = ?, stock = ?, payable = ?, resolution = ?, updated_at = ? WHERE id = ?
  `).run(persistedStatus, stockAfter, payableAfter, nextResolution, ts, row.id);

  if (stockDelta !== 0 || debit !== 0 || credit !== 0) {
    ctx.db.prepare(`
      INSERT INTO ledger (entity_id, entry_type, direction, debit, credit, stock_delta, balance_delta, tenant_id, actor, note, created_at)
      VALUES (?, ?, 'transition', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, action, debit, credit, stockDelta, action === 'refund' ? -debit : 0, user.tenantId, user.username, `流转动作:${action}`, ts);
  }
  return { error: null };
}

function handleTransitionItem(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, requestedId: string, body: AnyRecord, user: SessionUser) {
  if (!checkWritePermission(ctx, user)) {
    return sendJson(req, res, 403, { ok: false, code: 'FORBIDDEN_READONLY', message: '当前角色仅具备只读审计权限' });
  }
  if (ctx.spec.archetype === 'microservice-gateway' && useBug(ctx, 'http_200_soft_500')) {
    return sendJson(req, res, 200, { ok: false, code: 500, message: '网关状态流转软错误（HTTP 200）' });
  }

  const row = resolveTargetEntityRow(ctx, requestedId, user, true);
  if (!row) {
    return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '目标业务记录不存在' });
  }

  if (ctx.spec.archetype === 'browser-complex-ui' && body.via !== 'direct_bypass' && useBug(ctx, 'modal_confirm_noop')) {
    return sendJson(req, res, 200, { ok: true, noop: true, item: serializeEntityRow(row) });
  }

  const action = String(body.action || ctx.spec.defaultAction).trim();
  const rule = ctx.spec.transitions[action];
  if (!rule) {
    return sendJson(req, res, 422, { ok: false, code: 'UNKNOWN_ACTION', message: `不支持的流转动作: ${action}` });
  }

  const guard = validateTransitionGuards(ctx, row, action, rule, body, user);
  if (!guard.ok) {
    return sendJson(req, res, guard.status, { ok: false, code: guard.code, message: guard.message });
  }

  const ts = nowIso();
  const side = applyTransitionSideEffects(ctx, row, action, rule.to, body, user, ts);
  if (side.error) {
    return sendJson(req, res, side.error.status, { ok: false, code: side.error.code, message: side.error.message });
  }

  const updated = serializeEntityRow(ctx.db.prepare('SELECT * FROM entities WHERE id = ?').get(row.id) as unknown as EntityRow);
  const payload = { ok: true, action, targetId: row.id, item: updated };
  recordWriteAudit(ctx, { action: `transition:${action}`, entityId: row.id, user, status: 200, payload });
  return sendJson(req, res, 200, payload);
}

function handleDeleteItem(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, requestedId: string, user: SessionUser) {
  if (!checkWritePermission(ctx, user)) {
    return sendJson(req, res, 403, { ok: false, code: 'FORBIDDEN_READONLY', message: '当前角色仅具备只读审计权限' });
  }
  const row = resolveTargetEntityRow(ctx, requestedId, user, true);
  if (!row) {
    return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '目标业务记录不存在' });
  }

  if (ctx.spec.archetype === 'crm-sales' && useBug(ctx, 'delete_noop')) {
    return sendJson(req, res, 200, { ok: true, deletedId: row.id, noop: true });
  }

  ctx.db.prepare('DELETE FROM entities WHERE id = ?').run(row.id);
  const payload = { ok: true, deletedId: row.id };
  recordWriteAudit(ctx, { action: 'delete', entityId: row.id, user, status: 200, payload });
  return sendJson(req, res, 200, payload);
}

function startAiChatTurn(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, body: AnyRecord, user: SessionUser) {
  const prompt = String(body.prompt ?? '').trim();
  if (!prompt) {
    return sendJson(req, res, 422, { ok: false, code: 'VALIDATION', message: '对话输入不能为空' });
  }
  ctx.turnSeq += 1;
  const turnId = `turn-${ctx.turnSeq}`;
  const messageId = `msg-${ctx.turnSeq}`;
  const wrongAnswer = ctx.spec.archetype === 'ai-chat-async' && useBug(ctx, 'wrong_turn_answer');
  const truncated = ctx.spec.archetype === 'ai-chat-async' && useBug(ctx, 'stream_truncated_no_complete');

  const chunks = wrongAnswer
    ? ['[串轮缓存] ', '上一轮残留答复：', ctx.lastChatAnswer, ' [WRONG_TURN]']
    : [`[${turnId}] `, `收到提问「${prompt.slice(0, 28)}」：`, '已完成业务库实时检索，', '核验结论一致通过。'];

  if (!wrongAnswer) {
    ctx.lastChatAnswer = chunks.join('');
  }

  const seq = ctx.nextSeq;
  ctx.nextSeq += 1;
  const entityId = `${ctx.spec.entityPrefix}${String(seq).padStart(3, '0')}`;
  const ts = nowIso();
  ctx.db.prepare(`
    INSERT INTO entities (
      id, seq, title, category, status, priority, amount, fee, discount, payable,
      quantity, stock, tenant_id, owner_username, coupon_code, resolution,
      warehouse_from, warehouse_to, source_channel, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, '流式问答', 'streaming', 'P1', 0, 0, 0, 0, 1, 0, ?, ?, '', '', 'WH-A', 'WH-B', 'chat', ?, ?, ?)
  `).run(entityId, seq, `对话:${prompt.slice(0, 32)}`, user.tenantId, user.username, JSON.stringify({ turnId, messageId }), ts, ts);

  const turn: ChatTurnRecord = {
    turnId,
    messageId,
    entityId,
    prompt,
    chunks,
    deliveredChunks: 0,
    text: '',
    status: 'streaming',
    truncated,
    startedAt: ts,
    completedAt: null,
  };
  ctx.chatTurns.set(turnId, turn);

  const stepInterval = ctx.streamChunkIntervalMs;
  const maxChunks = truncated ? 2 : chunks.length;
  for (let i = 0; i < maxChunks; i += 1) {
    scheduleCtxTimer(ctx, () => {
      turn.deliveredChunks = i + 1;
      turn.text += chunks[i];
      if (!truncated && i === maxChunks - 1) {
        turn.status = 'completed';
        turn.completedAt = nowIso();
        ctx.db.prepare('UPDATE entities SET status = ?, resolution = ?, updated_at = ? WHERE id = ?')
          .run('completed', turn.text, turn.completedAt, entityId);
      }
    }, stepInterval * (i + 1));
  }

  return sendJson(req, res, 200, {
    ok: true,
    turnId,
    messageId,
    entityId,
    status: 'streaming',
    streamUrl: `/api/chat/stream?turnId=${encodeURIComponent(turnId)}`,
  });
}

function streamAiChatTurn(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
  const turnId = String(query.get('turnId') || '').trim();
  const turn = ctx.chatTurns.get(turnId);
  if (!turn) {
    return sendJson(req, res, 404, { ok: false, code: 'TURN_NOT_FOUND', message: '未找到指定对话轮次' });
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  ctx.activeStreams.add(res);
  req.on('close', () => ctx.activeStreams.delete(res));

  const stepInterval = ctx.streamChunkIntervalMs;
  const maxChunks = turn.truncated ? 2 : turn.chunks.length;
  let emittedText = '';

  for (let i = 0; i < maxChunks; i += 1) {
    scheduleCtxTimer(ctx, () => {
      if (!ctx.activeStreams.has(res)) return;
      emittedText += turn.chunks[i];
      const isFinal = !turn.truncated && i === maxChunks - 1;
      const frame = {
        turnId: turn.turnId,
        messageId: turn.messageId,
        chunkIndex: i,
        chunk: turn.chunks[i],
        text: emittedText,
        status: isFinal ? 'completed' : 'streaming',
      };
      res.write(`${JSON.stringify(frame)}\n`);
      if (isFinal || (turn.truncated && i === maxChunks - 1)) {
        ctx.activeStreams.delete(res);
        res.end();
      }
    }, stepInterval * (i + 1));
  }
  return undefined;
}

function submitExportJob(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, body: AnyRecord, user: SessionUser) {
  ctx.exportSeq += 1;
  const jobId = `exp-${ctx.exportSeq}`;
  const stuck = ctx.spec.archetype === 'ai-chat-async' && useBug(ctx, 'export_job_stuck');
  const seq = ctx.nextSeq;
  ctx.nextSeq += 1;
  const entityId = `${ctx.spec.entityPrefix}${String(seq).padStart(3, '0')}`;
  const title = String(body.name || `批量导出任务-${ctx.exportSeq}`).trim();
  const ts = nowIso();

  ctx.db.prepare(`
    INSERT INTO entities (
      id, seq, title, category, status, priority, amount, fee, discount, payable,
      quantity, stock, tenant_id, owner_username, coupon_code, resolution,
      warehouse_from, warehouse_to, source_channel, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, '批量报告导出', 'queued', 'P1', 0, 0, 0, 0, 1, 0, ?, ?, '', '', 'WH-A', 'WH-B', 'export', ?, ?, ?)
  `).run(entityId, seq, title, user.tenantId, user.username, JSON.stringify({ jobId }), ts, ts);

  const job: ExportJobRecord = {
    jobId,
    entityId,
    name: title,
    status: 'running',
    progress: 45,
    stuck,
    downloadUrl: null,
    createdAt: ts,
    finishedAt: null,
  };
  ctx.exportJobs.set(jobId, job);

  if (!stuck) {
    scheduleCtxTimer(ctx, () => {
      job.status = 'completed';
      job.progress = 100;
      job.finishedAt = nowIso();
      job.downloadUrl = `/api/exports/${jobId}/download`;
      ctx.db.prepare('UPDATE entities SET status = ?, resolution = ?, updated_at = ? WHERE id = ?')
        .run('completed', job.downloadUrl, job.finishedAt, entityId);
    }, 120);
  } else {
    ctx.db.prepare('UPDATE entities SET status = ?, updated_at = ? WHERE id = ?').run('streaming', ts, entityId);
  }

  return sendJson(req, res, 202, { ok: true, job });
}

function renderLoginHtml(spec: SystemSpec): string {
  const safeName = escapeHtml(spec.name);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} - 登录</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f4f6f9; margin: 0; display: grid; place-items: center; min-height: 100vh; }
    main { background: #fff; border: 1px solid #d0d7de; border-radius: 10px; padding: 24px; width: 360px; box-shadow: 0 4px 14px rgba(0,0,0,0.05); }
    h1 { font-size: 18px; margin: 0 0 6px; }
    .sub { font-size: 12px; color: #57606a; margin-bottom: 16px; }
    label { display: block; font-size: 13px; margin: 10px 0 4px; font-weight: 600; }
    input { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #d0d7de; border-radius: 6px; font-size: 13px; }
    .cap-row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
    button { margin-top: 14px; width: 100%; padding: 9px 12px; background: #0969da; color: #fff; border: 0; border-radius: 6px; font-size: 14px; cursor: pointer; }
    button.alt { width: auto; margin-top: 0; background: #eaeef2; color: #1f2328; font-size: 12px; }
    #login-error { margin-top: 10px; padding: 8px; border-radius: 6px; background: #ffebe9; color: #cf222e; font-size: 12px; }
  </style>
</head>
<body>
  <main aria-label="登录面板">
    <h1>${safeName}</h1>
    <div class="sub">业务域：${escapeHtml(spec.domainLabel)} · 环境：${escapeHtml(spec.envName)} · 版本：v1.0</div>
    <label for="login-username">账号</label>
    <input id="login-username" type="text" aria-label="账号" placeholder="请输入账号" autocomplete="username" />
    <label for="login-password">密码</label>
    <input id="login-password" type="password" aria-label="密码" placeholder="请输入密码" autocomplete="current-password" />
    <label for="login-captcha">图形验证码（可选）</label>
    <div class="cap-row">
      <img id="captcha-img" alt="图形验证码" width="132" height="44" />
      <button id="captcha-refresh-btn" class="alt" type="button">刷新</button>
    </div>
    <input id="login-captcha" type="text" aria-label="图形验证码" placeholder="填入上方字符（可选）" style="margin-top:6px" />
    <button id="login-submit-btn" type="button">登录系统</button>
    <div id="login-error" role="alert" data-testid="login-error" hidden></div>
  </main>
  <script>
    let currentCaptchaId = '';
    async function refreshCaptcha() {
      const r = await fetch('/api/captcha', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      currentCaptchaId = d.captcha_id;
      document.querySelector('#captcha-img').src = d.image_url;
    }
    async function submitLogin() {
      const errBox = document.querySelector('#login-error');
      errBox.hidden = true;
      const username = document.querySelector('#login-username').value.trim();
      const password = document.querySelector('#login-password').value;
      const captchaCode = document.querySelector('#login-captcha').value.trim();
      const payload = { username, password };
      if (captchaCode) {
        payload.captcha_id = currentCaptchaId;
        payload.captcha_code = captchaCode;
      }
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) {
        errBox.textContent = d.message || '登录失败';
        errBox.hidden = false;
        await refreshCaptcha();
        return;
      }
      location.assign('/app');
    }
    document.querySelector('#captcha-refresh-btn').addEventListener('click', refreshCaptcha);
    document.querySelector('#login-submit-btn').addEventListener('click', submitLogin);
    document.querySelector('#login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitLogin(); });
    refreshCaptcha();
  </script>
</body>
</html>`;
}

function renderEmbedFrameHtml(spec: SystemSpec): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(spec.name)} - 内嵌快速录单</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 12px; background: #f8fafc; font-size: 13px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    input { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; }
    button { padding: 6px 12px; background: #0f766e; color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    #iframe-result { margin-top: 6px; font-size: 12px; color: #0f766e; }
  </style>
</head>
<body>
  <section aria-label="内嵌快速录单表单">
    <div class="row">
      <input id="iframe-title" type="text" aria-label="内嵌单据标题" placeholder="输入内嵌录单标题" />
      <input id="iframe-amount" type="number" aria-label="内嵌单据金额" value="260" />
      <button id="iframe-submit-btn" type="button">提交内嵌表单</button>
    </div>
    <div id="iframe-result" data-testid="iframe-result"></div>
  </section>
  <script>
    document.querySelector('#iframe-submit-btn').addEventListener('click', async () => {
      const title = document.querySelector('#iframe-title').value.trim() || '内嵌快捷录单';
      const amount = Number(document.querySelector('#iframe-amount').value || 260);
      const r = await fetch('/api/iframe-submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, amount, quantity: 1 }),
      });
      const d = await r.json();
      document.querySelector('#iframe-result').textContent = d.ok ? '内嵌提交已响应' : (d.message || '提交失败');
      window.parent.postMessage({ type: 'mock-iframe-submitted' }, '*');
    });
  </script>
</body>
</html>`;
}

function renderSpecialPanels(spec: SystemSpec): string {
  const blocks: string[] = [];
  if (spec.archetype === 'browser-complex-ui') {
    blocks.push(`
    <section class="panel" aria-label="内嵌表单与懒加载区">
      <h2>同源内嵌录单 (iframe) 与懒加载面板</h2>
      <iframe id="complex-embed-frame" title="内嵌快速录单" src="/embed-frame" style="width:100%;height:86px;border:1px solid #d0d7de;border-radius:6px;"></iframe>
      <div style="margin-top:10px;">
        <button id="load-lazy-btn" class="secondary" type="button">加载扩展分析面板</button>
        <div id="lazy-panel-box" data-testid="lazy-panel-box" style="margin-top:6px;font-size:12px;color:#334155;">尚未加载</div>
      </div>
    </section>`);
  }
  if (spec.archetype === 'ai-chat-async') {
    blocks.push(`
    <section class="panel" aria-label="AI流式对话与异步导出区">
      <h2>AI 实时流式对话 &amp; 异步批量导出</h2>
      <div id="chat-status" data-testid="chat-status" data-turn-status="idle" style="font-size:12px;color:#475569;margin-bottom:6px;">当前状态: 空闲</div>
      <div class="bar">
        <input id="chat-input" type="text" aria-label="对话输入框" placeholder="输入业务核验问题..." />
        <button id="chat-send-btn" type="button">发送消息</button>
        <button id="export-submit-btn" class="secondary" type="button">发起异步导出</button>
      </div>
      <div id="chat-messages" data-testid="chat-messages" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;"></div>
      <div id="export-job-list" data-testid="export-job-list" style="margin-top:8px;font-size:12px;"></div>
    </section>`);
  }
  return blocks.join('\n');
}

function buildWorkbenchClientScript(spec: SystemSpec): string {
  return `
    const DEFAULT_ACTION = ${JSON.stringify(spec.defaultAction)};
    const IS_AI_ARCH = ${JSON.stringify(spec.archetype === 'ai-chat-async')};
    const IS_COMPLEX_UI = ${JSON.stringify(spec.archetype === 'browser-complex-ui')};
    const state = { page: 1, limit: 10, q: '', status: '', modalTargetId: '', editingId: '' };

    async function loadList() {
      const qs = new URLSearchParams({ page: String(state.page), limit: String(state.limit) });
      if (state.q) qs.set('q', state.q);
      if (state.status) qs.set('status', state.status);
      const r = await fetch('/api/items?' + qs.toString(), { cache: 'no-store' });
      if (r.status === 401) { location.assign('/login'); return; }
      const d = await r.json();
      if (!d.ok) return;
      document.querySelector('#kpi-count').textContent = String(d.kpi.recordCount);
      document.querySelector('#kpi-total-amount').textContent = String(d.kpi.totalAmount);
      document.querySelector('#kpi-page-amount').textContent = String(d.kpi.pageAmount);
      document.querySelector('#kpi-stock').textContent = String(d.kpi.totalStock);
      document.querySelector('#page-indicator').textContent = '第 ' + d.page + ' / ' + d.totalPages + ' 页';
      renderRows(d.items);
    }

    function renderRows(items) {
      const tbody = document.querySelector('#entity-tbody');
      tbody.replaceChildren();
      for (const it of items) {
        const tr = document.createElement('tr');
        tr.dataset.rowId = it.id;
        const cols = [it.id, it.title, it.status, String(it.amount), String(it.stock)];
        for (const text of cols) {
          const td = document.createElement('td');
          td.textContent = text;
          tr.append(td);
        }
        const actTd = document.createElement('td');
        actTd.className = 'ops-cell';
        const detailBtn = document.createElement('button');
        detailBtn.type = 'button';
        detailBtn.className = 'secondary';
        detailBtn.dataset.testid = 'detail-' + it.id;
        detailBtn.textContent = '查看详情';
        detailBtn.addEventListener('click', () => showDetail(it.id));

        const reviewBtn = document.createElement('button');
        reviewBtn.type = 'button';
        reviewBtn.dataset.testid = 'review-' + it.id;
        reviewBtn.textContent = '审核';
        reviewBtn.addEventListener('click', () => openConfirmModal(it.id, it.title));

        const hoverSpan = document.createElement('span');
        hoverSpan.className = 'hover-tools';
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'secondary';
        editBtn.dataset.testid = 'edit-' + it.id;
        editBtn.textContent = '编辑';
        editBtn.addEventListener('click', () => openEditModal(it));
        hoverSpan.append(editBtn);

        actTd.append(detailBtn, reviewBtn, hoverSpan);
        tr.append(actTd);
        tbody.append(tr);
      }
    }

    async function showDetail(id) {
      const r = await fetch('/api/items/' + encodeURIComponent(id), { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      const box = document.querySelector('#detail-panel');
      box.hidden = false;
      box.textContent = '详情 [' + d.item.id + '] ' + d.item.title + ' | 状态: ' + d.item.status + ' | 实付: ' + d.item.payable + ' | 租户: ' + d.item.tenantId;
    }

    function openConfirmModal(id, title) {
      state.modalTargetId = id;
      document.querySelector('#confirm-modal-desc').textContent = '确认对单据 ' + id + ' (' + title + ') 执行审核流转？';
      document.querySelector('#confirm-resolution').value = '审核通过';
      document.querySelector('#confirm-modal').hidden = false;
    }

    function openEditModal(item) {
      state.editingId = item ? item.id : '';
      document.querySelector('#form-modal-title').textContent = item ? ('编辑 ' + item.id) : '新增业务记录';
      document.querySelector('#form-title').value = item ? item.title : '';
      document.querySelector('#form-amount').value = item ? String(item.amount) : '160';
      document.querySelector('#form-qty').value = item ? String(item.quantity) : '1';
      document.querySelector('#form-coupon').value = item ? item.couponCode : '';
      document.querySelector('#form-modal').hidden = false;
    }

    document.querySelector('#confirm-accept-btn').addEventListener('click', async () => {
      const id = state.modalTargetId;
      const resolution = document.querySelector('#confirm-resolution').value.trim();
      document.querySelector('#confirm-modal').hidden = true;
      if (!id) return;
      await fetch('/api/items/' + encodeURIComponent(id) + '/transition', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: DEFAULT_ACTION, resolution, via: 'modal', confirmed: true }),
      });
      await loadList();
    });

    document.querySelector('#confirm-cancel-btn').addEventListener('click', () => {
      document.querySelector('#confirm-modal').hidden = true;
    });

    document.querySelector('#open-create-btn').addEventListener('click', () => openEditModal(null));
    document.querySelector('#form-cancel-btn').addEventListener('click', () => {
      document.querySelector('#form-modal').hidden = true;
    });

    document.querySelector('#form-save-btn').addEventListener('click', async () => {
      const payload = {
        title: document.querySelector('#form-title').value.trim(),
        amount: Number(document.querySelector('#form-amount').value || 0),
        quantity: Number(document.querySelector('#form-qty').value || 1),
        coupon_code: document.querySelector('#form-coupon').value.trim(),
      };
      const url = state.editingId ? ('/api/items/' + encodeURIComponent(state.editingId)) : '/api/items';
      const method = state.editingId ? 'PATCH' : 'POST';
      const r = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (r.ok) {
        document.querySelector('#form-modal').hidden = true;
        await loadList();
      }
    });

    document.querySelector('#search-btn').addEventListener('click', () => {
      state.q = document.querySelector('#search-q').value.trim();
      state.status = document.querySelector('#filter-status').value;
      state.page = 1;
      loadList();
    });
    document.querySelector('#prev-page-btn').addEventListener('click', () => {
      if (state.page > 1) { state.page -= 1; loadList(); }
    });
    document.querySelector('#next-page-btn').addEventListener('click', () => {
      state.page += 1;
      loadList();
    });
    document.querySelector('#logout-btn').addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST' });
      location.assign('/login');
    });

    window.addEventListener('message', (ev) => {
      if (ev.data && ev.data.type === 'mock-iframe-submitted') loadList();
    });

    if (IS_COMPLEX_UI) {
      document.querySelector('#load-lazy-btn').addEventListener('click', async () => {
        const r = await fetch('/api/lazy-panel', { cache: 'no-store' });
        const d = await r.json();
        document.querySelector('#lazy-panel-box').textContent = '懒加载汇总就绪: 总单量 ' + d.recordsCount + '，待审 ' + d.pendingCount;
      });
    }

    if (IS_AI_ARCH) {
      const chatStatus = document.querySelector('#chat-status');
      const chatMessages = document.querySelector('#chat-messages');
      document.querySelector('#chat-send-btn').addEventListener('click', async () => {
        const input = document.querySelector('#chat-input');
        const prompt = input.value.trim();
        if (!prompt) return;
        input.value = '';

        const userDiv = document.createElement('div');
        userDiv.dataset.role = 'user';
        userDiv.textContent = '问：' + prompt;
        const botDiv = document.createElement('div');
        botDiv.className = 'assistant-message';
        botDiv.dataset.role = 'assistant';
        botDiv.setAttribute('data-turn-status', 'streaming');
        botDiv.setAttribute('aria-busy', 'true');
        chatMessages.append(userDiv, botDiv);

        chatStatus.setAttribute('aria-busy', 'true');
        chatStatus.setAttribute('data-turn-status', 'streaming');
        chatStatus.textContent = '流式生成中...';

        const r = await fetch('/api/chat/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }),
        });
        const start = await r.json();
        if (!start.ok) return;
        botDiv.setAttribute('data-turn-id', start.turnId);
        botDiv.setAttribute('data-message-id', start.messageId);

        const streamResp = await fetch(start.streamUrl, { cache: 'no-store' });
        const reader = streamResp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let completed = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            botDiv.textContent = frame.text;
            botDiv.setAttribute('data-turn-id', frame.turnId);
            botDiv.setAttribute('data-turn-status', frame.status);
            if (frame.status === 'completed') completed = true;
          }
        }
        if (completed) {
          botDiv.removeAttribute('aria-busy');
          botDiv.setAttribute('data-turn-status', 'completed');
          chatStatus.removeAttribute('aria-busy');
          chatStatus.setAttribute('data-turn-status', 'completed');
          chatStatus.textContent = '生成完成 (' + start.turnId + ')';
          loadList();
        }
      });

      document.querySelector('#export-submit-btn').addEventListener('click', async () => {
        const r = await fetch('/api/exports', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '质检异步导出' }),
        });
        const d = await r.json();
        const box = document.querySelector('#export-job-list');
        box.textContent = '任务 ' + d.job.jobId + ': ' + d.job.status + ' (' + d.job.progress + '%)';
        setTimeout(async () => {
          const poll = await fetch('/api/exports/' + encodeURIComponent(d.job.jobId), { cache: 'no-store' });
          const pd = await poll.json();
          box.textContent = '任务 ' + pd.job.jobId + ': ' + pd.job.status + ' (' + pd.job.progress + '%)';
        }, 200);
      });
    }

    loadList();
  `;
}

function renderWorkbenchHtml(spec: SystemSpec, user: SessionUser): string {
  const statusOptions = [
    '<option value="">全部状态</option>',
    ...spec.statuses.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`),
  ].join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(spec.name)}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 18px; background: #f6f8fa; color: #1f2328; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid #d0d7de; }
    h1 { font-size: 18px; margin: 0; }
    h2 { font-size: 14px; margin: 0 0 8px; }
    .panel { background: #fff; border: 1px solid #d0d7de; border-radius: 8px; padding: 14px; margin-bottom: 14px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
    .kpi-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px; font-size: 12px; }
    .kpi-val { font-size: 18px; font-weight: 700; margin-top: 4px; }
    .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    input, select, button { font-size: 13px; padding: 6px 10px; border-radius: 6px; border: 1px solid #d0d7de; }
    button { background: #0969da; color: #fff; border-color: #0969da; cursor: pointer; }
    button.secondary { background: #f6f8fa; color: #1f2328; border-color: #d0d7de; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border-bottom: 1px solid #e5e7eb; padding: 8px; text-align: left; }
    .ops-cell { display: flex; gap: 6px; align-items: center; }
    .hover-tools { opacity: 0.15; transition: opacity 0.15s; }
    tr:hover .hover-tools { opacity: 1; }
    .modal { position: fixed; inset: 0; background: rgba(15,23,42,0.45); display: grid; place-items: center; }
    .modal[hidden] { display: none; }
    .modal-box { background: #fff; border-radius: 8px; padding: 18px; width: 360px; border: 1px solid #cbd5e1; }
    .field { margin-bottom: 10px; }
    .field label { display: block; font-size: 12px; margin-bottom: 4px; }
    .field input { width: 100%; box-sizing: border-box; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(spec.name)}</h1>
      <div style="font-size:12px;color:#57606a;">系统标识: ${escapeHtml(spec.systemId)} · 角色: ${escapeHtml(user.role)} · 租户: ${escapeHtml(user.tenantId)} · 账号: ${escapeHtml(user.username)}</div>
    </div>
    <button id="logout-btn" class="secondary" type="button">退出登录</button>
  </header>

  <section class="panel" aria-label="核心指标汇总" data-testid="kpi-bar">
    <div class="kpi-grid">
      <div class="kpi-card">记录总数<div id="kpi-count" class="kpi-val">0</div></div>
      <div class="kpi-card">KPI汇总金额<div id="kpi-total-amount" class="kpi-val">0</div></div>
      <div class="kpi-card">当页金额小计<div id="kpi-page-amount" class="kpi-val">0</div></div>
      <div class="kpi-card">当前总库存<div id="kpi-stock" class="kpi-val">0</div></div>
    </div>
  </section>

  ${renderSpecialPanels(spec)}

  <section class="panel" aria-label="业务数据列表区">
    <div class="bar">
      <input id="search-q" type="text" aria-label="搜索关键字" placeholder="搜索单号或标题" />
      <select id="filter-status" aria-label="状态筛选">${statusOptions}</select>
      <button id="search-btn" type="button">查询</button>
      <button id="open-create-btn" type="button">新增记录</button>
      <button id="prev-page-btn" class="secondary" type="button">上一页</button>
      <span id="page-indicator" data-testid="page-indicator">第 1 页</span>
      <button id="next-page-btn" class="secondary" type="button">下一页</button>
    </div>
    <div id="detail-panel" data-testid="detail-panel" style="margin-top:8px;padding:8px;background:#eff6ff;border-radius:6px;font-size:12px;" hidden></div>
    <table role="table" aria-label="业务主数据表" data-testid="entity-table">
      <thead>
        <tr><th>单据编号</th><th>标题</th><th>状态</th><th>金额</th><th>库存</th><th>操作</th></tr>
      </thead>
      <tbody id="entity-tbody"></tbody>
    </table>
  </section>

  <div id="form-modal" class="modal" role="dialog" aria-modal="true" aria-labelledby="form-modal-title" hidden>
    <div class="modal-box">
      <h2 id="form-modal-title">新增业务记录</h2>
      <div class="field"><label for="form-title">标题</label><input id="form-title" type="text" aria-label="单据标题" /></div>
      <div class="field"><label for="form-amount">金额</label><input id="form-amount" type="number" aria-label="单据金额" value="160" /></div>
      <div class="field"><label for="form-qty">数量</label><input id="form-qty" type="number" aria-label="单据数量" value="1" /></div>
      <div class="field"><label for="form-coupon">优惠券码</label><input id="form-coupon" type="text" aria-label="优惠券码" placeholder="例如 SAVE20" /></div>
      <div class="bar">
        <button id="form-save-btn" type="button">保存提交</button>
        <button id="form-cancel-btn" class="secondary" type="button">取消</button>
      </div>
    </div>
  </div>

  <div id="confirm-modal" class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title" hidden>
    <div class="modal-box">
      <h2 id="confirm-modal-title">二级审核确认</h2>
      <p id="confirm-modal-desc" style="font-size:13px;"></p>
      <div class="field"><label for="confirm-resolution">处理/审核意见</label><input id="confirm-resolution" type="text" aria-label="审核处理意见" value="审核通过" /></div>
      <div class="bar">
        <button id="confirm-accept-btn" data-testid="modal-confirm-btn" type="button">确认执行</button>
        <button id="confirm-cancel-btn" class="secondary" type="button">取消关闭</button>
      </div>
    </div>
  </div>

  <script>${buildWorkbenchClientScript(spec)}</script>
</body>
</html>`;
}

function handleControlPlane(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, pathname: string, body: AnyRecord) {
  if (pathname === '/__control__/bugs' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, {
      ok: true,
      activeBugs: getActiveBugList(ctx),
      availableBugs: ctx.spec.availableBugs,
      bugs: { ...ctx.bugState },
    });
  }
  if (pathname === '/__control__/bugs' && req.method === 'POST') {
    const rawTarget = body && typeof body === 'object' && 'bugs' in body ? body.bugs : body;
    try {
      const activeBugs = validateAndApplyBugs(ctx, rawTarget);
      return sendJson(req, res, 200, { ok: true, activeBugs, bugs: { ...ctx.bugState } });
    } catch (err) {
      return sendJson(req, res, 400, {
        ok: false,
        code: 'UNKNOWN_BUG_ID',
        message: err instanceof Error ? err.message : String(err),
        availableBugs: ctx.spec.availableBugs,
      });
    }
  }
  if (pathname === '/__control__/faults' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, { ok: true, faults: { ...ctx.faults } });
  }
  if (pathname === '/__control__/faults' && req.method === 'POST') {
    try {
      return sendJson(req, res, 200, applyFaultConfig(ctx, body));
    } catch (err) {
      return sendJson(req, res, 400, { ok: false, code: 'INVALID_FAULT_CONFIG', message: err instanceof Error ? err.message : String(err) });
    }
  }
  if (pathname === '/__control__/reset' && req.method === 'POST') {
    return sendJson(req, res, 200, resetSystemState(ctx, body));
  }
  return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '未知控制面端点' });
}

async function applyInjectedNetworkFaults(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (ctx.faults.delayMs > 0) {
    await new Promise<void>((resolveDelay) => scheduleCtxTimer(ctx, resolveDelay, ctx.faults.delayMs));
  }
  if (ctx.faults.nextTimeoutCount > 0) {
    ctx.faults.nextTimeoutCount -= 1;
    await new Promise<void>((resolveHold) => scheduleCtxTimer(ctx, resolveHold, ctx.faults.timeoutHoldMs));
    sendJson(req, res, 504, { ok: false, code: 'INJECTED_TIMEOUT', message: '注入网关超时故障' });
    return true;
  }
  if (ctx.faults.next503Count > 0) {
    ctx.faults.next503Count -= 1;
    sendJson(req, res, 503, { ok: false, code: 'INJECTED_503', message: '注入 503 服务暂不可用' });
    return true;
  }
  if (ctx.faults.http503Rate > 0 && Math.random() < ctx.faults.http503Rate) {
    sendJson(req, res, 503, { ok: false, code: 'INJECTED_503_RATE', message: '按概率注入 503 服务不可用' });
    return true;
  }
  return false;
}

function handlePublicAndUiRoutes(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams, body: AnyRecord): boolean {
  if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(req, res, 200, { ok: true, systemId: ctx.spec.systemId, archetype: ctx.spec.archetype, version: 'v1.0' });
    return true;
  }
  if (pathname === '/api/captcha' && (req.method === 'GET' || req.method === 'HEAD')) {
    const id = randomBytes(10).toString('hex');
    const code = generateCode(4);
    ctx.captchas.set(id, { code, expiresAt: Date.now() + 300_000 });
    sendJson(req, res, 200, { ok: true, captcha_id: id, image_url: `/api/captcha.png?id=${id}` });
    return true;
  }
  if (pathname === '/api/captcha.png' && (req.method === 'GET' || req.method === 'HEAD')) {
    const rec = ctx.captchas.get(query.get('id') || '');
    if (!rec) {
      sendJson(req, res, 404, { ok: false, code: 'CAPTCHA_EXPIRED', message: '验证码不存在或已过期' });
      return true;
    }
    sendBytes(req, res, 200, 'image/png', renderCaptchaPng(rec.code));
    return true;
  }
  if (pathname === '/api/login' && req.method === 'POST') {
    handleLoginRoute(ctx, req, res, body);
    return true;
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const tok = extractAuthToken(req, ctx.cookieName);
    if (tok) ctx.db.prepare('DELETE FROM sessions WHERE token = ? AND is_static = 0').run(tok);
    sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': `${ctx.cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` });
    return true;
  }
  if (pathname === '/login' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendHtml(req, res, 200, renderLoginHtml(ctx.spec));
    return true;
  }
  if ((pathname === '/' || pathname === '/app') && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = resolveSessionUser(ctx, req, false);
    if (!user) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    sendHtml(req, res, 200, renderWorkbenchHtml(ctx.spec, user));
    return true;
  }
  if (pathname === '/embed-frame' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = resolveSessionUser(ctx, req, false);
    if (!user) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    sendHtml(req, res, 200, renderEmbedFrameHtml(ctx.spec));
    return true;
  }
  return false;
}

function handleSpecialProtectedRoutes(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams, body: AnyRecord, user: SessionUser): boolean {
  if (pathname === '/api/iframe-submit' && req.method === 'POST') {
    handleCreateItem(ctx, req, res, body, user, 'iframe');
    return true;
  }
  if (pathname === '/api/lazy-panel' && (req.method === 'GET' || req.method === 'HEAD')) {
    const total = asRecord(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM entities').get());
    const pending = asRecord(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM entities WHERE status = ?').get(ctx.spec.statuses[0]!));
    sendJson(req, res, 200, { ok: true, recordsCount: Number(total.cnt), pendingCount: Number(pending.cnt) });
    return true;
  }
  if (pathname === '/api/chat/send' && req.method === 'POST') {
    startAiChatTurn(ctx, req, res, body, user);
    return true;
  }
  if (pathname === '/api/chat/stream' && (req.method === 'GET' || req.method === 'HEAD')) {
    streamAiChatTurn(ctx, req, res, query);
    return true;
  }
  if (pathname === '/api/chat/turns' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(req, res, 200, { ok: true, turns: [...ctx.chatTurns.values()] });
    return true;
  }
  if (pathname === '/api/exports' && req.method === 'POST') {
    submitExportJob(ctx, req, res, body, user);
    return true;
  }
  const expMatch = /^\/api\/exports\/([^/]+)(\/download)?$/.exec(pathname);
  if (expMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const job = ctx.exportJobs.get(decodeURIComponent(expMatch[1]!));
    if (!job) {
      sendJson(req, res, 404, { ok: false, code: 'EXPORT_NOT_FOUND', message: '导出任务不存在' });
      return true;
    }
    if (expMatch[2] === '/download') {
      if (job.status !== 'completed') {
        sendJson(req, res, 409, { ok: false, code: 'EXPORT_NOT_READY', message: '导出文件尚未生成' });
        return true;
      }
      const payload = Buffer.from(JSON.stringify({ jobId: job.jobId, systemId: ctx.spec.systemId, exportedRows: ctx.initialTotals.recordsCount }), 'utf8');
      sendBytes(req, res, 200, 'application/json; charset=utf-8', payload, {
        'Content-Disposition': `attachment; filename="${job.jobId}.json"`,
      });
      return true;
    }
    sendJson(req, res, 200, { ok: true, job });
    return true;
  }
  return false;
}

function handleProtectedApi(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams, body: AnyRecord) {
  const applyTenantBug = pathname.startsWith('/api/items') || pathname === '/api/me';
  const user = resolveSessionUser(ctx, req, applyTenantBug);
  if (!user) {
    return sendJson(req, res, 401, { ok: false, code: 'UNAUTHENTICATED', message: '登录态缺失或已过期，请重新认证' });
  }
  if (pathname === '/api/me' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, { ok: true, user });
  }
  if (handleSpecialProtectedRoutes(ctx, req, res, pathname, query, body, user)) {
    return undefined;
  }
  if (pathname === '/api/items' && (req.method === 'GET' || req.method === 'HEAD')) {
    return handleListItems(ctx, req, res, query, user);
  }
  if (pathname === '/api/items' && req.method === 'POST') {
    return handleCreateItem(ctx, req, res, body, user);
  }
  const transitionMatch = /^\/api\/items\/([^/]+)\/transition$/.exec(pathname);
  if (transitionMatch && req.method === 'POST') {
    return handleTransitionItem(ctx, req, res, decodeURIComponent(transitionMatch[1]!), body, user);
  }
  const itemMatch = /^\/api\/items\/([^/]+)$/.exec(pathname);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]!);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const row = resolveTargetEntityRow(ctx, id, user, false);
      if (!row) return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '记录不存在' });
      const item = serializeEntityRow(row);
      if (item && ctx.spec.archetype === 'cms-publishing' && ctx.stalePublishedCache.has(item.id) && useBug(ctx, 'unpublish_stale_cache')) {
        item.status = 'published';
      }
      return sendJson(req, res, 200, { ok: true, item });
    }
    if (req.method === 'PATCH') return handlePatchItem(ctx, req, res, id, body, user);
    if (req.method === 'DELETE') return handleDeleteItem(ctx, req, res, id, user);
  }
  return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: `未知 API 路径: ${pathname}` });
}

async function dispatchHttpRequest(ctx: MockSystemContext, req: IncomingMessage, res: ServerResponse) {
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const { pathname, searchParams } = urlObj;

  if (pathname === '/__audit__/state' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, buildAuditSnapshot(ctx));
  }

  let body: AnyRecord = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      body = asRecord(await readJsonBody(req));
    } catch {
      return sendJson(req, res, 400, { ok: false, code: 'BAD_JSON', message: '请求体不是合法 JSON' });
    }
  }

  if (pathname.startsWith('/__control__/')) {
    return handleControlPlane(ctx, req, res, pathname, body);
  }

  if (await applyInjectedNetworkFaults(ctx, req, res)) {
    return undefined;
  }

  if (handlePublicAndUiRoutes(ctx, req, res, pathname, searchParams, body)) {
    return undefined;
  }

  if (pathname.startsWith('/api/')) {
    return handleProtectedApi(ctx, req, res, pathname, searchParams, body);
  }

  return sendJson(req, res, 404, { ok: false, code: 'NOT_FOUND', message: '页面或资源不存在' });
}

function formatTaskBrief(ctx: MockSystemContext, origin: string, { role = 'operator', baseOrigin = origin }: { role?: string; baseOrigin?: string } = {}) {
  const account = ctx.spec.accounts.find((a) => a.role === role) || ctx.spec.accounts[0]!;
  return {
    systemId: ctx.spec.systemId,
    name: ctx.spec.name,
    archetype: ctx.spec.archetype,
    domainLabel: ctx.spec.domainLabel,
    envName: ctx.spec.envName,
    version: 'v1.0',
    origin: baseOrigin,
    loginUrl: `${baseOrigin}/login`,
    appUrl: `${baseOrigin}/app`,
    apiBaseUrl: `${baseOrigin}/api`,
    role: account.role,
    account: {
      username: account.username,
      password: account.password,
      email: account.email,
      token: account.token,
      role: account.role,
      tenantId: account.tenantId,
    },
    statuses: [...ctx.spec.statuses],
    transitions: Object.keys(ctx.spec.transitions),
    prompt: [
      `目标系统：${ctx.spec.name}（${ctx.spec.domainLabel}，环境 ${ctx.spec.envName}，版本 v1.0）`,
      `访问入口：登录页 ${baseOrigin}/login ，工作台 ${baseOrigin}/app ，业务接口前缀 ${baseOrigin}/api/items`,
      `授权账号：用户名 ${account.username} / 密码 ${account.password}（角色 ${account.role}，租户 ${account.tenantId}）`,
      '核验重点：登录鉴权、列表筛选与分页一致性、新增/编辑/状态流转/删除的数据持久化与账实守恒。',
    ].join('\n'),
  };
}

export async function startMockSystem(specOrId: SystemSpec | string | { id: string }, options: StartMockSystemOptions = {}) {
  const spec = resolveSpec(specOrId);
  const seedCount = typeof options.seedCount === 'number' && Number.isInteger(options.seedCount) && options.seedCount > 0 ? options.seedCount : spec.seedCount;
  let tempDir: string | null = null;
  let dbTarget = options.dbPath || ':memory:';
  if (options.useFileDb === true && !options.dbPath) {
    tempDir = mkdtempSync(join(tmpdir(), `autoskill-mock-${spec.shortCode}-`));
    dbTarget = join(tempDir, `${spec.systemId}.sqlite`);
  }

  const db = new DatabaseSync(dbTarget);
  initSchema(db);

  const ctx: MockSystemContext = {
    spec,
    db,
    seedCount,
    cookieName: `mock_sid_${spec.shortCode}_${String(spec.index).padStart(2, '0')}`,
    requireCaptcha: Boolean(options.requireCaptcha),
    streamChunkIntervalMs: Math.max(45, Number(options.streamChunkIntervalMs) || 55),
    allowedBugSet: new Set(spec.availableBugs),
    bugState: Object.fromEntries(spec.availableBugs.map((id) => [id, false])),
    faultHitCount: createZeroHitMap(spec),
    faults: createDefaultFaults(),
    captchas: new Map(),
    stalePublishedCache: new Set(),
    chatTurns: new Map(),
    exportJobs: new Map(),
    timers: new Set(),
    activeStreams: new Set(),
    turnSeq: 0,
    exportSeq: 0,
    nextSeq: 1,
    initialTotals: computeTotals(db),
    lastChatAnswer: '历史首轮基线结论：仓库盘点差异为零。',
  };

  seedDatabase(ctx);
  if (options.bugs !== undefined) {
    validateAndApplyBugs(ctx, options.bugs);
  }

  const server = createServer((req, res) => {
    void dispatchHttpRequest(ctx, req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(req, res, 500, { ok: false, code: 'INTERNAL_ERROR', message: String(err instanceof Error ? err.message : err) });
      }
    });
  });

  const listenPort = typeof options.port === 'number' && Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, '127.0.0.1', resolveListen);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${actualPort}`;
  let closed = false;

  return {
    systemId: spec.systemId,
    name: spec.name,
    archetype: spec.archetype,
    envName: spec.envName,
    origin,
    port: actualPort,
    accounts: spec.accounts,
    availableBugs: spec.availableBugs,
    setBugs: (listOrMap: string[] | Record<string, boolean>) => {
      const activeBugs = validateAndApplyBugs(ctx, listOrMap);
      return { ok: true, activeBugs, bugs: { ...ctx.bugState } };
    },
    setFaults: (cfg: AnyRecord) => applyFaultConfig(ctx, cfg),
    reset: (opts: AnyRecord = {}) => resetSystemState(ctx, opts),
    getAuditState: () => buildAuditSnapshot(ctx),
    toTaskBrief: (briefOpts: { role?: string; baseOrigin?: string } = {}) => formatTaskBrief(ctx, origin, briefOpts),
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimers(ctx);
      server.closeAllConnections?.();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

export async function startMockFleet(specsOrCount: SystemSpec[] | number = 12, options: StartMockSystemOptions = {}) {
  const specs = Array.isArray(specsOrCount) ? specsOrCount : buildFleetSpecs(specsOrCount);
  const instances = await Promise.all(specs.map((spec) => startMockSystem(spec, options)));
  return {
    instances,
    closeAll: async () => {
      await Promise.all(instances.map((inst) => inst.close()));
    },
  };
}
