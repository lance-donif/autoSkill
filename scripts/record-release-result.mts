// Persist CI evidence and publication result; no credentials enter repository files.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './lib/fs-utils.mts';

interface ReleasePackageItem {
  target: string;
  file: string;
  bytes: number;
  sha256: string;
  download_url?: string;
  asset_id?: number | string;
}

interface OfflinePackageJson {
  verification?: { mode?: string };
  built_from_commit?: string;
  file?: string;
  bytes: number;
  sha256: string;
  release_url?: string;
  download_url?: string;
  asset_id?: number | string;
  packages?: ReleasePackageItem[];
  [key: string]: unknown;
}

function parseArgs(argv: string[]): { result: string; proof: string } {
  let result: string | null = null;
  let proof: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--result') result = resolve(argv[++i] ?? '');
    else if (arg === '--proof') proof = resolve(argv[++i] ?? '');
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!result || !proof) throw new Error('必须指定 --result 和 --proof');
  return { result, proof };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function main(argv: string[] = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  const tag = process.env.RELEASE_TAG ?? '';
  const source = join(args.result, 'offline-package.json');
  const published = process.env.RELEASE_JOB_STATUS === 'success' && existsSync(source);
  const report: Record<string, unknown> = {
    tag,
    source_commit: process.env.RELEASE_COMMIT,
    status: published ? 'published' : 'failed',
    run_id: process.env.RELEASE_RUN_ID,
    recorded_at: new Date().toISOString(),
    run_url: `https://github.com/${process.env.RELEASE_REPOSITORY}/actions/runs/${process.env.RELEASE_RUN_ID}`,
  };
  const evidence = join('reports/evidence/releases', tag);
  mkdirSync(evidence, { recursive: true });
  if (existsSync(args.proof)) {
    cpSync(args.proof, evidence, { recursive: true });
  }
  if (published) {
    const data = readJson<OfflinePackageJson>(source);
    let checkText = data.verification?.mode === 'archive-only'
      ? 'ZIP 结构、CRC、全文件清单、大小与 SHA-256 校验通过；CI 打包阶段未重复运行功能测试，本地功能实测另见专项报告'
      : 'Windows CI verify、doctor --launch 和回归通过';
    if (data.verification?.mode === 'native-offline-smoke') {
      checkText = 'ZIP CRC、全文件 SHA-256、Playwright 回放、报告恢复、ONNX、压测及执行中心启动均通过原生 CI 验证';
    }
    cpSync(source, 'reports/offline-package.json');
    for (const k of ['bytes', 'sha256', 'release_url', 'download_url', 'asset_id']) {
      if (Object.hasOwn(data, k)) report[k] = data[k];
    }
    report.verification = data.verification;
    if (data.packages) {
      report.packages = data.packages.map((p) => ({
        target: p.target,
        file: p.file,
        bytes: p.bytes,
        sha256: p.sha256,
        download_url: p.download_url,
        asset_id: p.asset_id,
      }));
      report.package_count = data.packages.length;
    }
    const reportPath = 'reports/交付验证报告.md';
    let text = readFileSync(reportPath, 'utf8');
    text = text.replace(
      '分支：`rebuild/replay-studio`（基于 `main` 的 `bf43edc`）',
      '源码现位于 `main`；以下开发阶段记录保留其原有验证边界',
    );
    let lines = text.split('\n');
    lines = lines.map((line) => {
      if (line.startsWith('| 源码 |')) {
        return `| 源码 | \`main\` / \`${tag}\`（构建提交 \`${data.built_from_commit}\`） | Skill 本体在 \`skills/autoskill/\`，DSH 插件在 \`plugin/\` |`;
      }
      if (line.startsWith('| Windows x64 完整离线包 |')) {
        return `| Windows x64 完整离线包 | \`${data.file}\`（Release ${tag}） | ${data.bytes.toLocaleString('en-US')} 字节。SHA-256 \`${data.sha256}\`。${checkText} |`;
      }
      return line;
    });
    if (data.packages) {
      lines = lines.filter((line) => !line.startsWith('| Linux x64 离线包 |') && !line.startsWith('| Linux ARM64 / UOS 离线包 |'));
      const anchor = lines.findIndex((line) => line.startsWith('| Windows x64 完整离线包 |'));
      if (anchor < 0) {
        throw new Error('报告缺少 "| Windows x64 完整离线包 |" 行，拒绝写入 Linux 离线包记录');
      }
      const pos = anchor + 1;
      for (const pkg of data.packages.slice(1).reverse()) {
        const label = pkg.target === 'linux-arm64' ? 'Linux ARM64 / UOS 离线包' : 'Linux x64 离线包';
        const platformNote = pkg.target === 'linux-arm64' ? '。统信 UOS 真机待验收' : '';
        lines.splice(pos, 0, `| ${label} | \`${pkg.file}\`（Release ${tag}） | ${pkg.bytes.toLocaleString('en-US')} 字节。SHA-256 \`${pkg.sha256}\`。${checkText}${platformNote} |`);
      }
    }
    text = lines.join('\n').replace(/\n*$/, '\n');
    const note = `\n最新发布 ${tag}：构建自 \`${data.built_from_commit}\`，大小 ${data.bytes.toLocaleString('en-US')} 字节，SHA-256 \`${data.sha256}\`。${checkText}。统信 UOS 真机待验收。\n`;
    text = text.replace('## 6. 未验证', `${note}\n## 6. 未验证`);
    writeFileSync(reportPath, text, 'utf8');
  }
  writeJson('reports/release-status.json', report);
  process.stdout.write(JSON.stringify(report) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
