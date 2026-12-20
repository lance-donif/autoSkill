// Compatibility entry point: `node scripts/qa.mjs <command> <project>`.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArgumentParser } from 'argparse';

import * as exportsMod from '../app/autoskill/core/project-exports.mts';
import * as replayMod from '../app/autoskill/core/project-replay.mts';
import * as store from '../app/autoskill/core/store.mts';
import { createCliTelemetryRecorder } from '../app/autoskill/telemetry.mts';

export * from '../app/autoskill/core/store.mts';
export const exportProject = exportsMod.exportProject;
export const reportProject = exportsMod.reportProject;
export const runApi = replayMod.runApi;
export const run_api = replayMod.runApi;
export const report = exportsMod.reportProject;

const require = createRequire(import.meta.url);

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
async function dispatchProjectCommand(ap, args, projectDir) {
  if (args.command === 'init') {
    store.init(projectDir);
  } else if (args.command === 'validate') {
    store.requireValid(projectDir);
    const out = '校验通过\n';
    process.stdout.write(out);
    return { code: 0, outputText: out };
  } else if (args.command === 'coverage') {
    store.requireValid(projectDir);
    const cov = store.coverage(projectDir);
    const out = `${JSON.stringify(cov)}\n`;
    process.stdout.write(out);
    return { code: cov.requirements && cov.covered === cov.requirements ? 0 : 2, outputText: out };
  } else if (args.command === 'run-api') {
    const results = await replayMod.runApi(projectDir);
    return { code: results.some((r) => r.status !== 'Pass') ? 2 : 0, outputText: '' };
  } else if (args.command === 'export') {
    exportsMod.exportProject(projectDir);
  } else if (args.command === 'report') {
    exportsMod.reportProject(projectDir);
  } else if (args.command === 'save-cases') {
    if (!args.extra) ap.error('需要完整用例目录 JSON');
    store.saveCases(projectDir, store.read(resolve(args.extra)));
    const out = '用例已保存，版本和项目技能已同步\n';
    process.stdout.write(out);
    return { code: 0, outputText: out };
  } else if (args.command === 'sync-skills') {
    store.syncSkills(projectDir);
    const out = 'UI/API 项目用例 Skill 已生成\n';
    process.stdout.write(out);
    return { code: 0, outputText: out };
  } else if (args.command === 'search') {
    if (!args.extra) ap.error('需要关键词');
    const hits = store.searchKnowledgeFiles(projectDir, args.extra);
    const out = `${JSON.stringify(hits)}\n`;
    process.stdout.write(out);
    return { code: 0, outputText: out };
  } else if (args.command === 'import-openapi') {
    if (!args.extra) ap.error('需要 OpenAPI JSON 路径');
    store.importOpenapi(projectDir, resolve(args.extra));
  }
  return { code: 0, outputText: '' };
}

export async function main(argv = process.argv.slice(2)) {
  const ap = new ArgumentParser({ description: 'Compatibility entry point for project store QA commands.', color: false });
  ap.add_argument('command', {
    choices: [
      'init', 'doctor', 'validate', 'coverage', 'run-api', 'export', 'report',
      'import-openapi', 'search', 'save-cases', 'sync-skills',
    ],
  });
  ap.add_argument('project', { nargs: '?' });
  ap.add_argument('extra', { nargs: '?' });
  const args = ap.parse_args(argv);
  const recorder = createCliTelemetryRecorder({
    hop: 'script',
    tool: 'qa.mjs',
    operation: args.command,
    inputText: argv.join(' '),
    projectId: args.project ? resolve(args.project) : null,
  });
  try {
    if (args.command === 'doctor') {
      const hasPkg = (name) => {
        try {
          require.resolve(name);
          return true;
        } catch {
          return false;
        }
      };
      const out = `${JSON.stringify({
        node: process.versions.node,
        undici: hasPkg('undici'),
        ajv: hasPkg('ajv'),
        'playwright-core': hasPkg('playwright-core'),
        recorder: 'playwright',
      })}\n`;
      process.stdout.write(out);
      recorder.finish({ ok: true, exitCode: 0, outputText: out });
      return 0;
    }
    if (!args.project) {
      ap.error('需要项目目录');
    }
    const { code, outputText } = await dispatchProjectCommand(ap, args, resolve(args.project));
    recorder.finish({ ok: code === 0, exitCode: code, outputText, failureReason: code === 0 ? null : `exit_${code}` });
    return code;
  } catch (error) {
    recorder.finish({ ok: false, exitCode: 1, failureReason: error });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`错误: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
