import { parseArgs } from 'node:util';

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
} = {}) {
  const normalizedOptions = {};
  const requiredNames = new Set(required);
  for (const [name, spec] of Object.entries(options)) {
    if (spec && spec.required) {
      requiredNames.add(name);
      const { required: _req, ...rest } = spec;
      normalizedOptions[name] = rest;
    } else {
      normalizedOptions[name] = spec;
    }
  }

  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: normalizedOptions,
      allowPositionals,
      strict,
    });
  } catch (err) {
    throw new Error(`Invalid arguments: ${err.message}`);
  }

  const missing = [];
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
