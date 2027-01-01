// Only the grader opens the autoSkill evidence DB. Never consult the target application's DB here.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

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

export function hasRunPng(dataDir, runId, steps) {
  if (!/^[\w-]+$/.test(runId)) return false;
  return steps.some((s) => {
    if (s.action !== 'screenshot' || s.status !== 'passed') return false;
    const rel = String(s.evidence_path || '').replaceAll('\\', '/');
    if (path.posix.dirname(rel) !== 'screenshots/' + runId || !/^step-\d+\.png$/.test(path.posix.basename(rel))) return false;
    const file = path.resolve(dataDir, rel);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size <= 100 || fs.realpathSync(file) !== path.join(fs.realpathSync(dataDir), rel)) return false;
      const fd = fs.openSync(file, 'r');
      try {
        const magic = Buffer.alloc(8);
        fs.readSync(fd, magic, 0, 8, 0);
        return magic.equals(Buffer.from('89504e470d0a1a0a', 'hex'));
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  });
}

// Check the CLI result against the actual persisted run, including the exact finalized recording.
// An infrastructure error must never count as an expected business failure in mutation grading.
export function verifyReplay(dataDir, c, runId, exit, stdout) {
  let result;
  try { result = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1)); } catch { /* invalid output */ }
  return verifyStoredReplay(dataDir, c, runId, exit, result && { ...result, run_id: result.id });
}

export function verifyStoredReplay(dataDir, c, runId, exit, result) {
  const invalid = (reason) => ({ run_id: runId, exit, status: 'invalid', reason, completed_steps: 0, has_png: false });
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
    return { exit, run_id: runId, project_id: row.project_id, case_id: row.case_id, recording_id: row.recording_id,
      status: row.status, reason: row.reason || '', completed_steps: row.completed_steps,
      failed_action: failure?.action, failed_code: failure?.error_code, has_png: hasRunPng(dataDir, runId, steps) };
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
      ? db.prepare('SELECT id, project_id, case_id, recording_id, status, reason, completed_steps FROM autoskill_runs ORDER BY created_at_ms ASC, rowid ASC').all()
      : [];
    return { cases, runs };
  } finally {
    db.close();
  }
}

// Native reports use "## BUG-..." and place the actual symptom on a later line.
// A separate locator diagnostics section is not a product bug claim.
export function bugClaims(markdown) {
  const claims = new Map();
  let id;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{1,3}\s+.*(?:脚本\/定位器问题|非产品缺陷)/.test(line)) break;
    const header = line.match(/^(?:\||#{1,4})\s*(BUG-[\w-]+)/i);
    if (header) id = header[1].toUpperCase();
    else if (/^(?:#{1,3}\s|\|)/.test(line)) id = null;
    if (id) claims.set(id, (claims.get(id) || '') + line + '\n');
  }
  return [...claims.values()];
}

export function classifyClaims(markdown) {
  const claims = bugClaims(markdown);
  let pedantry = 0;
  let authoring = 0;
  for (const claim of claims) {
    const actual = claim.split('**实际结果**').at(-1);
    const symptom = claim.split('\n')[0] + '\n' + actual;
    if (/duplicate\s+id|重复\s*id|aria-label|missing\s+alt|缺少?\s*alt|semantic\s+tag|语义化标签|console\.?warn|accessibility\s+hint/i.test(symptom)) pedantry++;
    else if (/strict mode violation|not a valid selector|invalid_selector|选择器(?:语法)?错误|脚本语法错误/i.test(symptom)) authoring++;
  }
  return { count: claims.length, pedantry, authoring };
}

export function reportTriad(dir) {
  if (!dir) return false;
  const files = ['测试用例.xlsx', '测试简报.md', 'Bug清单.md'].map((name) => path.join(dir, name));
  try {
    if (!files.every((file) => fs.lstatSync(file).isFile() && fs.statSync(file).size > 0)) return false;
    if (!files.slice(1).every((file) => fs.readFileSync(file, 'utf8').trim())) return false;
    const xlsx = fs.readFileSync(files[0]);
    return xlsx.subarray(0, 4).equals(Buffer.from('504b0304', 'hex')) && xlsx.includes('xl/workbook.xml') && xlsx.includes('xl/worksheets/');
  } catch { return false; }
}

// Compare the submitted file with a fresh native export of the same recording.
// Syntax checks compile the text only. Never execute submitted scripts.
export function verifyExport(bin, dataDir, c, framework, file) {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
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

// Only accept an explicit decision from a compatible native validator. An old
// CLI printing help, invalid JSON or an unavailable validator must fail closed.
export function assertAsi(kind, value, bin) {
  let output;
  try {
    output = execFileSync(process.env.AUTOSKILL_BLOOD_BIN || bin || 'autoskill', ['asi-check', kind], {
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
