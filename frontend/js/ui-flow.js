// The same recording can be replayed more than once. Progress belongs to the run.
import { h } from '../vendor/preact-10.29.1.js';
import { apiUrl, attempt, href } from './core.js';
import { Glyph } from './ui-components.js';
import { downloadCases } from './pages/report-controls.js';

const stages = {
  recording: ['录制中', 'running'], finalized: ['待回放', 'queued'], running: ['回放中', 'running'],
  passed: ['回放通过', 'pass'], failed: ['回放失败', 'fail'], cancelled: ['已取消', 'idle'],
};
const actions = {
  goto: '打开页面', click: '点击控件', fill: '填写内容', select: '选择选项', reload: '刷新页面',
  assert_text: '核对页面关键词', assert_text_exact: '核对完整文字', assert_visible: '检查目标是否可见', screenshot: '保存区域截图',
  dialog: '处理对话框', press: '按键', dismiss_modal: '关闭提示框',
};

function Step({ step, index, flow }) {
  const current = index === flow.completed_steps;
  const done = index < flow.completed_steps;
  const failed = current && flow.status === 'failed';
  const active = current && flow.status === 'running';
  const state = done ? 'pass' : failed ? 'fail' : active ? 'running' : 'idle';
  const text = done ? '已完成' : failed ? '失败' : active ? '执行中' : !flow.run_id && flow.status !== 'cancelled' ? '已录入' : '未执行';
  return h('li', { class: 'flow-step ' + state, 'aria-current': active ? 'step' : undefined },
    h('span', { class: 'flow-index' }, index + 1),
    h('span', { class: 'grow' }, step.label || actions[step.action] || step.action),
    h('span', { class: 'flow-state' }, done && h(Glyph, { name: 'check' }), text));
}

function Evidence({ step, number, runId }) {
  const src = apiUrl('/runs/' + encodeURIComponent(runId) + '/screenshots/' + number);
  const title = step.label || '第 ' + number + ' 步截图';
  return h('figure', { class: 'flow-evidence' },
    h('a', { href: src, target: '_blank', rel: 'noopener noreferrer', title: '查看原图' },
      h('img', { src, alt: title, loading: 'lazy' })),
    h('figcaption', { class: 'row' }, h('span', { class: 'grow' }, '第 ' + number + ' 步截图'),
      h('a', { class: 'card-link', href: src, download: runId + '-' + number + '.png' }, '下载原图')));
}

export function UiFlow({ flow, detail = false }) {
  const [stage, tone] = stages[flow.status] || ['未知状态', 'idle'];
  const count = flow.steps.length;
  const screenshots = flow.steps.map((step, i) => step.action === 'screenshot' && i < flow.completed_steps
    ? h(Evidence, { key: i, step, number: i + 1, runId: flow.run_id }) : null).filter(Boolean);
  return h('section', { class: 'card ui-flow', 'aria-label': '浏览器任务' },
    h('div', { class: 'card-head wrap' },
      h('div', { class: 'grow' }, h('p', { class: 'sub' }, flow.project_name + ' · 浏览器任务'),
        h('h2', null, flow.title)),
      h('div', { class: 'row', role: 'status' },
        h('span', { class: 'sub num' }, flow.run_id ? flow.completed_steps + ' / ' + count + ' 步完成' : '已录入 ' + count + ' 步'),
        h('span', { class: 'status ' + tone }, stage))),
    h('div', { class: 'card-body flow-body' },
      count ? h('ol', { class: 'flow-steps' }, flow.steps.map((step, index) => h(Step, { key: index, step, index, flow })))
        : h('p', { class: 'sub' }, '录制已启动，等待第一步。'),
      screenshots.length > 0 && h('div', { class: 'flow-shots' }, screenshots)),
    flow.run_id && h('div', { class: 'flow-footer row wrap' },
      h('span', { class: 'sub grow' }, '运行编号 ' + flow.run_id, flow.report_exported && ' · 已导出用例、简报和 Bug 清单'),
      !detail && h('a', { class: 'btn sm', href: href('runs/' + flow.run_id) }, '查看执行详情'),
      ['passed', 'failed'].includes(flow.status) && h('button', { class: 'btn sm', type: 'button',
        onClick: e => attempt(() => downloadCases(flow.project_id), e.currentTarget) }, h(Glyph, { name: 'table' }), '导出项目用例')));
}
