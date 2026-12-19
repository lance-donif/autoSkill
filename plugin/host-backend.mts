// DSH-specific adapters share the portable application's existing HTTP service.
import { HostService } from './host-service.mts';
import { registerTools } from './host-tools.mts';
import { attachContext } from './host-context.mts';
import { registerCommands } from './host-commands.mts';
import { registerRoutes } from './host-routes.mts';
import { attachCompactionTuning } from './host-compaction.mts';

interface HostBackendSpec {
  origin?: string;
  [key: string]: unknown;
}

interface HostBackendOptions {
  service?: HostService;
  includeHost?: boolean;
  compactionTuning?: boolean;
  [key: string]: unknown;
}

interface HostServiceWithAttachments {
  fs?: unknown;
  workingDirectory?: unknown;
  agents?: unknown;
}

interface HostInjectedContext {
  fs?: unknown;
  workingDirectory?: unknown;
  agents?: unknown;
  effect: (fn: () => unknown, label?: string) => void;
  [key: string]: unknown;
}

export interface HostBackendContext {
  inject?: (deps: string[], callback: (host: HostInjectedContext) => void) => void;
  get?: (name: string) => unknown;
  effect?: (factory: () => () => void, label?: string) => void;
  [key: string]: unknown;
}

export function attachHostBackend(
  ctx: HostBackendContext,
  spec: HostBackendSpec | null | undefined,
  options: HostBackendOptions = {},
): HostService {
  const service = options.service ?? new HostService((spec ?? {}) as ConstructorParameters<typeof HostService>[0], options as unknown as ConstructorParameters<typeof HostService>[1]);
  const attachable = service as HostServiceWithAttachments;
  if (typeof ctx.inject !== 'function') return service;
  ctx.inject(['fs', 'workingDirectory'], (host) => {
    const fs = host.fs;
    const workingDirectory = host.workingDirectory;
    attachable.fs = fs;
    attachable.workingDirectory = workingDirectory;
    host.effect(() => () => {
      if (attachable.fs === fs) attachable.fs = undefined;
      if (attachable.workingDirectory === workingDirectory) attachable.workingDirectory = undefined;
    }, 'autoskill: host filesystem');
  });
  ctx.inject(['tools'], (host) => registerTools(host as unknown as Parameters<typeof registerTools>[0], service as unknown as Parameters<typeof registerTools>[1]));
  ctx.inject(['agents'], (host) => {
    attachable.agents = host.agents;
    host.effect(() => () => {
      if (attachable.agents === host.agents) attachable.agents = undefined;
    }, 'autoskill: host agents');
    attachContext(
      host as unknown as Parameters<typeof attachContext>[0],
      service as unknown as Parameters<typeof attachContext>[1],
    );
  });
  ctx.inject(['commands', 'skills', 'workingDirectory'], (host) =>
    registerCommands(host as unknown as Parameters<typeof registerCommands>[0]),
  );
  ctx.inject(['connection'], (host) =>
    registerRoutes(
      host as unknown as Parameters<typeof registerRoutes>[0],
      service as unknown as Parameters<typeof registerRoutes>[1],
      { includeHost: options.includeHost },
    ),
  );
  if (spec?.origin && options.compactionTuning !== false) {
    attachCompactionTuning(
      ctx as unknown as Parameters<typeof attachCompactionTuning>[0],
      spec as Parameters<typeof attachCompactionTuning>[1],
    );
  }
  return service;
}
