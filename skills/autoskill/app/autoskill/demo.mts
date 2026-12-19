// The bundled example project: Ticket Desk, with a login and business cases ready to replay.
import * as builder from './builder.mts';
import { workspace } from './paths.mts';
import * as projects from './projects.mts';
import * as secrets from './secrets.mts';

export const PROJECT_ID = 'ticket-desk';
export const DEFAULT_URL = 'http://127.0.0.1:8790';
export const AUTH = Object.freeze({ Authorization: 'Bearer {{token}}' });

type Rec = Record<string, unknown>;
const loc = (obj: Rec): Rec[] => [obj];
const testid = (value: string): Rec[] => loc({ by: 'testid', value });
const label = (value: string): Rec[] => loc({ by: 'label', value });
const button = (name: string): Rec[] => loc({ by: 'role', role: 'button', name });

export function cases(): unknown[] {
  const ui = [
    builder.ui_case('TC-UI-001', '管理员登录', {
      start_url: '/',
      actions: [
        { action: 'fill', locators: [...testid('login-username'), ...label('账号')], value: 'mock_admin' },
        // biome-ignore lint/suspicious/noTemplateCurlyInString: ${ENV:...} is the case placeholder syntax, not a template
        { action: 'fill', locators: [...testid('login-password'), ...label('密码')], value: '${ENV:TD_PASSWORD}' },
        { action: 'click', locators: [...testid('login-submit'), ...button('登录')] },
      ],
      assertions: [{ assertion: 'text', locators: testid('current-user'), expected: '测试管理员' }],
    }, {
      module: '登录',
      category: '登录',
      test_case_document: {
        description: '验证管理员在登录页输入正确账号和密码后可成功登录系统',
        preconditions: '示例工单系统已启动且管理员账号 mock_admin 可正常访问',
        steps: ['打开工单系统首页并输入管理员账号与密码', '点击【登录】按钮提交登录请求'],
        expected: '登录成功，页面右上角显示当前用户为「测试管理员」',
      },
    }),
    builder.ui_case('TC-UI-002', '新建高优先级工单', {
      start_url: '/',
      actions: [
        { action: 'click', locators: [...testid('new-ticket'), ...button('新建工单')] },
        { action: 'fill', locators: [...testid('ticket-title'), ...label('标题')], value: '回放创建的工单' },
        { action: 'select', locators: [...testid('ticket-priority'), ...label('优先级')], value: 'high' },
        { action: 'click', locators: [...testid('ticket-save'), ...button('保存')] },
      ],
      assertions: [
        { assertion: 'contains', locators: testid('toast'), expected: '已创建' },
        { assertion: 'contains', locators: testid('ticket-rows'), expected: '回放创建的工单' },
        {
          assertion: 'text',
          name: '新工单的优先级显示为「高」',
          locators: loc({ by: 'css', value: '[data-testid=ticket-row]:first-child td:nth-child(3)' }),
          expected: '高',
        },
      ],
    }, {
      module: '工单',
      depends_on: ['TC-UI-001'],
      test_case_document: {
        description: '验证已登录管理员创建高优先级工单后列表正确展示工单标题与优先级',
        preconditions: '管理员已登录示例工单系统并进入工单列表页',
        steps: ['点击【新建工单】按钮打开创建表单', '输入工单标题「回放创建的工单」并选择优先级「高」', '点击【保存】按钮提交工单'],
        expected: '页面提示「已创建」，工单列表首行展示「回放创建的工单」且优先级显示为「高」',
      },
    }),
    builder.ui_case('TC-UI-003', '标题为空时不能保存', {
      start_url: '/',
      actions: [
        { action: 'click', locators: testid('new-ticket') },
        { action: 'click', locators: [...testid('ticket-save'), ...button('保存')] },
      ],
      assertions: [{ assertion: 'text', locators: testid('title-error'), expected: '请填写标题' }],
    }, {
      module: '工单',
      depends_on: ['TC-UI-001'],
      risk: 'read',
      test_case_document: {
        description: '验证新建工单未填写标题时被前端校验拦截并提示错误',
        preconditions: '管理员已登录示例工单系统并进入工单列表页',
        steps: ['点击【新建工单】按钮打开创建表单', '保持标题为空并点击【保存】按钮'],
        expected: '工单未保存，标题输入框下方显示错误提示「请填写标题」',
      },
    }),
    builder.ui_case('TC-UI-004', '按状态筛选已解决工单', {
      start_url: '/',
      actions: [{ action: 'select', locators: [...testid('status-filter'), ...label('状态')], value: 'resolved' }],
      assertions: [
        { assertion: 'contains', locators: testid('ticket-rows'), expected: '帮助文档链接失效' },
        { assertion: 'count', locators: loc({ by: 'css', value: '[data-testid=ticket-row] .badge.open' }), expected: 0 },
      ],
    }, {
      module: '工单',
      depends_on: ['TC-UI-001'],
      risk: 'read',
      test_case_document: {
        description: '验证按「已解决」状态筛选工单后仅显示已解决状态的工单记录',
        preconditions: '管理员已登录示例工单系统且列表存在待处理与已解决工单',
        steps: ['在工单列表顶部状态筛选框中选择「已解决」'],
        expected: '工单列表展示「帮助文档链接失效」，且不再显示待处理状态徽标',
      },
    }),
    builder.ui_case('TC-UI-005', '未登录时显示登录表单', {
      start_url: '/',
      actions: [],
      assertions: [{ assertion: 'visible', locators: testid('login-submit') }],
    }, {
      module: '登录',
      risk: 'read',
      test_case_document: {
        description: '验证未登录用户访问工单系统首页时展示登录表单',
        preconditions: '浏览器处于未登录会话状态且示例工单系统可访问',
        steps: ['未登录状态下访问示例工单系统首页'],
        expected: '页面展示登录表单并可见【登录】提交按钮',
      },
    }),
  ];

  const api = [
    builder.api_case('TC-API-001', '登录接口', 'POST', '/api/login', {
      status: 200,
      json_equals: { '/user/role': 'admin' },
    }, {
      module: '登录',
      category: '登录',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: ${ENV:...} is the case placeholder syntax, not a template
      json: { username: 'mock_admin', password: '${ENV:TD_PASSWORD}' },
      extract: { token: '/token' },
      test_case_document: {
        description: '验证使用有效管理员凭据调用登录接口返回认证令牌与管理员角色',
        preconditions: '示例工单系统接口服务已启动且管理员账号凭据有效',
        steps: ['使用管理员账号和密码发起登录业务请求并提取认证令牌'],
        expected: '接口返回状态码 200，且响应用户信息角色为 admin',
      },
    }),
    builder.api_case('TC-API-002', '查询当前用户', 'GET', '/api/me', {
      status: 200,
      json_equals: { '/username': 'mock_admin' },
    }, {
      module: '登录',
      headers: AUTH,
      depends_on: ['TC-API-001'],
      test_case_document: {
        description: '验证携带有效认证令牌查询当前登录用户信息接口返回正确账号',
        preconditions: '已通过登录接口获取有效管理员认证令牌',
        steps: ['携带管理员认证令牌发起当前用户信息查询请求'],
        expected: '接口返回状态码 200，且响应用户名为 mock_admin',
      },
    }),
    builder.api_case('TC-API-003', '新建工单接口', 'POST', '/api/tickets', {
      status: 201,
      json_equals: { '/status': 'open', '/priority': 'high' },
    }, {
      module: '工单',
      headers: AUTH,
      json: { title: '接口回放工单', priority: 'high' },
      extract: { ticket_id: '/id' },
      depends_on: ['TC-API-001'],
      test_case_document: {
        description: '验证携带有效认证令牌提交高优先级工单创建请求成功入库',
        preconditions: '已通过登录接口获取有效管理员认证令牌',
        steps: ['携带认证令牌提交标题为「接口回放工单」、优先级为高的工单创建请求'],
        expected: '接口返回状态码 201，工单状态为 open 且优先级为 high，并返回新工单标识',
      },
    }),
    builder.api_case('TC-API-004', '工单详情接口', 'GET', '/api/tickets/{{ticket_id}}', {
      status: 200,
      json_equals: { '/title': '接口回放工单' },
    }, {
      module: '工单',
      headers: AUTH,
      depends_on: ['TC-API-003'],
      test_case_document: {
        description: '验证按新建工单返回的标识查询工单详情接口返回一致的标题数据',
        preconditions: '已通过新建工单接口创建工单并提取有效工单标识',
        steps: ['携带管理员认证令牌按已创建工单标识查询工单详情'],
        expected: '接口返回状态码 200，且详情标题为「接口回放工单」',
      },
    }),
    builder.api_case('TC-API-005', '标题为空被拒绝', 'POST', '/api/tickets', {
      status: 422,
      json_equals: { '/code': 'VALIDATION' },
    }, {
      module: '工单',
      headers: AUTH,
      json: { title: '' },
      depends_on: ['TC-API-001'],
      test_case_document: {
        description: '验证新建工单接口在标题为空时返回参数校验错误',
        preconditions: '已通过登录接口获取有效管理员认证令牌',
        steps: ['携带认证令牌提交空标题工单创建请求'],
        expected: '接口返回状态码 422，且错误码为 VALIDATION',
      },
    }),
    builder.api_case('TC-API-006', '未登录访问被拒绝', 'GET', '/api/tickets', {
      status: 401,
      json_equals: { '/code': 'UNAUTHENTICATED' },
    }, {
      module: '登录',
      test_case_document: {
        description: '验证未携带认证令牌访问工单列表接口返回未认证错误',
        preconditions: '示例工单系统接口服务已启动且请求未携带认证令牌',
        steps: ['不携带认证令牌直接请求工单列表接口'],
        expected: '接口返回状态码 401，且错误码为 UNAUTHENTICATED',
      },
    }),
  ];
  return [...ui, ...api];
}

export function install(baseUrl = DEFAULT_URL, projectId = PROJECT_ID, root = workspace()) {
  const existing = (projects.listProjects(root) as Rec[]).filter((p) => p.id === projectId);
  if (existing.length) return existing[0];
  projects.createProject('示例工单系统', baseUrl, '示例', projectId, root);
  secrets.setSecret('TD_PASSWORD', 'MockAdminPass!001', root);
  projects.saveCases(projectId, cases() as Parameters<typeof projects.saveCases>[1], { root });
  projects.setAuth(projectId, { ui_case: 'TC-UI-001', api_case: 'TC-API-001', api_check_case: 'TC-API-002' }, root);
  return projects.getProject(projectId, { root });
}
