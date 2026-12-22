import { textOrEmpty } from './core/text.mts';
import { isRecord } from './files.mts';
// Deterministic control-to-playbook synthesis and deep test design quality audit.
// Maps discovered main-content/dialog/drawer DOM or inventory controls across all 12 control types
// into mandatory test playbooks (ignoring in_global_nav: true chrome) and flags shallow designs.

import {
  detectControlDesignKind,
  hasKnownPermissionRules,
  normalizeDesignControl,
} from './design/boundary.mts';
import { generateDeterministicScenarios } from './design/generator.mts';
import { validateDesign } from './design/validator.mts';

type Rec = Record<string, unknown>;
type PlaybookScenario = { id: string; type: string; name: string; description: string };
type Playbook = Rec & {
  id: string;
  category: string;
  trigger_controls: string[];
  required_scenarios: PlaybookScenario[];
  anti_shallow_rule: string;
};
type OutOfScopeEntry = { target: string; reason: string };
type CaseRecord = { id: string; title: string; ownText: string; fullText: string; scenarioTypes: string[] };
type LinkedScenario = { feature: Rec; scenario: Rec };
type CrudFlowItem = { step: Rec; index: number; label: string };
type UploadState = {
  allowMultiple: boolean;
  fileDescriptors: string[];
  hasKnownMaxSize: boolean;
  rawAccepts: string[];
};

function asRec(value: unknown): Rec | null {
  return isRecord(value) ? (value as Rec) : null;
}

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
const LIFECYCLE_CTRL_RE = /(?:创建|新建|新增|配置|编排|参数设置|发布|上架|启用|激活|停用|禁用|下架|归档|上线|下线|撤回|\b(?:create|configure|publish|unpublish|enable|disable|activate|deactivate)\b)/i;
const DELETE_CTRL_RE = /(?:删除|移除记录|移除成员|移除项|移除数据|彻底删除|批量删除|销毁|作废|\bdelete\b|remove[-_\s]*(?:item|record|row|agent|entry|member|data)|\bdel[-_]?btn\b)/i;
const ATTACHMENT_REMOVE_ONLY_RE = /(?:移除附件|删除附件|移除文件|移除已选|取消上传|remove[-_\s]*(?:attachment|file))/i;

const BLANKET_OOS_RE = /^(?:\*|all|全部|所有|全部功能|所有功能|全部用例|none|n\/a)$/i;
const LOGIN_PRECONDITION_OOS_RE = /^(?:登录|账号登录|用户登录|login|sign\s*in)$/i;

export const CONTROL_PLAYBOOK_MATRIX = Object.freeze({
  textbox: Object.freeze(['valid_text', 'empty_check', 'whitespace_only', 'length_boundary_or_unknown', 'format_validation']),
  number: Object.freeze(['min_minus_1', 'min', 'min_plus_1', 'valid_mid', 'max_minus_1', 'max', 'max_plus_1', 'invalid_decimal', 'invalid_non_numeric']),
  date: Object.freeze(['valid_date', 'range_boundaries_or_unknown', 'date_order_start_le_end', 'date_order_reversed_reject']),
  enum: Object.freeze(['all_valid_options', 'clear_or_required_empty', 'default_value_check', 'invalid_option']),
  switch: Object.freeze(['toggle_on', 'toggle_off', 'toggle_repeat_idempotent', 'toggle_refresh_persisted']),
  search: Object.freeze(['search_hit', 'search_miss_empty', 'search_clear_restore']),
  filter: Object.freeze(['filter_single_condition', 'filter_multi_pairwise', 'filter_reset_restore']),
  sort: Object.freeze(['sort_asc', 'sort_desc', 'sort_tie_stability']),
  pagination: Object.freeze(['page_first', 'page_last', 'page_size_switch', 'page_out_of_range']),
  file: Object.freeze(['valid_file_type', 'invalid_file_type', 'file_size_zero_and_known_max', 'file_remove_selected']),
  state_transition: Object.freeze(['valid_transitions', 'forbidden_transitions', 'repeat_operation_idempotent_or_reject']),
  permission: Object.freeze(['role_visibility', 'role_write_allow_or_403_readonly']),
});

const PLAYBOOK_OOS_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  file_upload_matrix: ['file_upload_matrix', 'file_upload', '文件上传', '附件上传', '上传文件', '上传组件'],
  form_input_validation: ['form_input_validation', 'form_validation', '表单校验', '表单输入校验', '输入校验'],
  tabs_and_search_filter: ['tabs_and_search_filter', 'navigation_and_filter', 'tab切换与搜索', '页签与搜索过滤'],
  toggle_switch_persistence: ['toggle_switch_persistence', 'toggle_switch', '开关切换', '勾选持久化'],
  table_sort_and_pagination: ['table_sort_and_pagination', 'sort_and_pagination', '排序与分页', '表格排序分页'],
  hover_and_full_lifecycle: ['hover_and_full_lifecycle', 'entity_lifecycle', '悬停与全生命周期', '全生命周期闭环'],
  role_permission_guard: ['role_permission_guard', 'permission', '角色权限', '权限控制'],
  safe_delete_confirmation: ['safe_delete_confirmation', 'data_safety', '删除二次确认', '安全删除'],
});

const SCENARIO_OOS_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  valid_file_upload: ['valid_file_upload', '正常上传', '支持格式上传'],
  invalid_format_rejected: ['invalid_format_rejected', '不支持后缀', '非法格式上传', '文件格式拦截'],
  boundary_empty_or_oversize: ['boundary_empty_or_oversize', '空文件上传', '0字节文件', '文件体积超限', '上传数量超限'],
  remove_attachment: ['remove_attachment', '移除附件', '删除附件'],
  normal_submit_with_dynamic_var: ['normal_submit_with_dynamic_var', '动态变量提交', '唯一字段动态变量'],
  required_empty_check: ['required_empty_check', '必填留空', '必填项校验', '纯空格校验'],
  boundary_or_format_check: ['boundary_or_format_check', '长度边界校验', '超长字符校验', '格式非法校验'],
  tab_switch_effect: ['tab_switch_effect', 'tab切换', '页签切换', '版本tab'],
  search_match_and_clear_restore: ['search_match_and_clear_restore', '搜索过滤', '搜索与清空恢复', '搜索框', '未命中空结果'],
  toggle_on_off_and_repeat: ['toggle_on_off_and_repeat', '开关开启关闭', '重复切换幂等'],
  toggle_refresh_persisted: ['toggle_refresh_persisted', '刷新持久化', '开关持久化'],
  sort_asc_desc_and_stable: ['sort_asc_desc_and_stable', '升序降序排序', '相同值稳定排序'],
  pagination_bounds_and_size: ['pagination_bounds_and_size', '首页尾页分页', '切换每页条数', '越界页码'],
  hover_action_trigger: ['hover_action_trigger', '悬停操作', '卡片悬停', '悬浮隐藏按钮', 'hover操作'],
  downstream_config_and_publish: ['downstream_config_and_publish', '下游配置与发布', '配置并发布', '发布上架'],
  state_toggle_cycle: ['state_toggle_cycle', '状态往返', '启用停用切换', '上下架切换', '停用', '下架'],
  role_visibility_and_write_guard: ['role_visibility_and_write_guard', '角色可见性', '越权403拦截', '只读权限拦截'],
  delete_cancel_keeps_data: ['delete_cancel_keeps_data', '取消删除', '删除取消保留数据'],
  delete_dedicated_item_only: ['delete_dedicated_item_only', '确认删除专用数据', '单条测试数据删除'],
});

function cleanText(value: unknown): string {
  return textOrEmpty(value).replace(/\s+/g, ' ').trim();
}

function flattenText(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => flattenText(item)).filter(Boolean).join(' ');
  const rec = asRec(value);
  if (rec) return Object.values(rec).map((item) => flattenText(item)).filter(Boolean).join(' ');
  return cleanText(value);
}

function describeControl(ctrl: Rec): string {
  const norm = asRec(normalizeDesignControl(ctrl as Parameters<typeof normalizeDesignControl>[0])) ?? ctrl;
  const label = cleanText(norm?.label || norm?.name || norm?.title);
  const selector = cleanText(norm?.selector);
  const role = cleanText(norm?.role || norm?.tag);
  if (label) return label;
  if (selector) return role ? `${role}(${selector})` : selector;
  return role || 'control';
}

function uniqueStrings(items: unknown[], limit = 12): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const text = cleanText(raw);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function isGlobalNavControl(ctrl: unknown): boolean {
  const rec = asRec(ctrl);
  if (!rec) return false;
  if (rec.in_global_nav === true) return true;
  if (rec.in_global_nav === false) return false;
  const selector = cleanText(rec.selector);
  return Boolean(selector) && GLOBAL_NAV_SELECTOR_HINT_RE.test(selector);
}

function filterBusinessControls(list: unknown): Rec[] {
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is Rec => isRecord(item) && !isGlobalNavControl(item));
}

function collectAllControls(discovery: Rec): Rec[] {
  const buckets = [
    discovery?.controls,
    discovery?.visible_controls,
    discovery?.hover_revealed,
    discovery?.hover_candidates,
    discovery?.tabs_and_menus,
    discovery?.dialogs,
  ];
  const out: Rec[] = [];
  for (const list of buckets) {
    for (const item of filterBusinessControls(list)) {
      out.push(item);
    }
  }
  return out;
}

function controlSearchBlob(ctrl: Rec): string {
  const norm = asRec(normalizeDesignControl(ctrl as Parameters<typeof normalizeDesignControl>[0])) ?? ctrl;
  return `${cleanText(norm?.label)} ${cleanText(norm?.name)} ${cleanText(norm?.title)} ${cleanText(norm?.selector)}`;
}

function isPureSearchField(ctrl: Rec): boolean {
  const kind = detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]);
  if (kind === 'search' || kind === 'filter') return true;
  const role = cleanText(ctrl?.role).toLowerCase();
  if (role === 'searchbox') return true;
  return SEARCH_ONLY_RE.test(controlSearchBlob(ctrl));
}

function isFormFieldControl(ctrl: Rec): boolean {
  const kind = detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]);
  if (kind && ['textbox', 'number', 'date', 'enum'].includes(kind)) return true;
  if (kind && ['file', 'switch', 'search', 'filter', 'sort', 'pagination'].includes(kind)) return false;
  const tag = cleanText(ctrl?.tag).toLowerCase();
  const role = cleanText(ctrl?.role).toLowerCase();
  if (NON_TEXT_INPUT_ROLES.has(role) || isPureSearchField(ctrl)) return false;
  if (FORM_FIELD_TAG_SET.has(tag) || FORM_FIELD_ROLE_SET.has(role)) return true;
  return FORM_FIELD_HINT_RE.test(controlSearchBlob(ctrl));
}

function isFormSubmitControl(ctrl: Rec): boolean {
  const tag = cleanText(ctrl?.tag).toLowerCase();
  const role = cleanText(ctrl?.role).toLowerCase();
  if (tag === 'textarea' || tag === 'select' || role === 'textbox' || role === 'searchbox') return false;
  const norm = asRec(normalizeDesignControl(ctrl as Parameters<typeof normalizeDesignControl>[0])) ?? ctrl;
  const label = cleanText(norm?.label || norm?.name);
  const selector = cleanText(norm?.selector);
  return FORM_SUBMIT_RE.test(label) || FORM_SUBMIT_RE.test(selector);
}

function collectUploadTargets(fileInputs: Rec[], allControls: Rec[]): { mergedInputs: Rec[]; uploadButtons: Rec[] } {
  const explicitFileControls = allControls.filter((ctrl) => detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) === 'file');
  const mergedInputs = [...fileInputs, ...explicitFileControls];
  const uploadButtons = allControls.filter(
    (ctrl) => detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) !== 'file' && UPLOAD_CTRL_RE.test(controlSearchBlob(ctrl)),
  );
  return { mergedInputs, uploadButtons };
}

function inspectSingleUploadInput(rawInput: Rec, state: UploadState): void {
  const norm = asRec(normalizeDesignControl(rawInput as Parameters<typeof normalizeDesignControl>[0]));
  if (!norm) return;
  const accept = cleanText(norm.accept || '');
  if (accept && accept !== '*' && accept !== '*/*') state.rawAccepts.push(accept);
  if (norm.multiple) state.allowMultiple = true;
  if (norm.maxSize !== undefined) state.hasKnownMaxSize = true;
  const selector = cleanText(norm.selector) || 'input[type="file"]';
  state.fileDescriptors.push(`${selector}(accept=${accept || 'unknown'}, multiple=${Boolean(norm.multiple)})`);
}

function summarizeUploadInputs(mergedInputs: Rec[], uploadButtons: Rec[]) {
  const state: UploadState = {
    allowMultiple: mergedInputs.length > 1 || uploadButtons.some((btn) => /批量上传|多文件|multiple/i.test(controlSearchBlob(btn))),
    fileDescriptors: [],
    hasKnownMaxSize: false,
    rawAccepts: [],
  };
  for (const rawInput of mergedInputs) {
    inspectSingleUploadInput(rawInput, state);
  }
  return {
    acceptSummary: uniqueStrings(state.rawAccepts).join(', '),
    allowMultiple: state.allowMultiple,
    hasKnownMaxSize: state.hasKnownMaxSize,
    triggerControls: uniqueStrings([...state.fileDescriptors, ...uploadButtons.map(describeControl)]),
  };
}

function buildFileUploadPlaybook(fileInputs: Rec[], allControls: Rec[]): Playbook | null {
  const { mergedInputs, uploadButtons } = collectUploadTargets(fileInputs, allControls);
  if (mergedInputs.length === 0 && uploadButtons.length === 0) return null;

  const { acceptSummary, allowMultiple, hasKnownMaxSize, triggerControls } = summarizeUploadInputs(mergedInputs, uploadButtons);
  const hasSpecificAccept = Boolean(acceptSummary);
  const sizeHint = hasKnownMaxSize ? '已知体积上限超限拦截' : '未知大小上限标记 unknown_bound（不编造固定 MB 上限）';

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
          : `安全合成样本${allowMultiple ? '单/多文件' : ''}正常上传预览（格式约束未知）`,
        description: hasSpecificAccept
          ? `上传符合 accept="${acceptSummary}" 的合法文件${allowMultiple ? '（含多选上传）' : ''}，验证上传成功与预览回显`
          : 'accept 未知时使用安全合成样本文件验证上传预览回显，并记录未知格式约束',
      },
      {
        id: 'invalid_format_rejected',
        type: '无效',
        name: hasSpecificAccept
          ? `不支持后缀（非 ${acceptSummary}）拦截提示`
          : '不支持或高危文件后缀拦截提示',
        description: hasSpecificAccept
          ? `上传不在 ${acceptSummary} 白名单内的后缀文件，验证拦截并给出格式错误提示`
          : '上传不受支持或可执行高危后缀文件（如 .exe/.bat），验证拦截与错误提示',
      },
      {
        id: 'boundary_empty_or_oversize',
        type: '边界',
        name: allowMultiple
          ? `0字节空文件、${sizeHint}及多文件数量边界`
          : `0字节空文件及${sizeHint}`,
        description: `上传 0 字节空文件验证拒绝；${sizeHint}`,
      },
      {
        id: 'remove_attachment',
        type: '正常',
        name: allowMultiple ? '移除已选附件及多附件混合提交' : '移除已选附件及重新选择提交',
        description: '选择文件后移除已选附件，验证附件列表清空归零且不会残留旧文件',
      },
    ],
    anti_shallow_rule: '严禁仅写 1 条正向上传用例或编造未知的固定 MB 大小上限；必须覆盖合法上传、非法后缀拦截、0字节/已知大小边界及移除已选文件。',
  };
}

function buildFormValidationPlaybook(allControls: Rec[]): Playbook | null {
  const formFields = allControls.filter(isFormFieldControl);
  const submitControls = allControls.filter(isFormSubmitControl);
  if (formFields.length === 0 || submitControls.length === 0) return null;

  return {
    id: 'form_input_validation',
    category: 'form_validation',
    trigger_controls: uniqueStrings([...formFields.map(describeControl), ...submitControls.map(describeControl)]),
    required_scenarios: [
      {
        id: 'normal_submit_with_dynamic_var',
        type: '正常',
        name: '唯一字段使用 {{timestamp}}/{{random}} 动态变量正常提交（含枚举默认值/有效选项核对）',
        description: '填写合法表单数据（文本框/数字框/日期/枚举有效项），唯一性字段使用 {{timestamp}} 或 {{random}} 防重名冲突，验证提交成功',
      },
      {
        id: 'required_empty_check',
        type: '无效',
        name: '必填项留空/清空或纯空格提交拦截（选填允许留空）',
        description: '必填输入框/数字框/日期/下拉枚举留空或仅输入纯空格提交验证拒绝；选填项验证清空重置',
      },
      {
        id: 'boundary_or_format_check',
        type: '边界',
        name: '已知数值/长度/日期区间顺序边界或非法格式拦截',
        description: '基于已知 min/max/minlength/maxlength/日期起止顺序覆盖边界内外与非法类型/格式拦截（未知边界标记 unknown_bound 不臆造）',
      },
    ],
    anti_shallow_rule: '表单校验禁止只测静态正向提交或编造未知最大长度；必须覆盖正常值、空值/纯空格、已知边界（数值/长度/日期顺序）与格式异常。',
  };
}

function buildTabsAndSearchPlaybook(tabsAndMenus: Rec[], allControls: Rec[]): Playbook | null {
  const tabControls = [
    ...tabsAndMenus,
    ...allControls.filter((ctrl) => {
      const role = cleanText(ctrl?.role).toLowerCase();
      return role === 'tab' || role === 'menuitem' || TAB_OR_MENU_RE.test(controlSearchBlob(ctrl));
    }),
  ];
  const searchOrFilterControls = allControls.filter((ctrl) => {
    const kind = detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]);
    if (kind === 'search' || kind === 'filter') return true;
    const role = cleanText(ctrl?.role).toLowerCase();
    return role === 'searchbox' || SEARCH_CTRL_RE.test(controlSearchBlob(ctrl));
  });

  if (tabControls.length === 0 && searchOrFilterControls.length === 0) return null;

  const requiredScenarios: PlaybookScenario[] = [];
  if (tabControls.length > 0) {
    requiredScenarios.push({
      id: 'tab_switch_effect',
      type: '选项',
      name: '切换各 Tab / 版本页签 / 更多菜单验证内容联动',
      description: '依次切换页面各 Tab 页签、版本视图或展开更多操作菜单，验证列表/面板内容随激活态同步刷新',
    });
  }
  if (searchOrFilterControls.length > 0) {
    requiredScenarios.push({
      id: 'search_match_and_clear_restore',
      type: '正常',
      name: '搜索命中/未命中空结果提示、单/多条件 Pairwise 筛选及清空重置恢复全量列表',
      description: '覆盖命中关键词、未命中空状态提示、单条件与多条件组合筛选，并验证清空/重置后完整原列表恢复',
    });
  }

  return {
    id: 'tabs_and_search_filter',
    category: 'navigation_and_filter',
    trigger_controls: uniqueStrings([...tabControls.map(describeControl), ...searchOrFilterControls.map(describeControl)]),
    required_scenarios: requiredScenarios,
    anti_shallow_rule: '检索与筛选必须覆盖命中、未命中空结果提示、多条件 Pairwise 组合及清空/重置恢复原列表闭环。',
  };
}

function buildToggleSwitchPlaybook(allControls: Rec[]): Playbook | null {
  const switches = allControls.filter((ctrl) => detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) === 'switch');
  if (switches.length === 0) return null;

  return {
    id: 'toggle_switch_persistence',
    category: 'toggle_state',
    trigger_controls: uniqueStrings(switches.map(describeControl)),
    required_scenarios: [
      {
        id: 'toggle_on_off_and_repeat',
        type: '开启',
        name: '开关开启、关闭及重复操作幂等/防抖校验',
        description: '覆盖开启、关闭双向状态切换，并验证连续重复点击时的防抖/幂等表现',
      },
      {
        id: 'toggle_refresh_persisted',
        type: '正常',
        name: '开关状态刷新持久化（persisted）核验',
        description: '切换开关后执行页面刷新，验证开关状态持久化保持不变（persisted）',
      },
    ],
    anti_shallow_rule: '开关与勾选控件禁止只点一次不验持久化；必须覆盖开启、关闭、重复操作幂等与刷新持久化。',
  };
}

function buildSortAndPaginationPlaybook(allControls: Rec[]): Playbook | null {
  const sortControls = allControls.filter((ctrl) => detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) === 'sort');
  const pageControls = allControls.filter((ctrl) => detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) === 'pagination');
  if (sortControls.length === 0 && pageControls.length === 0) return null;

  const requiredScenarios: PlaybookScenario[] = [];
  if (sortControls.length > 0) {
    requiredScenarios.push({
      id: 'sort_asc_desc_and_stable',
      type: '正常',
      name: '升序、降序切换与相同值稳定排序核验',
      description: '覆盖字段升序、降序排列及存在相同字段值时的相对顺序稳定性',
    });
  }
  if (pageControls.length > 0) {
    requiredScenarios.push({
      id: 'pagination_bounds_and_size',
      type: '边界',
      name: '分页首页、尾页、切换 pageSize 容量与越界页码拦截',
      description: '覆盖首页/尾页按钮禁用边界、切换每页条数重新计算总页数及 0/超尾页越界页码处理',
    });
  }

  return {
    id: 'table_sort_and_pagination',
    category: 'list_mechanics',
    trigger_controls: uniqueStrings([...sortControls.map(describeControl), ...pageControls.map(describeControl)]),
    required_scenarios: requiredScenarios,
    anti_shallow_rule: '列表排序与分页必须覆盖升序/降序/相同值稳定排序，以及首页/尾页/pageSize切换/越界页码边界。',
  };
}

function isDisabledControl(ctrl: Rec): boolean {
  if (ctrl.disabled === true) return true;
  const constraints = asRec(ctrl.constraints);
  if (!constraints) return false;
  if (constraints.disabled === true) return true;
  const wrapped = asRec(constraints.disabled);
  return wrapped?.value === true;
}

function lifecycleSearchBlob(ctrl: Rec): string {
  const norm = asRec(normalizeDesignControl(ctrl as Parameters<typeof normalizeDesignControl>[0])) ?? ctrl;
  return `${cleanText(norm?.label)} ${cleanText(norm?.name)} ${cleanText(norm?.title)}`;
}

function hasStateGraphEvidence(stateGraphs: unknown): boolean {
  if (Array.isArray(stateGraphs)) return stateGraphs.length > 0;
  const graph = asRec(stateGraphs);
  if (!graph) return false;
  return (Array.isArray(graph.edges) && graph.edges.length > 0)
    || (Array.isArray(graph.transitions) && graph.transitions.length > 0);
}

function buildHoverLifecyclePlaybook(hoverRevealed: Rec[], hoverCandidates: Rec[], allControls: Rec[], stateGraphs: unknown): Playbook | null {
  const hasHover = hoverRevealed.length > 0 || hoverCandidates.length > 0;
  const hasGraphs = hasStateGraphEvidence(stateGraphs);
  if (!hasHover && !hasGraphs) {
    return null;
  }
  const lifecycleControls = allControls.filter((ctrl) => {
    if (isDisabledControl(ctrl)) return false;
    if (detectControlDesignKind(ctrl as Parameters<typeof detectControlDesignKind>[0]) === 'state_transition') return true;
    return LIFECYCLE_CTRL_RE.test(lifecycleSearchBlob(ctrl));
  });

  const triggerControls = uniqueStrings([
    ...hoverRevealed.map(describeControl),
    ...hoverCandidates.map(describeControl),
    ...lifecycleControls.map(describeControl),
    ...(hasGraphs ? ['state_graph'] : []),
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
        name: '合法状态流转：创建后穿透配置保存并完成发布/上架',
        description: '覆盖完整合法状态转换路径，严禁仅停留在初始草稿态结案',
      },
      {
        id: 'state_toggle_cycle',
        type: '开启',
        name: '状态往返、禁止逆向流转拦截与重复操作幂等/防重提交',
        description: '覆盖启用↔停用切换、禁止流转（如终态逆转/已发货取消拒绝）及重复提交幂等或拒绝校验',
      },
    ],
    anti_shallow_rule: '状态流转必须覆盖合法转换、禁止转换拦截及重复操作（幂等或拒绝重复提交）闭环。',
  };
}

function buildRolePermissionPlaybook(allControls: Rec[], discovery: Rec): Playbook | null {
  const permControls = allControls.filter((ctrl) => hasKnownPermissionRules(ctrl as Parameters<typeof hasKnownPermissionRules>[0]));
  const explicitRules = Array.isArray(discovery?.permission_rules)
    ? (discovery.permission_rules as unknown[]).filter((r): r is Rec => isRecord(r) && hasKnownPermissionRules(r as Parameters<typeof hasKnownPermissionRules>[0]))
    : [];
  if (permControls.length === 0 && explicitRules.length === 0) return null;

  return {
    id: 'role_permission_guard',
    category: 'permission',
    trigger_controls: uniqueStrings([
      ...permControls.map(describeControl),
      ...explicitRules.map((r) => cleanText(r.feature_id || r.name || 'permission_rule')),
    ]),
    required_scenarios: [
      {
        id: 'role_visibility_and_write_guard',
        type: '无权限',
        name: '已知角色可见性与业务写操作允许/403只读拒绝核验',
        description: '仅依据已知 permissions/roles 规则验证授权角色可写、只读角色可见但写被拒（403/只读）、无权限角色隐藏并拦截',
      },
    ],
    anti_shallow_rule: '权限测试仅根据已知角色规则生成可见性与写操作 403/只读校验，无已知规则时绝不凭空编造角色。',
  };
}

function buildSafeDeletePlaybook(allControls: Rec[]): Playbook | null {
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

function matchDeterministicScenariosForPlaybook(playbookId: string, scenarios: Rec[]): Rec[] {
  if (!Array.isArray(scenarios) || scenarios.length === 0) return [];
  const matchers: Readonly<Record<string, (sc: Rec) => boolean>> = {
    file_upload_matrix: (sc) => /^file_|valid_file_type|invalid_file_type/i.test(cleanText(sc.partition_key)),
    toggle_switch_persistence: (sc) => /^toggle_|required_unchecked/i.test(cleanText(sc.partition_key)),
    table_sort_and_pagination: (sc) => /^(?:sort_|page_)/i.test(cleanText(sc.partition_key)),
    role_permission_guard: (sc) => /^role:/i.test(cleanText(sc.partition_key)),
    tabs_and_search_filter: (sc) => (
      sc.method === 'pairwise'
      || /^(?:search_|filter_)/i.test(cleanText(sc.partition_key))
      || SEARCH_CTRL_RE.test(cleanText(sc.feature_id))
    ),
    hover_and_full_lifecycle: (sc) => sc.method === 'state_transition',
    safe_delete_confirmation: (sc) => DELETE_CTRL_RE.test(`${cleanText(sc.feature_id)} ${cleanText(sc.title)}`),
    form_input_validation: (sc) => (
      (sc.method === 'boundary' || sc.method === 'equivalence' || sc.method === 'decision_table')
      && !/^(?:file_|valid_file_|invalid_file_|toggle_|sort_|page_|search_|filter_|role:)/i.test(cleanText(sc.partition_key))
    ),
  };
  const fn = matchers[playbookId];
  return fn ? scenarios.filter(fn) : [];
}

export function synthesizePlaybooks(discovery: unknown = {}, options: Rec = {}): Rec[] {
  const safe = asRec(discovery) ?? {};
  const fileInputs = filterBusinessControls(safe.file_inputs);
  const tabsAndMenus = filterBusinessControls(safe.tabs_and_menus);
  const hoverRevealed = filterBusinessControls(safe.hover_revealed);
  const hoverCandidates = filterBusinessControls(safe.hover_candidates);
  const allControls = collectAllControls(safe);

  const deterministic = generateDeterministicScenarios(safe as Parameters<typeof generateDeterministicScenarios>[0], options as Parameters<typeof generateDeterministicScenarios>[1]) as {
    notes: Rec[];
    scenarios: Rec[];
  };
  const unknownBounds = deterministic.notes.filter((note) => note?.code === 'unknown_bound');

  const candidates = [
    buildFileUploadPlaybook(fileInputs, allControls),
    buildFormValidationPlaybook(allControls),
    buildTabsAndSearchPlaybook(tabsAndMenus, allControls),
    buildToggleSwitchPlaybook(allControls),
    buildSortAndPaginationPlaybook(allControls),
    buildHoverLifecyclePlaybook(hoverRevealed, hoverCandidates, allControls, safe.state_graphs ?? safe.state_graph),
    buildRolePermissionPlaybook(allControls, safe),
    buildSafeDeletePlaybook(allControls),
  ].filter((pb): pb is Playbook => pb !== null);

  return candidates.map((pb) => {
    const matched = matchDeterministicScenariosForPlaybook(pb.id, deterministic.scenarios);
    return {
      ...pb,
      deterministic_scenarios: matched,
      ...(unknownBounds.length > 0 ? { unknown_bounds: unknownBounds } : {}),
    };
  });
}

function extractValidOutOfScope(rawList: unknown): OutOfScopeEntry[] {
  if (!Array.isArray(rawList)) return [];
  const entries: OutOfScopeEntry[] = [];
  for (const item of rawList) {
    let target = '';
    let reason = '';
    if (typeof item === 'string') {
      target = cleanText(item);
      reason = 'explicit';
    } else {
      const rec = asRec(item);
      if (rec) {
        target = cleanText(rec.target ?? rec.name ?? rec.id);
        reason = cleanText(rec.reason ?? 'explicit');
      }
    }
    if (!target || BLANKET_OOS_RE.test(target) || LOGIN_PRECONDITION_OOS_RE.test(target)) continue;
    entries.push({ target: target.toLowerCase(), reason });
  }
  return entries;
}

function matchesSingleOosTarget(target: string, tok: string): boolean {
  if (tok === target) return true;
  return target.length >= 2 && tok.length >= 2 && (tok.includes(target) || target.includes(tok));
}

function isExemptedByOutOfScope(outOfScope: OutOfScopeEntry[], tokens: unknown[]): boolean {
  if (!outOfScope.length) return false;
  const normalizedTokens = tokens.map((tok) => cleanText(tok).toLowerCase()).filter(Boolean);
  for (const entry of outOfScope) {
    if (normalizedTokens.some((tok) => matchesSingleOosTarget(entry.target, tok))) {
      return true;
    }
  }
  return false;
}

function indexDeclaredScenarios(features: unknown[]): Map<string, LinkedScenario> {
  const scenarioLookup = new Map<string, LinkedScenario>();
  for (const rawFeat of features) {
    const feat = asRec(rawFeat);
    if (!feat || !Array.isArray(feat.scenarios)) continue;
    for (const rawSc of feat.scenarios) {
      const sc = asRec(rawSc);
      if (sc && sc.id) {
        scenarioLookup.set(cleanText(sc.id), { feature: feat, scenario: sc });
      }
    }
  }
  return scenarioLookup;
}

function formatLinkedScenarioText(linked: LinkedScenario[]): string {
  return linked.map(({ feature, scenario }) => [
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
}

function buildCaseRecords(design: Rec | null): CaseRecord[] {
  const features = Array.isArray(design?.features) ? design.features : [];
  const cases = Array.isArray(design?.cases) ? design.cases : [];
  const scenarioLookup = indexDeclaredScenarios(features);

  return cases.filter((item): item is Rec => isRecord(item)).map((item, idx) => {
    const rawRefs = item.covers ?? item.scenario ?? item.scenario_id ?? item.scenarios;
    const scenarioIds = Array.isArray(rawRefs)
      ? rawRefs.map((v) => cleanText(v)).filter(Boolean)
      : (cleanText(rawRefs) ? [cleanText(rawRefs)] : []);
    const linked = scenarioIds
      .map((sid) => scenarioLookup.get(sid))
      .filter((entry): entry is LinkedScenario => entry !== undefined);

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

    const linkedText = formatLinkedScenarioText(linked);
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
const UPLOAD_POSITIVE_RE = /(?:valid_file_upload|正常上传|成功上传|上传成功|预览|附件回显|文件列表显示|合法文件|支持格式|有效文件|安全合成样本|upload\s*success|preview)/i;
const PURE_NEGATIVE_HINT_RE = /(?:不支持|非法|超限|过大|0\s*字节|空文件|拦截|拒绝|失败|报错)/i;

const DYNAMIC_VAR_RE = /(?:\{\{\s*(?:timestamp|random|rand|uuid|now|unique|seq)[^}]*\}\}|\$\{\s*(?:timestamp|random|rand|Date\.now)[^}]*\}|normal_submit_with_dynamic_var|动态变量|时间戳后缀|随机后缀)/i;
const FORM_ACTION_RE = /(?:提交|保存|确定|确认|创建|新建|新增|修改|更新|输入|填写|submit|save|create|fill)/i;
const REQUIRED_EMPTY_RE = /(?:required_empty_check|必填.*(?:留空|为空|未填|不填|空值|拦截|校验|提示)|(?:留空|为空|不填|未填写|纯空格|全空格|空白字符).*(?:提交|保存|确定|创建|拦截|校验|提示|禁用)|required.*empty|empty.*required|whitespace\s*only|blank\s*field)/i;
const FORM_BOUNDARY_FORMAT_RE = /(?:boundary_or_format_check|超长|最大长度|字符上限|长度限制|字数超限|边界长度|超过\s*\d+\s*个?字符?|边界|日期顺序|开始日期.*结束日期|特殊字符|非法字符|格式(?:非法|错误|不正确|不合法|校验|拦截)|邮箱格式|手机(?:号)?格式|正则校验|max\s*length|too\s*long|invalid\s*format|special\s*characters?)/i;

const TAB_SWITCH_RE = /(?:tab_switch_effect|切换.*(?:tab|标签|页签|版本|视图|状态页签|菜单)|(?:tab|标签页|页签|版本\s*v?\d|更多菜单|操作菜单).*(?:切换|联动|刷新|筛选|内容|展示|展开)|switch\s*tab|tab\s*switch)/i;
const SEARCH_FILTER_RE = /(?:search_match_and_clear_restore|搜索|查询|检索|筛选|过滤|关键词|search|filter)/i;
const SEARCH_CLEAR_RESTORE_RE = /(?:search_match_and_clear_restore|清空|清除|重置|恢复|还原|删除关键词|clear|reset|restore)/i;

const TOGGLE_SWITCH_RE = /(?:toggle_on_off_and_repeat|开启|关闭|勾选|取消勾选|重复点击|防抖|幂等|switch|toggle|idempotent)/i;
const TOGGLE_PERSISTED_RE = /(?:toggle_refresh_persisted|persisted|持久化|刷新.*(?:保持|一致|不变)|reload.*persist)/i;
const SORT_SCENARIO_RE = /(?:sort_asc_desc_and_stable|升序|降序|稳定排序|asc|desc|stable\s*sort)/i;
const PAGINATION_SCENARIO_RE = /(?:pagination_bounds_and_size|首页|尾页|每页条数|pageSize|越界页码|page_size|out_of_range)/i;
const PERMISSION_SCENARIO_RE = /(?:role_visibility_and_write_guard|403|只读|无权限|越权|角色可见|forbidden|readonly)/i;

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

function isPositiveUploadCase(c: CaseRecord): boolean {
  if (c.fullText.includes('valid_file_upload')) return true;
  const hasPositive = UPLOAD_POSITIVE_RE.test(c.fullText)
    || c.scenarioTypes.some((t) => ['正常', '成功', 'normal', 'success'].includes(t));
  const onlyNegative = PURE_NEGATIVE_HINT_RE.test(c.ownText) && !/预览|上传成功|正常上传|成功上传|混合提交/i.test(c.ownText);
  return hasPositive && !onlyNegative;
}

function matchUploadScenario(scenarioId: string, caseRecords: CaseRecord[]): boolean {
  const uploadCases = caseRecords.filter((c) => UPLOAD_CASE_RE.test(c.fullText));
  if (scenarioId === 'valid_file_upload') return uploadCases.some(isPositiveUploadCase);
  if (scenarioId === 'invalid_format_rejected') return uploadCases.some((c) => UPLOAD_INVALID_FORMAT_RE.test(c.fullText));
  if (scenarioId === 'boundary_empty_or_oversize') return uploadCases.some((c) => UPLOAD_BOUNDARY_RE.test(c.fullText));
  if (scenarioId === 'remove_attachment') return uploadCases.some((c) => UPLOAD_REMOVE_RE.test(c.fullText));
  return false;
}

function matchFormScenario(scenarioId: string, caseRecords: CaseRecord[]): boolean {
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

function matchTabsSearchScenario(scenarioId: string, caseRecords: CaseRecord[]): boolean {
  if (scenarioId === 'tab_switch_effect') {
    return caseRecords.some((c) => TAB_SWITCH_RE.test(c.fullText));
  }
  if (scenarioId === 'search_match_and_clear_restore') {
    if (caseRecords.some((c) => SEARCH_FILTER_RE.test(c.fullText) && SEARCH_CLEAR_RESTORE_RE.test(c.fullText))) {
      return true;
    }
    const hasSearch = caseRecords.some((c) => SEARCH_FILTER_RE.test(c.ownText));
    const hasClear = caseRecords.some((c) => SEARCH_FILTER_RE.test(c.fullText) && SEARCH_CLEAR_RESTORE_RE.test(c.ownText));
    return hasSearch && hasClear;
  }
  return false;
}

function matchHoverLifecycleScenario(scenarioId: string, caseRecords: CaseRecord[], outOfScope: OutOfScopeEntry[]): boolean {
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
    return caseRecords.some((c) => STATE_ON_RE.test(c.fullText))
      && caseRecords.some((c) => STATE_OFF_RE.test(c.fullText));
  }
  return false;
}

function matchSafeDeleteScenario(scenarioId: string, caseRecords: CaseRecord[]): boolean {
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

function matchExtendedControlScenario(playbookId: string, scenarioId: string, caseRecords: CaseRecord[]): boolean | null {
  if (playbookId === 'toggle_switch_persistence') {
    const rx = scenarioId === 'toggle_refresh_persisted' ? TOGGLE_PERSISTED_RE : TOGGLE_SWITCH_RE;
    return caseRecords.some((c) => rx.test(c.fullText));
  }
  if (playbookId === 'table_sort_and_pagination') {
    const rx = scenarioId === 'sort_asc_desc_and_stable' ? SORT_SCENARIO_RE : PAGINATION_SCENARIO_RE;
    return caseRecords.some((c) => rx.test(c.fullText));
  }
  if (playbookId === 'role_permission_guard') {
    return caseRecords.some((c) => PERMISSION_SCENARIO_RE.test(c.fullText));
  }
  return null;
}

function isScenarioCoveredByCases(playbookId: string, scenarioId: string, caseRecords: CaseRecord[], outOfScope: OutOfScopeEntry[]): boolean {
  if (playbookId === 'file_upload_matrix') return matchUploadScenario(scenarioId, caseRecords);
  if (playbookId === 'form_input_validation') return matchFormScenario(scenarioId, caseRecords);
  if (playbookId === 'tabs_and_search_filter') return matchTabsSearchScenario(scenarioId, caseRecords);
  if (playbookId === 'hover_and_full_lifecycle') return matchHoverLifecycleScenario(scenarioId, caseRecords, outOfScope);
  if (playbookId === 'safe_delete_confirmation') return matchSafeDeleteScenario(scenarioId, caseRecords);

  const extended = matchExtendedControlScenario(playbookId, scenarioId, caseRecords);
  if (extended !== null) return extended;

  return caseRecords.some((c) => c.fullText.toLowerCase().includes(String(scenarioId).toLowerCase()));
}

function buildUploadPlaybookWarning(playbook: Rec, missingText: string, missingScenarios: Rec[], caseRecords: CaseRecord[], outOfScope: OutOfScopeEntry[]): string | null {
  const uploadCases = caseRecords.filter((c) => UPLOAD_CASE_RE.test(c.fullText));
  const reqScenarios = Array.isArray(playbook.required_scenarios) ? playbook.required_scenarios : [];
  const exemptedCount = reqScenarios.filter((rawSc) => {
    const sc = asRec(rawSc);
    if (!sc) return false;
    const scId = textOrEmpty(sc.id);
    return isExemptedByOutOfScope(outOfScope, [sc.id, sc.name, ...(SCENARIO_OOS_ALIASES[scId] || [])]);
  }).length;
  if (uploadCases.length + exemptedCount < 3) {
    const detail = missingText ? `；缺失上传边界维度：${missingText}` : '；请将正常上传、非法后缀拦截、0字节/超限边界、移除附件拆分为至少 3 条独立用例';
    return `必测套路 [file_upload_matrix] 浅层漏测告警：当前上传相关用例仅 ${uploadCases.length} 条（要求 >= 3 条独立多维用例且未声明 out_of_scope）${detail}`;
  }
  return missingScenarios.length > 0 ? `必测套路 [file_upload_matrix] 维度未覆盖：缺失 ${missingText}` : null;
}

function buildLifecyclePlaybookWarning(missingText: string, caseRecords: CaseRecord[]): string {
  const touchedCreateOrDraft = caseRecords.some((c) => DRAFT_OR_CREATE_RE.test(c.fullText));
  const coveredFullLoop = caseRecords.some((c) => CONFIG_SAVE_RE.test(c.fullText))
    && caseRecords.some((c) => PUBLISH_ENABLE_RE.test(c.fullText))
    && caseRecords.some((c) => STATE_OFF_RE.test(c.fullText));
  if (touchedCreateOrDraft && !coveredFullLoop) {
    return `必测套路 [hover_and_full_lifecycle] 浅层结案告警：检测到用例仅停留在“创建/草稿”阶段，未完整穿透“配置保存 → 发布/上架 → 悬停触发 → 停用/下架往返”闭环；缺失维度：${missingText}`;
  }
  return `必测套路 [hover_and_full_lifecycle] 生命周期或悬停维度未覆盖：缺失 ${missingText}`;
}

function buildPlaybookWarning(playbook: Rec, missingScenarios: Rec[], caseRecords: CaseRecord[], outOfScope: OutOfScopeEntry[]): string | null {
  const missingText = missingScenarios.map((sc) => `${String(sc.id)}（${String(sc.name)}）`).join('、');

  if (playbook.id === 'file_upload_matrix') {
    return buildUploadPlaybookWarning(playbook, missingText, missingScenarios, caseRecords, outOfScope);
  }
  if (playbook.id === 'hover_and_full_lifecycle' && missingScenarios.length > 0) {
    return buildLifecyclePlaybookWarning(missingText, caseRecords);
  }
  if (playbook.id === 'safe_delete_confirmation' && caseRecords.some((c) => DELETE_BAD_CLEANUP_RE.test(c.fullText))) {
    return `必测套路 [safe_delete_confirmation] 数据安全违规告警：检测到收尾批量删除或回删主流程测试数据；仅允许删除独立准备的单条专用测试数据${missingText ? `（未满足维度：${missingText}）` : ''}`;
  }
  return missingScenarios.length > 0 ? `必测套路 [${String(playbook.id)}] 存在漏测维度：缺失 ${missingText}` : null;
}

function findMissingPlaybookScenarios(pb: Rec, caseRecords: CaseRecord[], outOfScope: OutOfScopeEntry[]): Rec[] {
  const scenarios = Array.isArray(pb.required_scenarios) ? pb.required_scenarios : [];
  const missing: Rec[] = [];
  for (const rawSc of scenarios) {
    const sc = asRec(rawSc);
    if (!sc || !sc.id) continue;
    const scId = String(sc.id);
    const scTokens = [sc.id, sc.name, ...(SCENARIO_OOS_ALIASES[scId] || [])];
    if (isExemptedByOutOfScope(outOfScope, scTokens)) continue;
    if (!isScenarioCoveredByCases(String(pb.id), scId, caseRecords, outOfScope)) {
      missing.push(sc);
    }
  }
  return missing;
}

function isPlaybookExempted(pb: Rec, outOfScope: OutOfScopeEntry[]): boolean {
  const pbId = String(pb.id);
  const pbTokens = [pb.id, pb.category, ...(PLAYBOOK_OOS_ALIASES[pbId] || [])];
  if (isExemptedByOutOfScope(outOfScope, pbTokens)) return true;
  const triggerList = Array.isArray(pb.trigger_controls) ? pb.trigger_controls.filter(Boolean) : [];
  return triggerList.length > 0 && triggerList.every((ctrl) => isExemptedByOutOfScope(outOfScope, [ctrl]));
}

export function evaluatePlaybookCoverage(design: unknown = {}, playbooks: unknown = []): {
  ok: boolean;
  total_playbooks: number;
  satisfied_playbooks: number;
  gaps: Rec[];
  warnings: string[];
} {
  const playbookList = Array.isArray(playbooks) ? playbooks.filter((pb): pb is Rec => isRecord(pb)) : [];
  if (playbookList.length === 0) {
    return {
      ok: true,
      total_playbooks: 0,
      satisfied_playbooks: 0,
      gaps: [],
      warnings: [],
    };
  }

  const designRec = asRec(design);
  const outOfScope = extractValidOutOfScope(designRec?.out_of_scope);
  const caseRecords = buildCaseRecords(designRec);
  const gaps: Rec[] = [];
  const warnings: string[] = [];
  let satisfiedPlaybooks = 0;

  for (const pb of playbookList) {
    if (isPlaybookExempted(pb, outOfScope)) {
      satisfiedPlaybooks += 1;
      continue;
    }

    const missingScenarios = findMissingPlaybookScenarios(pb, caseRecords, outOfScope);
    const warning = buildPlaybookWarning(pb, missingScenarios, caseRecords, outOfScope);
    if (warning) {
      warnings.push(warning);
      gaps.push({
        playbook_id: pb.id,
        category: pb.category || '',
        missing_scenarios: missingScenarios.map((sc) => sc.id),
        missing_labels: missingScenarios.map((sc) => `${String(sc.id)}(${String(sc.name)})`),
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

export function auditDesignAgainstPlaybooks(design: unknown = {}, playbooks: unknown = [], context: unknown = {}) {
  const playbookAudit = evaluatePlaybookCoverage(design, playbooks);
  const designValidation = validateDesign(design as Parameters<typeof validateDesign>[0], context as Parameters<typeof validateDesign>[1]) as unknown as { ok: boolean; [key: string]: unknown };
  const isOk = playbookAudit.ok && designValidation.ok;
  return {
    ...playbookAudit,
    ok: isOk,
    valid: isOk,
    validation: designValidation,
  };
}

export const CRUD_OPS = Object.freeze(['create', 'read', 'update', 'delete'] as const);
type CrudOp = (typeof CRUD_OPS)[number];
export const CRUD_LABELS: Readonly<Record<CrudOp, string>> = Object.freeze({ create: '新增', read: '查询', update: '编辑', delete: '删除' });
const CRUD_CREATE_RE = /(?:新增|新建|创建|添加|\bcreate\b|\badd\b|\bnew\b)/i;
const CRUD_SUBMIT_RE = /(?:保存|更新|修改|确定|确认|提交|完成|应用|创建|新建|新增|添加|save|update|submit|apply|confirm|create|\bok\b)/i;
const CRUD_READ_RE = /(?:搜索|查询|检索|筛选|过滤|关键词|详情|查看|search|filter|query|keyword|detail|\bview\b)/i;
const CRUD_CANCEL_RE = /(?:取消|关闭|返回|放弃|cancel|close|dismiss|\bback\b)/i;
const CRUD_AUTH_RE = /(?:登录|注册|密码|验证码|login|sign\s*in|sign\s*up|password|captcha)/i;
const CRUD_NEGATIVE_RE = /(?:已存在|不能为空|必填|请输入|请选择|失败|错误|非法|不合法|无效|超出|超过|重复|不允许|error|invalid|required|already\s*exists|fail)/i;
const CRUD_WRITE_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'upload']);

function crudStepLabel(step: Rec): string {
  const locators = Array.isArray(step?.locators) ? step.locators : [];
  return cleanText(locators.map((rawLoc) => {
    const loc = asRec(rawLoc);
    return `${textOrEmpty(loc?.name)} ${textOrEmpty(loc?.value)}`;
  }).join(' '));
}

const CRUD_TITLE_RES: Readonly<Record<CrudOp, RegExp>> = Object.freeze({
  create: CRUD_CREATE_RE,
  read: /(?:搜索|查询|检索|筛选|过滤|查看|详情|search|filter|query)/i,
  update: /(?:编辑|修改|更新|\bedit\b|\bupdate\b)/i,
  delete: /(?:删除|移除|\bdelete\b|\bremove\b)/i,
});

function declaredOps(title: unknown, flow: CrudFlowItem[]): CrudOp[] {
  const text = cleanText(title);
  if (!text) return [];
  const clicks = flow.filter((item) => item.step.action === 'click' || item.step.action === 'dblclick').length;
  const writes = flow.filter((item) => CRUD_WRITE_ACTIONS.has(textOrEmpty(item.step.action))).length;
  const possible: Record<CrudOp, boolean> = { create: writes > 0 && clicks > 0, read: writes + clicks > 0, update: writes > 0 && clicks > 0, delete: clicks > 0 };
  return CRUD_OPS.filter((op) => possible[op] && CRUD_TITLE_RES[op].test(text));
}

function isClickFlowItem(item: CrudFlowItem): boolean {
  return item.step.action === 'click' || item.step.action === 'dblclick';
}

function isDeleteClickItem(item: CrudFlowItem): boolean {
  return isClickFlowItem(item) && DELETE_CTRL_RE.test(item.label) && !ATTACHMENT_REMOVE_ONLY_RE.test(item.label);
}

function isSubmitClickItem(item: CrudFlowItem): boolean {
  return isClickFlowItem(item) && CRUD_SUBMIT_RE.test(item.label) && !CRUD_CANCEL_RE.test(item.label) && !isDeleteClickItem(item);
}

function isCreateEntryItem(item: CrudFlowItem): boolean {
  return isClickFlowItem(item) && CRUD_CREATE_RE.test(item.label) && !isDeleteClickItem(item);
}

function collectDeleteOps(flow: CrudFlowItem[], ops: Set<CrudOp>): void {
  for (const item of flow.filter(isDeleteClickItem)) {
    const next = flow.find((other) => other.index > item.index && (isClickFlowItem(other) || other.step.action === 'dialog'));
    const cancelled = next && (next.step.action === 'dialog' ? next.step.response === 'dismiss' : CRUD_CANCEL_RE.test(next.label));
    if (!cancelled) ops.add('delete');
  }
}

function resolveWriteBlockOp(flow: CrudFlowItem[], blockStart: number, firstWrite: number, submitItem: CrudFlowItem): CrudOp {
  const entered = flow.some((other) => other.index >= blockStart && other.index < firstWrite && isCreateEntryItem(other));
  return entered || CRUD_CREATE_RE.test(submitItem.label) ? 'create' : 'update';
}

function collectWriteAndReadOps(flow: CrudFlowItem[], ops: Set<CrudOp>): void {
  let blockStart = 0;
  let firstWrite = -1;
  for (const item of flow) {
    if (CRUD_WRITE_ACTIONS.has(textOrEmpty(item.step.action))) {
      if (SEARCH_CTRL_RE.test(item.label)) ops.add('read');
      else if (firstWrite < 0) firstWrite = item.index;
    } else if (firstWrite >= 0 && isSubmitClickItem(item)) {
      ops.add(resolveWriteBlockOp(flow, blockStart, firstWrite, item));
      blockStart = item.index + 1;
      firstWrite = -1;
    }
  }
  if (flow.some((item) => isClickFlowItem(item) && CRUD_READ_RE.test(item.label))) ops.add('read');
}

export function crudProfile(automation: unknown, { title = '' }: { title?: string } = {}): { ops: CrudOp[]; negative: boolean } {
  const auto = asRec(automation);
  const rawActions = Array.isArray(auto?.actions) ? auto.actions.filter((step): step is Rec => isRecord(step)) : [];
  const assertions = [
    ...rawActions.filter((step) => Object.hasOwn(step, 'assertion')),
    ...(Array.isArray(auto?.assertions) ? auto.assertions.filter((step): step is Rec => isRecord(step)) : []),
  ];
  const flow: CrudFlowItem[] = rawActions
    .filter((step) => typeof step.action === 'string')
    .map((step, index) => ({ step, index, label: crudStepLabel(step) }));
  const negative = assertions.some((step) => step.assertion !== 'not_contains' && CRUD_NEGATIVE_RE.test(cleanText(step.expected)));
  const isAuthFlow = flow.some((item) => item.step.action === 'captcha' || (CRUD_WRITE_ACTIONS.has(textOrEmpty(item.step.action)) && CRUD_AUTH_RE.test(item.label)));
  if (!assertions.length || negative || isAuthFlow) return { ops: [], negative };

  const ops = new Set<CrudOp>();
  collectDeleteOps(flow, ops);
  collectWriteAndReadOps(flow, ops);
  for (const op of declaredOps(title, flow)) {
    ops.add(op);
  }
  return { ops: CRUD_OPS.filter((op) => ops.has(op)), negative };
}

const FEATURE_ROLES = new Set(['button', 'switch', 'checkbox', 'radio', 'tab', 'combobox', 'textbox', 'searchbox', 'menuitem', 'slider', 'spinbutton']);
const FEATURE_SKIP_RE = /^(?:取消|关闭|返回|确定|确认|刷新|重置|收起|展开|更多|上一页|下一页|首页|尾页|\d+|cancel|close|back|ok)$|关闭此对话框|条\/页|前往|登录|退出|注销|验证码/i;
const featureName = (value: unknown): string => cleanText(value).replace(/\s*[*:：]\s*$/, '');
const TRANSIENT_LABEL_RES = [/^(处理中|加载中|思考中|生成中)[.…]*$/, /^已完成[（(]\d+\s*秒[)）]$/];

function isCandidatePageControlName(ctrl: Rec, name: string): boolean {
  if (!FEATURE_ROLES.has(textOrEmpty(ctrl?.role)) || name.length < 2 || name.length > 24) return false;
  if (FEATURE_SKIP_RE.test(name)) return false;
  return !TRANSIENT_LABEL_RES.some((re) => re.test(name));
}

function extractUsedStepLabels(cases: unknown): string[] {
  const safeCases = Array.isArray(cases) ? cases : [];
  return safeCases
    .flatMap((rawItem) => {
      const item = asRec(rawItem);
      const ext = item ? asRec(item.extensions) : null;
      const auto = ext ? asRec(ext.automation) : null;
      return Array.isArray(auto?.actions) ? auto.actions : [];
    })
    .filter((step): step is Rec => isRecord(step) && typeof step.action === 'string')
    .map((step) => crudStepLabel(step).toLowerCase())
    .filter(Boolean);
}

function partitionPageControls(list: unknown, used: string[]): { names: Set<string>; touched: Set<string> } {
  const names = new Set<string>();
  const touched = new Set<string>();
  for (const rawCtrl of Array.isArray(list) ? list : []) {
    const ctrl = asRec(rawCtrl);
    if (!ctrl) continue;
    const name = featureName(ctrl.name);
    if (!isCandidatePageControlName(ctrl, name)) continue;
    if (used.some((label) => label.includes(name.toLowerCase()))) touched.add(name);
    else {
      names.add(name);
    }
  }
  return { names, touched };
}

export function untestedControls(controlsByRoute: unknown, cases: unknown, { perPage = 8, activePage = '' }: { perPage?: number; activePage?: string } = {}): Array<{ page: string; missing: string[]; total: number }> {
  const used = extractUsedStepLabels(cases);
  const rows: Array<{ page: string; missing: string[]; total: number }> = [];
  for (const [page, list] of Object.entries(asRec(controlsByRoute) ?? {})) {
    const { names, touched } = partitionPageControls(list, used);
    if (names.size && (page === activePage || touched.size >= 2)) {
      rows.push({ page, missing: [...names].slice(0, perPage), total: names.size });
    }
  }
  return rows;
}

export function crudCoverage(cases: unknown): Array<{ module: string; tested: CrudOp[]; missing: CrudOp[] }> {
  const byModule = new Map<string, Set<CrudOp>>();
  for (const rawItem of Array.isArray(cases) ? cases : []) {
    const item = asRec(rawItem);
    if (!item) continue;
    const ext = asRec(item.extensions);
    const crud = ext ? asRec(ext.crud) : null;
    const ops = Array.isArray(crud?.ops) ? (crud.ops as CrudOp[]) : [];
    if (!ops.length) continue;
    const moduleName = cleanText(item.module) || '未分组';
    if (!byModule.has(moduleName)) byModule.set(moduleName, new Set());
    const set = byModule.get(moduleName) as Set<CrudOp>;
    for (const op of ops) {
      set.add(op);
    }
  }
  return [...byModule.entries()].map(([moduleName, tested]) => ({
    module: moduleName,
    tested: CRUD_OPS.filter((op) => tested.has(op)),
    missing: CRUD_OPS.filter((op) => !tested.has(op)),
  }));
}
