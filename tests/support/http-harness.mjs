// Shared local HTTP server lifecycle and JSON request/response helpers for tests.
import { createServer } from 'node:http';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export async function startHttpServer(handler, { host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer(handler);
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : 0;
  const url = `http://${host}:${actualPort}`;
  return {
    server,
    host,
    port: actualPort,
    url,
    close: () => closeHttpServer(server),
  };
}

export async function closeHttpServer(server) {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

export function sendJson(res, status, body, headers = {}) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.byteLength),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

export function readJsonBody(req, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (Number.isFinite(maxBytes) && maxBytes > 0 && size > maxBytes) {
        req.destroy();
        fail(new Error('请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) {
        resolveBody({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', fail);
  });
}
