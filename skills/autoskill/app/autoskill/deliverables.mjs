// Deliver workbooks and receipt-protected files into per-project/requirement folders.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { now } from './database.mjs';
import { atomicWrite, isFile, } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { workspace } from './paths.mjs';
import { getProject } from './projects.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
export const UNSAFE = /[\\/:*?"<>|\x00-\x1f]/g;

function cleanName(value, fallback = 'deliverable') {
  const cleaned = String(value || '').replace(UNSAFE, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || fallback;
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function isFileBusyError(error) {
  return Boolean(error && ['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY'].includes(error.code));
}

function resolveLayout(deps = {}) {
  if (deps.deliveryLayout) return deps.deliveryLayout;
  return import('./delivery-layout.mjs').catch(() => null);
}

export function copy(source, destination, { force = true } = {}) {
  const src = resolvePath(String(source));
  const dst = resolvePath(String(destination));
  if (!isFile(src)) throw new Error(`交付源文件不存在：${src}`);
  const srcBytes = readFileSync(src);
  const srcHash = createHash('sha256').update(srcBytes).digest('hex');

  if (!force && isFile(dst)) {
    const dstHash = fileSha256(dst);
    return {
      status: 'conflict',
      reason: 'target_exists',
      source: src,
      destination: dst,
      source_sha256: srcHash,
      destination_sha256: dstHash,
      written: false,
    };
  }

  try {
    mkdirSync(dirname(dst), { recursive: true });
    atomicWrite(dst, srcBytes);
    return {
      status: 'delivered',
      source: src,
      destination: dst,
      size: srcBytes.length,
      sha256: srcHash,
      written: true,
    };
  } catch (error) {
    if (isFileBusyError(error)) {
      return {
        status: 'conflict',
        reason: 'file_in_use',
        source: src,
        destination: dst,
        message: `交付文件可能正被 Excel 或其他程序占用，请关闭后重试：${dst}`,
        written: false,
      };
    }
    throw error;
  }
}

export async function planReceipt(
  projectId,
  {
    sourcePath,
    requirement = '',
    title = '',
    force = false,
    root = workspace(),
    deliveryDir = null,
    deps = {},
  } = {},
) {
  const project = getProject(projectId, { root });
  const projectName = project.name || projectId;
  const layout = await resolveLayout(deps);
  if (layout && typeof layout.prepareRequirementFolder === 'function') {
    const dRoot = (layout && typeof layout.deliveryRoot === 'function'
      ? layout.deliveryRoot(deliveryDir || null, root)
      : null) || resolvePath(String(deliveryDir || root));
    const lockFn = layout.deliveryLock || layout.delivery_lock || ((_p, fn, r = root) => withNamedLock('delivery', projectId, fn, r));
    return lockFn(dRoot, () => {
      const folder = layout.prepareRequirementFolder(projectId, {
        projectName,
        requirement,
        title,
        root,
        deliveryDir,
      });
      if (folder?.error) {
        return {
          status: 'conflict',
          reason: folder.error.code || 'folder_error',
          project_id: projectId,
          error: folder.error,
          message: folder.error.reason || folder.error.message || '准备交付目录失败',
          written: false,
        };
      }
      const workbookName = layout.WORKBOOK_NAME || '测试用例.xlsx';
      const target = join(folder.folder || folder.path, workbookName);
      if (isFile(target) && !force && typeof layout.compareWorkbooks === 'function') {
        const diff = layout.compareWorkbooks(target, sourcePath);
        if (diff?.modified || diff?.manual_edits) {
          return {
            status: 'conflict',
            reason: 'manual_edits_detected',
            project_id: projectId,
            destination: target,
            diff,
            written: false,
          };
        }
      }
      return { ...copy(sourcePath, target, { force: true }), project_id: projectId, requirement: folder.requirement || requirement };
    }, root);
  }

  const baseRoot = deliveryDir ? resolvePath(String(deliveryDir)) : join(root, 'autoSkill交付');
  const projFolder = cleanName(projectName, projectId);
  const reqFolder = cleanName(requirement || title || '默认需求', '默认需求');
  const targetDir = join(baseRoot, projFolder, reqFolder);
  const target = join(targetDir, cleanName(basename(sourcePath || '测试用例.xlsx'), '测试用例.xlsx'));
  return withNamedLock('delivery', `${projectId}:plan`, () => ({
    ...copy(sourcePath, target, { force }),
    project_id: projectId,
    requirement: reqFolder,
    recorded_at: now(),
  }), root);
}

export async function reportReceipt(
  projectId,
  runId,
  {
    workbookPath = null,
    briefPath = null,
    bugsPath = null,
    requirement = '',
    force = false,
    root = workspace(),
    deliveryDir = null,
    deps = {},
  } = {},
) {
  const project = getProject(projectId, { root });
  const projectName = project.name || projectId;
  const layout = await resolveLayout(deps);
  if (layout && typeof layout.allocateReportNames === 'function') {
    const dRoot = (layout && typeof layout.deliveryRoot === 'function'
      ? layout.deliveryRoot(deliveryDir || null, root)
      : null) || resolvePath(String(deliveryDir || root));
    const lockFn = layout.deliveryLock || layout.delivery_lock || ((_p, fn, r = root) => withNamedLock('delivery', `${projectId}:report:${runId}`, fn, r));
    return lockFn(dRoot, () => {
      const names = layout.allocateReportNames(projectId, runId, {
        projectName,
        requirement,
        root,
        deliveryDir,
      });
      if (names?.error) {
        return {
          status: 'conflict',
          reason: names.error.code || 'folder_error',
          project_id: projectId,
          run_id: runId,
          error: names.error,
          message: names.error.reason || names.error.message || '准备报告目录失败',
          conflicts: [names.error],
          artifacts: {},
          written: false,
        };
      }
      const artifacts = {};
      const conflicts = [];
      if (workbookPath && names.workbook) {
        if (isFile(names.workbook) && !force && typeof layout.compareWorkbooks === 'function') {
          const diff = layout.compareWorkbooks(names.workbook, workbookPath);
          if (diff?.modified || diff?.manual_edits) {
            const conflict = {
              status: 'conflict',
              reason: 'manual_edits_detected',
              destination: names.workbook,
              diff,
              written: false,
            };
            artifacts.workbook = conflict;
            conflicts.push(conflict);
          } else {
            artifacts.workbook = copy(workbookPath, names.workbook, { force: true });
          }
        } else {
          artifacts.workbook = copy(workbookPath, names.workbook, { force });
        }
      }
      if (briefPath && names.brief) artifacts.brief = copy(briefPath, names.brief, { force });
      if (bugsPath && names.bugs) artifacts.bugs = copy(bugsPath, names.bugs, { force });
      for (const item of Object.values(artifacts)) {
        if (item?.status === 'conflict' && !conflicts.includes(item)) conflicts.push(item);
      }
      const directory = names.workbook ? dirname(names.workbook) : (names.brief ? dirname(names.brief) : dRoot);
      return {
        status: conflicts.length > 0 ? 'conflict' : 'delivered',
        project_id: projectId,
        run_id: runId,
        directory,
        artifacts,
        conflicts,
        recorded_at: now(),
      };
    }, root);
  }

  const baseRoot = deliveryDir ? resolvePath(String(deliveryDir)) : join(root, 'autoSkill交付');
  const projFolder = cleanName(projectName, projectId);
  const reqFolder = cleanName(requirement || '测试报告', '测试报告');
  const reportDir = join(baseRoot, projFolder, reqFolder, cleanName(runId, 'run'));

  return withNamedLock('delivery', `${projectId}:report:${runId}`, () => {
    const artifacts = {};
    if (workbookPath) artifacts.workbook = copy(workbookPath, join(reportDir, basename(workbookPath)), { force });
    if (briefPath) artifacts.brief = copy(briefPath, join(reportDir, basename(briefPath)), { force });
    if (bugsPath) artifacts.bugs = copy(bugsPath, join(reportDir, basename(bugsPath)), { force });
    const conflicts = Object.values(artifacts).filter((a) => a.status === 'conflict');
    return {
      status: conflicts.length > 0 ? 'conflict' : 'delivered',
      project_id: projectId,
      run_id: runId,
      directory: reportDir,
      artifacts,
      conflicts,
      recorded_at: now(),
    };
  }, root);
}

export const plan_receipt = planReceipt;
export const report_receipt = reportReceipt;
