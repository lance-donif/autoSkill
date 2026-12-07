// Run the existing Windows release acceptance through the shared platform verifier.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from './published-release-smoke.mjs';

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
