import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { installNpmPackages } from '../../scripts/build-windows-bundle.mts';
import { maskCode, parsePorcelainTarget, unquoteGitPath } from '../../scripts/check-ts-strict.mts';
import { main as codeReviewMain, view as codeReviewView } from '../../scripts/code-review.mts';
import { isInside } from '../../scripts/lib/path-utils.mts';
import {
  extractTarGz,
  fetchFile,
  fetchNode,
  NODE_VERSION,
  readTarGzEntries,
  sha256Bytes,
} from '../../scripts/offline-assets.mts';
import { run as runBrowserDashboardRule } from '../../scripts/review_rules/browser-dashboard.mts';
import { run as runMockOnlyRule } from '../../scripts/review_rules/mock-only.mts';
import { run as runRepositoryRule } from '../../scripts/review_rules/repository.mts';
import { main as runWorkflowMain } from '../../scripts/run-workflow.mts';
import { packZip } from '../../skills/autoskill/app/autoskill/zip.mts';

const ROOT = resolve(import.meta.dirname, '..', '..');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function tarHeader(
  name: string,
  size: number,
  typeFlag: string,
  options: { rawSize?: string } = {},
): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').subarray(0, 100).copy(header, 0);
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  const sizeField = options.rawSize ?? `${size.toString(8).padStart(11, '0')}\0`;
  Buffer.from(sizeField, 'ascii').subarray(0, 12).copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  Buffer.from('        ', 'ascii').copy(header, 148);
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function tarBlock(data: Buffer): Buffer {
  const paddedLen = Math.ceil(data.length / 512) * 512;
  const out = Buffer.alloc(paddedLen, 0);
  data.copy(out, 0);
  return out;
}

function paxRecord(key: string, value: string): Buffer {
  const payload = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = payload.length + String(payload.length).length;
  while (Buffer.byteLength(`${len}`, 'ascii') + payload.length !== len) {
    len = Buffer.byteLength(`${len}`, 'ascii') + payload.length;
  }
  return Buffer.concat([Buffer.from(String(len), 'ascii'), payload]);
}

function buildTarGz(chunks: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024, 0)]));
}

function findPython(): string | null {
  for (const cmd of ['python', 'python3']) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) return cmd;
  }
  return null;
}

describe('Swarm round 3 script regressions', () => {
  it('isInside handles filesystem roots, win32 casing, sibling prefixes, and ..foo children', () => {
    const rootDir = resolve(ROOT);
    assert.equal(isInside(rootDir, rootDir), true);
    assert.equal(isInside(rootDir, join(rootDir, 'scripts')), true);
    assert.equal(isInside(rootDir, join(rootDir, '..foo.mts')), true);
    assert.equal(isInside(rootDir, `${rootDir}-other`), false);
    assert.equal(isInside(rootDir, join(rootDir, '..', 'outside')), false);

    if (process.platform === 'win32') {
      assert.equal(isInside('C:\\', 'C:\\Windows'), true);
      assert.equal(isInside('c:\\alpha\\beta', 'C:\\ALPHA\\BETA\\file.txt'), true);
      assert.equal(isInside('c:\\alpha\\beta', 'C:\\ALPHA\\BETA-2\\file.txt'), false);
      assert.equal(isInside('C:\\alpha', 'D:\\alpha\\file.txt'), false);
    } else {
      assert.equal(isInside('/', '/tmp'), true);
    }
  });

  it('installNpmPackages rejects package_path equal to node_modules root', () => {
    const dir = makeTempDir('autoskill-win-bundle-');
    try {
      const nodeModulesDir = join(dir, 'node_modules');
      assert.throws(
        () => installNpmPackages(
          dir,
          {
            packages: [
              {
                name: 'bad-root-pkg',
                version: '1.0.0',
                file: 'bad.tgz',
                sha256: '0'.repeat(64),
                package_path: 'node_modules',
              },
            ],
          },
          nodeModulesDir,
        ),
        /Unsafe package destination: node_modules/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repository review rule parses TS-typed NODE_SUITES and validates CI --suite names', () => {
    const findings = runRepositoryRule(ROOT);
    const suiteFindings = findings.filter(
      (f) => f.message.includes('CI 选择了未知验证范围') || f.message.includes('CI 验证范围引用缺失测试'),
    );
    assert.deepEqual(suiteFindings, []);
  });

  it('offline-assets parsePaxHeaders uses UTF-8 byte offsets and validates tar sizes', () => {
    const dir = makeTempDir('autoskill-tar-pax-');
    try {
      const utf8Path = '测试目录/文件-αβ.txt';
      const paxData = Buffer.concat([paxRecord('path', utf8Path), paxRecord('comment', 'ok')]);
      const firstBody = Buffer.from('hello utf8', 'utf8');
      const secondBody = Buffer.from('second', 'utf8');
      const archive = join(dir, 'utf8.tar.gz');
      writeFileSync(
        archive,
        buildTarGz([
          tarHeader('PaxHeader/x', paxData.length, 'x'),
          tarBlock(paxData),
          tarHeader('fallback.txt', firstBody.length, '0'),
          tarBlock(firstBody),
          tarHeader('next.txt', secondBody.length, '0'),
          tarBlock(secondBody),
        ]),
      );
      const entries = readTarGzEntries(archive);
      assert.equal(entries.length, 2);
      assert.equal(entries[0]?.name, utf8Path);
      assert.equal(entries[0]?.data.toString('utf8'), 'hello utf8');
      assert.equal(entries[1]?.name, 'next.txt');
      assert.equal(entries[1]?.data.toString('utf8'), 'second');

      const truncated = join(dir, 'truncated.tar.gz');
      writeFileSync(truncated, gzipSync(tarHeader('big.bin', 2048, '0')));
      assert.throws(() => readTarGzEntries(truncated), /Corrupt or truncated tar entry/);

      const badSize = join(dir, 'bad-size.tar.gz');
      writeFileSync(badSize, buildTarGz([tarHeader('bad.bin', 0, '0', { rawSize: 'notoctal\0\0\0\0' })]));
      assert.throws(() => readTarGzEntries(badSize), /Invalid tar entry size/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offline-assets extractTarGz validates raw entry paths before stripping components', () => {
    const dir = makeTempDir('autoskill-tar-unsafe-');
    try {
      const body = Buffer.from('boom', 'utf8');
      for (const badName of ['../foo.txt', '/etc/passwd', 'pkg/../evil.txt']) {
        const archive = join(dir, `${createHash('sha256').update(badName).digest('hex').slice(0, 8)}.tar.gz`);
        writeFileSync(archive, buildTarGz([tarHeader(badName, body.length, '0'), tarBlock(body)]));
        const dest = join(dir, 'out');
        assert.throws(
          () => extractTarGz(archive, dest, { stripComponents: 1 }),
          /Unsafe archive member/,
          `expected ${badName} to be rejected`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offline-assets fetchFile and fetchNode never leave poisoned cache on hash mismatch', async () => {
    const dir = makeTempDir('autoskill-fetch-verify-');
    const origFetch = globalThis.fetch;
    try {
      const target = join(dir, 'artifact.bin');
      const goodBytes = Buffer.from('good-payload', 'utf8');
      const badBytes = Buffer.from('corrupt-payload', 'utf8');
      const goodHash = sha256Bytes(goodBytes);

      globalThis.fetch = async () => new Response(badBytes, { status: 200 });
      await assert.rejects(
        () => fetchFile('https://example.invalid/artifact.bin', target, {
          verify: (_buf, digest) => {
            if (digest !== goodHash) throw new Error('hash mismatch');
          },
        }),
        /hash mismatch/,
      );
      assert.equal(existsSync(target), false);
      assert.equal(existsSync(`${target}.source.json`), false);

      // Poison an existing cache entry and confirm verify deletes it on mismatch.
      writeFileSync(target, badBytes);
      writeFileSync(`${target}.source.json`, JSON.stringify({
        file: 'artifact.bin',
        url: 'https://example.invalid/artifact.bin',
        bytes: badBytes.length,
        sha256: sha256Bytes(badBytes),
      }));
      await assert.rejects(
        () => fetchFile('https://example.invalid/artifact.bin', target, {
          verify: (_buf, digest) => {
            if (digest !== goodHash) throw new Error('poisoned cache');
          },
        }),
        /poisoned cache/,
      );
      assert.equal(existsSync(target), false);
      assert.equal(existsSync(`${target}.source.json`), false);

      const archiveName = `node-v${NODE_VERSION}-win-x64.zip`;
      let attempt = 0;
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/SHASUMS256.txt')) {
          return new Response(`${goodHash}  ${archiveName}\n`, { status: 200 });
        }
        attempt += 1;
        return new Response(attempt === 1 ? badBytes : goodBytes, { status: 200 });
      };
      const nodeZip = join(dir, 'node', 'node.zip');
      await assert.rejects(() => fetchNode(dir, 'win-x64'), /校验失败/);
      assert.equal(existsSync(nodeZip), false);
      assert.equal(existsSync(`${nodeZip}.source.json`), false);

      const ok = await fetchNode(dir, 'win-x64');
      assert.equal(ok.sha256, goodHash);
      assert.equal(existsSync(nodeZip), true);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('check-ts-strict maskCode keeps template interpolations and handles regex/division; porcelain paths unquote', () => {
    const templateAny = 'const s = `prefix ${x as any} suffix`;';
    assert.match(maskCode(templateAny), /\bas\s+any\b/);

    const nestedTemplateAny = 'const s = `outer ${`inner ${y as any}`}`;';
    assert.match(maskCode(nestedTemplateAny), /\bas\s+any\b/);

    const regexWithQuote = "const r = /don't/;\nconst z: any = 1;";
    assert.match(maskCode(regexWithQuote), /:\s*any\b/);

    const memberPropDiv = "const v = obj.return / 2;\nconst s = 'not: any';\nconst z: any = 1;";
    const maskedDiv = maskCode(memberPropDiv);
    assert.equal(maskedDiv.includes('not: any'), false);
    assert.match(maskedDiv, /:\s*any\b/);

    assert.equal(unquoteGitPath('"dir/a b.mts"'), 'dir/a b.mts');
    assert.equal(unquoteGitPath('"dir/\\346\\265\\213\\350\\257\\225.mts"'), 'dir/测试.mts');
    assert.equal(parsePorcelainTarget('"old name.mts" -> "new name.mts"'), 'new name.mts');
    assert.equal(parsePorcelainTarget('"a -> b.mts"'), 'a -> b.mts');
  });

  it('code-review rejects NaN or non-integer --start/--end values', async () => {
    assert.throws(() => codeReviewView(ROOT, 'package.json', Number.NaN, 10), /行号必须从 1 开始/);
    assert.throws(() => codeReviewView(ROOT, 'package.json', 1, Number.NaN), /行号必须从 1 开始/);

    const lines: string[] = [];
    const write = (s: string): void => {
      lines.push(s);
    };
    assert.equal(await codeReviewMain(['view', 'package.json', '--start', 'abc'], { write }), 2);
    assert.equal(await codeReviewMain(['view', 'package.json', '--end', 'abc'], { write }), 2);
    assert.equal(await codeReviewMain(['view', 'package.json', '--start', '12abc'], { write }), 2);
  });

  it('run-workflow exits non-zero instead of falling back when custom module lacks exports', async () => {
    const dir = makeTempDir('autoskill-workflow-');
    try {
      const emptyMod = join(dir, 'empty-workflow.mts');
      writeFileSync(emptyMod, 'export const unrelated = 123;\n', 'utf8');
      const code = await runWorkflowMain([emptyMod]);
      assert.equal(code, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('record-release-result fails loudly when Windows anchor row is missing', () => {
    const dir = makeTempDir('autoskill-release-rec-');
    try {
      const reportPath = join(dir, 'reports', '交付验证报告.md');
      const resultDir = join(dir, 'result');
      const proofDir = join(dir, 'proof');
      mkdirSync(join(dir, 'reports'), { recursive: true });
      mkdirSync(resultDir, { recursive: true });
      mkdirSync(proofDir, { recursive: true });
      const originalReport = '# Report\n| 源码 | old | note |\n## 6. 未验证\n';
      writeFileSync(reportPath, originalReport, 'utf8');
      writeFileSync(
        join(resultDir, 'offline-package.json'),
        JSON.stringify({
          built_from_commit: 'abc1234',
          file: 'pkg-win.zip',
          bytes: 100,
          sha256: 'a'.repeat(64),
          packages: [
            { target: 'windows-x64', file: 'pkg-win.zip', bytes: 100, sha256: 'a'.repeat(64) },
            { target: 'linux-x64', file: 'pkg-linux.tar.gz', bytes: 90, sha256: 'b'.repeat(64) },
          ],
        }),
        'utf8',
      );
      const res = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts', 'record-release-result.mts'), '--result', resultDir, '--proof', proofDir],
        {
          cwd: dir,
          encoding: 'utf8',
          windowsHide: true,
          env: {
            ...process.env,
            RELEASE_TAG: 'v0.0.1-test',
            RELEASE_COMMIT: 'abc1234',
            RELEASE_JOB_STATUS: 'success',
            RELEASE_RUN_ID: '1',
            RELEASE_REPOSITORY: 'example/repo',
          },
        },
      );
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Windows x64 完整离线包/);
      assert.equal(readFileSync(reportPath, 'utf8'), originalReport);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('browser-dashboard rule accepts ..foo.js relative import inside ui/js', () => {
    const dir = makeTempDir('autoskill-browser-dash-');
    try {
      const uiDir = join(dir, 'skills', 'autoskill', 'app', 'ui');
      const jsDir = join(uiDir, 'js');
      mkdirSync(jsDir, { recursive: true });
      writeFileSync(
        join(uiDir, 'index.html'),
        '<!doctype html><html><body><script type="module" src="./js/entry.js"></script></body></html>',
        'utf8',
      );
      writeFileSync(join(jsDir, 'entry.js'), "import './..foo.js';\n", 'utf8');
      writeFileSync(join(jsDir, '..foo.js'), 'export const ok = true;\n', 'utf8');
      const findings = runBrowserDashboardRule(dir);
      assert.deepEqual(findings, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mock-only rule closes xlsx archive handle after scanning', () => {
    const dir = makeTempDir('autoskill-mock-only-');
    try {
      const xlsxPath = join(dir, 'sample.xlsx');
      writeFileSync(xlsxPath, packZip([{ name: 'xl/worksheets/sheet1.xml', data: '<worksheet/>' }]));
      const findings = runMockOnlyRule(dir);
      assert.deepEqual(findings, []);
      unlinkSync(xlsxPath);
      assert.equal(existsSync(xlsxPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('python helper scripts resolve .mts modules, default repo root, and use os.pathsep', () => {
    const python = findPython();
    assert.ok(python, 'python executable is required for Python script regression check');
    const dir = makeTempDir('autoskill-py-scripts-');
    try {
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'mod.mts'), 'export const x = 1;\n', 'utf8');
      writeFileSync(join(dir, 'sub', 'index.mts'), 'export const y = 2;\n', 'utf8');
      const script = [
        'import importlib.util, json, os, pathlib, sys',
        `root = pathlib.Path(${JSON.stringify(ROOT)})`,
        `fixture = pathlib.Path(${JSON.stringify(dir)})`,
        'def load(name, rel):',
        '    spec = importlib.util.spec_from_file_location(name, root / rel)',
        '    mod = importlib.util.module_from_spec(spec)',
        '    sys.modules[name] = mod',
        '    spec.loader.exec_module(mod)',
        '    return mod',
        'pcc = load("pcc", "scripts/prove_consistency_cross_check.py")',
        'tsb = load("tsb", "scripts/test_skills_blind.py")',
        'entry = fixture / "entry.mts"',
        'm1 = pcc.resolve_relative_mjs(entry, "./mod")',
        'm2 = pcc.resolve_relative_mjs(entry, "./sub")',
        'fake_bin = fixture / "node24_bin"',
        'fake_bin.mkdir()',
        'tsb.NODE24_BIN = fake_bin',
        '_, env = tsb.resolve_node24()',
        'first_entry = env["PATH"].split(os.pathsep)[0]',
        'print(json.dumps({"m1": m1.name if m1 else None, "m2": str(m2.relative_to(fixture)).replace("\\\\", "/") if m2 else None, "default_repo": str(tsb.DEFAULT_REPO.resolve()), "root": str(root.resolve()), "first_entry": first_entry, "expected_bin": str(fake_bin)}))',
      ].join('\n');
      const out = execFileSync(python, ['-c', script], { encoding: 'utf8', windowsHide: true });
      const parsed = JSON.parse(out.trim()) as {
        m1: string | null;
        m2: string | null;
        default_repo: string;
        root: string;
        first_entry: string;
        expected_bin: string;
      };
      assert.equal(parsed.m1, 'mod.mts');
      assert.equal(parsed.m2, 'sub/index.mts');
      assert.equal(parsed.default_repo, parsed.root);
      assert.equal(parsed.first_entry, parsed.expected_bin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
