// Leaf helpers for observing and verifying file stamps without pulling in task-state.mts.
import * as executionInputs from './execution-inputs.mts';
import * as fileChanges from './file-changes.mts';

export type FileStamp = readonly (string | number | null)[];
export type StampMapOrObj = Map<string, FileStamp> | Record<string, FileStamp>;

export function projectedStamp(file: unknown): FileStamp {
  return executionInputs.cachedFileStamp(String(file));
}

export function observeStamp(stamps: StampMapOrObj, file: unknown): FileStamp {
  const name = String(file);
  if (stamps instanceof Map) {
    if (!stamps.has(name)) stamps.set(name, projectedStamp(file));
    return stamps.get(name) as FileStamp;
  }
  if (!Object.hasOwn(stamps, name)) stamps[name] = projectedStamp(file);
  return stamps[name] as FileStamp;
}

function stampEqual(left: unknown, right: unknown): boolean {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((val, idx) => val === right[idx]);
}

export function stampsUnchanged(stamps: readonly FileStamp[], { fresh = false }: { fresh?: boolean } = {}): boolean {
  const reader = fresh ? fileChanges.fileStamp : projectedStamp;
  return stamps.every((stamp) => stampEqual(reader(String(stamp[0])), stamp));
}
