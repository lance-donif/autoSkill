// The command grammar is runtime-neutral and preserves the published command line.
import { createRequire } from 'node:module';
import { readJsonStrict } from './files.mts';

interface ArgparseParserLike {
  format_help(): string;
  add_argument(...args: unknown[]): void;
  add_subparsers(options: { dest: string; required: boolean }): ArgparseSubparsersLike;
  parse_args(argv: string[]): Record<string, unknown>;
}

interface ArgparseSubparsersLike {
  add_parser(name: string, options: { help?: string; description?: string }): ArgparseParserLike;
}

interface ArgparseCtor {
  new (options?: { prog?: string; description?: string; color?: boolean }): ArgparseParserLike;
}

interface GrammarOptionSpec {
  action?: string;
  type?: string;
  nargs?: string | number;
  [key: string]: unknown;
}

interface GrammarRule {
  name: string;
  help?: string;
  description?: string;
  subcommand?: string;
  options: Array<[string[], GrammarOptionSpec]>;
}

const require = createRequire(import.meta.url);
const argparse = require('argparse') as {
  ArgumentParser: ArgparseCtor;
  REMAINDER: unknown;
};
const { ArgumentParser, REMAINDER } = argparse;

const grammar = readJsonStrict(new URL('./cli-options.json', import.meta.url)) as GrammarRule[];

export class CliHelp extends Error {}

class Parser extends ArgumentParser {
  error(message: string): never {
    throw new Error(`命令参数有误：${message}`);
  }

  print_help(): never {
    throw new CliHelp(this.format_help());
  }
}

function integer(value: string): number {
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('必须是整数');
  return Number(value);
}

function floating(value: string): number {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) {
    throw new Error('必须是有限数字');
  }
  return Number(value);
}

const TYPES: Record<string, (value: string) => unknown> = { int: integer, float: floating, str: String };

const rootOptions = grammar[0]?.options ?? [];

export const ROOT_VALUE_FLAGS = new Set<string>(
  rootOptions
    .filter(([, opts]) => !opts?.action)
    .flatMap(([names]) => names),
);

const ROOT_BOOL_FLAGS = new Set<string>(
  rootOptions
    .filter(([, opts]) => opts?.action === 'store_true' || opts?.action === 'store_false')
    .flatMap(([names]) => names),
);

function detectTopCommand(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--') return null;
    if (ROOT_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if ([...ROOT_VALUE_FLAGS].some((flag) => arg.startsWith(`${flag}=`))) continue;
    if (ROOT_BOOL_FLAGS.has(arg)) continue;
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return null;
}

export function hoistRootFlags(argv: string[]): string[] {
  const tokens = [...argv];
  const topCommand = detectTopCommand(tokens);
  const skipAfterBrowser = topCommand === 'browser' ? new Set(['--session']) : new Set<string>();
  const hoisted: string[] = [];
  const rest: string[] = [];
  let seenBrowser = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i] ?? '';
    if (arg === '--') {
      rest.push(...tokens.slice(i));
      break;
    }
    if (topCommand === 'browser' && !seenBrowser && arg === 'browser') {
      seenBrowser = true;
      rest.push(arg);
      continue;
    }
    const skipThis = seenBrowser && skipAfterBrowser.size > 0;
    const isValFlag = ROOT_VALUE_FLAGS.has(arg) && !(skipThis && skipAfterBrowser.has(arg));
    const hasEqValFlag = [...ROOT_VALUE_FLAGS].some(
      (flag) => arg.startsWith(`${flag}=`) && !(skipThis && skipAfterBrowser.has(flag)),
    );
    const isBoolFlag = ROOT_BOOL_FLAGS.has(arg) && !(skipThis && skipAfterBrowser.has(arg));
    if (isValFlag && i + 1 < tokens.length) {
      hoisted.push(arg, tokens[++i] ?? '');
    } else if (hasEqValFlag || isBoolFlag) {
      hoisted.push(arg);
    } else {
      rest.push(arg);
    }
  }
  return [...hoisted, ...rest];
}

export function parser(): Parser {
  const root = new Parser({ prog: 'autoskill', description: grammar[0]?.description, color: false });
  const branches = new Map<string, ArgparseSubparsersLike>();
  for (const rule of grammar) {
    const split = rule.name.lastIndexOf(' ');
    const parent = rule.name ? branches.get(rule.name.slice(0, Math.max(0, split))) : undefined;
    const selected: ArgparseParserLike = parent
      ? parent.add_parser(rule.name.slice(split + 1), {
        help: rule.help, description: rule.description,
      })
      : root;
    for (const [names, { type, nargs, ...fields }] of rule.options) {
      const options: Record<string, unknown> = { ...fields };
      if (type && type in TYPES) options.type = TYPES[type];
      if (nargs) options.nargs = nargs === '...' ? REMAINDER : nargs;
      selected.add_argument(...names, options);
    }
    if (rule.subcommand) branches.set(rule.name, selected.add_subparsers({ dest: rule.subcommand, required: true }));
  }
  return root;
}

export function undoMsys(args: Record<string, unknown>, root = process.env.AUTOSKILL_MSYS_ROOT): Record<string, unknown> {
  const cleaned = String(root || '').replace(/\/+$/, '');
  if (!cleaned) return args;
  const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escaped}(?=/)`, 'gi');
  const fix = (value: unknown): unknown => (typeof value === 'string' && value.toLowerCase().includes(cleaned.toLowerCase()) ? value.replace(pattern, '') : value);
  args.session = fix(args.session);
  if (args.command === 'check') {
    args.target = fix(args.target);
    args.expected = fix(args.expected);
  }
  if (args.command === 'browser' && Array.isArray(args.args)) args.args = args.args.map(fix);
  if (args.command === 'record' && args.url) args.url = fix(args.url);
  return args;
}

function normalizeBrowserFlags(args: Record<string, unknown>): Record<string, unknown> {
  if (args.command !== 'browser') return args;
  const flags: string[] = [];
  if (args.no_snapshot) flags.push('--no-snapshot');
  if (args.delta) flags.push('--delta');
  Reflect.deleteProperty(args, 'no_snapshot');
  Reflect.deleteProperty(args, 'delta');
  if (!flags.length || !Array.isArray(args.args)) return args;
  args.args = args.args[0] === 'batch'
    ? ['batch', ...flags, ...args.args.slice(1)]
    : [...flags, ...args.args];
  return args;
}

export function parseCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  return normalizeBrowserFlags(undoMsys(parser().parse_args(hoistRootFlags(argv)), env.AUTOSKILL_MSYS_ROOT));
}
