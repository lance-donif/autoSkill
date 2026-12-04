// Static preview of the autoSkill v3 dashboard: renders sample data shaped like the real API responses.
// Classic script on purpose so the page also works from file://.
const SAMPLE = window.AUTOSKILL_PREVIEW_SAMPLE;

const TABS = [
  ['overview', '概览'],
  ['cases', '用例资产'],
  ['runs', '巡检记录'],
  ['bugs', 'Bug 清单'],
  ['load', '压测记录'],
  ['schedules', '定时巡检'],
];

const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
};

const STATUS_LABELS = {
  pass: '通过', fail: '失败', blocked: '受阻', open: '未关闭', closed: '已关闭',
  queued: '排队中', running: '执行中', cancelling: '正在取消', completed: '已完成',
  cancelled: '已取消', failed: '失败', interrupted: '被中断',
};

const badge = (status) => {
  const tone = { pass: 'pass', completed: 'pass', fail: 'fail', failed: 'fail', blocked: 'blocked', open: 'blocked' }[status] ?? 'idle';
  return el('span', { class: `badge ${tone}`, text: STATUS_LABELS[status] ?? status ?? '未记录' });
};

const table = (columns, rows) => {
  if (!rows.length) return el('p', { class: 'empty', text: '没有记录。' });
  return el('table', {}, [
    el('thead', {}, el('tr', {}, columns.map(([title]) => el('th', { text: title })))),
    el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((cell) => el('td', { class: 'wrap' }, cell))))),
  ]);
};

const card = (label, value) => el('div', { class: 'card' }, [el('div', { class: 'label', text: label }), el('div', { class: 'num', text: String(value ?? '-') })]);

const triggerLabel = (value) => ({ dsh: '宿主工具', schedule: '定时巡检', cli: '命令行' }[value] ?? value ?? '未知');

function overview() {
  const { summary } = SAMPLE.overview;
  return [
    el('div', { class: 'cards' }, [
      card('总用例', summary.total), card('通过', summary.pass_count), card('失败', summary.fail_count),
      card('受阻', summary.blocked_count), card('已验证', summary.verified_count),
      card('未关闭 Bug', SAMPLE.bugs.filter((bug) => bug.status === 'open').length),
    ]),
    el('section', {}, [
      el('h2', { text: '项目与环境' }),
      table([['环境', 'UI 基址', 'API 前缀', '忽略证书', '超时(ms)']], SAMPLE.project.environments.map((env) => [
        env.name, env.ui_base_url, env.api_base_url, env.insecure_tls ? '是' : '否', String(env.timeout_ms),
      ])),
    ]),
    el('section', {}, [
      el('h2', { text: '进行中的运行' }),
      table([['运行', '状态', '环境', '范围', '触发']], SAMPLE.inflight.map((run) => [
        run.run_id, badge(run.state), run.env_name, run.scope, triggerLabel(run.trigger?.source),
      ])),
    ]),
    el('section', {}, [
      el('h2', { text: '调度器' }),
      el('p', { class: 'muted', text: `运行中：${SAMPLE.scheduler.running ? '是' : '否'} · 每 ${SAMPLE.scheduler.tick_seconds} 秒检查一次 · 已派发 ${SAMPLE.scheduler.dispatched} 次 · 最近检查 ${SAMPLE.scheduler.last_tick_at}` }),
    ]),
    el('section', {}, [
      el('h2', { text: '最近交付物' }),
      table([['文件', '字节', '生成时间']], SAMPLE.deliverables.map((file) => [file.name, String(file.bytes), file.modified_at])),
    ]),
  ];
}

function cases() {
  return el('section', {}, [
    el('h2', { text: '用例资产（cases/draft 通过后晋级到 cases/verified）' }),
    table([['编号', '环境', '模块', '状态', '耗时', '实际结果']], SAMPLE.cases.map((row) => [
      row.case_id, row.env_name, row.module, badge(row.status), `${row.duration_ms} ms`, row.message,
    ])),
  ]);
}

function runs() {
  return el('section', {}, [
    el('h2', { text: '巡检记录（每次运行产出 Excel / 简报 / Bug 清单）' }),
    table([['批次', '环境', '总数', '通过', '失败', '受阻', '耗时', '触发', '完成时间']], SAMPLE.runs.map((run) => [
      run.run_id, run.env_name, String(run.total_cases), String(run.pass_count), String(run.fail_count),
      String(run.blocked_count), `${(run.duration_ms / 1000).toFixed(1)} s`, triggerLabel(run.trigger), run.finished_at,
    ])),
  ]);
}

function bugs() {
  return el('section', {}, [
    el('h2', { text: 'Bug 清单（真实失败保留原预期，不改断言迎合缺陷）' }),
    table([['Bug', '用例', '环境', '标题', '预期', '实际', '状态']], SAMPLE.bugs.map((bug) => [
      bug.bug_id, bug.case_id, bug.env_name, bug.title, bug.expected, bug.actual, badge(bug.status),
    ])),
  ]);
}

function load() {
  return el('section', {}, [
    el('h2', { text: '压测记录（优先 Locust，自动回退并发 HTTP 池）' }),
    table([['ID', '引擎', '目标', '并发', '请求', '失败', 'RPS', 'P95(ms)']], SAMPLE.load_tests.map((row) => [
      row.load_id, row.engine, row.url, String(row.users), String(row.requests), String(row.failures),
      String(row.rps), String(row.p95_ms),
    ])),
  ]);
}

function schedules() {
  return el('section', {}, [
    el('h2', { text: '定时巡检（看板进程是唯一时钟，到期自己冷启执行）' }),
    table([['ID', '环境', '周期(分)', '范围', '启用', '上次执行', '下次执行']], SAMPLE.schedules.map((row) => [
      row.schedule_id, row.env_name, String(row.interval_min), row.scope, row.enabled ? '启用' : '停用',
      row.last_run_at || '未执行', row.next_run_at,
    ])),
  ]);
}

const VIEWS = { overview, cases, runs, bugs, load, schedules };

function render(tab) {
  const view = document.getElementById('view');
  view.replaceChildren(...[].concat(VIEWS[tab]()));
  for (const button of document.querySelectorAll('.tabs button')) {
    button.setAttribute('aria-selected', String(button.dataset.tab === tab));
  }
  document.body.dataset.tab = tab;
}

const params = new URLSearchParams(location.search);
const initial = TABS.some(([id]) => id === params.get('tab')) ? params.get('tab') : 'overview';
const tabs = document.getElementById('tabs');
for (const [id, title] of TABS) {
  const button = el('button', { type: 'button', 'data-tab': id, text: title });
  button.addEventListener('click', () => render(id));
  tabs.append(button);
}
render(initial);
