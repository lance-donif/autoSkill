// One request per private local connection. A short-lived helper bridges synchronous CLI calls.
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

export const DIALOG_BLOCKED = '请先处理浏览器对话框';

export async function exchange({ endpoint, request, authToken }, signal) {
  const isTcp = typeof endpoint === 'string' && endpoint.startsWith('tcp://');
  const token = authToken || request?.authToken || null;
  const payload = isTcp && token ? { ...request, authToken: token } : request;
  for (;;) {
    signal?.throwIfAborted();
    let connectOpts = { path: endpoint, signal };
    if (isTcp) {
      const parsed = new URL(endpoint);
      connectOpts = { host: parsed.hostname, port: Number(parsed.port), signal };
    }
    const socket = connect(connectOpts);
    try {
      let data = '';
      socket.setEncoding('utf8');
      socket.once('connect', () => socket.write(JSON.stringify(payload) + '\n'));
      for await (const chunk of socket) data += chunk;
      return JSON.parse(data);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
      if (Date.now() > request.deadline || !request.launch) throw new Error('录制器连接失败，请重新启动浏览器');
      await delay(20, undefined, { signal });
    } finally { socket.destroy(); }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await exchange(JSON.parse(readFileSync(0, 'utf8'))))); }
  catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); }
}
