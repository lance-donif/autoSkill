// Keep new report artifacts with their project while retaining original historical locations.
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as dataRefs from './data-refs.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { canonicalPath, isFile, isInside } from './files.mjs';
import { localPath, projectsDir, workspace } from './paths.mjs';
import * as projects from './projects.mjs';

export function _legacy(reportId, root = workspace()) {
  if (/^run_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(reportId)) {
    return join(localPath(root), 'runs', reportId.slice(4), 'test-report');
  }
  if (/^(?:workflow|recording|design|project)_[a-f0-9]{64}$/.test(reportId)) {
    return join(localPath(root), 'task-reports', reportId);
  }
  throw new Error('测试报告标识无效');
}

export function _index(reportId, root = workspace()) {
  _legacy(reportId, root);
  return join(localPath(root), 'task-report-locations', `${reportId}.json`);
}

export function folder(reportId, root = workspace()) {
  const legacy = _legacy(reportId, root);
  const index = _index(reportId, root);
  if (isFile(index)) {
    const location = JSON.parse(readFileSync(index, 'utf8'));
    const projectId = location.project_id ?? '';
    if (typeof projectId !== 'string' || !projects.ID.test(projectId)) {
      throw new Error('项目报告位置索引无效');
    }
    const selected = dataRefs.resolve(location.folder, root);
    const expected = join(projectsDir(root), projectId, 'reports', reportId);
    if (canonicalPath(selected) !== canonicalPath(expected) || !isInside(canonicalPath(root), canonicalPath(selected))) {
      throw new Error('项目报告路径不属于当前数据目录');
    }
    return selected;
  }
  if (!isInside(canonicalPath(localPath(root)), canonicalPath(legacy))) {
    throw new Error('测试报告路径不属于当前工作区');
  }
  return legacy;
}

export function bind(reportId, projectId, root = workspace()) {
  const selected = folder(reportId, root);
  const index = _index(reportId, root);
  if (isFile(index) || lstatSync(selected, { throwIfNoEntry: false })) {
    return selected;
  }
  const target = join(projects.path(projectId, root), 'reports', reportId);
  if (!isInside(canonicalPath(root), canonicalPath(target))) {
    throw new Error('项目报告路径不属于当前数据目录');
  }
  executionInputs.writeJson(index, {
    project_id: projectId,
    folder: dataRefs.store(target, root),
  });
  return target;
}

export function removeRun(runId, root = workspace()) {
  const reportId = `run_${runId}`;
  const selected = folder(reportId, root);
  const index = _index(reportId, root);
  if (!isFile(index)) return;
  if (lstatSync(selected, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('项目报告目录不能是外部链接');
  }
  rmSync(selected, { recursive: true, force: true });
  rmSync(index, { force: true });
}

export const remove_run = removeRun;
