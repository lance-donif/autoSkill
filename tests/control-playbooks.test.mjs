import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluatePlaybookCoverage,
  synthesizePlaybooks,
} from '../skills/autoskill/app/autoskill/control-playbooks.mjs';
import * as coverage from '../skills/autoskill/app/autoskill/coverage.mjs';
import {
  buildDiscoveryScript,
  discoverPageControls,
} from '../skills/autoskill/app/autoskill/recorder/dom-discover.mjs';

const DEFAULT_STYLE = Object.freeze({
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  cursor: 'default',
});

const DEFAULT_RECT = Object.freeze({ left: 20, top: 20, width: 120, height: 36 });

function matchAttrSelector(node, inner) {
  const eqIdx = inner.indexOf('=');
  if (eqIdx === -1) return node.hasAttribute(inner);
  const attr = inner.slice(0, eqIdx).trim();
  const expected = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
  return node.getAttribute(attr) === expected;
}

function matchesSimpleSelector(node, rawSel) {
  const sel = rawSel.trim();
  if (!sel || node.nodeType !== 1) return false;
  if (sel === '*') return true;
  if (sel === 'a[href]') return node.localName === 'a' && node.hasAttribute('href');
  if (sel === 'input[type="file"]') return node.localName === 'input' && node.type === 'file';
  if (sel === 'tbody tr') return node.localName === 'tr';
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
  if (sel.startsWith('[class*="')) return String(node.className || '').includes(sel.slice(9, -2));
  if (sel.startsWith('[') && sel.endsWith(']')) return matchAttrSelector(node, sel.slice(1, -1));
  return node.localName === sel.toLowerCase();
}

function matchesSelectorList(node, selectorList) {
  return selectorList.split(',').some((part) => matchesSimpleSelector(node, part));
}

function findClosestNode(startEl, selectorList) {
  let cur = startEl;
  while (cur && cur.nodeType === 1) {
    if (matchesSelectorList(cur, selectorList)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function queryDescendants(rootEl, selectorList) {
  const found = [];
  const stack = [...rootEl.children];
  while (stack.length > 0) {
    const child = stack.shift();
    if (matchesSelectorList(child, selectorList)) found.push(child);
    if (child.children.length > 0) stack.unshift(...child.children);
  }
  return found;
}

function createMockElement(doc, tag, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs));
  const text = attrs.text || '';
  const el = {
    nodeType: 1,
    localName: tag.toLowerCase(),
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    className: attrs.class || '',
    type: attrs.type || '',
    multiple: Boolean(attrs.multiple),
    innerText: text,
    textContent: text,
    parentElement: null,
    children: [],
    shadowRoot: null,
    ownerDocument: doc,
    _style: attrs.style || DEFAULT_STYLE,
    _rect: attrs.rect || DEFAULT_RECT,
    getAttribute: (name) => (attrMap.has(name) ? String(attrMap.get(name)) : null),
    hasAttribute: (name) => attrMap.has(name),
    getBoundingClientRect: () => el._rect,
    closest: (selectorList) => findClosestNode(el, selectorList),
    querySelectorAll: (selectorList) => queryDescendants(el, selectorList),
    querySelector: (selectorList) => queryDescendants(el, selectorList)[0] ?? null,
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function createMockPortalDom(childrenFactory) {
  const doc = {
    URL: 'https://app.test/portal/finance/reconcile',
    body: null,
    defaultView: {
      CSS: { escape: (s) => String(s) },
      getComputedStyle: (el) => el._style || DEFAULT_STYLE,
    },
    querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
  };
  const h = (tag, attrs, children) => createMockElement(doc, tag, attrs, children);
  doc.body = h('body', {}, childrenFactory(h));
  return doc.body;
}

test('synthesizePlaybooks deterministically identifies all 5 control playbooks and adapts upload accept/multiple rules', () => {
  const fullDiscovery = {
    visible_controls: [
      { tag: 'input', role: 'textbox', label: '请输入智能体名称', selector: '#agent-name' },
      { tag: 'textarea', role: 'textarea', label: '系统提示词', selector: '#agent-prompt' },
      { tag: 'button', role: 'button', label: '保存并创建', selector: '#save-btn' },
      { tag: 'input', role: 'searchbox', label: '搜索智能体', selector: '#search-input' },
      { tag: 'button', role: 'button', label: '删除记录', selector: '.delete-record-btn' },
    ],
    hover_revealed: [
      { tag: 'button', role: 'button', label: '发布', selector: '.card-1 .publish-btn' },
      { tag: 'button', role: 'button', label: '下架', selector: '.card-1 .unpublish-btn' },
    ],
    hover_candidates: [],
    file_inputs: [
      { accept: '.png,.pdf', multiple: true, selector: 'input[type="file"]', in_shadow: false },
    ],
    tabs_and_menus: [
      { role: 'tab', label: '智能体V2.0', selector: '.tab-v2' },
    ],
    dialogs: [],
    iframes: [],
  };

  const playbooks = synthesizePlaybooks(fullDiscovery);
  assert.deepEqual(playbooks.map((pb) => pb.id), [
    'file_upload_matrix',
    'form_input_validation',
    'tabs_and_search_filter',
    'hover_and_full_lifecycle',
    'safe_delete_confirmation',
  ]);

  for (const pb of playbooks) {
    assert.ok(pb.category, `missing category on ${pb.id}`);
    assert.ok(Array.isArray(pb.trigger_controls) && pb.trigger_controls.length > 0, `missing triggers on ${pb.id}`);
    assert.ok(Array.isArray(pb.required_scenarios) && pb.required_scenarios.length >= 2, `missing scenarios on ${pb.id}`);
    assert.ok(typeof pb.anti_shallow_rule === 'string' && pb.anti_shallow_rule.length > 10);
  }

  const uploadPb = playbooks.find((pb) => pb.id === 'file_upload_matrix');
  assert.deepEqual(uploadPb.required_scenarios.map((s) => s.id), [
    'valid_file_upload',
    'invalid_format_rejected',
    'boundary_empty_or_oversize',
    'remove_attachment',
  ]);
  assert.match(uploadPb.required_scenarios[0].name, /\.png,\.pdf/);
  assert.match(uploadPb.required_scenarios[2].name, /多文件数量超限/);

  // Upload button without visible file_inputs and attachment-remove button should NOT trigger safe_delete_confirmation
  const customUploadOnly = synthesizePlaybooks({
    visible_controls: [
      { tag: 'button', role: 'button', label: '上传附件', selector: '#custom-upload' },
      { tag: 'span', role: 'button', label: '移除附件', selector: '#remove-att' },
    ],
    file_inputs: [],
  });
  assert.deepEqual(customUploadOnly.map((pb) => pb.id), ['file_upload_matrix']);
});

test('dom-discover marks global navigation controls (in_global_nav: true) and synthesizePlaybooks ignores global portal menus', async () => {
  // Serialize buildDiscoveryScript() just like Playwright page.evaluate() to ensure zero outer-scope closure leaks
  const rawFnSource = buildDiscoveryScript().toString();
  const isolatedBrowserFn = new Function(`return (${rawFnSource});`)();

  const sidebarLabels = new Map([
    [1, '创建智能体中心'],
    [2, '文件上传管理'],
    [3, '删除回收站'],
  ]);

  const rootBody = createMockPortalDom((h) => {
    const sidebarItems = [];
    for (let i = 1; i <= 65; i += 1) {
      sidebarItems.push(
        h('a', {
          href: `#/portal/menu-${i}`,
          class: 'ant-menu-item',
          text: sidebarLabels.get(i) || `全局菜单项_${i}`,
        }),
      );
    }
    return [
      h('nav', { role: 'navigation', class: 'top-global-nav' }, [
        h('input', { role: 'searchbox', placeholder: '全局菜单搜索', id: 'global-menu-search' }),
        h('button', { role: 'tab', text: 'V2.0门户视图', id: 'global-portal-tab' }),
      ]),
      h('aside', { class: 'ant-layout-sider global-sider el-aside' }, [
        ...sidebarItems,
        h('input', { type: 'file', accept: '.zip', id: 'global-nav-hidden-file' }),
      ]),
      h('main', { id: 'page-content' }, [
        h('input', { id: 'reconcile-remark', placeholder: '请输入对账备注' }),
        h('button', { id: 'reconcile-save', text: '保存备注' }),
      ]),
      h('div', { role: 'dialog', class: 'ant-drawer', title: '导入对账单抽屉' }, [
        h('input', { type: 'file', accept: '.xlsx,.csv', multiple: false, id: 'drawer-upload-input' }),
      ]),
    ];
  });

  const attachedPortalMock = {
    page: null,
    evaluate: async () => isolatedBrowserFn(rootBody),
  };

  const result = await discoverPageControls(attachedPortalMock);
  assert.equal(result.summary.global_nav_count, 67);

  const mainControls = result.visible_controls.filter((c) => c.in_global_nav === false);
  assert.deepEqual(mainControls.map((c) => c.label), ['请输入对账备注', '保存备注']);
  assert.ok(result.visible_controls.some((c) => c.in_global_nav === true && c.label === '创建智能体中心'));

  const businessFiles = result.file_inputs.filter((f) => f.in_global_nav === false);
  const navFiles = result.file_inputs.filter((f) => f.in_global_nav === true);
  assert.equal(businessFiles.length, 1);
  assert.equal(businessFiles[0].accept, '.xlsx,.csv');
  assert.equal(navFiles.length, 1);

  assert.deepEqual(result.required_playbooks.map((pb) => pb.id), [
    'file_upload_matrix',
    'form_input_validation',
  ]);
  assert.equal(result.summary.playbook_count, 2);
});

test('evaluatePlaybookCoverage catches shallow 1-case file upload and points out missing upload boundary dimensions', () => {
  const playbooks = synthesizePlaybooks({
    file_inputs: [{ accept: '.pdf,.docx', multiple: false, selector: '#kb-upload' }],
  });
  assert.equal(playbooks.length, 1);
  assert.equal(playbooks[0].id, 'file_upload_matrix');

  const shallowUploadDesign = {
    features: [
      {
        id: 'F01',
        module: '知识库',
        name: '文档上传',
        kind: 'action',
        controls: ['上传文档'],
        scenarios: [
          { id: 'F01-S1', type: '成功', name: '上传PDF文档成功' },
        ],
      },
    ],
    cases: [
      {
        id: 'TC-001',
        scenario: 'F01-S1',
        title: '正常上传PDF知识库文档',
        steps: ['1. 点击上传按钮并选择合法 demo.pdf 文件'],
        expected: ['1. 文档上传成功并在列表展示预览'],
      },
    ],
    out_of_scope: [],
  };

  const audit = evaluatePlaybookCoverage(shallowUploadDesign, playbooks);
  assert.equal(audit.ok, false);
  assert.equal(audit.total_playbooks, 1);
  assert.equal(audit.satisfied_playbooks, 0);
  assert.equal(audit.gaps.length, 1);
  assert.deepEqual(audit.gaps[0].missing_scenarios, [
    'invalid_format_rejected',
    'boundary_empty_or_oversize',
    'remove_attachment',
  ]);
  assert.match(audit.warnings[0], /file_upload_matrix/);
  assert.match(audit.warnings[0], /仅 1 条/);
  assert.match(audit.warnings[0], /invalid_format_rejected/);
  assert.match(audit.warnings[0], /boundary_empty_or_oversize/);
  assert.match(audit.warnings[0], /remove_attachment/);
});

test('evaluatePlaybookCoverage catches draft-only shallow lifecycle cases missing config, publish, toggle, and hover', () => {
  const playbooks = synthesizePlaybooks({
    visible_controls: [
      { tag: 'button', role: 'button', label: '创建智能体', selector: '#create-agent' },
    ],
    hover_revealed: [
      { tag: 'button', role: 'button', label: '发布', selector: '.agent-card .publish' },
      { tag: 'button', role: 'button', label: '停用', selector: '.agent-card .disable' },
    ],
  });
  assert.deepEqual(playbooks.map((pb) => pb.id), ['hover_and_full_lifecycle']);

  const draftOnlyDesign = {
    features: [
      {
        id: 'F01',
        module: '智能体管理',
        name: '创建智能体',
        kind: 'action',
        controls: ['创建智能体'],
        scenarios: [
          { id: 'F01-S1', type: '成功', name: '创建智能体草稿' },
          { id: 'F01-S2', type: '失败', name: '名称为空创建失败' },
        ],
      },
    ],
    cases: [
      {
        id: 'TC-001',
        scenario: 'F01-S1',
        title: '新建智能体保存为草稿态',
        steps: ['1. 点击创建智能体，填写名称 Agent_{{timestamp}}，点击确定'],
        expected: ['1. 列表新增草稿态智能体记录'],
      },
      {
        id: 'TC-002',
        scenario: 'F01-S2',
        title: '新建智能体名称留空拦截',
        steps: ['1. 点击创建智能体，名称留空点击确定'],
        expected: ['1. 提示请输入名称'],
      },
    ],
    out_of_scope: [],
  };

  const audit = evaluatePlaybookCoverage(draftOnlyDesign, playbooks);
  assert.equal(audit.ok, false);
  assert.equal(audit.satisfied_playbooks, 0);
  assert.deepEqual(audit.gaps[0].missing_scenarios, [
    'hover_action_trigger',
    'downstream_config_and_publish',
    'state_toggle_cycle',
  ]);
  assert.match(audit.warnings[0], /hover_and_full_lifecycle/);
  assert.match(audit.warnings[0], /创建\/草稿/);
  assert.match(audit.warnings[0], /配置保存 → 发布\/上架/);
});

test('evaluatePlaybookCoverage catches static form submit without dynamic vars and unsafe main-flow delete cleanup', () => {
  const playbooks = synthesizePlaybooks({
    visible_controls: [
      { tag: 'input', role: 'textbox', label: '商品编码', selector: '#sku-code' },
      { tag: 'button', role: 'button', label: '确定提交', selector: '#submit-sku' },
      { tag: 'button', role: 'button', label: '删除记录', selector: '.del-sku' },
    ],
  });
  const targetPlaybooks = playbooks.filter(
    (pb) => pb.id === 'form_input_validation' || pb.id === 'safe_delete_confirmation',
  );
  assert.equal(targetPlaybooks.length, 2);

  const flawedDesign = {
    features: [
      {
        id: 'F01',
        module: '商品',
        name: '商品表单与删除',
        kind: 'action',
        scenarios: [
          { id: 'F01-S1', type: '成功', name: '固定编码提交' },
          { id: 'F01-S2', type: '失败', name: '收尾清理' },
        ],
      },
    ],
    cases: [
      {
        id: 'TC-01',
        scenario: 'F01-S1',
        title: '输入固定商品编码 SKU001 提交',
        steps: ['填写 SKU001 并点击确定提交'],
        expected: ['提交成功'],
      },
      {
        id: 'TC-02',
        scenario: 'F01-S2',
        title: '收尾回删主流程业务测试数据',
        steps: ['批量删除全部主流程创建的记录'],
        expected: ['清空列表'],
      },
    ],
    out_of_scope: [],
  };

  const audit = evaluatePlaybookCoverage(flawedDesign, targetPlaybooks);
  assert.equal(audit.ok, false);
  assert.equal(audit.gaps.length, 2);
  const formGap = audit.gaps.find((g) => g.playbook_id === 'form_input_validation');
  assert.deepEqual(formGap.missing_scenarios, [
    'normal_submit_with_dynamic_var',
    'required_empty_check',
    'boundary_or_format_check',
  ]);
  const delGap = audit.gaps.find((g) => g.playbook_id === 'safe_delete_confirmation');
  assert.deepEqual(delGap.missing_scenarios, [
    'delete_cancel_keeps_data',
    'delete_dedicated_item_only',
  ]);
  assert.ok(audit.warnings.some((w) => w.includes('safe_delete_confirmation') && w.includes('回删主流程')));
});

test('evaluatePlaybookCoverage passes when multi-dimensional cases or legitimate out_of_scope cover all 5 playbooks', () => {
  const playbooks = synthesizePlaybooks({
    visible_controls: [
      { tag: 'input', role: 'textbox', label: '智能体名称', selector: '#name' },
      { tag: 'button', role: 'button', label: '保存', selector: '#save' },
      { tag: 'input', role: 'searchbox', label: '搜索名称', selector: '#search' },
      { tag: 'button', role: 'button', label: '删除', selector: '.btn-del' },
    ],
    hover_revealed: [
      { tag: 'button', role: 'button', label: '发布', selector: '.btn-pub' },
      { tag: 'button', role: 'button', label: '下架', selector: '.btn-unpub' },
    ],
    file_inputs: [{ accept: '.png,.pdf', multiple: true, selector: '#file-up' }],
    tabs_and_menus: [{ role: 'tab', label: 'V2.0版本', selector: '.tab-v2' }],
  });
  assert.equal(playbooks.length, 5);

  const thoroughDesign = {
    features: [
      {
        id: 'F01',
        module: '附件',
        name: '知识库文件上传',
        kind: 'input',
        rules: '仅限png/pdf，最大10MB',
        scenarios: [
          { id: 'F01-S1', type: '正常', name: '合法格式上传预览' },
          { id: 'F01-S2', type: '无效', name: '非法后缀拦截' },
          { id: 'F01-S3', type: '边界', name: '0字节空文件与体积超限拦截' },
          { id: 'F01-S4', type: '正常', name: '移除已选附件混合提交' },
        ],
      },
      {
        id: 'F02',
        module: '表单与生命周期',
        name: '智能体全生命周期管理',
        kind: 'flow',
        scenarios: [
          { id: 'F02-S1', type: '正常', name: '创建并进入配置页保存发布' },
          { id: 'F02-S2', type: '异常', name: '必填项留空与纯空格拦截' },
          { id: 'F02-S3', type: '边界', name: '名称超长字符与非法格式拦截' },
          { id: 'F02-S4', type: '正常', name: '悬停卡片触发下架与重新上架往返' },
        ],
      },
      {
        id: 'F03',
        module: '列表与删除',
        name: '页签检索与安全删除',
        kind: 'action',
        scenarios: [
          { id: 'F03-S1', type: '成功', name: '切换版本Tab联动列表' },
          { id: 'F03-S2', type: '成功', name: '搜索关键词匹配并清空恢复列表' },
          { id: 'F03-S3', type: '失败', name: '删除确认弹窗点击取消保留数据' },
          { id: 'F03-S4', type: '成功', name: '仅确认删除单独新建的专用待删记录' },
        ],
      },
    ],
    cases: [
      { id: 'TC-01', scenario: 'F01-S1', title: '上传支持的PNG与PDF文件正常展示预览', steps: ['选择 a.png 与 b.pdf 上传'], expected: ['上传成功并预览'] },
      { id: 'TC-02', scenario: 'F01-S2', title: '上传不支持的.exe后缀文件拦截报错', steps: ['选择 bad.exe'], expected: ['提示不支持的文件后缀格式'] },
      { id: 'TC-03', scenario: 'F01-S3', title: '上传0字节空文件或超过10MB体积超限拦截', steps: ['选择 empty.pdf'], expected: ['提示空文件或超出大小上限'] },
      { id: 'TC-04', scenario: 'F01-S4', title: '移除已选附件后与剩余合法文件混合提交', steps: ['点击附件移除图标后提交'], expected: ['移除成功且剩余附件正常提交'] },
      { id: 'TC-05', scenario: 'F02-S1', title: '新建智能体并进入配置页保存参数后完成发布上架', steps: ['输入名称 Agent_{{timestamp}} 创建，进入配置页填写提示词保存并点击发布'], expected: ['状态变为已发布'] },
      { id: 'TC-06', scenario: 'F02-S2', title: '必填名称留空或输入纯空格提交拦截', steps: ['名称输入纯空格点击保存'], expected: ['提示必填项不能为空'] },
      { id: 'TC-07', scenario: 'F02-S3', title: '名称输入超长字符与非法格式拦截', steps: ['输入超过64个字符的名称点击保存'], expected: ['提示超出最大长度限制'] },
      { id: 'TC-08', scenario: 'F02-S4', title: '鼠标悬停智能体卡片点击下架停用后再重新上架启用', steps: ['悬停卡片触发隐藏按钮点击下架，再悬停点击启用上架'], expected: ['状态在已下架与已发布间往返正确'] },
      { id: 'TC-09', scenario: 'F03-S1', title: '切换版本Tab验证列表内容联动刷新', steps: ['点击切换到 V2.0版本 Tab'], expected: ['列表同步刷新为V2.0数据'] },
      { id: 'TC-10', scenario: 'F03-S2', title: '输入关键词搜索过滤并清空搜索框恢复原列表', steps: ['输入 Agent 搜索后点击清空按钮'], expected: ['先过滤匹配项，清空后恢复原列表'] },
      { id: 'TC-11', scenario: 'F03-S3', title: '点击删除弹窗选择取消后原记录保留不变', steps: ['点击删除按钮，在确认弹窗点击取消'], expected: ['弹窗关闭且数据保留未删除'] },
      { id: 'TC-12', scenario: 'F03-S4', title: '单独新建专用待删测试数据并确认删除', steps: ['对专门新建的待删记录 Del_{{random}} 点击删除并确认'], expected: ['仅该专用记录被移除，主流程数据完好'] },
    ],
    out_of_scope: [],
  };

  const fullAudit = evaluatePlaybookCoverage(thoroughDesign, playbooks);
  assert.equal(fullAudit.ok, true, JSON.stringify(fullAudit.warnings));
  assert.equal(fullAudit.total_playbooks, 5);
  assert.equal(fullAudit.satisfied_playbooks, 5);
  assert.deepEqual(fullAudit.gaps, []);
  assert.deepEqual(fullAudit.warnings, []);

  // Legitimate out_of_scope exemption passes, while blanket '*' wildcard does NOT exempt
  const uploadOnlyPb = playbooks.filter((pb) => pb.id === 'file_upload_matrix');
  const wildcardTry = evaluatePlaybookCoverage(
    { features: [], cases: [], out_of_scope: [{ target: '*', reason: '企图通配符跳过全部' }] },
    uploadOnlyPb,
  );
  assert.equal(wildcardTry.ok, false);

  const legitimateOos = evaluatePlaybookCoverage(
    { features: [], cases: [], out_of_scope: [{ target: 'file_upload_matrix', reason: '本期仅回归列表检索，不涉及文件上传组件' }] },
    uploadOnlyPb,
  );
  assert.equal(legitimateOos.ok, true);
  assert.equal(legitimateOos.satisfied_playbooks, 1);
});

test('dom-discover.mjs and coverage.mjs integrate seamlessly with playbook synthesis and coverage evaluation', async () => {
  let hovered = false;
  const attachedMock = {
    page: {
      mouse: {
        move: (x, y) => {
          hovered = x === 100 && y === 60;
          return Promise.resolve();
        },
      },
      waitForTimeout: () => Promise.resolve(),
    },
    evaluate: async () => ({
      url: 'https://app.test/workspace/agents',
      visible_controls: [
        { tag: 'button', role: 'button', label: '创建智能体', selector: '#btn-create', source: 'semantic', in_shadow: false },
        ...(hovered
          ? [
            { tag: 'button', role: 'button', label: '发布', selector: '.card .pub', source: 'semantic', in_shadow: false },
            { tag: 'button', role: 'button', label: '停用', selector: '.card .stop', source: 'semantic', in_shadow: false },
          ]
          : []),
      ],
      hover_candidates: [],
      hover_containers: [{ selector: '.card', x: 100, y: 60, label: '智能体卡片' }],
      file_inputs: [{ accept: '.pdf', multiple: false, selector: '#doc-file', in_shadow: false }],
      tabs_and_menus: [],
      dialogs: [],
      iframes: [],
      shadow_roots: 0,
    }),
  };

  const discovered = await discoverPageControls(attachedMock);
  assert.equal(discovered.url, 'https://app.test/workspace/agents');
  assert.equal(Array.isArray(discovered.required_playbooks), true);
  assert.equal(discovered.summary.playbook_count, discovered.required_playbooks.length);
  assert.deepEqual(discovered.required_playbooks.map((pb) => pb.id), [
    'file_upload_matrix',
    'hover_and_full_lifecycle',
  ]);

  // Design satisfies basic 3-level structure (100% scenario_coverage), so without playbooks it passes
  const shallowThreeLevelRaw = {
    features: [
      {
        id: 'F01',
        module: '智能体',
        name: '创建与上传',
        kind: 'action',
        controls: ['创建智能体', '上传'],
        scenarios: [
          { id: 'F01-S1', type: '成功', name: '创建草稿并上传单个PDF' },
          { id: 'F01-S2', type: '失败', name: '名称为空创建失败' },
        ],
      },
    ],
    cases: [
      { id: 'TC-01', scenario: 'F01-S1', title: '创建智能体草稿并上传合法PDF', steps: ['创建草稿并上传 a.pdf 预览'], expected: ['保存草稿成功'] },
      { id: 'TC-02', scenario: 'F01-S2', title: '名称留空创建失败', steps: ['留空点击创建'], expected: ['提示必填'] },
    ],
    out_of_scope: [],
  };

  const normalized = coverage.normalizeDesign(shallowThreeLevelRaw, { strictStructure: true });
  const baselineReport = coverage.evaluate(normalized);
  assert.equal(baselineReport.passed, true);
  assert.equal('playbook_coverage' in baselineReport, false);

  // Passing options.discoveredPlaybooks catches both shallow upload (<3 cases) and draft-only lifecycle
  const auditedViaOption = coverage.evaluate(normalized, {
    discoveredPlaybooks: discovered.required_playbooks,
  });
  assert.equal(auditedViaOption.passed, false);
  assert.equal(auditedViaOption.playbook_coverage.ok, false);
  assert.equal(auditedViaOption.playbook_coverage.total_playbooks, 2);
  assert.ok(auditedViaOption.warnings.some((w) => w.includes('file_upload_matrix')));
  assert.ok(auditedViaOption.warnings.some((w) => w.includes('hover_and_full_lifecycle')));

  // Passing rawDesign.discovered_playbooks directly to evaluate() also works and passes when exempted/covered
  const rawWithPlaybooks = {
    ...shallowThreeLevelRaw,
    discovered_playbooks: discovered.required_playbooks,
    out_of_scope: [
      { target: 'file_upload_matrix', reason: '上传组件由独立专项覆盖' },
      { target: 'hover_and_full_lifecycle', reason: '本期仅验证创建弹窗表单校验' },
    ],
  };
  const auditedViaRawProp = coverage.evaluate(rawWithPlaybooks);
  assert.equal(auditedViaRawProp.passed, true, JSON.stringify(auditedViaRawProp.warnings));
  assert.equal(auditedViaRawProp.playbook_coverage.ok, true);
  assert.equal(auditedViaRawProp.playbook_coverage.satisfied_playbooks, 2);
});
