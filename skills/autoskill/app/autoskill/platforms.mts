// CLI entrypoint for native platform configuration; re-exports all helpers from platforms-core.mts.
import { pathToFileURL } from 'node:url';
import { configure } from './platforms-core.mts';
export * from './platforms-core.mts';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let chromiumPath: string | null = null;
  let launch = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--chromium' && i + 1 < argv.length) {
      chromiumPath = argv[++i] ?? null;
    } else if (arg.startsWith('--chromium=')) {
      chromiumPath = arg.slice('--chromium='.length);
    } else if (arg === '--launch') {
      launch = true;
    }
  }
  const result = configure(chromiumPath);
  if (launch && result.ok) {
    const diagnosticsCore = await import('./diagnostics-core.mts');
    const doctorResult = await diagnosticsCore.doctor(true) as { ok?: boolean } | null | undefined;
    result.doctor = doctorResult;
    result.ok = Boolean(doctorResult?.ok);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.ok ? 0 : 2);
}

