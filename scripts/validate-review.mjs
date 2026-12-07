// Run explicitly selected existing validation tools with isolated data and retained logs.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const NODE_SUITES = {
  conventions: ['tests/conventions.test.mjs'],
  execution: ['tests/core-store.test.mjs', 'tests/plans-delivery.test.mjs', 'tests/cli-bridge.test.mjs', 'tests/ir-node.test.mjs'],
  knowledge: ['tests/cases-folders-context.test.mjs', 'tests/data-sync-share.test.mjs'],
  'review-tools': ['tests/code-review.test.mjs'],
  host: [
    'tests/plugin.test.mjs',
    'tests/host-adapter.test.mjs',
    'tests/host-backend.test.mjs',
    'tests/host-commands.test.mjs',
    'tests/host-state-summary.test.mjs',
  ],
  environments: ['tests/data-sync-share.test.mjs', 'tests/windows-report-delivery.test.mjs'],
};
export const SUITES = ['lint', 'biome', ...Object.keys(NODE_SUITES), 'review-rules'];

export function which(name) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return null;
}

function existingTool(name, supplied, root, whichFn = which) {
  let found = null;
  if (supplied) {
    const candidate = resolve(supplied);
    found = existsSync(candidate) && statSync(candidate).isFile() ? candidate : whichFn(supplied);
  } else {
    const suffix = process.platform === 'win32' ? '.cmd' : '';
    const local = join(root, 'node_modules/.bin', name + suffix);
    const localExe = process.platform === 'win32' ? join(root, 'node_modules/.bin', name + '.exe') : local;
    if (existsSync(localExe) && statSync(localExe).isFile()) {
      found = localExe;
    } else if (existsSync(local) && statSync(local).isFile()) {
      found = local;
    } else {
      found = whichFn(name);
    }
  }
  if (!found) {
    throw new Error(`缺少 ${name}；请提供已有工具路径，不会自动安装`);
  }
  return found;
}

function isInside(parent, child) {
  const base = resolve(parent);
  const full = resolve(child);
  return full === base || full.startsWith(base + (process.platform === 'win32' ? '\\' : '/')) || full.startsWith(base + '/');
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function buildCommands(root, suites = [], nodeTests = [], { biome = null, node = null, whichFn = which } = {}) {
  const resolvedRoot = resolve(root);
  const commands = [];
  const collectedNodeTests = [...nodeTests];
  const expanded = [];
  const seen = new Set();
  for (const suite of suites) {
    const items = suite === 'lint' ? ['biome'] : [suite];
    for (const item of items) {
      if (!seen.has(item)) {
        seen.add(item);
        expanded.push(item);
      }
    }
  }

  for (const suite of expanded) {
    if (suite === 'biome') {
      try {
        const executable = existingTool('biome', biome, resolvedRoot, whichFn);
        commands.push({ name: 'biome', argv: [executable, 'lint'], version_argv: [executable, '--version'] });
      } catch (error) {
        commands.push({ name: 'biome', argv: [], error: error.message });
      }
    } else if (Object.hasOwn(NODE_SUITES, suite)) {
      const suitePaths = NODE_SUITES[suite];
      for (const name of suitePaths) {
        const full = resolve(resolvedRoot, name);
        if (!isInside(resolvedRoot, full) || !existsSync(full) || !statSync(full).isFile()) {
          throw new Error('Node 测试路径必须指向仓库内的现有文件');
        }
      }
      try {
        const executable = node || existingTool('node', null, resolvedRoot, whichFn);
        commands.push({
          name: suite,
          argv: [executable, '--test', '--test-concurrency=1', '--test-reporter=tap', ...suitePaths],
          version_argv: [executable, '--version'],
          test_kind: 'node',
          isolated_env: true,
        });
      } catch (error) {
        commands.push({ name: suite, argv: [], error: error.message });
      }
    } else if (suite === 'review-rules') {
      const nodeExe = node || process.execPath;
      commands.push({
        name: suite,
        argv: [nodeExe, join(resolvedRoot, 'scripts/code-review.mjs'), '--root', resolvedRoot, 'check'],
      });
    } else {
      throw new Error(`未知检查范围：${suite}`);
    }
  }

  if (collectedNodeTests.length) {
    const paths = [...new Set(collectedNodeTests)];
    for (const name of paths) {
      const full = resolve(resolvedRoot, name);
      if (!isInside(resolvedRoot, full) || !existsSync(full) || !statSync(full).isFile()) {
        throw new Error('Node 测试路径必须指向仓库内的现有文件');
      }
    }
    try {
      const executable = node || existingTool('node', null, resolvedRoot, whichFn);
      commands.push({
        name: 'node-contracts',
        argv: [executable, '--test', '--test-concurrency=1', '--test-reporter=tap', ...paths],
        version_argv: [executable, '--version'],
        test_kind: 'node',
      });
    } catch (error) {
      commands.push({ name: 'node-contracts', argv: [], error: error.message });
    }
  }
  return commands;
}

export function validationEnvironment(output) {
  const runtimeKeys = new Set([
    'AUTOSKILL_CHROMIUM',
    'AUTOSKILL_CHROMEDRIVER',
    'AUTOSKILL_AGENT_BROWSER',
    'AUTOSKILL_BROWSER',
    'AUTOSKILL_DSH_SDK_ROOT',
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT') continue;
    if (!key.startsWith('AUTOSKILL_') || runtimeKeys.has(key) || key.startsWith('AUTOSKILL_REVIEW_')) {
      env[key] = value;
    }
  }
  const defaultTmp = join(output, 'tmp');
  const useShortTmp = process.platform === 'win32' && defaultTmp.length > 140;
  const temporary = useShortTmp ? mkdtempSync(join(tmpdir(), 'autoskill-vr-')) : defaultTmp;
  if (!useShortTmp) mkdirSync(temporary, { recursive: true });
  return {
    ...env,
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    AUTOSKILL_WORKSPACE: useShortTmp ? join(temporary, 'workspace') : join(output, 'workspace'),
    AUTOSKILL_CASE_SKILL: useShortTmp ? join(temporary, 'case-sheet') : join(output, 'case-sheet'),
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_HEADED: '0',
  };
}

function runProcessToLog(argv, root, env, logChunks, timeoutSec) {
  return new Promise((resolveDone) => {
    let settled = false;
    let timer = null;
    const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(argv[0]);
    const cmd = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : argv[0];
    const args = isWinBatch ? ['/d', '/s', '/c', argv[0], ...argv.slice(1)] : argv.slice(1);
    const child = spawn(cmd, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveDone(code);
    };
    child.stdout?.on('data', (chunk) => logChunks.push(chunk));
    child.stderr?.on('data', (chunk) => logChunks.push(chunk));
    child.on('error', (error) => {
      logChunks.push(Buffer.from(`${error.message}\n`, 'utf8'));
      finish(127);
    });
    child.on('close', (code, signal) => {
      if (code === null) {
        finish(signal ? 128 : 1);
      } else {
        finish(code);
      }
    });
    timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
      logChunks.push(Buffer.from(`\n检查超过 ${timeoutSec} 秒，已终止。\n`, 'utf8'));
      finish(124);
    }, timeoutSec * 1000);
  });
}

function skipCount(command, logPath) {
  if (!command.test_kind || !existsSync(logPath)) return 0;
  const text = readFileSync(logPath, 'utf8');
  const matches = [...text.matchAll(/^# skipped (\d+)/gm)];
  return matches.length ? Number.parseInt(matches.at(-1)[1], 10) : 0;
}

function githubError(result, write = (s) => process.stdout.write(s + '\n')) {
  const buf = readFileSync(result.log);
  const tail = buf.subarray(Math.max(0, buf.length - 2000)).toString('utf8');
  const message = `检查失败：${result.name}（退出码 ${result.exit_code}，跳过 ${result.skipped ?? 0}）\n${tail}`;
  const escaped = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  write(`::error::${escaped}`);
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function runCommands(
  root,
  commands,
  output,
  timeout = 600,
  { failOnSkip = false, showLogs = false, write = (s) => process.stdout.write(s + '\n') } = {},
) {
  const resolvedRoot = resolve(root);
  const resolvedOutput = resolve(output);
  if (existsSync(resolvedOutput) && readdirSync(resolvedOutput).length > 0) {
    throw new Error('输出目录非空，请使用新目录保留前次结果');
  }
  mkdirSync(resolvedOutput, { recursive: true });
  const env = validationEnvironment(resolvedOutput);
  const shortTmp = env.TMPDIR !== join(resolvedOutput, 'tmp') ? env.TMPDIR : null;
  const results = [];

  try {
    for (let idx = 0; idx < commands.length; idx += 1) {
      const command = commands[idx];
      const started = performance.now();
      const safeName = command.name.replaceAll('*', 'all').replaceAll('?', 'any');
      const logPath = join(resolvedOutput, `${String(idx + 1).padStart(2, '0')}-${safeName}.log`);
      const chunks = [];
      let code = 0;

      const isoBase = shortTmp ? join(shortTmp, 'isolated', safeName) : join(resolvedOutput, 'isolated', safeName);
      const cmdEnv = command.isolated_env
        ? {
            ...env,
            AUTOSKILL_WORKSPACE: join(isoBase, 'ws'),
            AUTOSKILL_CASE_SKILL: join(isoBase, 'cs'),
          }
        : env;

      if (command.error) {
        chunks.push(Buffer.from(`${command.error}\n`, 'utf8'));
        code = 127;
      } else {
        let versionOk = true;
        if (command.version_argv) {
          const versionCode = await runProcessToLog(command.version_argv, resolvedRoot, cmdEnv, chunks, Math.min(timeout, 15));
          if (versionCode !== 0) {
            code = versionCode;
            versionOk = false;
          }
        }
        if (versionOk) {
          code = await runProcessToLog(command.argv, resolvedRoot, cmdEnv, chunks, timeout);
        }
      }

      writeFileSync(logPath, Buffer.concat(chunks));
      if (showLogs && existsSync(logPath)) {
        const content = readFileSync(logPath, 'utf8');
        write(`\n检查日志：${command.name}`);
        process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
      }
      const skipped = skipCount(command, logPath);
      const seconds = Math.round((performance.now() - started)) / 1000;
      results.push({
        ...command,
        exit_code: code,
        log: logPath,
        seconds,
        skipped,
        coverage_ok: !(failOnSkip && skipped > 0),
      });
    }
  } finally {
    if (shortTmp) {
      rmSync(shortTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  if (showLogs && env.GITHUB_ACTIONS === 'true') {
    for (const item of results) {
      if (item.exit_code !== 0 || !item.coverage_ok) {
        githubError(item, write);
      }
    }
  }

  let failed = 0;
  for (const item of results) {
    if (item.exit_code !== 0 || !item.coverage_ok) {
      failed = item.exit_code || 1;
      break;
    }
  }
  const summary = {
    ok: failed === 0,
    root: resolvedRoot,
    output_dir: resolvedOutput,
    results,
    exit_code: failed >= 0 ? failed : 128 - failed,
  };
  writeFileSync(join(resolvedOutput, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  return summary;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function parseArgs(argv) {
  const opts = {
    root: ROOT,
    suites: [],
    nodeTests: [],
    biome: null,
    node: null,
    outputDir: null,
    timeout: 600,
    list: false,
    dryRun: false,
    failOnSkip: false,
    showLogs: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = resolve(argv[++i]);
    else if (arg === '--suite') opts.suites.push(argv[++i]);
    else if (arg === '--node-test') opts.nodeTests.push(argv[++i]);
    else if (arg === '--biome') opts.biome = argv[++i];
    else if (arg === '--node') opts.node = argv[++i];
    else if (arg === '--output-dir') opts.outputDir = resolve(argv[++i]);
    else if (arg === '--timeout') opts.timeout = Number(argv[++i]);
    else if (arg === '--list') opts.list = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--fail-on-skip') opts.failOnSkip = true;
    else if (arg === '--show-logs') opts.showLogs = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), { whichFn = which, write = (s) => process.stdout.write(s + '\n') } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    write(JSON.stringify({ ok: false, error: error.message }));
    return 2;
  }
  if (args.list) {
    write(JSON.stringify({ suites: SUITES, node_suites: NODE_SUITES }, null, 2));
    return 0;
  }
  let result;
  try {
    const root = resolve(args.root);
    if (!existsSync(root) || !statSync(root).isDirectory() || !(args.timeout > 0)) {
      throw new Error('仓库必须存在，timeout 必须大于 0');
    }
    if (!args.suites.length && !args.nodeTests.length) {
      throw new Error('必须显式选择 --suite 或 --node-test');
    }
    const commands = buildCommands(root, args.suites, args.nodeTests, { biome: args.biome, node: args.node, whichFn });
    if (args.dryRun) {
      result = { ok: !commands.some((c) => c.error), commands };
    } else {
      if (!args.outputDir) {
        throw new Error('必须指定 --output-dir；可位于仓库外');
      }
      result = await runCommands(root, commands, args.outputDir, args.timeout, {
        failOnSkip: args.failOnSkip,
        showLogs: args.showLogs,
        write,
      });
    }
  } catch (error) {
    write(JSON.stringify({ ok: false, error: error.message }));
    return 2;
  }
  write(JSON.stringify(result, null, 2));
  return result.exit_code ?? (result.ok ? 0 : 2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const code = await main();
  process.exit(code);
}
