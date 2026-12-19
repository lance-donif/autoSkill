// Unified UI test case fixture builder for unit and contract tests.

const DEFAULT_PRECONDITIONS = '测试服务正常运行，页面可访问';
const DEFAULT_STEPS = ['1. 打开目标测试页面并核对初始界面元素\n2. 按场景触发对应交互并检查状态变化'];
const DEFAULT_EXPECTED = ['1. 页面交互后展示对应的具体业务反馈文本并保持状态一致'];

export interface UiCaseAutomation {
  start_url?: string;
  timeout_seconds?: number;
  actions?: unknown[];
  assertions?: unknown[];
  [key: string]: unknown;
}

export interface MakeUiCaseOptions {
  id?: string;
  title?: string;
  url?: string;
  startUrl?: string;
  start_url?: string;
  actions?: unknown[];
  assertions?: unknown[];
  timeoutSeconds?: number;
  timeout_seconds?: number;
  steps?: string | string[];
  expected?: string | string[];
  preconditions?: string;
  priority?: string;
  oracle?: unknown;
  automation?: UiCaseAutomation;
  extensions?: Record<string, unknown>;
}

function toArray(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value)) return value as string[];
  if (typeof value === 'string' && value.length > 0) return [value];
  return fallback;
}

export function makeUiCase(opts: MakeUiCaseOptions = {}) {
  const {
    id = 'TC-UI-001',
    title = id,
    url,
    startUrl,
    start_url,
    actions = [],
    assertions = [],
    timeoutSeconds,
    timeout_seconds,
    steps,
    expected,
    preconditions = DEFAULT_PRECONDITIONS,
    priority,
    oracle,
    automation: rawAutomation,
    extensions = {},
  } = opts;

  const resolvedStartUrl = rawAutomation?.start_url ?? start_url ?? startUrl ?? url;
  const resolvedTimeout = rawAutomation?.timeout_seconds ?? timeout_seconds ?? timeoutSeconds;
  const resolvedSteps = toArray(steps, DEFAULT_STEPS);
  const resolvedExpected = toArray(expected, DEFAULT_EXPECTED);

  const automation = {
    ...(rawAutomation ?? {}),
    ...(resolvedStartUrl !== undefined ? { start_url: resolvedStartUrl } : {}),
    ...(resolvedTimeout !== undefined ? { timeout_seconds: resolvedTimeout } : {}),
    actions: rawAutomation?.actions ?? actions,
    assertions: rawAutomation?.assertions ?? assertions,
  };

  const doc = {
    description: title,
    preconditions,
    steps: resolvedSteps,
    expected: resolvedExpected,
    ...(priority ? { priority } : {}),
  };

  return {
    id,
    title,
    kind: 'ui',
    steps: resolvedSteps,
    expected: resolvedExpected.length === 1 ? resolvedExpected[0] : resolvedExpected,
    ...(priority ? { priority } : {}),
    extensions: {
      test_case_document: doc,
      automation,
      ...(oracle ? { oracle } : {}),
      ...extensions,
    },
  };
}
