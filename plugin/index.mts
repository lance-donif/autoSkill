// Minimal DeepSeek Harness plugin host shell: exposes only the local Blood dashboard origin.
// Does not bundle or run the legacy TypeScript backend.

export const name = 'dsh-plugin-autoskill';

interface PluginConfig {
  port?: number;
  host?: string;
}

interface HttpReply {
  status?: (code: number) => HttpReply;
  json?: (body: unknown) => void;
  setHeader?: (name: string, value: string) => void;
  end?: (body?: string) => void;
}

interface RouteRegistrar {
  get?: (path: string, handler: (_req: unknown, res: HttpReply) => void) => (() => void) | void;
}

interface PluginContext {
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  server?: RouteRegistrar;
  web?: RouteRegistrar;
  effect?: (fn: () => (() => void) | void, label?: string) => void;
}

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '127.0.0.1';

function normalizeOrigin(config?: PluginConfig): string {
  const host = (config?.host || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const rawPort = Number(config?.port ?? DEFAULT_PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
  return `http://${host}:${port}`;
}

export function apply(ctx: PluginContext, config?: PluginConfig): void {
  const dashboardOrigin = normalizeOrigin(config);
  const registrar = ctx.server?.get ? ctx.server : ctx.web?.get ? ctx.web : null;
  if (!registrar?.get) {
    ctx.logger?.warn?.(`dsh-plugin-autoskill: no HTTP route registrar available; defaulting UI to ${dashboardOrigin}`);
    return;
  }

  const handler = (_req: unknown, res: HttpReply): void => {
    const payload = { dashboard_origin: dashboardOrigin };
    if (typeof res.json === 'function') {
      res.status?.(200);
      res.json(payload);
      return;
    }
    res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
    res.end?.(JSON.stringify(payload));
  };

  const register = () => registrar.get?.('/api/autoskill.host', handler) ?? undefined;
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'autoskill: host origin route');
  } else {
    register();
  }
  ctx.logger?.info?.(`dsh-plugin-autoskill: page shell connected to ${dashboardOrigin}`);
}
