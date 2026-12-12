// Deterministic control-to-playbook synthesis and deep test design quality audit.
// Maps discovered main-content/dialog/drawer DOM controls into mandatory test playbooks
// (ignoring in_global_nav: true chrome) and flags shallow single-happy-path designs.

import { generateDeterministicScenarios } from './design/generator.mjs';
import { validateDesign } from './design/validator.mjs';

const GLOBAL_NAV_SELECTOR_HINT_RE = /(?:^|[\s>+~])(?:nav|aside)(?:$|[\s>+~.:#[])|\.(?:ant-layout-sider|el-aside|global-sider)\b|\[role=["']?navigation["']?\]/i;
const UPLOAD_CTRL_RE = /(?:上传|选择文件|导入文件|导入附件|添加附件|附件上传|上传附件|上传文件|点击上传|拖拽.*上传|upload|choose\s*file|select\s*file|file[-_]?picker|attach(?:ment)?)/i;
const SEARCH_ONLY_RE = /(?:^(?:搜索|查询|检索|筛选|过滤|search|filter)\b|搜索关键词|请输入.*(?:搜索|查询|关键词)|search\s*(?:input|box|keyword))/i;
const SEARCH_CTRL_RE = /(?:搜索|查询|检索|筛选|过滤|关键词|search|filter|keyword)/i;
const FORM_FIELD_TAG_SET = new Set(['input', 'textarea', 'select']);
const FORM_FIELD_ROLE_SET = new Set(['input', 'textbox', 'textarea', 'select', 'combobox', 'listbox', 'spinbutton']);
const NON_TEXT_INPUT_ROLES = new Set(['checkbox', 'radio', 'switch', 'button', 'tab', 'menuitem', 'link', 'slider']);
const FORM_FIELD_HINT_RE = /(?:请输入|请选择|填写|文本框|输入框|下拉框|下拉选择|文本域|input|textarea|select|combobox)/i;
const FORM_SUBMIT_RE = /(?:提交|保存|确定|确认|完成|立即创建|创建|新建|添加|新增|修改|更新|下一步|注册|登录|应用|submit|save|confirm|ok\b|apply|create|update)/i;
const TAB_OR_MENU_RE = /(?:版本|\bv\d+(?:\.\d+)+\b|更多|操作菜单|下拉菜单|\.\.\.|…|⋯|⋮|\btab\b|\bmenu\b)/i;
const LIFECYCLE_CTRL_RE = /(?:创建|新建|新增|配置|编排|参数设置|发布|上架|启用|激活|停用|禁用|下架|归档|上线|下线|撤回|create|configure|publish|unpublish|enable|disable|activate|deactivate)/i;
const DELETE_CTRL_RE = /(?:删除|移除记录|移除成员|移除项|移除数据|彻底删除|批量删除|销毁|作废|\bdelete\b|remove[-_\s]*(?:item|record|row|agent|entry|member|data)|\bdel[-_]?btn\b)/i;
const ATTACHMENT_REMOVE_ONLY_RE = /(?:移除附件|删除附件|移除文件|移除已选|取消上传|remove[-_\s]*(?:attachment|file))/i;

const BLANKET_OOS_RE = /^(?:\*|all|全部|所有|全部功能|所有功能|全部用例|none|n\/a)$/i;
const LOGIN_PRECONDITION_OOS_RE = /^(?:登录|账号登录|用户登录|login|sign\s*in)$/i;

const PLAYBOOK_OOS_ALIASES = Object.freeze({
  file_upload_matrix: ['file_upload_matrix', 'file_upload', '文件上传', '附件上传', '上传文件', '上传组件'],
  form_input_validation: ['form_input_validation', 'form_validation', '表单校验', '表单输入校验', '输入校验'],
  tabs_and_search_filter: ['tabs_and_search_filter', 'navigation_and_filter', 'tab切换与搜索', '页签与搜索过滤'],
  hover_and_full_lifecycle: ['hover_and_full_lifecycle', 'entity_lifecycle', '悬停与全生命周期', '全生命周期闭环'],
  safe_delete_confirmation: ['safe_delete_confirmation', 'data_safety', '删除二次确认', '安全删除'],
});

const SCENARIO_OOS_ALIASES = Object.freeze({
  valid_file_upload: ['valid_file_upload', '正常上传', '支持格式上传'],
  invalid_format_rejected: ['invalid_format_rejected', '不支持后缀', '非法格式上传', '文件格式拦截'],
  boundary_empty_or_oversize: ['boundary_empty_or_oversize', '空文件上传', '0字节文件', '文件体积超限', '上传数量超限'],
  remove_attachment: ['remove_attachment', '移除附件', '删除附件'],
  normal_submit_with_dynamic_var: ['normal_submit_with_dynamic_var', '动态变量提交', '唯一字段动态变量'],
  required_empty_check: ['required_empty_check', '必填留空', '必填项校验', '纯空格校验'],
  boundary_or_format_check: ['boundary_or_format_check', '长度边界校验', '超长字符校验', '格式非法校验'],
  tab_switch_effect: ['tab_switch_effect', 'tab切换', '页签切换', '版本tab'],
  search_match_and_clear_restore: ['search_match_and_clear_restore', '搜索过滤', '搜索与清空恢复', '搜索框'],
  hover_action_trigger: ['hover_action_trigger', '悬停操作', '卡片悬停', '悬浮隐藏按钮', 'hover操作'],
  downstream_config_and_publish: ['downstream_config_and_publish', '下游配置与发布', '配置并发布', '发布上架'],
  state_toggle_cycle: ['state_toggle_cycle', '状态往返', '启用停用切换', '上下架切换', '停用', '下架'],
  delete_cancel_keeps_data: ['delete_cancel_keeps_data', '取消删除', '删除取消保留数据'],
  delete_dedicated_item_only: ['delete_dedicated_item_only', '确认删除专用数据', '单条测试数据删除'],
});

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function flattenText(value) {
  if (Array.isArray(value)) return value.map((item) => flattenText(item)).filter(Boolean).join(' ');
  if (isRecord(value)) return Object.values(value).map((item) => flattenText(item)).filter(Boolean).join(' ');
  return cleanText(value);
}

function describeControl(ctrl) {
  const label = cleanText(ctrl?.label || ctrl?.name || ctrl?.title);
  const selector = cleanText(ctrl?.selector);
  const role = cleanText(ctrl?.role || ctrl?.tag);
  if (label) return label;
  if (selector) return role ? `${role}(${selector})` : selector;
  return role || 'control';
}

function uniqueStrings(items, limit = 12) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const text = cleanText(raw);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function isGlobalNavControl(ctrl) {
  if (!isRecord(ctrl)) return false;
  if (ctrl.in_global_nav === true) return true;
  if (ctrl.in_global_nav === false) return false;
  const selector = cleanText(ctrl.selector);
  return Boolean(selector) && GLOBAL_NAV_SELECTOR_HINT_RE.test(selector);
}

function filterBusinessControls(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => isRecord(item) && !isGlobalNavControl(item));
}

function collectAllControls(discovery) {
  const buckets = [
    discovery?.visible_controls,
    discovery?.hover_revealed,
    discovery?.hover_candidates,
    discovery?.tabs_and_menus,
    discovery?.dialogs,
  ];
  const out = [];
  for (const list of buckets) {
    for (const item of filterBusinessControls(list)) {
      out.push(item);
    }
  }
  return out;
}

function controlSearchBlob(ctrl) {
  return `${cleanText(ctrl?.label)} ${cleanText(ctrl?.name)} ${cleanText(ctrl?.title)} ${cleanText(ctrl?.selector)}`;
}

function isPureSearchField(ctrl) {
  const role = cleanText(ctrl?.role).toLowerCase();
  if (role === 'searchbox') return true;
  const blob = controlSearchBlob(ctrl);
  return SEARCH_ONLY_RE.test(blob);
}

function isFormFieldControl(ctrl) {
  const tag = cleanText(ctrl?.tag).toLowerCase();
  const role = cleanText(ctrl?.role).toLowerCase();
  if (NON_TEXT_INPUT_ROLES.has(role)) return false;
  if (isPureSearchField(ctrl)) return false;
  if (FORM_FIELD_TAG_SET.has(tag) || FORM_FIELD_ROLE_SET.has(role)) return true;
  return FORM_FIELD_HINT_RE.test(controlSearchBlob(ctrl));
}

function isFormSubmitControl(ctrl) {
  const tag = cleanText(ctrl?.tag).toLowerCase();
  const role = cleanText(ctrl?.role).toLowerCase();
  if (tag === 'textarea' || tag === 'select' || role === 'textbox' || role === 'searchbox') return false;
  const label = cleanText(ctrl?.label || ctrl?.name);
  const selector = cleanText(ctrl?.selector);
  return FORM_SUBMIT_RE.test(label) || FORM_SUBMIT_RE.test(selector);
}

function buildFileUploadPlaybook(fileInputs, allControls) {
  const uploadButtons = allControls.filter((ctrl) => UPLOAD_CTRL_RE.test(controlSearchBlob(ctrl)));
  if (fileInputs.length === 0 && uploadButtons.length === 0) return null;

  const rawAccepts = [];
  let allowMultiple = fileInputs.length > 1;
  const fileDescriptors = [];

  for (const input of fileInputs) {
    if (!isRecord(input)) continue;
    const accept = cleanText(input.accept || '*');
    if (accept && accept !== '*' && accept !== '*/*') rawAccepts.push(accept);
    if (input.multiple) allowMultiple = true;
    const selector = cleanText(input.selector) || 'input[type="file"]';
    fileDescriptors.push(`${selector}(accept=${accept || '*'}, multiple=${Boolean(input.multiple)})`);
  }

  for (const btn of uploadButtons) {
    if (/批量上传|多文件|multiple/i.test(controlSearchBlob(btn))) allowMultiple = true;
  }

  const acceptSummary = uniqueStrings(rawAccepts).join(', ');
  const hasSpecificAccept = Boolean(acceptSummary);
  const triggerControls = uniqueStrings([
    ...fileDescriptors,
    ...uploadButtons.map(describeControl),
  ]);

  return {
    id: 'file_upload_matrix',
    category: 'file_upload',
    trigger_controls: triggerControls,
    required_scenarios: [
      {
        id: 'valid_file_upload',
        type: '正常',
        name: hasSpecificAccept
          ? `支持格式（${acceptSummary}）${allowMultiple ? '单/多文件' : ''}正常上传预览`
          : `支持格式文件${allowMultiple ? '单/多文件' : ''}正常上传预览`,
        description: hasSpecificAccept
          ? `上传符合 accept="${acceptSummary}" 的合法文件${allowMultiple ? '（含多选上传）' : ''}，验证上传成功与文件列表/预览展示`
          : '上传受支持格式的合法文件，验证上传成功与预览/附件列表回显',
      },
      {
        id: 'invalid_format_rejected',
        type: '无效',
        name: hasSpecificAccept
          ? `不支持后缀（非 ${acceptSummary}）拦截提示`
          : '不支持文件后缀拦截提示',
        description: hasSpecificAccept
          ? `上传不在 ${acceptSummary} 白名单内的后缀文件，验证前端或接口拦截并给出明确格式错误提示`
          : '上传不受支持或高危后缀文件（如 .exe/.bat 或非法扩展名），验证拦截与错误提示',
      },
      {
        id: 'boundary_empty_or_oversize',
        type: '边界',
        name: allowMultiple
          ? '0字节空文件或单文件体积/多文件数量超限拦截'
          : '0字节空文件或文件体积超限拦截',
        description: allowMultiple
          ? '上传 0 字节空文件、超出体积上限文件或超出 multiple 数量上限的批量文件，验证边界拦截提示'
          : '上传 0 字节空文件或超出大小上限的文件（multiple=false 单文件限制），验证边界拦截提示',
      },
      {
        id: 'remove_attachment',
        type: '正常',
        name: allowMultiple
          ? '移除已选附件及多附件混合提交'
          : '移除已选附件及重新选择提交',
        description: allowMultiple
          ? '选择多个文件后移除其中部分附件，验证附件列表同步移除且剩余合法附件可正常混合提交'
          : '上传或选择附件后点击移除/清空，验证附件状态归零且重新选入合法附件后可正常提交',
      },
    ],
    anti_shallow_rule: '严禁仅写 1 条正向上传用例草率结案；必须展开合法格式上传预览、非法后缀拦截、0字节/超限边界及移除附件至少 3 个独立上传维度（不测项须显式写入 out_of_scope）。',
  };
}

function buildFormValidationPlaybook(allControls) {
  const formFields = allControls.filter(isFormFieldControl);
  const submitControls = allControls.filter(isFormSubmitControl);
  if (formFields.length === 0 || submitControls.length === 0) return null;

  const triggerControls = uniqueStrings([
    ...formFields.map(describeControl),
    ...submitControls.map(describeControl),
  ]);

  return {
    id: 'form_input_validation',
    category: 'form_validation',
    trigger_controls: triggerControls,
    required_scenarios: [
      {
        id: 'normal_submit_with_dynamic_var',
        type: '正常',
        name: '唯一字段使用 {{timestamp}}/{{random}} 动态变量正常提交',
        description: '填写合法表单数据，名称/编码等唯一性字段必须使用 {{timestamp}} 或 {{random}} 动态变量防重名冲突，验证保存/提交成功',
      },
      {
        id: 'required_empty_check',
        type: '无效',
        name: '必填项留空或纯空格提交拦截',
        description: '必填输入框/下拉框留空或仅输入纯空格后点击提交/保存/确定，验证必填校验提示与请求拦截',
      },
      {
        id: 'boundary_or_format_check',
        type: '边界',
        name: '超长字符或非法格式输入拦截',
        description: '输入超出最大长度限制的字符或不符合格式约束的内容，验证长度截断/报错或格式非法拦截',
      },
    ],
    anti_shallow_rule: '表单校验禁止只测静态写死的正向提交；唯一标识字段必须注入 {{timestamp}}/{{random}}，并完整覆盖必填留空/纯空格与超长/格式非法边界。',
  };
}

function buildTabsAndSearchPlaybook(tabsAndMenus, allControls) {
  const tabControls = [
    ...tabsAndMenus,
    ...allControls.filter((ctrl) => {
      const role = cleanText(ctrl?.role).toLowerCase();
      return role === 'tab' || role === 'menuitem' || TAB_OR_MENU_RE.test(controlSearchBlob(ctrl));
    }),
  ];
  const searchControls = allControls.filter((ctrl) => {
    const role = cleanText(ctrl?.role).toLowerCase();
    return role === 'searchbox' || SEARCH_CTRL_RE.test(controlSearchBlob(ctrl));
  });

  if (tabControls.length === 0 && searchControls.length === 0) return null;

  const triggerControls = uniqueStrings([
    ...tabControls.map(describeControl),
    ...searchControls.map(describeControl),
  ]);

  return {
    id: 'tabs_and_search_filter',
    category: 'navigation_and_filter',
    trigger_controls: triggerControls,
    required_scenarios: [
      {
        id: 'tab_switch_effect',
        type: '选项',
        name: '切换各 Tab / 版本页签 / 更多菜单验证内容联动',
        description: '依次切换页面各 Tab 页签、版本视图或展开更多操作菜单，验证列表/面板内容随激活态同步刷新',
      },
      {
        id: 'search_match_and_clear_restore',
        type: '正常',
        name: '关键词搜索过滤匹配与清空恢复原列表',
        description: '输入关键词触发精确/模糊过滤并验证结果匹配，随后清空搜索条件验证完整原列表恢复',
      },
    ],
    anti_shallow_rule: '导航与检索禁止只点一下不验数据联动；Tab 切换必须验证面板/列表内容变化，搜索过滤必须包含清空后恢复原列表闭环。',
  };
}

function buildHoverLifecyclePlaybook(hoverRevealed, hoverCandidates, allControls) {
  const lifecycleControls = allControls.filter((ctrl) => LIFECYCLE_CTRL_RE.test(controlSearchBlob(ctrl)));
  if (hoverRevealed.length === 0 && hoverCandidates.length === 0 && lifecycleControls.length === 0) {
    return null;
  }

  const triggerControls = uniqueStrings([
    ...hoverRevealed.map(describeControl),
    ...hoverCandidates.map(describeControl),
    ...lifecycleControls.map(describeControl),
  ]);

  return {
    id: 'hover_and_full_lifecycle',
    category: 'entity_lifecycle',
    trigger_controls: triggerControls,
    required_scenarios: [
      {
        id: 'hover_action_trigger',
        type: '正常',
        name: '悬停卡片/行触发隐藏操作按钮',
        description: '鼠标悬停列表卡片或表格行，触发并操作浮现的编辑/配置/发布/停用/更多等隐藏控件',
      },
      {
        id: 'downstream_config_and_publish',
        type: '正常',
        name: '创建后穿透进入配置页保存并完成发布/上架',
        description: '创建实体后严禁停留在草稿态结案，必须继续进入下游配置页完成关键参数保存并执行发布/上架',
      },
      {
        id: 'state_toggle_cycle',
        type: '开启',
        name: '发布/启用 ↔ 停用/下架状态往返核验',
        description: '对已发布/已启用实体执行停用/下架，再重新启用/上架，核验状态标签与可执行操作往返一致',
      },
    ],
    anti_shallow_rule: '严禁创建后停留在草稿态结案或遗漏卡片/行悬停隐藏操作；必须穿透覆盖下游配置保存、发布/上架及启用↔停用/下架完整状态机闭环。',
  };
}

function buildSafeDeletePlaybook(allControls) {
  const deleteControls = allControls.filter((ctrl) => {
    const blob = controlSearchBlob(ctrl);
    if (!blob || ATTACHMENT_REMOVE_ONLY_RE.test(blob)) return false;
    return DELETE_CTRL_RE.test(blob);
  });
  if (deleteControls.length === 0) return null;

  return {
    id: 'safe_delete_confirmation',
    category: 'data_safety',
    trigger_controls: uniqueStrings(deleteControls.map(describeControl)),
    required_scenarios: [
      {
        id: 'delete_cancel_keeps_data',
        type: '关闭',
        name: '删除二次确认弹窗点击取消保留原数据',
        description: '点击删除/移除触发确认弹窗后选择取消或关闭，核验目标记录仍保留在列表中未被删除',
      },
      {
        id: 'delete_dedicated_item_only',
        type: '正常',
        name: '仅删除专门新建的单条待删测试数据',
        description: '确认删除仅针对专门为测删除而独立准备的单条测试记录，严禁在收尾批量回删主流程业务测试数据',
      },
    ],
    anti_shallow_rule: '删除操作严禁直接删主流程业务资产或收尾批量清库；必须先测取消弹窗数据不变，再仅对独立新建的专用待删单条数据执行确认删除。',
  };
}

function matchDeterministicScenariosForPlaybook(playbookId, scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) return [];
  if (playbookId === 'file_upload_matrix') {
    return scenarios.filter((sc) => /^file_/i.test(cleanText(sc.partition_key)) || /file/i.test(cleanText(sc.feature_id)));
  }
  if (playbookId === 'form_input_validation') {
    return scenarios.filter((sc) => (
      (sc.method === 'boundary' || sc.method === 'equivalence' || sc.method === 'decision_table')
      && !/^file_/i.test(cleanText(sc.partition_key))
    ));
  }
  if (playbookId === 'tabs_and_search_filter') {
    return scenarios.filter((sc) => sc.method === 'pairwise' || SEARCH_CTRL_RE.test(cleanText(sc.feature_id)));
  }
  if (playbookId === 'hover_and_full_lifecycle') {
    return scenarios.filter((sc) => sc.method === 'state_transition');
  }
  if (playbookId === 'safe_delete_confirmation') {
    return scenarios.filter((sc) => DELETE_CTRL_RE.test(`${cleanText(sc.feature_id)} ${cleanText(sc.title)}`));
  }
  return [];
}

export function synthesizePlaybooks(discovery = {}, options = {}) {
  const safe = isRecord(discovery) ? discovery : {};
  // Ignore global portal navigation chrome (in_global_nav: true) so only current-page main/modal/drawer controls trigger playbooks.
  const fileInputs = filterBusinessControls(safe.file_inputs);
  const tabsAndMenus = filterBusinessControls(safe.tabs_and_menus);
  const hoverRevealed = filterBusinessControls(safe.hover_revealed);
  const hoverCandidates = filterBusinessControls(safe.hover_candidates);
  const allControls = collectAllControls(safe);

  const deterministic = generateDeterministicScenarios(safe, options);
  const unknownBounds = deterministic.notes.filter((note) => note?.code === 'unknown_bound');

  const candidates = [
    buildFileUploadPlaybook(fileInputs, allControls),
    buildFormValidationPlaybook(allControls),
    buildTabsAndSearchPlaybook(tabsAndMenus, allControls),
    buildHoverLifecyclePlaybook(hoverRevealed, hoverCandidates, allControls),
    buildSafeDeletePlaybook(allControls),
  ].filter(Boolean);

  return candidates.map((pb) => {
    const matched = matchDeterministicScenariosForPlaybook(pb.id, deterministic.scenarios);
    return {
      ...pb,
      deterministic_scenarios: matched,
      ...(unknownBounds.length > 0 ? { unknown_bounds: unknownBounds } : {}),
    };
  });
}

export function synthesizeDeterministicDesign(discovery = {}, options = {}) {
  const safe = isRecord(discovery) ? discovery : {};
  const playbooks = synthesizePlaybooks(safe, options);
  const deterministic = generateDeterministicScenarios(safe, options);
  return {
    playbooks,
    ...deterministic,
  };
}

function extractValidOutOfScope(rawList) {
  if (!Array.isArray(rawList)) return [];
  const entries = [];
  for (const item of rawList) {
    let target = '';
    let reason = '';
    if (typeof item === 'string') {
      target = cleanText(item);
      reason = 'explicit';
    } else if (isRecord(item)) {
      target = cleanText(item.target ?? item.name ?? item.id);
      reason = cleanText(item.reason ?? 'explicit');
    }
    if (!target || BLANKET_OOS_RE.test(target) || LOGIN_PRECONDITION_OOS_RE.test(target)) continue;
    entries.push({ target: target.toLowerCase(), reason });
  }
  return entries;
}

function isExemptedByOutOfScope(outOfScope, tokens) {
  if (!outOfScope.length) return false;
  const normalizedTokens = tokens.map((tok) => cleanText(tok).toLowerCase()).filter(Boolean);
  for (const entry of outOfScope) {
    const target = entry.target;
    for (const tok of normalizedTokens) {
      if (tok === target) return true;
      if (target.length >= 2 && tok.length >= 2 && (tok.includes(target) || target.includes(tok))) {
        return true;
      }
    }
  }
  return false;
}

function buildCaseRecords(design) {
  const features = Array.isArray(design?.features) ? design.features : [];
  const cases = Array.isArray(design?.cases) ? design.cases : [];
  const scenarioLookup = new Map();

  for (const feat of features) {
    if (!isRecord(feat) || !Array.isArray(feat.scenarios)) continue;
    for (const sc of feat.scenarios) {
      if (!isRecord(sc) || !sc.id) continue;
      scenarioLookup.set(cleanText(sc.id), { feature: feat, scenario: sc });
    }
  }

  return cases.filter(isRecord).map((item, idx) => {
    const rawRefs = item.covers ?? item.scenario ?? item.scenario_id ?? item.scenarios;
    const scenarioIds = Array.isArray(rawRefs)
      ? rawRefs.map((v) => cleanText(v)).filter(Boolean)
      : (cleanText(rawRefs) ? [cleanText(rawRefs)] : []);
    const linked = scenarioIds.map((sid) => scenarioLookup.get(sid)).filter(Boolean);

    const caseOwnText = [
      item.id,
      item.module,
      item.title,
      item.type,
      item.preconditions,
      flattenText(item.steps),
      flattenText(item.expected),
      item.note,
      item.remarks,
    ].map(cleanText).filter(Boolean).join(' ');

    const linkedText = linked.map(({ feature, scenario }) => [
      feature.id,
      feature.module,
      feature.name,
      feature.kind,
      flattenText(feature.controls),
      feature.rules,
      scenario.id,
      scenario.type,
      scenario.raw_type,
      scenario.name,
      scenario.option,
    ].map(cleanText).filter(Boolean).join(' ')).join(' ');

    const scenarioTypes = uniqueStrings([
      item.scenario_type,
      ...linked.map(({ scenario }) => scenario.type ?? scenario.kind),
    ]);

    return {
      id: cleanText(item.id || `TC-${idx + 1}`),
      title: cleanText(item.title),
      ownText: caseOwnText,
      fullText: `${caseOwnText} ${linkedText}`.trim(),
      scenarioTypes,
    };
  });
}

const UPLOAD_CASE_RE = /(?:上传|附件|选择文件|导入文件|文件格式|文件后缀|扩展名|0\s*字节|零字节|空文件|体积超限|大小超限|超大文件|数量超限|移除附件|删除附件|移除已选|upload|file\s*input|attachment|\.(?:png|jpg|jpeg|gif|webp|pdf|doc|docx|xls|xlsx|csv|txt|zip|exe|bat|sh)\b)/i;
const UPLOAD_INVALID_FORMAT_RE = /(?:valid_file_upload_never_match|invalid_format_rejected|不支持.*(?:格式|后缀|扩展名|类型|文件)|非法(?:格式|后缀|扩展名|文件|类型)|错误(?:格式|后缀|扩展名|类型)|非允许(?:格式|后缀)|非白名单|后缀.*(?:拦截|拒绝|报错|错误|提示|不支持)|格式.*(?:拦截|拒绝|报错|错误|不符|不支持)|invalid\s*(?:format|file\s*type|extension)|unsupported\s*(?:format|file|extension)|\.(?:exe|bat|sh|cmd|dll)\b)/i;
const UPLOAD_BOUNDARY_RE = /(?:boundary_empty_or_oversize|0\s*字节|零字节|空文件|内容为空.*文件|体积超限|大小超限|文件过大|超大文件|超过.*(?:\d+\s*(?:mb|kb|gb|b|m\b)|上限|限制|大小|数量)|数量超限|超出数量|最多上传|批量上限|empty\s*file|0[-_\s]*byte|oversize|too\s*large|size\s*limit|count\s*limit|max\s*files)/i;
const UPLOAD_REMOVE_RE = /(?:remove_attachment|(?:移除|删除|取消|清空).*(?:附件|已选文件|已上传|上传文件)|(?:附件|已选文件|上传文件).*(?:移除|删除|清空)|混合提交|重新选择文件|替换已选文件|remove\s*(?:attachment|selected\s*file)|delete\s*attachment)/i;
const UPLOAD_POSITIVE_RE = /(?:valid_file_upload|正常上传|成功上传|上传成功|预览|附件回显|文件列表显示|合法文件|支持格式|有效文件|upload\s*success|preview)/i;
const PURE_NEGATIVE_HINT_RE = /(?:不支持|非法|超限|过大|0\s*字节|空文件|拦截|拒绝|失败|报错)/i;

const DYNAMIC_VAR_RE = /(?:\{\{\s*(?:timestamp|random|rand|uuid|now|unique|seq)[^}]*\}\}|\$\{\s*(?:timestamp|random|rand|Date\.now)[^}]*\}|normal_submit_with_dynamic_var|动态变量|时间戳后缀|随机后缀)/i;
const FORM_ACTION_RE = /(?:提交|保存|确定|确认|创建|新建|新增|修改|更新|输入|填写|submit|save|create|fill)/i;
const REQUIRED_EMPTY_RE = /(?:required_empty_check|必填.*(?:留空|为空|未填|不填|空值|拦截|校验|提示)|(?:留空|为空|不填|未填写|纯空格|全空格|空白字符).*(?:提交|保存|确定|创建|拦截|校验|提示|禁用)|required.*empty|empty.*required|whitespace\s*only|blank\s*field)/i;
const FORM_BOUNDARY_FORMAT_RE = /(?:boundary_or_format_check|超长|最大长度|字符上限|长度限制|字数超限|边界长度|超过\s*\d+\s*个?字符?|特殊字符|非法字符|格式(?:非法|错误|不正确|不合法|校验|拦截)|邮箱格式|手机(?:号)?格式|正则校验|max\s*length|too\s*long|invalid\s*format|special\s*characters?)/i;

const TAB_SWITCH_RE = /(?:tab_switch_effect|切换.*(?:tab|标签|页签|版本|视图|状态页签|菜单)|(?:tab|标签页|页签|版本\s*v?\d|更多菜单|操作菜单).*(?:切换|联动|刷新|筛选|内容|展示|展开)|switch\s*tab|tab\s*switch)/i;
const SEARCH_FILTER_RE = /(?:search_match_and_clear_restore|搜索|查询|检索|筛选|过滤|关键词|search|filter)/i;
const SEARCH_CLEAR_RESTORE_RE = /(?:search_match_and_clear_restore|清空|清除|重置|恢复|还原|删除关键词|clear|reset|restore)/i;

const HOVER_ACTION_RE = /(?:hover_action_trigger|悬停|悬浮|鼠标移[入到上]|移入卡片|移入行|隐藏操作|浮现按钮|悬浮菜单|hover|mouseover)/i;
const DRAFT_OR_CREATE_RE = /(?:创建|新建|新增|草稿|draft|create)/i;
const CONFIG_SAVE_RE = /(?:downstream_config_and_publish|配置|编排|提示词|参数设置|保存设置|保存配置|详情设置|工作流配置|configure|config\s*page|save\s*config)/i;
const PUBLISH_ENABLE_RE = /(?:downstream_config_and_publish|发布|上架|上线|正式启用|publish|put\s*on\s*shelf|go\s*live)/i;
const STATE_ON_RE = /(?:state_toggle_cycle|发布|上架|启用|激活|上线|重新上架|重新启用|publish|enable|activate)/i;
const STATE_OFF_RE = /(?:state_toggle_cycle|停用|下架|禁用|归档|下线|撤回|unpublish|disable|deactivate)/i;

const DELETE_WORD_RE = /(?:删除|移除|销毁|作废|delete|remove)/i;
const DELETE_CANCEL_RE = /(?:delete_cancel_keeps_data|(?:取消|关闭弹窗|放弃删除|点取消).*(?:保留|不变|仍在|未删|存在|数据|记录)|(?:删除|移除).*(?:弹窗|确认).*(?:取消|关闭)|(?:取消|放弃).*(?:删除|移除)|cancel.*delete|delete.*cancel)/i;
const DELETE_BAD_CLEANUP_RE = /(?:批量删除全部|回删主流程|删除主流程|清理主流程|收尾.*(?:回删|批量删除|删除全部|清空)|删除刚发布的)/i;
const DELETE_DEDICATED_CONFIRM_RE = /(?:delete_dedicated_item_only|(?:专用|专门|待删|独立新建|单独新建|单条测试).*(?:删除|移除)|(?:确认删除|确定删除|执行删除).*(?:专用|专门|待删|独立|单条|新建))/i;
const DELETE_CONFIRM_GENERIC_RE = /(?:确认删除|确定删除|点击确定.*删除|删除成功|列表.*移除|记录消失|confirm\s*delete)/i;

function matchUploadScenario(scenarioId, caseRecords) {
  const uploadCases = caseRecords.filter((c) => UPLOAD_CASE_RE.test(c.fullText));
  if (scenarioId === 'valid_file_upload') {
    return uploadCases.some((c) => {
      if (c.fullText.includes('valid_file_upload')) return true;
      const hasPositive = UPLOAD_POSITIVE_RE.test(c.fullText)
        || c.scenarioTypes.some((t) => t === '正常' || t === '成功' || t === 'normal' || t === 'success');
      const onlyNegative = PURE_NEGATIVE_HINT_RE.test(c.ownText) && !/预览|上传成功|正常上传|成功上传|混合提交/i.test(c.ownText);
      return hasPositive && !onlyNegative;
    });
  }
  if (scenarioId === 'invalid_format_rejected') {
    return uploadCases.some((c) => UPLOAD_INVALID_FORMAT_RE.test(c.fullText));
  }
  if (scenarioId === 'boundary_empty_or_oversize') {
    return uploadCases.some((c) => UPLOAD_BOUNDARY_RE.test(c.fullText));
  }
  if (scenarioId === 'remove_attachment') {
    return uploadCases.some((c) => UPLOAD_REMOVE_RE.test(c.fullText));
  }
  return false;
}

function matchFormScenario(scenarioId, caseRecords) {
  if (scenarioId === 'normal_submit_with_dynamic_var') {
    return caseRecords.some((c) => DYNAMIC_VAR_RE.test(c.fullText) && FORM_ACTION_RE.test(c.fullText));
  }
  if (scenarioId === 'required_empty_check') {
    return caseRecords.some((c) => REQUIRED_EMPTY_RE.test(c.fullText));
  }
  if (scenarioId === 'boundary_or_format_check') {
    return caseRecords.some((c) => FORM_BOUNDARY_FORMAT_RE.test(c.fullText));
  }
  return false;
}

function matchTabsSearchScenario(scenarioId, caseRecords) {
  if (scenarioId === 'tab_switch_effect') {
    return caseRecords.some((c) => TAB_SWITCH_RE.test(c.fullText));
  }
  if (scenarioId === 'search_match_and_clear_restore') {
    const singleCombined = caseRecords.some(
      (c) => SEARCH_FILTER_RE.test(c.fullText) && SEARCH_CLEAR_RESTORE_RE.test(c.fullText),
    );
    if (singleCombined) return true;
    const hasSearch = caseRecords.some((c) => SEARCH_FILTER_RE.test(c.ownText));
    const hasClear = caseRecords.some(
      (c) => SEARCH_FILTER_RE.test(c.fullText) && SEARCH_CLEAR_RESTORE_RE.test(c.ownText),
    );
    return hasSearch && hasClear;
  }
  return false;
}

function matchHoverLifecycleScenario(scenarioId, caseRecords, outOfScope) {
  if (scenarioId === 'hover_action_trigger') {
    return caseRecords.some((c) => HOVER_ACTION_RE.test(c.fullText));
  }
  if (scenarioId === 'downstream_config_and_publish') {
    if (caseRecords.some((c) => c.fullText.includes('downstream_config_and_publish'))) return true;
    const hasConfig = caseRecords.some((c) => CONFIG_SAVE_RE.test(c.fullText))
      || isExemptedByOutOfScope(outOfScope, ['配置页', '下游配置']);
    const hasPublish = caseRecords.some((c) => PUBLISH_ENABLE_RE.test(c.fullText));
    return hasConfig && hasPublish;
  }
  if (scenarioId === 'state_toggle_cycle') {
    if (caseRecords.some((c) => c.fullText.includes('state_toggle_cycle'))) return true;
    const hasOn = caseRecords.some((c) => STATE_ON_RE.test(c.fullText));
    const hasOff = caseRecords.some((c) => STATE_OFF_RE.test(c.fullText));
    return hasOn && hasOff;
  }
  return false;
}

function matchSafeDeleteScenario(scenarioId, caseRecords) {
  const deleteCases = caseRecords.filter(
    (c) => DELETE_WORD_RE.test(c.fullText) && !ATTACHMENT_REMOVE_ONLY_RE.test(c.ownText),
  );
  if (scenarioId === 'delete_cancel_keeps_data') {
    return deleteCases.some((c) => DELETE_CANCEL_RE.test(c.fullText));
  }
  if (scenarioId === 'delete_dedicated_item_only') {
    if (deleteCases.some((c) => DELETE_BAD_CLEANUP_RE.test(c.fullText))) return false;
    return deleteCases.some(
      (c) => DELETE_DEDICATED_CONFIRM_RE.test(c.fullText) || DELETE_CONFIRM_GENERIC_RE.test(c.ownText),
    );
  }
  return false;
}

function isScenarioCoveredByCases(playbookId, scenarioId, caseRecords, outOfScope) {
  if (playbookId === 'file_upload_matrix') {
    return matchUploadScenario(scenarioId, caseRecords);
  }
  if (playbookId === 'form_input_validation') {
    return matchFormScenario(scenarioId, caseRecords);
  }
  if (playbookId === 'tabs_and_search_filter') {
    return matchTabsSearchScenario(scenarioId, caseRecords);
  }
  if (playbookId === 'hover_and_full_lifecycle') {
    return matchHoverLifecycleScenario(scenarioId, caseRecords, outOfScope);
  }
  if (playbookId === 'safe_delete_confirmation') {
    return matchSafeDeleteScenario(scenarioId, caseRecords);
  }
  return caseRecords.some((c) => c.fullText.toLowerCase().includes(String(scenarioId).toLowerCase()));
}

function buildPlaybookWarning(playbook, missingScenarios, caseRecords, outOfScope) {
  const missingText = missingScenarios.map((sc) => `${sc.id}（${sc.name}）`).join('、');

  if (playbook.id === 'file_upload_matrix') {
    const uploadCases = caseRecords.filter((c) => UPLOAD_CASE_RE.test(c.fullText));
    const exemptedCount = (playbook.required_scenarios || []).filter((sc) => (
      isExemptedByOutOfScope(outOfScope, [sc.id, sc.name, ...(SCENARIO_OOS_ALIASES[sc.id] || [])])
    )).length;
    if (uploadCases.length + exemptedCount < 3) {
      const detail = missingText ? `；缺失上传边界维度：${missingText}` : '；请将正常上传、非法后缀拦截、0字节/超限边界、移除附件拆分为至少 3 条独立用例';
      return `必测套路 [file_upload_matrix] 浅层漏测告警：当前上传相关用例仅 ${uploadCases.length} 条（要求 >= 3 条独立多维用例且未声明 out_of_scope）${detail}`;
    }
    if (missingScenarios.length > 0) {
      return `必测套路 [file_upload_matrix] 维度未覆盖：缺失 ${missingText}`;
    }
    return null;
  }

  if (playbook.id === 'hover_and_full_lifecycle' && missingScenarios.length > 0) {
    const touchedCreateOrDraft = caseRecords.some((c) => DRAFT_OR_CREATE_RE.test(c.fullText));
    const coveredConfig = caseRecords.some((c) => CONFIG_SAVE_RE.test(c.fullText));
    const coveredPublish = caseRecords.some((c) => PUBLISH_ENABLE_RE.test(c.fullText));
    const coveredDisable = caseRecords.some((c) => STATE_OFF_RE.test(c.fullText));
    if (touchedCreateOrDraft && (!coveredConfig || !coveredPublish || !coveredDisable)) {
      return `必测套路 [hover_and_full_lifecycle] 浅层结案告警：检测到用例仅停留在“创建/草稿”阶段，未完整穿透“配置保存 → 发布/上架 → 悬停触发 → 停用/下架往返”闭环；缺失维度：${missingText}`;
    }
    return `必测套路 [hover_and_full_lifecycle] 生命周期或悬停维度未覆盖：缺失 ${missingText}`;
  }

  if (playbook.id === 'safe_delete_confirmation') {
    const hasBadCleanup = caseRecords.some((c) => DELETE_BAD_CLEANUP_RE.test(c.fullText));
    if (hasBadCleanup) {
      return `必测套路 [safe_delete_confirmation] 数据安全违规告警：检测到收尾批量删除或回删主流程测试数据；仅允许删除独立准备的单条专用测试数据${missingText ? `（未满足维度：${missingText}）` : ''}`;
    }
  }

  if (missingScenarios.length > 0) {
    return `必测套路 [${playbook.id}] 存在漏测维度：缺失 ${missingText}`;
  }
  return null;
}

export function evaluatePlaybookCoverage(design = {}, playbooks = []) {
  const playbookList = Array.isArray(playbooks) ? playbooks.filter(isRecord) : [];
  if (playbookList.length === 0) {
    return {
      ok: true,
      total_playbooks: 0,
      satisfied_playbooks: 0,
      gaps: [],
      warnings: [],
    };
  }

  const outOfScope = extractValidOutOfScope(design?.out_of_scope);
  const caseRecords = buildCaseRecords(design);
  const gaps = [];
  const warnings = [];
  let satisfiedPlaybooks = 0;

  for (const pb of playbookList) {
    const pbTokens = [
      pb.id,
      pb.category,
      ...(PLAYBOOK_OOS_ALIASES[pb.id] || []),
    ];
    const triggerList = Array.isArray(pb.trigger_controls) ? pb.trigger_controls.filter(Boolean) : [];
    const allTriggersExempted = triggerList.length > 0
      && triggerList.every((ctrl) => isExemptedByOutOfScope(outOfScope, [ctrl]));
    if (isExemptedByOutOfScope(outOfScope, pbTokens) || allTriggersExempted) {
      satisfiedPlaybooks += 1;
      continue;
    }

    const scenarios = Array.isArray(pb.required_scenarios) ? pb.required_scenarios : [];
    const missingScenarios = [];

    for (const sc of scenarios) {
      if (!isRecord(sc) || !sc.id) continue;
      const scTokens = [
        sc.id,
        sc.name,
        ...(SCENARIO_OOS_ALIASES[sc.id] || []),
      ];
      if (isExemptedByOutOfScope(outOfScope, scTokens)) continue;
      if (!isScenarioCoveredByCases(pb.id, sc.id, caseRecords, outOfScope)) {
        missingScenarios.push(sc);
      }
    }

    const warning = buildPlaybookWarning(pb, missingScenarios, caseRecords, outOfScope);
    if (warning) {
      warnings.push(warning);
      gaps.push({
        playbook_id: pb.id,
        category: pb.category || '',
        missing_scenarios: missingScenarios.map((sc) => sc.id),
        missing_labels: missingScenarios.map((sc) => `${sc.id}(${sc.name})`),
        reason: warning,
      });
    } else {
      satisfiedPlaybooks += 1;
    }
  }

  return {
    ok: warnings.length === 0,
    total_playbooks: playbookList.length,
    satisfied_playbooks: satisfiedPlaybooks,
    gaps,
    warnings,
  };
}

export function auditDesignAgainstPlaybooks(design = {}, playbooks = [], context = {}) {
  const playbookAudit = evaluatePlaybookCoverage(design, playbooks);
  const designValidation = validateDesign(design, context);
  return {
    ...playbookAudit,
    ok: playbookAudit.ok && designValidation.ok,
    validation: designValidation,
  };
}

export const CRUD_OPS = Object.freeze(['create', 'read', 'update', 'delete']);
export const CRUD_LABELS = Object.freeze({ create: '新增', read: '查询', update: '编辑', delete: '删除' });
const CRUD_CREATE_RE = /(?:新增|新建|创建|添加|\bcreate\b|\badd\b|\bnew\b)/i;
const CRUD_SUBMIT_RE = /(?:保存|更新|修改|确定|确认|提交|完成|应用|创建|新建|新增|添加|save|update|submit|apply|confirm|create|\bok\b)/i;
const CRUD_READ_RE = /(?:搜索|查询|检索|筛选|过滤|关键词|详情|查看|search|filter|query|keyword|detail|\bview\b)/i;
const CRUD_CANCEL_RE = /(?:取消|关闭|返回|放弃|cancel|close|dismiss|\bback\b)/i;
const CRUD_AUTH_RE = /(?:登录|注册|密码|验证码|login|sign\s*in|sign\s*up|password|captcha)/i;
const CRUD_NEGATIVE_RE = /(?:已存在|不能为空|必填|请输入|请选择|失败|错误|非法|不合法|无效|超出|超过|重复|不允许|error|invalid|required|already\s*exists|fail)/i;
const CRUD_WRITE_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'upload']);

function crudStepLabel(step) {
  const locators = Array.isArray(step?.locators) ? step.locators : [];
  return cleanText(locators.map((loc) => `${loc?.name ?? ''} ${loc?.value ?? ''}`).join(' '));
}

const CRUD_TITLE_RES = Object.freeze({
  create: CRUD_CREATE_RE,
  read: /(?:搜索|查询|检索|筛选|过滤|查看|详情|search|filter|query)/i,
  update: /(?:编辑|修改|更新|\bedit\b|\bupdate\b)/i,
  delete: /(?:删除|移除|\bdelete\b|\bremove\b)/i,
});

/**
 * What the title says the case does, accepted only when the recorded flow could have done it. Icon-only buttons and
 * fields named by a placeholder carry no verb, so the actions alone cannot tell a delete or a search from any other click.
 */
function declaredOps(title, flow) {
  const text = cleanText(title);
  if (!text) return [];
  const clicks = flow.filter((item) => item.step.action === 'click' || item.step.action === 'dblclick').length;
  const writes = flow.filter((item) => CRUD_WRITE_ACTIONS.has(item.step.action)).length;
  const possible = { create: writes > 0 && clicks > 0, read: writes + clicks > 0, update: writes > 0 && clicks > 0, delete: clicks > 0 };
  return CRUD_OPS.filter((op) => possible[op] && CRUD_TITLE_RES[op].test(text));
}

/**
 * Classify which create/read/update/delete operations a recorded UI flow really performs.
 * Recorded actions decide; the title only names an operation the flow could have performed. A flow whose assertions
 * expect an error is a negative case and covers nothing.
 */
export function crudProfile(automation, { title = '' } = {}) {
  const rawActions = Array.isArray(automation?.actions) ? automation.actions.filter(isRecord) : [];
  const assertions = [
    ...rawActions.filter((step) => Object.hasOwn(step, 'assertion')),
    ...(Array.isArray(automation?.assertions) ? automation.assertions.filter(isRecord) : []),
  ];
  const flow = rawActions
    .filter((step) => typeof step.action === 'string')
    .map((step, index) => ({ step, index, label: crudStepLabel(step) }));
  const negative = assertions.some((step) => step.assertion !== 'not_contains' && CRUD_NEGATIVE_RE.test(cleanText(step.expected)));
  const isAuthFlow = flow.some((item) => item.step.action === 'captcha' || (CRUD_WRITE_ACTIONS.has(item.step.action) && CRUD_AUTH_RE.test(item.label)));
  if (!assertions.length || negative || isAuthFlow) return { ops: [], negative };

  const isClick = (item) => item.step.action === 'click' || item.step.action === 'dblclick';
  const isDeleteClick = (item) => isClick(item) && DELETE_CTRL_RE.test(item.label) && !ATTACHMENT_REMOVE_ONLY_RE.test(item.label);
  const isSubmitClick = (item) => isClick(item) && CRUD_SUBMIT_RE.test(item.label) && !CRUD_CANCEL_RE.test(item.label) && !isDeleteClick(item);
  const isCreateEntry = (item) => isClick(item) && CRUD_CREATE_RE.test(item.label) && !isDeleteClick(item);
  const ops = new Set();

  for (const item of flow.filter(isDeleteClick)) {
    const next = flow.find((other) => other.index > item.index && (isClick(other) || other.step.action === 'dialog'));
    const cancelled = next && (next.step.action === 'dialog' ? next.step.response === 'dismiss' : CRUD_CANCEL_RE.test(next.label));
    if (!cancelled) ops.add('delete');
  }
  // Walk the flow as write blocks, each closed by its submit click; the entry button may itself read like a submit (a "create agent" label).
  let blockStart = 0;
  let firstWrite = -1;
  for (const item of flow) {
    if (CRUD_WRITE_ACTIONS.has(item.step.action)) {
      if (SEARCH_CTRL_RE.test(item.label)) ops.add('read');
      else if (firstWrite < 0) firstWrite = item.index;
      continue;
    }
    if (firstWrite < 0 || !isSubmitClick(item)) continue;
    const entered = flow.some((other) => other.index >= blockStart && other.index < firstWrite && isCreateEntry(other));
    ops.add(entered || CRUD_CREATE_RE.test(item.label) ? 'create' : 'update');
    blockStart = item.index + 1;
    firstWrite = -1;
  }
  if (flow.some((item) => isClick(item) && CRUD_READ_RE.test(item.label))) ops.add('read');
  for (const op of declaredOps(title, flow)) ops.add(op);
  return { ops: CRUD_OPS.filter((op) => ops.has(op)), negative };
}

// Controls a case is expected to exercise; links and options are navigation and data rather than functions of the page.
const FEATURE_ROLES = new Set(['button', 'switch', 'checkbox', 'radio', 'tab', 'combobox', 'textbox', 'searchbox', 'menuitem', 'slider', 'spinbutton']);
const FEATURE_SKIP_RE = /^(?:取消|关闭|返回|确定|确认|刷新|重置|收起|展开|更多|上一页|下一页|首页|尾页|\d+|cancel|close|back|ok)$|关闭此对话框|条\/页|前往|登录|退出|注销|验证码/i;
const featureName = (value) => cleanText(value).replace(/\s*[*:：]\s*$/, '');
// Status text that flickers while the page works ("processing...", "done (3 s)") is not a control to test.
const TRANSIENT_LABEL_RES = [/^(处理中|加载中|思考中|生成中)[.…]*$/, /^已完成[（(]\d+\s*秒[)）]$/];

/**
 * Per visited page, the controls no saved case has operated yet. The four CRUD verbs call a module done after one edit;
 * a page with twenty settings, or a record with several statuses, is covered only when each of those controls has been used.
 */
export function untestedControls(controlsByRoute, cases, { perPage = 8, activePage = '' } = {}) {
  const used = (Array.isArray(cases) ? cases : [])
    .flatMap((item) => (Array.isArray(item?.extensions?.automation?.actions) ? item.extensions.automation.actions : []))
    .filter((step) => isRecord(step) && typeof step.action === 'string')
    .map((step) => crudStepLabel(step).toLowerCase())
    .filter(Boolean);
  const rows = [];
  for (const [page, list] of Object.entries(isRecord(controlsByRoute) ? controlsByRoute : {})) {
    const names = new Set();
    const touched = new Set();
    for (const ctrl of Array.isArray(list) ? list : []) {
      const name = featureName(ctrl?.name);
      if (!FEATURE_ROLES.has(ctrl?.role) || name.length < 2 || name.length > 24 || FEATURE_SKIP_RE.test(name)) continue;
      if (TRANSIENT_LABEL_RES.some((re) => re.test(name))) continue;
      if (used.some((label) => label.includes(name.toLowerCase()))) touched.add(name);
      else names.add(name);
    }
    // A page the flow only passed through (one click to move on) is not under test: naming its controls sends the model off task.
    // The page the browser is on is under test by definition.
    if (names.size && (page === activePage || touched.size >= 2)) rows.push({ page, missing: [...names].slice(0, perPage), total: names.size });
  }
  return rows;
}

/** Summarize per-module CRUD coverage from cases carrying `extensions.crud`; only modules with at least one tested operation are listed. */
export function crudCoverage(cases) {
  const byModule = new Map();
  for (const item of Array.isArray(cases) ? cases : []) {
    const ops = Array.isArray(item?.extensions?.crud?.ops) ? item.extensions.crud.ops : [];
    if (!ops.length) continue;
    const moduleName = cleanText(item.module) || '未分组';
    if (!byModule.has(moduleName)) byModule.set(moduleName, new Set());
    for (const op of ops) byModule.get(moduleName).add(op);
  }
  return [...byModule.entries()].map(([moduleName, tested]) => ({
    module: moduleName,
    tested: CRUD_OPS.filter((op) => tested.has(op)),
    missing: CRUD_OPS.filter((op) => !tested.has(op)),
  }));
}
