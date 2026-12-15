// Install a public platform ZIP and verify the bundled application on a clean native runner.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPOSITORY = 'lance-donif/autoSkill';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = {
  'windows-x64': ['autoSkill-Windows-x64-Offline.zip', 'node/node.exe'],
  'linux-x64': ['autoSkill-Linux-x64-Offline.zip', 'node/bin/node'],
  'linux-arm64': ['autoSkill-Linux-arm64-Offline.zip', 'node/bin/node'],
};

function requireCond(condition, message) {
  if (!condition) throw new Error(message);
}

function log(message) {
  process.stdout.write(message + '\n');
}

function digest(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function isInside(parent, child) {
  const base = resolve(parent);
  const full = resolve(child);
  return full === base || full.startsWith(base + (process.platform === 'win32' ? '\\' : '/')) || full.startsWith(base + '/');
}

export function unpack(archive, root, target, zipMod) {
  const install = join(root, target === 'windows-x64' ? '程序 (Offline)' : 'bundle');
  const bundle = zipMod.openZip(archive);
  let entries;
  try {
    entries = bundle.entries();
    for (const entry of entries) {
      const dest = resolve(install, entry.filename);
      requireCond(isInside(install, dest), 'ZIP contains a path outside the install directory');
      if (entry.isDir) {
        mkdirSync(dest, { recursive: true });
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bundle.read(entry.filename));
      if (process.platform !== 'win32') {
        const mode = (entry.externalAttr >>> 16) & 0o777;
        if (mode) chmodSync(dest, mode);
      }
    }
  } finally {
    bundle.close();
  }
  return [install, { entries: entries.length, unpacked_bytes: entries.reduce((s, e) => s + e.fileSize, 0) }];
}

async function candidate(archive, root, target) {
  const filename = archive.split(/[\\/]/).pop();
  requireCond(filename === TARGETS[target][0], 'Archive filename does not match the requested target');
  const publisher = await import('../scripts/publish-release.mjs');
  const zipMod = await import('../skills/autoskill/app/autoskill/zip.mjs');
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  const metadata = publisher.describeArchive(archive, version);
  requireCond(metadata.package_lock_sha256 === digest(join(ROOT, 'package-lock.json')), 'The package was not built from this dependency lock');
  const [install, contents] = await unpack(archive, root, target, zipMod);
  return [install, {
    ...contents,
    tag: `v${version}`,
    archive_sha256: metadata.sha256,
    zip_bytes: metadata.bytes,
    zip_crc_ok: metadata.verification.zip_crc_ok,
    package_lock_sha256: metadata.package_lock_sha256,
  }];
}

async function download(root, target, requestedTag = null) {
  const archiveName = TARGETS[target][0];
  const endpoint = requestedTag ? `tags/${requestedTag}` : 'latest';
  const relResp = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases/${endpoint}`, {
    headers: { 'User-Agent': 'autoSkill-release-smoke' },
    signal: AbortSignal.timeout(30_000),
  });
  requireCond(relResp.ok, `Release lookup failed (${relResp.status})`);
  const release = await relResp.json();
  const tag = release.tag_name;
  requireCond(!requestedTag || requestedTag === tag, 'Release tag does not match the requested version');
  const assets = Object.fromEntries(release.assets.map((a) => [a.name, a]));
  const archive = assets[archiveName];
  const sumsResp = await fetch(assets['SHA256SUMS.txt'].browser_download_url, { signal: AbortSignal.timeout(30_000) });
  const sumsText = await sumsResp.text();
  const sums = {};
  for (const line of sumsText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) sums[parts[1]] = parts[0];
  }
  const expected = sums[archiveName];
  requireCond(archive.digest === `sha256:${expected}`, 'Published asset and SHA256SUMS.txt disagree');
  log(`Downloading ${tag} ${archiveName}, ${archive.size} bytes`);
  const path = join(root, archiveName);
  const binResp = await fetch(archive.browser_download_url, { signal: AbortSignal.timeout(120_000) });
  writeFileSync(path, Buffer.from(await binResp.arrayBuffer()));
  requireCond(statSync(path).size === archive.size && digest(path) === expected, 'Downloaded archive differs from the published asset');

  const zipMod = await import('../skills/autoskill/app/autoskill/zip.mjs');
  const [install, contents] = await unpack(path, root, target, zipMod);
  const meta = JSON.parse(readFileSync(join(install, 'package.json'), 'utf8'));
  requireCond(`v${meta.version}` === tag, 'Extracted package version differs from its release');
  return [install, { ...contents, tag, asset_id: archive.id, asset_sha256: expected, zip_bytes: archive.size }];
}

function workspaceEnv(data) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('AUTOSKILL_')) env[k] = v;
  }
  const headed = process.platform !== 'win32' && Boolean(env.DISPLAY);
  return {
    ...env,
    AUTOSKILL_WORKSPACE: data,
    AUTOSKILL_BROWSER: 'bundled',
    AUTOSKILL_HEADED: headed ? '1' : '0',
    AUTOSKILL_BRIDGE: 'off',
  };
}

function cli(skill, data, args, expected = 0) {
  let command;
  let extra = {};
  if (process.platform === 'win32') {
    const invoke = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console].OutputEncoding; '
      + '$argvList = @(ConvertFrom-Json $env:AS_SMOKE_ARGS); & $env:AS_SMOKE_CMD @argvList; exit $LASTEXITCODE';
    command = ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', invoke];
    extra = { AS_SMOKE_CMD: join(skill, 'autoskill.cmd'), AS_SMOKE_ARGS: JSON.stringify(['--session', 'release-smoke', ...args]) };
  } else {
    command = [join(skill, 'autoskill'), '--session', 'release-smoke', ...args];
  }
  log(`Running packaged command ${args[0]}`);
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(command[0], command.slice(1), {
      cwd: dirname(data),
      env: { ...workspaceEnv(data), ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout?.on('data', (c) => outChunks.push(c));
    child.stderr?.on('data', (c) => errChunks.push(c));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error on timeout.
      }
      rejectDone(new Error(`${args[0]} timed out after 180s`));
    }, 180_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      let result;
      try {
        result = JSON.parse(stdout);
      } catch (err) {
        rejectDone(new Error(`${args[0]} returned ${status} without JSON: ${stderr.slice(-1500)}`, { cause: err }));
        return;
      }
      if (status !== expected) {
        const problem = result.error || result.reason || result.browser_launch || result.missing || result.status;
        rejectDone(new Error(`${args[0]} returned ${status}: ${problem}`));
        return;
      }
      resolveDone(result);
    });
  });
}

function verifyReport(receipt, data, xlsxMod) {
  requireCond(
    receipt?.status === 'ready',
    `Task report is not ready (status=${receipt?.status ?? 'missing'}, error=${receipt?.error || receipt?.reason || 'none'})`,
  );
  const verified = {};
  for (const [field, key] of [['excel', 'sha256'], ['markdown', 'markdown_sha256'], ['bugs', 'bugs_sha256']]) {
    const file = resolve(receipt[field]);
    requireCond(isInside(data, file) && statSync(file).size > 0, `${field} is outside the fresh workspace or empty`);
    verified[field] = digest(file);
    requireCond(verified[field] === receipt[key], `${field} digest differs from its receipt`);
    if (field !== 'excel') {
      requireCond(readFileSync(file, 'utf8').trim().length > 0, `${field} text is empty`);
    }
  }
  const book = xlsxMod.loadWorkbook(receipt.excel);
  const sheet = book.getSheet('功能测试用例');
  requireCond(sheet.max_column === 14 && sheet.max_row > 1, 'Delivered workbook has no 14-column case data');
  const rows = [];
  for (let r = 1; r <= sheet.max_row; r += 1) {
    const rowVals = [];
    for (let c = 1; c <= sheet.max_column; c += 1) rowVals.push(sheet.cell(r, c).value ?? null);
    rows.push(rowVals);
  }
  verified.case_sheet_sha256 = createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex');
  return verified;
}

async function verifyCenter(skill, data) {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const env = { ...workspaceEnv(data), AUTOSKILL_QUEUE_IDLE_SECONDS: '0.5' };
  const child = spawn(
    process.execPath,
    [join(skill, 'app/autoskill/main.mjs'), 'dashboard', '--role', 'center', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: dirname(data), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2000) });
        if (resp.ok) {
          const state = await resp.json();
          requireCond(state.role === 'center' && resolve(state.workspace) === resolve(data) && state.runtime.bundled,
            'The server did not start in the packaged execution center');
          return { role: state.role, version: state.version };
        }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    throw new Error('The packaged execution center did not start');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function exercise(install, root, target) {
  const skill = join(install, 'autoskill');
  const data = join(root, '本地数据 (new)');
  const expectedNode = resolve(skill, 'vendor', target, TARGETS[target][1]);
  requireCond(resolve(process.execPath) === expectedNode, 'Expected the package Node.js 24 binary');

  const inventory = await cli(skill, data, ['verify']);
  requireCond(inventory.ok && inventory.files > 0 && !inventory.missing?.length && !inventory.changed?.length, 'Bundled runtime inventory failed');
  const doctor = await cli(skill, data, ['doctor', '--launch']);
  const vendor = resolve(skill, 'vendor');
  requireCond(doctor.ok && doctor.bundled_runtime && resolve(doctor.workspace) === resolve(data), 'Doctor selected another workspace or runtime');
  requireCond(isInside(vendor, doctor.chrome) && doctor.recorder === 'playwright', 'Doctor selected a system tool');
  requireCond(JSON.stringify(doctor.browser_launch) === JSON.stringify({ playwright: 'ok' }), 'The bundled Playwright browser must launch');
  requireCond(!existsSync(join(vendor, target, 'chromedriver')), 'An obsolete browser runtime was bundled');

  const appBase = pathToFileURL(join(skill, 'app/autoskill')).href;
  const [xlsxMod, ticketMod, captchaMod, loadMod, runnerMod] = await Promise.all([
    import(`${appBase}/xlsx.mjs`),
    import(pathToFileURL(join(skill, 'examples/ticket-desk/server.mjs')).href),
    import(`${appBase}/captcha.mjs`),
    import(`${appBase}/load-testing.mjs`),
    import(`${appBase}/runner.mjs`),
  ]);

  const calls = [];
  const site = await ticketMod.makeServer(0, '127.0.0.1');
  site.on('request', (req, res) => {
    res.on('finish', () => {
      const path = (req.url || '/').split('?')[0];
      if (path.startsWith('/api/')) calls.push([req.method, path, res.statusCode]);
    });
  });
  let uiId;
  let emptyId;
  let apiId;
  let retry;
  let loadResult;
  let solvedCaptcha;
  try {
    const url = `http://127.0.0.1:${site.serverPort || site.address().port}`;
    requireCond((await cli(skill, data, ['demo', '--url', url])).installed.id === 'ticket-desk', 'The packaged demo did not install');
    const completed = async (caseId, ...flags) => {
      const res = await cli(skill, data, ['run', 'ticket-desk', '--case', caseId, ...flags]);
      const st = await cli(skill, data, ['run-status', res.run_id]);
      requireCond(st.status === 'Pass', `${caseId} business run ended as ${st.status}`);
      verifyReport(st.test_report, data, xlsxMod);
      return [res.run_id, st.test_report];
    };
    [uiId] = await completed('TC-UI-002', '--engine', 'playwright');
    [emptyId] = await completed('TC-UI-003', '--engine', 'playwright');
    let receipt;
    [apiId, receipt] = await completed('TC-API-003', '--api-only');

    const db = new DatabaseSync(join(data, '.local', 'autoskill.db'));
    try {
      const execDetail = (cid, rid) => {
        const row = db.prepare('SELECT status, detail FROM results WHERE run_id=? AND case_id=?').get(rid, cid);
        requireCond(row && row.status === 'Pass', `Missing passing result for ${cid}`);
        return JSON.parse(row.detail);
      };
      const ui = execDetail('TC-UI-002', uiId);
      const empty = execDetail('TC-UI-003', emptyId);
      const api = execDetail('TC-API-003', apiId);
      requireCond(ui.assertions.some((c) => c.actual === '高' && c.passed), 'UI did not show high priority');
      requireCond(empty.assertions.some((c) => c.actual === '请填写标题' && c.passed), 'UI accepted an empty title');
      const sent = api.request.json;
      const body = typeof api.response.body === 'string' ? JSON.parse(api.response.body) : api.response.body;
      requireCond(sent.title === body.title && body.title === '接口回放工单' && api.response.status === 201, 'API did not create ticket');

      const original = verifyReport(receipt, data, xlsxMod);
      const snapshot = join(dirname(receipt.excel), 'snapshot.json');
      const frozen = digest(snapshot);
      const before = [db.prepare('SELECT count(*) AS n FROM runs').get().n, db.prepare('SELECT count(*) AS n FROM results').get().n];
      const reqBefore = calls.length;
      renameSync(receipt.markdown, join(dirname(data), 'held-original-brief.md'));
      const missing = await cli(skill, data, ['task-report', receipt.report_id], 2);
      requireCond(missing.status === 'failed', 'Missing brief was reported as completed');
      const recovered = await cli(skill, data, ['task-report', receipt.report_id, '--retry']);
      const restored = verifyReport(recovered, data, xlsxMod);
      requireCond(original.case_sheet_sha256 === restored.case_sheet_sha256 && original.markdown === restored.markdown && original.bugs === restored.bugs,
        'Retry changed business report content');
      requireCond(calls.length === reqBefore && digest(snapshot) === frozen, 'Retry mutated fixture or snapshot');
      retry = { report_id: receipt.report_id, missing_status: missing.status, restored_status: recovered.status, snapshot_sha256: frozen, runs_and_results: before };
    } finally {
      db.close();
    }

    const loadRun = await loadMod.enqueue('ticket-desk', ['TC-API-002'], { mode: 'performance', concurrency: 2, target_requests: 2 });
    const verdict = await runnerMod.execute(loadRun.id);
    loadResult = await loadMod.get(loadRun.id);
    requireCond(verdict.status === 'Pass' && loadResult.engine === 'locust' && loadResult.metrics.request_count === 2, 'Packaged load run failed');

    const pkgRequire = createRequire(join(install, 'package.json'));
    const { PNG } = pkgRequire(join(skill, 'node_modules/pngjs/lib/png.js'));
    const glyphs = {
      '1': ['..1..', '.11..', '..1..', '..1..', '..1..', '..1..', '.111.'],
      '2': ['.111.', '1...1', '....1', '..11.', '.1...', '1....', '11111'],
      '3': ['.111.', '1...1', '....1', '..11.', '....1', '1...1', '.111.'],
      '4': ['...1.', '..11.', '.1.1.', '1..1.', '11111', '...1.', '...1.'],
    };
    const captchaImg = new PNG({ width: 140, height: 48 });
    captchaImg.data.fill(255);
    const scale = 4;
    let ox = 16;
    for (const ch of '1234') {
      const rows = glyphs[ch];
      for (let r = 0; r < rows.length; r += 1) {
        for (let c = 0; c < rows[r].length; c += 1) {
          if (rows[r][c] === '1') {
            for (let dy = 0; dy < scale; dy += 1) {
              for (let dx = 0; dx < scale; dx += 1) {
                const p = ((10 + r * scale + dy) * 140 + (ox + c * scale + dx)) * 4;
                captchaImg.data[p] = 20;
                captchaImg.data[p + 1] = 20;
                captchaImg.data[p + 2] = 20;
                captchaImg.data[p + 3] = 255;
              }
            }
          }
        }
      }
      ox += 28;
    }
    solvedCaptcha = await captchaMod.solve(PNG.sync.write(captchaImg));
    requireCond(solvedCaptcha === '1234', `Bundled ONNX captcha failed: got ${solvedCaptcha}`);
  } finally {
    await new Promise((r) => { site.close(r); site.closeIdleConnections?.(); });
  }

  const knowFile = join(dirname(data), '知识样例.md');
  const knowContent = '# 工单核对\n发布后查看高优先级工单。\n';
  writeFileSync(knowFile, knowContent, 'utf8');
  await cli(skill, data, ['knowledge', 'write', 'ticket-desk', '验收/工单.md', '--file', knowFile]);
  const readKnow = await cli(skill, data, ['knowledge', 'read', 'ticket-desk', '验收/工单.md']);
  requireCond(readKnow.content === knowContent, 'Knowledge write/read mismatch');

  return {
    target,
    node: process.versions.node,
    runtime_files_verified: inventory.files,
    center: await verifyCenter(skill, data),
    knowledge: { file: '验收/工单.md', sha256: digest(knowFile) },
    browser_launch: doctor.browser_launch,
    playwright: { run_id: uiId },
    required_field: { run_id: emptyId },
    api: { run_id: apiId },
    load: { run_id: loadResult.id, requests: 2 },
    captcha: solvedCaptcha,
    retry,
  };
}

function setupLinux(install, data, target) {
  log('Configuring the extracted Linux package with setup-linux.sh');
  const res = spawnSync('sh', [join(install, 'setup-linux.sh')], {
    cwd: install,
    env: workspaceEnv(data),
    encoding: 'utf8',
    timeout: 60_000,
  });
  requireCond(res.status === 0, `ARM64/x64 package setup failed: ${(res.stderr || res.stdout || '').slice(-2500)}`);
  const setup = JSON.parse(res.stdout);
  requireCond(setup.ok && setup.platform.target === target, 'Installer did not configure the expected native runtime');
  return setup;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function main(argv = process.argv.slice(2)) {
  const args = { target: 'windows-x64', releaseTag: null, archive: null, workDir: null, proofOutput: null, exercise: null, receipt: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target') args.target = argv[++i];
    else if (argv[i] === '--release-tag') args.releaseTag = argv[++i];
    else if (argv[i] === '--archive') args.archive = resolve(argv[++i]);
    else if (argv[i] === '--work-dir') args.workDir = resolve(argv[++i]);
    else if (argv[i] === '--proof-output') args.proofOutput = resolve(argv[++i]);
    else if (argv[i] === '--exercise') args.exercise = resolve(argv[++i]);
    else if (argv[i] === '--receipt') args.receipt = resolve(argv[++i]);
  }
  if (args.exercise) {
    const res = await exercise(args.exercise, dirname(args.receipt), args.target);
    writeFileSync(args.receipt, JSON.stringify(res, null, 2) + '\n', 'utf8');
    return;
  }
  const temp = args.workDir || mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'autoskill-zip-'));
  try {
    requireCond(readdirSync(temp).length === 0, 'The installation must start in an empty temporary directory');
    const [install, artifact] = args.archive
      ? await candidate(args.archive, temp, args.target)
      : await download(temp, args.target, args.releaseTag);
    const data = join(temp, '本地数据 (new)');
    const setup = args.target.startsWith('linux') ? setupLinux(install, data, args.target) : null;
    const nodeBin = join(install, 'autoskill/vendor', args.target, TARGETS[args.target][1]);
    const receipt = join(temp, 'receipt.json');
    const run = spawnSync(nodeBin, [fileURLToPath(import.meta.url), '--target', args.target, '--exercise', install, '--receipt', receipt], {
      cwd: temp,
      env: workspaceEnv(data),
      encoding: 'utf8',
      timeout: 600_000,
    });
    requireCond(run.status === 0, `Exercise failed: ${run.stderr || run.stdout}`);
    const result = { release: artifact, ...JSON.parse(readFileSync(receipt, 'utf8')), ...(setup ? { setup } : {}) };
    const rendered = JSON.stringify(result, null, 2);
    if (args.proofOutput) writeFileSync(args.proofOutput, rendered + '\n', 'utf8');
    log(rendered);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${args.target} ZIP acceptance\n\n\`\`\`json\n${rendered}\n\`\`\`\n`, 'utf8');
    }
  } finally {
    if (!args.workDir) rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
