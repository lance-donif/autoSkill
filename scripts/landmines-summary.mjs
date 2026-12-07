// Summarize the pinned Landmines rules and the other Oxlint diagnostics for CI.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function summarize(reportPath, root = ROOT) {
  const preset = join(root, '.github/landmines/node_modules/@interfere/landmines/configs/recommended.json');
  const rules = JSON.parse(readFileSync(preset, 'utf8')).rules;
  const configured = JSON.parse(readFileSync(join(root, '.oxlintrc.json'), 'utf8')).rules;
  for (const rule of Object.keys(rules)) {
    if (!['warn', 'error'].includes(configured[rule])) {
      throw new Error('Landmines 有上游规则未配置，请核对项目配置。');
    }
  }

  const report = JSON.parse(readFileSync(resolve(reportPath), 'utf8'));
  const files = report.number_of_files;
  if (!(files >= 1)) {
    throw new Error('Landmines 未扫描到源文件。');
  }
  const counts = new Map();
  let totalDiagnostics = 0;
  for (const item of report.diagnostics || []) {
    totalDiagnostics += 1;
    const code = item.code || '';
    counts.set(code, (counts.get(code) || 0) + 1);
  }
  const perRule = {};
  let total = 0;
  for (const rule of Object.keys(rules)) {
    const [plugin, name] = rule.split('/');
    const count = counts.get(`${plugin}(${name})`) || 0;
    perRule[rule] = count;
    total += count;
  }
  const lines = [
    `检查了 ${files} 个文件。Landmines 共 ${Object.keys(rules).length} 条规则，产生 ${total} 条提示。Oxlint 另有 ${totalDiagnostics - total} 条诊断。`,
    '',
    '| Landmines 规则 | 提示数 |',
    '| --- | ---: |',
    ...Object.entries(perRule).map(([rule, count]) => `| \`${rule}\` | ${count} |`),
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!process.argv[2]) {
    process.stderr.write('用法: node scripts/landmines-summary.mjs <landmines.json>\n');
    process.exit(2);
  }
  try {
    summarize(process.argv[2]);
  } catch (error) {
    process.stderr.write((error?.message ?? String(error)) + '\n');
    process.exit(1);
  }
}
