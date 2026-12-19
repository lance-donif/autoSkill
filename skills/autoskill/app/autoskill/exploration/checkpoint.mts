// Atomic JSON checkpoint save/load/resume for exploration state under .local/exploration/<projectId>/<sessionId>.json.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonOrNull, writeJson } from '../files.mts';
import { localPath, workspace } from '../paths.mts';

export const CHECKPOINT_VERSION = 1;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface FrontierLike {
  toJSON?: () => Record<string, unknown>;
  origin?: string;
  entryUrl?: string;
  visitedFingerprints?: string[];
  [key: string]: unknown;
}

export interface CheckpointStateInput {
  frontier?: FrontierLike;
  visitedFingerprints?: unknown[];
  status?: string;
  origin?: string;
  entryUrl?: string;
  entry_url?: string;
  nodes?: Record<string, unknown>;
  transitions?: unknown[];
  blockedActions?: unknown[];
  blocked_actions?: unknown[];
  stats?: Record<string, unknown>;
}

export interface CheckpointPayload {
  version: number;
  project_id: string;
  session_id: string;
  status: string;
  origin: string;
  entry_url: string;
  frontier: Record<string, unknown>;
  visited_fingerprints: unknown[];
  nodes: Record<string, unknown>;
  transitions: unknown[];
  blocked_actions: unknown[];
  stats: Record<string, unknown>;
  updated_at: string;
}

export interface CheckpointParams {
  projectId: string;
  sessionId: string;
  root?: string;
}

export interface SaveCheckpointParams extends CheckpointParams {
  state?: CheckpointStateInput;
}

function sanitizeSegment(value: unknown, label: string): string {
  const cleaned = String(value || '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || /[\\/\0]/.test(cleaned)) {
    throw new Error(`非法的探索检查点 ${label}: ${String(value)}`);
  }
  return cleaned;
}

export function explorationCheckpointDir(projectId: string, root: string = workspace()): string {
  const safeProject = sanitizeSegment(projectId, 'projectId');
  return join(localPath(root), 'exploration', safeProject);
}

export function explorationCheckpointPath(projectId: string, sessionId: string, root: string = workspace()): string {
  const safeSession = sanitizeSegment(sessionId, 'sessionId');
  return join(explorationCheckpointDir(projectId, root), `${safeSession}.json`);
}

export function saveExplorationCheckpoint(
  { projectId, sessionId, root = workspace(), state = {} }: SaveCheckpointParams,
): { path: string; checkpoint: CheckpointPayload } {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  const frontierData: Record<string, unknown> = typeof state.frontier?.toJSON === 'function'
    ? state.frontier.toJSON()
    : (isObjectRecord(state.frontier) ? state.frontier : {});

  const visitedFingerprints: unknown[] = Array.isArray(state.visitedFingerprints)
    ? state.visitedFingerprints
    : (Array.isArray(frontierData.visitedFingerprints) ? frontierData.visitedFingerprints : []);

  const payload: CheckpointPayload = {
    version: CHECKPOINT_VERSION,
    project_id: String(projectId),
    session_id: String(sessionId),
    status: String(state.status || 'in_progress'),
    origin: String(state.origin || frontierData.origin || ''),
    entry_url: String(state.entryUrl || state.entry_url || frontierData.entryUrl || ''),
    frontier: frontierData,
    visited_fingerprints: [...new Set(visitedFingerprints)],
    nodes: isObjectRecord(state.nodes) ? state.nodes : {},
    transitions: Array.isArray(state.transitions) ? state.transitions : [],
    blocked_actions: Array.isArray(state.blockedActions)
      ? state.blockedActions
      : (Array.isArray(state.blocked_actions) ? state.blocked_actions : []),
    stats: isObjectRecord(state.stats) ? state.stats : {},
    updated_at: new Date().toISOString(),
  };

  writeJson(filePath, payload);
  return { path: filePath, checkpoint: payload };
}

export function loadExplorationCheckpoint(
  { projectId, sessionId, root = workspace() }: CheckpointParams,
): Record<string, unknown> | null {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  const data: unknown = readJsonOrNull(filePath);
  if (!data) return null;
  if (!isObjectRecord(data) || data.version !== CHECKPOINT_VERSION) {
    throw new Error(`无法识别的探索检查点格式: ${filePath}`);
  }
  return data;
}

export function clearExplorationCheckpoint(
  { projectId, sessionId, root = workspace() }: CheckpointParams,
): { removed: boolean; path: string } {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  rmSync(filePath, { force: true });
  return { removed: true, path: filePath };
}

export function listExplorationCheckpoints(projectId: string, root: string = workspace()): string[] {
  const dir = explorationCheckpointDir(projectId, root);
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch (error: unknown) {
    if (isObjectRecord(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}
