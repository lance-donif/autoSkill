import {api, h, replace, scopeQuery} from '../core.js';

function resultRow({plan, passed, failed, elapsed_ms, mean_us, p95_us, max_us, first_error}) {
  const ms = us => (us / 1000).toFixed(2);
  const cells = [
    [plan.project_id, ''],
    [plan.case_id, ''],
    [plan.requests, 'num'],
    [plan.concurrency, 'num'],
    [passed, 'num'],
    [failed, 'num'],
    [elapsed_ms, 'num'],
    [ms(mean_us), 'num'],
    [ms(p95_us), 'num'],
    [ms(max_us), 'num'],
    [first_error || '—', ''],
  ];
  return h('tr', {}, cells.map(([value, cls]) => h('td', cls ? {class: cls} : {}, value)));
}

export async function render(view) {
  const query = scopeQuery();
  const [cases, history] = await Promise.all([api('/cases' + query), api('/load-tests' + query)]);
  const eligible = cases.items.filter(({kind, api}) => kind === 'api' && api?.method?.toUpperCase() === 'GET' &&
    (api.expect_json_key?.trim() || api.expect_contains?.some(text => text.trim())));
  const select = h('select', {class: 'select', required: true}, eligible.map(({title, project_id, case_id}, value) =>
    h('option', {value}, project_id + ' / ' + title + ' (' + case_id + ')')));
  const count = h('input', {class: 'input', type: 'number', required: true, min: 1, max: 100, value: 10});
  const parallel = h('input', {class: 'input', type: 'number', required: true, min: 1, max: 4, value: 1});
  const button = h('button', {class: 'btn primary'}, '开始压测');
  const status = h('p', {class: 'sub', role: 'status'});
  const rows = h('tbody', {}, history.items.reverse().map(resultRow));
  const form = h('form', {class: 'row wrap', async onSubmit(event) {
    event.preventDefault();
    if (button.disabled) return;
    const {project_id, case_id} = eligible[select.value];
    const body = {project_id, case_id, requests: count.valueAsNumber, concurrency: parallel.valueAsNumber};
    if (body.concurrency > body.requests) return replace(status, '并发数不能超过请求数');
    button.disabled = true;
    replace(status, '正在压测，期间其他请求将排队…');
    try {
      const result = await api('/load-tests', {method: 'POST', body});
      rows.prepend(resultRow(result));
      if (rows.children.length > 100) rows.lastChild.remove();
      replace(status, '压测结束，通过 ' + result.passed + '，失败 ' + result.failed);
    } catch (error) { replace(status, error.message); }
    finally { button.disabled = false; }
  }},
  h('label', {class: 'field'}, h('span', {}, '接口用例'), select),
  h('label', {class: 'field'}, h('span', {}, '请求数'), count),
  h('label', {class: 'field'}, h('span', {}, '并发数'), parallel),
  button);
  const headers = ['项目', '用例', '请求数', '并发', '通过', '失败', '总耗时 ms', '平均 ms', 'P95 ms', '最大 ms', '首个错误'];
  replace(view, h('div', {class: 'stack'},
    h('div', {class: 'page-head'},
      h('div', {class: 'grow'},
        h('h1', {}, '接口压测'),
        h('p', {class: 'sub'}, '仅对已获授权的 GET 接口执行。每次请求复用原用例断言，最多 100 次，最多 4 并发。'))),
    h('section', {class: 'card'},
      h('div', {class: 'card-body stack'},
        eligible.length ? form : h('p', {class: 'sub'}, '当前项目没有可压测的用例。请先添加带正文或 JSON 断言的 GET 接口用例。'),
        status)),
    h('section', {class: 'card'},
      h('div', {class: 'card-head'}, h('h2', {}, '最近压测记录')),
      h('div', {class: 'table-scroll'},
        h('table', {class: 'table'},
          h('thead', {}, h('tr', {}, headers.map((label, i) => h('th', (i >= 2 && i <= 9) ? {class: 'num'} : {}, label)))),
          rows)))));
}
