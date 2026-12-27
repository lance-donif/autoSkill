// Move complete data roots through the kernel; a copied root is not an activated runtime.
import { h, icon, replace, api, copyText, toast, refresh } from '../core.js';
import { empty, errorState, confirm } from '../ui.js';
import { projectIndex, refreshShell } from '../shell.js';
import { openConflictDrawer } from '../sync-conflict-drawer.js';

function field(id, label, value, placeholder) {
  const input = h('input', { id, class: 'input mono', value, placeholder, autocomplete: 'off', spellcheck: false });
  return { input, node: h('div', { class: 'field' }, h('label', { htmlFor: id }, label), input) };
}

function card(title, body) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, title)),
    h('div', { class: 'card-body stack' }, body));
}

function operation({ label, fields, run, receipt, setBusy, actions }) {
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const progress = h('p', { class: 'sub', role: 'status', hidden: true });
  const result = h('div', { class: 'stack', 'aria-live': 'polite' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, label);
  actions.push(button);
  const form = h('form', { class: 'stack' }, fields, h('div', { class: 'field' }, error),
    h('div', { class: 'row wrap' }, button, progress), result);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.hidden = true;
    result.replaceChildren();
    progress.textContent = '正在处理…';
    progress.hidden = false;
    setBusy(true);
    try { replace(result, receipt(await run())); }
    catch (problem) { error.textContent = problem.message || '操作没有完成，请重试'; error.hidden = false; }
    finally { progress.hidden = true; setBusy(false); }
  });
  return form;
}

function importPanel(status, shared) {
  const source = field('data-import-source', '旧数据位置', '', '');
  const target = field('data-import-target', '新的空数据目录', status.suggested_import_target || status.root + '-imported', '');
  return card('导入旧数据', operation({
    ...shared, label: '导入到新目录', fields: [source.node, target.node],
    run: async () => {
      if (!source.input.value.trim()) throw new Error('请填写旧数据目录或 ZIP 的完整路径');
      if (!target.input.value.trim()) throw new Error('请填写新的空数据目录');
      if (target.input.value.trim() === status.root) throw new Error('请选择另一个空目录，当前目录正在使用');
      return await api('/data/import', { method: 'POST', body: { source: source.input.value.trim(), target: target.input.value.trim() } });
    },
    receipt: (value) => {
      if (value?.status !== 'imported' || typeof value.root !== 'string') throw new Error('服务未返回完成的导入回执，请查看数据目录后重试');
      return h('div', { class: 'stack', role: 'status' }, h('h3', {}, '已导入，尚未启用'),
        h('pre', { class: 'code', 'data-testid': 'imported-data-root' }, value.root),
        h('button', { class: 'btn', type: 'button', onClick: () => copyText(value.root) }, icon('copy'), '复制新目录'));
    },
  }));
}


function patchPanel(patchStatus, shared) {
  const curVer = patchStatus?.current_version || '未知';
  const fileInput = h('input', {
    id: 'patch-upload-input',
    class: 'input',
    type: 'file',
    accept: '.zip,application/zip',
    'aria-label': '选择增量更新包',
    'data-testid': 'patch-file-input',
  });
  const fields = h('div', { class: 'stack' },
    h('p', { class: 'sub' }, `当前程序版本：v${curVer} · 仅更新前端与核心脚本（约 1~2MB），保留随包浏览器、Node 运行时与全部本地测试数据。`),
    h('div', { class: 'field' }, h('label', { htmlFor: 'patch-upload-input' }, '增量更新包（autoSkill-Incremental.zip）'), fileInput));
  return card('增量包升级', operation({
    ...shared,
    label: '上传并应用增量包',
    fields,
    run: async () => {
      const file = fileInput.files?.[0];
      if (!file) throw new Error('请先选择 autoSkill-Incremental.zip 增量包文件');
      const form = new FormData();
      form.append('file', file);
      const response = await fetch('/api/system/apply-patch', { method: 'POST', body: form });
      let data = null;
      try { data = await response.json(); } catch { /* ignore */ }
      if (!response.ok) throw new Error(data?.detail || data?.error || `应用增量包失败（HTTP ${response.status}）`);
      return data;
    },
    receipt: (value) => {
      if (value?.status !== 'applied') throw new Error('服务未返回增量更新完成回执');
      toast(`已升级至 v${value.version}（更新 ${value.updated_files} 个文件）`);
      return h('div', { class: 'stack', role: 'status', 'data-testid': 'patch-applied-receipt' },
        h('h3', {}, `已应用增量包：v${value.previous_version} → v${value.version}`),
        h('p', { class: 'sub' }, `共核验 ${value.total_files} 个程序文件，实际更新 ${value.updated_files} 个文件。`),
        h('p', { class: 'sub' }, value.hint || '请在 DSH 插件管理中重新启用一次插件或重启服务以加载新版本代码。'));
    },
  }));
}

function exportPanel(shared) {
  const destination = field('data-export-destination', 'ZIP 文件路径（可选）', '', '默认导出位置');
  return card('导出全部数据', operation({
    ...shared, label: '导出全部数据', fields: h('details', {}, h('summary', {}, '指定导出位置'), destination.node),
    run: () => api('/data/export', { method: 'POST', body: destination.input.value.trim() ? { destination: destination.input.value.trim() } : {} }),
    receipt: (value) => {
      if (value?.status !== 'exported' || typeof value.download_url !== 'string') throw new Error('服务未返回完成的导出回执，请重试');
      const download = new URL(value.download_url, location.href);
      if (download.origin !== location.origin || !download.pathname.startsWith('/api/data/exports/')) throw new Error('服务返回的下载地址无效');
      return h('div', { class: 'stack', role: 'status' }, h('h3', {}, '完整数据 ZIP 已生成'),
        value.archive && h('pre', { class: 'code', 'data-testid': 'exported-data-archive' }, value.archive),
        h('div', { class: 'row wrap' }, h('a', { class: 'btn primary', href: download.href, download: '' }, '下载完整数据 ZIP')));
    },
  }));
}

const SYNC_STATUS = { imported: '已导入', skipped: '已跳过', pending: '传输中', conflict: '有冲突', failed: '失败' };

async function handleSyncImportResult(data) {
  if (data?.status === 'failed') {
    toast(data.reason || '导入失败', { bad: true });
    refresh();
    return;
  }
  if (data?.status === 'skipped') {
    toast(data.reason || '未导入新用例');
    refresh();
    return;
  }
  const conflictId = data?.status === 'conflict' ? (data.conflict_id || data.conflict?.id) : '';
  if (conflictId) {
    toast('检测到同步冲突，请处理');
    await openConflictDrawer(conflictId, () => refresh());
    refresh();
    return;
  }
  toast(`已导入 ${data?.imported_cases?.length ?? 0} 条用例`);
  refresh();
}

function manualSyncTools(projects) {
  const output = h('div', { class: 'stack', 'aria-live': 'polite' });
  const projectSelect = h('select', { class: 'select sync-project-select', 'aria-label': '选择导出项目' },
    h('option', { value: '' }, '全部项目'),
    projects.map((item) => h('option', { value: item.id }, item.name)));
  const exportBtn = h('button', { class: 'btn', type: 'button' }, '导出用例包');
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    try {
      const body = { include_environments: true, include_accounts: true };
      if (projectSelect.value) body.project_id = projectSelect.value;
      const receipt = await api('/sync/export', { method: 'POST', body });
      const download = receipt.download_url ? new URL(receipt.download_url, location.href) : null;
      const safeDownload = download && download.origin === location.origin && download.pathname.startsWith('/api/sync/exports/');
      replace(output, h('div', { class: 'stack', role: 'status' },
        receipt.file && h('pre', { class: 'code', dataset: { testid: 'sync-export-path' } }, receipt.file),
        h('div', { class: 'row wrap' },
          safeDownload && h('a', { class: 'btn primary sm', href: download.href, download: '' }, '下载同步 ZIP'),
          receipt.file && h('button', { class: 'btn sm', type: 'button', onClick: () => copyText(receipt.file) }, icon('copy'), '复制路径'),
          receipt.case_count !== undefined && h('span', { class: 'sub' }, `${receipt.case_count} 条用例`))));
    } catch (error) {
      toast(error.message || '导出用例包失败', { bad: true });
    } finally {
      exportBtn.disabled = false;
    }
  });

  const fileInput = h('input', { class: 'input sync-file-input', type: 'file', accept: '.zip,application/zip', 'aria-label': '选择同步包' });
  const importBtn = h('button', { class: 'btn', type: 'button' }, '导入同步包');
  importBtn.addEventListener('click', async () => {
    const file = fileInput.files?.[0];
    if (!file) { toast('请先选择同步 ZIP 文件', { bad: true }); return; }
    importBtn.disabled = true;
    try {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch('/api/sync/import', { method: 'POST', body: form });
      let data = null;
      try { data = await response.json(); } catch { /* empty body */ }
      if (!response.ok) throw new Error(data?.detail || `导入失败（${response.status}）`);
      await handleSyncImportResult(data);
    } catch (error) {
      toast(error.message || '导入同步包失败', { bad: true });
    } finally {
      importBtn.disabled = false;
    }
  });

  return h('div', { class: 'stack sync-manual-tools' },
    h('div', { class: 'row wrap' }, projectSelect, exportBtn, fileInput, importBtn),
    output);
}

function conflictSummaryText(item) {
  const parts = [];
  const counts = item.counts || {};
  const caseCount = counts.cases ?? item.case_count ?? item.cases?.length ?? 0;
  const envCount = counts.environments ?? item.environment_count ?? item.environments?.length ?? 0;
  const accCount = counts.accounts ?? item.account_count ?? item.accounts?.length ?? 0;
  const authCount = counts.auth ?? (item.auth?.changed ? 1 : 0);
  if (caseCount) parts.push(`${caseCount} 条用例`);
  if (envCount) parts.push(`${envCount} 个环境`);
  if (accCount) parts.push(`${accCount} 个账号`);
  if (authCount) parts.push('登录配置');
  return parts.join(' · ') || '存在差异';
}

function conflictsTable(conflicts) {
  const pending = conflicts.filter((item) => item && item.status !== 'resolved');
  if (!pending.length) return null;
  return h('div', { class: 'stack' },
    h('h3', {}, `待处理冲突 (${pending.length})`),
    h('table', { class: 'table kv' },
      h('tbody', {}, pending.map((item) => h('tr', {},
        h('td', {}, item.project_name || item.project_id || '—'),
        h('td', { class: 'mono sub' }, item.source_file || item.id),
        h('td', { class: 'sub' }, conflictSummaryText(item)),
        h('td', { class: 'actions' }, h('button', { class: 'btn sm primary', type: 'button',
          onClick: () => openConflictDrawer(item.id, () => refresh()) }, '处理')))))));
}

function syncState(sync) {
  const syncRow = (row) => {
    const note = [row.project_id, ...(row.cases?.length ? [`${row.cases.length} 条用例`] : []), row.reason].filter(Boolean).join(' · ');
    const conflictId = row.conflict_id || (row.status === 'conflict' ? row.id : '');
    return h('tr', {}, h('td', { class: 'mono' }, row.file),
      h('td', {}, row.unchanged ? '未变化' : (SYNC_STATUS[row.status] || row.status || '')),
      h('td', { class: 'sub' }, note),
      h('td', { class: 'actions' }, conflictId && h('button', { class: 'btn sm primary', type: 'button',
        onClick: () => openConflictDrawer(conflictId, () => refresh()) }, '处理')));
  };
  const files = (sync.files || []).length
    ? h('table', { class: 'table kv' }, h('tbody', {}, sync.files.map(syncRow)))
    : empty({ title: '暂无同步文件' });
  const last = sync.last_scan;
  return [conflictsTable(sync.conflicts || []),
    last && h('p', { class: 'sub' }, `最近扫描：${last.at || ''} · ${last.files} 个文件 · 导入 ${last.imported} 个`), files];
}

function syncFolderField(id, label, value, locked, placeholder) {
  const input = h('input', {
    id, class: 'input mono', value: value || '', placeholder,
    readOnly: locked, autocomplete: 'off', spellcheck: false,
  });
  return {
    input,
    node: h('div', { class: 'field' },
      h('label', { htmlFor: id, class: 'row' }, label, locked && h('span', { class: 'tag' }, '环境变量')),
      input),
  };
}

function syncCard(sync, projects, status) {
  const syncLocked = sync.sync_dir_source === 'env';
  const errorLocked = sync.error_dir_source === 'env';
  const syncInput = syncFolderField('sync-dir-input', '同步目录', sync.sync_dir, syncLocked, '未配置');
  const errorInput = syncFolderField('error-dir-input', '错误目录', sync.error_dir, errorLocked, '未配置');
  const saveDirs = h('button', { class: 'btn', type: 'submit', disabled: syncLocked && errorLocked }, '保存目录');
  const scan = h('button', { class: 'btn primary', type: 'button' }, '立即扫描');
  const state = h('div', { class: 'stack', 'data-sync-state': '' }, syncState(sync));
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const dirForm = h('form', { class: 'stack sync-paths' },
    syncInput.node,
    errorInput.node,
    h('div', { class: 'row wrap' }, saveDirs, scan));
  dirForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    saveDirs.disabled = true;
    error.hidden = true;
    try {
      const body = {};
      if (status?.data_id) body.expected_data_id = status.data_id;
      if (!syncLocked) body.sync_dir = syncInput.input.value.trim();
      if (!errorLocked) body.error_dir = errorInput.input.value.trim();
      await api('/settings', { method: 'PUT', body });
      const next = await api('/sync');
      if (!syncLocked) syncInput.input.value = next.sync_dir || '';
      if (!errorLocked) errorInput.input.value = next.error_dir || '';
      replace(state, syncState(next));
      toast('目录设置已保存');
    } catch (problem) {
      error.textContent = problem.message || '保存目录失败';
      error.hidden = false;
    } finally {
      saveDirs.disabled = syncLocked && errorLocked;
    }
  });
  scan.addEventListener('click', async () => {
    scan.disabled = true;
    error.hidden = true;
    try {
      const receipt = await api('/sync/scan', { method: 'POST' });
      if (receipt.directory !== null) {
        const importedCount = Array.isArray(receipt.imported) ? receipt.imported.length : 0;
        const deferredCount = Array.isArray(receipt.deferred) ? receipt.deferred.length : 0;
        const errorCount = Array.isArray(receipt.errors) ? receipt.errors.length : 0;
        const parts = [`导入 ${importedCount} 个文件`];
        if (deferredCount) parts.push(`延后 ${deferredCount} 个`);
        if (errorCount) parts.push(`失败 ${errorCount} 个`);
        toast(`扫描完成：${parts.join('，')}`, { bad: errorCount > 0 });
        replace(state, syncState(await api('/sync')));
      } else {
        error.textContent = '请先填写并保存同步目录';
        error.hidden = false;
      }
    } catch (problem) { toast(problem.message, { bad: true }); }
    finally { scan.disabled = false; }
  });
  return card('同步与错误目录', [dirForm, error, manualSyncTools(projects), state]);
}

export async function refreshView(view, isCurrent) {
  const state = view.querySelector('[data-sync-state]');
  if (!state) return false;
  const sync = await api('/sync').catch(() => null);
  if (sync && isCurrent()) replace(state, syncState(sync));
  return true;
}

function clearSummaryParts(withProjects, withExtras) {
  const scopeParts = [
    '全部用例、候选用例、运行与缓存记录、浏览器草稿/会话、证据缓存与交付物',
    withProjects && '全部项目及知识库（projects/*）',
    withExtras && '全局锁缓存（~/.autoskill/maintenance）与 credentials.json',
  ].filter(Boolean);
  const keepParts = [
    'settings.json',
    !withProjects && '项目配置与知识库',
    !withExtras && 'credentials.json',
  ].filter(Boolean);
  return { scopeParts, keepParts };
}

function clearReceiptText(receipt, withProjects, withExtras) {
  const c = receipt?.cleared || {};
  return `已清空：用例 ${c.cases ?? 0} 条、运行 ${c.runs ?? 0} 条、缓存 ${c.cache_entries ?? 0} 项、交付 ${c.deliveries ?? 0} 项`
    + (withProjects ? `、项目 ${c.projects ?? 0} 个` : '')
    + (withExtras ? `、锁缓存 ${c.maintenance_locks ?? 0} 个` : '');
}

function clearPanel(status, { actions, setBusy }) {
  const includeProjects = h('input', { id: 'clear-include-projects', class: 'check', type: 'checkbox', checked: true });
  const includeExtras = h('input', { id: 'clear-include-extras', class: 'check', type: 'checkbox', checked: true });
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const result = h('div', { class: 'stack', 'aria-live': 'polite' });
  const clearBtn = h('button', {
    class: 'btn danger',
    type: 'button',
    'data-testid': 'clear-data-btn',
  }, icon('trash'), '清空用例与缓存');
  actions.push(clearBtn);
  clearBtn.addEventListener('click', async () => {
    const withProjects = includeProjects.checked;
    const withExtras = includeExtras.checked;
    const { scopeParts, keepParts } = clearSummaryParts(withProjects, withExtras);
    const ok = await confirm({
      title: '确认清空用例与缓存',
      text: `将删除：${scopeParts.join('、')}；保留：${keepParts.join('、')}。`,
      action: '确认清空',
      danger: true,
    });
    if (!ok) return;
    error.hidden = true;
    result.replaceChildren();
    setBusy(true);
    try {
      const body = {
        include_projects: withProjects,
        include_credentials: withExtras,
        include_maintenance_locks: withExtras,
      };
      if (status?.data_id) body.expected_data_id = status.data_id;
      const receipt = await api('/data/clear', { method: 'POST', body });
      const msg = clearReceiptText(receipt, withProjects, withExtras);
      toast(msg);
      replace(result, h('div', { class: 'stack', role: 'status', 'data-testid': 'clear-data-receipt' },
        h('h3', {}, '已完成清空'),
        h('p', { class: 'sub' }, msg + `（已保留 ${keepParts.join('、')}）`)));
      await refreshShell();
    } catch (problem) {
      error.textContent = problem.message || '清空失败，请重试';
      error.hidden = false;
    } finally {
      setBusy(false);
    }
  });
  return card('清空用例与缓存', [
    h('p', { class: 'sub' }, '清理全部用例、候选用例、运行与缓存记录、浏览器草稿/会话、证据缓存及交付物；保留 settings.json。'),
    h('label', { class: 'row', htmlFor: 'clear-include-projects' }, includeProjects, '同时删除全部项目目录与知识库（projects/*）'),
    h('label', { class: 'row', htmlFor: 'clear-include-extras' }, includeExtras, '同时清除 credentials.json 与全局锁缓存（~/.autoskill/maintenance）'),
    error,
    h('div', { class: 'row wrap' }, clearBtn),
    result,
  ]);
}

export async function render(view) {
  let status;
  try { status = await api('/data/status'); }
  catch (error) { replace(view, h('div', { class: 'card' }, errorState(error, () => render(view)))); return; }
  if (typeof status?.root !== 'string' || !status.root) throw new Error('服务没有返回当前数据目录');
  let sync;
  let patchStatus = null;
  let projects = [];
  try { sync = await api('/sync'); } catch { sync = { files: [], conflicts: [], sync_dir: null, error_dir: null, last_scan: null }; }
  try { patchStatus = await api('/system/patch-status'); } catch { patchStatus = null; }
  try {
    const all = await projectIndex();
    projects = (all || []).filter((item) => !item.broken);
  } catch { projects = []; }
  const reload = h('button', { class: 'btn', onClick: () => refresh() }, icon('reset'), '刷新目录状态');
  const actions = [reload];
  const setBusy = (busy) => { for (const action of actions) action.disabled = busy; };
  const shared = { actions, setBusy };
  const caseSkill = typeof status.external_case_skill === 'string' ? status.external_case_skill : status.external_case_skill?.resolved;
  replace(view,
    h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', {}, '数据管理')), reload),
    card('当前数据目录', [
      h('pre', { class: 'code', 'data-testid': 'current-data-root' }, status.root),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onClick: () => copyText(status.root) }, icon('copy'), '复制当前目录'),
        h('span', { class: 'sub' }, '数据集标识：'), h('code', { class: 'mono', 'data-testid': 'current-data-id' }, status.data_id || '尚未初始化')),
      typeof caseSkill === 'string' && h('p', { class: 'sub' }, '用例设计表：' + caseSkill),
    ]),
    h('div', { class: 'data-grid' }, syncCard(sync, projects, status),
      h('div', { class: 'stack' }, patchPanel(patchStatus, shared), exportPanel(shared), importPanel(status, shared), clearPanel(status, shared))));
}
