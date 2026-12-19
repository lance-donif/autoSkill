import { parseArgs, type ParseArgsConfig } from 'node:util';

export interface CliOptionSpec {
  type: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  default?: string | boolean | string[] | boolean[];
  required?: boolean;
}

export interface ParseCliArgsConfig {
  options?: Record<string, CliOptionSpec>;
  required?: string[];
  allowPositionals?: boolean;
  strict?: boolean;
  args?: string[];
}

export interface ParsedCliArgs {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
}

/**
 * Thin wrapper around `node:util` `parseArgs` with required-flag validation and clean errors.
 *
 * `config.options` follows `parseArgs` option definitions (and may also specify `required: true`).
 * `config.required` is an optional array of required option names.
 * `config.allowPositionals` defaults to `false`.
 * `config.strict` defaults to `true`.
 * `config.args` defaults to `process.argv.slice(2)`.
 */
export function parseCliArgs({
  options = {},
  required = [],
  allowPositionals = false,
  strict = true,
  args = process.argv.slice(2),
}: ParseCliArgsConfig = {}): ParsedCliArgs {
  const normalizedOptions: NonNullable<ParseArgsConfig['options']> = {};
  const requiredNames = new Set<string>(required);
  for (const [name, spec] of Object.entries(options)) {
    if (spec.required) {
      requiredNames.add(name);
    }
    const { required: _req, ...rest } = spec;
    normalizedOptions[name] = rest;
  }

  let parsed: ParsedCliArgs;
  try {
    parsed = parseArgs({
      args,
      options: normalizedOptions,
      allowPositionals,
      strict,
    }) as ParsedCliArgs;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid arguments: ${message}`);
  }

  const missing: string[] = [];
  for (const name of requiredNames) {
    const val = parsed.values[name];
    if (val === undefined || val === null || val === '') {
      missing.push(`--${name}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing required flag${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }

  return parsed;
}
