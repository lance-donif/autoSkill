// Shared local HTTP server lifecycle and JSON request/response helpers for tests.
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface StartHttpServerOptions {
  host?: string;
  port?: number;
}

export interface StartedHttpServer {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startHttpServer(
  handler: RequestListener,
  { host = '127.0.0.1', port = 0 }: StartHttpServerOptions = {},
): Promise<StartedHttpServer> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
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

export async function closeHttpServer(server: Server | null | undefined): Promise<void> {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | number | readonly string[]> = {},
): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.byteLength),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

export interface ReadJsonBodyOptions {
  maxBytes?: number;
}

export function readJsonBody(
  req: IncomingMessage,
  { maxBytes = DEFAULT_MAX_BODY_BYTES }: ReadJsonBodyOptions = {},
): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      size += buf.length;
      if (Number.isFinite(maxBytes) && maxBytes > 0 && size > maxBytes) {
        req.destroy();
        fail(new Error('请求体超过大小限制'));
        return;
      }
      chunks.push(buf);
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
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', fail);
  });
}
