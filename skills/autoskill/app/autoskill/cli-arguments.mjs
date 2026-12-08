// The command grammar is runtime-neutral and preserves the published command line.
import { readFileSync } from 'node:fs';
import { ArgumentParser, REMAINDER } from 'argparse';

const grammar = JSON.parse(readFileSync(new URL('./cli-options.json', import.meta.url), 'utf8'));

export class CliHelp extends Error {}

class Parser extends ArgumentParser {
  error(message) {
    throw new Error(`命令参数有误：${message}`);
  }

  print_help() {
    throw new CliHelp(this.format_help());
  }
}

function integer(value) {
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('必须是整数');
  return Number(value);
}

function floating(value) {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) {
    throw new Error('必须是有限数字');
  }
  return Number(value);
}

const TYPES = { int: integer, float: floating, str: String };

export const ROOT_VALUE_FLAGS = new Set(
  grammar[0].options
    .filter(([, opts]) => !opts?.action)
    .flatMap(([names]) => names),
);

const ROOT_BOOL_FLAGS = new Set(
  grammar[0].options
    .filter(([, opts]) => opts?.action === 'store_true' || opts?.action === 'store_false')
    .flatMap(([names]) => names),
);

function detectTopCommand(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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

export function hoistRootFlags(argv) {
  const tokens = [...argv];
  const topCommand = detectTopCommand(tokens);
  const skipAfterBrowser = topCommand === 'browser' ? new Set(['--session']) : new Set();
  const hoisted = [];
  const rest = [];
  let seenBrowser = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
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
      hoisted.push(arg, tokens[++i]);
    } else if (hasEqValFlag || isBoolFlag) {
      hoisted.push(arg);
    } else {
      rest.push(arg);
    }
  }
  return [...hoisted, ...rest];
}

export function parser() {
  const root = new Parser({ prog: 'autoskill', description: grammar[0].description });
  const branches = new Map();
  for (const rule of grammar) {
    const split = rule.name.lastIndexOf(' ');
    const selected = rule.name ? branches.get(rule.name.slice(0, Math.max(0, split))).add_parser(rule.name.slice(split + 1), {
      help: rule.help, description: rule.description,
    }) : root;
    for (const [names, { type, nargs, ...fields }] of rule.options) {
      const options = { ...fields };
      if (type) options.type = TYPES[type];
      if (nargs) options.nargs = nargs === '...' ? REMAINDER : nargs;
      selected.add_argument(...names, options);
    }
    if (rule.subcommand) branches.set(rule.name, selected.add_subparsers({ dest: rule.subcommand, required: true }));
  }
  return root;
}

export function undoMsys(args, root = process.env.AUTOSKILL_MSYS_ROOT) {
  const cleaned = String(root || '').replace(/\/+$/, '');
  if (!cleaned) return args;
  const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escaped}(?=/)`, 'gi');
  const fix = (value) => (typeof value === 'string' && value.toLowerCase().includes(cleaned.toLowerCase()) ? value.replace(pattern, '') : value);
  args.session = fix(args.session);
  if (args.command === 'check') {
    args.target = fix(args.target);
    args.expected = fix(args.expected);
  }
  if (args.command === 'browser' && Array.isArray(args.args)) args.args = args.args.map(fix);
  if (args.command === 'record' && args.url) args.url = fix(args.url);
  return args;
}

function normalizeBrowserFlags(args) {
  if (args.command !== 'browser') return args;
  const flags = [];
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

export function parseCommand(argv, env = process.env) {
  return normalizeBrowserFlags(undoMsys(parser().parse_args(hoistRootFlags(argv)), env.AUTOSKILL_MSYS_ROOT));
}
