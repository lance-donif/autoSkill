// Atomic JSON checkpoint save/load/resume for exploration state under .local/exploration/<projectId>/<sessionId>.json.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, readJson, writeJson } from '../files.mjs';
import { localPath, workspace } from '../paths.mjs';

export const CHECKPOINT_VERSION = 1;

function sanitizeSegment(value, label) {
  const cleaned = String(value || '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || /[\\/\0]/.test(cleaned)) {
    throw new Error(`非法的探索检查点 ${label}: ${String(value)}`);
  }
  return cleaned;
}

export function explorationCheckpointDir(projectId, root = workspace()) {
  const safeProject = sanitizeSegment(projectId, 'projectId');
  return join(localPath(root), 'exploration', safeProject);
}

export function explorationCheckpointPath(projectId, sessionId, root = workspace()) {
  const safeSession = sanitizeSegment(sessionId, 'sessionId');
  return join(explorationCheckpointDir(projectId, root), `${safeSession}.json`);
}

export function saveExplorationCheckpoint({ projectId, sessionId, root = workspace(), state = {} }) {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  const frontierData = typeof state.frontier?.toJSON === 'function'
    ? state.frontier.toJSON()
    : (state.frontier || {});

  const visitedFingerprints = Array.isArray(state.visitedFingerprints)
    ? state.visitedFingerprints
    : (Array.isArray(frontierData.visitedFingerprints) ? frontierData.visitedFingerprints : []);

  const payload = {
    version: CHECKPOINT_VERSION,
    project_id: String(projectId),
    session_id: String(sessionId),
    status: String(state.status || 'in_progress'),
    origin: String(state.origin || frontierData.origin || ''),
    entry_url: String(state.entryUrl || state.entry_url || frontierData.entryUrl || ''),
    frontier: frontierData,
    visited_fingerprints: [...new Set(visitedFingerprints)],
    nodes: isRecord(state.nodes) ? state.nodes : {},
    transitions: Array.isArray(state.transitions) ? state.transitions : [],
    blocked_actions: Array.isArray(state.blockedActions)
      ? state.blockedActions
      : (Array.isArray(state.blocked_actions) ? state.blocked_actions : []),
    stats: isRecord(state.stats) ? state.stats : {},
    updated_at: new Date().toISOString(),
  };

  writeJson(filePath, payload);
  return { path: filePath, checkpoint: payload };
}

export function loadExplorationCheckpoint({ projectId, sessionId, root = workspace() }) {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  const data = readJson(filePath, null);
  if (!data) return null;
  if (!isRecord(data) || data.version !== CHECKPOINT_VERSION) {
    throw new Error(`无法识别的探索检查点格式: ${filePath}`);
  }
  return data;
}

export function clearExplorationCheckpoint({ projectId, sessionId, root = workspace() }) {
  const filePath = explorationCheckpointPath(projectId, sessionId, root);
  rmSync(filePath, { force: true });
  return { removed: true, path: filePath };
}

export function listExplorationCheckpoints(projectId, root = workspace()) {
  const dir = explorationCheckpointDir(projectId, root);
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
