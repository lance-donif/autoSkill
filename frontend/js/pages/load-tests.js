import {api, h, replace, scopeQuery} from '../core.js';

function resultRow({plan, passed, failed, elapsed_ms, mean_us, p95_us, max_us, first_error}) {
  const ms = us => (us / 1000).toFixed(2);
  return h('tr', {}, [plan.project_id, plan.case_id, plan.requests, plan.concurrency, passed, failed,
    elapsed_ms, ms(mean_us), ms(p95_us), ms(max_us), first_error || '—'].map(value => h('td', {}, value)));
}

export async function render(view) {
  const query = scopeQuery();
  const [cases, history] = await Promise.all([api('/cases' + query), api('/load-tests' + query)]);
  const eligible = cases.items.filter(({kind, api}) => kind === 'api' && api?.method?.toUpperCase() === 'GET' &&
    (api.expect_json_key?.trim() || api.expect_contains?.some(text => text.trim())));
  const select = h('select', {required:true}, eligible.map(({title, project_id, case_id}, value) =>
    h('option', {value}, project_id + ' / ' + title + ' (' + case_id + ')')));
  const count = h('input', {type:'number', required:true, min:1, max:100, value:10});
  const parallel = h('input', {type:'number', required:true, min:1, max:4, value:1});
  const button = h('button', {class:'btn primary'}, '开始压测');
  const status = h('p', {role:'status'});
  const rows = h('tbody', {}, history.items.reverse().map(resultRow));
  const form = h('form', {class:'line', async onSubmit(event) {
    event.preventDefault();
    if (button.disabled) return;
    const {project_id, case_id} = eligible[select.value];
    const body = {project_id, case_id, requests:count.valueAsNumber, concurrency:parallel.valueAsNumber};
    if (body.concurrency > body.requests) return replace(status, '并发数不能超过请求数');
    button.disabled = true;
    replace(status, '正在压测，期间其他请求将排队…');
    try {
      const result = await api('/load-tests', {method:'POST', body});
      rows.prepend(resultRow(result));
      if (rows.children.length > 100) rows.lastChild.remove();
      replace(status, '压测结束，通过 ' + result.passed + '，失败 ' + result.failed);
    } catch (error) { replace(status, error.message); }
    finally { button.disabled = false; }
  }}, h('label', {}, '接口用例 ', select), h('label', {}, '请求数 ', count),
  h('label', {}, '并发数 ', parallel), button);
  replace(view, h('h1', {}, '接口压测'), h('p', {}, '仅对已获授权的 GET 接口执行。每次请求复用原用例断言，最多 100 次，最多 4 并发。'),
    eligible.length ? form : h('p', {}, '当前项目没有可压测的用例。请先添加带正文或 JSON 断言的 GET 接口用例。'),
    status, h('h2', {}, '最近压测记录'), h('table', {}, h('thead', {}, h('tr', {},
      ['项目','用例','请求数','并发','通过','失败','总耗时 ms','平均 ms','P95 ms','最大 ms','首个错误'].map(label => h('th', {}, label)))), rows));
}
