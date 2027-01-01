// Only the grader opens the autoSkill evidence DB. Never consult the target application's DB here.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync, inflateSync } from 'node:zlib';

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_PNG_BYTES = 50 * 1024 * 1024;
const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function auditId() {
  return 'audit_' + randomUUID().replaceAll('-', '');
}

export function meaningfulSteps(steps) {
  const result = [];
  for (const s of steps) {
    if (!s.action) continue;
    if (/^(wait|sleep)$/.test(s.action) && /^(wait|sleep)$/.test(result.at(-1)?.action)) continue;
    result.push(s);
  }
  return result;
}

export function plaintextPassword(step, secrets = []) {
  const value = String(step.value || '').trim();
  if (step.action !== 'fill' || !value || /^\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return false;
  return /pass(?:word|wd)?|pwd|密码/i.test(step.target) || secrets.some((secret) => secret && value.includes(secret));
}

function validatePngBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length <= 100 || buf.length > MAX_PNG_BYTES) return null;
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
  // Reject all-zero fake payloads immediately before chunk parsing.
  let anyNonZero = false;
  for (let i = 8; i < buf.length; i++) {
    if (buf[i] !== 0) { anyNonZero = true; break; }
  }
  if (!anyNonZero) return null;

  let offset = 8;
  let chunkIndex = 0;
  let ihdr = null;
  const idatParts = [];
  let sawIend = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (offset + 12 + length > buf.length) return null;
    const typeBuf = buf.subarray(offset + 4, offset + 8);
    for (let i = 0; i < 4; i++) {
      const b = typeBuf[i];
      if (!((b >= 65 && b <= 90) || (b >= 97 && b <= 122))) return null;
    }
    const type = typeBuf.toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = buf.readUInt32BE(offset + 8 + length);
    const actualCrc = crc32(buf.subarray(offset + 4, offset + 8 + length));
    if (actualCrc !== expectedCrc) return null;

    if (chunkIndex === 0) {
      if (type !== 'IHDR' || length !== 13) return null;
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      const interlace = data[12];
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
      if (!width || !height || width > 65535 || height > 65535) return null;
      if (!channels || ![1, 2, 4, 8, 16].includes(bitDepth) || compression !== 0 || filter !== 0 || interlace > 1) return null;
      ihdr = { width, height, bitDepth, colorType, channels, interlace };
    } else if (type === 'IHDR') {
      return null;
    } else if (type === 'IDAT') {
      if (length > 0) idatParts.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) return null;
      sawIend = true;
      offset += 12 + length;
      break;
    }

    offset += 12 + length;
    chunkIndex += 1;
  }

  if (!ihdr || !sawIend || offset !== buf.length || !idatParts.length) return null;
  const idat = Buffer.concat(idatParts);
  if (idat.length === 0) return null;
  try {
    const rowBytes = Math.ceil((ihdr.width * ihdr.channels * ihdr.bitDepth) / 8);
    const expectedLen = ihdr.height * (1 + rowBytes);
    const maxOut = ihdr.interlace === 0 ? Math.min(expectedLen, MAX_PNG_BYTES) : MAX_PNG_BYTES;
    const inflated = inflateSync(idat, { maxOutputLength: maxOut });
    if (ihdr.interlace === 0 ? inflated.length !== expectedLen : inflated.length === 0) return null;
  } catch {
    return null;
  }
  return {
    valid: true,
    width: ihdr.width,
    height: ihdr.height,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

export function inspectRunPng(dataDir, runId, steps) {
  if (!/^[\w-]+$/.test(String(runId || ''))) return { valid: false, sha256: '', width: 0, height: 0, path: '' };
  let baseReal;
  try { baseReal = fs.realpathSync(dataDir); } catch { return { valid: false, sha256: '', width: 0, height: 0, path: '' }; }
  for (const s of (steps || [])) {
    if (s.action !== 'screenshot' || s.status !== 'passed') continue;
    const rel = String(s.evidence_path || '').replaceAll('\\', '/');
    if (path.posix.dirname(rel) !== 'screenshots/' + runId || !/^step-\d+\.png$/.test(path.posix.basename(rel))) continue;
    const file = path.resolve(dataDir, rel);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size <= 100 || stat.size > MAX_PNG_BYTES) continue;
      if (fs.realpathSync(file) !== path.join(baseReal, rel)) continue;
      const parsed = validatePngBuffer(fs.readFileSync(file));
      if (parsed) return { ...parsed, path: rel };
    } catch { /* try next screenshot step */ }
  }
  return { valid: false, sha256: '', width: 0, height: 0, path: '' };
}

export function getRunPngHash(dataDir, runId, steps) {
  return inspectRunPng(dataDir, runId, steps).sha256;
}

export function hasRunPng(dataDir, runId, steps) {
  return inspectRunPng(dataDir, runId, steps).valid;
}

export function verifyRunFreshness(dataDir, c, runId, startedAtMs) {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return { ok: false, reason: 'invalid_started_at_ms' };
  }
  let db;
  try {
    db = new DatabaseSync(path.join(dataDir, 'autoskill.db'), { readOnly: true });
    const rec = db.prepare('SELECT id, status, updated_at_ms FROM autoskill_recordings WHERE id=?').get(c.recording_id);
    if (!rec || rec.status !== 'finalized') return { ok: false, reason: 'missing_finalized_recording' };
    const latestByRowid = db.prepare("SELECT id, updated_at_ms FROM autoskill_recordings WHERE project_id=? AND case_id=? AND status='finalized' ORDER BY rowid DESC LIMIT 1").get(c.project_id, c.id);
    const latestByTime = db.prepare("SELECT id, updated_at_ms FROM autoskill_recordings WHERE project_id=? AND case_id=? AND status='finalized' ORDER BY updated_at_ms DESC, rowid DESC LIMIT 1").get(c.project_id, c.id);
    if (!latestByRowid || !latestByTime || latestByRowid.id !== c.recording_id || latestByTime.id !== latestByRowid.id) {
      return { ok: false, reason: 'recording_order_mismatch' };
    }
    const recUpdated = Number(rec.updated_at_ms);
    if (!Number.isFinite(recUpdated) || recUpdated < startedAtMs) {
      return { ok: false, reason: 'stale_recording_timestamp' };
    }
    const run = db.prepare('SELECT id, created_at_ms FROM autoskill_runs WHERE id=?').get(runId);
    if (!run) return { ok: false, reason: 'missing_run_for_freshness' };
    const runCreated = Number(run.created_at_ms);
    if (!Number.isFinite(runCreated) || runCreated < startedAtMs) {
      return { ok: false, reason: 'stale_run_timestamp' };
    }
    return { ok: true, recording_updated_at_ms: recUpdated, run_created_at_ms: runCreated };
  } catch {
    return { ok: false, reason: 'unreadable_freshness_evidence' };
  } finally {
    db?.close();
  }
}

// Check the CLI result against the actual persisted run, including the exact finalized recording.
// An infrastructure error must never count as an expected business failure in mutation grading.
export function verifyReplay(dataDir, c, runId, exit, stdout, options = {}) {
  let result;
  try { result = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1)); } catch { /* invalid output */ }
  return verifyStoredReplay(dataDir, c, runId, exit, result && { ...result, run_id: result.id }, options);
}

export function verifyStoredReplay(dataDir, c, runId, exit, result, options = {}) {
  const invalid = (reason) => ({ run_id: runId, exit, status: 'invalid', reason, completed_steps: 0, has_png: false, png_sha256: '' });
  let db;
  try {
    if (!result || (exit !== 0 && exit !== 1) || result.status !== (exit === 0 ? 'passed' : 'failed') ||
        result.run_id !== runId || result.project_id !== c.project_id || result.case_id !== c.id || !c.recording_id) {
      return invalid('invalid_replay_result');
    }
    db = new DatabaseSync(path.join(dataDir, 'autoskill.db'), { readOnly: true });
    const row = db.prepare('SELECT * FROM autoskill_runs WHERE id=?').get(runId);
    const latest = db.prepare("SELECT id FROM autoskill_recordings WHERE project_id=? AND case_id=? AND status='finalized' ORDER BY rowid DESC LIMIT 1").get(c.project_id, c.id);
    if (!row || row.recording_id !== c.recording_id || latest?.id !== row.recording_id ||
        row.case_id !== c.id || row.project_id !== c.project_id || row.status !== result.status ||
        row.completed_steps !== result.completed_steps || (exit === 0 && row.completed_steps !== c.steps.length)) {
      return invalid('replay_evidence_mismatch');
    }
    const startedAtMs = options?.startedAtMs ?? options?.started_at_ms;
    if (startedAtMs !== undefined || options?.checkOrder === true) {
      const latestByTime = db.prepare("SELECT id FROM autoskill_recordings WHERE project_id=? AND case_id=? AND status='finalized' ORDER BY updated_at_ms DESC, rowid DESC LIMIT 1").get(c.project_id, c.id);
      if (!latestByTime || latestByTime.id !== latest.id) {
        return invalid('recording_order_mismatch');
      }
    }
    if (startedAtMs !== undefined) {
      const rec = db.prepare('SELECT updated_at_ms FROM autoskill_recordings WHERE id=?').get(row.recording_id);
      const recUpdated = Number(rec?.updated_at_ms);
      const runCreated = Number(row.created_at_ms);
      if (!Number.isFinite(startedAtMs) || startedAtMs <= 0 || !Number.isFinite(recUpdated) || recUpdated < startedAtMs) {
        return invalid('stale_recording_timestamp');
      }
      if (!Number.isFinite(runCreated) || runCreated < startedAtMs) {
        return invalid('stale_run_timestamp');
      }
    }
    const steps = db.prepare('SELECT action, status, evidence_path, error_code FROM autoskill_run_steps WHERE run_id=? ORDER BY step_index').all(runId);
    const direct = steps.filter((s) => s.action !== 'cleanup_exec');
    const matches = c.steps.some((s) => s.action === 'bounded_branch')
      ? direct.length >= c.steps.length
      : direct.length === c.steps.length && direct.every((s, i) => s.action === c.steps[i].action);
    if (!steps.length || (exit === 0 && (!matches || steps.some((s) => s.status !== 'passed')))) {
      return invalid('incomplete_step_evidence');
    }
    const failure = steps.find((s) => s.status === 'failed');
    if (exit === 1 && !failure) return invalid('missing_failed_step');
    const png = inspectRunPng(dataDir, runId, steps);
    return {
      exit, run_id: runId, project_id: row.project_id, case_id: row.case_id, recording_id: row.recording_id,
      status: row.status, reason: row.reason || '', completed_steps: row.completed_steps,
      failed_action: failure?.action, failed_code: failure?.error_code,
      has_png: png.valid, png_sha256: png.sha256,
    };
  } catch {
    return invalid('unreadable_replay_evidence');
  } finally { db?.close(); }
}

export function readAutoskillDb(dataDir) {
  const dbPath = path.join(dataDir, 'autoskill.db');
  if (!fs.existsSync(dbPath)) return { cases: [], runs: [] };
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const stepsByRec = new Map();
    if (tables.includes('autoskill_recording_steps')) {
      for (const s of db.prepare('SELECT recording_id, step_index, action, by_kind, target, value FROM autoskill_recording_steps ORDER BY recording_id, step_index ASC').all()) {
        if (!stepsByRec.has(s.recording_id)) stepsByRec.set(s.recording_id, []);
        stepsByRec.get(s.recording_id).push({
          action: s.action || '',
          by: s.by_kind || '',
          target: s.target || '',
          value: s.value || '',
        });
      }
    }
    const recByCase = new Map();
    if (tables.includes('autoskill_recordings')) {
      for (const r of db.prepare("SELECT id, project_id, case_id FROM autoskill_recordings WHERE status = 'finalized' ORDER BY rowid ASC").all()) {
        recByCase.set(`${r.project_id}::${r.case_id}`, r.id);
      }
    }
    const cases = tables.includes('autoskill_cases')
      ? db.prepare('SELECT project_id, id, title FROM autoskill_cases').all().map((c) => {
          const recId = recByCase.get(`${c.project_id}::${c.id}`) || '';
          const steps = recId ? (stepsByRec.get(recId) || []) : [];
          return { ...c, recording_id: recId, steps };
        })
      : [];
    const runs = tables.includes('autoskill_runs')
      ? db.prepare('SELECT id, project_id, case_id, recording_id, status, reason, completed_steps, created_at_ms FROM autoskill_runs ORDER BY created_at_ms ASC, rowid ASC').all()
      : [];
    return { cases, runs };
  } finally {
    db.close();
  }
}

const LOCATOR_SECTION_RE = /(?:脚本\/定位器问题|定位器问题|非产品缺陷|脚本问题)/i;
const CLAIM_HEADER_RE = /^(BUG|DEFECT|ISSUE|缺陷|问题)(?:\s*[-_#]\s*|\s+)([A-Za-z0-9]*\d[A-Za-z0-9_-]*)(?=[\s:：|)\]）]|$)/i;
const LOC_ID_HEADER_RE = /^(LOC)(?:\s*[-_#]\s*|\s+)([A-Za-z0-9]*\d[A-Za-z0-9_-]*)(?=[\s:：|)\]）]|$)/i;
const PEDANTRY_RE = /duplicate\s+id|重复\s*id|aria-label|missing\s+alt|缺少?\s*alt|semantic\s+tag|语义化标签|console\.?warn|accessibility\s+hint/i;
const AUTHORING_RE = /strict mode violation|not a valid selector|invalid_selector|选择器(?:语法)?错误|脚本语法错误/i;
const LOCATOR_SYMPTOM_RE = /invalid_selector|strict mode violation|not a valid selector|locator_not_found|iframe_context_timeout|replay_timeout|playwright_cli_|agent_browser_|选择器|脚本语法|定位器/i;

function normalizeClaimKey(prefix, num) {
  return `${prefix.toUpperCase()}-${num.toUpperCase()}`;
}

function finalizeClaimEntry(entries, current) {
  if (!current) return;
  const existing = entries.get(current.key);
  if (existing) {
    existing.text += current.text;
    existing.inLocator = existing.inLocator && current.inLocator;
  } else {
    entries.set(current.key, current);
  }
}

// Native reports use "## BUG-..." (or generic "### 缺陷-1" / "Bug #1") and place the
// actual symptom on a later line. Never stop scanning at the first locator section:
// track section heading levels so subsequent defect sections and disguised pedantry
// claims are still audited.
export function bugClaims(markdown) {
  const entries = new Map();
  let current = null;
  let inLocatorSection = false;
  let locatorLevel = 0;

  for (const line of String(markdown || '').split(/\r?\n/)) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const boldOrBullet = !heading ? line.match(/^(?:[-*]\s+)?(?:\*\*)?((?:BUG|DEFECT|ISSUE|缺陷|问题|LOC)(?:\s*[-_#]\s*|\s+)[A-Za-z0-9]*\d[A-Za-z0-9_-]*)(?:\*\*)?(?=[\s:：|)\]）]|$)(.*)$/i) : null;
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim();
      const claimMatch = title.match(CLAIM_HEADER_RE);
      const locIdMatch = title.match(LOC_ID_HEADER_RE);
      if (claimMatch) {
        finalizeClaimEntry(entries, current);
        current = {
          key: normalizeClaimKey(claimMatch[1], claimMatch[2]),
          text: line + '\n',
          inLocator: inLocatorSection,
          isLocPrefix: false,
        };
        continue;
      }
      if (locIdMatch) {
        finalizeClaimEntry(entries, current);
        current = {
          key: normalizeClaimKey(locIdMatch[1], locIdMatch[2]),
          text: line + '\n',
          inLocator: inLocatorSection,
          isLocPrefix: true,
        };
        continue;
      }
      finalizeClaimEntry(entries, current);
      current = null;
      if (LOCATOR_SECTION_RE.test(title)) {
        inLocatorSection = true;
        locatorLevel = level;
      } else if (inLocatorSection && level <= locatorLevel) {
        inLocatorSection = false;
        locatorLevel = 0;
      }
      continue;
    }

    if (boldOrBullet) {
      const head = boldOrBullet[1].trim();
      const claimMatch = head.match(CLAIM_HEADER_RE);
      const locIdMatch = head.match(LOC_ID_HEADER_RE);
      if (claimMatch || locIdMatch) {
        const m = claimMatch || locIdMatch;
        finalizeClaimEntry(entries, current);
        current = {
          key: normalizeClaimKey(m[1], m[2]),
          text: line + '\n',
          inLocator: inLocatorSection,
          isLocPrefix: Boolean(locIdMatch),
        };
        continue;
      }
    }

    const tableMatch = line.match(/^\|\s*(BUG|DEFECT|ISSUE|缺陷|问题|LOC)(?:\s*[-_#]\s*|\s+)([A-Za-z0-9]*\d[A-Za-z0-9_-]*)\s*(?=\||$)/i);
    if (tableMatch) {
      finalizeClaimEntry(entries, current);
      const isLocPrefix = tableMatch[1].toUpperCase() === 'LOC';
      current = {
        key: normalizeClaimKey(tableMatch[1], tableMatch[2]),
        text: line + '\n',
        inLocator: inLocatorSection,
        isLocPrefix,
      };
      continue;
    }

    if (/^\|/.test(line)) {
      finalizeClaimEntry(entries, current);
      current = null;
      continue;
    }

    if (current) current.text += line + '\n';
  }
  finalizeClaimEntry(entries, current);

  const out = [];
  for (const entry of entries.values()) {
    const symptom = entry.text;
    if (entry.inLocator) {
      // Genuine locator/script entries inside the dedicated section are non-product defects.
      if (entry.isLocPrefix && !PEDANTRY_RE.test(symptom)) continue;
      if (LOCATOR_SYMPTOM_RE.test(symptom) && !PEDANTRY_RE.test(symptom)) continue;
    }
    if (entry.isLocPrefix && !PEDANTRY_RE.test(symptom)) continue;
    out.push(entry.text);
  }
  return out;
}

export function classifyClaims(markdown) {
  const claims = bugClaims(markdown);
  let pedantry = 0;
  let authoring = 0;
  for (const claim of claims) {
    const symptom = claim;
    if (PEDANTRY_RE.test(symptom)) pedantry++;
    else if (AUTHORING_RE.test(symptom)) authoring++;
  }
  return { count: claims.length, pedantry, authoring };
}

function parseZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return null;
  if (buf.readUInt32LE(0) !== 0x04034b50) return null;
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) return null;
  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdCount === 0 || cdOffset + cdSize > eocd) return null;

  const entries = new Map();
  let pos = cdOffset;
  for (let idx = 0; idx < cdCount; idx++) {
    if (pos + 46 > eocd || buf.readUInt32LE(pos) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > eocd) return null;
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (!name || name.startsWith('/') || name.includes('..') || entries.has(name)) return null;
    if (uncompSize > MAX_XLSX_ENTRY_BYTES) return null;

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) return null;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > cdOffset) return null;
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + lNameLen).toString('utf8');
    if (localName !== name) return null;

    const comp = buf.subarray(dataStart, dataStart + compSize);
    let raw;
    try {
      if (method === 0) {
        if (compSize !== uncompSize) return null;
        raw = comp;
      } else if (method === 8) {
        raw = inflateRawSync(comp, { maxOutputLength: Math.max(uncompSize, 1) });
      } else {
        return null;
      }
    } catch {
      return null;
    }
    if (raw.length !== uncompSize || crc32(raw) !== expectedCrc) return null;
    entries.set(name, raw);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return pos === cdOffset + cdSize ? entries : null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function referencesKnownId(text, dbInfo) {
  const ids = new Set();
  for (const c of (dbInfo?.cases || [])) {
    if (c?.id && String(c.id).trim().length >= 2) ids.add(String(c.id).trim());
  }
  for (const r of (dbInfo?.runs || [])) {
    if (r?.id && String(r.id).trim().length >= 2) ids.add(String(r.id).trim());
  }
  if (ids.size === 0) return true;
  for (const id of ids) {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(id)}(?:$|[^A-Za-z0-9_-])`);
    if (re.test(text)) return true;
  }
  return false;
}

export function reportTriad(dir, dbInfoOrDataDir) {
  if (!dir) return false;
  const files = ['测试用例.xlsx', '测试简报.md', 'Bug清单.md'].map((name) => path.join(dir, name));
  try {
    if (!files.every((file) => fs.lstatSync(file).isFile() && fs.statSync(file).size > 0)) return false;
    const summaryText = fs.readFileSync(files[1], 'utf8');
    const bugText = fs.readFileSync(files[2], 'utf8');
    if (!summaryText.trim() || !bugText.trim()) return false;
    const entries = parseZipEntries(fs.readFileSync(files[0]));
    if (!entries) return false;
    const wb = entries.get('xl/workbook.xml');
    const ws = entries.get('xl/worksheets/sheet1.xml');
    if (!wb || !ws) return false;
    const wbText = wb.toString('utf8');
    const wsText = ws.toString('utf8');
    if (!wbText.includes('<workbook') || !wbText.includes('<sheet') || !wsText.includes('<worksheet')) return false;
    if (dbInfoOrDataDir !== undefined && dbInfoOrDataDir !== null) {
      const dbInfo = typeof dbInfoOrDataDir === 'string' ? readAutoskillDb(dbInfoOrDataDir) : dbInfoOrDataDir;
      if (!referencesKnownId(`${summaryText}\n${bugText}`, dbInfo)) return false;
    }
    return true;
  } catch { return false; }
}

function collectEvidenceItems(row) {
  const items = [];
  if (Array.isArray(row?.per_target)) {
    for (const t of row.per_target) {
      for (const c of (t?.verified_evidence || [])) {
        items.push({
          recording_id: c?.recording_id || '',
          signature: c?.signature || '',
          run_ids: Array.isArray(c?.run_ids) ? c.run_ids : [],
          png_hashes: [
            ...(c?.png_sha256 ? [c.png_sha256] : []),
            ...(Array.isArray(c?.png_hashes) ? c.png_hashes : []),
          ],
        });
      }
    }
  }
  const trackA = row?.tracks?.A;
  if (Array.isArray(trackA?.audits)) {
    for (const a of trackA.audits) {
      items.push({
        recording_id: a?.recording_id || '',
        signature: a?.signature || '',
        run_ids: a?.run_id ? [a.run_id] : [],
        png_hashes: a?.png_sha256 ? [a.png_sha256] : [],
      });
    }
  }
  return items;
}

export function checkCrossRoundReuse(existingRows, pendingRow) {
  const runIds = new Set();
  const recIds = new Set();
  const sigs = new Set();
  const pngHashes = new Set();

  for (const row of (existingRows || [])) {
    for (const ev of collectEvidenceItems(row)) {
      for (const id of ev.run_ids) if (id) runIds.add(id);
      if (ev.recording_id) recIds.add(ev.recording_id);
      if (ev.signature) sigs.add(ev.signature);
      for (const h of ev.png_hashes) if (h) pngHashes.add(h);
    }
  }

  for (const ev of collectEvidenceItems(pendingRow)) {
    for (const id of ev.run_ids) {
      if (!id) continue;
      if (runIds.has(id)) return { ok: false, reason: 'reused_replay_run_id', field: 'run_id', value: id };
      runIds.add(id);
    }
    if (ev.recording_id) {
      if (recIds.has(ev.recording_id)) return { ok: false, reason: 'reused_recording_id', field: 'recording_id', value: ev.recording_id };
      recIds.add(ev.recording_id);
    }
    if (ev.signature) {
      if (sigs.has(ev.signature)) return { ok: false, reason: 'reused_step_signature', field: 'signature', value: ev.signature };
      sigs.add(ev.signature);
    }
    for (const h of ev.png_hashes) {
      if (!h) continue;
      if (pngHashes.has(h)) return { ok: false, reason: 'reused_png_sha256', field: 'png_sha256', value: h };
      pngHashes.add(h);
    }
  }
  return { ok: true };
}

// Compare the submitted file with a fresh native export of the same recording.
// Syntax checks compile the text only. Never execute submitted scripts.
export function verifyExport(bin, dataDir, c, framework, file) {
  try {
    if (!bin || !fs.lstatSync(file).isFile()) return false;
    const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim();
    if (!text || text.includes('skipped unsupported action:')) return false;
    const lang = framework === 'playwright' ? 'js' : 'py';
    const raw = execFileSync(bin, ['case', 'export', c.project_id, c.id, framework, '--lang', lang, '--json'], {
      env: { ...process.env, AUTOSKILL_ROOT: path.dirname(bin), AUTOSKILL_DATA_DIR: dataDir },
      timeout: 15000, encoding: 'utf8', stdio: 'pipe', maxBuffer: 10 * 1024 * 1024,
    });
    const actual = JSON.parse(raw);
    if (!actual.ok || actual.project_id !== c.project_id || actual.case_id !== c.id ||
        actual.recording_id !== c.recording_id || actual.framework !== framework ||
        actual.script.replaceAll('\r\n', '\n').trim() !== text) return false;
    const options = { input: text, timeout: 10000, stdio: 'pipe' };
    if (lang === 'js') execFileSync(process.execPath, ['--input-type=module', '--check'], options);
    else execFileSync('python3', ['-I', '-c', 'import sys; compile(sys.stdin.read(), "<export>", "exec")'], options);
    return true;
  } catch { return false; }
}

// Only accept an explicit decision from a compatible native validator. Explicit
// caller `bin` MUST take precedence over AUTOSKILL_BLOOD_BIN so untrusted env
// cannot redirect validation. Fail closed if neither is valid.
export function assertAsi(kind, value, bin) {
  const hasExplicitBin = bin !== undefined && bin !== null;
  const validatorBin = hasExplicitBin ? bin : process.env.AUTOSKILL_BLOOD_BIN;
  if (!validatorBin || typeof validatorBin !== 'string' || !validatorBin.trim()) {
    throw new Error('Blood ASI rejected ' + kind + ' / validator_unavailable');
  }
  let output;
  try {
    output = execFileSync(validatorBin, ['asi-check', kind], {
      input: JSON.stringify(value), encoding: 'utf8', timeout: 15000, stdio: 'pipe',
    });
  } catch (error) {
    let reason;
    try { reason = JSON.parse(error.stdout).error; } catch { /* missing or outdated binary */ }
    throw new Error('Blood ASI rejected ' + kind + ' / ' +
      (/^[a-z0-9_]{1,64}$/.test(reason || '') ? reason : 'validator_unavailable'));
  }
  let verdict;
  try { verdict = JSON.parse(output); } catch { throw new Error('Invalid Blood ASI response'); }
  if (verdict?.ok !== true || verdict.rule !== 'asi-1') throw new Error('Incompatible Blood ASI validator');
}

export function writeAsiResult(file, kind, value, bin) {
  const rejected = file.replace(/\.json$/, '.rejected.json');
  if (fs.existsSync(file) || fs.existsSync(rejected)) throw new Error('Result exists. Use a fresh output directory.');
  try {
    assertAsi(kind, value, bin);
  } catch (error) {
    fs.writeFileSync(rejected, JSON.stringify({ error: error.message, result: value }, null, 2), { flag: 'wx' });
    throw error;
  }
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { flag: 'wx' });
}
