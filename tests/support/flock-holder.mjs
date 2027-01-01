// Hold an exclusive flock(2) on a file from a separate process, without Python.
// Uses util-linux `flock -o` so only the flock parent owns the lock; the whole
// process group is killed on release so no orphaned `sleep` keeps running.
import { spawn } from 'node:child_process';

export async function holdFlock(lockPath, { seconds = 30 } = {}) {
  const child = spawn('flock', ['-x', '-o', lockPath, 'sh', '-c', `echo LOCKED; exec sleep ${seconds}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  await new Promise((resolveP, rejectP) => {
    child.once('error', rejectP);
    child.once('exit', (code) => rejectP(new Error(`flock holder exited early (code ${code})`)));
    child.stdout.once('data', () => resolveP());
  });
  child.removeAllListeners('exit');
  child.removeAllListeners('error');
  return {
    release: () => new Promise((resolveP) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolveP();
      child.once('exit', () => resolveP());
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }),
  };
}
