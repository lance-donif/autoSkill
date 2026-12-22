#!/usr/bin/env node
// Auto-scanned CLI command-matrix verification script.
// Scans cli-options.json and cli.mjs directly (zero hand-maintained command list),
// synthesizes minimal + full-option argument combinations for every leaf command,
// and verifies root-flag placement (prefix / suffix / interleaved / all-opts+suffix / help / reject-unknown).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OPTIONS_PATH = resolve(ROOT, 'skills/autoskill/app/autoskill/cli-options.json');
const CLI_PATH = resolve(ROOT, 'skills/autoskill/app/autoskill/cli.mts');

interface OptionMeta {
  choices?: unknown[];
  type?: string;
  nargs?: string | number;
  required?: boolean;
  action?: string;
}

interface GrammarRule {
  name: string;
  subcommand?: boolean;
  options: Array<[string[], OptionMeta?]>;
}

interface CheckResult {
  ok: boolean;
  error: string | null;
}

interface MatrixRow {
  command: string;
  optionCount: number;
  prefix: CheckResult;
  suffix: CheckResult;
  interleaved: CheckResult;
  allOptsSuffix: CheckResult;
  help: CheckResult;
  rejectUnknown: CheckResult;
  ok: boolean;
}

interface SpecialCheckResult extends CheckResult {
  name: string;
}

interface MatrixReport {
  ok: boolean;
  rootFlags: string[];
  totalCommands: number;
  totalChecks: number;
  passedCommands: number;
  failedCommands: number;
  failedSpecial: number;
  rows: MatrixRow[];
  specialChecks: SpecialCheckResult[];
}

function sampleValue(optName: string, meta: OptionMeta = {}, choiceIdx = 0): string {
  if (Array.isArray(meta.choices) && meta.choices.length > 0) {
    return String(meta.choices[choiceIdx % meta.choices.length]);
  }
  if (meta.type === 'int') return '1';
  if (meta.type === 'float') return '1.5';
  const lower = String(optName || '').toLowerCase();
  if (lower.includes('json')) return '{}';
  if (lower.includes('url')) return 'https://example.test';
  if (lower.includes('file')) return 'sample.json';
  return 'sample-val';
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function buildLeafArgs(rule: GrammarRule, { includeOptional = false }: { includeOptional?: boolean } = {}): string[] {
  const tokens = rule.name.split(' ');
  const positionals: string[] = [];
  const flags: string[] = [];
  for (const [names, meta = {}] of rule.options) {
    const primary = names[0] ?? '';
    if (!primary.startsWith('-')) {
      if (!includeOptional && (meta.nargs === '?' || meta.nargs === '*')) continue;
      if (meta.nargs === '...') {
        positionals.push('snapshot');
        continue;
      }
      if (meta.nargs === '*' || meta.nargs === '+') {
        positionals.push(sampleValue(primary, meta));
        continue;
      }
      positionals.push(sampleValue(primary, meta));
      continue;
    }
    if (!meta.required && !includeOptional) continue;
    if (meta.action === 'store_true' || meta.action === 'store_false' || meta.action === 'count') {
      flags.push(primary);
    } else if (meta.nargs === '?') {
      flags.push(primary, sampleValue(primary, meta));
    } else if (meta.nargs === '+' || meta.nargs === '*') {
      flags.push(primary, sampleValue(primary, meta));
    } else {
      flags.push(primary, sampleValue(primary, meta));
    }
  }
  return [...tokens, ...positionals, ...flags];
}

function assertRootParsed(
  parsed: { session?: unknown; runtime_context?: unknown; host_session?: unknown; input_base?: unknown },
  expected: { session: string; runtime_context: string; host_session: string; input_base: string },
): void {
  if (parsed.session !== expected.session) {
    throw new Error(`session mismatch: got ${JSON.stringify(parsed.session)}, want ${expected.session}`);
  }
  if (parsed.runtime_context !== expected.runtime_context) {
    throw new Error(`runtime_context mismatch: got ${JSON.stringify(parsed.runtime_context)}, want ${expected.runtime_context}`);
  }
  if (parsed.host_session !== expected.host_session) {
    throw new Error(`host_session mismatch: got ${JSON.stringify(parsed.host_session)}, want ${expected.host_session}`);
  }
  if (parsed.input_base !== expected.input_base) {
    throw new Error(`input_base mismatch: got ${JSON.stringify(parsed.input_base)}, want ${expected.input_base}`);
  }
}

function runCheck(fn: () => void): CheckResult {
  try {
    fn();
    return { ok: true, error: null };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function runCliMatrix(): MatrixReport {
  const grammar = JSON.parse(readFileSync(OPTIONS_PATH, 'utf8')) as GrammarRule[];
  const rootOptionFlags = (grammar[0]?.options ?? []).flatMap(([names]) => names);
  const leafRules = grammar.filter((rule) => rule.name && !rule.subcommand);
  const expected = {
    session: 'sess-matrix',
    runtime_context: 'ctx-token-123',
    host_session: 'host-sess-99',
    input_base: '/tmp/matrix-base',
  };
  const prefixFlags = [
    '--session', expected.session,
    '--runtime-context', expected.runtime_context,
    '--host-session', expected.host_session,
    '--input-base', expected.input_base,
  ];

  const rows: MatrixRow[] = [];
  for (const rule of leafRules) {
    const minArgs = buildLeafArgs(rule, { includeOptional: false });
    const fullArgs = buildLeafArgs(rule, { includeOptional: true });
    const cmdTokens = rule.name.split(' ');
    const isBrowser = cmdTokens[0] === 'browser';

    const prefix = runCheck(() => {
      const parsed = cliArguments.parseCommand([...prefixFlags, ...minArgs]);
      assertRootParsed(parsed, expected);
    });

    const suffix = runCheck(() => {
      const suffixFlags = isBrowser
        ? [
          '--runtime-context', expected.runtime_context,
          '--host-session', expected.host_session,
          '--input-base', expected.input_base,
        ]
        : prefixFlags;
      const argv = isBrowser
        ? ['--session', expected.session, ...minArgs, ...suffixFlags]
        : [...minArgs, ...suffixFlags];
      const parsed = cliArguments.parseCommand(argv);
      assertRootParsed(parsed, expected);
      const once = cliArguments.hoistRootFlags(argv);
      const twice = cliArguments.hoistRootFlags(once);
      if (JSON.stringify(once) !== JSON.stringify(twice)) {
        throw new Error('hoistRootFlags is not idempotent');
      }
    });

    const interleaved = runCheck(() => {
      const argv: string[] = cmdTokens.length >= 2
        ? [
          `--session=${expected.session}`,
          cmdTokens[0] ?? '',
          '--runtime-context', expected.runtime_context,
          ...minArgs.slice(1),
          `--host-session=${expected.host_session}`,
          '--input-base', expected.input_base,
        ]
        : [
          `--session=${expected.session}`,
          minArgs[0] ?? '',
          `--runtime-context=${expected.runtime_context}`,
          ...minArgs.slice(1),
          '--host-session', expected.host_session,
          `--input-base=${expected.input_base}`,
        ];
      const parsed = cliArguments.parseCommand(argv);
      assertRootParsed(parsed, expected);
    });

    const allOptsSuffix = runCheck(() => {
      const suffixFlags = isBrowser
        ? [
          '--runtime-context', expected.runtime_context,
          '--host-session', expected.host_session,
          '--input-base', expected.input_base,
        ]
        : prefixFlags;
      const argv = isBrowser
        ? ['--session', expected.session, ...fullArgs, ...suffixFlags]
        : [...fullArgs, ...suffixFlags];
      const parsed = cliArguments.parseCommand(argv);
      assertRootParsed(parsed, expected);
    });

    const help = runCheck(() => {
      let threwHelp = false;
      try {
        cliArguments.parseCommand([...cmdTokens, '--help', '--runtime-context', expected.runtime_context]);
      } catch (err) {
        if (err instanceof cliArguments.CliHelp) threwHelp = true;
        else {
          throw err;
        }
      }
      if (!threwHelp) throw new Error('expected CliHelp for --help');
    });

    const rejectUnknown = runCheck(() => {
      if (isBrowser) {
        const parsed = cliArguments.parseCommand(['--session', expected.session, ...minArgs, '--__passthrough_flag__']);
        if (!Array.isArray(parsed.args) || !parsed.args.includes('--__passthrough_flag__')) {
          throw new Error('browser should pass through unknown args to REMAINDER');
        }
        return;
      }
      let rejected = false;
      try {
        cliArguments.parseCommand([...minArgs, '--__unknown_matrix_flag__']);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/命令参数有误/.test(msg)) rejected = true;
        else {
          throw err;
        }
      }
      if (!rejected) throw new Error('expected unknown flag to be rejected');
    });

    rows.push({
      command: rule.name,
      optionCount: rule.options.length,
      prefix,
      suffix,
      interleaved,
      allOptsSuffix,
      help,
      rejectUnknown,
      ok: prefix.ok && suffix.ok && interleaved.ok && allOptsSuffix.ok && help.ok && rejectUnknown.ok,
    });
  }

  const specialChecks = [
    {
      name: 'all-root-flags-auto-discovered',
      ...runCheck(() => {
        for (const flag of rootOptionFlags) {
          if (!cliArguments.ROOT_VALUE_FLAGS.has(flag)) {
            throw new Error(`root flag ${flag} missing from ROOT_VALUE_FLAGS`);
          }
        }
      }),
    },
    {
      name: 'browser-session-after-preserved',
      ...runCheck(() => {
        const parsed = cliArguments.parseCommand([
          '--session', 'outer-sess',
          'browser', 'fill', '@e1', '--session', 'literal-val', '--runtime-context', 'ctx-b',
        ]);
        if (parsed.session !== 'outer-sess') throw new Error(`outer session lost: ${parsed.session}`);
        if (parsed.runtime_context !== 'ctx-b') throw new Error(`runtime_context not hoisted: ${parsed.runtime_context}`);
        if (JSON.stringify(parsed.args) !== JSON.stringify(['fill', '@e1', '--session', 'literal-val'])) {
          throw new Error(`unexpected browser args: ${JSON.stringify(parsed.args)}`);
        }
      }),
    },
    {
      name: 'browser-flags-normalized',
      ...runCheck(() => {
        const parsed = cliArguments.parseCommand([
          'browser', '--no-snapshot', 'batch', '--file', '-', '--runtime-context=ctx-b', '--host-session=hs-b',
        ]);
        if (parsed.runtime_context !== 'ctx-b' || parsed.host_session !== 'hs-b') {
          throw new Error('browser batch root flags missing');
        }
        if (JSON.stringify(parsed.args) !== JSON.stringify(['batch', '--no-snapshot', '--file', '-'])) {
          throw new Error(`unexpected normalized args: ${JSON.stringify(parsed.args)}`);
        }
      }),
    },
    {
      name: 'double-dash-stops-hoisting',
      ...runCheck(() => {
        const hoisted = cliArguments.hoistRootFlags([
          'plan', 'write', 'proj', '--file', 'p.json', '--', '--runtime-context', 'not-root',
        ]);
        const dashIdx = hoisted.indexOf('--');
        if (dashIdx === -1 || hoisted[dashIdx + 1] !== '--runtime-context' || hoisted[dashIdx + 2] !== 'not-root') {
          throw new Error(`double-dash boundary broken: ${JSON.stringify(hoisted)}`);
        }
      }),
    },
    {
      name: 'cli-mjs-uses-shared-hoist',
      ...runCheck(() => {
        const cliSrc = readFileSync(CLI_PATH, 'utf8');
        if (!cliSrc.includes('cliArguments.hoistRootFlags(') || !cliSrc.includes('cliArguments.parseCommand(')) {
          throw new Error('cli.mjs must delegate hoisting and parsing to cli-arguments.mjs');
        }
        if (cliSrc.includes("tok === '--session'")) {
          throw new Error('cli.mjs still contains legacy --session-only hoist loop');
        }
      }),
    },
  ];

  const failedRows = rows.filter((r) => !r.ok);
  const failedSpecial = specialChecks.filter((c) => !c.ok);
  return {
    ok: failedRows.length === 0 && failedSpecial.length === 0,
    rootFlags: rootOptionFlags,
    totalCommands: rows.length,
    totalChecks: rows.length * 6 + specialChecks.length,
    passedCommands: rows.length - failedRows.length,
    failedCommands: failedRows.length,
    failedSpecial: failedSpecial.length,
    rows,
    specialChecks,
  };
}

function formatTable(report: MatrixReport): string {
  const icon = (r: CheckResult): string => (r.ok ? 'PASS' : 'FAIL');
  const lines = [
    `CLI Command Matrix Verification (auto-scanned ${report.totalCommands} leaf commands, root flags: ${report.rootFlags.join(', ')})`,
    '',
    '| Command | Opts | prefix | suffix | interleaved | all-opts+suffix | help | reject-unknown |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];
  for (const row of report.rows) {
    lines.push(
      `| \`${row.command}\` | ${row.optionCount} | ${icon(row.prefix)} | ${icon(row.suffix)} | ${icon(row.interleaved)} | ${icon(row.allOptsSuffix)} | ${icon(row.help)} | ${icon(row.rejectUnknown)} |`,
    );
  }
  lines.push('');
  lines.push('| Special Check | Result | Detail |');
  lines.push('| :--- | :---: | :--- |');
  for (const check of report.specialChecks) {
    lines.push(`| \`${check.name}\` | ${icon(check)} | ${check.error || 'ok'} |`);
  }
  lines.push('');
  lines.push(
    `Summary: ${report.passedCommands}/${report.totalCommands} commands passed, ${report.totalChecks} total checks, status=${report.ok ? 'PASS' : 'FAIL'}`,
  );
  if (!report.ok) {
    lines.push('');
    lines.push('Failures:');
    const checkKeys: Array<'prefix' | 'suffix' | 'interleaved' | 'allOptsSuffix' | 'help' | 'rejectUnknown'> = [
      'prefix', 'suffix', 'interleaved', 'allOptsSuffix', 'help', 'rejectUnknown',
    ];
    for (const row of report.rows.filter((r) => !r.ok)) {
      for (const key of checkKeys) {
        if (!row[key].ok) lines.push(`- ${row.command} [${key}]: ${row[key].error}`);
      }
    }
    for (const check of report.specialChecks.filter((c) => !c.ok)) {
      lines.push(`- special [${check.name}]: ${check.error}`);
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const asJson = process.argv.includes('--json');
  const report = runCliMatrix();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTable(report)}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}
