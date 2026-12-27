import { h, icon, replace, api, copyText, toast, refresh } from '../core.js';
import { errorState, confirm } from '../ui.js';
import { refreshShell } from '../shell.js';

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
  const input = h('input', {type:'file', accept:'.json,application/json', required:true, 'aria-label':'选择备份文件'});
  return card('恢复 JSON 备份', operation({
    ...shared, label:'恢复备份', fields:[input, h('p', {class:'sub'}, '仅使用可信备份。恢复会替换当前数据，导入的定时任务将暂停。')],
    run: async () => {
      const file = input.files[0];
      if (!file) throw new Error('请选择备份文件');
      const snapshot = JSON.parse(await file.text());
      if (!Array.isArray(snapshot?.projects) || !Array.isArray(snapshot.cases)) throw new Error('请选择完整的 autoSkill JSON 备份');
      const current = await api('/data/status');
      if (!status.data_id || current.data_id !== status.data_id) throw new Error('数据目录已变更，请刷新页面');
      const body = {...snapshot, expected_data_id:current.data_id, expected_revision:current.revision, confirm_replace:true};
      if (new Blob([JSON.stringify(body)]).size > 16 * 1024 * 1024) throw new Error('恢复请求超过 16 MiB，已取消');
      const confirmed = await confirm({title:'替换当前数据？', text:'将用 ' + file.name + ' 中的 ' + snapshot.projects.length +
        ' 个项目、' + snapshot.cases.length + ' 条用例覆盖 ' + current.root + '。建议先导出当前备份。', action:'确认替换', danger:true});
      if (!confirmed) return null;
      const value = await api('/data/import', {method:'POST', body});
      if (value.status !== 'imported') throw new Error('未收到恢复成功回执');
      input.value = '';
      await refreshShell();
      return value;
    },
    receipt: value => value && h('p', {role:'status'}, '已恢复 ' + value.projects + ' 个项目、' + value.cases + ' 条用例。定时任务已暂停。'),
  }));
}

function exportPanel(shared) {
  return card('导出全部数据', operation({
    ...shared, label: '导出全部数据（JSON）', fields: h('p', { class: 'sub' }, '包含全部项目、设置和凭据记录，请妥善保存。恢复请求上限为 16 MiB。'),
    run: async () => {
      const data = await api('/data/export');
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json;charset=utf-8' });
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

function clearSummaryParts(withProjects, withExtras) {
  const scopeParts = [
    '全部用例、运行、压测和录制记录',
    withProjects && '全部项目、知识库和任务',
    withExtras && '凭据记录',
  ].filter(Boolean);
  const keepParts = [
    '设置',
    !withProjects && '项目配置、知识库和任务（暂停）',
    !withExtras && '凭据记录',
  ].filter(Boolean);
  return { scopeParts, keepParts };
}

function clearReceiptText(receipt, withProjects, withExtras) {
  const c = receipt?.cleared || {};
  return `已清空：用例 ${c.cases ?? 0} 条、运行 ${c.runs ?? 0} 条、缓存 ${c.cache_entries ?? 0} 项`
    + (withProjects ? `、项目 ${c.projects ?? 0} 个` : '')
    + (withExtras ? `、凭据记录已清除` : '');
}

function clearPanel(status, { actions, setBusy }) {
  const includeProjects = h('input', { id: 'clear-include-projects', class: 'check', type: 'checkbox', checked: false });
  const includeExtras = h('input', { id: 'clear-include-extras', class: 'check', type: 'checkbox', checked: false });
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
    h('p', { class: 'sub' }, '清除用例、运行、压测和录制记录。保留设置，暂停关联任务。'),
    h('label', { class: 'row', htmlFor: 'clear-include-projects' }, includeProjects, '同时删除全部项目、知识库和任务'),
    h('label', { class: 'row', htmlFor: 'clear-include-extras' }, includeExtras, '同时清除凭据记录'),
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
  const reload = h('button', { class: 'btn', onClick: () => refresh() }, icon('reset'), '刷新目录状态');
  const actions = [reload];
  const setBusy = (busy) => { for (const action of actions) action.disabled = busy; };
  const shared = { actions, setBusy };
  replace(view,
    h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', {}, '数据管理')), reload),
    card('当前数据目录', [
      h('pre', { class: 'code', 'data-testid': 'current-data-root' }, status.root),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn', onClick: () => copyText(status.root) }, icon('copy'), '复制当前目录'),
        h('span', { class: 'sub' }, '数据集标识：'), h('code', { class: 'mono', 'data-testid': 'current-data-id' }, status.data_id || '尚未初始化')),
    ]),
    h('div', { class: 'data-grid' }, exportPanel(shared), importPanel(status, shared), clearPanel(status, shared)));
}
