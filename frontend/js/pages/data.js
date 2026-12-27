// Move complete data roots through the kernel; a copied root is not an activated runtime.
import { h, icon, replace, api, copyText, toast, refresh } from '../core.js';
import { errorState, confirm } from '../ui.js';
import { projectIndex, refreshShell } from '../shell.js';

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


function exportPanel(shared) {
  return card('导出全部数据', operation({
    ...shared, label: '导出全部数据（JSON）', fields: h('p', { class: 'sub' }, '直接从本地 bsqlite 数据库导出完整 JSON 备份文件。'),
    run: async () => {
      const data = await api('/data/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'autoskill-backup.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return {
        status: 'exported',
        projects: Array.isArray(data?.projects) ? data.projects.length : 0,
        cases: Array.isArray(data?.cases) ? data.cases.length : 0,
        knowledge: Array.isArray(data?.knowledge) ? data.knowledge.length : 0,
      };
    },
    receipt: (value) => h('div', { class: 'stack', role: 'status' },
      h('h3', {}, '备份 JSON 已开始下载'),
      h('p', { class: 'sub' }, `包含 ${value.projects} 个项目、${value.cases} 条用例、${value.knowledge} 条知识。`)),
  }));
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

function syncCard(sync, _projects, status) {
  const syncLocked = sync.sync_dir_source === 'env';
  const errorLocked = sync.error_dir_source === 'env';
  const syncInput = syncFolderField('sync-dir-input', '同步目录', sync.sync_dir, syncLocked, '未配置');
  const errorInput = syncFolderField('error-dir-input', '错误目录', sync.error_dir, errorLocked, '未配置');
  const saveDirs = h('button', { class: 'btn', type: 'submit', disabled: syncLocked && errorLocked }, '保存目录');
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const dirForm = h('form', { class: 'stack sync-paths' },
    syncInput.node,
    errorInput.node,
    h('div', { class: 'row wrap' }, saveDirs));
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
      toast('目录设置已保存');
    } catch (problem) {
      error.textContent = problem.message || '保存目录失败';
      error.hidden = false;
    } finally {
      saveDirs.disabled = syncLocked && errorLocked;
    }
  });
  return card('同步与错误目录', [
    dirForm,
    error,
    h('p', { class: 'sub' }, '数据备份与恢复请使用右侧的 JSON 导出/导入功能。'),
  ]);
}

export async function refreshView() {
  return false;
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
        h('span', { class: 'sub' }, '数据集标识：'), h('code', { class: 'mono', 'data-testid': 'current-data-id' }, status.data_id || '尚未初始化'),
        patchStatus?.current_version && h('span', { class: 'tag' }, 'v' + patchStatus.current_version)),
      typeof caseSkill === 'string' && h('p', { class: 'sub' }, '用例设计表：' + caseSkill),
    ]),
    h('div', { class: 'data-grid' }, syncCard(sync, projects, status),
      h('div', { class: 'stack' }, exportPanel(shared), importPanel(status, shared), clearPanel(status, shared))));
}
